import fs from 'node:fs';
import path from 'node:path';
import { accountId, saveConfig, type Account, type Config, type Provider } from './config.ts';
import type { Ask } from './links.ts';
import { userHome } from './paths.ts';
import { syncAll, type SyncReport } from './sync.ts';

// The `default` account lives where each CLI looks without any env variable.
const STANDARD = { claude: '.claude', codex: '.codex', agy: '.gemini' };
const LOGIN = { claude: 'claude   (then run /login)', codex: 'codex login', agy: 'agy login' };

export async function addAccount(
  cfg: Config,
  home: string,
  provider: Provider,
  name: string,
  ask: Ask,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ account: Account; loginCommand: string; report: SyncReport }> {
  if (provider === 'agy' && name !== 'default') throw new Error('Antigravity accounts need a second account to verify login isolation');
  // The name becomes part of a directory path.
  if (!/^[\w-]+$/.test(name)) throw new Error(`Invalid account name: ${name}`);
  const standard = name === 'default';
  const dir = path.join(userHome(env), standard ? STANDARD[provider] : `.${provider}-${name}`);
  const account: Account = { provider, name, dir };
  if (cfg.accounts.some((a) => accountId(a) === accountId(account))) {
    throw new Error(`Account exists: ${accountId(account)}`);
  }

  fs.mkdirSync(account.dir, { recursive: true, mode: 0o700 });
  cfg.accounts.push(account);
  saveConfig(home, cfg);
  const report = await syncAll(cfg, home, ask, env);
  // Setting the variable to the standard dir would key a different login, so omit it there.
  const variable = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const loginCommand = standard ? LOGIN[provider] : `${variable}=${account.dir} ${LOGIN[provider]}`;
  return { account, loginCommand, report };
}
