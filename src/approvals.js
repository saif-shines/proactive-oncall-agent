import { randomUUID } from 'node:crypto';

// Approvals: a write tool call waits here until an approver answers it.
//
// The approvals table holds the tool and its arguments, the thread, the requester and
// the state: pending, approved, denied or expired. The button on the approval message
// carries only the approval ID, so a click can choose approve or deny but never which
// tool runs or with what arguments: those come from this table.
//
// deps: { db, slack, log, clock, config, runWrite }
//   runWrite(toolName, input) runs an approved write tool (see tools.js).
//   config.approvalExpiryMinutes sets expires_at on each new approval.
export function createApprovals({ db, slack, log, clock, config, runWrite }) {
  db.exec(`CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    args TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    message_ts TEXT,
    event_id TEXT,
    requested_by TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_by TEXT,
    decided_at INTEGER
  )`);
  const insert = db.prepare(`INSERT INTO approvals (id, tool, args, channel, thread_ts, event_id, requested_by, created_at, expires_at)
    VALUES (:id, :tool, :args, :channel, :thread_ts, :event_id, :requested_by, :created_at, :expires_at)`);
  const setMessageTs = db.prepare('UPDATE approvals SET message_ts = :message_ts WHERE id = :id');
  const byId = db.prepare('SELECT * FROM approvals WHERE id = :id');
  // The state moves at most once: only a pending row changes, so a second click finds none.
  const close = db.prepare(`UPDATE approvals SET state = :state, decided_by = :user, decided_at = :now
    WHERE id = :id AND state = 'pending'`);

  // Expiry is a state move like any other: only a pending row past its expires_at changes.
  const expireStmt = db.prepare(`UPDATE approvals SET state = 'expired', decided_at = :now
    WHERE id = :id AND state = 'pending' AND expires_at <= :now`);
  const stale = db.prepare(`SELECT id FROM approvals WHERE state = 'pending' AND expires_at <= :now`);

  // A row with its arguments parsed, or undefined.
  function load(id) {
    const row = byId.get({ id });
    return row && { ...row, input: JSON.parse(row.args) };
  }

  const expiryMs = (config.approvalExpiryMinutes ?? 15) * 60_000;
  const approverIds = new Set(config.approverIds ?? []);

  // Records a write tool call as a pending approval and posts the request in the thread.
  async function request({ task, toolName, input }) {
    const id = `apr_${randomUUID()}`;
    const now = clock();
    insert.run({
      id, tool: toolName, args: JSON.stringify(input ?? {}), channel: task.channel, thread_ts: task.threadTs,
      event_id: task.eventId ?? null, requested_by: task.event?.user ?? null, created_at: now, expires_at: now + expiryMs,
    });
    const posted = await slack.postMessage({
      channel: task.channel,
      threadTs: task.threadTs,
      text: `Approval needed: ${toolName} ${input?.service ?? ''}`.trim(),
      blocks: requestBlocks({ id, toolName, input }),
    });
    setMessageTs.run({ id, message_ts: posted.ts });
    log('approval_requested', { event_id: task.eventId, approval_id: id, tool: toolName, service: input?.service, channel: task.channel, ts: posted.ts });
    return id;
  }

  // Handles an Approve or Deny click. Only the action, the approval ID and the clicker's
  // user ID are read from the click.
  async function decide({ approvalId, action, userId }) {
    const closing = CLOSE_BY_ACTION[action];
    if (!closing) {
      log('click_ignored', { approval_id: approvalId, user: userId, reason: 'unknown_action' });
      return;
    }
    if (!approverIds.has(userId)) {
      log('click_ignored', { approval_id: approvalId, user: userId, reason: 'not_an_approver' });
      return;
    }
    if (await expire(approvalId, clock())) {
      log('click_ignored', { approval_id: approvalId, user: userId, reason: 'expired' });
      return;
    }
    const { state, label } = closing;
    const changed = close.run({ id: approvalId, state, user: userId, now: clock() }).changes === 1;
    if (!changed) {
      log('click_ignored', { approval_id: approvalId, user: userId, reason: byId.get({ id: approvalId }) ? 'not_pending' : 'unknown_approval' });
      return;
    }
    const row = load(approvalId);
    const { input } = row;
    log(state, { event_id: row.event_id, approval_id: row.id, tool: row.tool, user: userId });

    await updateMessage(row, {
      text: `${label} by <@${userId}>: ${row.tool} ${input.service ?? ''}`.trim(),
      blocks: closedBlocks({ row, input, verdict: `*${label}* by <@${userId}>.` }),
    });
    if (state !== 'approved') return;

    let text;
    try {
      const result = await runWrite(row.tool, input);
      log('write_run', { event_id: row.event_id, approval_id: row.id, tool: row.tool, service: input.service, http_status: result.http_status, status: result.status });
      text = `Ran \`${row.tool}\` on \`${escapeMrkdwn(input.service ?? '')}\` after <@${userId}> approved it. The service now reports status: ${escapeMrkdwn(String(result.status ?? result.http_status))}.`;
    } catch (err) {
      log('write_failed', { event_id: row.event_id, approval_id: row.id, tool: row.tool, message: err.message });
      text = `\`${row.tool}\` failed after <@${userId}> approved it: ${escapeMrkdwn(err.message)}. A person should take a look.`;
    }
    const posted = await slack.postMessage({ channel: row.channel, threadTs: row.thread_ts, text });
    log('reply_posted', { event_id: row.event_id, channel: row.channel, thread_ts: row.thread_ts, ts: posted.ts });
  }

  // Moves one approval to expired if it is pending and past its expiry, then updates its
  // message. Returns true if this call expired it.
  async function expire(id, now) {
    if (expireStmt.run({ id, now }).changes !== 1) return false;
    const row = load(id);
    const { input } = row;
    log('expired', { event_id: row.event_id, approval_id: row.id, tool: row.tool });
    await updateMessage(row, {
      text: `Expired with no answer: ${row.tool} ${input.service ?? ''}`.trim(),
      blocks: closedBlocks({ row, input, verdict: '*Expired* with no answer. Nothing ran.' }),
    });
    return true;
  }

  // The state has already moved, so a failed update is logged and the caller goes on.
  async function updateMessage(row, { text, blocks }) {
    try {
      await slack.updateMessage({ channel: row.channel, ts: row.message_ts, text, blocks });
    } catch (err) {
      log('update_failed', { event_id: row.event_id, approval_id: row.id, state: row.state, message: err.message });
    }
  }

  // Expires every pending approval past its expiry. The app runs this on a timer.
  async function sweep() {
    const now = clock();
    for (const { id } of stale.all({ now })) await expire(id, now);
  }

  return { request, decide, sweep };
}

// What an Approve or Deny click moves a pending approval to, and the label its message shows.
const CLOSE_BY_ACTION = {
  approve: { state: 'approved', label: 'Approved' },
  deny: { state: 'denied', label: 'Denied' },
};

// The model writes the reason and the service name, so escape them: a model-written
// <!channel> must not ping the channel.
function escapeMrkdwn(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function summary({ toolName, input }) {
  return {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `\`${toolName}\` on \`${escapeMrkdwn(input?.service ?? 'unknown')}\`\n*Reason:* ${escapeMrkdwn(input?.reason ?? 'none given')}`,
    },
  };
}

function requestBlocks({ id, toolName, input }) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: '*Approval needed* before the agent runs a write tool.' } },
    summary({ toolName, input }),
    {
      type: 'actions',
      block_id: 'approval',
      elements: [
        { type: 'button', action_id: 'approve', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: id },
        { type: 'button', action_id: 'deny', style: 'danger', text: { type: 'plain_text', text: 'Deny' }, value: id },
      ],
    },
  ];
}

// The updated message has no actions block, so the buttons are gone.
function closedBlocks({ row, input, verdict }) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: verdict } },
    summary({ toolName: row.tool, input }),
  ];
}
