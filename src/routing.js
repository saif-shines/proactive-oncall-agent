// The routing rule: one pure function that decides whether a trigger wakes the agent.
//
// Input: the inner Slack event, the bot's own identity ({ userId, botId } from auth.test)
// and the config. Output: { decision: 'deliver' | 'drop', reason, effects }.
// An effect is a side effect for the caller to run; the rule itself does nothing.
//
// The rules run in order and the first one that answers wins. Each rule returns a
// result or undefined to pass. Add a rule by inserting it in RULES at its place.
export const EYES = { type: 'react', name: 'eyes' };

const deliver = (reason) => ({ decision: 'deliver', reason, effects: [EYES] });
const drop = (reason) => ({ decision: 'drop', reason, effects: [] });

const RULES = [
  function selfEcho(event, identity) {
    const ownBot = identity.botId && event.bot_id === identity.botId;
    const ownUser = identity.userId && event.user === identity.userId;
    if (ownBot || ownUser) return drop('self_echo');
  },
  // Edits, deletions and joins are not new messages. The bot's own chat.update
  // comes back as message_changed with the author only under event.message, so
  // this rule, not selfEcho, is what drops it.
  function subtype(event) {
    if (event.subtype && event.subtype !== 'file_share') return drop(`subtype:${event.subtype}`);
  },
  // Modern apps may post with bot_id and a user but no subtype, so check bot_id.
  function botMessage(event) {
    if (event.bot_id || event.bot_profile) return drop('bot_message');
  },
  // A person's message in the alerts channel delivers, thread replies included.
  // The bot's own threaded replies never get here: selfEcho drops them.
  function alertsChannel(event, identity, config) {
    if (event.channel === config.alertsChannelId) return deliver('alerts_channel');
  },
  // An app_mention event routes like a message whose text mentions the bot.
  function mention(event, identity) {
    if (event.type === 'app_mention') return deliver('mention');
    if (mentions(event.text, identity.userId)) return deliver('mention');
  },
];

// True if text holds <@USERID> or the older <@USERID|name>.
function mentions(text, userId) {
  if (!userId || typeof text !== 'string') return false;
  return text.includes(`<@${userId}>`) || text.includes(`<@${userId}|`);
}

export function route(event, identity, config) {
  for (const rule of RULES) {
    const result = rule(event, identity, config);
    if (result) return result;
  }
  return drop('not_alerts_channel');
}
