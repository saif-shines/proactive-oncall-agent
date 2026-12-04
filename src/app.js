import { DatabaseSync } from 'node:sqlite';
import { createAgent } from './agent.js';
import { createApprovals } from './approvals.js';
import { createDedupe } from './dedupe.js';
import { handleEvent } from './events.js';
import { createLogger } from './log.js';
import { createQueue } from './queue.js';
import { route } from './routing.js';
import { verify } from './signature.js';
import { slackApi } from './slack-client.js';
import { createReadTools, createWriteTools } from './tools.js';
import { handleInteraction } from './interactions.js';

// Builds the app from its dependencies and returns the HTTP handler plus drain().
// deps: { slack, model, clock, dbPath, config, toyServiceUrl, log, tools, timers }
//   slack is a transport with call(method, args) -> Slack's JSON (see slack-client.js).
//   model is an AI SDK language model object.
//   clock() returns the current time in milliseconds.
//   log is an optional line sink; the default writes to stdout.
//   tools is an optional map of AI SDK tools; the default is the read and write tools against
//     toyServiceUrl. Approved writes always run against toyServiceUrl.
//   timers is an optional { setInterval, clearInterval } for the approval sweep; the default
//     is the global timers, unref'd so the sweep never keeps the process alive.
//   config.approvalSweepSeconds sets how often the sweep runs (default 30).
// Resolves once auth.test has returned the bot's identity; rejects if it fails.
export async function createApp(deps) {
  const { config, clock } = deps;
  const log = createLogger({
    write: deps.log,
    clock,
    secrets: [config.signingSecret, config.botToken, config.modelApiKey],
  });

  const slack = slackApi(deps.slack);
  const identity = await slack.authTest();
  log('auth_ok', { bot_user_id: identity.userId, bot_id: identity.botId });

  const db = new DatabaseSync(deps.dbPath ?? ':memory:');
  const writeTools = createWriteTools({ baseUrl: deps.toyServiceUrl });
  const approvals = createApprovals({ db, slack, log, clock, config, runWrite: writeTools.run });
  const tools = deps.tools ?? { ...createReadTools({ baseUrl: deps.toyServiceUrl }), ...writeTools.tools };
  const investigate = createAgent({ model: deps.model, slack, log, tools, maxSteps: config.maxSteps, alertsChannelId: config.alertsChannelId, requestApproval: approvals.request });
  const queue = createQueue({ db, run: investigate, log });
  const isDuplicate = createDedupe({ db, clock });

  // Work in flight outside the queue. drain() waits for all of it.
  const pending = new Set();
  // Tracks a promise in `pending` until it settles, and logs its failure as `stage`.
  function track(promise, stage, fields = {}) {
    const p = promise
      .catch((err) => log(stage, { ...fields, message: err.message }))
      .finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }

  // Effects from the routing rule run after the response is sent and never block it.
  function runEffects(effects, { eventId, channel, ts }) {
    for (const effect of effects) {
      if (effect.type !== 'react') continue;
      track(
        slack.addReaction({ channel, timestamp: ts, name: effect.name })
          .then(({ added }) => log('reacted', { event_id: eventId, channel, name: effect.name, already: !added || undefined })),
        'effect_failed', { event_id: eventId, channel, effect: effect.type },
      );
    }
  }

  // Runs work after the response is sent. The promise joins `pending` at once, so drain()
  // waits for it even before it starts.
  function inBackground(work) {
    track(new Promise((resolve) => setImmediate(resolve)).then(work), 'background_failed');
  }

  const routes = {
    'POST /slack/events': (rawBody) => handleEvent(JSON.parse(rawBody), {
      log, identity, config, route, runEffects,
      enqueue: queue.enqueue,
      isDuplicate,
    }),
    'POST /slack/interactions': (rawBody) => handleInteraction(rawBody, { log, approvals, inBackground }),
  };

  async function handler(req, res) {
    try {
      const endpoint = routes[`${req.method} ${req.url.split('?')[0]}`];
      if (!endpoint) return send(res, { status: 404, body: { error: 'not_found' } });

      const rawBody = await readBody(req);
      log('received', { path: req.url, event_id: peekEventId(rawBody), retry_num: req.headers['x-slack-retry-num'] });

      const check = verify({ rawBody, headers: req.headers, secret: config.signingSecret, nowMs: clock() });
      if (!check.valid) {
        log('rejected', { reason: check.reason });
        return send(res, { status: 401, body: { error: check.reason } });
      }

      let result;
      try {
        result = endpoint(rawBody);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        log('rejected', { reason: 'bad_json' });
        return send(res, { status: 400, body: { error: 'bad_json' } });
      }
      send(res, result);
    } catch (err) {
      log('error', { message: err.message });
      if (!res.headersSent) send(res, { status: 500, body: { error: 'internal' } });
    }
  }

  // Resolves when the queue is empty, the worker is idle and no effect is in flight.
  async function drain() {
    while (pending.size) await Promise.allSettled([...pending]);
    await queue.drain();
    while (pending.size) await Promise.allSettled([...pending]);
  }

  // The sweep expires approvals nobody answered. A click checks expiry too, so the sweep
  // only has to keep the messages honest.
  function sweepApprovals() {
    return track(approvals.sweep(), 'sweep_failed');
  }
  const timers = deps.timers ?? { setInterval, clearInterval };
  const sweepTimer = timers.setInterval(sweepApprovals, (config.approvalSweepSeconds ?? 30) * 1000);
  sweepTimer?.unref?.();

  // Stops the periodic sweep so the process can exit.
  function close() {
    timers.clearInterval(sweepTimer);
  }

  return { handler, drain, sweepApprovals, close };
}

// For the log line only: the event ID if the body is JSON that has one. Verification
// still runs over the raw bytes.
function peekEventId(rawBody) {
  try {
    return JSON.parse(rawBody)?.event_id;
  } catch {
    return undefined;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, { status, body }) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ?? {}));
}
