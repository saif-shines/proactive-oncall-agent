// Interactions endpoint: a button click arrives as a form-encoded body with one field,
// `payload`, that holds JSON. The app has already verified the signature over the raw
// form body with the same check as events. This returns the HTTP response at once and
// passes block_actions clicks to the approvals after the response is sent.
//
// ctx: { log, approvals, inBackground }
// Only the action ID, the button value (the approval ID) and the clicker's user ID are
// read. The rest of the payload, which includes the deprecated `token` and a
// `response_url`, is never logged.
export function handleInteraction(rawBody, { log, approvals, inBackground }) {
  const raw = new URLSearchParams(rawBody).get('payload');
  if (raw === null) {
    log('rejected', { reason: 'missing_payload' });
    return { status: 400, body: { error: 'missing_payload' } };
  }
  const payload = JSON.parse(raw); // a SyntaxError becomes a 400 in app.js
  const userId = payload?.user?.id;
  const action = payload?.actions?.[0];
  log('verified', { interaction_type: payload?.type, user: userId, action: action?.action_id, approval_id: action?.value });

  if (payload?.type !== 'block_actions' || !action) {
    log('click_ignored', { interaction_type: payload?.type, reason: 'not_a_button_click' });
    return { status: 200, body: {} };
  }
  inBackground(() => approvals.decide({ approvalId: action.value, action: action.action_id, userId }));
  return { status: 200, body: {} };
}
