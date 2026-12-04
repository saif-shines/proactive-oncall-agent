import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildTestApp, recordingSlack, scriptedModel, startServer, textStep, TEST_SECRET } from './helpers.js';

const run = promisify(execFile);
const SCRIPT = new URL('../scripts/fake-slack.js', import.meta.url).pathname;
const ALERTS = 'C0ALERTS';

// The dry-run bot identity, as the server's auth.test logs it.
const DRY_RUN_BOT_USER_ID = 'U0DRYRUN';

// Starts the server entry with no SLACK_BOT_TOKEN and no MODEL_API_KEY: a dry run.
async function serveDryRun(t) {
  const s = await startServer({
    SLACK_SIGNING_SECRET: TEST_SECRET, MODEL_NAME: 'some-model', ALERTS_CHANNEL_ID: ALERTS, APPROVER_IDS: 'U0APPROVER',
  });
  t.after(s.close);
  return s;
}

// Serves the app with a recording Slack and a scripted model, on the wall clock so the
// script's signatures are fresh.
async function serveRecorded(t, slack = recordingSlack()) {
  const h = await buildTestApp({
    slack, model: scriptedModel(() => textStep('Looked.')), clock: Date.now,
    config: { alertsChannelId: ALERTS, approverIds: ['U0APPROVER'] },
  });
  t.after(h.close);
  return { ...h, url: h.base };
}

function fakeSlack(url, args, env = {}) {
  return run(process.execPath, [SCRIPT, ...args], {
    env: { PATH: process.env.PATH, FAKE_SLACK_URL: url, SLACK_SIGNING_SECRET: TEST_SECRET, ALERTS_CHANNEL_ID: ALERTS, APPROVER_IDS: 'U0APPROVER', ...env },
  });
}

test('with no bot token the server starts in dry-run mode, answers auth.test itself and logs each Web API call', async (t) => {
  const s = await serveDryRun(t);
  assert.match(s.logs().find((l) => l.stage === 'starting').slack, /^dry_run/);
  assert.equal(s.logs().find((l) => l.stage === 'auth_ok').bot_user_id, DRY_RUN_BOT_USER_ID);

  const { stdout } = await fakeSlack(s.url, ['message']);
  assert.match(stdout, /message .*\/slack\/events -> 200/);
  await s.waitFor((l) => l.stage === 'slack_dry_run' && l.method === 'reactions.add' && l.name === 'eyes' && l.channel === ALERTS);
});

test('with no model key the investigation fails with a message that names MODEL_API_KEY, and the eyes reaction still runs', async (t) => {
  const s = await serveDryRun(t);
  await fakeSlack(s.url, ['message']);

  const failed = await s.waitFor((l) => l.stage === 'task_failed');
  assert.match(failed.message, /MODEL_API_KEY/);
  await s.waitFor((l) => l.stage === 'reacted' && l.name === 'eyes');
});

test('each scenario runs on its own by name and prints its HTTP status', async (t) => {
  const s = await serveRecorded(t);
  for (const name of ['message', 'mention', 'duplicate', 'retry', 'self-echo']) {
    const { stdout } = await fakeSlack(s.url, [name], { FAKE_SLACK_BOT_USER_ID: 'U0BOT', FAKE_SLACK_BOT_ID: 'B0BOT' });
    assert.match(stdout, new RegExp(`^${name}\\b.* -> 200$`, 'm'), stdout);
  }
});

test('the duplicate and the retry each get 200 with no second reply, and the self-echo gets no reaction', async (t) => {
  const slack = recordingSlack();
  const s = await serveRecorded(t, slack);
  const env = { FAKE_SLACK_BOT_USER_ID: 'U0BOT', FAKE_SLACK_BOT_ID: 'B0BOT' };

  const dup = await fakeSlack(s.url, ['duplicate'], env);
  await s.app.drain();
  assert.equal(dup.stdout.match(/-> 200/g).length, 2, dup.stdout);
  assert.equal(slack.callsTo('chat.postMessage').length, 1);

  const retry = await fakeSlack(s.url, ['retry'], env);
  await s.app.drain();
  assert.equal(retry.stdout.match(/-> 200/g).length, 2, retry.stdout);
  assert.equal(slack.callsTo('chat.postMessage').length, 2);
  assert.deepEqual(s.logs().filter((l) => l.stage === 'deduped').map((l) => l.reason), ['channel_ts', 'event_id']);

  const reactionsBefore = slack.callsTo('reactions.add').length;
  const echo = await fakeSlack(s.url, ['self-echo'], env);
  await s.app.drain();
  assert.match(echo.stdout, /-> 200/);
  assert.equal(slack.callsTo('reactions.add').length, reactionsBefore);
  assert.ok(s.logs().some((l) => l.stage === 'dropped' && l.reason === 'self_echo'));
});

test('the self-echo uses the dry-run bot identity by default', async (t) => {
  const s = await serveDryRun(t);
  await fakeSlack(s.url, ['self-echo']);
  await s.waitFor((l) => l.stage === 'dropped' && l.reason === 'self_echo');
  assert.ok(!s.logs().some((l) => l.stage === 'slack_dry_run' && l.method === 'reactions.add'));
});

test('the approval click takes an approval ID and a user ID and sends a signed block_actions click', async (t) => {
  const s = await serveDryRun(t);
  const { stdout } = await fakeSlack(s.url, ['approval-click', 'appr-123', 'U0CLICKER']);

  assert.match(stdout, /approval-click .*\/slack\/interactions -> 200/);
  const verified = await s.waitFor((l) => l.stage === 'verified' && l.interaction_type === 'block_actions');
  assert.equal(verified.approval_id, 'appr-123');
  assert.equal(verified.user, 'U0CLICKER');
  assert.equal(verified.action, 'approve');
});

test('"all" runs every scenario in order', async (t) => {
  const s = await serveDryRun(t);
  const { stdout } = await fakeSlack(s.url, ['all', 'appr-1', 'U0APPROVER']);
  const names = stdout.split('\n').filter((l) => l.includes('->')).map((l) => l.split(/\s+/)[0]);
  assert.deepEqual([...new Set(names)], ['message', 'mention', 'duplicate', 'retry', 'self-echo', 'approval-click']);
});

test('an unknown scenario exits non-zero and lists the scenarios', async () => {
  await assert.rejects(fakeSlack('http://127.0.0.1:9', ['nope']), (err) => err.code === 2 && /message, mention/.test(err.stderr));
});
