// Slack Web API client on plain fetch. No SDK.
//
// Two layers:
//   createSlackTransport({ token }) does the HTTP: POST https://slack.com/api/<method>
//     with a JSON body and a Bearer token, and returns the parsed JSON. Only server.js uses it.
//   slackApi(transport) adds the policy the app relies on: check `ok`, treat
//     `already_reacted` as success, and name each method's arguments. Tests pass a
//     recording transport, so this policy runs under test.
export class SlackApiError extends Error {
  constructor(method, error) {
    super(`Slack ${method} failed: ${error}`);
    this.method = method;
    this.error = error;
  }
}

export function createSlackTransport({ token, fetch = globalThis.fetch, baseUrl = 'https://slack.com/api' }) {
  return {
    async call(method, args = {}) {
      const res = await fetch(`${baseUrl}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
      });
      // Slack reports errors inside the JSON with ok:false, so read the body whatever the status.
      try {
        return await res.json();
      } catch {
        return { ok: false, error: `http_${res.status}` };
      }
    },
  };
}

// The bot identity the dry-run client's auth.test returns. The fake-Slack script's
// self-echo uses these IDs by default.
export const DRY_RUN_IDENTITY = { user_id: 'U0DRYRUN', bot_id: 'B0DRYRUN', team_id: 'T0DRYRUN' };

// The transport server.js uses when SLACK_BOT_TOKEN is empty. It sends nothing: it writes
// one log line per Web API call and answers like Slack would, so the app runs with no
// Slack app at all. write is a line sink, like the app's logger.
export function createDryRunTransport({ write = (line) => process.stdout.write(line + '\n'), clock = Date.now } = {}) {
  let n = 0;
  return {
    async call(method, args = {}) {
      write(JSON.stringify({
        time: new Date(clock()).toISOString(), stage: 'slack_dry_run', method,
        channel: args.channel, thread_ts: args.thread_ts, ts: args.ts, timestamp: args.timestamp,
        name: args.name, text: args.text,
      }));
      if (method === 'auth.test') return { ok: true, ...DRY_RUN_IDENTITY };
      if (method === 'chat.postMessage') {
        n += 1;
        return { ok: true, channel: args.channel, ts: `${Math.floor(clock() / 1000)}.${String(n).padStart(6, '0')}` };
      }
      if (method === 'chat.update') return { ok: true, channel: args.channel, ts: args.ts };
      return { ok: true };
    },
  };
}

export function slackApi(transport) {
  async function call(method, args) {
    const body = await transport.call(method, args);
    if (!body?.ok) throw new SlackApiError(method, body?.error ?? 'unknown_error');
    return body;
  }

  return {
    // Returns { userId, botId }: the bot's user ID (matches event.user and <@...> mentions)
    // and its bot ID (matches event.bot_id).
    // Throws a startup error that names Slack's error code and the env var, never the token.
    async authTest() {
      let body;
      try {
        body = await call('auth.test', {});
      } catch (err) {
        if (!(err instanceof SlackApiError)) throw err;
        throw new Error(`Startup stopped: Slack auth.test failed with "${err.error}". Check SLACK_BOT_TOKEN.`);
      }
      if (!body.bot_id || !body.user_id) {
        throw new Error('Startup stopped: auth.test returned no bot_id. SLACK_BOT_TOKEN must be a bot token (xoxb-).');
      }
      return { userId: body.user_id, botId: body.bot_id };
    },

    // Returns the posted message's ts, which chat.update needs later.
    async postMessage({ channel, text, threadTs, blocks }) {
      const body = await call('chat.postMessage', { channel, text, thread_ts: threadTs, blocks });
      return { channel: body.channel, ts: body.ts };
    },

    async updateMessage({ channel, ts, text, blocks }) {
      return call('chat.update', { channel, ts, text, blocks });
    },

    // The argument is `timestamp`, not `ts`. Adding a reaction that is already there
    // is success: a retried trigger must not fail on it.
    async addReaction({ channel, timestamp, name }) {
      try {
        await call('reactions.add', { channel, timestamp, name });
        return { added: true };
      } catch (err) {
        if (err instanceof SlackApiError && err.error === 'already_reacted') return { added: false };
        throw err;
      }
    },
  };
}
