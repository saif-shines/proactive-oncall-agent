import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startToyService } from './toy-service-helpers.js';

test('the toy service starts healthy on a random local port', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);

  assert.match(toy.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(toy.url.endsWith(':0'), true);
  const res = await fetch(`${toy.url}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'ok');
});

test('break makes health fail and writes an error line to the log file; restart brings it back', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);

  assert.equal((await fetch(`${toy.url}/control/break`, { method: 'POST' })).status, 200);
  const broken = await fetch(`${toy.url}/health`);
  assert.equal(broken.status, 503);
  assert.equal((await broken.json()).status, 'down');
  assert.match(await toy.readLogFile(), /ERROR/);

  assert.equal((await fetch(`${toy.url}/control/restart`, { method: 'POST' })).status, 200);
  const healed = await fetch(`${toy.url}/health`);
  assert.equal(healed.status, 200);
  assert.match(await toy.readLogFile(), /restarted/);
});

test('logs and deploys are served over HTTP', async (t) => {
  const toy = await startToyService();
  t.after(toy.close);
  await fetch(`${toy.url}/control/break`, { method: 'POST' });
  await fetch(`${toy.url}/health`);

  const logs = await (await fetch(`${toy.url}/logs?limit=2`)).json();
  assert.equal(logs.lines.length, 2);
  const fileLines = (await toy.readLogFile()).trim().split('\n');
  assert.deepEqual(logs.lines, fileLines.slice(-2));

  const { deploys } = await (await fetch(`${toy.url}/deploys`)).json();
  assert.ok(deploys.length >= 1);
  for (const d of deploys) assert.ok(d.version && d.at && d.summary, JSON.stringify(d));
});
