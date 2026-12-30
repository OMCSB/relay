import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relayHome } from '../src/paths.ts';
import { findAccount, loadConfig, saveConfig, type Provider } from '../src/config.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const env = { RELAY_HOME: path.join(tmp, 'relay'), HOME: path.join(tmp, 'home') };
  return { env, home: relayHome(env), user: env.HOME };
}

test('loadConfig without relay.json has no accounts and writes nothing', () => {
  const { env, home } = setup();
  assert.deepEqual(loadConfig(home), { accounts: [], warnPercent: 90, shareProjects: false });
  assert.equal(fs.existsSync(home), false);
});

test('saveConfig then loadConfig round-trips', () => {
  const { env, home } = setup();
  const cfg = { ...loadConfig(home), warnPercent: 75, shareProjects: true };
  saveConfig(home, cfg);
  assert.deepEqual(loadConfig(home), cfg);
});

test('findAccount resolves bare and qualified names', () => {
  const account = (provider: Provider, name: string) => ({ provider, name, dir: '/unused' });
  const accounts = [account('claude', 'default'), account('claude', 'devtech'), account('codex', 'default')];
  const cfg = { accounts, warnPercent: 90, shareProjects: false };
  assert.equal(findAccount(cfg, 'claude/devtech').name, 'devtech');
  assert.throws(() => findAccount(cfg, 'default'), /Ambiguous/);
  assert.throws(() => findAccount(cfg, 'nope'), /Unknown account/);
});

test('loadConfig rejects a corrupt relay.json', () => {
  const { env, home } = setup();
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'relay.json'), '{bad');
  assert.throws(() => loadConfig(home), /relay\.json/);
});

test('loadConfig rejects a relay.json without an accounts list', () => {
  const { env, home } = setup();
  fs.mkdirSync(home, { recursive: true });
  for (const text of ['null', '{}', '{"accounts":{}}']) {
    fs.writeFileSync(path.join(home, 'relay.json'), text);
    assert.throws(() => loadConfig(home), /^Error: Invalid relay\.json: accounts must be a list$/, text);
  }
});
