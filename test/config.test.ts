import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relayHome } from '../src/paths.ts';
import { findAccount, loadConfig, saveConfig } from '../src/config.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const env = { RELAY_HOME: path.join(tmp, 'relay'), HOME: path.join(tmp, 'home') };
  return { env, home: relayHome(env), user: env.HOME };
}

test('loadConfig seeds defaults when relay.json is missing', () => {
  const { env, home, user } = setup();
  const cfg = loadConfig(home, env);
  assert.deepEqual(cfg.accounts, [
    { provider: 'claude', name: 'personal', dir: `${user}/.claude` },
    { provider: 'claude', name: 'devtech', dir: `${user}/.claude-devtech` },
    { provider: 'codex', name: 'personal', dir: `${user}/.codex` },
    { provider: 'agy', name: 'personal', dir: `${user}/.gemini` },
  ]);
  assert.equal(cfg.warnPercent, 90);
  assert.equal(cfg.shareProjects, false);
});

test('saveConfig then loadConfig round-trips', () => {
  const { env, home } = setup();
  const cfg = { ...loadConfig(home, env), warnPercent: 75, shareProjects: true };
  saveConfig(home, cfg);
  assert.deepEqual(loadConfig(home, env), cfg);
});

test('findAccount resolves bare and qualified names', () => {
  const { env, home } = setup();
  const cfg = loadConfig(home, env);
  assert.equal(findAccount(cfg, 'claude/devtech').name, 'devtech');
  assert.throws(() => findAccount(cfg, 'personal'), /Ambiguous/);
  assert.throws(() => findAccount(cfg, 'nope'), /Unknown account/);
});

test('loadConfig rejects a corrupt relay.json', () => {
  const { env, home } = setup();
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'relay.json'), '{bad');
  assert.throws(() => loadConfig(home, env), /relay\.json/);
});

test('loadConfig rejects a relay.json without an accounts list', () => {
  const { env, home } = setup();
  fs.mkdirSync(home, { recursive: true });
  for (const text of ['null', '{}', '{"accounts":{}}']) {
    fs.writeFileSync(path.join(home, 'relay.json'), text);
    assert.throws(() => loadConfig(home, env), /^Error: Invalid relay\.json: accounts must be a list$/, text);
  }
});
