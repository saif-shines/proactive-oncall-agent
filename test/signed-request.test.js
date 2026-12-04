import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, FIXED_NOW_MS, TEST_SECRET, sign, startServer } from './helpers.js';
import { readFile } from 'node:fs/promises';

test('a signed url_verification request gets 200 with its challenge', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.sendSignedEvent({ type: 'url_verification', challenge: 'abc123', token: 'x' });
  assert.equal(res.status, 200);
  assert.equal(res.json().challenge, 'abc123');
});

const messageEvent = {
  type: 'event_callback',
  event_id: 'Ev0001',
  event: { type: 'message', channel: 'C0ALERTS', user: 'U0TEAMMATE', text: 'checkout is 500ing', ts: '1764817200.000100' },
};

test('a request with a valid v0 signature gets 200', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.sendSignedEvent(messageEvent);
  assert.equal(res.status, 200);
});

test('a request signed with the wrong secret gets 401', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.sendSignedEvent(messageEvent, { secret: 'someone-elses-secret' });
  assert.equal(res.status, 401);
});

test('a request with no signature headers gets 401', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.post('/slack/events', JSON.stringify(messageEvent), { 'content-type': 'application/json' });
  assert.equal(res.status, 401);
});

test('a correctly signed request older than five minutes gets 401', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const nowSec = Math.floor(FIXED_NOW_MS / 1000);
  const res = await h.sendSignedEvent(messageEvent, { timestamp: nowSec - 301 });
  assert.equal(res.status, 401);
});

test('a correctly signed request more than five minutes in the future gets 401', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const nowSec = Math.floor(FIXED_NOW_MS / 1000);
  const res = await h.sendSignedEvent(messageEvent, { timestamp: nowSec + 301 });
  assert.equal(res.status, 401);
});

test('a request just inside the five-minute window gets 200', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const nowSec = Math.floor(FIXED_NOW_MS / 1000);
  const res = await h.sendSignedEvent(messageEvent, { timestamp: nowSec - 299 });
  assert.equal(res.status, 200);
});

test('the window follows the injected clock, not the wall clock', async (t) => {
  const later = FIXED_NOW_MS + 60 * 60 * 1000;
  const h = await buildTestApp({ clock: () => later });
  t.after(h.close);
  const stale = await h.sendSignedEvent(messageEvent, { timestamp: Math.floor(FIXED_NOW_MS / 1000) });
  assert.equal(stale.status, 401);
});

test('a forged request carrying a token field still gets 401', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.sendSignedEvent({ ...messageEvent, token: 'legacy-verification-token' }, { secret: 'forger' });
  assert.equal(res.status, 401);
});

test('drain() resolves at once when nothing is queued', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const result = await Promise.race([
    h.app.drain().then(() => 'drained'),
    new Promise((resolve) => setTimeout(() => resolve('timed out'), 50)),
  ]);
  assert.equal(result, 'drained');
});

test('a rejected request is logged with its reason', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  await h.sendSignedEvent(messageEvent, { secret: 'forger' });
  const rejected = h.logLines.map((l) => JSON.parse(l)).find((l) => l.stage === 'rejected');
  assert.equal(rejected?.reason, 'bad_signature');
});

test('an accepted request logs received and verified with its event ID', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  await h.sendSignedEvent(messageEvent);
  const lines = h.logLines.map((l) => JSON.parse(l));
  const verified = lines.find((l) => l.stage === 'verified');
  assert.ok(lines.some((l) => l.stage === 'received'));
  assert.equal(verified?.event_id, 'Ev0001');
  assert.equal(verified?.channel, 'C0ALERTS');
});

test('no log line contains the signing secret or a signature', async (t) => {
  const secrets = { signingSecret: TEST_SECRET, botToken: 'xoxb-test-not-real', modelApiKey: 'test-model-key-not-real' };
  const h = await buildTestApp({ config: secrets });
  t.after(h.close);
  await h.sendSignedEvent(messageEvent);
  await h.sendSignedEvent(messageEvent, { secret: 'forger' });
  await h.post('/slack/events', '{}', {});
  const signature = sign({ secret: TEST_SECRET, timestamp: String(Math.floor(FIXED_NOW_MS / 1000)), body: JSON.stringify(messageEvent) });
  const all = h.logLines.join('\n');
  assert.ok(h.logLines.length > 0);
  for (const value of Object.values(secrets)) assert.ok(!all.includes(value), 'secret leaked into the logs');
  assert.ok(!all.includes(signature), 'a signature leaked into the logs');
});

test('an unknown path gets 404', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.post('/nope', '{}');
  assert.equal(res.status, 404);
});

test('a signed body that is not JSON gets 400', async (t) => {
  const h = await buildTestApp();
  t.after(h.close);
  const res = await h.sendSignedEvent('not json');
  assert.equal(res.status, 400);
});

// The secrets in .env.example must ship with no value.
const SECRETS = ['SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN', 'MODEL_API_KEY'];

async function exampleEnv() {
  const text = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  return Object.fromEntries(
    text.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)),
  );
}

test('the example env file ships every required variable empty: the server, given it as written, names each one and exits', async () => {
  const entries = await exampleEnv();
  for (const name of SECRETS) assert.equal(entries[name], '', `${name} must have no value`);
  await assert.rejects(startServer({ ...entries, PORT: '0', DATABASE_PATH: ':memory:' }), (err) => err.code === 1
    && ['SLACK_SIGNING_SECRET', 'MODEL_NAME', 'ALERTS_CHANNEL_ID', 'APPROVER_IDS'].every((name) => err.stderr.includes(name)));
});

test('the example env file lists every variable the server needs: with the empty ones filled in, it starts', async (t) => {
  const entries = await exampleEnv();

  // With the empty lines filled in, and the dry-run ones left empty, the server starts.
  const env = { ...entries, PORT: '0', DATABASE_PATH: ':memory:' };
  for (const [name, value] of Object.entries(env)) {
    if (value === '' && !['SLACK_BOT_TOKEN', 'MODEL_API_KEY', 'MODEL_BASE_URL'].includes(name)) env[name] = `test-${name.toLowerCase()}`;
  }
  const server = await startServer(env);
  t.after(server.close);
  assert.ok(server.logs().some((l) => l.stage === 'auth_ok'));
});

test('the server names every missing required variable without printing any value, and exits', async () => {
  await assert.rejects(startServer({ SLACK_SIGNING_SECRET: 'present-secret-value' }), (err) =>
    err.code === 1 && /MODEL_NAME/.test(err.stderr) && /ALERTS_CHANNEL_ID/.test(err.stderr) && !err.stderr.includes('present-secret-value'));
});
