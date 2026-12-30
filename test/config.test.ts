import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relayHome } from '../src/paths.ts';
import { findAccount, loadConfig, saveConfig, orchestrator, roleAccount, orchestratorTools, validateRoles, type Provider, type Role, type Config } from '../src/config.ts';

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

const acct = (provider: Provider, name: string) => ({ provider, name, dir: '/unused' });
const roleCfg = (roles?: Role[]): Config => ({
  accounts: [acct('claude', 'default'), acct('claude', 'devtech'), acct('codex', 'default'), acct('agy', 'default')],
  warnPercent: 90,
  shareProjects: false,
  roles,
});
const role = (o: Partial<Role>): Role => ({ name: 'x', purpose: 'p', provider: 'claude', model: 'm', ...o });

test('validateRoles rejects bad roles', () => {
  const bad = (roles: Role[], re: RegExp) => assert.throws(() => validateRoles(roleCfg(roles)), re);
  bad([role({}), role({})], /role "x": duplicate name/);
  bad([role({ name: 'a', orchestrator: true }), role({ name: 'b', orchestrator: true })], /more than one orchestrator/);
  bad([role({ name: 'lead', account: 'claude/nope' })], /role "lead": unknown account claude\/nope/);
  bad([role({ name: 'lead', orchestrator: true, fallback: ['claude/nope'] })], /role "lead": unknown account claude\/nope/);
  bad([role({ name: 'lead', provider: 'codex', account: 'claude/default' })], /role "lead": account must be a codex account/);
  bad([role({ name: 'Bad Name' })], /role "Bad Name": name must match/);
  bad([role({ provider: 'nope' as Provider })], /role "x": unknown provider/);
  bad([null as unknown as Role], /role "\?": name must be a string/);
  bad([{ name: 5 } as unknown as Role], /role "\?": name must be a string/);
  bad([role({ purpose: ' ' })], /role "x": purpose must be a non-empty string/);
  bad([role({ purpose: 3 as unknown as string })], /role "x": purpose must be a non-empty string/);
  bad([role({ model: '' })], /role "x": model must be a non-empty string/);
  bad([role({ fallback: ['claude/default'] })], /role "x": fallback is for the orchestrator only/);
});

test('roles are optional and helpers resolve accounts', () => {
  assert.doesNotThrow(() => validateRoles(roleCfg()));
  assert.equal(orchestrator(roleCfg()), undefined);
  assert.equal(orchestratorTools(roleCfg()).length, 0);
  const cfg = roleCfg([
    role({ name: 'lead', orchestrator: true, account: 'claude/default', fallback: ['claude/devtech', 'codex/default', 'agy/default'] }),
    role({ name: 'impl', provider: 'codex' }),
  ]);
  validateRoles(cfg);
  assert.equal(roleAccount(cfg, cfg.roles![1]).name, 'default');
  assert.equal(roleAccount(cfg, cfg.roles![1]).provider, 'codex');
  assert.equal(orchestrator(cfg)?.name, 'lead');
  assert.deepEqual(orchestratorTools(cfg), ['claude', 'codex', 'agy']);
  const noAgy = { ...roleCfg(), accounts: [acct('claude', 'default')] };
  assert.throws(() => roleAccount(noAgy, role({ name: 'n', provider: 'agy' })), /role "n": no agy account/);
});

test('loadConfig validates the roles list', () => {
  const { home } = setup();
  fs.mkdirSync(home, { recursive: true });
  const write = (extra: object) => fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify({ accounts: [], ...extra }));
  write({ roles: [role({}), role({})] });
  assert.throws(() => loadConfig(home), /duplicate name/);
  write({ roles: 'x' });
  assert.throws(() => loadConfig(home), /roles must be a list/);
  write({ routingNotes: 'x' });
  assert.throws(() => loadConfig(home), /routingNotes must be a list/);
});
