import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Step } from '../src/log.ts';
import { findSession, handoverPath, takeoverDue } from '../src/takeover.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const now = 1_800_000_000;
const text = "You've hit your 5-hour limit · resets 12pm (Asia/Kuala_Lumpur)";
const limitLine = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  apiError: 'usage_limit_reached',
  error: 'rate_limit',
  message: { content: [{ type: 'text', text }] },
});
const userLine = JSON.stringify({ type: 'user', message: { content: 'hi' } });

function session(home: string, lines: string[] = [userLine]): Step {
  const transcript = path.join(home, 's1.jsonl');
  fs.writeFileSync(transcript, lines.join('\n') + '\n');
  return { ts: new Date(now * 1000).toISOString(), event: 'session', session: 's1', account: 'a', transcript };
}

test('a normal session is not due', () => {
  const home = tmp();
  const s = session(home);
  const usage = { id: 'claude:a', short: { pct: 97, resetsAt: now + 60 }, at: now };
  assert.equal(takeoverDue(home, [s], s, usage, now), undefined);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('a handover note is due, ahead of a limit', () => {
  const home = tmp();
  const s = session(home, [limitLine]);
  assert.equal(handoverPath(home, 's1'), path.join(home, 'handovers', 's1.md'));
  fs.mkdirSync(path.join(home, 'handovers'));
  fs.writeFileSync(handoverPath(home, 's1'), 'note');
  assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'handover', detail: 'handover note written' });
});

test('a limit step for the session is due', () => {
  const home = tmp();
  const s = session(home);
  const limit: Step = { ts: s.ts, event: 'limit', session: 's1', account: 'a', error: 'rate_limit' };
  assert.deepEqual(takeoverDue(home, [s, limit], s, undefined, now), { reason: 'limit', detail: 'rate_limit' });
  assert.equal(takeoverDue(home, [s, { ...limit, session: 's2' }], s, undefined, now), undefined);
});

const meta = JSON.stringify({ type: 'system', content: 'x'.repeat(100) });
const assistantLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });

test('limit error followed by 300 metadata lines is due', () => {
  const home = tmp();
  const big = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(300 * 1024) });
  const s = session(home, [userLine, limitLine, ...Array(150).fill(meta), big, ...Array(150).fill(meta), '{"partial']);
  assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'limit', detail: text });
});

test('limit error followed by a later user turn is not due', () => {
  const home = tmp();
  const s = session(home, [limitLine, userLine, meta]);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('limit error followed by a later assistant turn is not due', () => {
  const home = tmp();
  const s = session(home, [limitLine, assistantLine, meta]);
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
});

test('a limit line without a text block is still due', () => {
  const home = tmp();
  for (const content of [undefined, 'limit', []]) {
    const line = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, apiError: 'usage_limit_reached', message: { content } });
    const s = session(home, [line]);
    assert.deepEqual(takeoverDue(home, [s], s, undefined, now), { reason: 'limit', detail: 'usage limit' });
  }
});

test('a missing transcript does not throw', () => {
  const home = tmp();
  const s = { ...session(home), transcript: path.join(home, 'none.jsonl') };
  assert.equal(takeoverDue(home, [s], s, undefined, now), undefined);
  assert.equal(takeoverDue(home, [s], { ...s, transcript: undefined }, undefined, now), undefined);
});

test('fresh usage at 98% or more is due; stale or reset usage is not', () => {
  const home = tmp();
  const s = session(home);
  const window = { pct: 98.4, resetsAt: now + 60 };
  const due = (usage: Parameters<typeof takeoverDue>[3]) => takeoverDue(home, [s], s, usage, now);
  assert.deepEqual(due({ id: 'claude:a', short: window, at: now - 599 }), { reason: 'limit', detail: '5h at 98%' });
  assert.deepEqual(due({ id: 'claude:a', long: window, at: now }), { reason: 'limit', detail: '7d at 98%' });
  assert.equal(due({ id: 'claude:a', short: window, at: now - 700 }), undefined);
  assert.equal(due({ id: 'claude:a', short: window }), undefined);
  assert.equal(due({ id: 'claude:a', short: { pct: 100, resetsAt: now }, at: now }), undefined);
  assert.equal(due({ id: 'claude:a', long: { pct: 100, resetsAt: now - 1 }, at: now }), undefined);
});

test('findSession picks the newest session of the account since the start', () => {
  const at = (s: number, session: string, account = 'a', event = 'session'): Step => ({
    ts: new Date(s * 1000).toISOString(),
    event,
    session,
    account,
  });
  const steps = [at(5, 'old'), at(10, 's1'), at(11, 's2'), at(12, 'other', 'b'), at(13, 't', 'a', 'tool')];
  assert.equal(findSession(steps, 'a', 10_000)?.session, 's2');
  assert.equal(findSession(steps, 'a', 12_000), undefined);
});
