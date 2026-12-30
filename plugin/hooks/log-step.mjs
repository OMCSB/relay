// Claude Code hook: appends one line per step to the relay log. Self-contained: the installed
// plugin has no src/. It must never fail or print, and never copy tool input, output or error text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';

/** @typedef {Record<string, any>} HookInput */
/** @typedef {Record<string, string | undefined>} Env */

const EVENTS = new Map([
  ['SessionStart', 'session'],
  ['PostToolUse', 'tool'],
  ['PostToolUseFailure', 'tool'],
  ['SubagentStart', 'subagent-start'],
  ['SubagentStop', 'subagent-stop'],
  ['StopFailure', 'limit'],
]);

/** @param {Env} env */
const userHome = (env) => env.HOME || os.homedir();

/** @param {Env} env @returns {string} */
export function accountName(env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (!dir || path.resolve(dir) === path.resolve(userHome(env), '.claude')) return 'default';
  // `relay add` names account dirs .claude-<name>.
  return path.basename(dir).replace(/^\.claude-/, '') || 'default';
}

/** @param {HookInput} input @returns {'claude' | 'codex' | 'agy'} */
export function providerFor(input) {
  const tool = String(input.tool_name ?? '');
  if (tool.startsWith('mcp__agy-bridge__')) return 'agy';
  const target = tool === 'Agent' ? input.tool_input?.subagent_type : tool === 'Skill' ? input.tool_input?.skill : '';
  return String(target ?? '').startsWith('codex:') ? 'codex' : 'claude';
}

/** @param {HookInput} input @param {Env} env @param {Date} now @returns {object | null} */
export function buildEntry(input, env, now) {
  const event = EVENTS.get(input.hook_event_name);
  if (!event) return null;
  /** @type {HookInput} */
  const entry = {
    ts: now.toISOString(),
    event,
    session: input.session_id,
    account: accountName(env),
    provider: providerFor(input),
    model: input.model,
    agentId: input.agent_id,
    agent: input.agent_type,
  };
  if (event === 'session') {
    Object.assign(entry, { source: input.source, transcript: input.transcript_path, cwd: input.cwd });
  }
  // Only the error category; error_details and the last message can carry content.
  if (event === 'limit' && typeof input.error === 'string') entry.error = input.error;
  if (event === 'tool') {
    const failed = input.is_interrupt ? 'interrupted' : 'error';
    Object.assign(entry, {
      tool: input.tool_name,
      toolUseId: input.tool_use_id,
      durationMs: input.duration_ms,
      outcome: input.hook_event_name === 'PostToolUse' ? 'ok' : failed,
    });
    if (input.tool_name === 'Agent') {
      const { subagent_type: role, model: roleModel, description } = input.tool_input ?? {};
      Object.assign(entry, {
        role,
        roleModel,
        description: typeof description === 'string' ? description.slice(0, 200) : undefined,
      });
    }
  }
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

/** @param {Env} env @returns {string} */
export function logPath(env) {
  return path.join(env.RELAY_HOME || path.join(userHome(env), '.relay'), 'log', 'steps.jsonl');
}

if (import.meta.main) {
  try {
    const entry = buildEntry(JSON.parse(await text(process.stdin)), process.env, new Date());
    if (entry) {
      const file = logPath(process.env);
      try {
        // Not recursive: without a relay home this fails, and so does the append below.
        fs.mkdirSync(path.dirname(file), { mode: 0o700 });
      } catch {}
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    }
  } catch {
    // A logging problem must never disturb the session.
  }
}
