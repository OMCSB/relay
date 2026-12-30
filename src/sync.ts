import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { ensureLink, type Ask, type LinkResult } from './links.ts';
import { userHome } from './paths.ts';

export type SyncReport = { target: string; result: LinkResult }[];

const SHARED = ['CLAUDE.md', 'settings.json', 'agents', 'skills', 'plugins'];

export async function syncAll(cfg: Config, home: string, ask: Ask, env: NodeJS.ProcessEnv = process.env): Promise<SyncReport> {
  const canonical = path.resolve(userHome(env), '.claude');
  const master = path.join(home, 'global', 'AGENTS.md');
  if (!fs.existsSync(master)) {
    const seed = path.join(canonical, 'AGENTS.md');
    if (!fs.existsSync(seed)) throw new Error('No AGENTS.md to seed from');
    fs.mkdirSync(path.dirname(master), { recursive: true });
    fs.writeFileSync(master, fs.readFileSync(seed), { flag: 'wx' });
  }

  const report: SyncReport = [];
  const link = async (target: string, source: string) => {
    report.push({ target, result: await ensureLink(target, source, ask) });
  };
  const shared = cfg.shareProjects ? [...SHARED, 'projects'] : SHARED;

  for (const { provider, dir } of cfg.accounts) {
    // ensureLink would create parent dirs, so a missing account must be caught here.
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      report.push({ target: dir, result: 'skipped' });
      continue;
    }
    await link(path.join(dir, provider === 'agy' ? 'GEMINI.md' : 'AGENTS.md'), master);
    if (provider !== 'claude' || path.resolve(dir) === canonical) continue;
    for (const item of shared) {
      const source = path.join(canonical, item);
      if (fs.existsSync(source)) await link(path.join(dir, item), source);
    }
  }
  return report;
}
