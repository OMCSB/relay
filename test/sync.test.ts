import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../src/config.ts';
import type { Ask } from '../src/links.ts';
import { syncAll } from '../src/sync.ts';

const never: Ask = async () => assert.fail('ask must not be called');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const env = { RELAY_HOME: path.join(tmp, 'relay'), HOME: path.join(tmp, 'home') };
  const user = (...p: string[]) => path.join(env.HOME, ...p);
  for (const dir of ['.claude/skills', '.claude/projects', '.codex', '.claude-devtech']) {
    fs.mkdirSync(user(dir), { recursive: true });
  }
  fs.writeFileSync(user('.claude/AGENTS.md'), 'rules\n');
  fs.writeFileSync(user('.claude/settings.json'), '{}\n');
  const home = env.RELAY_HOME;
  const master = path.join(home, 'global', 'AGENTS.md');
  const cfg: Config = {
    accounts: [
      { provider: 'claude', name: 'default', dir: user('.claude') },
      { provider: 'claude', name: 'devtech', dir: user('.claude-devtech') },
      { provider: 'codex', name: 'default', dir: user('.codex') },
      { provider: 'agy', name: 'default', dir: user('.gemini') },
    ],
    warnPercent: 90,
    shareProjects: false,
  };
  return { env, home, user, master, cfg };
}

test('seeds the master from ~/.claude/AGENTS.md and links every target', async () => {
  const { env, home, user, master, cfg } = setup();
  await syncAll(cfg, home, never, env);
  assert.equal(fs.readFileSync(master, 'utf8'), 'rules\n');
  for (const dir of ['.claude', '.claude-devtech', '.codex']) {
    assert.equal(fs.readlinkSync(user(dir, 'AGENTS.md')), master);
  }
});

test('seeds through a symlinked AGENTS.md by copying its content', async () => {
  const { env, home, user, master, cfg } = setup();
  fs.renameSync(user('.claude/AGENTS.md'), user('dotfiles.md'));
  fs.symlinkSync(user('dotfiles.md'), user('.claude/AGENTS.md'));
  await syncAll(cfg, home, async () => true, env);
  assert.equal(fs.lstatSync(master).isFile(), true);
  assert.equal(fs.readFileSync(master, 'utf8'), 'rules\n');
  assert.equal(fs.readFileSync(user('dotfiles.md'), 'utf8'), 'rules\n');
});

test('syncAll without any AGENTS.md skips instruction links and still links shared items', async () => {
  const { env, home, user, master, cfg } = setup();
  fs.rmSync(user('.claude/AGENTS.md'));
  fs.mkdirSync(user('.gemini'));
  const report = await syncAll(cfg, home, never, env);
  assert.deepEqual(report.filter((r) => r.result === 'skipped'), [{ target: master, result: 'skipped' }]);
  assert.equal(fs.existsSync(master), false);
  for (const file of ['.claude/AGENTS.md', '.claude-devtech/AGENTS.md', '.codex/AGENTS.md', '.gemini/GEMINI.md']) {
    assert.equal(fs.lstatSync(user(file), { throwIfNoEntry: false }), undefined, file);
  }
  assert.equal(fs.readlinkSync(user('.claude-devtech/settings.json')), user('.claude/settings.json'));
});

test('links shared items into non-canonical claude accounts only', async () => {
  const { env, home, user, cfg } = setup();
  await syncAll(cfg, home, never, env);
  assert.equal(fs.readlinkSync(user('.claude-devtech/settings.json')), user('.claude/settings.json'));
  assert.equal(fs.readlinkSync(user('.claude-devtech/skills')), user('.claude/skills'));
  assert.equal(fs.lstatSync(user('.claude/settings.json')).isFile(), true);
  assert.equal(fs.existsSync(user('.claude-devtech/plugins')), false);
  assert.equal(fs.existsSync(user('.codex/settings.json')), false);
});

test('shares projects only when shareProjects is true', async () => {
  const { env, home, user, cfg } = setup();
  await syncAll(cfg, home, never, env);
  assert.equal(fs.existsSync(user('.claude-devtech/projects')), false);
  await syncAll({ ...cfg, shareProjects: true }, home, never, env);
  assert.equal(fs.readlinkSync(user('.claude-devtech/projects')), user('.claude/projects'));
});

test('keeps a differing file when the replacement is declined', async () => {
  const { env, home, user, cfg } = setup();
  fs.writeFileSync(user('.codex/AGENTS.md'), 'mine\n');
  const report = await syncAll(cfg, home, async () => false, env);
  assert.equal(fs.readFileSync(user('.codex/AGENTS.md'), 'utf8'), 'mine\n');
  assert.deepEqual(report.find((r) => r.target === user('.codex/AGENTS.md'))?.result, 'skipped');
});

test('skips gemini when the agy account dir is missing', async () => {
  const { env, home, user, cfg } = setup();
  const report = await syncAll(cfg, home, never, env);
  assert.equal(fs.existsSync(user('.gemini')), false);
  assert.deepEqual(report.find((r) => r.target === user('.gemini'))?.result, 'skipped');
});

test('links GEMINI.md when the agy dir exists', async () => {
  const { env, home, user, master, cfg } = setup();
  fs.mkdirSync(user('.gemini'));
  await syncAll(cfg, home, never, env);
  assert.equal(fs.readlinkSync(user('.gemini/GEMINI.md')), master);
  assert.equal(fs.existsSync(user('.gemini/AGENTS.md')), false);
});

test('reports a missing account dir as skipped without creating it', async () => {
  const { env, home, user, cfg } = setup();
  fs.rmdirSync(user('.claude-devtech'));
  const report = await syncAll(cfg, home, never, env);
  assert.deepEqual(report.find((r) => r.target === user('.claude-devtech'))?.result, 'skipped');
  assert.equal(fs.existsSync(user('.claude-devtech')), false);
});
