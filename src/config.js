// Reads every secret and ID from environment variables. See .env.example.
// SLACK_BOT_TOKEN and MODEL_API_KEY may be left empty for a dry run: with no bot token the
// server logs each Slack Web API call instead of sending it, and with no model key each
// investigation fails with an error that names MODEL_API_KEY.
export const REQUIRED_ENV = [
  'SLACK_SIGNING_SECRET',
  'MODEL_NAME',
  'ALERTS_CHANNEL_ID',
  'APPROVER_IDS',
];

export function loadConfig(env = process.env) {
  const missing = REQUIRED_ENV.filter((name) => !env[name]);
  if (missing.length) {
    // Names only, never values.
    throw new Error(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  }
  return {
    signingSecret: env.SLACK_SIGNING_SECRET,
    botToken: env.SLACK_BOT_TOKEN || undefined,
    modelApiKey: env.MODEL_API_KEY || undefined,
    modelName: env.MODEL_NAME,
    modelBaseUrl: env.MODEL_BASE_URL || undefined,
    modelApi: env.MODEL_API || 'responses',
    maxSteps: Number(env.AGENT_MAX_STEPS || 8),
    alertsChannelId: env.ALERTS_CHANNEL_ID,
    approverIds: env.APPROVER_IDS.split(',').map((s) => s.trim()).filter(Boolean),
    approvalExpiryMinutes: Number(env.APPROVAL_EXPIRY_MINUTES || 15),
    port: Number(env.PORT || 3000),
    dbPath: env.DATABASE_PATH || 'oncall.db',
    toyServiceUrl: env.TOY_SERVICE_URL || 'http://127.0.0.1:4000',
  };
}
