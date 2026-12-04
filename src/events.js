// Events endpoint: answers url_verification, runs the routing rule, drops duplicates of
// delivered triggers, and puts the rest on the queue. It returns the HTTP response at
// once; the agent runs later, on the worker.
//
// ctx: { log, identity, config, route, enqueue, runEffects, isDuplicate }
//   isDuplicate(payload) is the dedupe hook, called only for delivered triggers.
//   It returns false, or a reason string when the trigger was seen before.

export function handleEvent(payload, ctx) {
  const { log, identity, config, route, enqueue, runEffects, isDuplicate } = ctx;
  if (payload.type === 'url_verification') {
    log('url_verification');
    return { status: 200, body: { challenge: payload.challenge } };
  }
  const event = payload.event ?? {};
  const eventId = payload.event_id;
  log('verified', { event_id: eventId, channel: event.channel, event_type: event.type });

  // Routing runs first and dedupe second, so only delivered triggers are recorded.
  // If dedupe ran first, a dropped event would use up its channel+ts key: a mention
  // outside the alerts channel arrives as a `message` the rule drops and an
  // `app_mention` it delivers, with the same channel and ts, and the mention would be
  // lost. The routing rule is pure, so routing a duplicate again costs nothing.
  const result = route(event, identity, config);
  if (result.decision !== 'deliver') {
    log('dropped', { event_id: eventId, channel: event.channel, reason: result.reason });
    return { status: 200, body: {} };
  }

  const duplicate = isDuplicate(payload);
  if (duplicate) {
    log('deduped', { event_id: eventId, channel: event.channel, reason: duplicate });
    return { status: 200, body: {} };
  }

  log('delivered', { event_id: eventId, channel: event.channel, reason: result.reason });
  enqueue({ eventId, channel: event.channel, ts: event.ts, event });
  runEffects(result.effects, { eventId, channel: event.channel, ts: event.ts });
  return { status: 200, body: {} };
}
