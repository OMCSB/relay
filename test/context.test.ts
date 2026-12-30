import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Config } from '../src/config.ts';
import { linkMemory, memoryDir, projectKey, recentSessions, renderContext } from '../src/context.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-ctx-'));
  const env = { HOME: path.join(tmp, 'home'), RELAY_HOME: path.join(tmp, 'relay') };
  const dir = path.join(tmp, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const write = (file: string, text: string, mtimeMs?: number) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (mtimeMs !== undefined) {
      const t = new Date(mtimeMs);
      fs.utimesSync(file, t, t);
    }
  };
  return { tmp, env, home: env.RELAY_HOME, dir, write };
}

test('projectKey matches Claude Code encoding', () => {
  assert.equal(projectKey('/Users/x/.claude'), '-Users-x--claude');
  assert.equal(projectKey('/tmp/my_app.v2'), '-tmp-my-app-v2');
});

test('linkMemory handles linked, ok, moved, and conflict cases', () => {
  const { env, home, dir, write } = setup();
  const key = projectKey(dir);
  const mem = memoryDir(home, dir);
  const target = path.join(env.HOME, '.claude', 'projects', key, 'memory');

  // linked (target missing)
  assert.equal(linkMemory(env, home, dir), 'linked');
  assert.equal(fs.readlinkSync(target), mem);
  assert.equal(fs.statSync(mem).isDirectory(), true);

  // ok (already linked)
  assert.equal(linkMemory(env, home, dir), 'ok');

  // moved (target real dir, mem missing)
  const s2 = setup();
  const mem2 = memoryDir(s2.home, s2.dir);
  const target2 = path.join(s2.env.HOME, '.claude', 'projects', projectKey(s2.dir), 'memory');
  s2.write(path.join(target2, 'fact.md'), 'keep me\n');
  assert.equal(linkMemory(s2.env, s2.home, s2.dir), 'moved');
  assert.equal(fs.readlinkSync(target2), mem2);
  assert.equal(fs.readFileSync(path.join(mem2, 'fact.md'), 'utf8'), 'keep me\n');

  // conflict (both target real dir and mem exist)
  const s3 = setup();
  const mem3 = memoryDir(s3.home, s3.dir);
  const target3 = path.join(s3.env.HOME, '.claude', 'projects', projectKey(s3.dir), 'memory');
  s3.write(path.join(target3, 'a.md'), 'a\n');
  s3.write(path.join(mem3, 'b.md'), 'b\n');
  assert.equal(linkMemory(s3.env, s3.home, s3.dir), 'conflict');
  assert.equal(fs.lstatSync(target3).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(target3, 'a.md'), 'utf8'), 'a\n');
  assert.equal(fs.readFileSync(path.join(mem3, 'b.md'), 'utf8'), 'b\n');
});

test('recentSessions reads claude, codex, and agy, skips codex exec, and dedupes symlinked claude projects', () => {
  const { env, dir, write } = setup();
  const key = projectKey(dir);
  const claudeDir = path.join(env.HOME, '.claude');
  const claudeWorkDir = path.join(env.HOME, '.claude-work');
  const codexDir = path.join(env.HOME, '.codex');
  const agyDir = path.join(env.HOME, '.gemini');

  // Claude transcript + symlinked second account
  const cFile = path.join(claudeDir, 'projects', key, 'c1.jsonl');
  write(
    cFile,
    [
      JSON.stringify({ type: 'user', message: { content: 'build it' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'built it' },
            { type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.ts' } },
          ],
        },
      }),
    ].join('\n') + '\n',
    1_700_000_003_000,
  );
  fs.mkdirSync(claudeWorkDir, { recursive: true });
  fs.symlinkSync(path.join(claudeDir, 'projects'), path.join(claudeWorkDir, 'projects'));

  // Codex matching session + exec session (skipped) + other cwd (skipped)
  const codexOk = path.join(codexDir, 'sessions', '2026', '12', 'rollout-1.jsonl');
  write(
    codexOk,
    [
      JSON.stringify({ type: 'session_meta', payload: { cwd: dir, source: 'cli', id: 'cx1' } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<system>ignore</system>' },
            { type: 'input_text', text: 'fix tests' },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixed tests' }] },
      }),
    ].join('\n') + '\n',
    1_700_000_002_000,
  );
  const codexExec = path.join(codexDir, 'sessions', '2026', '12', 'rollout-exec.jsonl');
  write(
    codexExec,
    JSON.stringify({ type: 'session_meta', payload: { cwd: dir, source: 'exec', id: 'cx-exec' } }) + '\n',
    1_700_000_009_000,
  );
  const codexOther = path.join(codexDir, 'sessions', '2026', '12', 'rollout-other.jsonl');
  write(
    codexOther,
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/elsewhere', source: 'cli', id: 'cx-other' } }) + '\n',
    1_700_000_008_000,
  );

  // Agy sqlite DB
  const dbPath = path.join(agyDir, 'antigravity-cli', 'conversation_summaries.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time INTEGER, nesting_depth INTEGER)',
  );
  const insert = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, nesting_depth) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insert.run('agy-1', 'Refactor router', 'fallback preview', JSON.stringify([pathToFileURL(dir).href]), 1_700_000_001_000, 0);
  insert.run('agy-nested', 'Nested', 'p', JSON.stringify([pathToFileURL(dir).href]), 1_700_000_005_000, 1);
  insert.run('agy-other', 'Other', 'p', JSON.stringify([pathToFileURL('/elsewhere').href]), 1_700_000_006_000, 0);
  db.close();

  const cfg: Config = {
    accounts: [
      { provider: 'claude', name: 'default', dir: claudeDir },
      { provider: 'claude', name: 'work', dir: claudeWorkDir },
      { provider: 'codex', name: 'default', dir: codexDir },
      { provider: 'agy', name: 'default', dir: agyDir },
    ],
    warnPercent: 90,
    shareProjects: false,
  };

  const sessions = recentSessions(cfg, env, dir, 5);
  assert.deepEqual(
    sessions.map((s) => `${s.tool}/${s.id}`),
    ['claude/c1', 'codex/cx1', 'agy/agy-1'],
  );
  assert.deepEqual(sessions[0].requests, ['build it']);
  assert.equal(sessions[0].reply, 'built it');
  assert.deepEqual(sessions[0].files, ['src/a.ts']);
  assert.deepEqual(sessions[1].requests, ['fix tests']);
  assert.equal(sessions[1].reply, 'fixed tests');
  assert.deepEqual(sessions[1].files, []);
  assert.deepEqual(sessions[2].requests, ['Refactor router']);
  assert.equal(sessions[2].reply, '');
  assert.equal(sessions[2].transcript, path.join(agyDir, 'antigravity-cli', 'conversations', 'agy-1.db'));
});

test('renderContext caps MEMORY.md, requests, and reply, and handles empty sessions', () => {
  const { home, dir, write } = setup();
  const empty = renderContext(home, dir, []);
  assert.match(empty, new RegExp(`# Project context: ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(empty, /none yet/);
  assert.match(empty, /No earlier sessions/);

  const memFile = path.join(memoryDir(home, dir), 'MEMORY.md');
  write(memFile, 'M'.repeat(10_000));
  const rendered = renderContext(home, dir, [
    {
      tool: 'claude',
      account: 'default',
      id: 's1',
      mtimeMs: Date.parse('2026-12-30T10:00:00.000Z'),
      requests: ['r1', 'r2', 'r3', 'A'.repeat(400)],
      reply: 'R'.repeat(1500),
      files: ['src/index.ts'],
      transcript: '/tmp/s1.jsonl',
    },
  ]);
  assert.ok(!rendered.includes('M'.repeat(8193)));
  assert.ok(rendered.includes('M'.repeat(8192)));
  assert.ok(!rendered.includes('- r1'));
  assert.ok(rendered.includes('- r2'));
  assert.ok(rendered.includes('- ' + 'A'.repeat(300)));
  assert.ok(!rendered.includes('A'.repeat(301)));
  assert.ok(rendered.includes('R'.repeat(1000)));
  assert.ok(!rendered.includes('R'.repeat(1001)));
  assert.ok(rendered.includes('/tmp/s1.jsonl'));
});

test('recentSessions skips empty claude sessions without losing a slot', () => {
  const { env, dir, write } = setup();
  const projects = path.join(env.HOME, '.claude', 'projects', projectKey(dir));
  write(path.join(projects, 'old.jsonl'), JSON.stringify({ type: 'user', message: { content: 'real work' } }) + '\n', 1_000_000);
  write(path.join(projects, 'empty.jsonl'), JSON.stringify({ type: 'system' }) + '\n', 2_000_000);
  const cfg: Config = { accounts: [{ provider: 'claude', name: 'default', dir: path.join(env.HOME, '.claude') }], warnPercent: 80, shareProjects: true };
  assert.deepEqual(recentSessions(cfg, env, dir, 1).map((s) => s.id), ['old']);
});

test('recentSessions skips codex rollouts that hold only metadata', () => {
  const { env, dir, write } = setup();
  const sessions = path.join(env.HOME, '.codex', 'sessions');
  const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: dir, source: 'cli', id: 'x' } });
  const msg = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'real' }] } });
  write(path.join(sessions, 'rollout-old.jsonl'), `${meta}\n${msg}\n`, 1_000_000);
  write(path.join(sessions, 'rollout-new.jsonl'), `${meta}\n`, 2_000_000);
  const cfg: Config = { accounts: [{ provider: 'codex', name: 'default', dir: path.join(env.HOME, '.codex') }], warnPercent: 80, shareProjects: true };
  assert.deepEqual(recentSessions(cfg, env, dir, 1).map((s) => s.transcript.endsWith('rollout-old.jsonl')), [true]);
});
