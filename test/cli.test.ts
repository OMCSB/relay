import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
