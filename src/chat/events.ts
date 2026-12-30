export type ToolState = 'running' | 'done' | 'failed' | 'denied' | 'cancelled';

export interface ToolRow {
  id: string;
  name: string;
  summary: string;
  state: ToolState;
  output: string;
  startedMs: number;
  endedMs?: number;
  parent?: string;
}

export interface Agent {
  id: string;
  role: string;
  description: string;
  state: ToolState;
  startedMs: number;
  endedMs?: number;
  lastAction: string;
}

export type Item =
  | { kind: 'user'; text: string; queued?: boolean }
  | { kind: 'text'; text: string; parent?: string; messageId?: string; streaming?: boolean }
  | { kind: 'tool'; id: string }
  | { kind: 'notice'; text: string; tone: 'muted' | 'danger' };

export interface ChatState {
  sessionId?: string;
  model?: string;
  status: 'starting' | 'ready' | 'working' | 'stopping' | 'stopped';
  items: Item[];
  tools: Record<string, ToolRow>;
  agents: Agent[];
  denials: { tool: string; rule: string }[];
  lastEventMs: number;
  streamMessageIds?: Record<string, string>;
}

export function initialState(): ChatState {
  return {
    status: 'starting',
    items: [],
    tools: {},
    agents: [],
    denials: [],
    lastEventMs: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
}

const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
const UNEXACT_BASH_RE = /\*|&&|\|\||;|\||\$\(|`|>|<|[\r\n]/;

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ');
}

// shortcut: 64 KiB output cap may exceed by a few bytes at a UTF-8 boundary
function capOutput(output: string): string {
  if (Buffer.byteLength(output, 'utf8') <= MAX_TOOL_OUTPUT_BYTES) return output;
  const buf = Buffer.from(output, 'utf8');
  return buf.subarray(buf.length - MAX_TOOL_OUTPUT_BYTES).toString('utf8');
}

function summarizeInput(input: unknown): string {
  if (!isRecord(input)) return '';
  return oneLine(firstString(input, ['command', 'file_path', 'pattern', 'description'])).slice(0, 80);
}

function extractOutput(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

function updateAgent(
  agents: Agent[],
  id: string,
  updater: (agent: Agent) => Agent,
): Agent[] {
  const index = agents.findIndex((agent) => agent.id === id);
  if (index === -1) return agents;
  const next = agents.slice();
  next[index] = updater(next[index]);
  return next;
}

export function allowRule(tool: string, input: unknown): string {
  if (tool === 'Bash' && isRecord(input) && typeof input.command === 'string') {
    const cmd = input.command.trim();
    if (cmd.length > 0) return `Bash(${cmd})`;
  }
  return tool;
}

export function cancelRunning(state: ChatState, nowMs?: number): ChatState {
  let toolsChanged = false;
  const tools: Record<string, ToolRow> = {};
  for (const [id, row] of Object.entries(state.tools)) {
    if (row.state === 'running') {
      tools[id] = {
        ...row,
        state: 'cancelled',
        ...(nowMs !== undefined ? { endedMs: nowMs } : {}),
      };
      toolsChanged = true;
    } else {
      tools[id] = row;
    }
  }
  let agentsChanged = false;
  const agents = state.agents.map((agent) => {
    if (agent.state === 'running') {
      agentsChanged = true;
      return {
        ...agent,
        state: 'cancelled' as const,
        ...(nowMs !== undefined ? { endedMs: nowMs } : {}),
      };
    }
    return agent;
  });
  if (!toolsChanged && !agentsChanged) return state;
  return {
    ...state,
    tools: toolsChanged ? tools : state.tools,
    agents: agentsChanged ? agents : state.agents,
  };
}

export function reduce(
  state: ChatState,
  event: unknown,
  nowMs: number,
  settingsPath: string,
): ChatState {
  try {
    if (!isRecord(event) || typeof event.type !== 'string') {
      return { ...state, lastEventMs: nowMs };
    }

    if (event.type === 'system') {
      if (event.subtype === 'init') {
        return {
          ...state,
          sessionId: typeof event.session_id === 'string' ? event.session_id : state.sessionId,
          model: typeof event.model === 'string' ? event.model : state.model,
          status: state.status === 'starting' ? 'ready' : state.status,
          lastEventMs: nowMs,
        };
      }
      if (event.subtype === 'task_notification' && typeof event.tool_use_id === 'string') {
        const nextState: ToolState =
          event.status === 'failed'
            ? 'failed'
            : event.status === 'stopped' || event.status === 'cancelled'
              ? 'cancelled'
              : 'done';
        const agents = updateAgent(state.agents, event.tool_use_id, (agent) => ({
          ...agent,
          state: nextState,
          endedMs: nowMs,
        }));
        return { ...state, agents, lastEventMs: nowMs };
      }
      return { ...state, lastEventMs: nowMs };
    }

    if (event.type === 'stream_event') {
      const se = isRecord(event.event) ? event.event : undefined;
      if (!se || typeof se.type !== 'string') return { ...state, lastEventMs: nowMs };
      const parent = typeof event.parent_tool_use_id === 'string' ? event.parent_tool_use_id : undefined;
      const key = parent ?? '';

      if (se.type === 'message_start') {
        const msg = isRecord(se.message) ? se.message : undefined;
        const msgId = msg && typeof msg.id === 'string' ? msg.id : undefined;
        if (!msgId) return { ...state, lastEventMs: nowMs };
        return {
          ...state,
          streamMessageIds: { ...state.streamMessageIds, [key]: msgId },
          lastEventMs: nowMs,
        };
      }

      if (se.type === 'content_block_delta') {
        // shortcut: multi-block streamed messages keep only the last block until finalized
        const delta = isRecord(se.delta) ? se.delta : undefined;
        if (!delta || delta.type !== 'text_delta' || typeof delta.text !== 'string') {
          return { ...state, lastEventMs: nowMs };
        }
        const messageId = state.streamMessageIds?.[key];
        const status = state.status === 'stopping' ? state.status : 'working';
        let items = state.items;
        const existingIdx =
          messageId !== undefined
            ? items.findLastIndex(
                (item) =>
                  item.kind === 'text' &&
                  item.parent === parent &&
                  item.messageId === messageId,
              )
            : -1;

        if (existingIdx !== -1) {
          const prev = items[existingIdx] as Extract<Item, { kind: 'text' }>;
          items = items.slice();
          items[existingIdx] = { ...prev, text: prev.text + delta.text, streaming: true };
        } else {
          const item: Item = {
            kind: 'text',
            text: delta.text,
            streaming: true,
            ...(parent ? { parent } : {}),
            ...(messageId !== undefined ? { messageId } : {}),
          };
          items = [...items, item];
        }
        return { ...state, status, items, lastEventMs: nowMs };
      }

      return { ...state, lastEventMs: nowMs };
    }

    if (event.type === 'assistant') {
      const message = isRecord(event.message) ? event.message : undefined;
      const content = message && Array.isArray(message.content) ? message.content : undefined;
      if (!content) return { ...state, lastEventMs: nowMs };

      const parent = typeof event.parent_tool_use_id === 'string' ? event.parent_tool_use_id : undefined;
      const messageId = message && typeof message.id === 'string' ? message.id : undefined;
      let status = state.status;
      let items = state.items;
      let tools = state.tools;
      let agents = state.agents;

      for (const block of content) {
        if (!isRecord(block) || typeof block.type !== 'string') continue;

        if (block.type === 'text' && typeof block.text === 'string') {
          if (status !== 'stopping') status = 'working';
          const streamIdx =
            messageId !== undefined
              ? items.findLastIndex(
                  (item) =>
                    item.kind === 'text' &&
                    item.parent === parent &&
                    item.messageId === messageId &&
                    item.streaming === true,
                )
              : -1;
          const last = items.at(-1);
          if (streamIdx !== -1) {
            const prev = items[streamIdx] as Extract<Item, { kind: 'text' }>;
            items = items.slice();
            const { streaming: _s, ...rest } = prev;
            items[streamIdx] = { ...rest, text: block.text };
          } else if (
            last &&
            last.kind === 'text' &&
            last.parent === parent &&
            messageId !== undefined &&
            last.messageId === messageId
          ) {
            items = items.slice();
            items[items.length - 1] = { ...last, text: last.text + block.text };
          } else {
            const item: Item = {
              kind: 'text',
              text: block.text,
              ...(parent ? { parent } : {}),
              ...(messageId !== undefined ? { messageId } : {}),
            };
            items = [...items, item];
          }
          if (parent && block.text.length > 0) {
            const action = block.text.slice(0, 80);
            agents = updateAgent(agents, parent, (agent) => ({ ...agent, lastAction: action }));
          }
        } else if (
          block.type === 'tool_use' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string'
        ) {
          if (status !== 'stopping') status = 'working';
          const summary = summarizeInput(block.input);
          if (!(block.id in tools)) {
            const row: ToolRow = {
              id: block.id,
              name: block.name,
              summary,
              state: 'running',
              output: '',
              startedMs: nowMs,
              ...(parent ? { parent } : {}),
            };
            tools = { ...tools, [block.id]: row };
            items = [...items, { kind: 'tool', id: block.id }];
          }

          if (block.name === 'Agent' || block.name === 'Task') {
            if (!agents.some((agent) => agent.id === block.id)) {
              const input = isRecord(block.input) ? block.input : undefined;
              const role =
                input && typeof input.subagent_type === 'string' && input.subagent_type.length > 0
                  ? input.subagent_type
                  : 'agent';
              const description =
                input && typeof input.description === 'string' ? input.description : summary;
              agents = [
                ...agents,
                {
                  id: block.id,
                  role,
                  description,
                  state: 'running',
                  startedMs: nowMs,
                  lastAction: '',
                },
              ];
            }
          }

          if (parent) {
            const action = summary ? `${block.name} ${summary}` : block.name;
            agents = updateAgent(agents, parent, (agent) => ({ ...agent, lastAction: action }));
          }
        }
      }

      return { ...state, status, items, tools, agents, lastEventMs: nowMs };
    }

    if (event.type === 'user') {
      const message = isRecord(event.message) ? event.message : undefined;
      const content = message && Array.isArray(message.content) ? message.content : undefined;
      if (!content) return { ...state, lastEventMs: nowMs };

      const parent = typeof event.parent_tool_use_id === 'string' ? event.parent_tool_use_id : undefined;
      const isAsyncAgent = isRecord(event.tool_use_result) && event.tool_use_result.isAsync === true;
      let tools = state.tools;
      let agents = state.agents;

      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') {
          continue;
        }
        const toolId = block.tool_use_id;
        const toolState: ToolState = block.is_error === true ? 'failed' : 'done';
        const output = capOutput(extractOutput(block.content));
        const existing = tools[toolId];
        if (existing) {
          tools = {
            ...tools,
            [toolId]: {
              ...existing,
              state: toolState,
              output,
              endedMs: nowMs,
              ...(parent && !existing.parent ? { parent } : {}),
            },
          };
        }
        if (!isAsyncAgent) {
          agents = updateAgent(agents, toolId, (agent) => ({
            ...agent,
            state: toolState,
            endedMs: nowMs,
          }));
        }
      }

      return { ...state, tools, agents, lastEventMs: nowMs };
    }

    if (event.type === 'result') {
      let tools = state.tools;
      let items = state.items;
      let denials = state.denials;

      if (Array.isArray(event.permission_denials) && event.permission_denials.length > 0) {
        for (const entry of event.permission_denials) {
          if (!isRecord(entry) || typeof entry.tool_name !== 'string') continue;
          const rule = allowRule(entry.tool_name, entry.tool_input);
          const rawCommand =
            isRecord(entry.tool_input) && typeof entry.tool_input.command === 'string'
              ? entry.tool_input.command.trim()
              : '';
          const command = oneLine(rawCommand);
          const unexactBash = entry.tool_name === 'Bash' && UNEXACT_BASH_RE.test(rawCommand);
          const noticeText = unexactBash
            ? `denied: ${command} — add a matching allow rule in ${settingsPath}`
            : `allow with "${oneLine(rule)}" in ${settingsPath}`;
          if (typeof entry.tool_use_id === 'string' && tools[entry.tool_use_id]) {
            const existing = tools[entry.tool_use_id];
            tools = {
              ...tools,
              [entry.tool_use_id]: {
                ...existing,
                state: 'denied',
                endedMs: existing.endedMs ?? nowMs,
              },
            };
          }
          denials = [...denials, { tool: entry.tool_name, rule }];
          items = [
            ...items,
            {
              kind: 'notice',
              text: noticeText,
              tone: 'danger',
            },
          ];
        }
      }

      return {
        ...state,
        status: state.status === 'stopping' ? 'stopping' : 'ready',
        items,
        tools,
        denials,
        lastEventMs: nowMs,
      };
    }

    return { ...state, lastEventMs: nowMs };
  } catch {
    return { ...state, lastEventMs: nowMs };
  }
}
