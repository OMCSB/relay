import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Account, Config } from './config.ts';
import { userHome } from './paths.ts';

export function launchEnv(cfg: Config, a: Account, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  // The default dir must stay unset: Claude Code keys its Keychain login to the variable, even at the default path.
  const point = (key: string, dir: string, canonical: string) => {
    if (dir === path.join(userHome(base), canonical)) delete env[key];
    else env[key] = dir;
  };
  if (a.provider === 'claude') point('CLAUDE_CONFIG_DIR', a.dir, '.claude');
  if (a.provider === 'codex') point('CODEX_HOME', a.dir, '.codex');
  if (a.codexAccount) {
    const codex = cfg.accounts.find((x) => x.provider === 'codex' && x.name === a.codexAccount);
    if (!codex) throw new Error(`Unknown codex account: ${a.codexAccount}`);
    point('CODEX_HOME', codex.dir, '.codex');
  }
  return env;
}

export function launch(cfg: Config, a: Account, args: string[]): Promise<number> {
  // Each provider is named after its CLI.
  const cmd = a.provider;
  const env = launchEnv(cfg, a, process.env);
  return new Promise((resolve) => {
    spawn(cmd, args, { env, stdio: 'inherit' })
      .on('error', (err) => {
        console.error(`relay: could not start ${cmd}: ${err.message}`);
        resolve(1);
      })
      .on('exit', (code) => resolve(code ?? 1));
  });
}
