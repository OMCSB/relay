process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forkParent, pickSession, readSteps, renderLog, transcriptTokens, type Step } from '../src/log.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));

const assistant = (input: number, output: number, read: number, write: number, id?: string) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      id,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
      },
    },
  });

function transcript(main: string[], agents: Record<string, string[]> = {}): string {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), main.join('\n') + '\n');
  fs.mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
  for (const [id, lines] of Object.entries(agents)) {
    fs.writeFileSync(path.join(dir, 's1', 'subagents', `agent-${id}.jsonl`), lines.join('\n') + '\n');
  }
  return path.join(dir, 's1.jsonl');
}

test('readSteps skips a partial last line and a missing file', () => {
  const home = tmp();
  assert.deepEqual(readSteps(home), []);
  fs.mkdirSync(path.join(home, 'log'));
  fs.writeFileSync(path.join(home, 'log', 'steps.jsonl'), '{"ts":"t","event":"tool"}\nnull\n{"foo":1}\n[1]\n{"event":5,"ts":"x"}\n{"event":"tool"}\n{"ts":"t","ev');
  assert.deepEqual(readSteps(home), [{ ts: 't', event: 'tool' }]);
});

test('pickSession prefers the given id, else the newest session', () => {
  const steps: Step[] = [
    { ts: '1', event: 'session', session: 's1' },
    { ts: '2', event: 'session', session: 's2' },
    { ts: '3', event: 'tool', session: 's1' },
  ];
  assert.equal(pickSession(steps, 's1'), 's1');
  assert.equal(pickSession(steps), 's2');
  assert.equal(pickSession([]), undefined);
});

test('transcriptTokens sums main and subagent usage', () => {
  const file = transcript(
    [assistant(10, 5, 100, 1), '{"type":"user","message":{"usage":{"input_tokens":999}}}', assistant(20, 5, 0, 0), '{"usa'],
    { a1: [assistant(7, 3, 0, 0)] },
  );
  const { main, agents } = transcriptTokens(file);
  assert.deepEqual(main, { input: 30, output: 10, cacheRead: 100, cacheWrite: 1 });
  assert.equal(agents.a1.output, 3);
});

test('transcriptTokens counts each message id once', () => {
  const file = transcript([assistant(2, 7, 50, 3, 'm1'), assistant(2, 7, 50, 3, 'm1'), assistant(1, 1, 0, 0, 'm2')]);
  assert.deepEqual(transcriptTokens(file).main, { input: 3, output: 8, cacheRead: 50, cacheWrite: 3 });
});

test('transcriptTokens counts non-numeric usage as 0', () => {
  const file = transcript([assistant(2, '12' as unknown as number, 5, 0), assistant(1, 4, 0, 0)]);
  assert.deepEqual(transcriptTokens(file).main, { input: 3, output: 4, cacheRead: 5, cacheWrite: 0 });
});

test('transcriptTokens tolerates a missing transcript', () => {
  const { main, agents } = transcriptTokens(path.join(tmp(), 'none.jsonl'));
  assert.equal(main, undefined);
  assert.deepEqual(agents, {});
});

test('renderLog shows agent, provider and outcome', () => {
  const base = { ts: '2026-12-30T08:40:00.000Z', event: 'tool', account: 'default', model: 'claude-opus-5-5' };
  const steps: Step[] = [
    { ...base, event: 'session', provider: 'claude', source: 'startup' },
    { ...base, provider: 'claude', tool: 'Read', outcome: 'ok' },
    { ...base, provider: 'codex', tool: 'Agent', outcome: 'ok', role: 'codex:codex-rescue', roleModel: 'sonnet' },
    { ...base, provider: 'agy', model: undefined, tool: 'mcp__agy-bridge__delegate', outcome: 'error' },
    { ...base, event: 'subagent-start', provider: 'claude', agentId: 'a1', agent: 'sdd-implementer\x1b[2J' },
  ];
  const out = renderLog(steps, { main: { input: 30, output: 10, cacheRead: 100, cacheWrite: 1 }, agents: {} });
  assert.deepEqual(out.split('\n'), [
    '08:40:00  default/claude  claude-opus-5-5  main  session startup',
    '08:40:00  default/claude  claude-opus-5-5  main  Read',
    '08:40:00  default/codex  claude-opus-5-5  main  Agent -> codex:codex-rescue (sonnet)',
    '08:40:00  default/agy  -  main  mcp__agy-bridge__delegate error',
    '08:40:00  default/claude  claude-opus-5-5  sdd-implementer[2J  subagent start',
    '',
    'main: 30 in / 10 out / 100 cached',
    'sdd-implementer[2J: n/a',
  ]);
  assert.doesNotMatch(renderLog(steps, undefined), / cached|n\/a/);
});

test('pickSession falls back to the newest step with a session', () => {
  const steps: Step[] = [
    { ts: '1', event: 'tool', session: 's1' },
    { ts: '2', event: 'tool', session: 's2' },
    { ts: '3', event: 'tool' },
  ];
  assert.equal(pickSession(steps), 's2');
  assert.equal(pickSession([{ ts: '1', event: 'tool' }]), undefined);
});

test('renderLog keeps an agent label over a later step without one', () => {
  const base = { ts: '2026-12-30T08:40:00.000Z', agentId: 'a1' };
  const steps: Step[] = [
    { ...base, event: 'subagent-start', agent: 'Explore' },
    { ...base, event: 'subagent-stop' },
  ];
  assert.match(renderLog(steps, { agents: {} }), /^Explore: n\/a$/m);
});

test('renderLog shows - for a tool step without a tool name', () => {
  const out = renderLog([{ ts: '2026-12-30T08:40:00.000Z', event: 'tool' }], undefined);
  assert.equal(out, '08:40:00  -/-  -  main  -');
});

test('renderLog shows --:--:-- for an unparseable time', () => {
  assert.match(renderLog([{ ts: 'junk', event: 'session' }], undefined), /^--:--:--  /);
});

test('renderLog fills gaps in takeover steps and shows the limit error', () => {
  const ts = '2026-12-30T08:40:00.000Z';
  const out = renderLog(
    [{ ts, event: 'takeover' }, { ts, event: 'limit', error: 'rate_limit' }, { ts, event: 'limit' }],
    undefined,
  );
  assert.deepEqual(out.split('\n').map((line) => line.split('  main  ')[1]), [
    'takeover - -> - (-)',
    'limit rate_limit',
    'limit',
  ]);
});

test('forkParent reads the first valid forkedFrom session id', () => {
  const line = (sessionId: string) => JSON.stringify({ type: 'user', forkedFrom: { sessionId, messageUuid: 'u' } });
  const mention = JSON.stringify({ type: 'user', message: { content: '"forkedFrom"' } });
  assert.equal(forkParent(transcript([mention, '{"forkedFrom":', line('../x'), line('p1'), line('p2')])), 'p1');
  assert.equal(forkParent(transcript([assistant(1, 1, 0, 0)])), undefined);
  assert.equal(forkParent(path.join(tmp(), 'missing.jsonl')), undefined);
});
