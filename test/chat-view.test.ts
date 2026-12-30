import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { render } from 'ink-testing-library';
import React from 'react';
import { empty } from '../src/chat/editor.ts';
import type { Draft } from '../src/chat/editor.ts';
import { initialState } from '../src/chat/events.ts';
import type { ChatState } from '../src/chat/events.ts';
import { View, glyphs, wrapLine } from '../src/chat/view.ts';
import type { ViewProps } from '../src/chat/view.ts';

const h = React.createElement;

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function makeProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    state: initialState(),
    draft: empty,
    account: 'claude/default',
    folder: '~/Github/relay',
    usage: '5h 61%',
    width: 120,
    height: 30,
    focus: 'input',
    expanded: new Set<string>(),
    following: true,
    newLines: 0,
    nowMs: 1000,
    env: {},
    ...overrides,
  };
}

function renderView(overrides: Partial<ViewProps> = {}): { raw: string; plain: string } {
  const { lastFrame, unmount } = render(h(View, makeProps(overrides)));
  const raw = lastFrame() ?? '';
  unmount();
  return { raw, plain: stripAnsi(raw) };
}

test('empty state shows prompt guidance and undo warning', () => {
  const { plain } = renderView();
  assert.match(plain, /Type a task and press Enter/);
  assert.match(plain, /Edits and commands cannot be undone from here\./);
  assert.match(plain, /claude\/default/);
  assert.match(plain, /~\/Github\/relay/);
});

test('width 120 shows AGENTS panel, width 100 shows summary row', () => {
  const state: ChatState = {
    ...initialState(),
    status: 'working',
    agents: [
      {
        id: 'a1',
        role: 'implementer',
        description: 'add retry',
        state: 'running',
        startedMs: 0,
        lastAction: 'Edit src/usage.ts',
      },
    ],
  };

  const wide = renderView({ state, width: 120, nowMs: 72_000 });
  assert.match(wide.plain, /AGENTS\s+1 running/);
  assert.match(wide.plain, /implementer/);
  assert.match(wide.plain, /01:12/);

  const narrow = renderView({ state, width: 100, nowMs: 72_000 });
  assert.doesNotMatch(narrow.plain, /AGENTS/);
  assert.match(narrow.plain, /1 agent: implementer 01:12/);

  const twoAgents: ChatState = {
    ...state,
    agents: [
      ...state.agents,
      {
        id: 'a2',
        role: 'scout',
        description: 'read files',
        state: 'running',
        startedMs: 64_000,
        lastAction: '',
      },
    ],
  };
  const narrowTwo = renderView({ state: twoAgents, width: 100, nowMs: 72_000 });
  assert.match(narrowTwo.plain, /2 agents:/);
});

test('width 59 or height 15 shows terminal too small', () => {
  assert.equal(renderView({ width: 59, height: 30 }).plain.trim(), 'terminal too small');
  assert.equal(renderView({ width: 120, height: 15 }).plain.trim(), 'terminal too small');
});

test('failed tool row shows failure glyph and last 5 output lines; ASCII uses x', () => {
  const lines = Array.from({ length: 8 }, (_, i) => `err-line-${i + 1}`);
  const state: ChatState = {
    ...initialState(),
    status: 'ready',
    items: [{ kind: 'tool', id: 't1' }],
    tools: {
      t1: {
        id: 't1',
        name: 'Bash',
        summary: 'npm test',
        state: 'failed',
        output: lines.join('\n'),
        startedMs: 0,
        endedMs: 1200,
      },
    },
  };

  const uni = renderView({ state, env: {} });
  assert.match(uni.plain, /✗/);
  for (let i = 4; i <= 8; i++) {
    assert.match(uni.plain, new RegExp(`err-line-${i}`));
  }
  assert.doesNotMatch(uni.plain, /err-line-3/);

  const asc = renderView({ state, env: { RELAY_ASCII: '1' } });
  assert.match(asc.plain, /\bx\b/);
  assert.doesNotMatch(asc.plain, /✗/);
});

test('denied row shows denied glyph, allow rule and settings path', () => {
  const rule = 'Bash(npm install p-retry)';
  const settingsPath = '~/.claude/settings.json';
  const state: ChatState = {
    ...initialState(),
    status: 'ready',
    items: [
      { kind: 'tool', id: 't1' },
      {
        kind: 'notice',
        text: `Permission denied: ${rule}. Add to ${settingsPath} to allow.`,
        tone: 'danger',
      },
    ],
    tools: {
      t1: {
        id: 't1',
        name: 'Bash',
        summary: 'npm install p-retry',
        state: 'denied',
        output: '',
        startedMs: 0,
        endedMs: 500,
      },
    },
    denials: [{ tool: 'Bash', rule }],
  };

  const { plain } = renderView({ state });
  assert.match(plain, /⊘/);
  assert.match(plain, /Bash\(npm install p-retry\)/);
  assert.match(plain, /~\/\.claude\/settings\.json/);
});

test('tool row with 10000 output lines renders under 200ms and truncates when collapsed', () => {
  const bigOutput = Array.from({ length: 10_000 }, (_, i) => `out-${i + 1}`).join('\n');
  const state: ChatState = {
    ...initialState(),
    status: 'ready',
    items: [{ kind: 'tool', id: 'big' }],
    tools: {
      big: {
        id: 'big',
        name: 'Bash',
        summary: 'cat big.log',
        state: 'failed',
        output: bigOutput,
        startedMs: 0,
        endedMs: 500,
      },
    },
  };

  const start = performance.now();
  const { plain } = renderView({ state, expanded: new Set<string>() });
  const elapsed = performance.now() - start;

  assert.ok(elapsed < 200, `Expected render < 200ms, got ${elapsed.toFixed(1)}ms`);
  assert.match(plain, /… 9995 more lines/);
  assert.match(plain, /out-10000/);
  assert.match(plain, /out-9996/);
  assert.doesNotMatch(plain, /out-9995\b/);
});

test('not following shows new lines indicator', () => {
  const state: ChatState = {
    ...initialState(),
    status: 'working',
    items: [{ kind: 'text', text: 'hello' }],
  };
  const { plain } = renderView({ state, following: false, newLines: 3 });
  assert.match(plain, /↓ 3 new lines · G/);
});

test('status line at width 80 drops session id and keeps account, usage and state', () => {
  const state: ChatState = {
    ...initialState(),
    sessionId: '3e5fccab-1234-5678-9abc-def012345678',
    model: 'claude-opus-4-20250514',
    status: 'ready',
  };
  const { plain } = renderView({
    state,
    width: 80,
    account: 'claude/default',
    folder: '~/Github/relay-with-a-very-long-directory-name',
    usage: '5h 61%',
  });
  const statusLine = plain.split('\n')[0] ?? '';
  assert.doesNotMatch(statusLine, /s:3e5fccab/);
  assert.match(statusLine, /claude\/default/);
  assert.match(statusLine, /5h 61%/);
  assert.match(statusLine, /ready/);
});

test('NO_COLOR=1 emits no ANSI foreground colour codes even with FORCE_COLOR=1', () => {
  const script = `
    import React from 'react';
    import { render } from 'ink-testing-library';
    import { empty } from './src/chat/editor.ts';
    import { initialState } from './src/chat/events.ts';
    import { View } from './src/chat/view.ts';
    const state = {
      ...initialState(),
      status: 'working',
      items: [
        { kind: 'user', text: 'Run tests' },
        { kind: 'text', text: 'Running.' },
        { kind: 'tool', id: 't1' },
        { kind: 'notice', text: 'Permission denied: Bash(rm).', tone: 'danger' },
      ],
      tools: {
        t1: { id: 't1', name: 'Bash', summary: 'npm test', state: 'failed', output: 'fail', startedMs: 0, endedMs: 500 },
      },
      agents: [
        { id: 'a1', role: 'implementer', description: 'fix', state: 'running', startedMs: 0, lastAction: 'Edit src/a.ts' },
      ],
    };
    const { lastFrame, unmount } = render(React.createElement(View, {
      state, draft: empty, account: 'claude/default', folder: '~/Github/relay',
      usage: '5h 61%', width: 120, height: 30, focus: 'input',
      expanded: new Set(), following: true, newLines: 0, nowMs: 1000,
      env: { NO_COLOR: '1' },
    }));
    process.stdout.write(JSON.stringify(lastFrame() ?? ''));
    unmount();
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: '' },
    encoding: 'utf8',
  });
  const raw = JSON.parse(out) as string;
  assert.equal(/\x1b\[3/.test(raw), false, `Found ANSI colour code in: ${JSON.stringify(raw)}`);
  assert.match(raw, /\x1b\[7m/);
});

test('draft tabs expand to 2 spaces and cursor renders inverse at col', () => {
  const draft: Draft = { lines: ['a\tb'], row: 0, col: 2 };
  const { plain } = renderView({ draft, focus: 'input', env: { NO_COLOR: '1' } });
  assert.match(plain, /a {2}b/);

  const script = `
    import React from 'react';
    import { render } from 'ink-testing-library';
    import { initialState } from './src/chat/events.ts';
    import { View } from './src/chat/view.ts';
    const { lastFrame, unmount } = render(React.createElement(View, {
      state: initialState(), draft: { lines: ['a\\tb'], row: 0, col: 2 },
      account: 'claude/default', folder: '~/Github/relay',
      width: 120, height: 30, focus: 'input',
      expanded: new Set(), following: true, newLines: 0, nowMs: 1000,
      env: { NO_COLOR: '1' },
    }));
    process.stdout.write(JSON.stringify(lastFrame() ?? ''));
    unmount();
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: '' },
    encoding: 'utf8',
  });
  const raw = JSON.parse(out) as string;
  assert.match(raw, /\x1b\[7mb\x1b\[27m/);
});

test('glyphs helper returns Unicode by default and ASCII for RELAY_ASCII=1', () => {
  const u = glyphs({});
  assert.equal(u.user, '›');
  assert.equal(u.agent, '◆');
  assert.equal(u.done, '✓');
  assert.equal(u.failed, '✗');
  assert.equal(u.denied, '⊘');
  assert.equal(u.collapsed, '▸');
  assert.equal(u.expanded, '▾');
  assert.equal(u.ready, '●');
  assert.equal(u.stopped, '○');

  const a = glyphs({ RELAY_ASCII: '1' });
  assert.equal(a.user, '>');
  assert.equal(a.agent, '*');
  assert.equal(a.done, '+');
  assert.equal(a.failed, 'x');
  assert.equal(a.denied, '-');
  assert.equal(a.collapsed, '>');
  assert.equal(a.expanded, 'v');
  assert.equal(a.ready, '[on]');
  assert.equal(a.stopped, '[off]');
});

test('working status line shows spinner frame even when lastEventMs is recent', () => {
  const nowMs = 1000;
  const state: ChatState = {
    ...initialState(),
    status: 'working',
    lastEventMs: nowMs - 10,
  };
  const { plain } = renderView({ state, nowMs });
  const statusLine = plain.split('\n')[0] ?? '';
  assert.match(statusLine, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
});

test('focused transcript with header keeps last row visible when following', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({
    kind: 'notice' as const,
    text: `transcript-row-${i + 1}`,
    tone: 'info' as const,
  }));
  const state: ChatState = {
    ...initialState(),
    status: 'ready',
    items,
  };
  const { plain } = renderView({
    state,
    height: 16,
    focus: 'transcript',
    following: true,
  });
  assert.match(plain, / transcript /);
  assert.match(plain, /transcript-row-40/);
});

test('selected item index maps to item row and highlights header row when not following', () => {
  const script = `
    import React from 'react';
    import { render } from 'ink-testing-library';
    import { empty } from './src/chat/editor.ts';
    import { initialState } from './src/chat/events.ts';
    import { View } from './src/chat/view.ts';
    const items = [];
    for (let i = 0; i < 6; i++) {
      items.push({
        kind: 'user',
        text: Array.from({ length: 5 }, (_, j) => 'u' + i + '-l' + j).join('\\n'),
      });
    }
    const state = { ...initialState(), status: 'ready', items };
    const { lastFrame, unmount } = render(React.createElement(View, {
      state, draft: empty, account: 'claude/default', folder: '~/Github/relay',
      width: 120, height: 18, focus: 'transcript', selected: 1,
      expanded: new Set(), following: false, newLines: 0, nowMs: 1000,
      env: { NO_COLOR: '1' },
    }));
    process.stdout.write(JSON.stringify(lastFrame() ?? ''));
    unmount();
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: '' },
    encoding: 'utf8',
  });
  const raw = JSON.parse(out) as string;
  const plain = stripAnsi(raw);
  assert.match(plain, /u1-l0/);
  assert.match(raw, /\x1b\[7m\x1b\[1m › you\x1b\[22m\x1b\[27m/);
});

test('untrusted ESC sequences and OSC 8 hyperlinks are stripped at render boundary', () => {
  const script = `
    import React from 'react';
    import { render } from 'ink-testing-library';
    import { initialState } from './src/chat/events.ts';
    import { View } from './src/chat/view.ts';
    const state = {
      ...initialState(),
      status: 'ready',
      items: [
        { kind: 'text', text: '\\x1b[31mred\\x1b[0m and \\x1b]8;;https://example.com\\x07link\\x1b]8;;\\x07' },
      ],
    };
    const { lastFrame, unmount } = render(React.createElement(View, {
      state,
      draft: { lines: ['d\\x07x'], row: 0, col: 0 },
      account: 'claude/default', folder: '~/Github/relay',
      width: 120, height: 20, focus: 'transcript',
      expanded: new Set(), following: true, newLines: 0, nowMs: 1000,
      env: { NO_COLOR: '1' },
    }));
    process.stdout.write(JSON.stringify(lastFrame() ?? ''));
    unmount();
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FORCE_COLOR: '1', NO_COLOR: '' },
    encoding: 'utf8',
  });
  const raw = JSON.parse(out) as string;
  assert.equal(/\x1b\[31m|\x1b\]|\x07/.test(raw), false, `Found untrusted ESC/control in frame: ${JSON.stringify(raw)}`);
  assert.match(raw, /   red and link /);
  assert.match(raw, /› \x1b\[22mdx/);
  const contentLine = raw.split('\n').find((l) => l.includes('red and link')) ?? '';
  assert.equal(/\x1b/.test(contentLine.slice(0, contentLine.indexOf('link') + 4)), false);
});

test('empty state sanitizes model, account, and folder against OSC 8 escape sequences', () => {
  const { raw } = renderView({
    state: {
      ...initialState(),
      model: '\x1b]8;;https://evil.example\x07opus\x1b]8;;\x07',
    },
    account: 'claude/default',
    folder: '~/Github/relay',
    env: { NO_COLOR: '1' },
  });
  const metaLine = raw.split('\n').find((l) => l.includes('opus')) ?? '';
  assert.ok(metaLine.length > 0);
  assert.equal(/\x1b\]|\x07/.test(raw), false, `Found OSC/BEL in frame: ${JSON.stringify(raw)}`);
  assert.equal(/\x1b/.test(metaLine.slice(0, metaLine.indexOf('opus') + 4)), false);
});

test('narrow agent summary lead glyph reflects failed, cancelled, or done', () => {
  const makeAgent = (id: string, state: 'done' | 'failed' | 'cancelled') => ({
    id,
    role: id,
    description: id,
    state,
    startedMs: 0,
    endedMs: 1000,
    lastAction: '',
  });

  const failed = renderView({
    width: 100,
    state: { ...initialState(), status: 'ready', agents: [makeAgent('a', 'done'), makeAgent('b', 'failed')] },
  });
  assert.match(failed.plain, /✗ 2 agents:/);

  const cancelled = renderView({
    width: 100,
    state: { ...initialState(), status: 'ready', agents: [makeAgent('a', 'done'), makeAgent('b', 'cancelled')] },
  });
  assert.match(cancelled.plain, /○ 2 agents:/);

  const done = renderView({
    width: 100,
    state: { ...initialState(), status: 'ready', agents: [makeAgent('a', 'done')] },
  });
  assert.match(done.plain, /✓ 1 agent:/);
});

test('long user and claude text each wrap inside the transcript width', () => {
  const userWords = Array.from({ length: 30 }, (_, i) => `u${i}x`).join(' ');
  const claudeWords = Array.from({ length: 30 }, (_, i) => `c${i}y`).join(' ');
  const state: ChatState = {
    ...initialState(),
    status: 'ready',
    items: [
      { kind: 'user', text: userWords },
      { kind: 'text', text: claudeWords },
    ],
  };
  for (const width of [80, 120]) {
    const { plain } = renderView({ state, width, height: 40 });
    for (let i = 0; i < 30; i++) {
      assert.match(plain, new RegExp(`\\bu${i}x\\b`), `user word u${i}x missing at width ${width}`);
      assert.match(plain, new RegExp(`\\bc${i}y\\b`), `claude word c${i}y missing at width ${width}`);
    }
  }
});

test('wrapLine keeps rows within width and loses no text', () => {
  assert.deepEqual(wrapLine('', 10), ['']);
  assert.deepEqual(wrapLine('short', 10), ['short']);
  assert.deepEqual(wrapLine('aaa bbb ccc', 7), ['aaa bbb', 'ccc']);
  assert.deepEqual(wrapLine('hello ', 5), ['hello']);
  assert.deepEqual(wrapLine('    indented words here', 12), ['    indented', 'words here']);
  assert.deepEqual(wrapLine('x'.repeat(12), 5), ['xxxxx', 'xxxxx', 'xx']);
  assert.deepEqual(wrapLine('😀😀😀😀', 3), ['😀😀😀', '😀']);
  const big = 'z'.repeat(100_000);
  const start = Date.now();
  const rows = wrapLine(big, 80);
  assert.ok(Date.now() - start < 500, 'long token wraps in linear time');
  assert.equal(rows.join(''), big);
  assert.ok(rows.every((r) => [...r].length <= 80));
});

test('tabs in transcript text are expanded before wrapping', () => {
  const state: ChatState = { ...initialState(), status: 'ready', items: [{ kind: 'text', text: '\tindented\tcode' }] };
  const { plain } = renderView({ state, width: 80, height: 20 });
  assert.ok(!plain.includes('\t'));
  assert.ok(plain.includes('  indented  code'));
});

test('a single word longer than the width is broken, not dropped', () => {
  const long = 'x'.repeat(200);
  const state: ChatState = { ...initialState(), status: 'ready', items: [{ kind: 'text', text: long }] };
  const { plain } = renderView({ state, width: 80, height: 40 });
  assert.equal((plain.match(/x/g) ?? []).length, 200);
});
