import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addAccount } from '../src/accounts.ts';
import { accountId, loadConfig } from '../src/config.ts';
import type { Ask } from '../src/links.ts';

const yes: Ask = async () => true;

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const env = { RELAY_HOME: path.join(tmp, 'relay'), HOME: path.join(tmp, 'home') };
  fs.mkdirSync(path.join(env.HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, '.claude', 'AGENTS.md'), 'rules\n');
  const home = env.RELAY_HOME;
  return { env, home, cfg: loadConfig(home) };
}

test('addAccount creates the dir, saves config and returns the login command', async () => {
  const { env, home, cfg } = setup();
  const dir = path.join(env.HOME, '.codex-work');
  const { account, loginCommand, report } = await addAccount(cfg, home, 'codex', 'work', yes, env);
  assert.deepEqual(account, { provider: 'codex', name: 'work', dir });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.ok(loadConfig(home).accounts.map(accountId).includes('codex/work'));
  assert.equal(loginCommand, `CODEX_HOME=${dir} codex login`);
  assert.ok(report.some((r) => r.target === path.join(dir, 'AGENTS.md') && r.result === 'created'));
});

test('addAccount returns the claude login command', async () => {
  const { env, home, cfg } = setup();
  const { loginCommand } = await addAccount(cfg, home, 'claude', 'work', yes, env);
  assert.equal(loginCommand, `CLAUDE_CONFIG_DIR=${env.HOME}/.claude-work claude   (then run /login)`);
});

test('addAccount rejects a duplicate', async () => {
  const { env, home, cfg } = setup();
  await addAccount(cfg, home, 'codex', 'default', yes, env);
  await assert.rejects(addAccount(cfg, home, 'codex', 'default', yes, env), { message: 'Account exists: codex/default' });
});

test('default name uses the standard dir and omits the env in the login command', async () => {
  const { env, home, cfg } = setup();
  for (const [provider, dirName, command] of [
    ['claude', '.claude', 'claude   (then run /login)'],
    ['codex', '.codex', 'codex login'],
    ['agy', '.gemini', 'agy login'],
  ] as const) {
    const { account, loginCommand } = await addAccount(cfg, home, provider, 'default', yes, env);
    assert.deepEqual(account, { provider, name: 'default', dir: path.join(env.HOME, dirName) });
    assert.equal(loginCommand, command);
  }
});

test('agy accounts other than default are refused', async () => {
  const { env, home, cfg } = setup();
  await assert.rejects(addAccount(cfg, home, 'agy', 'work', yes, env), {
    message: 'Antigravity accounts need a second account to verify login isolation',
  });
  assert.equal(fs.existsSync(home), false);
});

test('addAccount rejects a name that would escape the account dir', async () => {
  const { env, home, cfg } = setup();
  await assert.rejects(addAccount(cfg, home, 'codex', 'a/../../b', yes, env), /Invalid account name/);
  assert.equal(fs.existsSync(home), false);
});
