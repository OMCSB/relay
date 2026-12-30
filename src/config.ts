import fs from 'node:fs';
import path from 'node:path';

export type Provider = 'claude' | 'codex' | 'agy';

export interface Account {
  provider: Provider;
  name: string;
  dir: string;
  codexAccount?: string;
}

export interface Role {
  name: string;
  purpose: string;
  provider: Provider;
  model: string;
  effort?: string;
  tools?: string[];
  readOnly?: boolean;
  orchestrator?: boolean;
  account?: string;
  fallback?: string[];
}

export interface Config {
  accounts: Account[];
  warnPercent: number;
  shareProjects: boolean;
  roles?: Role[];
  routingNotes?: string[];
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
  if (parsed.roles !== undefined && !Array.isArray(parsed.roles)) throw new Error('Invalid relay.json: roles must be a list');
  if (parsed.routingNotes !== undefined && !(Array.isArray(parsed.routingNotes) && parsed.routingNotes.every((n: unknown) => typeof n === 'string'))) {
    throw new Error('Invalid relay.json: routingNotes must be a list');
  }
  validateRoles(parsed as Config);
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

export function orchestrator(cfg: Config): Role | undefined {
  return cfg.roles?.find((r) => r.orchestrator);
}

export function roleAccount(cfg: Config, role: Role): Account {
  if (role.account) return findAccount(cfg, role.account);
  const found = cfg.accounts.find((a) => a.provider === role.provider);
  if (!found) throw new Error(`role "${role.name}": no ${role.provider} account`);
  return found;
}

export function orchestratorTools(cfg: Config): Provider[] {
  const o = orchestrator(cfg);
  if (!o) return [];
  const ids = [...(o.account ? [o.account] : []), ...(o.fallback ?? [])];
  const providers = ids.map((id) => findAccount(cfg, id).provider);
  return [...new Set(o.account ? providers : [o.provider, ...providers])];
}

export function validateRoles(cfg: Config): void {
  const names = new Set<string>();
  let orchestrators = 0;
  const known = (role: Role, id: string) => {
    const a = cfg.accounts.find((x) => accountId(x) === id);
    if (!a) throw new Error(`role "${role.name}": unknown account ${id}`);
    return a;
  };
  for (const r of cfg.roles ?? []) {
    if (typeof r?.name !== 'string') throw new Error('role "?": name must be a string');
    if (!/^[a-z0-9-]+$/.test(r.name)) throw new Error(`role "${r.name}": name must match /^[a-z0-9-]+$/`);
    for (const f of ['purpose', 'model'] as const) {
      if (typeof r[f] !== 'string' || !r[f].trim()) throw new Error(`role "${r.name}": ${f} must be a non-empty string`);
    }
    if (names.has(r.name)) throw new Error(`role "${r.name}": duplicate name`);
    names.add(r.name);
    if (!['claude', 'codex', 'agy'].includes(r.provider)) throw new Error(`role "${r.name}": unknown provider ${r.provider}`);
    if (r.account && known(r, r.account).provider !== r.provider) {
      throw new Error(`role "${r.name}": account must be a ${r.provider} account`);
    }
    if (r.fallback && !r.orchestrator) throw new Error(`role "${r.name}": fallback is for the orchestrator only`);
    for (const id of r.fallback ?? []) known(r, id);
    if (r.orchestrator && ++orchestrators > 1) throw new Error('more than one orchestrator');
  }
}
