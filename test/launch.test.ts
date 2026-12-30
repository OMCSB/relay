import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAccount, loadConfig, type Config } from '../src/config.ts';
import { launch, launchEnv } from '../src/launch.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const HOME = path.join(tmp, 'home');
  const cfg: Config = loadConfig(path.join(tmp, 'relay'), { HOME });
  cfg.accounts.push({ provider: 'codex', name: 'devtech', dir: `${HOME}/.codex-devtech` });
  findAccount(cfg, 'claude/devtech').codexAccount = 'devtech';
  return { tmp, HOME, cfg };
}

// launch reads process.env, so point PATH somewhere controlled and restore it afterwards.
function setPath(t: TestContext, value: string) {
  const old = process.env.PATH;
  t.after(() => { process.env.PATH = old; });
  process.env.PATH = value;
}

test('canonical claude account unsets CLAUDE_CONFIG_DIR', () => {
  const { HOME, cfg } = setup();
  const base = { CLAUDE_CONFIG_DIR: '/x', HOME };
  const env = launchEnv(cfg, findAccount(cfg, 'claude/personal'), base);
  assert.equal('CLAUDE_CONFIG_DIR' in env, false);
  assert.equal(base.CLAUDE_CONFIG_DIR, '/x');
});

test('devtech sets both dirs', () => {
  const { HOME, cfg } = setup();
  const env = launchEnv(cfg, findAccount(cfg, 'claude/devtech'), { HOME });
  assert.equal(env.CLAUDE_CONFIG_DIR, `${HOME}/.claude-devtech`);
  assert.equal(env.CODEX_HOME, `${HOME}/.codex-devtech`);
});

test('codex personal unsets CODEX_HOME', () => {
  const { HOME, cfg } = setup();
  const env = launchEnv(cfg, findAccount(cfg, 'codex/personal'), { CODEX_HOME: '/x', HOME });
  assert.equal('CODEX_HOME' in env, false);
});

test('unknown codexAccount throws', () => {
  const { HOME, cfg } = setup();
  const a = { ...findAccount(cfg, 'claude/devtech'), codexAccount: 'nope' };
  assert.throws(() => launchEnv(cfg, a, { HOME }), /Unknown codex account: nope/);
});

test('launch returns the child exit code', async (t) => {
  const { tmp, cfg } = setup();
  fs.writeFileSync(path.join(tmp, 'claude'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  setPath(t, tmp);
  assert.equal(await launch(cfg, findAccount(cfg, 'claude/personal'), []), 3);
});

test('launch returns 1 when the command is missing', async (t) => {
  const { cfg } = setup();
  setPath(t, '');
  const error = t.mock.method(console, 'error', () => {});
  assert.equal(await launch(cfg, findAccount(cfg, 'claude/personal'), []), 1);
  assert.match(String(error.mock.calls[0].arguments[0]), /^relay: could not start claude: /);
});
