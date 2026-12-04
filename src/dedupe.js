// The dedupe store: one SQLite table of the triggers that have already woken the agent.
// createDedupe returns the isDuplicate(payload) hook for the events endpoint.
// It returns false and records the trigger the first time, or a reason string after.
export function createDedupe({ db, clock = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS seen_triggers (
    key TEXT PRIMARY KEY,
    event_id TEXT,
    seen_at INTEGER NOT NULL
  )`);
  // Two keys per trigger: the event ID catches a retry or a resend, and channel plus ts
  // catches one @mention that arrives as both `message` and `app_mention` with
  // different event IDs.
  const record = db.prepare('INSERT OR IGNORE INTO seen_triggers (key, event_id, seen_at) VALUES (:key, :event_id, :seen_at)');

  // Both keys are written, so a later retry of either event ID is caught by its own key.
  return function isDuplicate(payload) {
    const eventId = payload.event_id ?? null;
    const { channel, ts } = payload.event ?? {};
    const seenAt = clock();
    const byId = eventId ? record.run({ key: `event:${eventId}`, event_id: eventId, seen_at: seenAt }).changes === 0 : false;
    const byTs = channel && ts ? record.run({ key: `msg:${channel}:${ts}`, event_id: eventId, seen_at: seenAt }).changes === 0 : false;
    if (byId) return 'event_id';
    if (byTs) return 'channel_ts';
    return false;
  };
}
