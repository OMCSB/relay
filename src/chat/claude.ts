import { spawn } from 'node:child_process';
import type { Account, Config } from '../config.ts';
import { launchEnv } from '../launch.ts';

const MAX_STDERR_BYTES = 4096;

export interface ChatProcess {
  send(text: string): void;
  interrupt(): void;
  stop(): Promise<void>;
  readonly alive: boolean;
}

export function claudeArgs(resume?: string): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--permission-prompts',
    'none',
  ];
  if (resume) args.push('--resume', resume);
  return args;
}

export function startClaude(
  cfg: Config,
  account: Account,
  opts: {
    cwd: string;
    resume?: string;
    env?: NodeJS.ProcessEnv;
    onEvent(e: unknown): void;
    onExit(code: number | null, stderr: string): void;
  },
): ChatProcess {
  const child = spawn('claude', claudeArgs(opts.resume), {
    cwd: opts.cwd,
    env: launchEnv(cfg, account, opts.env ?? process.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });

  let exited = false;
  let stdoutBuf = '';
  let stderrBuf = Buffer.alloc(0);
  let closeResolve: (() => void) | null = null;
  let stopPromise: Promise<void> | null = null;
  const closePromise = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });

  const killGroup = (signal: NodeJS.Signals) => {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
        try {
          child.kill(signal);
        } catch {
          // Ignore if process already exited.
        }
      }
    }
  };

  const emitLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // Skip non-JSON lines.
      return;
    }
    opts.onEvent(event);
  };

  const finish = (code: number | null, fallbackStderr?: string) => {
    if (exited) return;
    exited = true;
    const stderr = stderrBuf.length > 0 ? stderrBuf.toString('utf8') : (fallbackStderr ?? '');
    try {
      if (stdoutBuf) {
        const tail = stdoutBuf;
        stdoutBuf = '';
        emitLine(tail);
      }
    } finally {
      closeResolve?.();
      closeResolve = null;
      opts.onExit(code, stderr);
    }
  };

  child.stdin.on('error', () => {
    // Ignore EPIPE / broken pipe when writing as the child exits.
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      emitLine(line);
      nl = stdoutBuf.indexOf('\n');
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuf = Buffer.concat([stderrBuf, chunk]);
    if (stderrBuf.length > MAX_STDERR_BYTES) {
      stderrBuf = stderrBuf.subarray(stderrBuf.length - MAX_STDERR_BYTES);
    }
  });

  child.on('error', (err) => {
    finish(null, err.message);
  });

  // 'close' fires after stdout and stderr have fully drained.
  child.on('close', (code) => {
    finish(code);
  });

  const isAlive = () => !exited && child.exitCode === null && child.signalCode === null;

  return {
    send(text: string) {
      if (!isAlive() || child.stdin.destroyed || child.stdin.writableEnded) return;
      const line = JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
      try {
        child.stdin.write(line);
      } catch {
        // Ignore writes to a dead process.
      }
    },
    interrupt() {
      if (!isAlive()) return;
      killGroup('SIGINT');
    },
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      if (exited) return Promise.resolve();
      stopPromise = (async () => {
        try {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        } catch {
          // Ignore errors closing stdin.
        }
        killGroup('SIGTERM');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 2000);
          timer.unref?.();
        });
        const outcome = await Promise.race([
          closePromise.then(() => 'closed' as const),
          timedOut,
        ]);
        if (timer) clearTimeout(timer);
        if (outcome === 'timeout') {
          killGroup('SIGKILL');
          await closePromise;
        }
      })();
      return stopPromise;
    },
    get alive() {
      return isAlive();
    },
  };
}
