process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account } from '../src/config.ts';
import { collectUsage, readClaudeUsage, readCodexUsage, renderUsage } from '../src/usage.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const claude: Account = { provider: 'claude', name: 'default', dir: '/unused' };
const codex = (dir: string): Account => ({ provider: 'codex', name: 'default', dir });

function claudeHome(text: string): string {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'usage'));
  fs.writeFileSync(path.join(home, 'usage', 'default.json'), text);
  return home;
}

const cache = JSON.stringify({
  at: 1798616349,
  rl: {
    five_hour: { used_percentage: 39, resets_at: 1798620600 },
    seven_day: { used_percentage: 88, resets_at: 1799067600 },
  },
});

test('reads the Claude cache', () => {
  const row = readClaudeUsage(claudeHome(cache), claude);
  assert.equal(row.id, 'claude/default');
  assert.equal(row.short?.pct, 39);
  assert.equal(row.long?.resetsAt, 1799067600);
  assert.equal(row.at, 1798616349);
});

test('missing Claude cache gives an empty row', () => {
  assert.deepEqual(readClaudeUsage(tmp(), claude), { id: 'claude/default' });
});

test('corrupt Claude cache gives an empty row', () => {
  for (const text of ['{bad', 'null', '{"at":1,"rl":null}']) {
    assert.deepEqual(readClaudeUsage(claudeHome(text), claude), { id: 'claude/default' });
  }
});

test('reads the latest valid Codex rate_limits and skips a partial last line', () => {
  const dir = tmp();
  const day = path.join(dir, 'sessions', '2026', '12', '30');
  fs.mkdirSync(day, { recursive: true });
  const newest = path.join(day, 'rollout-b.jsonl');
  fs.copyFileSync(new URL('./fixtures/rollout.jsonl', import.meta.url), newest);
  fs.utimesSync(newest, 2000, 2000);
  // Sorts first and last by name, but is older by mtime.
  for (const name of ['rollout-a.jsonl', 'rollout-c.jsonl']) {
    const old = path.join(day, name);
    fs.writeFileSync(old, '{"rate_limits":{"primary":{"used_percent":99,"resets_at":1}}}\n');
    fs.utimesSync(old, 1000, 1000);
  }
  const row = readCodexUsage(codex(dir));
  assert.equal(row.short?.pct, 39);
  assert.equal(row.long?.pct, 6);
  assert.equal(row.at, 2000);
});

test('Codex dir without sessions gives an empty row', () => {
  assert.deepEqual(readCodexUsage(codex(tmp())), { id: 'codex/default' });
});

test('collectUsage returns one row per account, agy without windows', () => {
  const accounts: Account[] = [claude, codex(tmp()), { provider: 'agy', name: 'default', dir: tmp() }];
  const rows = collectUsage({ accounts, warnPercent: 90, shareProjects: false }, claudeHome(cache));
  assert.deepEqual(rows.map((r) => r.id), ['claude/default', 'codex/default', 'agy/default']);
  assert.equal(rows[0].short?.pct, 39);
  assert.deepEqual(rows[2], { id: 'agy/default', calls: 0 });
});

test('agy row counts calls in the last 24 hours', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0) / 1000;
  const home = tmp();
  fs.mkdirSync(path.join(home, 'log'));
  const step = (secondsAgo: number, provider: string) =>
    JSON.stringify({ ts: new Date((now - secondsAgo) * 1000).toISOString(), event: 'tool', provider });
  fs.writeFileSync(
    path.join(home, 'log', 'steps.jsonl'),
    [step(60, 'agy'), step(86399, 'agy'), step(86401, 'agy'), step(60, 'codex')].join('\n') + '\n',
  );
  const rows = collectUsage({ accounts: [{ provider: 'agy', name: 'default', dir: tmp() }], warnPercent: 90, shareProjects: false }, home, now);
  assert.deepEqual(rows, [{ id: 'agy/default', calls: 2 }]);
});

test('renders n/a, warning marks and age', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0) / 1000;
  const out = renderUsage(
    [
      {
        id: 'claude/default',
        short: { pct: 39.9, resetsAt: now + 3600 },
        long: { pct: 88, resetsAt: now + 3 * 86400 },
        at: now - 7200,
      },
      { id: 'claude/devtech' },
    ],
    now,
    85,
  );
  const [head, main, devtech] = out.split('\n');
  assert.match(head, /^Account +5h +Resets +7d +Resets +Age$/);
  assert.match(main, /^claude\/default +39% +13:00 +88%! +Sat 02 Jan 12:00 +2h old$/);
  assert.match(devtech, /^claude\/devtech +n\/a +n\/a +n\/a +n\/a +no data$/);
  assert.equal(head.indexOf('5h'), main.indexOf('39%'));
});

test('age is empty when fresh and in minutes under an hour', () => {
  const line = (age: number) => renderUsage([{ id: 'x', at: 10000 - age }], 10000, 90).split('\n')[1];
  assert.doesNotMatch(line(299), /old|no data/);
  assert.match(line(300), /5m old$/);
  assert.match(line(3599), /59m old$/);
  assert.match(line(3600), /1h old$/);
});

test('renders an expired window as 0% and reset', () => {
  const now = 100000;
  for (const resetsAt of [now - 60, now]) {
    const line = renderUsage([{ id: 'x', short: { pct: 95, resetsAt }, at: now }], now, 90).split('\n')[1];
    assert.match(line, /^x +0% +reset +n\/a +n\/a$/);
  }
});

test('unreadable log counts zero calls', () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, 'log', 'steps.jsonl'), { recursive: true });
  const rows = collectUsage({ accounts: [{ provider: 'agy', name: 'default', dir: tmp() }], warnPercent: 90, shareProjects: false }, home);
  assert.equal(rows[0].calls, 0);
});

test('renders agy calls', () => {
  const line = renderUsage([{ id: 'agy/default', calls: 2 }], 100000, 90).split('\n')[1];
  assert.match(line, /^agy\/default +n\/a +n\/a +n\/a +n\/a +2 calls\/24h$/);
});

test('ignores a non-numeric at', () => {
  const home = claudeHome('{"at":"soon","rl":{"five_hour":{"used_percentage":1,"resets_at":9999999999}}}');
  const out = renderUsage([readClaudeUsage(home, claude)], 100000, 90);
  assert.match(out, /no data$/);
  assert.doesNotMatch(out, /NaN/);
});

function rollout(...lines: string[]): string {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions', 'rollout-a.jsonl'), lines.join('\n') + '\n');
  return dir;
}

test('skips an unusable rate_limits line and uses an earlier valid one', () => {
  const dir = rollout(
    '{"rate_limits":{"primary":{"used_percent":12,"resets_at":9999999999}}}',
    '{"rate_limits":{"primary":null,"secondary":null}}',
  );
  assert.equal(readCodexUsage(codex(dir)).short?.pct, 12);
});

test('rollout without rate_limits gives an empty row', () => {
  assert.deepEqual(readCodexUsage(codex(rollout('{"type":"message"}'))), { id: 'codex/default' });
});
