import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findAccount, type Config } from '../src/config.ts';
import { execArgs, launch, launchEnv } from '../src/launch.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const HOME = path.join(tmp, 'home');
  const cfg: Config = {
    accounts: [
      { provider: 'claude', name: 'default', dir: `${HOME}/.claude` },
      { provider: 'claude', name: 'devtech', dir: `${HOME}/.claude-devtech` },
      { provider: 'codex', name: 'default', dir: `${HOME}/.codex` },
      { provider: 'agy', name: 'default', dir: `${HOME}/.gemini` },
    ],
    warnPercent: 90,
    shareProjects: false,
  };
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
  const env = launchEnv(cfg, findAccount(cfg, 'claude/default'), base);
  assert.equal('CLAUDE_CONFIG_DIR' in env, false);
  assert.equal(base.CLAUDE_CONFIG_DIR, '/x');
});

test('devtech sets both dirs', () => {
  const { HOME, cfg } = setup();
  const env = launchEnv(cfg, findAccount(cfg, 'claude/devtech'), { HOME });
  assert.equal(env.CLAUDE_CONFIG_DIR, `${HOME}/.claude-devtech`);
  assert.equal(env.CODEX_HOME, `${HOME}/.codex-devtech`);
});

test('codex default unsets CODEX_HOME', () => {
  const { HOME, cfg } = setup();
  const env = launchEnv(cfg, findAccount(cfg, 'codex/default'), { CODEX_HOME: '/x', HOME });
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
  assert.equal(await launch(cfg, findAccount(cfg, 'claude/default'), []), 3);
});

test('launch returns 1 when the command is missing', async (t) => {
  const { cfg } = setup();
  setPath(t, '');
  const error = t.mock.method(console, 'error', () => {});
  assert.equal(await launch(cfg, findAccount(cfg, 'claude/default'), []), 1);
  assert.match(String(error.mock.calls[0].arguments[0]), /^relay: could not start claude: /);
});

test('canonical check ignores a trailing slash', () => {
  const { HOME, cfg } = setup();
  const claude = { ...findAccount(cfg, 'claude/default'), dir: `${HOME}/.claude/` };
  const codex = { ...findAccount(cfg, 'codex/default'), dir: `${HOME}/.codex/` };
  assert.equal('CLAUDE_CONFIG_DIR' in launchEnv(cfg, claude, { CLAUDE_CONFIG_DIR: '/x', HOME }), false);
  assert.equal('CODEX_HOME' in launchEnv(cfg, codex, { CODEX_HOME: '/x', HOME }), false);
});

test('launch rejects when the env cannot be built', async () => {
  const { cfg } = setup();
  const a = { ...findAccount(cfg, 'claude/devtech'), codexAccount: 'nope' };
  await assert.rejects(launch(cfg, a, []), /Unknown codex account: nope/);
});

test('launch survives SIGINT and SIGQUIT while the child runs', async (t) => {
  const { tmp, cfg } = setup();
  fs.writeFileSync(path.join(tmp, 'claude'), '#!/bin/sh\n/bin/sleep 0.3\nexit 0\n', { mode: 0o755 });
  setPath(t, tmp);
  const before = process.listenerCount('SIGINT');
  const done = launch(cfg, findAccount(cfg, 'claude/default'), []);
  await delay(50);
  process.kill(process.pid, 'SIGINT');
  process.kill(process.pid, 'SIGQUIT');
  assert.equal(await done, 0);
  assert.equal(process.listenerCount('SIGINT'), before);
});

test('launch forwards SIGTERM and SIGHUP to the child', async (t) => {
  const { tmp, cfg } = setup();
  const ready = path.join(tmp, 'ready');
  const script = `#!/bin/sh\ntrap 'exit 5' TERM\ntrap 'exit 6' HUP\n: > "$1"\nwhile :; do /bin/sleep 0.05; done\n`;
  fs.writeFileSync(path.join(tmp, 'claude'), script, { mode: 0o755 });
  setPath(t, tmp);
  for (const [signal, code] of [['SIGTERM', 5], ['SIGHUP', 6]] as const) {
    fs.rmSync(ready, { force: true });
    const done = launch(cfg, findAccount(cfg, 'claude/default'), [ready]);
    while (!fs.existsSync(ready)) await delay(10);
    process.kill(process.pid, signal);
    assert.equal(await done, code);
  }
});

test('strips an inherited CODEX_HOME for an unmapped claude account', () => {
  const { HOME, cfg } = setup();
  const base = { CODEX_HOME: '/x', HOME };
  const env = launchEnv(cfg, findAccount(cfg, 'claude/default'), base);
  assert.equal('CODEX_HOME' in env, false);
  assert.equal(base.CODEX_HOME, '/x');
});

test('strips an inherited CLAUDE_CONFIG_DIR for codex and agy accounts', () => {
  const { HOME, cfg } = setup();
  const base = { CLAUDE_CONFIG_DIR: '/x', CODEX_HOME: '/y', HOME };
  for (const ref of ['codex/devtech', 'agy/default']) {
    assert.equal('CLAUDE_CONFIG_DIR' in launchEnv(cfg, findAccount(cfg, ref), base), false, ref);
  }
  assert.equal('CODEX_HOME' in launchEnv(cfg, findAccount(cfg, 'agy/default'), base), false);
  assert.equal(base.CLAUDE_CONFIG_DIR, '/x');
});

test('ignores codexAccount on a non-claude account', () => {
  const { HOME, cfg } = setup();
  const agy = { ...findAccount(cfg, 'agy/default'), codexAccount: 'devtech' };
  const codex = { ...findAccount(cfg, 'codex/default'), codexAccount: 'devtech' };
  assert.equal('CODEX_HOME' in launchEnv(cfg, agy, { HOME }), false);
  assert.equal('CODEX_HOME' in launchEnv(cfg, codex, { HOME }), false);
});

test('launch builds the child env from the env it is given', async (t) => {
  const { tmp, HOME, cfg } = setup();
  fs.writeFileSync(path.join(tmp, 'claude'), '#!/bin/sh\n[ "$MARK" = given ] && exit 7\nexit 0\n', { mode: 0o755 });
  setPath(t, tmp);
  assert.equal(await launch(cfg, findAccount(cfg, 'claude/default'), [], { HOME, PATH: tmp, MARK: 'given' }), 7);
});

test('execArgs ends options before a dash-leading prompt', () => {
  for (const provider of ['claude', 'codex', 'agy'] as const) {
    const a = execArgs({ name: 'a', purpose: 'p', provider, model: 'm', tools: [] }, '--dangerously-skip');
    assert.deepEqual(a.slice(-2), provider === 'agy' ? ['accept-edits', '--print=--dangerously-skip'] : ['--', '--dangerously-skip']);
    assert.ok(!a.includes('--allowedTools'));
  }
});

test('execArgs builds each provider argument list', () => {
  assert.deepEqual(
    execArgs({ name: 'a', purpose: 'p', provider: 'claude', model: 'm', effort: 'high', tools: ['Read', 'Grep'], readOnly: true }, 'go'),
    ['-p', '--model', 'm', '--effort', 'high', '--allowedTools', 'Read,Grep', '--permission-mode', 'plan', '--', 'go'],
  );
  assert.deepEqual(
    execArgs({ name: 'a', purpose: 'p', provider: 'codex', model: 'm', effort: 'low', readOnly: true }, 'go'),
    ['exec', '--skip-git-repo-check', '-m', 'm', '-c', 'model_reasoning_effort=low', '-s', 'read-only', '--', 'go'],
  );
  assert.deepEqual(
    execArgs({ name: 'a', purpose: 'p', provider: 'agy', model: 'm' }, 'go'),
    ['--model', 'm', '--mode', 'accept-edits', '--print=go'],
  );
});

test('launch can ignore stdin', () => {
  const { tmp, cfg } = setup();
  // The stub exits 5 if it can read a line from stdin; the parent feeds one via a pipe.
  fs.writeFileSync(path.join(tmp, 'claude'), '#!/bin/sh\nif IFS= read -r _; then exit 5; fi\nexit 0\n', { mode: 0o755 });
  const run = (mode: string) => {
    const code = `import { launch } from ${JSON.stringify(path.resolve('src/launch.ts'))};\nprocess.exit(await launch(${JSON.stringify(cfg)}, ${JSON.stringify(cfg.accounts[0])}, [], process.env, ${JSON.stringify(mode)}));`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, PATH: `${tmp}:${process.env.PATH}` }, input: 'data\n', encoding: 'utf8' });
  };
  assert.equal(run('inherit').status, 5);
  const ignored = run('ignore');
  assert.equal(ignored.status, 0, ignored.stderr);
  assert.equal(ignored.stderr, '');
});
