import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Account, Config } from './config.ts';
import { userHome } from './paths.ts';
import { summarise } from './takeover.ts';

export type MemoryLinkResult = 'ok' | 'moved' | 'linked' | 'conflict';

export interface Session {
  tool: 'claude' | 'codex' | 'agy';
  account: string;
  id: string;
  mtimeMs: number;
  requests: string[];
  reply: string;
  files: string[];
  transcript: string;
}

// No leading dash: ids end up as CLI arguments and file names.
export const SAFE_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const MEMORY_CAP = 8 * 1024;
const REQUEST_CAP = 300;
const REPLY_CAP = 1000;

// shortcut: lossy like Claude Code's own key (/a/b-c and /a/b/c collide), switch to a hash if relay ever owns sessions itself.
export function projectKey(dir: string): string {
  return path.resolve(dir).replace(/[^A-Za-z0-9]/g, '-');
}

export function memoryDirForKey(home: string, key: string): string {
  return path.join(home, 'projects', key, 'memory');
}

export function memoryDir(home: string, dir: string): string {
  return memoryDirForKey(home, projectKey(dir));
}

export function linkMemoryKey(env: NodeJS.ProcessEnv, home: string, key: string): { target: string; result: MemoryLinkResult } {
  const mem = memoryDirForKey(home, key);
  const target = path.join(userHome(env), '.claude', 'projects', key, 'memory');
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current?.isSymbolicLink()) {
    const resolved = path.resolve(path.dirname(target), fs.readlinkSync(target));
    if (resolved === path.resolve(mem)) {
      fs.mkdirSync(mem, { recursive: true, mode: 0o700 });
      return { target, result: 'ok' };
    }
    return { target, result: 'conflict' };
  }
  const memStat = fs.lstatSync(mem, { throwIfNoEntry: false });
  if (!current) {
    fs.mkdirSync(mem, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(mem, target);
    return { target, result: 'linked' };
  }
  if (current.isDirectory() && !memStat) {
    fs.mkdirSync(path.dirname(mem), { recursive: true, mode: 0o700 });
    fs.renameSync(target, mem);
    fs.symlinkSync(mem, target);
    return { target, result: 'moved' };
  }
  return { target, result: 'conflict' };
}

export function linkMemory(env: NodeJS.ProcessEnv, home: string, dir: string): MemoryLinkResult {
  return linkMemoryKey(env, home, projectKey(dir)).result;
}

function readFirstLine(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytes <= 0) break;
      const nl = buf.indexOf(10, 0);
      if (nl >= 0 && nl < bytes) {
        chunks.push(buf.subarray(0, nl));
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, bytes)));
    }
    return chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readClaudeSessions(accounts: Account[], key: string, limit: number): Session[] {
  const seen = new Set<string>();
  const found: { account: Account; transcript: string; mtimeMs: number }[] = [];
  for (const account of accounts) {
    if (account.provider !== 'claude') continue;
    const projectDir = path.join(account.dir, 'projects', key);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.endsWith('.jsonl')) continue;
      const transcript = path.join(projectDir, entry.name);
      let real: string;
      let stat: fs.Stats;
      try {
        real = fs.realpathSync(transcript);
        stat = fs.statSync(transcript);
      } catch {
        continue;
      }
      if (!stat.isFile() || seen.has(real)) continue;
      seen.add(real);
      found.push({ account, transcript, mtimeMs: stat.mtimeMs });
    }
  }
  // Projects hold hundreds of multi-megabyte transcripts: parse only the newest.
  const sessions: Session[] = [];
  for (const { account, transcript, mtimeMs } of found.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (sessions.length >= limit) break;
    const summary = summarise(transcript);
    // A session cleared before its first prompt has nothing to hand on.
    if (!summary.requests.length && !summary.reply) continue;
    sessions.push({ tool: 'claude', account: account.name, id: path.basename(transcript, '.jsonl'), mtimeMs, ...summary, transcript });
  }
  return sessions;
}

function summariseCodex(transcript: string): { requests: string[]; reply: string; files: string[] } {
  const requests: string[] = [];
  let reply = '';
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(transcript, 'utf8').split('\n');
  } catch {
    return { requests, reply, files: [] };
  }
  for (const line of lines) {
    if (!line) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'response_item' || entry.payload?.type !== 'message') continue;
    const { role, content } = entry.payload;
    const blocks: any[] = Array.isArray(content) ? content : [];
    if (role === 'user') {
      const text = blocks
        .filter((b) => b?.type === 'input_text' && typeof b.text === 'string' && !b.text.startsWith('<'))
        .map((b) => b.text)
        .join('\n');
      if (text) requests.push(text);
    } else if (role === 'assistant') {
      const text = blocks
        .filter((b) => b?.type === 'output_text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      if (text) reply = text;
    }
  }
  return { requests: requests.slice(-3), reply, files: [] };
}

function collectCodexCandidates(root: string): { file: string; mtimeMs: number }[] {
  const out: { file: string; mtimeMs: number }[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(full);
          if (stat.isFile()) out.push({ file: full, mtimeMs: stat.mtimeMs });
        } catch {}
      }
    }
  };
  walk(root);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function readCodexSessions(accounts: Account[], resolvedDir: string, limit: number): Session[] {
  const sessions: Session[] = [];
  for (const account of accounts) {
    if (account.provider !== 'codex') continue;
    const candidates = collectCodexCandidates(path.join(account.dir, 'sessions'));
    let matched = 0;
    for (const { file, mtimeMs } of candidates) {
      if (matched >= limit) break;
      const first = readFirstLine(file);
      if (!first) continue;
      let meta: any;
      try {
        meta = JSON.parse(first);
      } catch {
        continue;
      }
      if (meta?.type !== 'session_meta') continue;
      const payload = meta.payload;
      if (!payload || payload.source === 'exec') continue;
      if (typeof payload.cwd !== 'string' || path.resolve(payload.cwd) !== resolvedDir) continue;
      const { requests, reply, files } = summariseCodex(file);
      if (!requests.length && !reply) continue;
      sessions.push({
        tool: 'codex',
        account: account.name,
        id: typeof payload.id === 'string' ? payload.id : path.basename(file, '.jsonl'),
        mtimeMs,
        requests,
        reply,
        files,
        transcript: file,
      });
      matched++;
    }
  }
  return sessions;
}

function parseAgyTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const num = Number(value);
    if (Number.isFinite(num)) return num > 1e12 ? num : num * 1000;
  }
  return 0;
}

// shortcut: agy format is undocumented and relay exec runs are not distinguishable, revisit if agy exposes a source flag
function readAgySessions(accounts: Account[], resolvedDir: string): Session[] {
  const targetUri = pathToFileURL(resolvedDir).href;
  const sessions: Session[] = [];
  for (const account of accounts) {
    if (account.provider !== 'agy') continue;
    const dbPath = path.join(account.dir, 'antigravity-cli', 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          'SELECT conversation_id, title, preview, workspace_uris, last_modified_time FROM conversation_summaries WHERE nesting_depth = 0',
        )
        .all() as {
        conversation_id?: unknown;
        title?: unknown;
        preview?: unknown;
        workspace_uris?: unknown;
        last_modified_time?: unknown;
      }[];
      for (const row of rows) {
        if (typeof row.conversation_id !== 'string' || !SAFE_ID.test(row.conversation_id) || typeof row.workspace_uris !== 'string') continue;
        let uris: unknown;
        try {
          uris = JSON.parse(row.workspace_uris);
        } catch {
          continue;
        }
        if (!Array.isArray(uris) || !uris.includes(targetUri)) continue;
        const summary = (typeof row.title === 'string' && row.title) || (typeof row.preview === 'string' && row.preview) || '';
        sessions.push({
          tool: 'agy',
          account: account.name,
          id: row.conversation_id,
          mtimeMs: parseAgyTime(row.last_modified_time),
          requests: [summary],
          reply: '',
          files: [],
          transcript: path.join(account.dir, 'antigravity-cli', 'conversations', `${row.conversation_id}.db`),
        });
      }
    } catch {
      continue;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return sessions;
}

export function recentSessions(cfg: Config, _env: NodeJS.ProcessEnv, dir: string, limit = 3): Session[] {
  const resolved = path.resolve(dir);
  const key = projectKey(resolved);
  const all = [
    ...readClaudeSessions(cfg.accounts, key, limit),
    ...readCodexSessions(cfg.accounts, resolved, limit),
    ...readAgySessions(cfg.accounts, resolved),
  ];
  return all.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function readMemoryIndex(memDir: string): string {
  const file = path.join(memDir, 'MEMORY.md');
  try {
    const raw = fs.readFileSync(file);
    if (!raw.length) return 'none yet';
    return raw.length > MEMORY_CAP ? raw.subarray(0, MEMORY_CAP).toString('utf8') : raw.toString('utf8');
  } catch {
    return 'none yet';
  }
}

export function renderContext(home: string, dir: string, sessions: Session[]): string {
  const mem = memoryDir(home, dir);
  const memory = readMemoryIndex(mem);
  const lines = [
    `# Project context: ${dir}`,
    '',
    '## Memory',
    `Path: ${mem}`,
    'Save durable project facts to this folder (one fact per file, with a one-line index entry in MEMORY.md).',
    '',
    '### MEMORY.md',
    memory,
    '',
    '## Recent sessions',
  ];
  if (!sessions.length) {
    lines.push('No earlier sessions found in this folder.');
    return lines.join('\n');
  }
  for (const s of sessions) {
    lines.push('');
    const when = new Date(s.mtimeMs);
    lines.push(`### ${s.tool}/${s.account} (${Number.isNaN(when.getTime()) ? 'unknown time' : when.toISOString()})`);
    const reqs = s.requests.slice(-3);
    if (reqs.length) {
      lines.push('Requests:');
      for (const r of reqs) lines.push(`- ${r.slice(0, REQUEST_CAP)}`);
    }
    if (s.reply) {
      lines.push('Last reply:');
      lines.push(s.reply.slice(0, REPLY_CAP));
    }
    if (s.files.length) {
      lines.push('Files:');
      for (const f of s.files) lines.push(`- ${f}`);
    }
    lines.push(`Transcript: ${s.transcript}`);
  }
  return lines.join('\n');
}
