// The toy service: something real for the on-call agent to investigate.
// Built-ins only. It has a health endpoint, a log file, a list of recent deploys,
// and a control to break it and to restart it.
//
//   GET  /health            200 {status:'ok'} or 503 {status:'down', error}
//   GET  /logs?limit=N      {lines: [...]} the last N lines of the log file
//   GET  /deploys           {deploys: [...]} newest first
//   POST /control/break     ships a bad deploy; health fails from then on
//   POST /control/restart   brings the service back to healthy
//
// Run it on its own: node toy-service/server.js (TOY_PORT, TOY_LOG_PATH).
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const SERVICE = 'checkout';
const BAD_DEPLOY = { version: 'v1.4.1', summary: 'Lower the database pool size from 20 to 1' };
const FAILURE = 'database pool exhausted: 1 of 1 connections in use, request waited 5000ms';

export function createToyService({ logPath, clock = Date.now } = {}) {
  if (!logPath) throw new Error('createToyService needs a logPath');
  let broken = false;
  const deploys = [{ version: 'v1.4.0', summary: 'Add order history page', at: iso(clock() - 3 * 3600_000) }];

  function writeLog(level, message) {
    appendFileSync(logPath, `${iso(clock())} ${level} ${SERVICE}: ${message}\n`);
  }

  function readLines(limit) {
    let text = '';
    try { text = readFileSync(logPath, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const lines = text.split('\n').filter(Boolean);
    return lines.slice(-limit);
  }

  writeLog('INFO', `started ${deploys[0].version}`);

  const routes = {
    'GET /health': () => {
      if (!broken) return [200, { service: SERVICE, status: 'ok' }];
      writeLog('ERROR', `GET /health failed: ${FAILURE}`);
      return [503, { service: SERVICE, status: 'down', error: FAILURE }];
    },
    'GET /logs': (url) => {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 200);
      return [200, { service: SERVICE, lines: readLines(limit) }];
    },
    'GET /deploys': () => [200, { service: SERVICE, deploys }],
    'POST /control/break': () => {
      if (!broken) {
        deploys.unshift({ ...BAD_DEPLOY, at: iso(clock()) });
        writeLog('INFO', `deployed ${BAD_DEPLOY.version}: ${BAD_DEPLOY.summary}`);
        writeLog('ERROR', FAILURE);
        broken = true;
      }
      return [200, { service: SERVICE, status: 'down' }];
    },
    'POST /control/restart': () => {
      broken = false;
      writeLog('INFO', 'service restarted, health checks passing');
      return [200, { service: SERVICE, status: 'ok' }];
    },
  };

  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://toy.local');
    const route = routes[`${req.method} ${url.pathname}`];
    const [status, body] = route ? route(url) : [404, { error: 'not_found' }];
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
}

function iso(ms) {
  return new Date(ms).toISOString();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.TOY_PORT || 4000);
  const logPath = process.env.TOY_LOG_PATH || 'toy-service.log';
  createToyService({ logPath }).listen(port, '127.0.0.1', () => {
    console.log(JSON.stringify({ stage: 'toy_listening', port, log_path: logPath }));
  });
}
