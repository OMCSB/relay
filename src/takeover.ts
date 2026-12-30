import fs from 'node:fs';
import path from 'node:path';
import { accountId, type Account, type Config } from './config.ts';
import type { Step } from './log.ts';
import { formatReset, type UsageRow, type Window } from './usage.ts';

export interface Due {
  reason: 'handover' | 'limit';
  detail: string;
}

export function findSession(steps: Step[], account: string, sinceMs: number): Step | undefined {
  return steps.findLast((s) => s.event === 'session' && s.account === account && Date.parse(s.ts) >= sinceMs);
}

export function handoverPath(home: string, session: string): string {
  return path.join(home, 'handovers', `${session}.md`);
}

const CHUNK = 256 * 1024;
const MAX_TAIL = 8 * 1024 * 1024;

// Metadata lines pile up after the last turn and transcripts run to megabytes, so read backwards in chunks.
function lastTurn(file: string): any {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const stop = Math.max(0, size - MAX_TAIL);
      let rest = Buffer.alloc(0); // start of a line cut by the chunk boundary
      for (let end = size; end > stop; ) {
        const start = Math.max(stop, end - CHUNK);
        const chunk = Buffer.alloc(end - start);
        fs.readSync(fd, chunk, 0, chunk.length, start);
        const buf = Buffer.concat([chunk, rest]);
        const cut = start === 0 ? 0 : buf.indexOf(10) + 1 || buf.length;
        rest = buf.subarray(0, cut);
        const lines = buf.toString('utf8', cut).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (entry?.type === 'assistant' || entry?.type === 'user') return entry;
          } catch {
            // partially written line
          }
        }
        end = start;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing or unreadable transcript.
  }
  return undefined;
}

function limitMessage(transcript: string): string | undefined {
  const turn = lastTurn(transcript);
  if (turn?.isApiErrorMessage !== true || turn.apiError !== 'usage_limit_reached') return undefined;
  const content = turn.message?.content;
  const block = Array.isArray(content) ? content.find((c) => c?.type === 'text') : undefined;
  return block?.text || 'usage limit';
}

export function takeoverDue(
  home: string,
  steps: Step[],
  session: Step,
  usage: UsageRow | undefined,
  nowS: number,
): Due | undefined {
  const id = session.session;
  if (id && fs.existsSync(handoverPath(home, id))) return { reason: 'handover', detail: 'handover note written' };
  const limit = id && steps.findLast((s) => s.event === 'limit' && s.session === id);
  if (limit) return { reason: 'limit', detail: limit.error ?? 'usage limit' };
  const message = session.transcript && limitMessage(session.transcript);
  if (message) return { reason: 'limit', detail: message };
  if (usage?.at === undefined || nowS - usage.at >= 600) return undefined;
  for (const [label, w] of [['5h', usage.short], ['7d', usage.long]] as const) {
    // Past its reset the recorded percent no longer applies.
    if (w && w.pct >= 98 && w.resetsAt > nowS) return { reason: 'limit', detail: `${label} at ${Math.floor(w.pct)}%` };
  }
  return undefined;
}

export interface Option {
  kind: 'resume' | 'handover' | 'wait';
  account?: Account;
  label: string;
}

function quota(name: string, w: Window | undefined, nowS: number): string {
  if (!w) return `${name} n/a`;
  // Past its reset the recorded percent no longer applies.
  const pct = w.resetsAt <= nowS ? 0 : w.pct;
  return `${name} ${Math.floor(pct)}%${pct >= 98 ? '!' : ''}`;
}

export function takeoverOptions(cfg: Config, from: Account, rows: UsageRow[], nowS: number): Option[] {
  const row = (a: Account) => rows.find((r) => r.id === accountId(a));
  const line = (name: string, quotas: string, note: string) => `${name.padEnd(18)} ${quotas}   (${note})`;
  const both = (a: Account) => `${quota('5h', row(a)?.short, nowS)}  ${quota('7d', row(a)?.long, nowS)}`;
  const of = (provider: Account['provider']) => cfg.accounts.filter((a) => a.provider === provider);
  // The tool name is enough until there are two accounts to choose between.
  const named = (tool: string, a: Account) => (of(a.provider).length > 1 ? `${tool} ${a.name}` : tool);

  const claude = of('claude')
    .filter((a) => a.name !== from.name)
    .map((a): Option => {
      const note = `resumes this conversation; history is sent using ${a.name}`;
      return { kind: 'resume', account: a, label: line(`Claude ${a.name}`, both(a), note) };
    });
  const codex = of('codex').map((a): Option => {
    return { kind: 'handover', account: a, label: line(named('GPT via Codex', a), both(a), 'handover note, some context lost') };
  });
  const agy = of('agy').map((a): Option => {
    const groups = rows
      .filter((r) => r.id.startsWith(`${accountId(a)} `))
      .map((r) => {
        // The weekly window only shows when it is what blocks the group.
        const long = r.long && r.long.pct >= 98 && r.long.resetsAt > nowS ? ` ${quota('7d', r.long, nowS)}` : '';
        return `${r.id.slice(accountId(a).length + 1)} ${quota('5h', r.short, nowS)}${long}`;
      });
    const quotas = groups.join(' · ') || quota('5h', undefined, nowS);
    return { kind: 'handover', account: a, label: line(named('Antigravity', a), quotas, 'handover note') };
  });

  const pending = [row(from)?.short, row(from)?.long].filter((w): w is Window => !!w && w.resetsAt > nowS);
  // An exhausted window blocks until its own reset, so every one of them has to pass.
  const exhausted = pending.filter((w) => w.pct >= 98).map((w) => w.resetsAt);
  const resetsAt = exhausted.length ? Math.max(...exhausted) : Math.min(...pending.map((w) => w.resetsAt));
  const until = pending.length ? formatReset(resetsAt, nowS) : 'n/a';
  return [...claude, ...codex, ...agy, { kind: 'wait', label: `Wait until ${until}` }];
}

export function renderMenu(from: Account, due: Due, options: Option[]): string {
  const lines = options.map((o, i) => `  ${i + 1}) ${o.label}`);
  return [`Claude (${from.name}) ${due.detail}.`, 'Continue this task on:', ...lines].join('\n');
}
