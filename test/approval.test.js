import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, recordingSlack, scriptedModel, sign, toolCallStep, TEST_SECRET } from './helpers.js';
import { startToyService } from './toy-service-helpers.js';

const ALERTS = 'C0ALERTS';
const APPROVER = 'U0APPROVER';
const ALERT_TS = '1764817200.000100';
const REASON = 'Health fails with a pool error since deploy v1.4.1.';

function alertMessage(eventId = 'Ev0601') {
  return {
    type: 'event_callback',
    event_id: eventId,
    event: { type: 'message', channel: ALERTS, user: 'U0TEAMMATE', text: 'checkout is 500ing', ts: ALERT_TS, channel_type: 'channel' },
  };
}

// A model that reads health once, then asks to restart checkout.
function restartingModel() {
  return scriptedModel([
    toolCallStep('check_health'),
    toolCallStep('restart_service', { service: 'checkout', reason: REASON }),
  ]);
}

async function health(toy) {
  return (await fetch(`${toy.url}/health`)).status;
}

// Sets up a broken toy service and an app whose agent has asked for a restart.
// Returns the approval message as posted, with the approval ID read from its buttons.
async function withPendingApproval(t, overrides = {}) {
  const toy = await startToyService();
  t.after(toy.close);
  await fetch(`${toy.url}/control/break`, { method: 'POST' });

  const h = await buildTestApp({
    config: { alertsChannelId: ALERTS, approverIds: [APPROVER], approvalExpiryMinutes: 15 },
    model: restartingModel(),
    toyServiceUrl: toy.url,
    ...overrides,
  });
  t.after(h.close);

  assert.equal((await h.sendSignedEvent(alertMessage())).status, 200);
  await h.app.drain();

  const posts = h.slack.callsTo('chat.postMessage');
  const approval = posts.find((p) => p.blocks?.some((b) => b.type === 'actions'));
  assert.ok(approval, 'no approval message with buttons was posted');
  const buttons = approval.blocks.find((b) => b.type === 'actions').elements;
  return { toy, h, approval, buttons, approvalId: buttons[0].value, messageTs: '1764817300.001' };
}

// A block_actions click in the shape Slack documents: a form body with one `payload`
// field holding JSON, signed over the raw form body.
function clickPayload({ action, approvalId, userId = APPROVER, messageTs }) {
  return {
    type: 'block_actions',
    team: { id: 'T0TEAM', domain: 'example' },
    user: { id: userId, username: 'approver', team_id: 'T0TEAM' },
    api_app_id: 'A0APP',
    token: 'deprecated-verification-token',
    container: { type: 'message', message_ts: messageTs, channel_id: ALERTS, is_ephemeral: false },
    trigger_id: '12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3',
    channel: { id: ALERTS, name: 'alerts' },
    message: { bot_id: 'B0BOT', type: 'message', text: 'Approval needed', user: 'U0BOT', ts: messageTs, thread_ts: ALERT_TS },
    response_url: 'https://hooks.example.invalid/actions/A0APP/1/xyz',
    actions: [{
      action_id: action, block_id: 'approval', type: 'button', value: approvalId,
      text: { type: 'plain_text', text: action === 'approve' ? 'Approve' : 'Deny', emoji: true },
      action_ts: '1764817400.000100',
    }],
  };
}

function sendClick(h, payload, { secret = TEST_SECRET, signature } = {}) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(h.deps.clock() / 1000));
  return h.post('/slack/interactions', body, {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': signature ?? sign({ secret, timestamp: ts, body }),
  });
}

test('a model calling restart_service gets an approval message with two buttons, and the toy service is not restarted', async (t) => {
  const { toy, approval, buttons, approvalId } = await withPendingApproval(t);

  assert.equal(approval.channel, ALERTS);
  assert.equal(approval.thread_ts, ALERT_TS);
  const shown = JSON.stringify(approval.blocks);
  assert.match(shown, /checkout/);
  assert.ok(shown.includes(REASON), 'the agent\'s reason is not in the approval message');

  assert.deepEqual(buttons.map((b) => [b.type, b.action_id, b.text.text]), [
    ['button', 'approve', 'Approve'],
    ['button', 'deny', 'Deny'],
  ]);
  assert.match(approvalId, /^apr_[A-Za-z0-9-]+$/);
  assert.equal(buttons[1].value, approvalId, 'both buttons carry only the approval ID');

  assert.equal(await health(toy), 503, 'the toy service was restarted without an approval');
});

test('an approver\'s signed Approve click gets 200, the toy service is healthy again, and the result posts in the thread', async (t) => {
  const { toy, h, approvalId, messageTs } = await withPendingApproval(t);
  const before = h.slack.callsTo('chat.postMessage').length;

  const res = await sendClick(h, clickPayload({ action: 'approve', approvalId, messageTs }));
  assert.equal(res.status, 200);
  await h.app.drain();

  assert.equal(await health(toy), 200);
  const after = h.slack.callsTo('chat.postMessage').slice(before);
  assert.equal(after.length, 1);
  assert.equal(after[0].channel, ALERTS);
  assert.equal(after[0].thread_ts, ALERT_TS);
  assert.match(after[0].text, /restart_service/);
  assert.match(after[0].text, /status: ok/);
});

test('an approver\'s Deny leaves the toy service broken and closes the approval as denied', async (t) => {
  const { toy, h, approvalId, messageTs } = await withPendingApproval(t);
  const before = h.slack.callsTo('chat.postMessage').length;

  assert.equal((await sendClick(h, clickPayload({ action: 'deny', approvalId, messageTs }))).status, 200);
  await h.app.drain();

  assert.equal(await health(toy), 503);
  assert.equal(h.slack.callsTo('chat.postMessage').length, before, 'a deny posted a result');
  assert.equal(h.logs().find((l) => l.stage === 'denied')?.approval_id, approvalId);

  // Denied is final: an Approve on the same approval afterwards runs nothing.
  assert.equal((await sendClick(h, clickPayload({ action: 'approve', approvalId, messageTs }))).status, 200);
  await h.app.drain();
  assert.equal(await health(toy), 503);
  assert.equal(h.logs().filter((l) => l.stage === 'write_run').length, 0);
});

test('an unsigned or wrongly signed click gets 401 and changes nothing', async (t) => {
  const { toy, h, approvalId, messageTs } = await withPendingApproval(t);
  const click = clickPayload({ action: 'approve', approvalId, messageTs });
  const callsBefore = h.slack.calls.length;

  const unsigned = await h.post('/slack/interactions', new URLSearchParams({ payload: JSON.stringify(click) }).toString(), {
    'content-type': 'application/x-www-form-urlencoded',
  });
  assert.equal(unsigned.status, 401);
  assert.equal((await sendClick(h, click, { secret: 'not-the-signing-secret' })).status, 401);
  await h.app.drain();

  assert.equal(await health(toy), 503);
  assert.equal(h.slack.calls.length, callsBefore, 'a rejected click reached Slack');
  assert.ok(!h.logs().some((l) => ['approved', 'denied', 'write_run'].includes(l.stage)));
});

for (const [action, verdict] of [['approve', 'Approved'], ['deny', 'Denied']]) {
  test(`the approval message is updated to name who ${action === 'approve' ? 'approved' : 'denied'} it, without buttons`, async (t) => {
    const { h, approvalId, messageTs } = await withPendingApproval(t);

    await sendClick(h, clickPayload({ action, approvalId, messageTs }));
    await h.app.drain();

    const updates = h.slack.callsTo('chat.update');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].channel, ALERTS);
    assert.equal(updates[0].ts, messageTs);
    assert.match(updates[0].text, new RegExp(`${verdict} by <@${APPROVER}>`));
    assert.ok(updates[0].blocks.length > 0, 'chat.update without blocks would drop the summary');
    assert.ok(!updates[0].blocks.some((b) => b.type === 'actions'), 'the buttons are still on the message');
  });
}

test('the logs show approval requested, approved, and write run, in that order', async (t) => {
  const { h, approvalId, messageTs } = await withPendingApproval(t);
  await sendClick(h, clickPayload({ action: 'approve', approvalId, messageTs }));
  await h.app.drain();

  const stages = h.logs().filter((l) => l.approval_id === approvalId).map((l) => l.stage)
    .filter((s) => ['approval_requested', 'approved', 'write_run'].includes(s));
  assert.deepEqual(stages, ['approval_requested', 'approved', 'write_run']);
  const run = h.logs().find((l) => l.stage === 'write_run');
  assert.equal(run.tool, 'restart_service');
  assert.equal(run.service, 'checkout');
  assert.ok(!h.logLines.some((l) => l.includes('deprecated-verification-token') || l.includes('hooks.example.invalid')),
    'the click payload\'s token or response_url was logged');
});

test('the click is acknowledged before the approval work runs', async (t) => {
  let releaseUpdate;
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  const slack = recordingSlack({ 'chat.update': async () => { await updateGate; return { ok: true }; } });
  const { toy, h, approvalId, messageTs } = await withPendingApproval(t, { slack });

  const res = await sendClick(h, clickPayload({ action: 'approve', approvalId, messageTs }));
  assert.equal(res.status, 200, 'the click waited on the approval work');
  assert.equal(await health(toy), 503);

  releaseUpdate();
  await h.app.drain();
  assert.equal(await health(toy), 200);
});

test('a malformed click (no payload field) gets 400 and changes nothing', async (t) => {
  const { toy, h } = await withPendingApproval(t);
  const body = 'not_payload=1';
  const ts = String(Math.floor(h.deps.clock() / 1000));
  const res = await h.post('/slack/interactions', body, {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': sign({ secret: TEST_SECRET, timestamp: ts, body }),
  });
  assert.equal(res.status, 400);
  await h.app.drain();
  assert.equal(await health(toy), 503);
});

test('restart_service on a service other than the toy service returns a tool error to the model and creates no approval', async (t) => {
  const model = scriptedModel(async ({ prompt }) => {
    const toolMessages = prompt.filter((m) => m.role === 'tool');
    if (toolMessages.length === 0) return toolCallStep('restart_service', { service: 'payments', reason: REASON });
    const output = toolMessages[0].content[0].output;
    return { ...toolCallStep('unused'), content: [{ type: 'text', text: `Tool said: ${output.type} ${output.value}` }], finishReason: { unified: 'stop', raw: 'stop' } };
  });
  const h = await buildTestApp({ config: { alertsChannelId: ALERTS, approverIds: [APPROVER] }, model });
  t.after(h.close);

  assert.equal((await h.sendSignedEvent(alertMessage('Ev0620'))).status, 200);
  await h.app.drain();

  const posts = h.slack.callsTo('chat.postMessage');
  assert.equal(posts.length, 1);
  assert.ok(!posts[0].blocks, 'an approval message was posted');
  assert.match(posts[0].text, /^Tool said: error-text .*payments/);
  assert.ok(!h.logs().some((l) => l.stage === 'approval_requested'));
});
