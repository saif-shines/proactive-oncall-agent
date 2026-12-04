import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, FIXED_NOW_MS, recordingSlack, scriptedModel, sign, toolCallStep, TEST_SECRET } from './helpers.js';
import { startToyService } from './toy-service-helpers.js';

const ALERTS = 'C0ALERTS';
const APPROVER = 'U0APPROVER';
const BYSTANDER = 'U0BYSTANDER';
const ALERT_TS = '1764817200.000100';
const EXPIRY_MINUTES = 15;

async function health(toy) {
  return (await fetch(`${toy.url}/health`)).status;
}

// A broken toy service and an app whose agent has asked to restart checkout.
// clock.advance(ms) moves the injected clock.
async function withPendingApproval(t, overrides = {}) {
  const toy = await startToyService();
  t.after(toy.close);
  await fetch(`${toy.url}/control/break`, { method: 'POST' });

  let now = FIXED_NOW_MS;
  const h = await buildTestApp({
    config: { alertsChannelId: ALERTS, approverIds: [APPROVER], approvalExpiryMinutes: EXPIRY_MINUTES },
    model: scriptedModel([
      toolCallStep('check_health'),
      toolCallStep('restart_service', { service: 'checkout', reason: 'Health fails since deploy v1.4.1.' }),
    ]),
    toyServiceUrl: toy.url,
    clock: () => now,
    ...overrides,
  });
  t.after(h.close);
  t.after(() => h.app.close());

  const alert = {
    type: 'event_callback',
    event_id: 'Ev0701',
    event: { type: 'message', channel: ALERTS, user: 'U0TEAMMATE', text: 'checkout is 500ing', ts: ALERT_TS, channel_type: 'channel' },
  };
  assert.equal((await h.sendSignedEvent(alert)).status, 200);
  await h.app.drain();

  const approval = h.slack.callsTo('chat.postMessage').find((p) => p.blocks?.some((b) => b.type === 'actions'));
  assert.ok(approval, 'no approval message with buttons was posted');
  const approvalId = approval.blocks.find((b) => b.type === 'actions').elements[0].value;
  const advance = (ms) => { now += ms; };
  return { toy, h, approvalId, advance };
}

async function click(h, { action, approvalId, userId = APPROVER }) {
  const payload = {
    type: 'block_actions',
    user: { id: userId },
    channel: { id: ALERTS },
    actions: [{ action_id: action, block_id: 'approval', type: 'button', value: approvalId }],
  };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(h.deps.clock() / 1000));
  const res = await h.post('/slack/interactions', body, {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': sign({ secret: TEST_SECRET, timestamp: ts, body }),
  });
  assert.equal(res.status, 200);
  await h.app.drain();
}

const runs = (h) => h.logs().filter((l) => l.stage === 'write_run').length;

test('a non-approver\'s Approve leaves the approval pending and the toy service broken, and the log names the clicker', async (t) => {
  const { toy, h, approvalId } = await withPendingApproval(t);

  await click(h, { action: 'approve', approvalId, userId: BYSTANDER });

  assert.equal(await health(toy), 503);
  assert.equal(runs(h), 0);
  assert.equal(h.slack.callsTo('chat.update').length, 0, 'the approval message changed');
  const ignored = h.logs().find((l) => l.stage === 'click_ignored' && l.approval_id === approvalId);
  assert.equal(ignored?.user, BYSTANDER);
  assert.equal(ignored?.reason, 'not_an_approver');

  // Still pending: the approver can still approve it.
  await click(h, { action: 'approve', approvalId });
  assert.equal(await health(toy), 200);
});

test('with the clock past the expiry, an Approve finds the approval expired and runs nothing', async (t) => {
  const { toy, h, approvalId, advance } = await withPendingApproval(t);

  advance(EXPIRY_MINUTES * 60_000 + 1);
  await click(h, { action: 'approve', approvalId });

  assert.equal(await health(toy), 503);
  assert.equal(runs(h), 0);
  assert.ok(!h.logs().some((l) => l.stage === 'approved'), 'an expired approval was approved');
  assert.equal(h.logs().find((l) => l.stage === 'expired')?.approval_id, approvalId);
  const updates = h.slack.callsTo('chat.update');
  assert.equal(updates.length, 1);
  assert.match(updates[0].text, /[Ee]xpired/);
  assert.ok(!updates[0].blocks.some((b) => b.type === 'actions'), 'the buttons are still on the expired message');
});

test('an Approve one minute before the expiry still runs the restart', async (t) => {
  const { toy, h, approvalId, advance } = await withPendingApproval(t);

  advance((EXPIRY_MINUTES - 1) * 60_000);
  await click(h, { action: 'approve', approvalId });

  assert.equal(await health(toy), 200);
});

test('the sweep marks a stale approval expired and updates its message without any click', async (t) => {
  const { toy, h, approvalId, advance } = await withPendingApproval(t);

  await h.app.sweepApprovals();
  assert.equal(h.slack.callsTo('chat.update').length, 0, 'the sweep expired a fresh approval');

  advance(EXPIRY_MINUTES * 60_000);
  await h.app.sweepApprovals();

  const updates = h.slack.callsTo('chat.update');
  assert.equal(updates.length, 1);
  assert.match(updates[0].text, /[Ee]xpired/);
  assert.equal(h.logs().find((l) => l.stage === 'expired')?.approval_id, approvalId);

  // A later Approve finds it closed.
  await click(h, { action: 'approve', approvalId });
  assert.equal(await health(toy), 503);
  assert.equal(h.slack.callsTo('chat.update').length, 1);
});

test('the periodic sweep runs on the injected timer and stops on close()', async (t) => {
  const timers = [];
  const setInterval = (fn, ms) => { const tm = { fn, ms, cleared: false }; timers.push(tm); return tm; };
  const clearInterval = (tm) => { tm.cleared = true; };
  const { h, approvalId, advance } = await withPendingApproval(t, { timers: { setInterval, clearInterval } });

  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 0);
  advance(EXPIRY_MINUTES * 60_000);
  timers[0].fn();
  await h.app.drain();
  assert.equal(h.logs().find((l) => l.stage === 'expired')?.approval_id, approvalId);

  h.app.close();
  assert.equal(timers[0].cleared, true);
});

test('a second Approve on an approved approval does not run restart_service again', async (t) => {
  const { toy, h, approvalId } = await withPendingApproval(t);

  await click(h, { action: 'approve', approvalId });
  assert.equal(await health(toy), 200);
  await fetch(`${toy.url}/control/break`, { method: 'POST' });

  await click(h, { action: 'approve', approvalId });

  assert.equal(await health(toy), 503, 'the second Approve restarted the service');
  assert.equal(runs(h), 1);
  assert.equal(h.slack.callsTo('chat.update').length, 1);
});

test('two Approves sent at once run restart_service once', async (t) => {
  const { h, approvalId } = await withPendingApproval(t);

  await Promise.all([click(h, { action: 'approve', approvalId }), click(h, { action: 'approve', approvalId })]);

  assert.equal(runs(h), 1);
});

test('an Approve after a Deny changes nothing', async (t) => {
  const { toy, h, approvalId } = await withPendingApproval(t);

  await click(h, { action: 'deny', approvalId });
  const callsAfterDeny = h.slack.calls.length;
  await click(h, { action: 'approve', approvalId });

  assert.equal(await health(toy), 503);
  assert.equal(runs(h), 0);
  assert.equal(h.slack.calls.length, callsAfterDeny, 'the Approve after a Deny reached Slack');
  assert.equal(h.logs().filter((l) => l.stage === 'click_ignored' && l.approval_id === approvalId).at(-1)?.reason, 'not_pending');
});

test('an approved restart still runs when updating the approval message fails, and the failure is logged', async (t) => {
  const slack = recordingSlack({ 'chat.update': { ok: false, error: 'message_not_found' } });
  const { toy, h, approvalId } = await withPendingApproval(t, { slack });

  await click(h, { action: 'approve', approvalId });

  assert.equal(await health(toy), 200);
  assert.equal(runs(h), 1);
  const failed = h.logs().find((l) => l.stage === 'update_failed');
  assert.equal(failed?.approval_id, approvalId);
  assert.match(failed?.message, /message_not_found/);
});
