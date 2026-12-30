import fs from 'node:fs';
import path from 'node:path';
import { accountId, orchestrator, type Account, type Config } from './config.ts';
import { stamp } from './links.ts';
import type { Step } from './log.ts';
import { formatReset, type UsageRow, type Window } from './usage.ts';

export interface Due {
  reason: 'handover' | 'limit';
  detail: string;
}

export function findSession(steps: Step[], account: string, sinceMs: number): Step | undefined {
  return steps.findLast((s) => s.event === 'session' && s.account === account && Date.parse(s.ts) >= sinceMs);
}

export function handoverPath(home: string, session: string): string {
  return path.join(home, 'handovers', `${session}.md`);
}

// The /handover note is written with default permissions; it quotes the conversation.
export function restrict(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort: it must not block a takeover.
  }
}

const CHUNK = 256 * 1024;
const MAX_TAIL = 8 * 1024 * 1024;

// Metadata lines pile up after the last turn and transcripts run to megabytes, so read backwards in chunks.
function lastTurn(file: string): any {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const stop = Math.max(0, size - MAX_TAIL);
      let rest = Buffer.alloc(0); // start of a line cut by the chunk boundary
      for (let end = size; end > stop; ) {
        const start = Math.max(stop, end - CHUNK);
        const chunk = Buffer.alloc(end - start);
        fs.readSync(fd, chunk, 0, chunk.length, start);
        const buf = Buffer.concat([chunk, rest]);
        const cut = start === 0 ? 0 : buf.indexOf(10) + 1 || buf.length;
        rest = buf.subarray(0, cut);
        const lines = buf.toString('utf8', cut).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (!entry?.isMeta && (entry?.type === 'assistant' || entry?.type === 'user')) return entry;
          } catch {
            // partially written line
          }
        }
        end = start;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing or unreadable transcript.
  }
  return undefined;
}

// After a launch only a readable timestamp proves a limit is new.
const stale = (ts: string, sinceMs: number) => sinceMs > 0 && !(Date.parse(ts) >= sinceMs);

function limitMessage(transcript: string, sinceMs: number): string | undefined {
  const turn = lastTurn(transcript);
  if (stale(turn?.timestamp, sinceMs)) return undefined;
  if (turn?.isApiErrorMessage !== true || turn.apiError !== 'usage_limit_reached') return undefined;
  const content = turn.message?.content;
  const block = Array.isArray(content) ? content.find((c) => c?.type === 'text') : undefined;
  return block?.text || 'usage limit';
}

export function takeoverDue(
  home: string,
  steps: Step[],
  session: Step,
  usage: UsageRow | undefined,
  nowS: number,
  // A resumed session keeps its id, so limits recorded before this launch are history.
  sinceMs = 0,
): Due | undefined {
  const id = session.session;
  if (id && fs.existsSync(handoverPath(home, id))) return { reason: 'handover', detail: 'handover note written' };
  const limit = id && steps.findLast((s) => s.event === 'limit' && s.session === id && !stale(s.ts, sinceMs));
  if (limit) return { reason: 'limit', detail: limit.error ?? 'usage limit' };
  const message = session.transcript && limitMessage(session.transcript, sinceMs);
  if (message) return { reason: 'limit', detail: message };
  if (usage?.at === undefined || nowS - usage.at >= 600) return undefined;
  for (const [label, w] of [['5h', usage.short], ['7d', usage.long]] as const) {
    // Past its reset the recorded percent no longer applies.
    if (w && w.pct >= 98 && (w.resetsAt === undefined || w.resetsAt > nowS)) return { reason: 'limit', detail: `${label} at ${Math.floor(w.pct)}%` };
  }
  return undefined;
}

export interface Option {
  kind: 'resume' | 'handover' | 'wait';
  account?: Account;
  label: string;
}

function quota(name: string, w: Window | undefined, nowS: number): string {
  if (!w) return `${name} n/a`;
  // Past its reset the recorded percent no longer applies.
  const expired = w.resetsAt !== undefined && w.resetsAt <= nowS;
  const pct = expired ? 0 : w.pct;
  return `${name} ${Math.floor(pct)}%${pct >= 98 ? '!' : ''}`;
}

export function takeoverOptions(cfg: Config, from: Account, rows: UsageRow[], nowS: number): Option[] {
  const row = (a: Account) => rows.find((r) => r.id === accountId(a));
  const line = (name: string, quotas: string, note: string) => `${name.padEnd(18)} ${quotas}   (${note})`;
  const both = (a: Account) => `${quota('5h', row(a)?.short, nowS)}  ${quota('7d', row(a)?.long, nowS)}`;
  const of = (provider: Account['provider']) => cfg.accounts.filter((a) => a.provider === provider);
  // The tool name is enough until there are two accounts to choose between.
  const named = (tool: string, a: Account) => (of(a.provider).length > 1 ? `${tool} ${a.name}` : tool);

  const claude = of('claude')
    .filter((a) => a.name !== from.name)
    .map((a): Option => {
      const note = `resumes this conversation; history is sent using ${a.name}`;
      return { kind: 'resume', account: a, label: line(`Claude ${a.name}`, both(a), note) };
    });
  const codex = of('codex').map((a): Option => {
    return { kind: 'handover', account: a, label: line(named('GPT via Codex', a), both(a), 'handover note, some context lost') };
  });
  const agy = of('agy').map((a): Option => {
    const groups = rows
      .filter((r) => r.id.startsWith(`${accountId(a)} `))
      .map((r) => {
        // The weekly window only shows when it is what blocks the group.
        const long = r.long && r.long.pct >= 98 && (r.long.resetsAt === undefined || r.long.resetsAt > nowS) ? ` ${quota('7d', r.long, nowS)}` : '';
        return `${r.id.slice(accountId(a).length + 1)} ${quota('5h', r.short, nowS)}${long}`;
      });
    const quotas = groups.join(' · ') || quota('5h', undefined, nowS);
    return { kind: 'handover', account: a, label: line(named('Antigravity', a), quotas, 'handover note') };
  });

  const pending = [row(from)?.short, row(from)?.long].filter(
    (w): w is Required<Window> => w?.resetsAt !== undefined && w.resetsAt > nowS,
  );
  // An exhausted window blocks until its own reset, so every one of them has to pass.
  const exhausted = pending.filter((w) => w.pct >= 98).map((w) => w.resetsAt);
  const resetsAt = exhausted.length ? Math.max(...exhausted) : Math.min(...pending.map((w) => w.resetsAt));
  const until = pending.length ? formatReset(resetsAt, nowS) : 'n/a';
  const order = orchestrator(cfg)?.fallback ?? [];
  const rank = (o: Option) => {
    const i = order.indexOf(accountId(o.account!));
    return i < 0 ? order.length : i;
  };
  // Array.sort is stable, so unlisted accounts keep their phase 3 order.
  const ranked = [...claude, ...codex, ...agy].sort((a, b) => rank(a) - rank(b));
  return [...ranked, { kind: 'wait', label: `Wait until ${until}` }];
}

export function renderMenu(from: Account, due: Due, options: Option[]): string {
  const lines = options.map((o, i) => `  ${i + 1}) ${o.label}`);
  return [`Claude (${from.name}) ${due.detail}.`, 'Continue this task on:', ...lines].join('\n');
}

// Ordered from best to worst.
const COPY_STATUSES = ['copied', 'same', 'updated', 'diverged'] as const;
export type CopyStatus = (typeof COPY_STATUSES)[number];

// Transcripts are append-only, so a target that is a prefix of the source is merely stale.
function compare(source: string, target: string): CopyStatus {
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!current) return 'copied';
  if (!current.isFile()) return 'diverged';
  const next = fs.readFileSync(source);
  const old = fs.readFileSync(target);
  if (next.equals(old)) return 'same';
  return next.subarray(0, old.length).equals(old) ? 'updated' : 'diverged';
}

function copyFile(source: string, target: string): CopyStatus {
  const status = compare(source, target);
  if (status === 'copied') {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  }
  if (status !== 'updated') return status;
  const backup = `${target}.relay-bak-${stamp(new Date())}`;
  // rename would silently clobber an earlier backup made in the same second.
  if (fs.lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`Backup already exists: ${backup}`);
  fs.renameSync(target, backup);
  try {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    fs.renameSync(backup, target);
    throw error;
  }
  return 'updated';
}

// Never destroys: a stale file is backed up before the update, a diverged one stays as it is.
export function copySession(transcript: string, fromDir: string, toDir: string): { path: string; status: CopyStatus } {
  const rel = path.relative(path.join(fromDir, 'projects'), transcript);
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || parts[0] === '..' || !rel.endsWith('.jsonl')) {
    throw new Error(`Session transcript is not inside ${fromDir}`);
  }
  const target = path.join(toDir, 'projects', rel);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  // Accounts can share one projects folder through a symlink: nothing to copy then.
  if (fs.realpathSync(path.dirname(target)) === fs.realpathSync(path.dirname(transcript))) {
    return { path: target, status: 'same' };
  }
  // Transcript last, so an interrupted copy does not leave a session without its subagents.
  const dir = transcript.replace(/\.jsonl$/, '');
  const pairs: [source: string, target: string][] = [];
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = path.join(entry.parentPath, entry.name);
      pairs.push([source, path.join(target.replace(/\.jsonl$/, ''), path.relative(dir, source))]);
    }
  }
  pairs.push([transcript, target]);
  // Check everything before writing anything: one diverged file means nothing moves.
  if (pairs.some((pair) => compare(...pair) === 'diverged')) return { path: target, status: 'diverged' };
  const statuses = pairs.map((pair) => copyFile(...pair));
  const worst = Math.max(...statuses.map((s) => COPY_STATUSES.indexOf(s)));
  return { path: target, status: COPY_STATUSES[worst] };
}

export function summarise(transcript: string | undefined) {
  const requests: string[] = [];
  const files = new Set<string>();
  let reply = '';
  let lines: string[] = [];
  try {
    if (transcript) lines = fs.readFileSync(transcript, 'utf8').split('\n');
  } catch {
    // Missing or unreadable: the note still names the session and folder.
  }
  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // partially written line
    }
    // Injected lines and the limit error are not part of the conversation.
    if (entry?.isMeta || entry?.isCompactSummary || entry?.isApiErrorMessage) continue;
    const content = entry?.message?.content;
    const blocks: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : [content ?? []].flat();
    const text = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<'))
      .map((b) => b.text)
      .join('\n');
    if (entry?.type === 'user' && text) requests.push(text);
    if (entry?.type !== 'assistant') continue;
    if (text) reply = text;
    for (const b of blocks) {
      if (b?.type === 'tool_use' && ['Edit', 'Write', 'MultiEdit'].includes(b.name) && b.input?.file_path) {
        files.add(b.input.file_path);
      }
    }
  }
  return { requests: requests.slice(-3), reply, files: [...files] };
}

export function buildHandover(home: string, session: Step): string {
  const id = session.session!;
  const note = handoverPath(home, id);
  if (fs.existsSync(note)) {
    restrict(note);
    return note;
  }
  const { requests, reply, files } = summarise(session.transcript);
  const list = (items: string[]) => items.map((item) => `- ${item}`).join('\n');
  const text = [
    '# Handover (automatic)',
    `session: ${id}\ncwd: ${session.cwd ?? 'n/a'}`,
    '## Last requests',
    list(requests.map((r) => r.slice(0, 500))),
    '## Last reply',
    reply.slice(0, 2000),
    '## Files touched',
    list(files),
  ].join('\n\n');
  const file = handoverPath(home, `${id}-auto`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // relay's own file, rebuilt each time so it never lags behind the conversation.
  fs.writeFileSync(file, text + '\n', { mode: 0o600 });
  return file;
}

export function handoverPrompt(file: string): string {
  return `Continue the task described in this handover note. Read it first: ${file}\n\n${fs.readFileSync(file, 'utf8')}`;
}

export function logTakeover(home: string, entry: { session: string; from: string; to: string; reason: string }): void {
  const file = path.join(home, 'log', 'steps.jsonl');
  try {
    // Not recursive: without a relay home this fails, and so does the append below.
    fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  } catch {}
  try {
    const step = { ts: new Date().toISOString(), event: 'takeover', ...entry };
    fs.appendFileSync(file, JSON.stringify(step) + '\n', { mode: 0o600 });
  } catch {
    // Logging must not block a takeover.
  }
}
