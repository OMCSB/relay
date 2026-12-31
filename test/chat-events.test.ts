import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowRule, cancelRunning, initialState, reduce } from '../src/chat/events.ts';
import type { ChatState } from '../src/chat/events.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SETTINGS_PATH = '/home/u/.claude/settings.json';

function loadFixture(name: string): unknown[] {
  const raw = readFileSync(join(here, 'fixtures', 'chat', `${name}.jsonl`), 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function foldFixture(name: string): { state: ChatState; events: unknown[] } {
  const events = loadFixture(name);
  let state = initialState();
  events.forEach((event, index) => {
    state = reduce(state, event, (index + 1) * 100, SETTINGS_PATH);
  });
  return { state, events };
}

test('basic fixture reduces init, tool call, text reply, and result', () => {
  const { state } = foldFixture('basic');
  assert.equal(state.status, 'ready');
  assert.equal(state.sessionId, '11111111-1111-1111-1111-111111111111');
  assert.equal(state.model, 'claude-haiku-5-5');

  const toolRows = Object.values(state.tools);
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].name, 'Bash');
  assert.equal(toolRows[0].state, 'done');
  assert.equal(toolRows[0].summary, 'echo hi');
  assert.equal(toolRows[0].output, 'hi');

  const textItems = state.items.filter((item) => item.kind === 'text');
  assert.equal(textItems.at(-1)?.text, '`echo hi` printed `hi`.\n\nDONE');
});

test('subagent fixture tracks agent and attaches parent_tool_use_id to child tools', () => {
  const events = loadFixture('subagent');
  let state = initialState();
  let sawAsyncLaunch = false;
  events.forEach((event, index) => {
    state = reduce(state, event, (index + 1) * 100, SETTINGS_PATH);
    if (
      event !== null &&
      typeof event === 'object' &&
      'type' in event &&
      event.type === 'user' &&
      'tool_use_result' in event &&
      event.tool_use_result !== null &&
      typeof event.tool_use_result === 'object' &&
      'isAsync' in event.tool_use_result &&
      event.tool_use_result.isAsync === true
    ) {
      assert.equal(state.agents.length, 1);
      assert.equal(state.agents[0].state, 'running');
      sawAsyncLaunch = true;
    }
  });
  assert.ok(sawAsyncLaunch, 'expected an async subagent launch tool_result in subagent fixture');
  assert.equal(state.status, 'ready');
  assert.equal(state.agents.length, 1);
  assert.equal(state.agents[0].role, 'general-purpose');
  assert.equal(state.agents[0].state, 'done');

  const childToolIds = new Set<string>();
  for (const event of events) {
    if (
      event !== null &&
      typeof event === 'object' &&
      'type' in event &&
      event.type === 'assistant' &&
      'parent_tool_use_id' in event &&
      typeof event.parent_tool_use_id === 'string' &&
      'message' in event &&
      event.message !== null &&
      typeof event.message === 'object' &&
      'content' in event.message &&
      Array.isArray(event.message.content)
    ) {
      for (const block of event.message.content) {
        if (
          block !== null &&
          typeof block === 'object' &&
          'type' in block &&
          block.type === 'tool_use' &&
          'id' in block &&
          typeof block.id === 'string'
        ) {
          childToolIds.add(block.id);
        }
      }
    }
  }

  assert.ok(childToolIds.size > 0);
  for (const id of childToolIds) {
    assert.equal(state.tools[id]?.parent, state.agents[0].id);
  }
});

test('denied fixture marks tool denied, records denial rule, and emits notice', () => {
  const { state } = foldFixture('denied');
  assert.equal(state.status, 'ready');

  const toolRows = Object.values(state.tools);
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].name, 'Bash');
  assert.equal(toolRows[0].state, 'denied');

  assert.deepEqual(state.denials[0], { tool: 'Bash', rule: 'Bash(touch x)' });

  const notice = state.items.find((item) => item.kind === 'notice');
  assert.ok(notice);
  assert.ok(notice.text.includes('Bash(touch x)'));
  assert.ok(notice.text.includes(SETTINGS_PATH));
});

test('allowRule formats Bash commands and returns bare name for other tools', () => {
  assert.equal(allowRule('Bash', { command: 'npm install p-retry' }), 'Bash(npm install p-retry)');
  assert.equal(allowRule('Edit', { file_path: 'a' }), 'Edit');
  assert.equal(allowRule('Bash', null), 'Bash');
});

test('garbage and unknown events only update lastEventMs', () => {
  const base = initialState();
  assert.deepEqual(reduce(base, 'not an object', 0, SETTINGS_PATH), { ...base, lastEventMs: 0 });
  assert.deepEqual(reduce(base, { type: 'unknown' }, 0, SETTINGS_PATH), { ...base, lastEventMs: 0 });
  assert.deepEqual(reduce(base, null, 42, SETTINGS_PATH), { ...base, lastEventMs: 42 });
});

test('assistant text events with different message ids and a result between them produce separate items', () => {
  let state = initialState();
  state = reduce(
    state,
    {
      type: 'assistant',
      message: { id: 'msg_1', content: [{ type: 'text', text: 'DONE.' }] },
    },
    100,
    SETTINGS_PATH,
  );
  state = reduce(state, { type: 'result' }, 200, SETTINGS_PATH);
  state = reduce(
    state,
    {
      type: 'assistant',
      message: { id: 'msg_2', content: [{ type: 'text', text: 'The subagent ran.' }] },
    },
    300,
    SETTINGS_PATH,
  );

  const textItems = state.items.filter((item) => item.kind === 'text');
  assert.equal(textItems.length, 2);
  assert.equal(textItems[0].text, 'DONE.');
  assert.equal(textItems[1].text, 'The subagent ran.');
});

test('denied Bash command with wildcard or shell operator omits copyable rule and collapses newlines', () => {
  for (const cmd of ['rm *.log', 'echo a && echo b', 'ls | cat', 'echo $(id)', 'echo `id`', 'ls > out', 'cat < in', 'a; b', 'a || b']) {
    let state = initialState();
    state = reduce(
      state,
      {
        type: 'result',
        permission_denials: [
          {
            tool_name: 'Bash',
            tool_use_id: 'toolu_wild',
            tool_input: { command: cmd },
          },
        ],
      },
      100,
      SETTINGS_PATH,
    );

    assert.deepEqual(state.denials[0], { tool: 'Bash', rule: `Bash(${cmd})` });
    const notice = state.items.find((item) => item.kind === 'notice');
    assert.ok(notice);
    assert.equal(notice.text, `denied: ${cmd} — add a matching allow rule in ${SETTINGS_PATH}`);
    assert.equal(notice.text.includes('matches as a pattern'), false);
    assert.equal(notice.text.includes('allow with'), false);
  }

  // Command with newline omits copyable rule and collapses newlines for display
  let state = initialState();
  state = reduce(
    state,
    {
      type: 'assistant',
      message: {
        id: 'm_nl',
        content: [{ type: 'tool_use', id: 't_nl', name: 'Bash', input: { command: 'echo\nhi' } }],
      },
    },
    100,
    SETTINGS_PATH,
  );
  assert.equal(state.tools.t_nl.summary, 'echo hi');
  state = reduce(
    state,
    {
      type: 'result',
      permission_denials: [
        { tool_name: 'Bash', tool_use_id: 't_nl', tool_input: { command: 'echo\nhi' } },
      ],
    },
    200,
    SETTINGS_PATH,
  );
  const notice = state.items.find((item) => item.kind === 'notice');
  assert.ok(notice);
  assert.equal(notice.text, `denied: echo hi — add a matching allow rule in ${SETTINGS_PATH}`);
  assert.equal(notice.text.includes('allow with'), false);
  assert.equal(notice.text.includes('\n'), false);
  assert.equal(notice.text.includes('\r'), false);
});

test('status is not clobbered by repeated init or assistant events while stopping', () => {
  const working: ChatState = { ...initialState(), status: 'working' };
  const afterInit = reduce(
    working,
    { type: 'system', subtype: 'init', session_id: 's1', model: 'm1' },
    100,
    SETTINGS_PATH,
  );
  assert.equal(afterInit.status, 'working');

  const stopping: ChatState = { ...initialState(), status: 'stopping' };
  const afterAssistant = reduce(
    stopping,
    {
      type: 'assistant',
      message: { id: 'msg_stop', content: [{ type: 'text', text: 'still going' }] },
    },
    200,
    SETTINGS_PATH,
  );
  assert.equal(afterAssistant.status, 'stopping');

  const afterResult = reduce(afterAssistant, { type: 'result' }, 300, SETTINGS_PATH);
  assert.equal(afterResult.status, 'stopping');
});

test('cancelRunning marks running tools and agents cancelled with endedMs without touching finished rows', () => {
  const base: ChatState = {
    ...initialState(),
    status: 'working',
    tools: {
      t1: { id: 't1', name: 'Bash', summary: 'sleep 10', state: 'running', output: '', startedMs: 10 },
      t2: { id: 't2', name: 'Read', summary: 'a.ts', state: 'done', output: 'ok', startedMs: 5, endedMs: 8 },
    },
    agents: [
      { id: 'a1', role: 'scout', description: 'scan', state: 'running', startedMs: 10, lastAction: '' },
      { id: 'a2', role: 'impl', description: 'edit', state: 'failed', startedMs: 1, endedMs: 4, lastAction: '' },
    ],
  };
  const next = cancelRunning(base, 500);
  assert.equal(next.tools.t1.state, 'cancelled');
  assert.equal(next.tools.t1.endedMs, 500);
  assert.equal(next.tools.t2.state, 'done');
  assert.equal(next.tools.t2.endedMs, 8);
  assert.equal(next.agents[0].state, 'cancelled');
  assert.equal(next.agents[0].endedMs, 500);
  assert.equal(next.agents[1].state, 'failed');
  assert.equal(next.agents[1].endedMs, 4);
  assert.equal(base.tools.t1.state, 'running');
  assert.equal(base.agents[0].state, 'running');
});

test('stream_event text deltas accumulate and final assistant message replaces without duplication', () => {
  let state = initialState();
  state = reduce(
    state,
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_s1' } } },
    100,
    SETTINGS_PATH,
  );
  state = reduce(
    state,
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } },
    },
    110,
    SETTINGS_PATH,
  );
  state = reduce(
    state,
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
    },
    120,
    SETTINGS_PATH,
  );
  let textItems = state.items.filter((item) => item.kind === 'text');
  assert.equal(textItems.length, 1);
  assert.equal(textItems[0].text, 'Hello');

  state = reduce(
    state,
    {
      type: 'assistant',
      message: { id: 'msg_s1', content: [{ type: 'text', text: 'Hello' }] },
    },
    130,
    SETTINGS_PATH,
  );
  textItems = state.items.filter((item) => item.kind === 'text');
  assert.equal(textItems.length, 1);
  assert.equal(textItems[0].text, 'Hello');
});

test('tool output over 64 KiB retains only the last 64 KiB', () => {
  let state = initialState();
  state = reduce(
    state,
    {
      type: 'assistant',
      message: {
        id: 'm_big',
        content: [{ type: 'tool_use', id: 't_big', name: 'Bash', input: { command: 'cat huge' } }],
      },
    },
    100,
    SETTINGS_PATH,
  );
  const big = 'A'.repeat(200 * 1024 - 4) + 'TAIL';
  state = reduce(
    state,
    {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't_big', content: big, is_error: false }],
      },
    },
    200,
    SETTINGS_PATH,
  );
  const kept = state.tools.t_big.output;
  assert.equal(Buffer.byteLength(kept, 'utf8'), 64 * 1024);
  assert.ok(kept.endsWith('TAIL'));
});
