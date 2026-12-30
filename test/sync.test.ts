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

const yes: Ask = async () => true;

function rolesSetup() {
  const s = setup();
  fs.mkdirSync(s.user('.gemini'), { recursive: true });
  s.cfg.roles = [
    { name: 'lead', purpose: 'Orchestrate', provider: 'claude', model: 'opus', orchestrator: true, account: 'claude/default', fallback: ['codex/default', 'agy/default'] },
    { name: 'small-review', purpose: 'Review small', provider: 'claude', model: 'sonnet' },
    { name: 'deep-review', purpose: 'Review deep', provider: 'codex', model: 'gpt' },
    { name: 'scout', purpose: 'Scout', provider: 'agy', model: 'gemini-low' },
  ];
  const dirs = { claude: s.user('.claude/agents'), codex: s.user('.codex/agents'), agy: s.user('.gemini/config/agents') };
  return { ...s, dirs };
}

test('sync writes native and wrapper subagents per tool and the routing block', async () => {
  const { env, home, master, cfg, dirs } = rolesSetup();
  const report = await syncAll(cfg, home, yes, env);
  const rd = (d: string, f: string) => fs.readFileSync(path.join(d, f), 'utf8');
  assert.match(rd(dirs.claude, 'small-review.md'), /^model: sonnet$/m);
  assert.match(rd(dirs.claude, 'deep-review.md'), /relay exec deep-review/);
  assert.match(rd(dirs.claude, 'scout.md'), /relay exec scout/);
  assert.match(rd(dirs.codex, 'deep-review.toml'), /^model = "gpt"$/m);
  assert.match(rd(dirs.codex, 'small-review.toml'), /relay exec small-review/);
  for (const n of ['small-review', 'deep-review', 'scout']) assert.match(rd(dirs.agy, `${n}.md`), /relay exec/);
  assert.equal(fs.existsSync(path.join(dirs.claude, 'lead.md')), false);
  const m = fs.readFileSync(master, 'utf8');
  assert.equal(m.split('\n')[0], 'rules');
  assert.match(m, /relay:routing:start/);
  assert.ok(report.some((r) => r.result === 'written'));
});

test('second sync reports ok for agent files and leaves bytes identical', async () => {
  const { env, home, master, cfg, dirs } = rolesSetup();
  await syncAll(cfg, home, yes, env);
  const before = [fs.readFileSync(master, 'utf8'), fs.readFileSync(path.join(dirs.agy, 'scout.md'), 'utf8')];
  const report = await syncAll(cfg, home, yes, env);
  assert.deepEqual(report.filter((r) => /agents\/[^/]+\.(md|toml)$/.test(r.target)).map((r) => r.result), Array(9).fill('ok'));
  assert.equal(report.some((r) => r.result === 'written' || r.result === 'removed'), false);
  assert.deepEqual([fs.readFileSync(master, 'utf8'), fs.readFileSync(path.join(dirs.agy, 'scout.md'), 'utf8')], before);
});

test('a hand-written agent file is skipped and untouched', async () => {
  const { env, home, cfg, dirs } = rolesSetup();
  cfg.roles!.push({ name: 'reviewer', purpose: 'R', provider: 'claude', model: 'sonnet' });
  fs.mkdirSync(dirs.claude, { recursive: true });
  const f = path.join(dirs.claude, 'reviewer.md');
  fs.writeFileSync(f, 'mine\n');
  const report = await syncAll(cfg, home, yes, env);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine\n');
  assert.deepEqual(report.find((r) => r.target === f), { target: f, result: 'skipped', note: 'not generated by relay' });
});

test('dropping a tool from the fallback removes its generated files only', async () => {
  const { env, home, cfg, dirs } = rolesSetup();
  await syncAll(cfg, home, yes, env);
  fs.writeFileSync(path.join(dirs.agy, 'keep.md'), 'keep\n');
  cfg.roles![0].fallback = ['codex/default'];
  const report = await syncAll(cfg, home, yes, env);
  assert.equal(report.filter((r) => r.result === 'removed').length, 3);
  assert.deepEqual(fs.readdirSync(dirs.agy), ['keep.md']);
});

test('with no roles the routing block is removed and the rest of the master is unchanged', async () => {
  const { env, home, master, cfg } = rolesSetup();
  await syncAll(cfg, home, yes, env);
  cfg.roles = [];
  await syncAll(cfg, home, yes, env);
  assert.equal(fs.readFileSync(master, 'utf8'), 'rules\n');
});

test('a declined replace keeps another account\'s real agents dir', async () => {
  const { env, home, user, cfg, dirs } = rolesSetup();
  fs.mkdirSync(user('.claude-devtech/agents'));
  fs.writeFileSync(user('.claude-devtech/agents/mine.md'), 'mine\n');
  const report = await syncAll(cfg, home, async () => false, env);
  const theirs = user('.claude-devtech/agents');
  assert.equal(fs.lstatSync(theirs).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(theirs, 'mine.md'), 'utf8'), 'mine\n');
  assert.deepEqual(report.find((r) => r.target === theirs), { target: theirs, result: 'skipped' });
  assert.ok(fs.existsSync(path.join(dirs.claude, 'small-review.md')));
});

test('sync migrates a real claude project memory dir into relay home', async () => {
  const { env, home, user, cfg } = setup();
  const key = '-Users-test-proj';
  const mem = user('.claude/projects', key, 'memory');
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- fact\n');
  const report = await syncAll(cfg, home, never, env);
  const moved = path.join(home, 'projects', key, 'memory');
  assert.deepEqual(report.find((r) => r.target === mem), { target: mem, result: 'moved' });
  assert.equal(fs.readlinkSync(mem), moved);
  assert.equal(fs.readFileSync(path.join(moved, 'MEMORY.md'), 'utf8'), '- fact\n');
});
