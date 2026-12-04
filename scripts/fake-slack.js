// The fake-Slack script: signs canned requests with the server's own signing helper and
// sends them to a running server, so you can try the flow before you create a Slack app.
//
//   node --env-file-if-exists=.env scripts/fake-slack.js <scenario> [approvalId userId]
//   npm run fake-slack -- <scenario> [approvalId userId]
//
// Scenarios: message, mention, duplicate, retry, self-echo, approval-click, or all (in that
// order). It prints one line per request with its HTTP status, and exits 1 if any request
// did not get 200.
//
// Env: SLACK_SIGNING_SECRET and ALERTS_CHANNEL_ID, as the server reads them.
//   FAKE_SLACK_URL           default http://127.0.0.1:$PORT (PORT defaults to 3000)
//   FAKE_SLACK_BOT_USER_ID   the bot's user ID for the self-echo; defaults to the dry-run bot
//   FAKE_SLACK_BOT_ID        the bot's bot ID for the self-echo; defaults to the dry-run bot
//   FAKE_SLACK_USER_ID       the person who posts; defaults to the first of APPROVER_IDS
//   FAKE_SLACK_OTHER_CHANNEL the channel for the mention and the duplicate; default C0OTHER
import { randomBytes } from 'node:crypto';
import { sign } from '../src/signature.js';
import { DRY_RUN_IDENTITY } from '../src/slack-client.js';

const env = process.env;
const url = env.FAKE_SLACK_URL || `http://127.0.0.1:${env.PORT || 3000}`;
const secret = env.SLACK_SIGNING_SECRET;
const alerts = env.ALERTS_CHANNEL_ID;
const other = env.FAKE_SLACK_OTHER_CHANNEL || 'C0OTHER';
const botUserId = env.FAKE_SLACK_BOT_USER_ID || DRY_RUN_IDENTITY.user_id;
const botId = env.FAKE_SLACK_BOT_ID || DRY_RUN_IDENTITY.bot_id;
const person = env.FAKE_SLACK_USER_ID || (env.APPROVER_IDS || '').split(',')[0].trim() || 'U0PERSON';
const team = 'T0FAKE';

const SCENARIOS = {
  // A person posts an alert in the alerts channel: the agent should get eyes and investigate.
  async message() {
    await sendEvent('message', envelope(messageEvent(alerts, 'checkout is returning 500s since the last deploy')));
  },
  // A person @mentions the bot in another channel: Slack sends an app_mention event.
  async mention() {
    await sendEvent('mention', envelope({ ...messageEvent(other, `<@${botUserId}> is checkout healthy?`), type: 'app_mention' }));
  },
  // One @mention outside the alerts channel arrives twice: as `message` and as
  // `app_mention`, with different event IDs and the same channel and ts. Both get 200;
  // only the first wakes the agent.
  async duplicate() {
    const event = messageEvent(other, `<@${botUserId}> checkout looks slow`);
    await sendEvent('duplicate', envelope(event));
    await sendEvent('duplicate', envelope({ ...event, type: 'app_mention' }));
  },
  // Slack retries a trigger it thinks failed: the same body with x-slack-retry-num.
  // Both get 200; only the first wakes the agent.
  async retry() {
    const body = JSON.stringify(envelope(messageEvent(alerts, 'checkout health check failing')));
    await send('retry', '/slack/events', body, 'application/json');
    await send('retry', '/slack/events', body, 'application/json', { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' });
  },
  // The bot's own message in the alerts channel comes back as an event. Dropped: no eyes.
  async 'self-echo'() {
    const event = { ...messageEvent(alerts, 'Investigating.'), user: botUserId, bot_id: botId };
    await sendEvent('self-echo', envelope(event));
  },
  // A click on the Approve button of an approval message, as a block_actions payload.
  async 'approval-click'(approvalId = 'no-such-approval', userId = person) {
    const payload = {
      type: 'block_actions',
      team: { id: team },
      user: { id: userId },
      channel: { id: alerts },
      container: { type: 'message', channel_id: alerts, message_ts: newTs() },
      actions: [{ type: 'button', action_id: 'approve', block_id: 'approval', value: approvalId, action_ts: newTs() }],
    };
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    await send('approval-click', '/slack/interactions', body, 'application/x-www-form-urlencoded');
  },
};

const ORDER = ['message', 'mention', 'duplicate', 'retry', 'self-echo', 'approval-click'];

function newTs() {
  return `${Math.floor(Date.now() / 1000)}.${String(randomBytes(3).readUIntBE(0, 3) % 1_000_000).padStart(6, '0')}`;
}

function messageEvent(channel, text) {
  return { type: 'message', channel, user: person, text, ts: newTs(), channel_type: 'channel' };
}

function envelope(event) {
  return {
    type: 'event_callback', team_id: team, api_app_id: 'A0FAKE',
    event_id: `Ev${randomBytes(5).toString('hex').toUpperCase()}`, event_time: Math.floor(Date.now() / 1000), event,
  };
}

let failures = 0;

function sendEvent(name, payload) {
  return send(name, '/slack/events', JSON.stringify(payload), 'application/json');
}

// Signs the raw body exactly as the server checks it, then prints the status.
async function send(name, path, body, contentType, extraHeaders = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const res = await fetch(url + path, {
    method: 'POST',
    body,
    headers: {
      'content-type': contentType,
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': sign({ secret, timestamp, body }),
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(5000),
  });
  await res.text();
  const retry = extraHeaders['x-slack-retry-num'] ? ` (retry ${extraHeaders['x-slack-retry-num']})` : '';
  console.log(`${name.padEnd(15)} POST ${path}${retry} -> ${res.status}`);
  if (res.status !== 200) failures += 1;
}

const [name, ...args] = process.argv.slice(2);
if (!name || !(name in SCENARIOS || name === 'all')) {
  console.error(`Usage: fake-slack.js <scenario> [approvalId userId]\nScenarios: ${ORDER.join(', ')}, all`);
  process.exit(2);
}
const missing = ['SLACK_SIGNING_SECRET', 'ALERTS_CHANNEL_ID'].filter((v) => !env[v]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}. Use the same .env as the server.`);
  process.exit(2);
}

try {
  if (name === 'all') {
    for (const step of ORDER) await SCENARIOS[step](...(step === 'approval-click' ? args : []));
  } else {
    await SCENARIOS[name](...args);
  }
} catch (err) {
  console.error(`Could not reach ${url}: ${err.cause?.code ?? err.message}. Is the server running?`);
  process.exit(1);
}
process.exit(failures ? 1 : 0);
