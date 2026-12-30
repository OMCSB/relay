import fs from 'node:fs';
import path from 'node:path';
import { userHome } from './paths.ts';

export type Provider = 'claude' | 'codex' | 'agy';

export interface Account {
  provider: Provider;
  name: string;
  dir: string;
  codexAccount?: string;
}

export interface Config {
  accounts: Account[];
  warnPercent: number;
  shareProjects: boolean;
}

export function accountId(a: Account): string {
  return `${a.provider}/${a.name}`;
}

function defaultConfig(env: NodeJS.ProcessEnv): Config {
  const dir = (name: string) => path.join(userHome(env), name);
  return {
    accounts: [
      { provider: 'claude', name: 'personal', dir: dir('.claude') },
      { provider: 'claude', name: 'devtech', dir: dir('.claude-devtech') },
      { provider: 'codex', name: 'personal', dir: dir('.codex') },
      { provider: 'agy', name: 'personal', dir: dir('.gemini') },
    ],
    warnPercent: 90,
    shareProjects: false,
  };
}

export function loadConfig(home: string, env: NodeJS.ProcessEnv = process.env): Config {
  const file = path.join(home, 'relay.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    // Only a missing file seeds defaults; anything else must not look like "no accounts yet".
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig(env);
    throw err;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Cannot parse ${file}: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed?.accounts)) throw new Error('Invalid relay.json: accounts must be a list');
  return parsed as Config;
}

export function saveConfig(home: string, cfg: Config): void {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, 'relay.json');
  // Write then rename, so an interrupted save cannot truncate the account list.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(`${file}.tmp`, file);
}

export function findAccount(cfg: Config, ref: string): Account {
  const found = cfg.accounts.filter((a) => accountId(a) === ref || a.name === ref);
  if (found.length === 0) throw new Error(`Unknown account: ${ref}`);
  if (found.length > 1) throw new Error(`Ambiguous account: ${ref}, use provider/name`);
  return found[0];
}
