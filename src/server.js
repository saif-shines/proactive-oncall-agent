// Entry point: reads config from the environment, checks the bot token with auth.test,
// and serves the app. With no SLACK_BOT_TOKEN it runs in dry-run mode: the Slack client
// logs each Web API call instead of sending it (see createDryRunTransport).
import http from 'node:http';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { modelFromConfig } from './model.js';
import { createDryRunTransport, createSlackTransport } from './slack-client.js';

let app;
let config;
try {
  config = loadConfig();
  const dryRun = !config.botToken;
  console.log(JSON.stringify({
    stage: 'starting',
    slack: dryRun ? 'dry_run: no SLACK_BOT_TOKEN, Slack calls are logged, not sent' : 'live',
    model: config.modelApiKey ? 'live' : 'no MODEL_API_KEY: investigations will fail',
  }));
  app = await createApp({
    slack: dryRun ? createDryRunTransport() : createSlackTransport({ token: config.botToken }),
    model: modelFromConfig(config),
    clock: Date.now,
    dbPath: config.dbPath,
    config,
    toyServiceUrl: config.toyServiceUrl,
  });
} catch (err) {
  // Config and auth.test errors name the variable, never its value.
  console.error(err.message);
  process.exit(1);
}

const server = http.createServer(app.handler).listen(config.port, () => {
  console.log(JSON.stringify({ stage: 'listening', port: server.address().port }));
});
