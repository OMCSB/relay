import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { accountId, type Account, type Config } from './config.ts';
import { readSteps } from './log.ts';

export interface Window {
  pct: number;
  resetsAt?: number;
}

export interface UsageRow {
  id: string;
  short?: Window;
  long?: Window;
  at?: number;
  calls?: number;
}

function toWindow(pct: unknown, resetsAt: unknown): Window | undefined {
  return typeof pct === 'number' && typeof resetsAt === 'number' ? { pct, resetsAt } : undefined;
}

export function readClaudeUsage(home: string, a: Account): UsageRow {
  const id = accountId(a);
  try {
    const { at, rl } = JSON.parse(fs.readFileSync(path.join(home, 'usage', `${a.name}.json`), 'utf8'));
    const short = toWindow(rl.five_hour?.used_percentage, rl.five_hour?.resets_at);
    const long = toWindow(rl.seven_day?.used_percentage, rl.seven_day?.resets_at);
    return short || long ? { id, short, long, at: typeof at === 'number' ? at : undefined } : { id };
  } catch {
    return { id };
  }
}

function findRateLimits(value: unknown): any {
  if (typeof value !== 'object' || value === null) return undefined;
  const own = (value as Record<string, unknown>).rate_limits;
  if (typeof own === 'object' && own !== null) return own;
  for (const child of Object.values(value)) {
    const found = findRateLimits(child);
    if (found) return found;
  }
  return undefined;
}

function newestRollouts(dir: string, count: number): { file: string; mtime: number }[] {
  const found: { file: string; mtime: number }[] = [];
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const base = path.basename(name);
    if (!base.startsWith('rollout-') || !base.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    found.push({ file, mtime: fs.statSync(file).mtimeMs / 1000 });
  }
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, count);
}

export function readCodexUsage(a: Account): UsageRow {
  const id = accountId(a);
  try {
    // A session that has not had a reply yet records no limits.
    for (const { file, mtime } of newestRollouts(path.join(a.dir, 'sessions'), 5)) {
      try {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          // Rollouts run to megabytes, so only parse lines that can match.
          if (!lines[i].includes('"rate_limits"')) continue;
          let limits: any;
          try {
            limits = findRateLimits(JSON.parse(lines[i]));
          } catch {
            continue; // partially written line
          }
          if (!limits) continue;
          const short = toWindow(limits.primary?.used_percent, limits.primary?.resets_at);
          const long = toWindow(limits.secondary?.used_percent, limits.secondary?.resets_at);
          if (short || long) return { id, short, long, at: Math.floor(mtime) };
        }
      } catch {
        // One unreadable file must not stop the fallback.
      }
    }
  } catch {
    // No sessions yet, or unreadable: one account must not break the table.
  }
  return { id };
}

// Without quota data, the Antigravity row counts the calls the step log recorded.
function agyCalls(home: string, now: number): number {
  try {
    return readSteps(home).filter((s) => s.provider === 'agy' && Date.parse(s.ts) / 1000 >= now - 86400).length;
  } catch {
    return 0; // An unreadable log must not break the table.
  }
}

export type RunAgy = (a: Account) => string | undefined;

export const defaultRunAgy: RunAgy = () => {
  const res = spawnSync('agy', ['usage', '--json'], { encoding: 'utf8', timeout: 15000 });
  return res.error || res.status !== 0 ? undefined : res.stdout;
};

const AGY_LABELS: Record<string, string> = { 'Gemini Models': 'gemini', 'Claude and GPT models': 'claude+gpt' };

function agyRows(id: string, groups: any, at: number): UsageRow[] {
  return groups.map((g: any) => {
    const window = (name: string) => {
      const b = g.buckets.find((x: any) => x.window === name);
      // null would coerce to 0, which reads as fully used.
      const pct = Number.isFinite(b?.remaining_fraction) ? Math.round((1 - b.remaining_fraction) * 100) : NaN;
      const resetsAt = Date.parse(b?.reset_time) / 1000;
      return Number.isFinite(pct) ? { pct, resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined } : undefined;
    };
    const label = AGY_LABELS[g.name] ?? g.name.toLowerCase().replace(/\s+/g, '');
    return { id: `${id} ${label}`, short: window('5h'), long: window('weekly'), at };
  });
}

export function readAgyUsage(home: string, a: Account, now: number, run: RunAgy = defaultRunAgy): UsageRow[] {
  const id = accountId(a);
  const file = path.join(home, 'usage', `agy-${a.name}.json`);
  const fallback = () => [{ id, calls: agyCalls(home, now) }];
  try {
    const { at, groups } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Math.abs(now - at) < 60) {
      const rows = agyRows(id, groups, at);
      return rows.length ? rows : fallback();
    }
  } catch {
    // No usable cache: ask agy.
  }
  let groups: unknown = [];
  let rows: UsageRow[] = [];
  try {
    const found = JSON.parse(run(a) ?? '').command.data.groups;
    rows = agyRows(id, found, now);
    groups = found;
  } catch {
    // agy missing, failed or changed its output.
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Failures are cached too (no groups), so a hanging agy is not waited on at every print.
    fs.writeFileSync(file, JSON.stringify({ at: now, groups: rows.length ? groups : [] }));
  } catch {
    // The cache is optional.
  }
  return rows.length ? rows : fallback();
}

export function collectUsage(cfg: Config, home: string, now = Math.floor(Date.now() / 1000), run: RunAgy = defaultRunAgy): UsageRow[] {
  return cfg.accounts.flatMap((a) => {
    if (a.provider === 'claude') return readClaudeUsage(home, a);
    if (a.provider === 'codex') return readCodexUsage(a);
    return a.provider === 'agy' ? readAgyUsage(home, a, now, run) : { id: accountId(a) };
  });
}

export function formatReset(resetsAt: number, now: number): string {
  // toString() is local time with fixed English names: "Sat Jan 02 2027 12:00:00 ..."
  const [day, month, date, , time] = new Date(resetsAt * 1000).toString().split(' ');
  const hm = time.slice(0, 5);
  return Math.abs(resetsAt - now) < 86400 ? hm : `${day} ${date} ${month} ${hm}`;
}

function formatAge(at: number | undefined, now: number): string {
  if (at === undefined) return 'no data';
  const age = now - at;
  if (age < 300) return '';
  return age < 3600 ? `${Math.floor(age / 60)}m old` : `${Math.floor(age / 3600)}h old`;
}

export function renderUsage(rows: UsageRow[], now: number, warnPercent: number): string {
  const cells = (w?: Window) => {
    if (!w) return ['n/a', 'n/a'];
    // Past its reset the recorded percent no longer applies.
    if (w.resetsAt !== undefined && w.resetsAt <= now) return ['0%', 'reset'];
    const reset = w.resetsAt === undefined ? 'n/a' : formatReset(w.resetsAt, now);
    return [`${Math.floor(w.pct)}%${w.pct >= warnPercent ? '!' : ''}`, reset];
  };
  const table = [
    ['Account', '5h', 'Resets', '7d', 'Resets', 'Age'],
    ...rows.map((r) => [
      r.id,
      ...cells(r.short),
      ...cells(r.long),
      r.calls === undefined ? formatAge(r.at, now) : `${r.calls} calls/24h`,
    ]),
  ];
  const widths = table[0].map((_, col) => Math.max(...table.map((line) => line[col].length)));
  return table.map((line) => line.map((cell, col) => cell.padEnd(widths[col])).join('  ').trimEnd()).join('\n');
}
