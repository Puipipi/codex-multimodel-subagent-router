import {readFileSync} from 'node:fs';
import {loadRouterSettings} from './native-api-settings.mjs';

const handoff = 'Send the final result or blocker via native parent messages. Skip visible opening and progress prose; use English native messages to the parent as needed. After confirmed delivery, end with a zero-character final. If undelivered, use a concise final. Only the parent addresses the user. For an assigned router_swarm_board task, read its current revision, respect scope, and record evidence or blockers. Never approve your own work or poll.';
const event = 'SubagentStart';

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input?.hook_event_name === event
      && typeof input.agent_id === 'string' && input.agent_id.trim()
      && (await loadRouterSettings()).enabled) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {hookEventName: event, additionalContext: handoff},
    }) + '\n');
  }
} catch {
  // Malformed input or unavailable settings leave startup untouched.
}
