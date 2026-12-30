import fs from 'node:fs';
import path from 'node:path';

export interface Step {
  ts: string;
  event: string;
  session?: string;
  account?: string;
  provider?: string;
  model?: string;
  agentId?: string;
  agent?: string;
  tool?: string;
  outcome?: string;
  durationMs?: number;
  role?: string;
  roleModel?: string;
  description?: string;
  transcript?: string;
  cwd?: string;
  source?: string;
  error?: string;
  from?: string;
  to?: string;
  reason?: string;
}

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function readSteps(home: string): Step[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, 'log', 'steps.jsonl'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return text.split('\n').flatMap((line) => {
    try {
      const step = JSON.parse(line);
      // An array has neither string field, so this keeps plain objects only.
      return typeof step?.event === 'string' && typeof step.ts === 'string' ? [step as Step] : [];
    } catch {
      return []; // partially written line
    }
  });
}

export function pickSession(steps: Step[], session?: string): string | undefined {
  return session ?? steps.findLast((s) => s.event === 'session')?.session ?? steps.findLast((s) => s.session)?.session;
}

// A conversation copied to another account is a new session whose lines name the one it came from.
export function forkParent(transcript: string): string | undefined {
  try {
    for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
      if (!line.includes('"forkedFrom"')) continue;
      try {
        const id = JSON.parse(line)?.forkedFrom?.sessionId;
        // The id ends up in file paths.
        if (typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id)) return id;
      } catch {
        // partially written line
      }
    }
  } catch {
    // Missing or unreadable transcript.
  }
  return undefined;
}

function fileTokens(file: string): Tokens | undefined {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return undefined;
  }
  // One message spans a line per content block, each repeating its usage.
  const usages = new Map<unknown, any>();
  for (const [i, line] of lines.entries()) {
    // Transcripts run to megabytes, so only parse lines that can match.
    if (!line.includes('"usage"')) continue;
    try {
      const { type, message } = JSON.parse(line);
      if (type === 'assistant' && message?.usage) usages.set(message.id ?? i, message.usage);
    } catch {
      // partially written line
    }
  }
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const count = (value: unknown) => (Number.isFinite(value) ? (value as number) : 0);
  for (const u of usages.values()) {
    total.input += count(u.input_tokens);
    total.output += count(u.output_tokens);
    total.cacheRead += count(u.cache_read_input_tokens);
    total.cacheWrite += count(u.cache_creation_input_tokens);
  }
  return total;
}

export function transcriptTokens(transcript: string): { main?: Tokens; agents: Record<string, Tokens> } {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const agents: Record<string, Tokens> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // No subagents ran.
  }
  for (const name of names) {
    const id = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
    const tokens = id && fileTokens(path.join(dir, name));
    if (id && tokens) agents[id] = tokens;
  }
  return { main: fileTokens(transcript), agents };
}

function describe(s: Step): string {
  if (s.event === 'session') return `session ${s.source ?? ''}`.trimEnd();
  if (s.event === 'takeover') return `takeover ${s.from ?? '-'} -> ${s.to ?? '-'} (${s.reason ?? '-'})`;
  if (s.event === 'limit' && s.error) return `limit ${s.error}`;
  if (s.event !== 'tool') return s.event.replace('-', ' ');
  const what = s.role ? `${s.tool ?? '-'} -> ${s.role}${s.roleModel ? ` (${s.roleModel})` : ''}` : (s.tool ?? '-');
  return s.outcome && s.outcome !== 'ok' ? `${what} ${s.outcome}` : what;
}

// Log values come from model and tool input: keep them from driving the terminal.
const printable = (line: string) => line.replace(/\p{Cc}/gu, '');

export function renderLog(
  steps: Step[],
  tokens: ReturnType<typeof transcriptTokens> | undefined,
  // The steps whose subagents the totals list.
  counted = steps,
): string {
  const lines = steps.map((s) =>
    [
      Number.isNaN(Date.parse(s.ts)) ? '--:--:--' : new Date(s.ts).toTimeString().slice(0, 8),
      `${s.account ?? '-'}/${s.provider ?? '-'}`,
      s.model ?? '-',
      s.agent ?? 'main',
      describe(s),
    ].join('  '),
  );
  if (tokens) {
    const total = (t?: Tokens) => (t ? `${t.input} in / ${t.output} out / ${t.cacheRead} cached` : 'n/a');
    const agents = new Map<string, string>();
    for (const s of counted) {
      if (s.agentId) agents.set(s.agentId, s.agent ?? agents.get(s.agentId) ?? s.agentId);
    }
    lines.push('', `main: ${total(tokens.main)}`);
    for (const [id, label] of agents) lines.push(`${label}: ${total(tokens.agents[id])}`);
  }
  return lines.map(printable).join('\n');
}
