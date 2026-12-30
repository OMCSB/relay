process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account } from '../src/config.ts';
import { collectUsage, readAgyUsage, readClaudeUsage, readCodexUsage, renderUsage } from '../src/usage.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const claude: Account = { provider: 'claude', name: 'default', dir: '/unused' };
const codex = (dir: string): Account => ({ provider: 'codex', name: 'default', dir });
const agy: Account = { provider: 'agy', name: 'default', dir: '/unused' };
// Tests must never spawn the real agy.
const noAgy = () => undefined;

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
  const rows = collectUsage({ accounts, warnPercent: 90, shareProjects: false }, claudeHome(cache), undefined, noAgy);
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
  const rows = collectUsage({ accounts: [{ provider: 'agy', name: 'default', dir: tmp() }], warnPercent: 90, shareProjects: false }, home, now, noAgy);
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
  const rows = collectUsage({ accounts: [{ provider: 'agy', name: 'default', dir: tmp() }], warnPercent: 90, shareProjects: false }, home, undefined, noAgy);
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

const agyJson = JSON.stringify({
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { window: 'weekly', remaining_fraction: 0.6656631827354431, reset_time: '2027-01-03T10:12:45Z' },
            { window: '5h', remaining_fraction: 0.9799333214759827, reset_time: '2026-12-30T13:52:56Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { window: 'weekly', remaining_fraction: 0.438247412443161, reset_time: '2027-01-04T17:12:33Z' },
            { window: '5h', remaining_fraction: 0.28168728947639465, reset_time: '2026-12-30T11:57:59Z' },
          ],
        },
      ],
    },
  },
});

test('agy usage json becomes one row per group', () => {
  const now = Date.UTC(2026, 11, 30, 10, 0) / 1000;
  const rows = collectUsage({ accounts: [agy], warnPercent: 90, shareProjects: false }, tmp(), now, () => agyJson);
  assert.deepEqual(rows.map((r) => [r.id, r.short?.pct, r.long?.pct, r.at]), [
    ['agy/default gemini', 2, 33, now],
    ['agy/default claude+gpt', 72, 56, now],
  ]);
  assert.equal(rows[0].short?.resetsAt, Date.UTC(2026, 11, 30, 13, 52, 56) / 1000);
});

test('agy cache is reused within 60 seconds', () => {
  const home = tmp();
  let calls = 0;
  const run = () => (calls++, agyJson);
  const first = readAgyUsage(home, agy, 1000, run);
  assert.deepEqual(readAgyUsage(home, agy, 1030, run), first);
  assert.equal(calls, 1);
  assert.equal(readAgyUsage(home, agy, 1060, run)[0].at, 1060);
  assert.equal(calls, 2);
});

test('agy failure falls back to the calls row', () => {
  assert.deepEqual(readAgyUsage(tmp(), agy, 1000, noAgy), [{ id: 'agy/default', calls: 0 }]);
});

test('unexpected json falls back', () => {
  for (const out of ['{"command":{}}', 'not json', 'null', '{"command":{"data":{"groups":[]}}}', '{"command":{"data":{"groups":[null]}}}']) {
    assert.deepEqual(readAgyUsage(tmp(), agy, 1000, () => out), [{ id: 'agy/default', calls: 0 }]);
  }
});

test('agy failure is cached for 60 seconds', () => {
  const home = tmp();
  let calls = 0;
  const run = () => (calls++, undefined);
  for (const now of [1000, 1030]) assert.deepEqual(readAgyUsage(home, agy, now, run), [{ id: 'agy/default', calls: 0 }]);
  assert.equal(calls, 1);
});

test('agy window without a numeric remaining fraction is left out', () => {
  const reset_time = '2027-01-03T10:12:45Z';
  const buckets = [
    { window: '5h', remaining_fraction: null, reset_time },
    { window: 'weekly', reset_time },
  ];
  const out = JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets }] } } });
  const [row] = readAgyUsage(tmp(), agy, 1000, () => out);
  assert.equal(row.short, undefined);
  assert.equal(row.long, undefined);
});

test('falls back to an older rollout when the newest has no rate_limits', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sessions'));
  const add = (name: string, line: string, mtime: number) => {
    const file = path.join(dir, 'sessions', `rollout-${name}.jsonl`);
    fs.writeFileSync(file, line + '\n');
    fs.utimesSync(file, mtime, mtime);
  };
  const limits = (pct: number) => `{"rate_limits":{"primary":{"used_percent":${pct},"resets_at":9999999999}}}`;
  add('old', limits(12), 1000);
  add('older', limits(50), 500);
  add('new', '{"type":"message"}', 2000);
  // A directory cannot be read as a file: it is skipped, not fatal.
  const broken = path.join(dir, 'sessions', 'rollout-broken.jsonl');
  fs.mkdirSync(broken);
  fs.utimesSync(broken, 3000, 3000);
  const row = readCodexUsage(codex(dir));
  assert.equal(row.short?.pct, 12);
  assert.equal(row.at, 1000);
  // Only the 5 newest files are read.
  for (let i = 0; i < 4; i++) add(`empty${i}`, '{}', 1500 + i);
  assert.deepEqual(readCodexUsage(codex(dir)), { id: 'codex/default' });
});

test('agy bucket without a reset time still gives a window', () => {
  const buckets = [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: 0, reset_time: 'x' }];
  const out = JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets }] } } });
  const rows = readAgyUsage(tmp(), agy, 1000, () => out);
  assert.deepEqual(rows[0].short, { pct: 0, resetsAt: undefined });
  assert.deepEqual(rows[0].long, { pct: 100, resetsAt: undefined });
  assert.match(renderUsage(rows, 1000, 90), /agy\/default gemini +0% +n\/a +100%! +n\/a/);
});
