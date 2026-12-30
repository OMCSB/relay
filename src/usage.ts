import fs from 'node:fs';
import path from 'node:path';
import { accountId, type Account, type Config } from './config.ts';
import { readSteps } from './log.ts';

export interface Window {
  pct: number;
  resetsAt: number;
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

function newestRollout(dir: string): { file: string; mtime: number } | undefined {
  let newest: { file: string; mtime: number } | undefined;
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const base = path.basename(name);
    if (!base.startsWith('rollout-') || !base.endsWith('.jsonl')) continue;
    const file = path.join(dir, name);
    const mtime = fs.statSync(file).mtimeMs / 1000;
    if (!newest || mtime > newest.mtime) newest = { file, mtime };
  }
  return newest;
}

export function readCodexUsage(a: Account): UsageRow {
  const id = accountId(a);
  try {
    const newest = newestRollout(path.join(a.dir, 'sessions'));
    if (!newest) return { id };
    const lines = fs.readFileSync(newest.file, 'utf8').split('\n');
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
      if (short || long) return { id, short, long, at: Math.floor(newest.mtime) };
    }
  } catch {
    // No sessions yet, or unreadable: one account must not break the table.
  }
  return { id };
}

// Antigravity exposes no quota, so its row counts the calls the step log recorded.
function agyCalls(home: string, now: number): number {
  try {
    return readSteps(home).filter((s) => s.provider === 'agy' && Date.parse(s.ts) / 1000 >= now - 86400).length;
  } catch {
    return 0; // An unreadable log must not break the table.
  }
}

export function collectUsage(cfg: Config, home: string, now = Math.floor(Date.now() / 1000)): UsageRow[] {
  const calls = cfg.accounts.some((a) => a.provider === 'agy') ? agyCalls(home, now) : 0;
  return cfg.accounts.map((a) => {
    if (a.provider === 'claude') return readClaudeUsage(home, a);
    if (a.provider === 'codex') return readCodexUsage(a);
    return a.provider === 'agy' ? { id: accountId(a), calls } : { id: accountId(a) };
  });
}

function formatReset(resetsAt: number, now: number): string {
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
    if (w.resetsAt <= now) return ['0%', 'reset'];
    return [`${Math.floor(w.pct)}%${w.pct >= warnPercent ? '!' : ''}`, formatReset(w.resetsAt, now)];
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
