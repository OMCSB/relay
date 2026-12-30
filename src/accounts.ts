import fs from 'node:fs';
import path from 'node:path';
import { accountId, saveConfig, type Account, type Config, type Provider } from './config.ts';
import type { Ask } from './links.ts';
import { userHome } from './paths.ts';
import { syncAll, type SyncReport } from './sync.ts';

export async function addAccount(
  cfg: Config,
  home: string,
  provider: Provider,
  name: string,
  ask: Ask,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ account: Account; loginCommand: string; report: SyncReport }> {
  if (provider === 'agy') throw new Error('Antigravity accounts need a second account to verify login isolation');
  // The name becomes part of a directory path.
  if (!/^[\w-]+$/.test(name)) throw new Error(`Invalid account name: ${name}`);
  const account: Account = { provider, name, dir: path.join(userHome(env), `.${provider}-${name}`) };
  if (cfg.accounts.some((a) => accountId(a) === accountId(account))) {
    throw new Error(`Account exists: ${accountId(account)}`);
  }

  fs.mkdirSync(account.dir, { recursive: true, mode: 0o700 });
  cfg.accounts.push(account);
  saveConfig(home, cfg);
  const report = await syncAll(cfg, home, ask, env);
  const loginCommand = provider === 'claude'
    ? `CLAUDE_CONFIG_DIR=${account.dir} claude   (then run /login)`
    : `CODEX_HOME=${account.dir} codex login`;
  return { account, loginCommand, report };
}
