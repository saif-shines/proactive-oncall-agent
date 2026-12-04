# proactive-oncall-agent

An on-call agent that starts work when a Slack event arrives, not when a person types to it. A person posts an alert in your alerts channel. The server checks the request's signature, the routing rule decides whether the alert wakes the agent, and the agent investigates a toy service with read tools. It may only restart the service after an approver clicks Approve.

You can run the whole flow on your machine before you create a Slack app. A fake-Slack script signs and sends the requests Slack would send. With no bot token, the server logs each Slack call instead of sending it.

## Prerequisites

- Node.js `>=24.15.0 <25` or `>=25.7.0` (the `engines` field in `package.json`). The server uses the built-in `node:sqlite`.
- For a live investigation: an API key for an OpenAI-compatible model provider.
- For the real Slack run: a Slack workspace where you can install an app, and a tunnel that gives your machine a public HTTPS URL.

## Set up

```sh
npm ci
cp .env.example .env
```

Fill in `.env`. Each variable has a comment in `.env.example`. For a local dry run you need four values:

| Variable | Dry-run value |
|---|---|
| `SLACK_SIGNING_SECRET` | Any string. The fake-Slack script signs with the same value. |
| `MODEL_NAME` | The model ID, or any string if you have no key yet. |
| `ALERTS_CHANNEL_ID` | Any channel-like ID, for example `C0ALERTS`. |
| `APPROVER_IDS` | Any user-like ID, for example `U0ALICE`. |

Leave `SLACK_BOT_TOKEN` empty for the dry run. Set `MODEL_API_KEY` if you have one. Without it, every investigation fails with an error that names `MODEL_API_KEY`, and no request goes to a model provider.

## Run it locally

Use three terminals in the repo folder.

**1. Start the toy service and break it.** It listens on port 4000 and writes `toy-service.log`.

```sh
npm run toy
curl -X POST http://127.0.0.1:4000/control/break
```

`GET http://127.0.0.1:4000/health` now returns 503. `POST /control/restart` brings it back.

**2. Start the server.** It listens on `PORT` (3000 by default).

```sh
npm start
```

With no bot token, the first line says so: `"slack":"dry_run: no SLACK_BOT_TOKEN, Slack calls are logged, not sent"`. The dry-run client answers `auth.test` as the bot `U0DRYRUN` / `B0DRYRUN`, and each later Slack call appears as a `slack_dry_run` log line.

**3. Send fake Slack requests.**

```sh
npm run fake-slack -- all
```

The script reads the same `.env` and signs each request with `src/signature.js`, the module the server checks against. It prints one line per request with its HTTP status:

```
message         POST /slack/events -> 200
mention         POST /slack/events -> 200
duplicate       POST /slack/events -> 200
duplicate       POST /slack/events -> 200
retry           POST /slack/events -> 200
retry           POST /slack/events (retry 1) -> 200
self-echo       POST /slack/events -> 200
approval-click  POST /slack/interactions -> 200
```

Run one scenario by name: `message`, `mention`, `duplicate`, `retry`, `self-echo` or `approval-click`. The approval click takes an approval ID and the clicker's user ID:

```sh
npm run fake-slack -- approval-click <approval-id> <user-id>
```

| Scenario | What it sends | What the server log shows |
|---|---|---|
| `message` | A person's alert in the alerts channel | `delivered` with `alerts_channel`, a `reactions.add` for `eyes`, then the investigation |
| `mention` | An `app_mention` in another channel | `delivered` with `mention` |
| `duplicate` | One @mention as both `message` and `app_mention`, same channel and ts | the first is `delivered`, the second is `deduped` with `channel_ts` |
| `retry` | The same body again with `x-slack-retry-num: 1` | the first is `delivered`, the retry is `deduped` with `event_id` |
| `self-echo` | A message from the bot's own user and bot ID | `dropped` with `self_echo`, and no `reactions.add` |
| `approval-click` | A signed `block_actions` click on Approve | `verified`, then `approved`, or `click_ignored` with the reason |

Every request gets 200, including the duplicate and the retry: Slack retries anything else.

### What a dry run shows without a model key

Routing, dedupe and the eyes reaction all run before the model is called, so they show in full. Each delivered trigger then logs `task_failed` with `No model call made: MODEL_API_KEY is not set`, and the agent posts no reply. A deduped trigger never reaches the queue, so it has no `task_failed` line. That missing line is how you see that the duplicate and the retry ran once.

No approval exists without a model, because only the agent asks for one. An `approval-click` then logs `click_ignored` with `unknown_approval`. With a key set, the agent posts the approval request as a `slack_dry_run` `chat.postMessage` line, and the `approval_requested` line holds the `approval_id` to pass to the script.

### Script settings

The script reads `SLACK_SIGNING_SECRET`, `ALERTS_CHANNEL_ID`, `APPROVER_IDS` and `PORT` from `.env`. These optional variables change what it sends:

| Variable | Default |
|---|---|
| `FAKE_SLACK_URL` | `http://127.0.0.1:$PORT` |
| `FAKE_SLACK_BOT_USER_ID`, `FAKE_SLACK_BOT_ID` | The dry-run bot, `U0DRYRUN` and `B0DRYRUN`. Set them to your real bot's IDs (the `auth_ok` log line) for a self-echo against a real token. |
| `FAKE_SLACK_USER_ID` | The first ID in `APPROVER_IDS` |
| `FAKE_SLACK_OTHER_CHANNEL` | `C0OTHER` |

## Run it with real Slack

1. Start a tunnel to `PORT` with any tunnel tool and note its public HTTPS URL.
2. Create a Slack app in your workspace with these settings:
   - **App Home:** a bot user.
   - **OAuth & Permissions, bot token scopes:** `channels:history`, `app_mentions.read`, `chat:write`, `reactions:write`.
   - **Event Subscriptions:** on, with the Request URL `https://<tunnel>/slack/events`. Subscribe to the bot events `message.channels` and `app_mention`. Start the server before you save, because Slack sends a `url_verification` request to the URL.
   - **Interactivity & Shortcuts:** on, with the Request URL `https://<tunnel>/slack/interactions`.
3. Install the app to the workspace. Copy the **Bot User OAuth Token** (`xoxb-...`) into `SLACK_BOT_TOKEN` and the **Signing Secret** (Basic Information) into `SLACK_SIGNING_SECRET`.
4. Set `ALERTS_CHANNEL_ID` to the real channel ID and `APPROVER_IDS` to real user IDs. Invite the bot to the alerts channel with `/invite @<your bot>`.
5. Restart the server. The first line now says `"slack":"live"`, and `auth_ok` logs your bot's IDs. Post an alert in the channel.

## Tests

```sh
npm test
```

The tests use a recording Slack client, a scripted model, a fixed clock and an in-memory database. The toy service runs for real on a random port.
