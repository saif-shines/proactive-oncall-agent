import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, gatedModel, recordingSlack, scriptedModel, textStep, toolCallStep } from './helpers.js';

const ALERTS = 'C0ALERTS';
const config = { alertsChannelId: ALERTS };

function alertMessage({ eventId = 'Ev0201', channel = ALERTS, ts = '1764817200.000100', text = 'checkout is 500ing' } = {}) {
  return {
    type: 'event_callback',
    event_id: eventId,
    event: { type: 'message', channel, user: 'U0TEAMMATE', text, ts, channel_type: 'channel' },
  };
}

test('an alerts-channel message gets eyes and one threaded reply', async (t) => {
  const model = scriptedModel([textStep('Hypothesis: checkout is failing. I have not checked yet.')]);
  const h = await buildTestApp({ config, model });
  t.after(h.close);

  const res = await h.sendSignedEvent(alertMessage());
  assert.equal(res.status, 200);
  await h.app.drain();

  assert.deepEqual(h.slack.callsTo('reactions.add'), [{ channel: ALERTS, name: 'eyes', timestamp: '1764817200.000100' }]);
  const replies = h.slack.callsTo('chat.postMessage');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].channel, ALERTS);
  assert.equal(replies[0].thread_ts, '1764817200.000100');
  assert.equal(replies[0].text, 'Hypothesis: checkout is failing. I have not checked yet.');
});

test('the 200 is sent before a slow model answers', async (t) => {
  const { model, release } = gatedModel([textStep('Confirmed: nothing yet.')]);
  const h = await buildTestApp({ config, model });
  t.after(h.close);

  const res = await h.sendSignedEvent(alertMessage());
  assert.equal(res.status, 200);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 0, 'the agent replied before the ack');

  release();
  await h.app.drain();
  assert.equal(h.slack.callsTo('chat.postMessage')[0]?.thread_ts, '1764817200.000100');
});

test('a message in another channel gets 200, no reaction and no reply', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);

  const res = await h.sendSignedEvent(alertMessage({ eventId: 'Ev0202', channel: 'C0RANDOM' }));
  assert.equal(res.status, 200);
  await h.app.drain();

  assert.equal(h.slack.callsTo('reactions.add').length, 0);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 0);
  const dropped = h.logs().find((l) => l.stage === 'dropped');
  assert.equal(dropped?.event_id, 'Ev0202');
  assert.equal(dropped?.reason, 'not_alerts_channel');
});

test('already_reacted from reactions.add is not an error and the reply is still posted', async (t) => {
  const slack = recordingSlack({ 'reactions.add': { ok: false, error: 'already_reacted' } });
  const h = await buildTestApp({ config, slack });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage());
  await h.app.drain();

  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
  const stages = h.logs().map((l) => l.stage);
  assert.ok(stages.includes('reacted'));
  assert.ok(!stages.includes('effect_failed'), 'already_reacted was logged as a failure');
});

test('a reaction that really fails is logged, and the reply is still posted', async (t) => {
  const slack = recordingSlack({ 'reactions.add': { ok: false, error: 'missing_scope' } });
  const h = await buildTestApp({ config, slack });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage());
  await h.app.drain();

  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
  const failed = h.logs().find((l) => l.stage === 'effect_failed');
  assert.match(failed?.message ?? '', /missing_scope/);
});

test('startup calls auth.test once and uses the bot identity it returns', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);
  assert.equal(h.slack.callsTo('auth.test').length, 1);
  const ok = h.logs().find((l) => l.stage === 'auth_ok');
  assert.equal(ok?.bot_user_id, 'U0BOT');
  assert.equal(ok?.bot_id, 'B0BOT');
});

test('a failed auth.test stops startup with a clear error that names no token', async () => {
  const botToken = 'xoxb-test-not-real';
  const slack = recordingSlack({ 'auth.test': { ok: false, error: 'invalid_auth' } });
  await assert.rejects(
    buildTestApp({ config: { ...config, botToken }, slack }),
    (err) => /auth\.test/.test(err.message) && /invalid_auth/.test(err.message) && !err.message.includes(botToken),
  );
});

test('an auth.test answer without a bot ID stops startup', async () => {
  const slack = recordingSlack({ 'auth.test': { ok: true, user_id: 'U0PERSON' } });
  await assert.rejects(buildTestApp({ config, slack }), /bot token/);
});

test('logs show received, verified, delivered and reply posted, each with the event ID', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0203' }));
  await h.app.drain();

  const lines = h.logs();
  for (const stage of ['received', 'verified', 'delivered', 'reacted', 'reply_posted']) {
    const line = lines.find((l) => l.stage === stage);
    assert.equal(line?.event_id, 'Ev0203', `${stage} is missing or has no event ID`);
  }
  const order = lines.map((l) => l.stage).filter((s) => ['received', 'verified', 'delivered', 'reply_posted'].includes(s));
  assert.deepEqual(order, ['received', 'verified', 'delivered', 'reply_posted']);
});

test('two alerts in a row get two replies, each in its own thread, in order', async (t) => {
  const model = scriptedModel([textStep('first reply'), textStep('second reply')]);
  const h = await buildTestApp({ config, model });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0204', ts: '1764817200.000100' }));
  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0205', ts: '1764817201.000200' }));
  await h.app.drain();

  const replies = h.slack.callsTo('chat.postMessage').map((r) => [r.thread_ts, r.text]);
  assert.deepEqual(replies, [['1764817200.000100', 'first reply'], ['1764817201.000200', 'second reply']]);
});

test('a model failure is logged with the event ID and the next alert still gets a reply', async (t) => {
  let n = 0;
  const model = scriptedModel(async () => {
    if (n++ === 0) throw new Error('model unavailable');
    return textStep('second reply');
  });
  const h = await buildTestApp({ config, model });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0206', ts: '1764817200.000100' }));
  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0207', ts: '1764817201.000200' }));
  await h.app.drain();

  const failed = h.logs().find((l) => l.stage === 'task_failed');
  assert.equal(failed?.event_id, 'Ev0206');
  assert.deepEqual(h.slack.callsTo('chat.postMessage').map((r) => r.text), ['second reply']);
});

test('a thread reply in the alerts channel gets eyes on the reply, and the findings and the approval go to the parent thread', async (t) => {
  const parentTs = '1764817200.000100';
  const replyTs = '1764817260.000200';
  const step = toolCallStep('restart_service', { service: 'checkout', reason: 'Health fails.' });
  step.content.unshift({ type: 'text', text: 'Confirmed: health returns 503.' });
  const h = await buildTestApp({ config: { ...config, approverIds: ['U0APPROVER'] }, model: scriptedModel([step]) });
  t.after(h.close);

  const reply = alertMessage({ eventId: 'Ev0210', ts: replyTs, text: 'still 500ing' });
  reply.event.thread_ts = parentTs;
  assert.equal((await h.sendSignedEvent(reply)).status, 200);
  await h.app.drain();

  assert.deepEqual(h.slack.callsTo('reactions.add'), [{ channel: ALERTS, name: 'eyes', timestamp: replyTs }]);
  const posts = h.slack.callsTo('chat.postMessage');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].text, 'Confirmed: health returns 503.');
  assert.ok(posts[1].blocks?.some((b) => b.type === 'actions'), 'the second post is not the approval message');
  assert.deepEqual(posts.map((p) => p.thread_ts), [parentTs, parentTs]);
});
