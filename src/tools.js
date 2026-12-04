import { jsonSchema, tool } from 'ai';

// The read tools: they only look at the toy service, so the agent may call them freely.
// Each returns the toy service's JSON. A network error is thrown, and the AI SDK hands
// it back to the model as a tool error.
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

// The one service the write tools may change: the toy service (see toy-service/server.js).
export const TOY_SERVICE = 'checkout';

// The write tools: they change the toy service, so the agent never runs them itself.
// Each tool has no `execute`, so the AI SDK stops the loop when the model calls one and
// leaves the call in result.toolCalls. The agent turns that call into an approval, and
// `run` executes it only after an approver clicks Approve (see approvals.js).
//
// The input is validated: a call that names any service but TOY_SERVICE is an invalid
// tool call, which the AI SDK hands back to the model as a tool error.
export function createWriteTools({ baseUrl, fetchImpl = fetch }) {
  const tools = {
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
  };

  const runners = {
    restart_service: () => fetchJson(fetchImpl, new URL('/control/restart', baseUrl), { method: 'POST' }),
  };

  // Runs an approved write. Throws for a tool that is not a write tool.
  async function run(toolName, input) {
    const runner = runners[toolName];
    if (!runner) throw new Error(`Unknown write tool: ${toolName}`);
    return runner(input);
  }

  return { tools, run };
}

// The names of the write tools below. A call to one of them needs an approval.
const WRITE_TOOLS = new Set(['restart_service']);
export const isWriteTool = (name) => WRITE_TOOLS.has(name);

function validateRestart(value) {
  if (value?.service !== TOY_SERVICE) {
    return { success: false, error: new Error(`Unknown service "${value?.service}": only "${TOY_SERVICE}" can be restarted`) };
  }
  if (typeof value.reason !== 'string') return { success: false, error: new Error('reason is required') };
  return { success: true, value };
}

// Fetches a toy service endpoint and returns its JSON with the HTTP status.
async function fetchJson(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(5000) });
  const body = await res.json();
  return { http_status: res.status, ...body };
}
