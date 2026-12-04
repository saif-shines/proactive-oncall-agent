import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp } from './helpers.js';

// A mention outside the alerts channel can arrive as a `message` the routing rule drops
// (here a thread_broadcast, whose subtype the rule drops) and an `app_mention` it
// delivers, with the same channel and ts. The drop must not use up the channel+ts key.
test('a dropped event does not stop a delivered trigger with the same channel and ts', async (t) => {
  const h = await buildTestApp({ config: { alertsChannelId: 'C0ALERTS' } });
  t.after(h.close);
  const ts = '1764817200.000600';
  const event = (fields) => ({ channel: 'C0RANDOM', user: 'U0TEAMMATE', text: '<@U0BOT> help', ts, thread_ts: '1764817100.000100', ...fields });

  await h.sendSignedEvent({ type: 'event_callback', event_id: 'Ev0601', event: event({ type: 'message', subtype: 'thread_broadcast' }) });
  await h.sendSignedEvent({ type: 'event_callback', event_id: 'Ev0602', event: event({ type: 'app_mention' }) });
  await h.app.drain();

  assert.equal(h.logs().find((l) => l.stage === 'dropped')?.event_id, 'Ev0601');
  assert.equal(h.logs().find((l) => l.stage === 'delivered')?.event_id, 'Ev0602');
  assert.ok(!h.logs().some((l) => l.stage === 'deduped'));
  assert.deepEqual(h.slack.callsTo('reactions.add'), [{ channel: 'C0RANDOM', name: 'eyes', timestamp: ts }]);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
});
