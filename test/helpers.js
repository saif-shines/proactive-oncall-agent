import http from 'node:http';
import { spawn } from 'node:child_process';
import { MockLanguageModelV4 } from 'ai/test';
import { createApp } from '../src/app.js';

export { sign } from '../src/signature.js';
import { sign } from '../src/signature.js';

export const TEST_SECRET = 'test-signing-secret-not-real';
export const FIXED_NOW_MS = Date.UTC(2026, 11, 4, 3, 0, 0);

// Builds the app with test doubles, serves it on a random local port,
// and returns helpers to send signed requests to it.
export async function buildTestApp(overrides = {}) {
  const logLines = [];
  const deps = {
    slack: overrides.slack ?? recordingSlack(),
    model: overrides.model ?? scriptedModel([textStep('No findings.')]),
    tools: overrides.tools,
    timers: overrides.timers,
    clock: overrides.clock ?? (() => FIXED_NOW_MS),
    dbPath: overrides.dbPath ?? ':memory:',
    config: { signingSecret: TEST_SECRET, ...overrides.config },
    toyServiceUrl: overrides.toyServiceUrl ?? 'http://127.0.0.1:0',
    log: (line) => logLines.push(line),
  };
  const app = await createApp(deps);
  const server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function post(path, body, headers = {}) {
    const res = await fetch(base + path, { method: 'POST', body, headers, signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) };
  }

  // Signs like Slack does: v0:{timestamp}:{raw body}, timestamp in seconds.
  function sendSignedEvent(payload, { timestamp, secret = TEST_SECRET, headers = {} } = {}) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const ts = String(timestamp ?? Math.floor(deps.clock() / 1000));
    return post('/slack/events', body, {
      'content-type': 'application/json',
      'x-slack-request-timestamp': ts,
      'x-slack-signature': sign({ secret, timestamp: ts, body }),
      ...headers,
    });
  }

  return {
    app, deps, logLines, post, sendSignedEvent, base,
    slack: deps.slack,
    logs: () => logLines.map((l) => JSON.parse(l)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export const BOT_IDENTITY = { user_id: 'U0BOT', bot_id: 'B0BOT' };

// A fake of the low-level Slack call(method, args). It records every call and answers
// with { ok: true } unless a response is scripted for that method. A scripted response
// may be an object or a function of the args.
export function recordingSlack(responses = {}) {
  const calls = [];
  const defaults = { 'auth.test': { ok: true, team_id: 'T0TEAM', ...BOT_IDENTITY } };
  let nextTs = 1;
  return {
    calls,
    callsTo: (method) => calls.filter((c) => c.method === method).map((c) => c.args),
    async call(method, args = {}) {
      calls.push({ method, args });
      const scripted = responses[method] ?? defaults[method];
      if (typeof scripted === 'function') return scripted(args);
      if (scripted) return scripted;
      if (method === 'chat.postMessage') return { ok: true, channel: args.channel, ts: `1764817300.00${nextTs++}` };
      return { ok: true };
    },
  };
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

// One model step that replies with text and stops.
export function textStep(text) {
  return { content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
}

// One model step that calls a tool. input is an object; the model spec wants a JSON string.
export function toolCallStep(toolName, input = {}, toolCallId = `call-${toolName}`) {
  return {
    content: [{ type: 'tool-call', toolCallId, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage, warnings: [],
  };
}

// A scripted language model: call N returns steps[N], counted across every investigation.
// steps may also be a function of the call options that returns (or throws) a step.
export function scriptedModel(steps) {
  return new MockLanguageModelV4({ doGenerate: steps });
}

// A model that waits until release() is called, then answers with each step in turn.
export function gatedModel(steps) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let n = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => { await gate; return steps[n++]; },
  });
  return { model, release };
}

const SERVER = new URL('../src/server.js', import.meta.url).pathname;

// Runs the server entry (src/server.js) as a child process with only the given env, the
// way `npm start` does. PORT defaults to 0 (a free port) and DATABASE_PATH to :memory:.
// Resolves once it logs `listening`; rejects with its stderr if it exits first.
// logs() parses each stdout JSON line; waitFor(predicate) polls them until one matches.
export function startServer(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: '0', DATABASE_PATH: ':memory:', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  let stderr = '';
  let partial = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const logs = () => lines.map((l) => JSON.parse(l));

  async function waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = logs().find(predicate);
      if (found) return found;
      if (Date.now() > deadline || child.exitCode !== null) {
        throw new Error(`no matching log line; stderr: ${stderr}\nstdout:\n${lines.join('\n')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  let started = false;
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      const parts = (partial + chunk).split('\n');
      partial = parts.pop();
      lines.push(...parts.filter(Boolean));
      const listening = logs().find((l) => l.stage === 'listening');
      if (listening && !started) {
        started = true;
        resolve({
          url: `http://127.0.0.1:${listening.port}`, logs, waitFor,
          close: () => { child.kill(); return exited; },
        });
      }
    });
    exited.then((code) => reject(Object.assign(new Error(`server exited with ${code}: ${stderr}`), { code, stderr })));
  });
}
