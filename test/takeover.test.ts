import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseChoice, pickOption } from '../src/ask.ts';
import type { Account, Config } from '../src/config.ts';
import type { Step } from '../src/log.ts';
import {
  buildHandover,
  copySession,
  findSession,
  handoverPath,
  handoverPrompt,
  logTakeover,
  renderMenu,
  takeoverDue,
  takeoverOptions,
} from '../src/takeover.ts';
import type { UsageRow } from '../src/usage.ts';

process.env.TZ = 'UTC';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const now = 1_800_000_000;
const text = "You've hit your 5-hour limit · resets 12pm (Asia/Kuala_Lumpur)";
const limitLine = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  apiError: 'usage_limit_reached',
  error: 'rate_limit',
  message: { content: [{ type: 'text', text }] },
});
const userLine = JSON.stringify({ type: 'user', message: { content: 'hi' } });

function session(home: string, lines: string[] = [userLine]): Step {
  const transcript = path.join(home, 's1.jsonl');
  fs.writeFileSync(transcript, lines.join('\n') + '\n');
  return { ts: new Date(now * 1000).toISOString(), event: 'session', session: 's1', account: 'a', transcript };
}

test('a normal session is not due', () => {
  const home = tmp();
  const s = session(home);
  const usage = { id: 'claude:a', short: { pct: 97, resetsAt: now + 60 }, at: now };
  assert.equal(takeoverDue(home, [s], s, usage, now), undefined);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('a handover note is due, ahead of a limit', () => {
  const home = tmp();
  const s = session(home, [limitLine]);
  assert.equal(handoverPath(home, 's1'), path.join(home, 'handovers', 's1.md'));
  fs.mkdirSync(path.join(home, 'handovers'));
  fs.writeFileSync(handoverPath(home, 's1'), 'note');
  assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'handover', detail: 'handover note written' });
});

test('a limit step for the session is due', () => {
  const home = tmp();
  const s = session(home);
  const limit: Step = { ts: s.ts, event: 'limit', session: 's1', account: 'a', error: 'rate_limit' };
  assert.deepEqual(takeoverDue(home, [s, limit], s, undefined, now), { reason: 'limit', detail: 'rate_limit' });
  assert.equal(takeoverDue(home, [s, { ...limit, session: 's2' }], s, undefined, now), undefined);
});

const meta = JSON.stringify({ type: 'system', content: 'x'.repeat(100) });
const assistantLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });

test('limit error followed by 300 metadata lines is due', () => {
  const home = tmp();
  const big = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(300 * 1024) });
  const s = session(home, [userLine, limitLine, ...Array(150).fill(meta), big, ...Array(150).fill(meta), '{"partial']);
  assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'limit', detail: text });
});

test('limit error followed by a later user turn is not due', () => {
  const home = tmp();
  const s = session(home, [limitLine, userLine, meta]);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('limit error followed by a later assistant turn is not due', () => {
  const home = tmp();
  const s = session(home, [limitLine, assistantLine, meta]);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('a limit line without a text block is still due', () => {
  const home = tmp();
  for (const content of [undefined, 'limit', []]) {
    const line = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, apiError: 'usage_limit_reached', message: { content } });
    const s = session(home, [line]);
    assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'limit', detail: 'usage limit' });
  }
});

test('a missing transcript does not throw', () => {
  const home = tmp();
  const s = { ...session(home), transcript: path.join(home, 'none.jsonl') };
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
  assert.equal(takeoverDue(home, [s], { ...s, transcript: undefined }, undefined, now), undefined);
});

test('fresh usage at 98% or more is due; stale or reset usage is not', () => {
  const home = tmp();
  const s = session(home);
  const window = { pct: 98.4, resetsAt: now + 60 };
  const due = (usage: Parameters<typeof takeoverDue>[3]) => takeoverDue(home, [s], s, usage, now);
  assert.deepEqual(due({ id: 'claude:a', short: window, at: now - 599 }), { reason: 'limit', detail: '5h at 98%' });
  assert.deepEqual(due({ id: 'claude:a', long: window, at: now }), { reason: 'limit', detail: '7d at 98%' });
  assert.equal(due({ id: 'claude:a', short: window, at: now - 700 }), undefined);
  assert.equal(due({ id: 'claude:a', short: window }), undefined);
  assert.equal(due({ id: 'claude:a', short: { pct: 100, resetsAt: now }, at: now }), undefined);
  assert.equal(due({ id: 'claude:a', long: { pct: 100, resetsAt: now - 1 }, at: now }), undefined);
});

test('findSession picks the newest session of the account since the start', () => {
  const at = (s: number, session: string, account = 'a', event = 'session'): Step => ({
    ts: new Date(s * 1000).toISOString(),
    event,
    session,
    account,
  });
  const steps = [at(5, 'old'), at(10, 's1'), at(11, 's2'), at(12, 'other', 'b'), at(13, 't', 'a', 'tool')];
  assert.equal(findSession(steps, 'a', 10_000)?.session, 's2');
  assert.equal(findSession(steps, 'a', 12_000), undefined);
});

const account = (provider: Account['provider'], name: string): Account => ({ provider, name, dir: `/x/${provider}-${name}` });
const main = account('claude', 'default');
const cfg: Config = {
  accounts: [account('agy', 'default'), main, account('codex', 'default'), account('claude', 'devtech')],
  warnPercent: 90,
  shareProjects: false,
};
const w = (pct: number, resetsAt = now + 3600) => ({ pct, resetsAt });
const at2150 = now + 13 * 3600 + 50 * 60; // now is 08:00 UTC
const rows: UsageRow[] = [
  { id: 'claude/default', short: w(100, at2150), long: w(40, now + 3 * 86400) },
  { id: 'claude/devtech', short: w(4), long: w(1) },
  { id: 'codex/default', short: w(3), long: w(7) },
  { id: 'agy/default gemini', short: w(2), long: w(10) },
  { id: 'agy/default claude+gpt', short: w(72), long: w(10) },
];

test('options list claude, then codex and agy, then wait', () => {
  const options = takeoverOptions(cfg, main, rows, now);
  assert.deepEqual(options.map((o) => [o.kind, o.account?.provider, o.label]), [
    ['resume', 'claude', 'Claude devtech     5h 4%  7d 1%   (resumes this conversation; history is sent using devtech)'],
    ['handover', 'codex', 'GPT via Codex      5h 3%  7d 7%   (handover note, some context lost)'],
    ['handover', 'agy', 'Antigravity        gemini 5h 2% · claude+gpt 5h 72%   (handover note)'],
    ['wait', undefined, 'Wait until 21:50'],
  ]);
});

test('orchestrator fallback orders the options, wait stays last', () => {
  const orch = { name: 'o', purpose: 'p', provider: 'claude' as const, model: 'm', orchestrator: true, fallback: ['agy/default', 'claude/devtech'] };
  const options = takeoverOptions({ ...cfg, roles: [orch] }, main, [], now);
  assert.deepEqual(options.map((o) => o.account && `${o.account.provider}/${o.account.name}`), [
    'agy/default', 'claude/devtech', 'codex/default', undefined,
  ]);
});

test('exhausted windows are marked, reset ones read 0% and missing ones n/a', () => {
  const labels = takeoverOptions(cfg, main, [
    { id: 'claude/devtech', short: w(98.4), long: w(100, now) },
    { id: 'agy/default gemini', short: w(5), long: w(99) },
    { id: 'agy/default claude+gpt' },
  ], now).map((o) => o.label);
  assert.match(labels[0], /5h 98%! {2}7d 0% /);
  assert.match(labels[1], /5h n\/a {2}7d n\/a /);
  assert.match(labels[2], /gemini 5h 5% 7d 99%! · claude\+gpt 5h n\/a /);
  assert.equal(labels[3], 'Wait until n/a');
  assert.match(takeoverOptions(cfg, main, [{ id: 'agy/default', calls: 3 }], now)[2].label, /^Antigravity +5h n\/a /);
});

test('two accounts of one tool are told apart by name', () => {
  const two = { ...cfg, accounts: [main, account('codex', 'default'), account('codex', 'work')] };
  const labels = takeoverOptions(two, main, [], now).map((o) => o.label);
  assert.match(labels[0], /^GPT via Codex default /);
  assert.match(labels[1], /^GPT via Codex work /);
});

test('renderMenu numbers the options under the reason', () => {
  const options = [
    { kind: 'resume' as const, label: 'Claude devtech' },
    { kind: 'wait' as const, label: 'Wait until 21:50' },
  ];
  assert.equal(
    renderMenu(main, { reason: 'limit', detail: '5h at 98%' }, options),
    'Claude (default) 5h at 98%.\nContinue this task on:\n  1) Claude devtech\n  2) Wait until 21:50',
  );
});

test('pickOption gives nothing without a terminal', async () => {
  const { isTTY } = process.stdin;
  process.stdin.isTTY = false;
  try {
    assert.equal(await pickOption('Pick', 3), undefined);
  } finally {
    process.stdin.isTTY = isTTY;
  }
});

test('parseChoice accepts only a number in range', () => {
  for (const answer of ['', 'x', '1.5', '0', '4']) assert.equal(parseChoice(answer, 3), undefined);
  assert.equal(parseChoice(' 2 ', 3), 2);
});

test('wait lasts until every exhausted window has reset', () => {
  const wait = (short: ReturnType<typeof w>, long: ReturnType<typeof w>) =>
    takeoverOptions(cfg, main, [{ id: 'claude/default', short, long }], now).at(-1)?.label;
  const h5 = now + 5 * 3600; // 13:00
  const d3 = now + 3 * 86400; // Mon 18 Jan 08:00
  assert.equal(wait(w(100, h5), w(99, d3)), 'Wait until Mon 18 Jan 08:00');
  assert.equal(wait(w(99, d3), w(100, h5)), 'Wait until Mon 18 Jan 08:00');
  assert.equal(wait(w(10, h5), w(20, d3)), 'Wait until 13:00');
  assert.equal(wait(w(10, h5), w(99, d3)), 'Wait until Mon 18 Jan 08:00');
  assert.equal(wait(w(100, now), w(20, d3)), 'Wait until Mon 18 Jan 08:00');
});

function accountDirs() {
  const from = tmp();
  const to = tmp();
  const proj = path.join(from, 'projects', 'p');
  fs.mkdirSync(path.join(proj, 's1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, 's1.jsonl'), 'main');
  fs.writeFileSync(path.join(proj, 's1', 'subagents', 'agent-1.jsonl'), 'sub');
  return { from, to, transcript: path.join(proj, 's1.jsonl'), target: path.join(to, 'projects', 'p', 's1.jsonl') };
}

test('copySession copies the transcript and its folder', () => {
  const { from, to, transcript, target } = accountDirs();
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'copied' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'main');
  assert.equal(fs.readFileSync(path.join(to, 'projects', 'p', 's1', 'subagents', 'agent-1.jsonl'), 'utf8'), 'sub');
  assert.equal(fs.readFileSync(transcript, 'utf8'), 'main');
});

const backups = (file: string) =>
  fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.relay-bak-`));
const targetSub = (to: string) => path.join(to, 'projects', 'p', 's1', 'subagents', 'agent-1.jsonl');

function existing(main: string, sub: string) {
  const dirs = accountDirs();
  fs.mkdirSync(path.dirname(targetSub(dirs.to)), { recursive: true });
  fs.writeFileSync(dirs.target, main);
  fs.writeFileSync(targetSub(dirs.to), sub);
  return dirs;
}

test('a stale target copy is backed up and updated', () => {
  const { from, to, transcript, target } = existing('ma', 's');
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'updated' });
  for (const [file, fresh, old] of [[target, 'main', 'ma'], [targetSub(to), 'sub', 's']]) {
    assert.equal(fs.readFileSync(file, 'utf8'), fresh);
    const [backup, ...rest] = backups(file);
    assert.match(backup, /\.relay-bak-\d{14}$/);
    assert.equal(rest.length, 0);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), backup), 'utf8'), old);
  }
});

test('a diverged target is left alone and reported', () => {
  // Longer than the source and different from it.
  for (const theirs of ['main and more', 'mb']) {
    const { from, to, transcript, target } = existing(theirs, theirs);
    assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'diverged' });
    for (const file of [target, targetSub(to)]) {
      assert.equal(fs.readFileSync(file, 'utf8'), theirs);
      assert.deepEqual(backups(file), []);
    }
  }
});

test('an identical target reports same', () => {
  const { from, to, transcript, target } = existing('main', 'sub');
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'same' });
  assert.deepEqual(backups(target), []);
  assert.deepEqual(backups(targetSub(to)), []);
});

test('copySession accepts accounts that share projects', () => {
  const { from, to, transcript, target } = accountDirs();
  fs.symlinkSync(path.join(from, 'projects'), path.join(to, 'projects'));
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'same' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'main');
});

test('copySession rejects a transcript outside the account', () => {
  const { from, to, transcript } = accountDirs();
  const message = { message: `Session transcript is not inside ${to}` };
  assert.throws(() => copySession(transcript, to, from), message);
  assert.throws(() => copySession(path.join(to, 'projects', '..', 's1.jsonl'), to, from), message);
});

test('buildHandover prefers the /handover note', () => {
  const home = tmp();
  const s = session(home);
  fs.mkdirSync(path.join(home, 'handovers'));
  fs.writeFileSync(handoverPath(home, 's1'), 'note');
  fs.chmodSync(handoverPath(home, 's1'), 0o644);
  assert.equal(buildHandover(home, s), handoverPath(home, 's1'));
  assert.equal(fs.statSync(handoverPath(home, 's1')).mode & 0o777, 0o600);
});

test('buildHandover summarises the transcript without tool results', () => {
  const home = tmp();
  const user = (content: unknown, extra = {}) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content }, ...extra });
  const reply = (...content: unknown[]) => JSON.stringify({ type: 'assistant', message: { content } });
  const use = (name: string, file_path: string) => ({ type: 'tool_use', name, input: { file_path } });
  const s = session(home, [
    user('first request'),
    user('second request'),
    user([{ type: 'text', text: 'third request' + 'x'.repeat(600) }]),
    reply(use('Edit', '/a'), use('Write', '/b'), use('Read', '/read-only')),
    user([{ type: 'tool_result', content: 'SECRET' }]),
    user('<command-name>/clear</command-name>'),
    user('injected skill text', { isMeta: true }),
    'not json',
    user('fourth request'),
    reply({ type: 'text', text: 'final reply' }),
    reply(use('MultiEdit', '/a')),
    limitLine,
  ]);
  s.cwd = '/work';
  const file = buildHandover(home, s);
  assert.equal(file, path.join(home, 'handovers', 's1-auto.md'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const note = fs.readFileSync(file, 'utf8');
  assert.ok(note.startsWith('# Handover (automatic)\n'));
  assert.match(note, /^session: s1$/m);
  assert.match(note, /^cwd: \/work$/m);
  const section = (title: string) => note.split(`## ${title}\n\n`)[1].split('\n\n## ')[0].trim();
  const third = ('third request' + 'x'.repeat(600)).slice(0, 500);
  assert.equal(section('Last requests'), `- second request\n- ${third}\n- fourth request`);
  assert.equal(section('Last reply'), 'final reply');
  assert.equal(section('Files touched'), '- /a\n- /b');
  assert.doesNotMatch(note, /SECRET|command-name|injected/);
});

test('handoverPrompt includes the note', () => {
  const file = path.join(tmp(), 'n.md');
  fs.writeFileSync(file, 'the note');
  assert.equal(
    handoverPrompt(file),
    `Continue the task described in this handover note. Read it first: ${file}\n\nthe note`,
  );
});

test('logTakeover appends a step and ignores errors', () => {
  const home = tmp();
  const entry = { session: 's1', from: 'claude/a', to: 'codex/default', reason: 'limit' };
  logTakeover(home, entry);
  const file = path.join(home, 'log', 'steps.jsonl');
  const { ts, ...step } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Date.parse(ts));
  assert.deepEqual(step, { event: 'takeover', ...entry });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  logTakeover(path.join(home, 'missing'), entry);
  assert.equal(fs.existsSync(path.join(home, 'missing')), false);
});

test('copySession reports the worst status of all copied files', () => {
  const { from, to, transcript } = existing('main', 'theirs');
  assert.equal(copySession(transcript, from, to).status, 'diverged');
});

const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();

test('a diverged main transcript leaves the target folder untouched', () => {
  const { from, to, transcript, target } = accountDirs();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'theirs');
  const before = tree(to);
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'diverged' });
  assert.deepEqual(tree(to), before);
  assert.equal(fs.readFileSync(target, 'utf8'), 'theirs');
});

test('a diverged subagent file leaves every target file untouched', () => {
  // The other files are stale or missing, so each would be written if checked one at a time.
  const { from, to, transcript, target } = existing('ma', 'theirs');
  const subagents = path.join(path.dirname(transcript), 's1', 'subagents');
  for (const name of ['agent-0.jsonl', 'agent-2.jsonl']) fs.writeFileSync(path.join(subagents, name), 'new');
  const before = tree(to);
  assert.deepEqual(copySession(transcript, from, to), { path: target, status: 'diverged' });
  assert.deepEqual(tree(to), before);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ma');
  assert.equal(fs.readFileSync(targetSub(to), 'utf8'), 'theirs');
});

test('after a launch, a limit without a usable timestamp does not count', () => {
  const home = tmp();
  for (const timestamp of [undefined, 'junk']) {
    const s = session(home, [JSON.stringify({ ...JSON.parse(limitLine), timestamp })]);
    const limit: Step = { ts: timestamp ?? '', event: 'limit', session: 's1' };
    assert.equal(takeoverDue(home, [s, limit], s, undefined, now, 1), undefined);
    assert.equal(takeoverDue(home, [s], s, undefined, now, 1), undefined);
    assert.equal(takeoverDue(home, [s, limit], s, undefined, now)?.reason, 'limit');
    assert.equal(takeoverDue(home, [s], s, undefined, now)?.reason, 'limit');
  }
});

test('an injected line after the limit error does not hide it', () => {
  const home = tmp();
  const injected = JSON.stringify({ type: 'user', isMeta: true, message: { content: 'reminder' } });
  const s = session(home, [limitLine, injected]);
  assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'limit', detail: text });
});

test('a full window without a reset time is exhausted, never expired', () => {
  const rows: UsageRow[] = [
    { id: 'claude/default', short: { pct: 100 }, at: now },
    { id: 'claude/devtech', short: { pct: 0 }, long: { pct: 100 } },
    { id: 'agy/default gemini', short: { pct: 40 }, long: { pct: 100 } },
  ];
  const labels = takeoverOptions(cfg, main, rows, now).map((o) => o.label);
  assert.match(labels[0], /5h 0% {2}7d 100%! /);
  assert.match(labels[2], /gemini 5h 40% 7d 100%! {3}\(/);
  assert.equal(labels[3], 'Wait until n/a');
  const home = tmp();
  const s = session(home);
  assert.deepEqual(takeoverDue(home, [s], s, rows[0], now), { reason: 'limit', detail: '5h at 100%' });
  assert.equal(takeoverDue(home, [s], s, { ...rows[0], at: now - 600 }, now), undefined);
});
