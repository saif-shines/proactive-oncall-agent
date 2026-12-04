import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestApp } from './helpers.js';

const ALERTS = 'C0ALERTS';
const config = { alertsChannelId: ALERTS };

function alertMessage({ eventId = 'Ev0501', channel = ALERTS, ts = '1764817200.000500', type = 'message' } = {}) {
  return {
    type: 'event_callback',
    event_id: eventId,
    event: { type, channel, user: 'U0TEAMMATE', text: '<@U0BOT> checkout is 500ing', ts, channel_type: 'channel' },
  };
}

test('the same request sent twice gets 200 both times and one reply', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);

  const first = await h.sendSignedEvent(alertMessage());
  const second = await h.sendSignedEvent(alertMessage());
  await h.app.drain();

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
  assert.equal(h.slack.callsTo('reactions.add').length, 1);
  const deduped = h.logs().filter((l) => l.stage === 'deduped');
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].event_id, 'Ev0501');
});

test('a retry with x-slack-retry-num: 1 gets 200 and no second reply', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);

  await h.sendSignedEvent(alertMessage({ eventId: 'Ev0502' }));
  const retry = await h.sendSignedEvent(alertMessage({ eventId: 'Ev0502' }), {
    headers: { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' },
  });
  await h.app.drain();

  assert.equal(retry.status, 200);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
  assert.ok(h.logs().some((l) => l.stage === 'deduped' && l.event_id === 'Ev0502'));
});

test('a message and an app_mention for the same channel and ts start one investigation', async (t) => {
  const h = await buildTestApp({ config });
  t.after(h.close);

  const a = await h.sendSignedEvent(alertMessage({ eventId: 'Ev0503', type: 'message' }));
  const b = await h.sendSignedEvent(alertMessage({ eventId: 'Ev0504', type: 'app_mention' }));
  await h.app.drain();

  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(h.slack.callsTo('chat.postMessage').length, 1);
  assert.equal(h.slack.callsTo('reactions.add').length, 1);
  const deduped = h.logs().find((l) => l.stage === 'deduped');
  assert.equal(deduped?.event_id, 'Ev0504');
});

test('with a file-backed database, a duplicate after a restart is still dropped', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-dedupe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'oncall.db');

  const before = await buildTestApp({ config, dbPath });
  await before.sendSignedEvent(alertMessage({ eventId: 'Ev0505' }));
  await before.app.drain();
  await before.close();
  assert.equal(before.slack.callsTo('chat.postMessage').length, 1);

  const after = await buildTestApp({ config, dbPath });
  t.after(after.close);
  const res = await after.sendSignedEvent(alertMessage({ eventId: 'Ev0505' }));
  await after.app.drain();

  assert.equal(res.status, 200);
  assert.equal(after.slack.callsTo('chat.postMessage').length, 0);
  assert.equal(after.logs().find((l) => l.stage === 'deduped')?.event_id, 'Ev0505');
});
