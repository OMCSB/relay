import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { projectKey } from '../src/context.ts';

const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const HOME = path.join(tmp, 'home');
  const RELAY_HOME = path.join(tmp, 'relay');
  const write = (file: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  // PATH holds only the temp dir, so a real CLI can never be launched.
  const relay = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env: { HOME, RELAY_HOME, PATH: tmp }, encoding: 'utf8' });
  const seed = (...ids: string[]) => {
    const dirs: Record<string, string> = { 'claude/default': '.claude', 'codex/default': '.codex' };
    const accounts = ids.map((id) => {
      const [provider, name] = id.split('/');
      return { provider, name, dir: path.join(HOME, dirs[id] ?? `.${provider}-${name}`) };
    });
    write(path.join(RELAY_HOME, 'relay.json'), JSON.stringify({ accounts, warnPercent: 90, shareProjects: false }));
  };
  return { tmp, HOME, RELAY_HOME, write, relay, seed };
}

test('empty config prints the add hint', () => {
  const { RELAY_HOME, relay } = setup();
  for (const args of [[], ['run'], ['account', 'list'], ['usage'], ['usage', '--watch'], ['sync']]) {
    const out = relay(...args);
    assert.equal(out.status, 1, args.join(' '));
    assert.equal(out.stderr, 'No accounts yet. Add one with: relay account add claude default\n', args.join(' '));
  }
  assert.equal(fs.existsSync(RELAY_HOME), false);
});

test('account add on a fresh home prints the login command', () => {
  const { relay } = setup();
  const out = relay('account', 'add', 'claude', 'default');
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes('claude   (then run /login)'), out.stdout);
  assert.ok(out.stdout.includes('Bash(relay exec *)'), out.stdout);
  const agy = relay('account', 'add', 'agy', 'default');
  assert.equal(agy.status, 0, agy.stderr);
  assert.ok(agy.stdout.includes('command(...)'), agy.stdout);
  assert.ok(agy.stdout.includes('antigravity-cli/settings.json'), agy.stdout);
  const codex = relay('account', 'add', 'codex', 'default');
  assert.equal(codex.status, 0, codex.stderr);
  assert.ok(codex.stdout.includes('-s workspace-write'), codex.stdout);
});

test('context links memory and prints recent project context', () => {
  const { tmp, HOME, RELAY_HOME, relay, seed } = setup();
  seed('claude/default');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const out = relay('context', proj);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`# Project context: ${proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(out.stdout, /none yet/);
  const link = path.join(HOME, '.claude', 'projects', projectKey(proj), 'memory');
  assert.equal(fs.readlinkSync(link), path.join(RELAY_HOME, 'projects', projectKey(proj), 'memory'));
});

test('run without claude/default prints its hint', () => {
  const { relay, seed } = setup();
  seed('claude/devtech', 'codex/default');
  for (const args of [[], ['run'], ['run', '--', '--flag']]) {
    const out = relay(...args);
    assert.equal(out.status, 1, args.join(' '));
    assert.equal(out.stderr, 'No claude/default account. Add it with: relay account add claude default\n', args.join(' '));
  }
});

test('account list prints the accounts', () => {
  const { HOME, relay, seed } = setup();
  seed('claude/default', 'claude/devtech');
  const out = relay('account', 'list');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`^claude/default  ${HOME}/\\.claude$`, 'm'));
  assert.match(out.stdout, /^claude\/devtech  /m);
});

test('sync without a terminal skips conflicts and exits 0', () => {
  const { HOME, write, relay, seed } = setup();
  seed('claude/default', 'codex/default');
  write(path.join(HOME, '.claude', 'AGENTS.md'), 'rules\n');
  write(path.join(HOME, '.codex', 'AGENTS.md'), 'other\n');
  const out = relay('sync');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /skipped \(no terminal\): Replace .*\.codex\/AGENTS\.md/);
  assert.ok(out.stdout.includes(`${HOME}/.codex/AGENTS.md: skipped`));
  assert.equal(fs.readFileSync(path.join(HOME, '.codex', 'AGENTS.md'), 'utf8'), 'other\n');
});

test('usage prints the table', () => {
  const { RELAY_HOME, write, relay, seed } = setup();
  seed('claude/default');
  const resets_at = Math.floor(Date.now() / 1000) + 3600;
  const rl = { five_hour: { used_percentage: 39, resets_at } };
  write(path.join(RELAY_HOME, 'usage', 'default.json'), JSON.stringify({ at: resets_at - 3600, rl }));
  const out = relay('usage');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /39%/);
});

test('run prefers the claude account for an ambiguous bare name', () => {
  const { tmp, write, relay, seed } = setup();
  seed('claude/default', 'codex/default');
  write(path.join(tmp, 'claude'), '#!/bin/sh\n[ "$1" = --flag ] && exit 7\nexit 1\n', 0o755);
  assert.equal(relay('run', 'default', '--', '--flag').status, 7);
  assert.equal(relay('run', '--', '--flag').status, 7);
  assert.equal(relay().status, 1);
});

test('module errors exit 1', () => {
  const { relay, seed } = setup();
  seed('claude/default');
  const out = relay('run', 'nope');
  assert.equal(out.status, 1);
  assert.equal(out.stderr, 'relay: Unknown account: nope\n');
});

test('account add rejects an unknown provider', () => {
  const { HOME, RELAY_HOME, relay } = setup();
  assert.equal(relay('account', 'add', 'cluade', 'work').status, 2);
  assert.equal(fs.existsSync(path.join(HOME, '.cluade-work')), false);
  assert.equal(fs.existsSync(RELAY_HOME), false);
});

test('unknown command exits 2', () => {
  const { relay } = setup();
  for (const args of [['bogus'], ['run', 'devtech', '--version'], ['usage', '--wat']]) {
    const out = relay(...args);
    assert.equal(out.status, 2, args.join(' '));
    assert.match(out.stderr, /^Usage:/);
  }
});

test('log prints the latest session', () => {
  const { RELAY_HOME, write, relay } = setup();
  const step = (event: string, session: string, tool?: string) =>
    JSON.stringify({ ts: '2026-12-30T08:40:00.000Z', event, session, account: 'default', provider: 'claude', tool, outcome: 'ok' });
  assert.equal(relay('log').stdout, 'No steps logged.\n');
  write(
    path.join(RELAY_HOME, 'log', 'steps.jsonl'),
    [step('session', 'old'), step('tool', 'old', 'Bash'), step('session', 'new'), step('tool', 'new', 'Read'), ''].join('\n'),
  );
  const out = relay('log');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Read/);
  assert.doesNotMatch(out.stdout, /Bash/);
  assert.match(out.stdout, /^main: n\/a$/m);
  assert.match(relay('log', '--session', 'old').stdout, /Bash/);
  const all = relay('log', '--all').stdout;
  assert.match(all, /Bash[\s\S]*Read/);
  assert.doesNotMatch(all, /n\/a/);
  assert.equal(relay('log', '--session').status, 2);
  assert.equal(relay('log', '--wat').status, 2);
});

test('log without a session event prints the newest session, never session-less steps', () => {
  const { RELAY_HOME, write, relay } = setup();
  const file = path.join(RELAY_HOME, 'log', 'steps.jsonl');
  const step = (tool: string, session?: string) =>
    JSON.stringify({ ts: '2026-12-30T08:40:00.000Z', event: 'tool', session, tool });
  write(file, step('Bash') + '\n');
  assert.equal(relay('log').stdout, 'No steps logged.\n');
  write(file, [step('Read', 's1'), step('Edit', 's1'), step('Bash'), ''].join('\n'));
  const out = relay('log').stdout;
  assert.match(out, /Read[\s\S]*Edit/);
  assert.doesNotMatch(out, /Bash/);
});

// Records each call; a `limit` or `quota` marker file makes the first claude session hit its limit.
const FAKE = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const tmp = __dirname;
const { HOME, RELAY_HOME, CLAUDE_CONFIG_DIR } = process.env;
const argv = process.argv.slice(2);
const cmd = path.basename(__filename);
fs.appendFileSync(path.join(tmp, 'calls'), JSON.stringify({ cmd, argv, dir: CLAUDE_CONFIG_DIR ?? null }) + '\\n');
if (cmd !== 'claude') process.exit(5);
const dir = CLAUDE_CONFIG_DIR ?? path.join(HOME, '.claude');
const account = CLAUDE_CONFIG_DIR ? 'devtech' : 'default';
const resumed = argv[0] === '--resume';
const transcript = path.join(dir, 'projects', 'p', 's1.jsonl');
const steps = path.join(RELAY_HOME, 'log', 'steps.jsonl');
const step = (event, extra) => fs.appendFileSync(steps, JSON.stringify({ ts: new Date().toISOString(), event, session: 's1', account, provider: 'claude', ...extra }) + '\\n');
fs.mkdirSync(path.dirname(steps), { recursive: true });
fs.mkdirSync(path.dirname(transcript), { recursive: true });
step('session', { transcript, cwd: tmp });
if (fs.existsSync(path.join(tmp, 'limit')) && (!resumed || fs.existsSync(path.join(tmp, 'again')))) {
  fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), isApiErrorMessage: true, apiError: 'usage_limit_reached', message: { content: [{ type: 'text', text: 'limit hit' }] } }) + '\\n');
  step('limit', { error: 'limit hit' });
  if (fs.existsSync(path.join(tmp, 'note'))) {
    fs.mkdirSync(path.join(RELAY_HOME, 'handovers'), { recursive: true });
    fs.writeFileSync(path.join(RELAY_HOME, 'handovers', 's1.md'), 'my note');
  }
}
process.exit(resumed ? 0 : 3);
`;

function takeoverSetup(t: TestContext, ...markers: string[]) {
  const s = setup();
  s.seed('claude/default', 'claude/devtech', 'codex/default', 'agy/default');
  for (const name of ['claude', 'codex', 'agy']) s.write(path.join(s.tmp, name), FAKE, 0o755);
  for (const marker of markers) s.write(path.join(s.tmp, marker), '');
  // collectUsage runs agy from the process PATH, so the real CLIs must be unreachable there too.
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = s.tmp;
  const out: string[] = [];
  t.mock.method(console, 'log', (text: string) => out.push(text));
  const env = { HOME: s.HOME, RELAY_HOME: s.RELAY_HOME, PATH: s.tmp };
  const prompts: string[] = [];
  // Picks the menu entries whose labels are given, in order; then nothing.
  const run = (picks: string[], args: string[] = []) =>
    main(args, env, {
      pick: async (prompt) => {
        prompts.push(prompt);
        const label = picks.shift();
        if (!label) return undefined;
        const line = prompt.split('\n').find((l) => l.includes(`) ${label}`));
        assert.ok(line, prompt);
        return Number.parseInt(line, 10);
      },
    });
  const calls = () =>
    fs.readFileSync(path.join(s.tmp, 'calls'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line))
      .filter((c) => c.argv[0] !== 'usage');
  const devtechCopy = path.join(s.HOME, '.claude-devtech', 'projects', 'p', 's1.jsonl');
  return { ...s, out, prompts, run, calls, devtechCopy };
}

test('a normal exit shows no menu and passes the exit code through', async (t) => {
  const { run, calls, prompts, out } = takeoverSetup(t);
  assert.equal(await run([]), 3);
  assert.equal(calls().length, 1);
  assert.deepEqual(prompts, []);
  assert.deepEqual(out, []);
});

test('resume copies the conversation and continues it on the other account', async (t) => {
  const { run, calls, prompts, devtechCopy, HOME, RELAY_HOME, out } = takeoverSetup(t, 'limit', 'note');
  // The resumed session exits normally: the old note, limit step and limit line must not reopen the menu.
  assert.equal(await run(['Claude devtech']), 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Claude \(default\) handover note written\./);
  assert.deepEqual(calls()[1], {
    cmd: 'claude',
    argv: ['--resume', 's1', '--allow-account-switch'],
    dir: path.join(HOME, '.claude-devtech'),
  });
  assert.equal(calls().length, 2);
  assert.match(fs.readFileSync(devtechCopy, 'utf8'), /limit hit/);
  assert.equal(fs.existsSync(path.join(RELAY_HOME, 'handovers', 's1.md')), false);
  assert.equal(fs.statSync(path.join(RELAY_HOME, 'handovers', 's1.md.used')).mode & 0o777, 0o600);
  out.length = 0;
  assert.equal(await run([], ['log', '--all']), 0);
  assert.match(out.join('\n'), / {2}takeover claude\/default -> claude\/devtech \(handover\)$/m);
});

test('a resumed session that hits a limit offers the menu again', async (t) => {
  const { run, calls, prompts, HOME } = takeoverSetup(t, 'limit', 'again');
  assert.equal(await run(['Claude devtech', 'GPT via Codex']), 5);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /^Claude \(devtech\) limit hit\./);
  const [first, resumed, codex, ...rest] = calls();
  assert.deepEqual(first, { cmd: 'claude', argv: [], dir: null });
  assert.deepEqual(resumed, {
    cmd: 'claude',
    argv: ['--resume', 's1', '--allow-account-switch'],
    dir: path.join(HOME, '.claude-devtech'),
  });
  assert.equal(codex.cmd, 'codex');
  assert.match(codex.argv[0], /^Continue the task described in this handover note\./);
  assert.deepEqual(rest, []);
});

test('without a terminal no menu is shown and nothing extra is printed', async (t) => {
  const { HOME, RELAY_HOME, tmp, out } = takeoverSetup(t, 'limit');
  const { isTTY } = process.stdin;
  t.after(() => { process.stdin.isTTY = isTTY; });
  process.stdin.isTTY = false;
  assert.equal(await main([], { HOME, RELAY_HOME, PATH: tmp }), 3);
  assert.deepEqual(out, []);
});

test('picking codex or antigravity starts it with the handover prompt', async (t) => {
  const { run, calls } = takeoverSetup(t, 'limit');
  assert.equal(await run(['GPT via Codex']), 5);
  const codex = calls()[1];
  assert.equal(codex.cmd, 'codex');
  assert.equal(codex.argv.length, 1);
  assert.match(codex.argv[0], /^Continue the task described in this handover note\./);
  assert.equal(await run(['Antigravity']), 5);
  const agy = calls()[3];
  assert.deepEqual([agy.cmd, agy.argv[0], agy.argv.length], ['agy', '-i', 2]);
  assert.match(agy.argv[1], /handover note/);
  assert.equal(calls().length, 4);
});

test('no choice or wait moves nothing', async (t) => {
  const { run, calls, devtechCopy, out } = takeoverSetup(t, 'limit');
  assert.equal(await run([]), 3);
  assert.equal(await run(['Wait']), 3);
  assert.equal(calls().length, 2);
  assert.equal(fs.existsSync(devtechCopy), false);
  const nothing = 'Nothing moved. Resume later with: relay run default';
  assert.deepEqual(out, [nothing, nothing]);
});

test('a diverged copy is never resumed', async (t) => {
  const { run, calls, prompts, devtechCopy, write, out } = takeoverSetup(t, 'limit');
  write(devtechCopy, 'their own work\n');
  assert.equal(await run(['Claude devtech']), 3);
  assert.equal(calls().length, 1);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /Claude devtech/);
  assert.match(prompts[1], /GPT via Codex/);
  assert.equal(out[0], 'relay: devtech already has a different copy of this conversation; not resuming.');
  assert.equal(fs.readFileSync(devtechCopy, 'utf8'), 'their own work\n');
});

test('run with no account launches the orchestrator account with the takeover loop', async (t) => {
  const { run, calls, seed, RELAY_HOME, HOME } = takeoverSetup(t);
  const roles = [{ name: 'o', purpose: 'p', provider: 'claude', model: 'm', orchestrator: true, account: 'claude/devtech' }];
  const file = path.join(RELAY_HOME, 'relay.json');
  seed('claude/default', 'claude/devtech');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), roles }));
  assert.equal(await run([]), 3);
  assert.deepEqual(calls().map((c) => c.dir), [path.join(HOME, '.claude-devtech')]);
});

test('a codex orchestrator account launches codex without the takeover loop', async (t) => {
  const { run, calls, seed, RELAY_HOME, prompts, out } = takeoverSetup(t, 'limit');
  const roles = [{ name: 'o', purpose: 'p', provider: 'codex', model: 'm', orchestrator: true, account: 'codex/default' }];
  const file = path.join(RELAY_HOME, 'relay.json');
  seed('claude/default', 'codex/default');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), roles }));
  assert.equal(await run([]), 5);
  assert.deepEqual(calls().map((c) => c.cmd), ['codex']);
  assert.deepEqual(prompts, []);
  assert.deepEqual(out, []);
});

test('extra args skip the takeover check', async (t) => {
  const { run, calls, prompts, out } = takeoverSetup(t, 'limit');
  assert.equal(await run([], ['run', 'default', '--', '-p', 'hi']), 3);
  assert.deepEqual(calls().map((c) => c.argv), [['-p', 'hi']]);
  assert.deepEqual(prompts, []);
  assert.deepEqual(out, []);
});

test('a limit without a session record is reported once', async (t) => {
  const { run, prompts, write, tmp, RELAY_HOME, out } = takeoverSetup(t);
  write(path.join(tmp, 'claude'), '#!/bin/sh\nexit 4\n', 0o755);
  const now = Math.floor(Date.now() / 1000);
  const rl = { five_hour: { used_percentage: 100, resets_at: now + 3600 } };
  write(path.join(RELAY_HOME, 'usage', 'default.json'), JSON.stringify({ at: now, rl }));
  assert.equal(await run([]), 4);
  assert.deepEqual(prompts, []);
  assert.deepEqual(out, ['relay: no session record, takeover unavailable']);
});

test('log follows a fork back to its parent sessions', () => {
  const { tmp, RELAY_HOME, write, relay } = setup();
  const file = (id: string) => path.join(tmp, 't', `${id}.jsonl`);
  const fork = (id: string, parent: string) =>
    write(file(id), JSON.stringify({ type: 'user', forkedFrom: { sessionId: parent, messageUuid: 'u' } }) + '\n');
  const step = (event: string, session: string, extra = {}) =>
    JSON.stringify({ ts: '2026-12-30T08:40:00.000Z', event, session, account: 'default', provider: 'claude', ...extra });
  const session = (id: string) => step('session', id, { transcript: file(id) });
  write(file('parent'), '{}\n');
  fork('child', 'parent');
  write(
    path.join(RELAY_HOME, 'log', 'steps.jsonl'),
    [
      session('other'),
      step('tool', 'other', { tool: 'Glob' }),
      session('parent'),
      step('tool', 'parent', { tool: 'Bash', agentId: 'a1', agent: 'scout' }),
      step('takeover', 'parent', { from: 'claude/default', to: 'claude/devtech', reason: 'limit' }),
      session('child'),
      step('tool', 'child', { tool: 'Read' }),
      '',
    ].join('\n'),
  );
  for (const args of [['log'], ['log', '--session', 'child']]) {
    const out = relay(...args).stdout;
    assert.match(out, /Bash[\s\S]*takeover claude\/default -> claude\/devtech \(limit\)[\s\S]*Read/);
    assert.doesNotMatch(out, /Glob/);
    // Totals cover the chosen session only.
    assert.doesNotMatch(out, /^scout:/m);
  }
  fork('parent', 'child');
  const cycle = relay('log').stdout;
  assert.equal(cycle.match(/Read/g)?.length, 1);
  assert.match(cycle, /Bash/);
});

test('exec runs a role and reports its failures', () => {
  const { tmp, RELAY_HOME, HOME, write } = setup();
  const accounts = [{ provider: 'codex', name: 'default', dir: path.join(HOME, '.codex') }];
  const roles = [{ name: 'impl', purpose: 'p', provider: 'codex', model: 'm' }];
  write(path.join(RELAY_HOME, 'relay.json'), JSON.stringify({ accounts, roles, warnPercent: 90, shareProjects: false }));
  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, [cli, ...args], { env: { HOME, RELAY_HOME, PATH: tmp }, encoding: 'utf8', input });
  assert.equal(run(['exec', 'nope'], 'x').stderr, 'relay: Unknown role: nope\n');
  assert.equal(run(['exec', 'nope'], 'x').status, 1);
  const empty = run(['exec', 'impl'], '  \n');
  assert.equal(empty.status, 1);
  assert.equal(empty.stderr, 'relay: empty task\n');
  for (const args of [['exec'], ['exec', 'a', 'b']]) assert.equal(run(args, 'x').status, 2);
  write(path.join(tmp, 'codex'), '#!/bin/sh\nexit 3\n', 0o755);
  assert.equal(run(['exec', 'impl'], 'do it').status, 3);
});

test('role add, list, edit and remove', () => {
  const { RELAY_HOME, HOME, relay, seed } = setup();
  seed('claude/default', 'codex/default');
  fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  assert.match(relay('role', 'list').stdout, /No roles yet\. Add one with: relay role add/);
  const add = relay('role', 'add', 'impl', 'codex', 'm1', 'Write', '--effort', 'high', 'the', '--read-only', 'code');
  assert.equal(add.status, 0, add.stderr);
  assert.equal(relay('role', 'list').stdout, 'impl  codex m1 effort high read-only  Write the code\n');
  assert.equal(relay('role', 'edit', 'impl', 'effort', '').status, 0);
  assert.equal(relay('role', 'edit', 'impl', 'read-only', 'off').status, 0);
  assert.equal(relay('role', 'edit', 'impl', 'tools', 'A,B').status, 0);
  const role = JSON.parse(fs.readFileSync(path.join(RELAY_HOME, 'relay.json'), 'utf8')).roles[0];
  assert.equal(role.effort, undefined);
  assert.equal(role.readOnly, false);
  assert.deepEqual(role.tools, ['A', 'B']);
  assert.equal(relay('role', 'edit', 'impl', 'tools', ' A, ,B ').status, 0);
  const trimmed = JSON.parse(fs.readFileSync(path.join(RELAY_HOME, 'relay.json'), 'utf8')).roles[0];
  assert.deepEqual(trimmed.tools, ['A', 'B']);
  assert.equal(relay('role', 'edit', 'impl', 'tools', ',').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(RELAY_HOME, 'relay.json'), 'utf8')).roles[0].tools, undefined);
  assert.equal(relay('role', 'add', 'impl', 'codex', 'm', 'x').stderr, 'relay: role "impl": already exists\n');
  assert.equal(relay('role', 'edit', 'impl', 'read-only', 'maybe').stderr, 'relay: read-only must be on or off\n');
  assert.equal(relay('role', 'edit', 'nope', 'model', 'x').stderr, 'relay: Unknown role: nope\n');
  assert.equal(relay('role', 'edit', 'impl', 'bogus', 'x').status, 2);
  assert.equal(relay('role', 'add', 'z', 'gpt', 'm', 'x').status, 2);
  assert.equal(relay('role', 'add', 'z', 'codex', 'm').status, 2);
  assert.equal(relay('role', 'add', 'z', 'codex', 'm', 'x', '--bogus').status, 2);
  assert.equal(relay('role', 'add', 'z', 'codex', 'm', 'x', '--effort').status, 2);
  assert.equal(relay('role', 'remove', 'impl').status, 0);
  assert.match(relay('role', 'list').stdout, /No roles yet/);
  assert.equal(relay('role', 'remove', 'impl').stderr, 'relay: Unknown role: impl\n');
});

test('role assign moves the orchestrator and syncs', () => {
  const { RELAY_HOME, HOME, relay, seed } = setup();
  seed('claude/default', 'codex/default');
  fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(RELAY_HOME, 'global'), { recursive: true });
  fs.writeFileSync(path.join(RELAY_HOME, 'global', 'AGENTS.md'), '# Mine\n');
  relay('role', 'add', 'a', 'claude', 'opus', 'Plan');
  relay('role', 'add', 'b', 'codex', 'gpt', 'Build');
  assert.equal(relay('role', 'assign', 'a', 'claude/default').status, 0);
  const moved = relay('role', 'assign', 'b', 'codex/default');
  assert.equal(moved.status, 0, moved.stderr);
  const roles = JSON.parse(fs.readFileSync(path.join(RELAY_HOME, 'relay.json'), 'utf8')).roles;
  assert.deepEqual(roles[0], { name: 'a', purpose: 'Plan', provider: 'claude', model: 'opus' });
  assert.equal(roles[1].orchestrator, true);
  assert.equal(roles[1].account, 'codex/default');
  assert.match(fs.readFileSync(path.join(RELAY_HOME, 'global', 'AGENTS.md'), 'utf8'), /Orchestrator: b \(/);
  assert.ok(fs.existsSync(path.join(HOME, '.codex', 'agents', 'a.toml')));
  assert.match(relay('role', 'list').stdout, /b {2}codex gpt on codex\/default {2}orchestrator {2}Build/);
});

test('invalid role assign leaves relay.json untouched', () => {
  const { RELAY_HOME, HOME, relay, seed } = setup();
  seed('claude/default', 'codex/default');
  fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  relay('role', 'add', 'a', 'claude', 'opus', 'Plan');
  const file = path.join(RELAY_HOME, 'relay.json');
  const before = fs.readFileSync(file, 'utf8');
  const out = relay('role', 'assign', 'a', 'codex/default');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^relay: role "a": /);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('run --resume uses native resume for claude->claude and context prompt for claude->codex', async (t) => {
  const s = takeoverSetup(t);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const proj = path.join(s.tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  process.chdir(proj);
  const realProj = process.cwd();

  // No earlier session yet.
  assert.equal(await s.run([], ['run', 'default', '--resume']), 3);
  assert.equal(s.out[0], 'relay: no earlier session in this folder');
  assert.deepEqual(s.calls()[0].argv, []);

  // Seed a Claude session for this folder.
  const key = projectKey(realProj);
  const transcript = path.join(s.HOME, '.claude', 'projects', key, 'prev-1.jsonl');
  s.write(transcript, JSON.stringify({ type: 'user', message: { content: 'ship feature' } }) + '\n');

  // claude -> claude native resume (copies transcript to devtech)
  assert.equal(await s.run([], ['run', 'devtech', '--resume']), 0);
  assert.deepEqual(s.calls()[1], {
    cmd: 'claude',
    argv: ['--resume', 'prev-1'],
    dir: path.join(s.HOME, '.claude-devtech'),
  });
  assert.ok(fs.existsSync(path.join(s.HOME, '.claude-devtech', 'projects', key, 'prev-1.jsonl')));

  // claude -> codex prompt path
  assert.equal(await s.run([], ['run', 'codex/default', '--resume']), 5);
  assert.equal(s.calls()[2].cmd, 'codex');
  assert.match(s.calls()[2].argv[0], /^Continue the work in this folder\./);
  assert.ok(s.calls()[2].argv[0].includes('ship feature'));
});

test('unknown role subcommand prints usage', () => {
  const { relay, seed } = setup();
  seed('claude/default');
  for (const args of [['role'], ['role', 'bogus'], ['role', 'remove'], ['role', 'assign', 'a']]) {
    const out = relay(...args);
    assert.equal(out.status, 2, args.join(' '));
    assert.match(out.stderr, /relay role list/);
  }
});

test('run --resume refuses passthrough args and dash-leading session ids', async (t) => {
  const s = takeoverSetup(t);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const proj = path.join(s.tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  process.chdir(proj);
  assert.equal(await s.run([], ['run', 'default', '--resume', '--', '-p', 'hi']), 1);
  // A transcript named like a flag must never reach claude as --resume <flag>.
  s.write(path.join(s.HOME, '.claude', 'projects', projectKey(process.cwd()), '--evil.jsonl'), JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n');
  await s.run([], ['run', 'devtech', '--resume']);
  assert.ok(!s.calls().some((c) => c.argv.includes('--evil')));
});

test('chat rejects non-claude accounts', async (t) => {
  const s = setup();
  s.seed('claude/default', 'codex/default');
  const errs: string[] = [];
  t.mock.method(console, 'error', (msg: string) => errs.push(msg));
  const code = await main(['chat', 'codex/default'], { HOME: s.HOME, RELAY_HOME: s.RELAY_HOME, PATH: s.tmp });
  assert.equal(code, 1);
  assert.deepEqual(errs, ['relay: chat supports claude accounts only for now']);
});
