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
  return { tmp, HOME, RELAY_HOME, write, relay };
}

test('account list prints seeded accounts', () => {
  const { HOME, relay } = setup();
  const out = relay('account', 'list');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`^claude/personal  ${HOME}/\\.claude$`, 'm'));
  assert.match(out.stdout, /^claude\/devtech  /m);
});

test('sync without a terminal skips conflicts and exits 0', () => {
  const { HOME, write, relay } = setup();
  write(path.join(HOME, '.claude', 'AGENTS.md'), 'rules\n');
  write(path.join(HOME, '.codex', 'AGENTS.md'), 'other\n');
  const out = relay('sync');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /skipped \(no terminal\): Replace .*\.codex\/AGENTS\.md/);
  assert.ok(out.stdout.includes(`${HOME}/.codex/AGENTS.md: skipped`));
  assert.equal(fs.readFileSync(path.join(HOME, '.codex', 'AGENTS.md'), 'utf8'), 'other\n');
});

test('usage prints the table', () => {
  const { RELAY_HOME, write, relay } = setup();
  const resets_at = Math.floor(Date.now() / 1000) + 3600;
  const rl = { five_hour: { used_percentage: 39, resets_at } };
  write(path.join(RELAY_HOME, 'usage', 'personal.json'), JSON.stringify({ at: resets_at - 3600, rl }));
  const out = relay('usage');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /39%/);
});

test('run prefers the claude account for an ambiguous bare name', () => {
  const { tmp, write, relay } = setup();
  write(path.join(tmp, 'claude'), '#!/bin/sh\n[ "$1" = --flag ] && exit 7\nexit 1\n', 0o755);
  assert.equal(relay('run', 'personal', '--', '--flag').status, 7);
  assert.equal(relay('run', '--', '--flag').status, 7);
  assert.equal(relay().status, 1);
});

test('module errors exit 1', () => {
  const { relay } = setup();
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
