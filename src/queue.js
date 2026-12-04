// The task list and its one worker. A delivered trigger becomes a row in `tasks`;
// the worker takes the oldest queued row, runs it, and moves on. One worker keeps the
// order of investigations easy to follow in the logs.
//
// run(task) may return a short summary string. The next task gets it as
// task.previous = { summary }, so the agent can say whether the two look related.
// A failed task leaves summary null; the first task ever has no task.previous.
export function createQueue({ db, run, log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT,
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    summary TEXT
  )`);
  const insert = db.prepare(
    'INSERT INTO tasks (event_id, channel, ts, payload) VALUES (:event_id, :channel, :ts, :payload) RETURNING id',
  );
  const next = db.prepare(`SELECT * FROM tasks WHERE state = 'queued' ORDER BY id LIMIT 1`);
  const setState = db.prepare('UPDATE tasks SET state = :state, error = :error WHERE id = :id');
  const setSummary = db.prepare('UPDATE tasks SET summary = :summary WHERE id = :id');
  const lastFinished = db.prepare(
    `SELECT summary FROM tasks WHERE state IN ('done', 'failed') AND id < :id ORDER BY id DESC LIMIT 1`,
  );

  let loop = null;

  // Records the task. The worker starts on a later turn of the event loop, so the
  // caller can send its HTTP response first.
  function enqueue({ eventId, channel, ts, event }) {
    const { id } = insert.get({ event_id: eventId ?? null, channel, ts, payload: JSON.stringify(event) });
    log('queued', { event_id: eventId, channel, task_id: id });
    setImmediate(kick);
    return id;
  }

  function kick() {
    loop ??= work().finally(() => { loop = null; });
    return loop;
  }

  async function work() {
    for (let row = next.get(); row; row = next.get()) {
      setState.run({ id: row.id, state: 'running', error: null });
      const event = JSON.parse(row.payload);
      // A thread reply's answers go in its parent's thread; Slack wants the parent's ts.
      const task = { id: row.id, eventId: row.event_id, channel: row.channel, ts: row.ts, threadTs: event.thread_ts ?? row.ts, event };
      const previous = lastFinished.get({ id: row.id });
      if (previous) task.previous = { summary: previous.summary ?? null };
      log('started', { event_id: task.eventId, channel: task.channel, task_id: task.id });
      let outcome = 'done';
      try {
        const summary = await run(task);
        if (typeof summary === 'string') setSummary.run({ id: row.id, summary });
        setState.run({ id: row.id, state: 'done', error: null });
      } catch (err) {
        outcome = 'failed';
        setState.run({ id: row.id, state: 'failed', error: err.message });
        log('task_failed', { event_id: task.eventId, task_id: task.id, message: err.message });
      }
      log('finished', { event_id: task.eventId, channel: task.channel, task_id: task.id, outcome });
    }
  }

  // Resolves when no task is queued and the worker is idle.
  async function drain() {
    while (loop || next.get()) await kick();
  }

  return { enqueue, drain };
}
