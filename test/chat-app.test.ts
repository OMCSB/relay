import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { render } from 'ink';
import React from 'react';
import { App, runChat } from '../src/chat/app.ts';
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
  stops: number;
  proc: ChatProcess;
  exit(code: number | null, stderr?: string): void;
}

function makeFakeStart(onStop?: () => Promise<void> | void) {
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
      stops: 0,
      proc: {
        send(text: string) {
          call.sent.push(text);
        },
        interrupt() {
          call.interrupts += 1;
        },
        async stop() {
          call.stops += 1;
          await onStop?.();
          alive = false;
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

test('Tab to transcript then Up/Down moves one item', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-nav', model: 'claude-opus' });
    // Build a transcript where item count (6) << rendered line count (60+)
    for (let i = 0; i < 6; i++) {
      c.onEvent({
        type: 'assistant',
        message: {
          id: `m-${i}`,
          content: [
            {
              type: 'text',
              text: Array.from({ length: 8 }, (_, j) => `block-${i}-line-${j}`).join('\n'),
            },
          ],
        },
      });
    }
    c.onEvent({ type: 'result' });
    await tick(50);

    // Tab to transcript
    await app.sendKey('\t', 40);
    // Up moves from item 5 (last) to item 4, NOT jumping near the top (block-0)
    await app.sendKey('\x1b[A', 40);
    const frameUp = app.stdout.latestFrame();
    assert.match(frameUp, /block-4-line-0/, 'expected item 4 to stay visible after one Up');
    assert.doesNotMatch(frameUp, /block-0-line-0/, 'expected Up not to jump to top of long transcript');

    // Down moves back to item 5 (last) and resumes following
    await app.sendKey('\x1b[B', 40);
    const frameDown = app.stdout.latestFrame();
    assert.match(frameDown, /block-5-line-7/, 'expected last item visible after Down');
    assert.doesNotMatch(frameDown, /new lines/, 'expected following resumed at last item');
  } finally {
    app.unmount();
  }
});

test('Enter on a tool item toggles that tool expansion and not another tool', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-tool', model: 'claude-opus' });
    await app.typeText('run tools');
    await app.sendKey('\r');
    c.onEvent({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo one' } },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'echo two' } },
        ],
      },
    });
    c.onEvent({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'output-alpha-1\noutput-alpha-2', is_error: false },
          { type: 'tool_result', tool_use_id: 't2', content: 'output-beta-1\noutput-beta-2', is_error: false },
        ],
      },
    });
    c.onEvent({ type: 'result' });
    await tick(50);

    // Both tools are done and collapsed initially
    assert.doesNotMatch(app.stdout.latestFrame(), /output-alpha-1/);
    assert.doesNotMatch(app.stdout.latestFrame(), /output-beta-1/);

    // Tab to transcript, Up selects item 1 (t1, preceded by user item 0)
    await app.sendKey('\t', 40);
    await app.sendKey('\x1b[A', 40);
    // Enter toggles t1 only
    await app.sendKey('\r', 40);
    const expandedFrame = app.stdout.latestFrame();
    assert.match(expandedFrame, /output-alpha-1/);
    assert.doesNotMatch(expandedFrame, /output-beta-1/);

    // Enter again collapses t1
    await app.sendKey('\r', 40);
    const collapsedFrame = app.stdout.latestFrame();
    assert.doesNotMatch(collapsedFrame, /output-alpha-1/);
    assert.doesNotMatch(collapsedFrame, /output-beta-1/);
  } finally {
    app.unmount();
  }
});

test('PgUp then Down stays not-following and G resumes following', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-pg', model: 'claude-opus' });
    for (let i = 0; i < 40; i++) {
      c.onEvent({
        type: 'assistant',
        message: { id: `m-${i}`, content: [{ type: 'text', text: `item-${i}` }] },
      });
    }
    c.onEvent({ type: 'result' });
    await tick(50);

    // PgUp scrolls up and leaves following
    await app.sendKey('\x1b[5~', 40);
    // Tab to transcript, Down moves one item forward (still well before last item)
    await app.sendKey('\t', 40);
    await app.sendKey('\x1b[B', 40);

    // New event arrives while not following -> new lines indicator must appear
    c.onEvent({
      type: 'assistant',
      message: { id: 'm-latest', content: [{ type: 'text', text: 'latest-arrival-99' }] },
    });
    c.onEvent({ type: 'result' });
    await tick(50);

    const scrolledFrame = app.stdout.latestFrame();
    assert.match(scrolledFrame, /new lines/, 'expected PgUp then Down to stay not-following');

    // G jumps to last item and resumes following
    await app.sendKey('G', 40);
    const resumedFrame = app.stdout.latestFrame();
    assert.doesNotMatch(resumedFrame, /new lines/, 'expected G to resume following');
    assert.match(resumedFrame, /latest-arrival-99/);
  } finally {
    app.unmount();
  }
});

test('Ctrl+D quit awaits stop() before runChat resolves', async () => {
  const events: string[] = [];
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const { calls, start } = makeFakeStart(async () => {
    events.push('stop-start');
    await stopGate;
    events.push('stop-done');
  });
  const stdin = new MockStdin();
  const stdout = new MockStdout();
  const stderr = new PassThrough();

  const done = runChat(cfg, '/tmp/relay-home', account, {}, {
    start,
    readUsage: () => undefined,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
  }).then((code) => {
    events.push('resolved');
    return code;
  });

  await tick(30);
  stdin.write('\x04'); // Ctrl+D on empty input
  await tick(30);

  assert.equal(calls[0].stops, 1);
  assert.deepEqual(events, ['stop-start']);

  releaseStop();
  const code = await done;
  assert.equal(code, 0);
  assert.deepEqual(events, ['stop-start', 'stop-done', 'resolved']);
});

test('background result with no active user turn does not release queued message', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-bg', model: 'claude-opus' });
    await tick();

    await app.typeText('first');
    await app.sendKey('\r');
    await app.typeText('second');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['first']);

    // Simulate first result completing active turn when no process is alive -> keeps queued
    c.onEvent({ type: 'result' });
    await tick(30);
    assert.deepEqual(c.sent, ['first', 'second']);

    // Complete second turn so no active turn remains
    c.onEvent({ type: 'result' });
    await tick(30);

    // Extra background result should not alter state or throw
    c.onEvent({ type: 'result' });
    await tick(30);
    assert.deepEqual(c.sent, ['first', 'second']);
  } finally {
    app.unmount();
  }
});

test('queued message stays queued when result arrives while process is dead', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-dead', model: 'claude-opus' });
    await tick();

    await app.typeText('first');
    await app.sendKey('\r');
    await app.typeText('queued-one');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['first']);

    // Simulate process dying before result is processed (stop marks alive = false)
    await c.proc.stop();
    c.onEvent({ type: 'result' });
    await tick(30);

    assert.deepEqual(c.sent, ['first']);
    assert.match(app.stdout.latestFrame(), /\(queued\)/);
  } finally {
    app.unmount();
  }
});

test('status stays stopping after interrupt when result arrives before onExit', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-stop', model: 'claude-opus' });
    await tick();

    await app.typeText('long task');
    await app.sendKey('\r');
    await app.sendKey('\x1b');
    assert.match(app.stdout.latestFrame(), /Stopping\.\.\./);

    c.onEvent({ type: 'result' });
    await tick(30);
    assert.match(app.stdout.latestFrame(), /Stopping\.\.\./);
    assert.match(app.stdout.latestFrame(), /stopping/);

    c.exit(130);
    await tick(30);
    assert.doesNotMatch(app.stdout.latestFrame(), /Stopping\.\.\./);
  } finally {
    app.unmount();
  }
});

test('second SIGTERM during shutdown does not exit before stop() resolves', { timeout: 5000 }, async () => {
  const script = `
    import { PassThrough } from 'node:stream';
    import { runChat } from './src/chat/app.ts';
    const cfg = {
      accounts: [{ provider: 'claude', name: 'default', dir: '/tmp/claude-test' }],
      warnPercent: 90,
      shareProjects: false,
    };
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
    stdin.ref = () => stdin;
    stdin.unref = () => stdin;
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 120;
    stdout.rows = 30;
    const stderr = new PassThrough();
    const start = (_cfg, _account, _opts) => {
      process.stdout.write('ready\\n');
      return {
        send() {},
        interrupt() {},
        async stop() {
          process.stdout.write('stop-start\\n');
          await new Promise((r) => setTimeout(r, 250));
          process.stdout.write('stop-done\\n');
        },
        get alive() { return true; },
      };
    };
    await runChat(cfg, '/tmp/relay-home', cfg.accounts[0], {}, {
      start,
      readUsage: () => undefined,
      stdin,
      stdout,
      stderr,
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let sentFirst = false;
  let sentSecond = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  child.stdout.on('data', (chunk) => {
    out += chunk.toString('utf8');
    if (!sentFirst && out.includes('ready')) {
      sentFirst = true;
      setTimeout(() => child.kill('SIGTERM'), 30);
    }
    if (!sentSecond && out.includes('stop-start')) {
      sentSecond = true;
      child.kill('SIGTERM');
    }
  });
  const result = await exited;
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.ok(out.includes('stop-start'), `missing stop-start in: ${out}`);
  assert.ok(out.includes('stop-done'), `missing stop-done in: ${out}`);
});

test('subagent.jsonl background task-notification result while turn 2 is active does not send queued turn 3', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const subagentLines = readFileSync(join(here, 'fixtures', 'chat', 'subagent.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const bgResult = subagentLines.find(
    (e) =>
      e.type === 'result' &&
      typeof e.origin === 'object' &&
      e.origin !== null &&
      (e.origin as Record<string, unknown>).kind === 'task-notification',
  );
  assert.ok(bgResult, 'expected task-notification result in subagent.jsonl');

  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-bg2', model: 'claude-opus' });
    await tick();

    await app.typeText('turn-2');
    await app.sendKey('\r');
    await app.typeText('turn-3');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['turn-2']);

    c.onEvent(bgResult);
    await tick(30);
    assert.deepEqual(c.sent, ['turn-2']);
    assert.match(app.stdout.latestFrame(), /\(queued\)/);

    c.onEvent({ type: 'result' });
    await tick(30);
    assert.deepEqual(c.sent, ['turn-2', 'turn-3']);
  } finally {
    app.unmount();
  }
});

test('background-only assistant text and result with no active turn leaves status ready and next Enter sends', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-bg-only', model: 'claude-opus' });
    await tick();

    c.onEvent({
      type: 'assistant',
      message: { id: 'bg-msg', content: [{ type: 'text', text: 'background update' }] },
    });
    c.onEvent({ type: 'result' });
    await tick(30);

    assert.match(app.stdout.latestFrame(), /ready/);
    await app.typeText('next-msg');
    await app.sendKey('\r');
    assert.deepEqual(c.sent, ['next-msg']);
  } finally {
    app.unmount();
  }
});

test('transcript Up/Down skips hidden children of collapsed subagents', async () => {
  const app = mountApp();
  try {
    await tick();
    const c = app.calls[0];
    c.onEvent({ type: 'system', subtype: 'init', session_id: 'sess-vis', model: 'claude-opus' });
    c.onEvent({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 'ag1', name: 'Agent', input: { subagent_type: 'scout', description: 'scan' } }],
      },
    });
    // Hidden child tool under collapsed ag1
    c.onEvent({
      type: 'assistant',
      parent_tool_use_id: 'ag1',
      message: {
        id: 'm2',
        content: [{ type: 'tool_use', id: 'child1', name: 'Read', input: { file_path: 'secret.ts' } }],
      },
    });
    c.onEvent({
      type: 'assistant',
      message: {
        id: 'm3',
        content: [{ type: 'text', text: 'visible-end' }],
      },
    });
    c.onEvent({ type: 'result' });
    await tick(50);

    // Tab to transcript, Up should jump directly from visible-end (item 2) to ag1 (item 0), skipping child1 (item 1)
    await app.sendKey('\t', 40);
    await app.sendKey('\x1b[A', 40);
    // Enter should toggle ag1 expansion, revealing child1 (secret.ts)
    await app.sendKey('\r', 40);
    assert.match(app.stdout.latestFrame(), /secret\.ts/);
  } finally {
    app.unmount();
  }
});
