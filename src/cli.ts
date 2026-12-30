#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { addAccount } from './accounts.ts';
import { pickOption, ttyAsk } from './ask.ts';
import { runChat } from './chat/app.ts';
import {
  accountId,
  findAccount,
  loadConfig,
  orchestrator,
  roleAccount,
  saveConfig,
  validateRoles,
  type Account,
  type Config,
  type Role,
} from './config.ts';
import { linkMemory, recentSessions, renderContext, SAFE_ID } from './context.ts';
import { execArgs, launch } from './launch.ts';
import { forkParent, pickSession, readSteps, renderLog, transcriptTokens } from './log.ts';
import { relayHome } from './paths.ts';
import { syncAll, type SyncReport } from './sync.ts';
import {
  buildHandover,
  copySession,
  findSession,
  handoverPath,
  handoverPrompt,
  logTakeover,
  restrict,
  renderMenu,
  takeoverDue,
  takeoverOptions,
  type Option,
} from './takeover.ts';
import { collectUsage, readClaudeUsage, renderUsage } from './usage.ts';

const USAGE = `Usage:
  relay [run [account] [--resume] [-- args...]]
  relay chat [account]
  relay context [dir]
  relay account list
  relay account add <claude|codex|agy> <name>
  relay sync
  relay role list
  relay role add <name> <claude|codex|agy> <model> <purpose...> [--effort e] [--tools A,B] [--read-only] [--account id]
  relay role edit <name> <purpose|model|effort|tools|account|read-only> <value...>
  relay role remove <name>
  relay role assign <name> <account> [fallback...]
  relay exec <role>
  relay usage [--watch]
  relay log [--session <id>] [--all]`;

function printReport(report: SyncReport): void {
  for (const { target, result, note } of report) console.log(`${target}: ${result}${note ? ` (${note})` : ''}`);
}

function roleLine(r: Role): string {
  const lead = [r.orchestrator && 'orchestrator', r.fallback?.length && `fallback ${r.fallback.join(',')}`].filter(Boolean).join(', ');
  return `${r.name}  ${r.provider} ${r.model}${r.effort ? ` effort ${r.effort}` : ''}${r.readOnly ? ' read-only' : ''}${r.account ? ` on ${r.account}` : ''}${lead ? `  ${lead}` : ''}  ${r.purpose}`;
}

// Returns undefined for a usage error. Mutations validate a copy, save, then sync.
async function roleCommand(cfg: Config, home: string, env: NodeJS.ProcessEnv, args: string[]): Promise<number | undefined> {
  const [action, name, ...rest] = args;
  if (action === 'list' && !name) {
    if (!cfg.roles?.length) console.log('No roles yet. Add one with: relay role add <name> <provider> <model> <purpose>');
    for (const r of cfg.roles ?? []) console.log(roleLine(r));
    return 0;
  }
  if (!name) return undefined;
  const copy: Config = structuredClone(cfg);
  const roles = (copy.roles ??= []);
  const role = roles.find((r) => r.name === name);
  const need = () => {
    if (!role) throw new Error(`Unknown role: ${name}`);
    return role;
  };
  const tools = (v: string) => v.split(',').map((t) => t.trim()).filter(Boolean);
  const acct = (ref: string) => accountId(findAccount(copy, ref));
  if (action === 'add') {
    const [provider, model, ...words] = rest;
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'agy') return undefined;
    if (!model) return undefined;
    const added: Role = { name, purpose: '', provider, model };
    const purpose: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w === '--read-only') added.readOnly = true;
      else if (w === '--effort' || w === '--tools' || w === '--account') {
        const v = words[++i];
        if (v === undefined) return undefined;
        if (w === '--effort') added.effort = v;
        else if (w === '--tools') added.tools = tools(v).length ? tools(v) : undefined;
        else added.account = acct(v);
      } else if (w.startsWith('--')) return undefined;
      else purpose.push(w);
    }
    if (!purpose.length) return undefined;
    if (role) throw new Error(`role "${name}": already exists`);
    added.purpose = purpose.join(' ');
    roles.push(added);
  } else if (action === 'edit') {
    const [field, ...value] = rest;
    if (!['purpose', 'model', 'effort', 'tools', 'account', 'read-only'].includes(field) || !value.length) return undefined;
    const r = need();
    const v = value.join(' ');
    if (field === 'purpose' || field === 'model') r[field] = v;
    else if (field === 'read-only') {
      if (v !== 'on' && v !== 'off') throw new Error('read-only must be on or off');
      r.readOnly = v === 'on';
    } else if (!v) delete r[field as 'effort' | 'tools' | 'account'];
    else if (field === 'effort') r.effort = v;
    else if (field === 'tools') {
      if (tools(v).length) r.tools = tools(v);
      else delete r.tools;
    }
    else r.account = acct(v);
  } else if (action === 'remove' && !rest.length) {
    need();
    copy.roles = roles.filter((r) => r !== role);
  } else if (action === 'assign' && rest.length) {
    const r = need();
    const [account, ...fallback] = rest;
    const prev = orchestrator(copy);
    if (prev && prev !== r) {
      delete prev.orchestrator;
      delete prev.account;
      delete prev.fallback;
    }
    r.orchestrator = true;
    r.account = acct(account);
    if (fallback.length) r.fallback = fallback.map(acct);
    else delete r.fallback;
  } else return undefined;
  validateRoles(copy);
  saveConfig(home, copy);
  printReport(await syncAll(copy, home, ttyAsk(), env));
  return 0;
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

interface Deps {
  pick?: typeof pickOption;
  now?: () => number;
}

function permissionsReminder(account: Account): string {
  const head = 'Note: relay subagents run headless through `relay exec`, so you may need permission rules:';
  if (account.provider === 'claude') {
    return `${head}\n  - claude: add "Bash(relay exec *)" to permissions.allow in ${path.join(account.dir, 'settings.json')}`;
  }
  if (account.provider === 'agy') {
    return `${head}\n  - agy: add command(...) entries (e.g. command(npm test), command(git status)) to permissions.allow in ${path.join(account.dir, 'antigravity-cli', 'settings.json')} (headless agy auto-denies shell commands it cannot prompt for)`;
  }
  return `${head}\n  - codex: relay exec runs it with -s workspace-write (or -s read-only for read-only roles)`;
}
// Runs claude; whenever it stops at a limit or handover, offers to continue the task elsewhere.
async function runWithTakeover(
  cfg: Config,
  home: string,
  account: Account,
  env: NodeJS.ProcessEnv,
  { pick, now = Date.now }: Deps,
  initialArgs: string[] = [],
): Promise<number> {
  // Without a terminal the default picker shows nothing.
  const shown = () => pick !== undefined || process.stdin.isTTY;
  let current = account;
  let args: string[] = initialArgs;
  for (;;) {
    const start = now();
    const code = await launch(cfg, current, args, env);
    const steps = readSteps(home);
    const found = findSession(steps, current.name, start);
    // The id ends up in file paths.
    const session = found && /^[A-Za-z0-9_-]+$/.test(found.session ?? '') ? found : undefined;
    const nowS = now() / 1000;
    // Without a session only the usage cache can report a limit.
    const seen = session ?? { ts: '', event: 'session' };
    const due = takeoverDue(home, steps, seen, readClaudeUsage(home, current), nowS, start);
    if (!due) return code;
    if (!session) {
      console.log('relay: no session record, takeover unavailable');
      return code;
    }
    const id = session.session!;
    const { transcript } = session;
    let options = takeoverOptions(cfg, current, collectUsage(cfg, home, Math.floor(nowS)), nowS).filter(
      (o) => o.kind !== 'resume' || transcript,
    );
    let chosen: Option & { account: Account };
    for (;;) {
      const choice = await (pick ?? pickOption)(`${renderMenu(current, due, options)}\nChoose`, options.length);
      const option = options[(choice ?? 0) - 1];
      if (!option?.account) {
        if (shown()) console.log(`Nothing moved. Resume later with: relay run ${current.name}`);
        return code;
      }
      chosen = option as Option & { account: Account };
      if (option.kind !== 'resume' || copySession(transcript!, current.dir, option.account.dir).status !== 'diverged') break;
      console.log(`relay: ${option.account.name} already has a different copy of this conversation; not resuming.`);
      options = options.filter((o) => o !== option);
    }
    const target = chosen.account;
    const record = () =>
      logTakeover(home, { session: id, from: accountId(current), to: accountId(target), reason: due.reason });
    if (chosen.kind === 'handover') {
      const prompt = handoverPrompt(buildHandover(home, session));
      record();
      return launch(cfg, target, target.provider === 'agy' ? ['-i', prompt] : [prompt], env);
    }
    record();
    // The resumed session has the same id: set the used note aside so it cannot trigger again.
    const note = handoverPath(home, id);
    if (fs.existsSync(note)) {
      restrict(note);
      fs.renameSync(note, `${note}.used`);
    }
    current = target;
    args = ['--resume', id, '--allow-account-switch'];
  }
}

function printLog(home: string, id: string | undefined, all: boolean): void {
  const logged = readSteps(home);
  let steps = logged;
  let own = logged;
  if (!all) {
    const session = pickSession(logged, id);
    const transcriptOf = (of?: string) => logged.findLast((s) => s.session === of && s.transcript)?.transcript;
    const chain = new Set(session === undefined ? [] : [session]);
    let last = session;
    for (let hop = 0; hop < 10 && last !== undefined; hop++) {
      const transcript = transcriptOf(last);
      last = transcript ? forkParent(transcript) : undefined;
      if (last === undefined || chain.has(last)) break;
      chain.add(last);
    }
    steps = logged.filter((s) => s.session !== undefined && chain.has(s.session));
    own = steps.filter((s) => s.session === session);
  }
  if (!steps.length) {
    console.log('No steps logged.');
    return;
  }
  if (all) {
    console.log(renderLog(steps, undefined));
    return;
  }
  const transcript = own.findLast((s) => s.transcript)?.transcript;
  console.log(renderLog(steps, transcript ? transcriptTokens(transcript) : { agents: {} }, own));
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, deps: Deps = {}): Promise<number> {
  const [command = 'run', ...rest] = argv;
  try {
    const home = relayHome(env);
    const cfg = loadConfig(home);

    if (command === 'run') {
      const split = rest.indexOf('--');
      const head = split < 0 ? rest : rest.slice(0, split);
      const resume = head.includes('--resume');
      const headRest = head.filter((h) => h !== '--resume');
      if (headRest.length <= 1) {
        if (!requireAccounts(cfg)) return 1;
        const ref = headRest[0] ?? orchestrator(cfg)?.account ?? 'claude/default';
        if (!headRest.length && ref === 'claude/default' && !cfg.accounts.some((a) => accountId(a) === 'claude/default')) {
          console.error('No claude/default account. Add it with: relay account add claude default');
          return 1;
        }
        const args = split < 0 ? [] : rest.slice(split + 1);
        const account = runAccount(cfg, ref);
        if (resume && args.length) throw new Error('--resume cannot be combined with -- args');
        if (resume) {
          const cwd = process.cwd();
          const [latest] = recentSessions(cfg, env, cwd, 1);
          if (!latest) {
            console.log('relay: no earlier session in this folder');
            if (account.provider === 'claude' && !args.length) return await runWithTakeover(cfg, home, account, env, deps);
            return await launch(cfg, account, args, env);
          }
          if (account.provider === 'claude' && latest.tool === 'claude') {
            const id = path.basename(latest.transcript, '.jsonl');
            const from = cfg.accounts.find((a) => a.provider === 'claude' && a.name === latest.account);
            if (from && SAFE_ID.test(id)) {
              const copied = copySession(latest.transcript, from.dir, account.dir);
              if (copied.status !== 'diverged') {
                return await runWithTakeover(cfg, home, account, env, deps, ['--resume', id]);
              }
              console.log(`relay: ${account.name} already has a different copy of this conversation; starting with context prompt.`);
            }
          }
          const prompt =
            `Continue the work in this folder. Earlier session context follows; read the full transcript at ${latest.transcript} if you need more.\n\n` +
            renderContext(home, cwd, [latest]).replaceAll('\0', '');
          const resumeArgs = account.provider === 'agy' ? ['-i', prompt] : [prompt];
          if (account.provider === 'claude') return await runWithTakeover(cfg, home, account, env, deps, resumeArgs);
          return await launch(cfg, account, resumeArgs, env);
        }
        // Extra args mean a scripted call: no menu after it.
        if (account.provider === 'claude' && !args.length) return await runWithTakeover(cfg, home, account, env, deps);
        return await launch(cfg, account, args, env);
      }
    } else if (command === 'chat' && rest.length <= 1) {
      if (!requireAccounts(cfg)) return 1;
      const ref = rest[0] ?? orchestrator(cfg)?.account ?? 'claude/default';
      if (!rest.length && ref === 'claude/default' && !cfg.accounts.some((a) => accountId(a) === 'claude/default')) {
        console.error('No claude/default account. Add it with: relay account add claude default');
        return 1;
      }
      const account = runAccount(cfg, ref);
      if (account.provider !== 'claude') {
        console.error('relay: chat supports claude accounts only for now');
        return 1;
      }
      return await runChat(cfg, home, account, env);
    } else if (command === 'context' && rest.length <= 1) {
      const dir = rest[0] ?? process.cwd();
      linkMemory(env, home, dir);
      console.log(renderContext(home, dir, recentSessions(cfg, env, dir)));
      return 0;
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
        const { account, loginCommand, report } = await addAccount(cfg, home, provider, name, ttyAsk(), env);
        printReport(report);
        console.log(`Next: ${loginCommand}`);
        console.log(permissionsReminder(account));
        return 0;
      }
    } else if (command === 'role') {
      const code = await roleCommand(cfg, home, env, rest);
      if (code !== undefined) return code;
    } else if (command === 'exec' && rest.length === 1) {
      const role = (cfg.roles ?? []).find((r) => r.name === rest[0]);
      if (!role) throw new Error(`Unknown role: ${rest[0]}`);
      const prompt = fs.readFileSync(0, 'utf8');
      if (!prompt.trim()) throw new Error('empty task');
      // The child must not inherit stdin: relay already consumed it.
      return await launch(cfg, roleAccount(cfg, role), execArgs(role, prompt), env, 'ignore');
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
