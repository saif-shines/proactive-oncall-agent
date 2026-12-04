# How to Build an AI Agent That Answers Slack Alerts by Itself

Today, an agent's session starts when you send the first prompt. It responds or acts on that, and then on each follow-up turn you send.

I think agents are now reliable enough to at least give us a first analysis, or a report, of any situation. For us, the first use case staring us in the face was on-call.

An alert doesn't come with a person typing. It usually lands in your team's Slack channel at 3 a.m., and an agent that only runs when someone talks to it can't help until a person wakes up and describes the situation.

An agent that can see your production code and databases could also be useful beyond engineering.

Someone in marketing can @mention the same agent and ask what shipped last, to plan the next newsletter. The agent can answer from the same deploy list it reads during an incident.

In this tutorial, you'll build that agent. When a teammate posts an alert or @mentions it, the agent investigates a small service, replies in the thread, and asks before it restarts anything. It needs five pieces, and only one of them is the model:

1. A verified trigger: you check Slack's signature before you trust a request.
2. A dedupe store: the same event can arrive twice, and the agent runs once.
3. A routing rule: your code decides whether an event wakes the agent.
4. Read-only tools: the agent looks as often as it likes.
5. An approval before any write: a named person says yes or no.

You'll write each piece in plain Node, with no framework, so you can match every safety claim to the line that enforces it.

This tutorial doesn't cover giving the agent each user's own accounts, which my [per-user OAuth handbook](https://www.freecodecamp.org/news/ai-agent-per-user-oauth-slack-github/) does, or Socket Mode, which hides most of what you'll learn here.

![A teammate @mentions the agent in Slack to ask which connectors were added after Nov 24. The agent reacts with 👀 and answers in the thread with the list.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/38277d7b-a358-40e9-81e7-222a73a8ddb9.png align="center")

## Table of Contents

- [What You'll Build](#heading-what-youll-build)
- [Prerequisites](#heading-prerequisites)
- [What Is a Proactive Agent?](#heading-what-is-a-proactive-agent)
- [Why Waking the Agent on Every Event Breaks](#heading-why-waking-the-agent-on-every-event-breaks)
- [How a Team Runs This Pattern in Production](#heading-how-a-team-runs-this-pattern-in-production)
- [Architecture Overview](#heading-architecture-overview)
- [How to Create the Slack App and Subscribe to Events](#heading-how-to-create-the-slack-app-and-subscribe-to-events)
- [How to Receive and Verify a Signed Webhook](#heading-how-to-receive-and-verify-a-signed-webhook)
- [How to Acknowledge Fast and Drop Retries](#heading-how-to-acknowledge-fast-and-drop-retries)
- [How to Write the Routing Rule](#heading-how-to-write-the-routing-rule)
- [How to Give the Agent Read-Only Tools](#heading-how-to-give-the-agent-read-only-tools)
- [How to Require Human Approval Before a Write](#heading-how-to-require-human-approval-before-a-write)
- [Full Walkthrough](#heading-full-walkthrough)
- [How to Apply the Pattern to Other Use Cases](#heading-how-to-apply-the-pattern-to-other-use-cases)
- [What Went Wrong When I Built This](#heading-what-went-wrong-when-i-built-this)
- [Conclusion](#heading-conclusion)

## What You'll Build

The agent is called `proactive-oncall-agent`. Each time a teammate posts in the alerts channel, or @mentions the bot in another channel, it does five things:

1. Checks that the request came from Slack, and answers Slack within three seconds.
2. Drops the event if it has already seen it.
3. Decides whether the event deserves the agent at all, and reacts with 👀 if it does.
4. Investigates a toy service with three read tools, then replies in the thread with each finding marked as confirmed or as a hypothesis.
5. Asks for approval, with Approve and Deny buttons, if it thinks a restart would help. The restart runs only after an approver clicks Approve.

A second alert that arrives mid-investigation waits in a task list instead of interrupting the first.

The stack stays small on purpose:

| Piece | Role |
| --- | --- |
| Node.js, plain ES modules | No web framework |
| `node:http` | The two webhook endpoints |
| `node:crypto` | The signature check |
| `node:sqlite` | The dedupe store, the task list and the pending approvals |
| Slack Web API over `fetch` | Replies, reactions and the approval message |
| Vercel AI SDK | The model call and the tool loop |

Four of those six ship with Node. The only packages you install are the AI SDK and one model provider.

The finished code lives at [github.com/saif-shines/proactive-oncall-agent](https://github.com/saif-shines/proactive-oncall-agent).

## Prerequisites

Accounts and tools:

- Node.js 24.15 or newer in the 24 line, or 25.7 or newer. The task list and the dedupe store use `node:sqlite`, which lost its flag in 22.13 but stayed experimental until it became a release candidate in those versions ([Node.js SQLite docs](https://nodejs.org/api/sqlite.html)).
- A Slack workspace where you can install apps, and an alerts channel to watch. A throwaway channel works best.
- An API key for a model provider. The demo speaks the OpenAI-compatible API, so any provider or local server with that API works.
- A tunnel that gives your machine a public HTTPS URL, such as ngrok or cloudflared. [How to Create the Slack App](#heading-how-to-create-the-slack-app-and-subscribe-to-events) explains why `localhost` won't do this time.

Useful background, though none of it is a hard requirement:

- `async` and `await`, and reading a small Node server.
- Tool calling, sometimes called function calling. If it's new to you, the handbook's [What Are AI Agent Tools?](https://www.freecodecamp.org/news/ai-agent-per-user-oauth-slack-github/#heading-what-are-ai-agent-tools) section covers what this tutorial needs.
- What a webhook is: an HTTP request another app sends you when something happens.

The agent posts in your Slack channel, and clicking Approve restarts the toy service, so use a test channel until you've watched it a few times.

You don't need the Slack app to begin. The repository ships a fake-Slack script that signs and sends the same requests Slack would, so you can try each step on your own machine first:

```bash
git clone https://github.com/saif-shines/proactive-oncall-agent.git
cd proactive-oncall-agent
npm ci
cp .env.example .env
```

## What Is a Proactive Agent?

A chatbot waits for a person to type. A proactive agent starts work when a trigger reaches it.

Not everyone would call this agent proactive. A stricter definition says an agent that acts on every trigger is reactive, and only one that decides whether to act at all is proactive. I use the word because the routing rule drops most events, and on the ones it keeps, the agent decides how far to go, from a thread reply to asking for a restart.

Underneath, both run the same loop: the model reads an input, calls tools, and decides the next step. What changes is where the input comes from.

### How a Trigger Differs from a Chat Message

A chat message is addressed to the agent. A trigger is addressed to your server: Slack sends it because something happened in a channel your bot can see. Most of those events aren't for the agent, like a thread reply, an edit, a monitoring bot's tenth alert in a minute, or the bot's own answer.

So your code answers three questions before the model sees a word: did Slack send this, have I handled it already, and should it wake the agent? Only the read tools need a model. The other four pieces are ordinary code.

## Why Waking the Agent on Every Event Breaks

The quick version of a Slack-triggered agent is short: receive the event, pass the text to the model, post whatever comes back. It's fine for a demo, but left unattended it hits three problems.

First, the agent runs twice on one alert. Slack retries any request it doesn't answer within three seconds, and a model call takes longer than that, so the retry starts a second investigation.

Second, the bot answers itself. Its reply lands in the alerts channel it watches, Slack sends the reply back as a new event, and the agent investigates its own answer, forever.

Third, nothing decides which events deserve a model run. Every message in every channel the bot has joined becomes a paid model call, and every write is a change nobody approved.

### The Difference Is One Field in One Event

A person's alert and the bot's own reply arrive as the same kind of event, in the same channel:

```json
{
  "type": "message",
  "channel": "C0ALERTS",
  "user": "U0DRYRUN",
  "bot_id": "B0DRYRUN",
  "text": "Confirmed: /health returns 503 ...",
  "ts": "1796380872.608687"
}
```

A person's message has no `bot_id`. The bot's reply carries one, and its `user` is the bot's own user ID. Your server learns both IDs at startup from Slack's `auth.test` method, and comparing each event against them stops the agent answering itself.

The rest of this tutorial fixes each problem: the ack and dedupe store for the first, the routing rule for the second and third, and the approval for writes.

## How a Team Runs This Pattern in Production

The demo copies its shape from an on-call agent a platform team runs in production. I won't name it, and none of its code is in the demo.

- One policy file decides deliver or drop. A person's post in the alerts channel, an @mention in a known channel, or a DM from its owner is delivered. Everything else is dropped, including its own messages, and it reacts 👀 to every event it delivers.
- Its prompt says to investigate, not fix, and not to call a cause "confirmed" unless tool output backs every step. Nothing in its code enforces that.
- Its one write tool, a database insert, stops at a permission prompt that needs three engineers or the owner. One deny closes the request, and it expires after 24 hours. A deny list stops the agent editing its own policy, settings or tool config.
- It runs in a sandbox where tokens are placeholders, and a proxy on the host fills them in on the way out.
- A new alert joins the task list without interrupting the current investigation.
- Raw alert-bot messages don't wake it, because waking on every alert was too noisy and running a model on every message cost too much.

The demo keeps the routing rule, the 👀, investigate-don't-fix, and the approval, and shrinks the vote to one approver.

## Architecture Overview

The system has two flows that happen at different times. Setup time happens once: you create the Slack app, point it at your server, and Slack checks that the URL answers.

![Sequence diagram of setup time. You create the Slack app with four bot scopes and paste the Request URL. Slack sends url_verification with a challenge string to your server on port 3000, and your server echoes the challenge back with a 200.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/d5c69306-205e-4b2d-a3d9-9c68812aa7e6.png align="center")

Event time happens on every event. Your server answers Slack before the agent runs, and every check before the model is a plain function that logs its answer, so when the agent stays quiet, the log says why.

![Sequence diagram of event time. Slack posts a signed raw body to /slack/events. Your server verifies the signature, runs the routing rule, checks the dedupe store, and returns 200 in under 3 seconds. It then adds the eyes reaction and enqueues the task. A worker calls the three read tools, replies in the thread, and posts Approve and Deny buttons only when the agent asks for a write.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/ca3ad60e-0d0e-41e0-8031-dbe2f084351a.png align="center")

## How to Create the Slack App and Subscribe to Events

This app needs a bot user, because the agent speaks as itself and Slack's `app_mention` event requires one ([app_mention](https://docs.slack.dev/reference/events/app_mention)).

### Your Server Has to Be Reachable from Slack

Slack's servers send the requests and check the certificate during setup ([Using HTTP Request URLs](https://docs.slack.dev/apis/events-api/using-http-request-urls)), so `localhost` won't work. Start a tunnel to port 3000 and keep its HTTPS URL handy.

### Step 1: Create the App and Add Bot Scopes

Create a new app at [api.slack.com/apps](https://api.slack.com/apps). Under **OAuth & Permissions**, add four bot token scopes:

| Scope | Why |
| --- | --- |
| `channels:history` | Receive messages in public channels the bot is in |
| `app_mentions.read` | Receive @mentions of the bot |
| `chat:write` | Post replies and the approval message |
| `reactions:write` | Add the 👀 reaction |

Install the app to your workspace. Copy the **Bot User OAuth Token**, which starts with `xoxb-`, into `SLACK_BOT_TOKEN` in `.env`. Copy the **Signing Secret** from **Basic Information** into `SLACK_SIGNING_SECRET`.

### Step 2: Answer the URL Check

Start the toy service and the server before you touch Event Subscriptions:

```bash
npm run toy     # terminal 1: the toy service on port 4000
npm start       # terminal 2: the agent on port 3000
```

Then turn on **Event Subscriptions** and paste `https://<your-tunnel>/slack/events` as the Request URL. Slack immediately sends a `url_verification` request carrying a `challenge` value, and it won't save the URL until your server echoes that value back:

```javascript
// src/events.js
if (payload.type === 'url_verification') {
  log('url_verification');
  return { status: 200, body: { challenge: payload.challenge } };
}
```

If Slack shows an error after you paste the URL, the server wasn't running yet or the tunnel points at the wrong port, and the Retry button sends the check again.

### Step 3: Subscribe to Two Bot Events

Under **Subscribe to bot events**, add `message.channels` and `app_mention`. The first sends every message in the public channels the bot has joined. The second sends @mentions of the bot ([message.channels](https://docs.slack.dev/reference/events/message.channels)).

Set `ALERTS_CHANNEL_ID` in `.env` to your alerts channel's ID, invite the bot with `/invite @your-bot`, and restart the server. Its first lines now say `"slack":"live"` and log your bot's IDs from `auth.test`.

## How to Receive and Verify a Signed Webhook

Anyone who learns your Request URL can send it a request. Slack signs every request it sends, so your server can tell Slack's requests from everyone else's ([Verifying requests from Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack)).

### Step 1: Read the Raw Body First

The signature covers the body byte for byte, so read it as a string before anything parses it:

```javascript
// src/app.js
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
```

If you parse first, `JSON.stringify` won't reproduce Slack's exact bytes, and the check fails on every request Slack sends.

### Step 2: Check the Timestamp, Then the Signature

Slack sends two headers with every request: `X-Slack-Request-Timestamp` and `X-Slack-Signature`. The signature is `v0=` followed by the hex HMAC-SHA256 of `v0:{timestamp}:{raw body}`, keyed with your Signing Secret:

```javascript
// src/signature.js
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_AGE_SECONDS = 5 * 60;

export function sign({ secret, timestamp, body }) {
  const hex = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  return `v0=${hex}`;
}

export function verify({ rawBody, headers, secret, nowMs }) {
  const timestamp = headers['x-slack-request-timestamp'];
  const signature = headers['x-slack-signature'];
  if (!timestamp || !signature) return { valid: false, reason: 'missing_signature' };
  if (!/^\d+$/.test(timestamp)) return { valid: false, reason: 'bad_timestamp' };

  const ageSeconds = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (ageSeconds > MAX_AGE_SECONDS) return { valid: false, reason: 'stale_timestamp' };

  const expected = Buffer.from(sign({ secret, timestamp, body: rawBody }));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { valid: false, reason: 'bad_signature' };
  }
  return { valid: true };
}
```

The timestamp check comes first. Without it, a signed request stays valid forever, so anyone who captured one could replay it next week. Five minutes covers normal clock drift and keeps the replay window short.

Use `timingSafeEqual`, not `===`, which returns at the first differing byte and lets an attacker learn the signature by timing requests. `timingSafeEqual` throws on buffers of different lengths, so check the length first, or a short forged signature becomes a 500 instead of a 401.

The function ignores the payload's `token` field. Slack deprecated it in favor of signing secrets, and a field inside the body can't prove who sent it.

The file exports `sign` because the fake-Slack script imports the same function, so a passing script run means your check agrees with what you send.

### Step 3: Reject Before Any Work

The request handler runs the check before it routes anything:

```javascript
// src/app.js (inside the request handler)
const check = verify({ rawBody, headers: req.headers, secret: config.signingSecret, nowMs: clock() });
if (!check.valid) {
  log('rejected', { reason: check.reason });
  return send(res, { status: 401, body: { error: check.reason } });
}
```

A forged request costs you one HMAC and a log line. It never reaches the dedupe table, the routing rule, or the model.

## How to Acknowledge Fast and Drop Retries

Slack wants a 2xx response within three seconds. When it doesn't get one, it retries up to three times: almost at once, after one minute and after five minutes ([Events API](https://docs.slack.dev/apis/events-api/)). Each retry carries an `x-slack-retry-num` header and the same `event_id` as the original.

An investigation takes longer than three seconds, so it can't happen inside the request.

### Step 1: Answer First, Investigate Later

The events endpoint returns its response at once. A delivered event becomes a row in a SQLite task list, and a single worker picks it up on a later turn of the event loop:

```javascript
// src/queue.js
function enqueue({ eventId, channel, ts, event }) {
  const { id } = insert.get({ event_id: eventId ?? null, channel, ts, payload: JSON.stringify(event) });
  log('queued', { event_id: eventId, channel, task_id: id });
  setImmediate(kick);
  return id;
}
```

Watch the `setImmediate` call. It schedules the worker for after the current request finishes, so the 200 leaves your server before the model is called.

A second alert that arrives mid-investigation waits its turn. When it starts, the agent gets a one-line summary of the previous task and says whether the two look related.

### Step 2: Dedupe on Two Keys

Every Events API delivery has an `event_id`, and a retry repeats it. That's the first key.

The second key is less obvious. When you subscribe to both `message.channels` and `app_mention`, one @mention in a channel the bot is in can arrive twice: once as each event type, with two different `event_id`s. So the store also keys on the channel plus the message timestamp:

```javascript
// src/dedupe.js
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
```

`INSERT OR IGNORE` does the work: a repeated key changes no rows, so `changes === 0` means "seen before." Both keys are written every time.

The table lives in SQLite, not a `Set`, so a retry that arrives after a restart still runs nothing.

Here's what the dry run logged when the fake-Slack script resent an alert with `x-slack-retry-num: 1`:

```text
{"stage":"received","path":"/slack/events","event_id":"Ev9894D05838","retry_num":"1"}
{"stage":"verified","event_id":"Ev9894D05838","channel":"C0ALERTS","event_type":"message"}
{"stage":"deduped","event_id":"Ev9894D05838","channel":"C0ALERTS","reason":"event_id"}
```

The retry still got a 200. Any other status tells Slack to try again.

## How to Write the Routing Rule

Slack sends one event for each piece of data, not one for each person who can see it ([Events API](https://docs.slack.dev/apis/events-api/)). So your code decides whether each one wakes the agent.

### Step 1: Write the Rule as One Plain Function

The routing rule takes the inner Slack event, the bot's own identity and the config. It returns `deliver` or `drop`, a reason, and any side effects for the caller to run:

```javascript
// src/routing.js
export const EYES = { type: 'react', name: 'eyes' };

const deliver = (reason) => ({ decision: 'deliver', reason, effects: [EYES] });
const drop = (reason) => ({ decision: 'drop', reason, effects: [] });

const RULES = [
  function selfEcho(event, identity) {
    const ownBot = identity.botId && event.bot_id === identity.botId;
    const ownUser = identity.userId && event.user === identity.userId;
    if (ownBot || ownUser) return drop('self_echo');
  },
  function subtype(event) {
    if (event.subtype && event.subtype !== 'file_share') return drop(`subtype:${event.subtype}`);
  },
  function botMessage(event) {
    if (event.bot_id || event.bot_profile) return drop('bot_message');
  },
  function alertsChannel(event, identity, config) {
    if (event.channel === config.alertsChannelId) return deliver('alerts_channel');
  },
  function mention(event, identity) {
    if (event.type === 'app_mention') return deliver('mention');
    if (mentions(event.text, identity.userId)) return deliver('mention');
  },
];

export function route(event, identity, config) {
  for (const rule of RULES) {
    const result = rule(event, identity, config);
    if (result) return result;
  }
  return drop('not_alerts_channel');
}
```

The rules run in order, and the first one that answers wins.

![The five routing rules in order: self_echo drops, subtype drops, bot_message drops, alerts_channel delivers, and mention delivers. If no rule answers, the event is dropped as not_alerts_channel.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/12cb29b9-1003-4c08-8a60-5f34464465f4.png align="center")

Self-echo comes first because it prevents a loop. The bot's replies land in the alerts channel, so if the alerts-channel rule ran first, every reply would wake the agent. The bot-message rule keeps a monitoring bot's alert from waking the agent too. A person decides which alerts deserve a model run, and since every delivered event is a paid call, this rule also sets your model spend.

The rule doesn't add the 👀 itself. It returns it as an effect for the caller to run, which keeps the rule a pure function you can test with a plain object.

Here's the dry run's self-echo, a message carrying the bot's own IDs:

```text
{"stage":"verified","event_id":"Ev04B270D218","channel":"C0ALERTS","event_type":"message"}
{"stage":"dropped","event_id":"Ev04B270D218","channel":"C0ALERTS","reason":"self_echo"}
```

The event got no 👀, no queue entry and no model call.

### Step 2: Route Before You Dedupe

Dedupe before routing seems natural, but it lets a dropped event use up a key that a delivered event needs.

Here's the case that breaks. A teammate replies in a thread, ticks "Also send to channel", and @mentions the bot. Slack sends a `message` with the subtype `thread_broadcast`, which the subtype rule drops, and an `app_mention`, which the mention rule delivers. Both carry the same channel and timestamp. With dedupe first, the dropped `message` records the key, and the `app_mention` that should wake the agent looks like a duplicate.

So the events endpoint routes first and records only what it delivers:

```javascript
// src/events.js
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
```

The routing rule is pure, so routing a duplicate twice costs nothing.

Later, you can move the rule into a policy engine such as [Open Policy Agent](https://www.openpolicyagent.org/) so it's reviewed apart from the code.

## How to Give the Agent Read-Only Tools

Once an event is delivered, the agent investigates with three tools against the toy service.

### Step 1: Define Three Read Tools

```javascript
// src/tools.js
import { jsonSchema, tool } from 'ai';

export function createReadTools({ baseUrl, fetchImpl = fetch }) {
  const get = (path) => fetchJson(fetchImpl, new URL(path, baseUrl));
  const noInput = jsonSchema({ type: 'object', properties: {}, additionalProperties: false });

  return {
    check_health: tool({
      description: 'Check the service health endpoint. Returns the HTTP status and the error if it is down.',
      inputSchema: noInput,
      execute: () => get('/health'),
    }),
    get_recent_logs: tool({
      description: 'Read the last lines of the service log file, oldest first.',
      inputSchema: jsonSchema({
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many lines, default 20' } },
        additionalProperties: false,
      }),
      execute: ({ limit = 20 } = {}) => get(`/logs?limit=${encodeURIComponent(limit)}`),
    }),
    get_recent_deploys: tool({
      description: 'List the recent deploys of the service, newest first, with version, time and summary.',
      inputSchema: noInput,
      execute: () => get('/deploys'),
    }),
  };
}
```

Each tool answers a question an on-call engineer asks first: is it up, what is it saying, and what changed? None of them changes anything, so the agent can call them freely.

The toy service is a tiny HTTP server. Breaking it on purpose ships a bad deploy, so the tools have a story to find: a deploy that lowered the database pool size, followed by pool-exhausted errors in the log.

### Step 2: Tell the Agent How to Investigate

The system prompt sets three rules:

```javascript
// src/agent.js
const INSTRUCTIONS = `You are an on-call agent. A teammate posted the message below, either in the team's alerts channel or as an @mention of you in another channel. The message says which.
Investigate before you answer: use your read tools to look at the service's current state.
Mark each finding as "Confirmed" (you saw it in a tool's output) or "Hypothesis" (you inferred it).
Never change anything yourself. Any write needs a person's approval first.
Reply in a few short lines.`;
```

The Confirmed and Hypothesis labels tell the engineer reading at 3 a.m. which sentence came from a log and which is the model's guess.

A model can ignore instructions. Only "never change anything" is also enforced in code, and the next section shows how.

### Step 3: Run the Loop with a Step Cap

```javascript
// src/agent.js
const result = await generateText({
  model,
  instructions: INSTRUCTIONS,
  prompt: `Message from <@${event.user}> ${where(task.channel, alertsChannelId)}:\n${event.text ?? ''}` + previousTaskNote(task.previous),
  tools: withCallLog(tools, (toolName) => log('tool_called', { event_id: task.eventId, tool: toolName })),
  stopWhen: isStepCount(maxSteps),
});
```

`stopWhen: isStepCount(maxSteps)` caps the investigation at eight model steps by default. Without a cap, a confused model can loop on tools and run up your bill. Leave `stopWhen` out and `generateText` stops after one step, so the tools run but the model never sees their results.

If the cap is hit, the agent says it stopped early and asks a person to look.

![Sequence diagram of the agent loop. The agent calls generateText with the alert, the instructions and the tools. For at most 8 steps, the model asks for a read tool, the agent sends a GET to the toy service on port 4000, and passes the body back as the tool result. The loop ends on a reply, which goes in the thread, or on a restart_service call, which becomes an approval and waits.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/53931306-7a3f-4b9b-ba4f-c4e44803c425.png align="center")

The reply goes in the thread of the message that woke the agent, with the parent's timestamp in `thread_ts` when that message was itself a reply.

## How to Require Human Approval Before a Write

`restart_service` is the agent's only write tool. The prompt says never to act without approval. This section makes that true even when the model disagrees.

![Two requests from two people. In request 1, a teammate posts in the alerts channel, your server verifies, routes and dedupes the event, and the agent asks for restart_service, which has no execute function and doesn't run. In request 2, a named approver clicks Approve, your server checks the approver list, the 15-minute expiry and the pending state, and the toy service restarts once.](https://cdn.hashnode.com/uploads/covers/5d426742d3ccd88c5676d4a2/6ad9cc81-2560-424f-9ebc-bf9b90903807.png align="center")

### Step 1: Give the Write Tool No `execute`

```javascript
// src/tools.js
restart_service: tool({
  description: `Restart a service. Only "${TOY_SERVICE}" can be restarted. This changes production, so it only asks: a person must approve it before it runs. Give the reason you want it.`,
  inputSchema: jsonSchema({
    type: 'object',
    properties: {
      service: { type: 'string', enum: [TOY_SERVICE], description: `The service to restart: "${TOY_SERVICE}"` },
      reason: { type: 'string', description: 'Why a restart should fix what you found, in one or two sentences' },
    },
    required: ['service', 'reason'],
    additionalProperties: false,
  }, { validate: validateRestart }),
}),
```

The tool has a description and a schema but no `execute` function. When the model calls it, the AI SDK stops the loop and leaves the call in `result.toolCalls`, and the agent turns it into an approval. No prompt can make the model restart the service, because there's nothing for it to run.

### Step 2: Post the Approval Request

An approval is a row in SQLite: the tool, its arguments, the thread, and a state that starts as `pending`. The bot posts it in the thread with two buttons:

```javascript
// src/approvals.js
{
  type: 'actions',
  block_id: 'approval',
  elements: [
    { type: 'button', action_id: 'approve', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: id },
    { type: 'button', action_id: 'deny', style: 'danger', text: { type: 'plain_text', text: 'Deny' }, value: id },
  ],
},
```

Each button's `value` holds only the approval ID. A click chooses approve or deny, never which tool runs or with what arguments. Those come from the table.

### Step 3: Turn on Interactivity and Verify Each Click

In your Slack app, turn on **Interactivity & Shortcuts** and set its Request URL to `https://<your-tunnel>/slack/interactions`. A click arrives as a form-encoded body with one field, `payload`, that holds JSON with `type: "block_actions"` ([Handling user interaction](https://docs.slack.dev/interactivity/handling-user-interaction)). Clicks are signed the same way as events, so the same `verify` runs before anything else.

The endpoint answers at once and handles the click afterwards, because Slack shows the person who clicked an error after three seconds:

```javascript
// src/interactions.js
const raw = new URLSearchParams(rawBody).get('payload');
const payload = JSON.parse(raw);
const userId = payload?.user?.id;
const action = payload?.actions?.[0];

if (payload?.type !== 'block_actions' || !action) {
  log('click_ignored', { interaction_type: payload?.type, reason: 'not_a_button_click' });
  return { status: 200, body: {} };
}
inBackground(() => approvals.decide({ approvalId: action.value, action: action.action_id, userId }));
return { status: 200, body: {} };
```

### Step 4: Close the Approval Once, for an Approver

Anyone in the channel can click, so the click is checked first:

```javascript
// src/approvals.js
if (!approverIds.has(userId)) {
  log('click_ignored', { approval_id: approvalId, user: userId, reason: 'not_an_approver' });
  return;
}
if (await expire(approvalId, clock())) {
  log('click_ignored', { approval_id: approvalId, user: userId, reason: 'expired' });
  return;
}
const changed = close.run({ id: approvalId, state, user: userId, now: clock() }).changes === 1;
```

`APPROVER_IDS` in `.env` lists who may answer. Anyone else's click is logged and ignored.

An unanswered approval expires after `APPROVAL_EXPIRY_MINUTES`, 15 by default, and a sweep every 30 seconds updates stale messages. A button found in the scrollback hours later can't run anything.

Finally, `close` updates the row only `WHERE state = 'pending'`. A double click, or an Approve after a Deny, finds no pending row and runs nothing, so a restart can't run twice.

After an approval closes, the bot edits the message to name who decided and removes the buttons. On Approve, it runs `restart_service` and posts the result in the thread.

The demo needs one approver. The team's agent asks for a quorum instead, and any single deny wins.

### If Your Agent Runs on Claude, Close the Permissions in `settings.json`

If you build on Claude Code or the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/permissions) instead of the Vercel AI SDK, you can set the same limit in configuration, before the agent starts.

Permission rules live in `.claude/settings.json` in three lists: `deny`, `ask` and `allow`. Claude Code checks them in that order, and the first match wins ([Configure permissions](https://code.claude.com/docs/en/permissions)). A deny rule with a bare tool name, like `Bash`, removes the tool from Claude's context, so the agent never sees it. For this agent, with its four tools on an MCP server named `oncall`:

```json
{
  "permissions": {
    "deny": ["Bash", "Edit", "Write", "WebFetch"],
    "ask": ["mcp__oncall__restart_service"],
    "allow": [
      "mcp__oncall__check_health",
      "mcp__oncall__get_recent_logs",
      "mcp__oncall__get_recent_deploys"
    ]
  }
}
```

The read tools run without asking, and shell, file edits and web requests aren't in the agent's tool list at all. The restart matches an `ask` rule, so the Agent SDK sends it to your `canUseTool` callback, where you'd post the Slack approval. If you set `settingSources` yourself, include `"project"` so the SDK reads this file.These Permission rules are enforced by Claude Code, not by the model

## Full Walkthrough

Fill in `.env` and start the two processes from [Step 2 of the Slack setup](#heading-step-2-answer-the-url-check). Then break the toy service on purpose:

```bash
curl -X POST http://127.0.0.1:4000/control/break
```

The toy service ships a bad deploy and starts failing. These lines are from its log file in the dry run:

```text
2026-12-04T10:41:10.041Z INFO checkout: started v1.4.0
2026-12-04T10:41:11.009Z INFO checkout: deployed v1.4.1: Lower the database pool size from 20 to 1
2026-12-04T10:41:11.009Z ERROR checkout: database pool exhausted: 1 of 1 connections in use, request waited 5000ms
2026-12-04T10:41:11.015Z ERROR checkout: GET /health failed: database pool exhausted: 1 of 1 connections in use, request waited 5000ms
```

Now post an alert in your alerts channel:

> checkout is returning 500s since the last deploy

The server logs one line per stage. This is the dry run, with no Slack token, so the reaction shows up as a log line instead of in Slack:

```text
{"stage":"received","path":"/slack/events","event_id":"Ev058CFDF55F"}
{"stage":"verified","event_id":"Ev058CFDF55F","channel":"C0ALERTS","event_type":"message"}
{"stage":"delivered","event_id":"Ev058CFDF55F","channel":"C0ALERTS","reason":"alerts_channel"}
{"stage":"queued","event_id":"Ev058CFDF55F","channel":"C0ALERTS","task_id":1}
{"stage":"slack_dry_run","method":"reactions.add","channel":"C0ALERTS","timestamp":"1796380872.608687","name":"eyes"}
{"stage":"reacted","event_id":"Ev058CFDF55F","channel":"C0ALERTS","name":"eyes"}
{"stage":"started","event_id":"Ev058CFDF55F","channel":"C0ALERTS","task_id":1}
```

The 👀 lands before the investigation starts, so whoever posted the alert knows it was picked up.

### What Changes for a Duplicate

The fake-Slack script's `duplicate` scenario sends one @mention as both a `message` and an `app_mention`, with the same channel and timestamp but different event IDs:

```text
{"stage":"delivered","event_id":"Ev448C97DA59","channel":"C0OTHER","reason":"mention"}
{"stage":"deduped","event_id":"Ev0FFB5C6AF2","channel":"C0OTHER","reason":"channel_ts"}
```

The two deliveries had different event IDs and started one investigation. Only the event type differed, and the channel-plus-timestamp key caught it.

### How to Test the Pattern Without Slack

The test suite swaps Slack for a recording client and the model for a scripted one, while the toy service still runs as a normal HTTP server, so everything runs without a Slack app or a model key:

```bash
npm test
```

Four tests check this tutorial's claims directly:

- A retry with the same `event_id` gets a 200 and no second reply.
- A message carrying the bot's own `bot_id` gets no 👀 and no reply.
- A click from someone not on the approver list leaves the approval pending and the toy service broken.
- A second Approve on an approved approval doesn't run `restart_service` again.

Moving dedupe before routing fails the thread-broadcast test, and removing the guard around the message edit fails the approval test that expects the restart to run anyway.

## How to Apply the Pattern to Other Use Cases

Nothing in the pattern is specific to Slack. Swap the trigger source and you get a different product:

| Trigger from | Agent reads | Needs an approval |
| --- | --- | --- |
| Slack alerts channel | Health, logs, deploys | A restart, as in this tutorial |
| A monitoring alert webhook | Metrics and recent changes | A rollback |
| A new support ticket | The customer's recent errors | A refund or an account change |
| A failed CI run | The failing test and the diff | Re-running a deploy |
| A calendar event starting | Notes and open issues for the meeting | Sending anything outside the team |

Each row changes only the source's signature scheme, the read tools and the routing rule.

Most of your design time goes into the routing rule, because deciding which events deserve a model run is specific to your team.

One rule from the team's agent carries over to every row: an agent shouldn't depend on the services it watches, or it goes down during the incident it was meant to help with.

## What Went Wrong When I Built This

I hit these while building the project, in roughly this order.

### The Bot Answers Its Own Reply

My first routing rule only checked whether a message was in the alerts channel. The bot's reply was, so the bot investigated its own answer. The fix is the self-echo rule, placed first.

### A Mention Disappears When It's Also a Thread Reply

With dedupe running first, the dropped `thread_broadcast` copy recorded the key, and the `app_mention` that should have woken the agent was marked a duplicate. The fix is to route first and dedupe only what you deliver.

### The Agent Starts a New Thread Under a Reply

The agent used a thread reply's own `ts` as `thread_ts`, but Slack expects the parent's. Use `event.thread_ts` when it's present and fall back to `event.ts`.

### An Approved Restart Never Runs

The bot moved the approval to `approved`, edited the Slack message, then ran the restart. When the edit failed, the restart never ran, and the approval was no longer pending, so nobody could click again. Once the state moves, run the write whatever happens to the message, and log a failed edit.

## Conclusion

You've built an agent that starts work when an alert arrives, checks that Slack sent it, drops repeats, decides whether it deserves a model run, investigates with read tools, and asks a named person before it changes anything.

Three ideas carry over to any trigger source:

- Answer the source first and work later, because its deadline is shorter than any investigation.
- Route before you dedupe, and log why the routing rule said no.
- Give a write tool no `execute`, so the model can only ask.

If you copy one check from this post, copy the `bot_id` comparison at the top of the routing rule. It was the first bug I hit, and without it the agent answers its own replies forever.

The full source is at [github.com/saif-shines/proactive-oncall-agent](https://github.com/saif-shines/proactive-oncall-agent).

This write-up reconstructs what we learned at [Scalekit](https://www.scalekit.com/) building [triggers](https://docs.scalekit.com/agentkit/triggers/overview/) that start proactive agents.