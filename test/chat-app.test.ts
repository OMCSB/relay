import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { render } from 'ink';
import React from 'react';
import { App } from '../src/chat/app.ts';
import type { ChatProcess, startClaude } from '../src/chat/claude.ts';
import type { Account, Config } from '../src/config.ts';

const h = React.createElement;

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

const cfg: Config = {
  accounts: [{ provider: 'claude', name: 'default', dir: '/tmp/claude-test' }],
  warnPercent: 90,
  shareProjects: false,
};

const account: Account = cfg.accounts[0];

interface FakeCall {
  cwd: string;
  resume?: string;
  env?: NodeJS.ProcessEnv;
  onEvent(e: unknown): void;
  onExit(code: number | null, stderr: string): void;
  sent: string[];
  interrupts: number;
  proc: ChatProcess;
  exit(code: number | null, stderr?: string): void;
}

function makeFakeStart() {
  const calls: FakeCall[] = [];
  const start: typeof startClaude = (_cfg, _account, opts) => {
    let alive = true;
    const call: FakeCall = {
      cwd: opts.cwd,
      resume: opts.resume,
      env: opts.env,
      onEvent: opts.onEvent,
      onExit: opts.onExit,
      sent: [],
      interrupts: 0,
      proc: {
        send(text: string) {
          call.sent.push(text);
        },
        interrupt() {
          call.interrupts += 1;
        },
        get alive() {
          return alive;
        },
      },
      exit(code: number | null, stderr = '') {
        alive = false;
        opts.onExit(code, stderr);
      },
    };
    calls.push(call);
    return call.proc;
  };
  return { calls, start };
}

class MockStdin extends PassThrough {
  isTTY = true;
  setRawMode() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

class MockStdout extends PassThrough {
  isTTY = true;
  columns = 120;
  rows = 30;
  frames: string[] = [];
  override write(chunk: any, encoding?: any, cb?: any): boolean {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.frames.push(str);
    return super.write(chunk, encoding, cb);
  }
  lastPlain(): string {
    return stripAnsi(this.frames.join(''));
  }
  latestFrame(): string {
    return stripAnsi(this.frames.at(-1) ?? '');
  }
}

async function tick(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function mountApp(opts?: {
  now?: () => number;
  readUsage?: () => string | undefined;
  env?: NodeJS.ProcessEnv;
}) {
  const { calls, start } = makeFakeStart();
  const stdin = new MockStdin();
  const stdout = new MockStdout();
  const stderr = new PassThrough();
  let exited = false;
  const instance = render(
    h(App, {
      cfg,
      account,
      start,
      env: opts?.env ?? {},
      now: opts?.now,
      readUsage: opts?.readUsage,
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      interactive: false,
      patchConsole: false,
      debug: true,
    },
  );
  const exitPromise = instance.waitUntilExit().then(() => {
    exited = true;
  });
  const sendKey = async (data: string, waitMs = 30) => {
    stdin.write(data);
    await tick(waitMs);
  };
  const typeText = async (text: string) => {
    for (const ch of text) {
      stdin.write(ch);
    }
    await tick(30);
  };
  return {
    calls,
    instance,
    stdin,
    stdout,
    sendKey,
    typeText,
    exitPromise,
    hasExited: () => exited,
    unmount: () => instance.unmount(),
  };
}

test('Enter with hi calls send("hi"), shows user turn, and clears draft', async () => {
  const app = mountApp();
  try {
    await tick();
    app.calls[0].onEvent({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus' });
    await tick();
    await app.typeText('hi');
    await app.sendKey('\r');

    assert.deepEqual(app.calls[0].sent, ['hi']);
    const frame = app.stdout.latestFrame();
    assert.match(frame, /you/);
    assert.match(frame, /hi/);
    // Draft input line should be cleared (prompt followed by inverse space, not 'hi')
    const lines = frame.split('\n');
    const promptLine = lines.findLast((l) => l.includes('›'));
    assert.ok(promptLine && !promptLine.includes('hi'), `expected cleared draft line, got: ${promptLine}`);
  } finally {
    app.unmount();
  }
});

test('Enter while working queues the message and sends it after result', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-2', model: 'claude-opus' });
    await tick();

    await app.typeText('first');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['first']);

    await app.typeText('second');
    await app.sendKey('\r');
    // Still working: must not send yet
    assert.deepEqual(c.sent, ['first']);
    assert.match(app.stdout.latestFrame(), /\(queued\)/);
    assert.match(app.stdout.latestFrame(), /second/);

    c.onEvent({ type: 'result' });
    await tick(40);
    assert.deepEqual(c.sent, ['first', 'second']);
  } finally {
    app.unmount();
  }
});

test('Esc while working calls interrupt(), shows Stopping..., cancels running rows, and restores queued text to draft', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-3', model: 'claude-opus' });
    await tick();

    await app.typeText('run tool');
    await app.sendKey('\r');
    c.onEvent({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 10' } }],
      },
    });
    await tick();

    await app.typeText('follow up');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['run tool']);

    await app.sendKey('\x1b');
    assert.equal(c.interrupts, 1);

    const frame = app.stdout.latestFrame();
    assert.match(frame, /Stopping\.\.\./);
    assert.match(frame, /cancelled/);
    // Queued message should be back in draft and not sent
    assert.deepEqual(c.sent, ['run tool']);
    const promptLine = frame.split('\n').findLast((l) => l.includes('›'));
    assert.ok(promptLine && promptLine.includes('follow up'), `expected queued text in draft, got: ${promptLine}`);
  } finally {
    app.unmount();
  }
});

test('after process exits, next Enter restarts with resume equal to last sessionId', async () => {
  const app = mountApp();
  try {
    await tick();
    const c1 = app.calls[0];
    c1.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-resume-42', model: 'claude-opus' });
    await tick();

    c1.exit(0);
    await tick();

    await app.typeText('continue');
    await app.sendKey('\r');

    assert.equal(app.calls.length, 2);
    assert.equal(app.calls[1].resume, 'sess-resume-42');
    assert.deepEqual(app.calls[1].sent, ['continue']);
  } finally {
    app.unmount();
  }
});

test('unexpected exit with stderr shows banner with Claude stopped and stderr', async () => {
  const app = mountApp();
  try {
    await tick();
    app.calls[0].exit(1, 'not logged in');
    await tick();

    const frame = app.stdout.latestFrame();
    assert.match(frame, /Claude stopped/);
    assert.match(frame, /not logged in/);
  } finally {
    app.unmount();
  }
});

test('30 s with no events while working shows stall notice', async () => {
  let fakeNow = 1000;
  const app = mountApp({ now: () => fakeNow });
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-stall', model: 'claude-opus' });
    await tick();

    await app.typeText('slow task');
    await app.sendKey('\r');
    assert.doesNotMatch(app.stdout.latestFrame(), /No response for 30 s/);

    fakeNow += 30_000;
    await tick(150);
    assert.match(app.stdout.latestFrame(), /No response for 30 s\. Esc to interrupt\./);
  } finally {
    app.unmount();
  }
});

test('Ctrl+C twice within 2 s on empty draft exits; once does not', async () => {
  let fakeNow = 5000;
  const app = mountApp({ now: () => fakeNow });
  try {
    await tick();
    await app.sendKey('\x03', 40);
    assert.equal(app.hasExited(), false);

    fakeNow += 1000;
    await app.sendKey('\x03', 40);
    await app.exitPromise;
    assert.equal(app.hasExited(), true);
  } finally {
    app.unmount();
  }
});
