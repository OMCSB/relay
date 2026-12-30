import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Account, Config, Role } from './config.ts';
import { userHome } from './paths.ts';

export function launchEnv(cfg: Config, a: Account, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  // Only the account's mapping may set these, never the parent shell.
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  // The default dir must stay unset: Claude Code keys its Keychain login to the variable, even at the default path.
  const point = (key: string, dir: string, canonical: string) => {
    if (path.resolve(dir) !== path.resolve(userHome(base), canonical)) env[key] = dir;
  };
  if (a.provider === 'claude') point('CLAUDE_CONFIG_DIR', a.dir, '.claude');
  if (a.provider === 'codex') point('CODEX_HOME', a.dir, '.codex');
  if (a.provider === 'claude' && a.codexAccount) {
    const codex = cfg.accounts.find((x) => x.provider === 'codex' && x.name === a.codexAccount);
    if (!codex) throw new Error(`Unknown codex account: ${a.codexAccount}`);
    point('CODEX_HOME', codex.dir, '.codex');
  }
  return env;
}

export async function launch(cfg: Config, a: Account, args: string[], base: NodeJS.ProcessEnv = process.env, stdin: 'inherit' | 'ignore' = 'inherit'): Promise<number> {
  // Each provider is named after its CLI.
  const cmd = a.provider;
  const env = launchEnv(cfg, a, base);
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: [stdin, 'inherit', 'inherit'] });
    // Ctrl-C and Ctrl-\ already reach the child through the process group; relay only has to outlive it.
    const ignore = () => {};
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const handlers = { SIGINT: ignore, SIGQUIT: ignore, SIGTERM: forward, SIGHUP: forward };
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
    const done = (code: number) => {
      for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
      resolve(code);
    };
    child
      .on('error', (err) => {
        console.error(`relay: could not start ${cmd}: ${err.message}`);
        done(1);
      })
      .on('exit', (code) => done(code ?? 1));
  });
}

// The prompt is always the last argument, after `--` so a leading dash cannot be read as an option.
export function execArgs(role: Role, prompt: string): string[] {
  const { model, effort, tools, readOnly } = role;
  if (role.provider === 'codex') {
    return ['exec', '--skip-git-repo-check', '-m', model, ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []), '-s', readOnly ? 'read-only' : 'workspace-write', '--', prompt];
  }
  if (role.provider === 'agy') {
    // The prompt is the --print value, so a leading dash cannot be read as a flag.
    return ['--model', model, ...(effort ? ['--effort', effort] : []), '--mode', readOnly ? 'plan' : 'accept-edits', `--print=${prompt}`];
  }
  return ['-p', '--model', model, ...(effort ? ['--effort', effort] : []), ...(tools?.length ? ['--allowedTools', tools.join(',')] : []), ...(readOnly ? ['--permission-mode', 'plan'] : []), '--', prompt];
}
