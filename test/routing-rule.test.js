import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp } from './helpers.js';

// The bot's identity comes from the recording Slack's auth.test: user U0BOT, bot B0BOT.
const ALERTS = 'C0ALERTS';
const config = { alertsChannelId: ALERTS };

const person = (fields = {}) => ({ type: 'message', channel: ALERTS, user: 'U0TEAMMATE', text: 'checkout is 500ing', ts: '1764817200.000100', ...fields });
const envelope = (eventId, event) => ({ type: 'event_callback', event_id: eventId, event });

let n = 0;
// Sends one signed event and returns the routing rule's answer from the logs:
// { decision: 'deliver' | 'drop', reason }.
async function routed(h, event) {
  const eventId = `Ev04${String(++n).padStart(3, '0')}`;
  assert.equal((await h.sendSignedEvent(envelope(eventId, event))).status, 200);
  const line = h.logs().find((l) => l.event_id === eventId && (l.stage === 'dropped' || l.stage === 'delivered'));
  assert.ok(line, `no dropped or delivered line for ${eventId}`);
  return { decision: line.stage === 'delivered' ? 'deliver' : 'drop', reason: line.reason };
}

async function app(t) {
  const h = await buildTestApp({ config });
  t.after(h.close);
  return h;
}

test('a message carrying the bot\'s own bot_id is dropped as self-echo', async (t) => {
  const h = await app(t);
  assert.deepEqual(await routed(h, person({ user: 'U0SOMEONE', bot_id: 'B0BOT' })), { decision: 'drop', reason: 'self_echo' });
});

test('a message from the bot\'s own user ID is dropped as self-echo', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person({ user: 'U0BOT' }))).reason, 'self_echo');
});

test('a self-echo check never matches on a missing field: a person\'s message with no bot_id is delivered', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person())).decision, 'deliver');
});

test('edits, deletions and channel joins are dropped, and the reason names the subtype', async (t) => {
  const h = await app(t);
  for (const subtype of ['message_changed', 'message_deleted', 'channel_join']) {
    assert.deepEqual(await routed(h, person({ subtype, ts: `1764817200.00${subtype.length}` })), { decision: 'drop', reason: `subtype:${subtype}` });
  }
});

test('the bot\'s own chat.update echo (message_changed with no top-level user) is dropped', async (t) => {
  const h = await app(t);
  const echo = { type: 'message', subtype: 'message_changed', hidden: true, channel: ALERTS, ts: '1764817300.000200',
    message: { type: 'message', user: 'U0BOT', bot_id: 'B0BOT', text: 'updated', ts: '1764817300.000100' } };
  assert.equal((await routed(h, echo)).decision, 'drop');
});

test('a person\'s file_share in the alerts channel is delivered with eyes', async (t) => {
  const h = await app(t);
  assert.deepEqual(await routed(h, person({ subtype: 'file_share' })), { decision: 'deliver', reason: 'alerts_channel' });
  await h.app.drain();
  assert.deepEqual(h.slack.callsTo('reactions.add'), [{ channel: ALERTS, name: 'eyes', timestamp: '1764817200.000100' }]);
});

test('a classic bot_message from a monitoring bot in the alerts channel is dropped', async (t) => {
  const h = await app(t);
  const alert = { type: 'message', subtype: 'bot_message', bot_id: 'B0MONITOR', username: 'monitor', channel: ALERTS, text: 'CPU high', ts: '1764817200.000300' };
  assert.equal((await routed(h, alert)).decision, 'drop');
});

test('a modern app\'s message with bot_id and a user but no subtype is dropped as a bot message', async (t) => {
  const h = await app(t);
  const r = await routed(h, person({ user: 'U0OTHERAPP', bot_id: 'B0OTHER', bot_profile: { id: 'B0OTHER' } }));
  assert.deepEqual(r, { decision: 'drop', reason: 'bot_message' });
});

test('another bot that @mentions this bot is still dropped', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person({ channel: 'C0RANDOM', bot_id: 'B0OTHER', text: '<@U0BOT> look' }))).reason, 'bot_message');
});

test('a plain message that mentions the bot outside the alerts channel routes like an app_mention', async (t) => {
  const h = await app(t);
  assert.deepEqual(await routed(h, person({ channel: 'C0RANDOM', text: 'hey <@U0BOT> is checkout ok?' })), { decision: 'deliver', reason: 'mention' });
});

test('a mention written in the older <@ID|name> form still counts', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person({ channel: 'C0RANDOM', text: '<@U0BOT|oncall> help' }))).reason, 'mention');
});

test('a plain message outside the alerts channel with no mention is dropped', async (t) => {
  const h = await app(t);
  assert.deepEqual(await routed(h, person({ channel: 'C0RANDOM', text: 'lunch?' })), { decision: 'drop', reason: 'not_alerts_channel' });
});

test('a mention of some other user does not count as a mention of the bot', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person({ channel: 'C0RANDOM', text: '<@U0BOTANIST> hi' }))).decision, 'drop');
});

test('a person\'s thread reply in the alerts channel is delivered', async (t) => {
  const h = await app(t);
  assert.equal((await routed(h, person({ ts: '1764817200.000900', thread_ts: '1764817200.000100' }))).decision, 'deliver');
});

test('the bot\'s own threaded reply in the alerts channel is dropped as self-echo, by bot_id and by user ID', async (t) => {
  const h = await app(t);
  const reply = { thread_ts: '1764817200.000100', text: 'Hypothesis: ...' };
  assert.equal((await routed(h, person({ ...reply, ts: '1764817300.000101', user: 'U0BOT', bot_id: 'B0BOT' }))).reason, 'self_echo');
  assert.equal((await routed(h, person({ ...reply, ts: '1764817300.000102', user: undefined, bot_id: 'B0BOT' }))).reason, 'self_echo');
  assert.equal((await routed(h, person({ ...reply, ts: '1764817300.000103', user: 'U0BOT' }))).reason, 'self_echo');
});

test('the bot\'s own message gets no reaction and no reply, and the drop is logged as self-echo', async (t) => {
  const h = await app(t);
  const res = await h.sendSignedEvent(envelope('Ev0401', person({ user: 'U0BOT', bot_id: 'B0BOT', thread_ts: '1764817100.000100' })));
  assert.equal(res.status, 200);
  await h.app.drain();

  assert.equal(h.slack.callsTo('reactions.add').length, 0);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 0);
  const dropped = h.logs().find((l) => l.stage === 'dropped');
  assert.equal(dropped?.event_id, 'Ev0401');
  assert.equal(dropped?.reason, 'self_echo');
});

test('an app_mention outside the alerts channel gets eyes and a threaded reply', async (t) => {
  const h = await app(t);
  const ts = '1764817200.000500';
  await h.sendSignedEvent(envelope('Ev0402', { type: 'app_mention', channel: 'C0RANDOM', user: 'U0TEAMMATE', text: '<@U0BOT> is checkout ok?', ts }));
  await h.app.drain();

  assert.equal(h.logs().find((l) => l.stage === 'delivered')?.reason, 'mention');
  assert.deepEqual(h.slack.callsTo('reactions.add'), [{ channel: 'C0RANDOM', name: 'eyes', timestamp: ts }]);
  const replies = h.slack.callsTo('chat.postMessage');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].channel, 'C0RANDOM');
  assert.equal(replies[0].thread_ts, ts);
});

test('no drop gets a reaction or a reply', async (t) => {
  const h = await app(t);
  const drops = [
    person({ bot_id: 'B0BOT' }),
    person({ subtype: 'channel_join' }),
    person({ user: 'U0OTHERAPP', bot_id: 'B0OTHER' }),
    person({ channel: 'C0RANDOM', text: 'lunch?' }),
  ];
  for (const event of drops) assert.equal((await routed(h, event)).decision, 'drop');
  await h.app.drain();
  assert.equal(h.slack.callsTo('reactions.add').length, 0);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 0);
});
