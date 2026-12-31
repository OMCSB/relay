import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeArgs, startClaude } from '../src/chat/claude.ts';
import type { Account, Config } from '../src/config.ts';

function makeTempBin(scriptBody: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chat-claude-'));
  const bin = path.join(tmp, 'claude');
  fs.writeFileSync(bin, scriptBody, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    HOME: tmp,
    PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}`,
  };
  const account: Account = {
    provider: 'claude',
    name: 'default',
    dir: path.join(tmp, '.claude'),
  };
  const cfg: Config = {
    accounts: [account],
    warnPercent: 90,
    shareProjects: false,
  };
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  return { tmp, bin, env, account, cfg, cleanup };
}

test('claudeArgs returns exact stream-json flags and appends --resume when provided', () => {
  assert.deepEqual(claudeArgs(), [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--permission-prompts',
    'none',
  ]);
  assert.deepEqual(claudeArgs('abc'), [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--permission-prompts',
    'none',
    '--resume',
    'abc',
  ]);
});

test('startClaude parses split JSON lines, skips non-JSON, sends exact user turn, and drains before onExit', async (t) => {
  const script = `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const event = JSON.stringify({ type: 'assistant', received: line });
  const mid = Math.floor(event.length / 2);
  process.stdout.write(event.slice(0, mid));
  setTimeout(() => {
    process.stdout.write(event.slice(mid) + '\\n');
    process.stdout.write('not json line\\n');
    const finalEvent = JSON.stringify({ type: 'result', ok: true });
    process.stdout.write(finalEvent + '\\n');
    process.exit(0);
  }, 15);
});
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  const events: unknown[] = [];
  let exitCount = 0;
  let exitEventCount = -1;
  let exitResult: { code: number | null; stderr: string } | undefined;

  let proc!: ReturnType<typeof startClaude>;
  const done = new Promise<void>((resolve) => {
    proc = startClaude(cfg, account, {
      cwd: tmp,
      env,
      onEvent(e) {
        events.push(e);
      },
      onExit(code, stderr) {
        exitCount += 1;
        exitEventCount = events.length;
        exitResult = { code, stderr };
        resolve();
      },
    });
    assert.equal(proc.alive, true);
    proc.send('hi');
  });

  await done;

  // Sending after exit must not throw.
  assert.equal(proc.alive, false);
  assert.doesNotThrow(() => proc.send('after-exit'));

  const expectedLine = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'hi' },
  });
  assert.equal(exitCount, 1);
  assert.equal(exitEventCount, 2);
  assert.deepEqual(exitResult, { code: 0, stderr: '' });
  assert.deepEqual(events, [
    { type: 'assistant', received: expectedLine },
    { type: 'result', ok: true },
  ]);
});

test('startClaude passes stderr and exit code on failure', async (t) => {
  const script = `#!/bin/sh
printf 'not logged in\\n' >&2
exit 1
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  let exitCount = 0;
  let exitResult: { code: number | null; stderr: string } | undefined;
  await new Promise<void>((resolve) => {
    const proc = startClaude(cfg, account, {
      cwd: tmp,
      env,
      onEvent() {},
      onExit(code, stderr) {
        exitCount += 1;
        exitResult = { code, stderr };
        assert.equal(proc.alive, false);
        resolve();
      },
    });
  });

  assert.equal(exitCount, 1);
  assert.deepEqual(exitResult, { code: 1, stderr: 'not logged in\n' });
});

test('startClaude interrupt sends SIGINT and marks process not alive after exit', { timeout: 5000 }, async (t) => {
  const script = `#!/usr/bin/env node
process.on('SIGINT', () => {
  process.stdout.write(JSON.stringify({ type: 'sigint' }) + '\\n');
  process.exit(130);
});
process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n');
setInterval(() => {}, 1000);
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  const events: unknown[] = [];
  let proc!: ReturnType<typeof startClaude>;
  t.after(async () => {
    await proc?.stop();
  });
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const ready = new Promise<void>((resolveReady) => {
      proc = startClaude(cfg, account, {
        cwd: tmp,
        env,
        onEvent(e) {
          events.push(e);
          if ((e as { type?: string }).type === 'ready') resolveReady();
        },
        onExit(code, stderr) {
          resolve({ code, stderr });
        },
      });
    });
    ready.then(() => {
      assert.equal(proc.alive, true);
      proc.interrupt();
    });
  });

  const result = await exited;
  assert.equal(proc.alive, false);
  assert.equal(result.code, 130);
  assert.deepEqual(events, [{ type: 'ready' }, { type: 'sigint' }]);
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('startClaude stop() kills child even when SIGINT is ignored', { timeout: 5000 }, async (t) => {
  const script = `#!/usr/bin/env node
process.on('SIGINT', () => {});
process.stdout.write(JSON.stringify({ type: 'pid', pid: process.pid }) + '\\n');
setInterval(() => {}, 1000);
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  let pid = 0;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const proc = startClaude(cfg, account, {
    cwd: tmp,
    env,
    onEvent(e) {
      const ev = e as { type?: string; pid?: number };
      if (ev.type === 'pid' && ev.pid) {
        pid = ev.pid;
        resolveReady();
      }
    },
    onExit() {},
  });

  t.after(() => {
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already dead.
      }
    }
  });

  await ready;
  assert.equal(isPidAlive(pid), true);

  await proc.stop();
  assert.equal(proc.alive, false);
  assert.equal(isPidAlive(pid), false);
});

test('startClaude stop() never calls kill after child has exited', { timeout: 5000 }, async (t) => {
  const script = `#!/usr/bin/env node
process.exit(0);
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const origKill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = function (this: ChildProcess, signal?: NodeJS.Signals | number) {
    signals.push(signal);
    return origKill.call(this, signal);
  };
  t.after(() => {
    ChildProcess.prototype.kill = origKill;
  });

  let proc!: ReturnType<typeof startClaude>;
  await new Promise<void>((resolve) => {
    proc = startClaude(cfg, account, {
      cwd: tmp,
      env,
      onEvent() {},
      onExit() {
        resolve();
      },
    });
  });

  await proc.stop();
  assert.deepEqual(signals, []);
});

test('startClaude keeps only the last 4 KiB of stderr', async (t) => {
  const script = `#!/usr/bin/env node
process.stderr.write('a'.repeat(5000) + 'TAIL');
process.exit(2);
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    startClaude(cfg, account, {
      cwd: tmp,
      env,
      onEvent() {},
      onExit(code, stderr) {
        resolve({ code, stderr });
      },
    });
  });

  assert.equal(result.code, 2);
  assert.equal(Buffer.byteLength(result.stderr, 'utf8'), 4096);
  assert.ok(result.stderr.endsWith('TAIL'));
});

test('startClaude calls onExit once when claude binary is missing', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-chat-missing-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const account: Account = {
    provider: 'claude',
    name: 'default',
    dir: path.join(tmp, '.claude'),
  };
  const cfg: Config = {
    accounts: [account],
    warnPercent: 90,
    shareProjects: false,
  };

  let exitCount = 0;
  let result!: { code: number | null; stderr: string };
  let proc!: ReturnType<typeof startClaude>;
  await new Promise<void>((resolve) => {
    proc = startClaude(cfg, account, {
      cwd: tmp,
      env: { HOME: tmp, PATH: tmp },
      onEvent() {},
      onExit(code, stderr) {
        exitCount += 1;
        result = { code, stderr };
        resolve();
      },
    });
  });

  assert.equal(exitCount, 1);
  assert.equal(proc.alive, false);
  assert.equal(result.code, null);
  assert.ok(result.stderr.length > 0);
});

test('startClaude does not swallow errors thrown by onEvent', async (t) => {
  const script = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'boom' }) + '\\n');
process.exit(0);
`;
  const { tmp, env, account, cfg, cleanup } = makeTempBin(script);
  t.after(cleanup);

  const expected = new Error('consumer failed');
  const prevListeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const restoreListeners = () => {
    process.removeAllListeners('uncaughtException');
    for (const listener of prevListeners) {
      process.on('uncaughtException', listener);
    }
  };
  t.after(restoreListeners);

  let caught: unknown;
  const errorSeen = new Promise<void>((resolve) => {
    process.once('uncaughtException', (err) => {
      caught = err;
      resolve();
    });
  });

  const exited = new Promise<void>((resolve) => {
    startClaude(cfg, account, {
      cwd: tmp,
      env,
      onEvent() {
        throw expected;
      },
      onExit() {
        resolve();
      },
    });
  });

  try {
    await Promise.all([errorSeen, exited]);
  } finally {
    restoreListeners();
  }

  assert.equal(caught, expected);
});
