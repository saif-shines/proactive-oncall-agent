import { generateText, isStepCount } from 'ai';
import { isWriteTool } from './tools.js';

const INSTRUCTIONS = `You are an on-call agent. A teammate posted the message below, either in the team's alerts channel or as an @mention of you in another channel. The message says which.
Investigate before you answer: use your read tools to look at the service's current state.
Mark each finding as "Confirmed" (you saw it in a tool's output) or "Hypothesis" (you inferred it).
Never change anything yourself. Any write needs a person's approval first.
Reply in a few short lines.`;

const DEFAULT_MAX_STEPS = 8;

const cappedReply = (maxSteps) =>
  `I stopped the investigation early: I hit my limit of ${maxSteps} steps before I could finish. A person should take a look.`;
const EMPTY_REPLY = 'I have no findings to post yet. A person should take a look.';

// Builds the agent. tools is a map of AI SDK tools keyed by name (see tools.js). Each
// call is logged with its name before it runs. The agent stops after maxSteps model
// steps and posts its reply in the trigger's thread.
//
// A write tool (see isWriteTool in tools.js) has no execute. When the model calls one, the AI SDK stops the
// loop, and the agent hands the call to requestApproval instead of running it.
export function createAgent({ model, slack, log, tools = {}, maxSteps = DEFAULT_MAX_STEPS, alertsChannelId, requestApproval }) {
  return async function investigate(task) {
    const { event } = task;
    const result = await generateText({
      model,
      instructions: INSTRUCTIONS,
      prompt: `Message from <@${event.user}> ${where(task.channel, alertsChannelId)}:\n${event.text ?? ''}` + previousTaskNote(task.previous),
      tools: withCallLog(tools, (toolName) => log('tool_called', { event_id: task.eventId, tool: toolName })),
      stopWhen: isStepCount(maxSteps),
    });
    // The only stop condition is the step cap, so 'stop-condition' means the cap was hit.
    const capped = result.stoppedBy === 'stop-condition';
    log('investigated', {
      event_id: task.eventId, steps: result.steps.length, stopped_by: capped ? 'step_cap' : result.stoppedBy,
      tool_calls: result.toolCalls.length,
    });

    // An invalid call already went back to the model as a tool error, so it gets no approval.
    const writes = result.toolCalls.filter((call) => !call.invalid && isWriteTool(call.toolName));
    const text = capped ? cappedReply(maxSteps) : (result.text.trim() || (writes.length ? '' : EMPTY_REPLY));
    if (text) {
      const posted = await slack.postMessage({ channel: task.channel, threadTs: task.threadTs, text });
      log('reply_posted', { event_id: task.eventId, channel: task.channel, thread_ts: task.threadTs, ts: posted.ts });
    }
    for (const call of writes) {
      if (!requestApproval) throw new Error(`The model called write tool ${call.toolName}, but no approvals are wired`);
      await requestApproval({ task, toolName: call.toolName, input: call.input });
    }
    const asked = writes.map((call) => `asked for approval to run ${call.toolName} on ${call.input?.service ?? 'unknown'}`);
    return summarize(event.text, [text, ...asked].filter(Boolean).join(' '));
  };
}

// Where the trigger came from: the routing rule delivers only the alerts channel and @mentions.
const where = (channel, alertsChannelId) => (channel === alertsChannelId
  ? `in the alerts channel <#${channel}>`
  : `that mentions you in <#${channel}>, outside the alerts channel`);

// The short summary the next task gets: the trigger and the start of the reply.
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '...' : s);
const summarize = (trigger, reply) => `Trigger: "${clip(trigger ?? '', 200)}" Reply: "${clip(reply, 300)}"`;

function previousTaskNote(previous) {
  if (!previous) return '';
  const summary = previous.summary ?? 'The investigation failed before it replied.';
  return `\n\nPrevious task (finished just before this one): ${summary}\nSay in your reply whether this message looks related to the previous task.`;
}

// Wraps each tool's execute so the call is logged by name. Tools without execute pass through.
function withCallLog(tools, onCall) {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => [
    name,
    t.execute ? { ...t, execute: (input, options) => { onCall(name); return t.execute(input, options); } } : t,
  ]));
}
