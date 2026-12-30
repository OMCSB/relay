import fs from 'node:fs';
import path from 'node:path';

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

export function loadConfig(home: string): Config {
  const file = path.join(home, 'relay.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    // Only a missing file means "no accounts yet"; any other read error must surface.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: [], warnPercent: 90, shareProjects: false };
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
