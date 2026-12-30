#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { addAccount } from './accounts.ts';
import { ttyAsk } from './ask.ts';
import { accountId, findAccount, loadConfig, type Config } from './config.ts';
import { launch } from './launch.ts';
import { pickSession, readSteps, renderLog, transcriptTokens } from './log.ts';
import { relayHome } from './paths.ts';
import { syncAll, type SyncReport } from './sync.ts';
import { collectUsage, renderUsage } from './usage.ts';

const USAGE = `Usage:
  relay [run [account] [-- args...]]
  relay account list
  relay account add <claude|codex|agy> <name>
  relay sync
  relay usage [--watch]
  relay log [--session <id>] [--all]`;

function printReport(report: SyncReport): void {
  for (const { target, result } of report) console.log(`${target}: ${result}`);
}

function requireAccounts(cfg: Config): boolean {
  if (cfg.accounts.length) return true;
  console.error('No accounts yet. Add one with: relay account add claude default');
  return false;
}

// A bare name shared across providers means the claude account.
function runAccount(cfg: Config, ref: string) {
  return cfg.accounts.find((a) => a.provider === 'claude' && a.name === ref) ?? findAccount(cfg, ref);
}

function printLog(home: string, id: string | undefined, all: boolean): void {
  let steps = readSteps(home);
  if (!all) {
    const session = pickSession(steps, id);
    steps = session === undefined ? [] : steps.filter((s) => s.session === session);
  }
  if (!steps.length) {
    console.log('No steps logged.');
    return;
  }
  if (all) {
    console.log(renderLog(steps, undefined));
    return;
  }
  const transcript = steps.findLast((s) => s.transcript)?.transcript;
  console.log(renderLog(steps, transcript ? transcriptTokens(transcript) : { agents: {} }));
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command = 'run', ...rest] = argv;
  try {
    const home = relayHome(env);
    const cfg = loadConfig(home);

    if (command === 'run') {
      const split = rest.indexOf('--');
      const head = split < 0 ? rest : rest.slice(0, split);
      if (head.length <= 1) {
        if (!requireAccounts(cfg)) return 1;
        if (!head.length && !cfg.accounts.some((a) => accountId(a) === 'claude/default')) {
          console.error('No claude/default account. Add it with: relay account add claude default');
          return 1;
        }
        const args = split < 0 ? [] : rest.slice(split + 1);
        return await launch(cfg, runAccount(cfg, head[0] ?? 'claude/default'), args, env);
      }
    } else if (command === 'account') {
      const [action, provider, name, ...extra] = rest;
      if (action === 'list' && rest.length === 1) {
        if (!requireAccounts(cfg)) return 1;
        for (const a of cfg.accounts) {
          console.log(`${accountId(a)}  ${a.dir}${a.codexAccount ? `  codex: ${a.codexAccount}` : ''}`);
        }
        return 0;
      }
      if (action === 'add' && (provider === 'claude' || provider === 'codex' || provider === 'agy') && name && !extra.length) {
        const { loginCommand, report } = await addAccount(cfg, home, provider, name, ttyAsk(), env);
        printReport(report);
        console.log(`Next: ${loginCommand}`);
        return 0;
      }
    } else if (command === 'sync' && !rest.length) {
      if (!requireAccounts(cfg)) return 1;
      printReport(await syncAll(cfg, home, ttyAsk(), env));
      return 0;
    } else if (command === 'usage' && (!rest.length || (rest.length === 1 && rest[0] === '--watch'))) {
      if (!requireAccounts(cfg)) return 1;
      const print = () => console.log(renderUsage(collectUsage(cfg, home), Date.now() / 1000, cfg.warnPercent));
      if (!rest.length) {
        print();
        return 0;
      }
      for (;;) {
        console.clear();
        print();
        await delay(5000);
      }
    } else if (
      command === 'log' &&
      (!rest.length || (rest.length === 1 && rest[0] === '--all') || (rest.length === 2 && rest[0] === '--session'))
    ) {
      printLog(home, rest[1], rest[0] === '--all');
      return 0;
    }
  } catch (err) {
    console.error(`relay: ${(err as Error).message}`);
    return 1;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
