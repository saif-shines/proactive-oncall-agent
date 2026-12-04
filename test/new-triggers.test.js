import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonSchema, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { buildTestApp, textStep, toolCallStep } from './helpers.js';

const ALERTS = 'C0ALERTS';
const FIRST = { eventId: 'Ev0801', ts: '1764817200.000100', text: 'checkout is 500ing' };
const SECOND = { eventId: 'Ev0802', ts: '1764817260.000200', text: 'payments latency is up' };

function alertMessage({ eventId, ts, text }) {
  return {
    type: 'event_callback',
    event_id: eventId,
    event: { type: 'message', channel: ALERTS, user: 'U0TEAMMATE', text, ts, channel_type: 'channel' },
  };
}

const userText = (prompt) => prompt.filter((m) => m.role === 'user')
  .flatMap((m) => m.content).filter((p) => p.type === 'text').map((p) => p.text).join('\n');

// A model whose first investigation waits on a gate, so the second alert arrives while
// the first is still running. Each investigation calls check_health once, then replies
// with a line that names the alert it was given.
function holdFirstInvestigation() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const firstStarted = new Promise((resolve) => { started = resolve; });
  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const text = userText(prompt);
      const isFirst = text.includes(FIRST.text) && !text.includes(SECOND.text);
      if (isFirst) { started(); await gate; }
      const toolResults = prompt.filter((m) => m.role === 'tool').length;
      if (toolResults === 0) return toolCallStep('check_health', {}, `call-${isFirst ? 1 : 2}`);
      return textStep(isFirst ? 'Confirmed: checkout returns 500.' : 'Hypothesis: payments latency looks related to the checkout errors.');
    },
  });
  return { model, release, firstStarted };
}

// A stand-in read tool, so the test needs no toy service.
const tools = {
  check_health: tool({ description: 'Check health.', inputSchema: jsonSchema({ type: 'object', properties: {} }), execute: async () => ({ http_status: 200, status: 'ok' }) }),
};

async function sendBothWhileFirstRuns(t) {
  const { model, release, firstStarted } = holdFirstInvestigation();
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model, tools });
  t.after(h.close);

  assert.equal((await h.sendSignedEvent(alertMessage(FIRST))).status, 200);
  await firstStarted;
  assert.equal((await h.sendSignedEvent(alertMessage(SECOND))).status, 200);
  release();
  await h.app.drain();
  return { h, model };
}

test('two alerts sent back to back both get eyes and a threaded reply, in arrival order', async (t) => {
  const { h } = await sendBothWhileFirstRuns(t);

  assert.deepEqual(h.slack.callsTo('reactions.add').map((r) => [r.name, r.timestamp]), [
    ['eyes', FIRST.ts],
    ['eyes', SECOND.ts],
  ]);
  const replies = h.slack.callsTo('chat.postMessage');
  assert.deepEqual(replies.map((r) => r.thread_ts), [FIRST.ts, SECOND.ts]);
  assert.match(replies[0].text, /checkout returns 500/);
  assert.match(replies[1].text, /payments latency/);
});

test('the second investigation starts only after the first finishes, and each task logs queued, started and finished', async (t) => {
  const { h } = await sendBothWhileFirstRuns(t);

  const taskStages = new Set(['queued', 'started', 'tool_called', 'finished']);
  const order = h.logs().filter((l) => taskStages.has(l.stage)).map((l) => `${l.stage} ${l.event_id}`);
  assert.deepEqual(order, [
    `queued ${FIRST.eventId}`,
    `started ${FIRST.eventId}`,
    `queued ${SECOND.eventId}`,
    `tool_called ${FIRST.eventId}`,
    `finished ${FIRST.eventId}`,
    `started ${SECOND.eventId}`,
    `tool_called ${SECOND.eventId}`,
    `finished ${SECOND.eventId}`,
  ]);
  const finished = h.logs().filter((l) => l.stage === 'finished');
  assert.deepEqual(finished.map((l) => l.outcome), ['done', 'done']);
});

test('the model input for the second task holds a short summary of the first and asks whether they look related', async (t) => {
  const { model } = await sendBothWhileFirstRuns(t);

  const prompts = model.doGenerateCalls.map((c) => userText(c.prompt));
  const first = prompts.filter((p) => p.includes(FIRST.text) && !p.includes(SECOND.text));
  const second = prompts.filter((p) => p.includes(SECOND.text));
  assert.ok(first.length > 0 && second.length > 0);

  for (const p of first) assert.doesNotMatch(p, /previous task/i);
  const input = second[0];
  assert.match(input, /previous task/i);
  assert.ok(input.includes(FIRST.text), 'summary does not name the first alert');
  assert.ok(input.includes('Confirmed: checkout returns 500.'), 'summary does not hold the first reply');
  assert.match(input, /related/i);
  assert.ok(input.length < 1000, `model input is not short: ${input.length} chars`);
});

test('a long first reply is cut short in the summary', async (t) => {
  const long = 'Confirmed: checkout returns 500. ' + 'x'.repeat(2000);
  let n = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => (n++ === 0 ? textStep(long) : textStep('Hypothesis: unrelated.')),
  });
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS }, model, tools });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage(FIRST));
  await h.sendSignedEvent(alertMessage(SECOND));
  await h.app.drain();

  const input = userText(model.doGenerateCalls[1].prompt);
  assert.match(input, /previous task/i);
  assert.ok(input.includes('Confirmed: checkout returns 500.'));
  assert.ok(input.length < 1000, `model input is not short: ${input.length} chars`);
});
