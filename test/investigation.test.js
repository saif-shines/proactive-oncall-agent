import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, scriptedModel, textStep, toolCallStep } from './helpers.js';
import { startToyService } from './toy-service-helpers.js';

const ALERTS = 'C0ALERTS';

function alertMessage({ eventId = 'Ev0301', ts = '1764817200.000100' } = {}) {
  return {
    type: 'event_callback',
    event_id: eventId,
    event: { type: 'message', channel: ALERTS, user: 'U0TEAMMATE', text: 'checkout is 500ing', ts, channel_type: 'channel' },
  };
}

// The output of the named tool, as the model received it in its prompt.
function toolOutput(prompt, toolName) {
  for (const message of prompt) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) {
      if (part.type === 'tool-result' && part.toolName === toolName) return part.output.value;
    }
  }
  return undefined;
}

test('with the toy service broken, the agent reads health, logs and deploys, and the reply quotes a real log line', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);
  await fetch(`${toy.url}/control/break`, { method: 'POST' });

  // The scripted model calls each read tool, then quotes the last ERROR line it was shown.
  const steps = [
    toolCallStep('check_health'),
    toolCallStep('get_recent_logs', { limit: 20 }),
    toolCallStep('get_recent_deploys'),
  ];
  const model = scriptedModel(async ({ prompt }) => {
    const n = prompt.filter((m) => m.role === 'tool').length;
    if (n < steps.length) return steps[n];
    const errorLine = toolOutput(prompt, 'get_recent_logs').lines.findLast((l) => l.includes('ERROR'));
    return textStep(`Confirmed: the log says "${errorLine}".\nHypothesis: the latest deploy caused it.`);
  });

  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model, toyServiceUrl: toy.url });
  t.after(h.close);

  assert.equal((await h.sendSignedEvent(alertMessage())).status, 200);
  await h.app.drain();

  const replies = h.slack.callsTo('chat.postMessage');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].thread_ts, '1764817200.000100');
  const quoted = replies[0].text.match(/the log says "(.+)"/)?.[1];
  assert.ok(quoted, `no quoted log line in: ${replies[0].text}`);
  const fileLines = (await toy.readLogFile()).trim().split('\n');
  assert.ok(fileLines.includes(quoted), `"${quoted}" is not a line the toy service wrote`);
  assert.match(quoted, /ERROR checkout/);
});

test('each tool call is logged with its name and the event ID', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);

  const model = scriptedModel([
    toolCallStep('check_health'),
    toolCallStep('get_recent_logs', { limit: 5 }),
    toolCallStep('get_recent_deploys'),
    textStep('Confirmed: checkout is healthy.'),
  ]);
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model, toyServiceUrl: toy.url });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0302' }));
  await h.app.drain();

  const calls = h.logs().filter((l) => l.stage === 'tool_called');
  assert.deepEqual(calls.map((l) => [l.tool, l.event_id]), [
    ['check_health', 'Ev0302'],
    ['get_recent_logs', 'Ev0302'],
    ['get_recent_deploys', 'Ev0302'],
  ]);
});

test('a model that keeps calling tools stops at the step cap, and a reply still says it stopped early', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);

  let calls = 0;
  const model = scriptedModel(async () => { calls++; return toolCallStep('check_health', {}, `call-${calls}`); });
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS, maxSteps: 3 }, model, toyServiceUrl: toy.url });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0303' }));
  await h.app.drain();

  assert.equal(calls, 3);
  const replies = h.slack.callsTo('chat.postMessage');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].thread_ts, '1764817200.000100');
  assert.match(replies[0].text, /stopped (the investigation )?early/i);
  assert.match(replies[0].text, /3 steps/);
  const done = h.logs().find((l) => l.stage === 'investigated');
  assert.equal(done?.stopped_by, 'step_cap');
});

test('the agent offers the three read tools and the restart_service write tool to the model', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);
  const model = scriptedModel([textStep('Hypothesis: nothing checked.')]);
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model, toyServiceUrl: toy.url });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0304' }));
  await h.app.drain();

  const offered = model.doGenerateCalls[0].tools.map((tool) => tool.name).sort();
  assert.deepEqual(offered, ['check_health', 'get_recent_deploys', 'get_recent_logs', 'restart_service']);
});

test('the system prompt holds the investigate-first, confirmed-or-hypothesis and approval rules', async (t) => {
  const model = scriptedModel([textStep('ok')]);
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0305' }));
  await h.app.drain();

  const system = model.doGenerateCalls[0].prompt.find((m) => m.role === 'system')?.content ?? '';
  assert.match(system, /investigate before you answer/i);
  assert.match(system, /confirmed/i);
  assert.match(system, /hypothesis/i);
  assert.match(system, /approval/i);
});

// The text of the user message the model received.
const userText = (call) => call.prompt.filter((m) => m.role === 'user').flatMap((m) => m.content).map((p) => p.text).join('\n');

test('the prompt says whether the trigger was posted in the alerts channel or was an @mention elsewhere', async (t) => {
  const model = scriptedModel(() => textStep('ok'));
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0306' }));
  await h.sendSignedEvent({
    type: 'event_callback', event_id: 'Ev0307',
    event: { type: 'app_mention', channel: 'C0RANDOM', user: 'U0TEAMMATE', text: '<@U0BOT> is checkout ok?', ts: '1764817200.000700' },
  });
  await h.app.drain();

  const [inAlerts, mention] = model.doGenerateCalls;
  const system = inAlerts.prompt.find((m) => m.role === 'system').content;
  assert.doesNotMatch(system, /posted the message below in the team's alerts channel/);
  assert.match(userText(inAlerts), /in the alerts channel <#C0ALERTS>/);
  assert.match(userText(mention), /mentions you in <#C0RANDOM>, outside the alerts channel/);
});
