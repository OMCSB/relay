import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountName, buildEntry, providerFor } from '../plugin/hooks/log-step.mjs';

const HOME = '/home/u';
const now = new Date('2026-12-30T10:00:00.000Z');
const entry = (input: object): any => buildEntry(input, { HOME }, now);

test('builds a session entry', () => {
  const input = {
    hook_event_name: 'SessionStart',
    session_id: 's1',
    model: 'claude-opus-5-5',
    transcript_path: '/t.jsonl',
    source: 'startup',
  };
  assert.deepEqual(buildEntry(input, { CLAUDE_CONFIG_DIR: `${HOME}/.claude-devtech`, HOME }, now), {
    ts: now.toISOString(),
    event: 'session',
    session: 's1',
    account: 'devtech',
    provider: 'claude',
    model: 'claude-opus-5-5',
    transcript: '/t.jsonl',
    source: 'startup',
  });
});

test('accountName maps unset and ~/.claude to default', () => {
  assert.equal(accountName({ HOME }), 'default');
  assert.equal(accountName({ HOME, CLAUDE_CONFIG_DIR: `${HOME}/.claude` }), 'default');
  assert.equal(accountName({ HOME, CLAUDE_CONFIG_DIR: `${HOME}/.claude/` }), 'default');
  assert.equal(accountName({ HOME, CLAUDE_CONFIG_DIR: '/' }), 'default');
});

test('tool entry records outcome and never the tool input', () => {
  const e = entry({
    hook_event_name: 'PostToolUse',
    session_id: 's1',
    tool_name: 'Bash',
    tool_use_id: 'u1',
    duration_ms: 12,
    tool_input: { command: 'echo SECRET-123', description: 'SECRET-123' },
    tool_response: { stdout: 'SECRET-123' },
  });
  assert.equal(e.tool, 'Bash');
  assert.equal(e.toolUseId, 'u1');
  assert.equal(e.durationMs, 12);
  assert.equal(e.outcome, 'ok');
  assert.ok(!JSON.stringify(e).includes('SECRET-123'));
});

test('failure entry marks error and interrupted', () => {
  const input = { hook_event_name: 'PostToolUseFailure', session_id: 's1', tool_name: 'Bash', error: 'SECRET-123' };
  assert.equal(entry(input).outcome, 'error');
  assert.equal(entry({ ...input, is_interrupt: true }).outcome, 'interrupted');
  assert.ok(!JSON.stringify(entry(input)).includes('SECRET-123'));
});

test('Agent entry records role, model and a truncated description', () => {
  const e = entry({
    hook_event_name: 'PostToolUse',
    session_id: 's1',
    tool_name: 'Agent',
    tool_input: { subagent_type: 'reviewer', model: 'sonnet', description: 'd'.repeat(500), prompt: 'SECRET-123' },
  });
  assert.equal(e.role, 'reviewer');
  assert.equal(e.roleModel, 'sonnet');
  assert.equal(e.description, 'd'.repeat(200));
  assert.ok(!JSON.stringify(e).includes('SECRET-123'));
});

test('subagent events carry only common fields', () => {
  for (const [name, event] of [['SubagentStart', 'subagent-start'], ['SubagentStop', 'subagent-stop']]) {
    assert.deepEqual(entry({ hook_event_name: name, session_id: 's1', agent_id: 'a1', agent_type: 'Explore', cwd: '/x' }), {
      ts: now.toISOString(),
      event,
      session: 's1',
      account: 'default',
      provider: 'claude',
      agentId: 'a1',
      agent: 'Explore',
    });
  }
});

test('StopFailure becomes a limit entry without details', () => {
  const e = entry({
    hook_event_name: 'StopFailure',
    session_id: 's1',
    error: 'rate_limit',
    error_details: 'SECRET',
    last_assistant_message: 'SECRET',
  });
  assert.equal(e.event, 'limit');
  assert.equal(e.error, 'rate_limit');
  assert.ok(!JSON.stringify(e).includes('SECRET'));
});

test('providerFor detects agy-bridge and codex', () => {
  assert.equal(providerFor({ tool_name: 'mcp__agy-bridge__delegate' }), 'agy');
  assert.equal(providerFor({ tool_name: 'Agent', tool_input: { subagent_type: 'codex:codex-rescue' } }), 'codex');
  assert.equal(providerFor({ tool_name: 'Skill', tool_input: { skill: 'codex:rescue' } }), 'codex');
  assert.equal(providerFor({ tool_name: 'Read' }), 'claude');
});

test('missing optional fields are omitted', () => {
  const e = entry({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read' });
  assert.deepEqual(Object.keys(e), ['ts', 'event', 'session', 'account', 'provider', 'tool', 'outcome']);
});

test('unknown event gives null', () => {
  assert.equal(entry({ hook_event_name: 'Stop', session_id: 's1' }), null);
  assert.equal(entry({ hook_event_name: 'toString' }), null);
});

test('running the script appends one line and exits 0', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const script = path.join(import.meta.dirname, '../plugin/hooks/log-step.mjs');
  const run = (home: string, input: string) => {
    const r = spawnSync(process.execPath, [script], { input, env: { RELAY_HOME: home, HOME: tmp }, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  };
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' });

  run(tmp, input);
  const lines = fs.readFileSync(path.join(tmp, 'log/steps.jsonl'), 'utf8').split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).session, 's1');

  const missing = path.join(tmp, 'missing');
  run(missing, input);
  assert.ok(!fs.existsSync(missing));

  run(tmp, 'not json');
  run(tmp, 'null');
});
