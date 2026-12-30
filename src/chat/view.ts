import { Box, Text } from 'ink';
import React from 'react';
import type { Draft } from './editor.ts';
import type { Agent, ChatState, ToolRow } from './events.ts';

const h = React.createElement;

export type GlyphKey =
  | 'user'
  | 'agent'
  | 'done'
  | 'failed'
  | 'denied'
  | 'collapsed'
  | 'expanded'
  | 'ready'
  | 'stopped';

export interface ViewProps {
  state: ChatState;
  draft: Draft;
  account: string;
  folder: string;
  usage?: string;
  width: number;
  height: number;
  focus: 'input' | 'transcript' | 'agents';
  selected?: number;
  expanded: Set<string>;
  following: boolean;
  newLines: number;
  nowMs: number;
  banner?: string;
  env?: NodeJS.ProcessEnv;
}

const UNICODE_GLYPHS: Record<GlyphKey, string> = {
  user: '›',
  agent: '◆',
  done: '✓',
  failed: '✗',
  denied: '⊘',
  collapsed: '▸',
  expanded: '▾',
  ready: '●',
  stopped: '○',
};

const ASCII_GLYPHS: Record<GlyphKey, string> = {
  user: '>',
  agent: '*',
  done: '+',
  failed: 'x',
  denied: '-',
  collapsed: '>',
  expanded: 'v',
  ready: '[on]',
  stopped: '[off]',
};

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const HINTS = 'Enter send · Ctrl+J newline · Tab focus · Esc interrupt · Ctrl+D quit';
const MAX_INPUT_ROWS = 8;
const FAILED_TAIL_LINES = 5;
const SPINNER_DELAY_MS = 300;
const PANEL_MIN_WIDTH = 110;

export function clean(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b.?/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export function glyphs(env: NodeJS.ProcessEnv): Record<GlyphKey, string> {
  return env.RELAY_ASCII === '1' ? { ...ASCII_GLYPHS } : { ...UNICODE_GLYPHS };
}

function isAscii(env: NodeJS.ProcessEnv): boolean {
  return env.RELAY_ASCII === '1';
}

function formatElapsed(startedMs: number, endMs: number): string {
  const secs = Math.max(0, Math.floor((endMs - startedMs) / 1000));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function spinnerGlyph(nowMs: number, startedMs: number, ascii: boolean): string {
  if (nowMs - startedMs < SPINNER_DELAY_MS) return ' ';
  if (ascii) return '~';
  return SPINNER_FRAMES[Math.floor(nowMs / 100) % SPINNER_FRAMES.length];
}

function statusGlyph(state: ChatState, g: Record<GlyphKey, string>, nowMs: number, ascii: boolean): string {
  switch (state.status) {
    case 'working':
    case 'stopping':
      return spinnerGlyph(nowMs, 0, ascii);
    case 'stopped':
      return g.stopped;
    default:
      return g.ready;
  }
}

function toolGlyph(row: ToolRow | Agent, g: Record<GlyphKey, string>, nowMs: number, ascii: boolean): string {
  switch (row.state) {
    case 'running':
      return spinnerGlyph(nowMs, row.startedMs, ascii);
    case 'done':
      return g.done;
    case 'failed':
      return g.failed;
    case 'denied':
      return g.denied;
    case 'cancelled':
      return g.stopped;
  }
}

function tailLines(output: string, maxLines: number): { lines: string[]; omitted: number } {
  if (output.length === 0) return { lines: [], omitted: 0 };
  let end = output.length;
  while (end > 0 && output.charCodeAt(end - 1) === 10) end--;
  if (end === 0) return { lines: [], omitted: 0 };

  let totalNewlines = 0;
  let cutPos = -1;
  for (let i = end - 1; i >= 0; i--) {
    if (output.charCodeAt(i) === 10) {
      totalNewlines++;
      if (totalNewlines === maxLines) {
        cutPos = i + 1;
      }
    }
  }
  const totalLines = totalNewlines + 1;
  if (totalLines <= maxLines) {
    return { lines: output.slice(0, end).split('\n'), omitted: 0 };
  }
  return {
    lines: output.slice(cutPos, end).split('\n'),
    omitted: totalLines - maxLines,
  };
}

function colorProp(noColor: boolean, color?: string): { color?: string } {
  if (noColor || !color) return {};
  return { color };
}

function buildStatusLine(
  props: ViewProps,
  g: Record<GlyphKey, string>,
  ascii: boolean,
): string {
  const { state, account, folder, usage, width, nowMs } = props;
  const stateLabel = `${statusGlyph(state, g, nowMs, ascii)} ${state.status}`;
  const sessionPart = state.sessionId ? `s:${state.sessionId.slice(0, 8)}` : undefined;
  const sep = ascii ? ' | ' : ' · ';
  const prefix = ' relay  ';

  const make = (includeSession: boolean, includeFolder: boolean, includeModel: boolean): string => {
    const parts: string[] = [clean(account)];
    if (includeModel && state.model) parts.push(clean(state.model));
    if (includeFolder && folder) parts.push(clean(folder));
    if (includeSession && sessionPart) parts.push(clean(sessionPart));
    if (usage) parts.push(clean(usage));
    parts.push(stateLabel);
    return prefix + parts.join(sep);
  };

  const candidates = [
    make(true, true, true),
    make(false, true, true),
    make(false, false, true),
    make(false, false, false),
  ];
  for (const candidate of candidates) {
    if (candidate.length <= width) return candidate;
  }
  return candidates[candidates.length - 1].slice(0, Math.max(0, width));
}

function expandTabsWithCol(line: string, col: number): { text: string; expandedCol: number } {
  let text = '';
  let expandedCol = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\t') {
      text += '  ';
      if (i < col) expandedCol += 2;
    } else {
      text += ch;
      if (i < col) expandedCol += 1;
    }
  }
  return { text, expandedCol };
}

function renderInputRow(
  line: string,
  rowIndex: number,
  isCursorRow: boolean,
  col: number,
  showCursor: boolean,
  g: Record<GlyphKey, string>,
  noColor: boolean,
): React.ReactElement {
  const prompt = rowIndex === 0 ? ` ${g.user} ` : '   ';
  const { text, expandedCol } = expandTabsWithCol(clean(line), col);

  if (!showCursor || !isCursorRow) {
    return h(
      Box,
      { key: `in-${rowIndex}`, flexDirection: 'row' },
      h(Text, { ...colorProp(noColor, 'cyan'), bold: rowIndex === 0 }, prompt),
      h(Text, { wrap: 'truncate-end' }, text),
    );
  }

  const before = text.slice(0, expandedCol);
  const cursorChar = expandedCol < text.length ? text[expandedCol] : ' ';
  const after = expandedCol < text.length ? text.slice(expandedCol + 1) : '';

  return h(
    Box,
    { key: `in-${rowIndex}`, flexDirection: 'row' },
    h(Text, { ...colorProp(noColor, 'cyan'), bold: rowIndex === 0 }, prompt),
    h(Text, null, before),
    h(Text, { inverse: true }, cursorChar),
    h(Text, null, after),
  );
}

function renderToolLines(
  row: ToolRow,
  agentsById: Map<string, Agent>,
  g: Record<GlyphKey, string>,
  ascii: boolean,
  noColor: boolean,
  nowMs: number,
  expanded: Set<string>,
  indent: string,
  keyPrefix: string,
  isSelected: boolean,
): React.ReactElement[] {
  const out: React.ReactElement[] = [];
  const agent = agentsById.get(row.id);

  if (agent) {
    const isExp = expanded.has(row.id);
    const arrow = isExp ? g.expanded : g.collapsed;
    const elapsed = formatElapsed(agent.startedMs, agent.endedMs ?? nowMs);
    const stateColor = agent.state === 'failed' ? 'red' : agent.state === 'done' ? 'green' : 'magenta';
    const parts = [clean(agent.role), agent.state, elapsed];
    if (agent.lastAction) parts.push(clean(agent.lastAction));
    out.push(
      h(
        Box,
        { key: `${keyPrefix}-agent`, flexDirection: 'row' },
        h(Text, { ...colorProp(noColor, stateColor), inverse: isSelected }, `${indent}${arrow} `),
        h(Text, { inverse: isSelected, wrap: 'truncate-end' }, parts.join(ascii ? ' | ' : ' · ')),
      ),
    );
    return out;
  }

  const glyph = toolGlyph(row, g, nowMs, ascii);
  const glyphColor =
    row.state === 'done'
      ? 'green'
      : row.state === 'failed' || row.state === 'denied'
        ? 'red'
        : row.state === 'cancelled'
          ? 'yellow'
          : 'cyan';
  const suffix =
    row.state === 'denied'
      ? 'denied'
      : row.state === 'cancelled'
        ? 'cancelled, may have partly run'
        : row.state === 'running'
          ? formatElapsed(row.startedMs, nowMs)
          : row.endedMs !== undefined
            ? formatElapsed(row.startedMs, row.endedMs)
            : '';

  out.push(
    h(
      Box,
      { key: `${keyPrefix}-hdr`, flexDirection: 'row' },
      h(Text, { ...colorProp(noColor, glyphColor), inverse: isSelected }, `${indent}${glyph} `),
      h(Text, { bold: true, inverse: isSelected }, `${clean(row.name)}`),
      row.summary ? h(Text, { dimColor: true, inverse: isSelected, wrap: 'truncate-end' }, `  ${clean(row.summary)}`) : null,
      suffix ? h(Text, { dimColor: true, inverse: isSelected }, `  ${suffix}`) : null,
    ),
  );

  const gutter = ascii ? '| ' : '│ ';
  const isExp = expanded.has(row.id);
  const safeOutput = clean(row.output);
  if (safeOutput && (row.state === 'failed' || isExp)) {
    if (isExp) {
      const allLines = safeOutput.replace(/\n+$/, '').split('\n');
      for (let i = 0; i < allLines.length; i++) {
        out.push(
          h(
            Text,
            { key: `${keyPrefix}-o-${i}`, dimColor: true, wrap: 'truncate-end' },
            `${indent}${gutter}${allLines[i]}`,
          ),
        );
      }
    } else {
      const { lines, omitted } = tailLines(safeOutput, FAILED_TAIL_LINES);
      if (omitted > 0) {
        const dots = ascii ? '...' : '…';
        out.push(
          h(
            Text,
            { key: `${keyPrefix}-om`, dimColor: true },
            `${indent}${gutter}${dots} ${omitted} more lines`,
          ),
        );
      }
      for (let i = 0; i < lines.length; i++) {
        out.push(
          h(
            Text,
            { key: `${keyPrefix}-o-${i}`, dimColor: true, wrap: 'truncate-end' },
            `${indent}${gutter}${lines[i]}`,
          ),
        );
      }
    }
  }

  return out;
}

// shortcut: counts code points, so wide characters (CJK, emoji) may overflow and get truncated; use a display-width measure if that matters.
export function wrapLine(line: string, width: number): string[] {
  const max = Math.max(1, width);
  if ([...line].length <= max) return [line];
  const out: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    out.push(cur.join('').trimEnd());
    cur = [];
  };
  for (const token of line.split(/(\s+)/)) {
    if (!token) continue;
    const t = [...token];
    if (cur.length + t.length <= max) {
      cur.push(...t);
      continue;
    }
    // A space at a break point is dropped rather than starting the next row.
    if (!token.trim()) {
      if (cur.length) flush();
      continue;
    }
    if (cur.join('').trim()) flush();
    // Leading indentation stays only while it leaves room for text.
    if (cur.length >= max) cur = [];
    let k = 0;
    while (t.length - k > max - cur.length) {
      const take = max - cur.length;
      cur.push(...t.slice(k, k + take));
      k += take;
      flush();
    }
    cur.push(...t.slice(k));
  }
  if (cur.length || !out.length) flush();
  return out;
}

function buildTranscriptRows(
  props: ViewProps,
  g: Record<GlyphKey, string>,
  ascii: boolean,
  noColor: boolean,
  textWidth: number,
): { rows: React.ReactElement[]; itemFirstRow: Map<number, number>; itemLastRow: Map<number, number> } {
  const { state, expanded, nowMs, account, folder, focus, selected } = props;
  const itemFirstRow = new Map<number, number>();
  const itemLastRow = new Map<number, number>();

  if (state.items.length === 0) {
    const emptyRows: React.ReactElement[] = [];
    emptyRows.push(
      h(
        Text,
        { key: 'e-meta', dimColor: true },
        `   ${[account, state.model, folder]
          .filter((s): s is string => Boolean(s))
          .map(clean)
          .join(ascii ? ' | ' : ' · ')}`,
      ),
    );
    emptyRows.push(h(Text, { key: 'e-sp1' }, ''));
    emptyRows.push(h(Text, { key: 'e-cta', bold: true }, '   Type a task and press Enter'));
    emptyRows.push(h(Text, { key: 'e-hints', dimColor: true }, `   ${HINTS}`));
    emptyRows.push(h(Text, { key: 'e-warn', dimColor: true }, '   Edits and commands cannot be undone from here.'));
    return { rows: emptyRows, itemFirstRow, itemLastRow };
  }

  const agentsById = new Map<string, Agent>();
  for (const agent of state.agents) {
    agentsById.set(agent.id, agent);
  }

  const rows: React.ReactElement[] = [];
  for (let i = 0; i < state.items.length; i++) {
    const item = state.items[i];
    const isSelected = focus === 'transcript' && selected === i;
    if (item.kind === 'user') {
      if (rows.length > 0) rows.push(h(Text, { key: `sp-${i}` }, ''));
      itemFirstRow.set(i, rows.length);
      rows.push(
        h(
          Box,
          { key: `u-lbl-${i}`, flexDirection: 'row' },
          h(Text, { ...colorProp(noColor, 'cyan'), bold: true, inverse: isSelected }, ` ${g.user} you`),
          item.queued ? h(Text, { dimColor: true, inverse: isSelected }, ' (queued)') : null,
        ),
      );
      const lines = clean(item.text).replace(/\t/g, '  ').split('\n').flatMap((l) => wrapLine(l, textWidth - 3));
      for (let j = 0; j < lines.length; j++) {
        rows.push(h(Text, { key: `u-${i}-${j}`, wrap: 'truncate-end' }, `   ${lines[j]}`));
      }
      itemLastRow.set(i, rows.length - 1);
    } else if (item.kind === 'text') {
      if (item.parent && !expanded.has(item.parent)) continue;
      const indent = item.parent ? '     ' : '   ';
      if (!item.parent) {
        if (rows.length > 0) rows.push(h(Text, { key: `sp-${i}` }, ''));
        itemFirstRow.set(i, rows.length);
        rows.push(
          h(
            Text,
            { key: `t-lbl-${i}`, ...colorProp(noColor, 'magenta'), bold: true, inverse: isSelected },
            ` ${g.agent} claude`,
          ),
        );
      } else {
        itemFirstRow.set(i, rows.length);
      }
      const lines = clean(item.text).replace(/\t/g, '  ').split('\n').flatMap((l) => wrapLine(l, textWidth - indent.length));
      for (let j = 0; j < lines.length; j++) {
        rows.push(
          h(
            Text,
            { key: `t-${i}-${j}`, inverse: Boolean(item.parent) && j === 0 && isSelected, wrap: 'truncate-end' },
            `${indent}${lines[j]}`,
          ),
        );
      }
      itemLastRow.set(i, rows.length - 1);
    } else if (item.kind === 'tool') {
      const toolRow = state.tools[item.id];
      if (!toolRow) continue;
      if (toolRow.parent && !expanded.has(toolRow.parent)) continue;
      const indent = toolRow.parent ? '     ' : '   ';
      itemFirstRow.set(i, rows.length);
      rows.push(
        ...renderToolLines(
          toolRow,
          agentsById,
          g,
          ascii,
          noColor,
          nowMs,
          expanded,
          indent,
          `tool-${i}`,
          isSelected,
        ),
      );
      itemLastRow.set(i, rows.length - 1);
    } else if (item.kind === 'notice') {
      const gutter = ascii ? '| ' : '│ ';
      const toneProps = item.tone === 'danger' ? colorProp(noColor, 'red') : { dimColor: true };
      itemFirstRow.set(i, rows.length);
      rows.push(
        h(Text, { key: `n-${i}`, ...toneProps, inverse: isSelected }, `   ${gutter}${clean(item.text)}`),
      );
      itemLastRow.set(i, rows.length - 1);
    }
  }

  return { rows, itemFirstRow, itemLastRow };
}

function renderAgentPanel(
  agents: Agent[],
  panelWidth: number,
  height: number,
  focused: boolean,
  g: Record<GlyphKey, string>,
  ascii: boolean,
  noColor: boolean,
  nowMs: number,
): React.ReactElement {
  const running = agents.filter((a) => a.state === 'running').length;
  const headerText = ` AGENTS  ${running} running`;
  const innerWidth = Math.max(10, panelWidth - 1);
  const rows: React.ReactElement[] = [];

  rows.push(
    h(
      Text,
      {
        key: 'ag-hdr',
        bold: true,
        inverse: focused,
        ...colorProp(noColor, focused ? undefined : 'magenta'),
        wrap: 'truncate-end',
      },
      headerText,
    ),
  );

  for (let i = 0; i < agents.length && rows.length < height; i++) {
    const a = agents[i];
    const glyph = toolGlyph(a, g, nowMs, ascii);
    const elapsed = formatElapsed(a.startedMs, a.endedMs ?? nowMs);
    const gColor = a.state === 'failed' ? 'red' : a.state === 'done' ? 'green' : 'magenta';
    const role = clean(a.role);
    const gap = Math.max(1, innerWidth - 4 - role.length - elapsed.length);
    rows.push(
      h(
        Box,
        { key: `ag-${a.id}`, flexDirection: 'row' },
        h(Text, { ...colorProp(noColor, gColor) }, ` ${glyph} `),
        h(Text, { bold: a.state === 'running', wrap: 'truncate-end' }, `${role}${' '.repeat(gap)}${elapsed}`),
      ),
    );
    if (a.lastAction && rows.length < height) {
      rows.push(
        h(Text, { key: `ag-act-${a.id}`, dimColor: true, wrap: 'truncate-end' }, `     ${clean(a.lastAction)}`),
      );
    }
  }

  return h(
    Box,
    { flexDirection: 'column', width: innerWidth, height },
    ...rows,
  );
}

function renderAgentSummary(
  agents: Agent[],
  g: Record<GlyphKey, string>,
  ascii: boolean,
  noColor: boolean,
  nowMs: number,
  focused: boolean,
): React.ReactElement {
  const running = agents.find((a) => a.state === 'running');
  const hasFailed = agents.some((a) => a.state === 'failed');
  const hasCancelled = agents.some((a) => a.state === 'cancelled');
  // shortcut: summary glyph ranks running above failed
  const lead = running
    ? spinnerGlyph(nowMs, running.startedMs, ascii)
    : hasFailed
      ? g.failed
      : hasCancelled
        ? g.stopped
        : g.done;
  const label = agents.length === 1 ? '1 agent' : `${agents.length} agents`;
  const sep = ascii ? ' | ' : ' · ';
  const list = agents
    .map((a) => `${clean(a.role)} ${formatElapsed(a.startedMs, a.endedMs ?? nowMs)}`)
    .join(sep);

  return h(
    Box,
    { flexDirection: 'row' },
    h(
      Text,
      { inverse: focused, ...colorProp(noColor, focused ? undefined : 'magenta'), wrap: 'truncate-end' },
      ` ${lead} ${label}: ${list}`,
    ),
  );
}

export function View(props: ViewProps): React.ReactElement {
  const env = props.env ?? process.env;
  const { width, height, state, draft, focus, selected, following, newLines, nowMs, banner } = props;

  if (width < 60 || height < 16) {
    return h(Box, null, h(Text, null, 'terminal too small'));
  }

  const g = glyphs(env);
  const ascii = isAscii(env);
  const noColor = Boolean(env.NO_COLOR);
  const showPanel = width >= PANEL_MIN_WIDTH;
  const panelWidth = showPanel ? Math.max(36, Math.floor(width * 0.36)) : 0;
  const leftWidth = showPanel ? width - panelWidth : width;

  const hLine = ascii ? '-' : '─';
  const vLine = ascii ? '|' : '│';
  const topJoin = ascii ? '+' : '┬';
  const botJoin = ascii ? '+' : '┴';

  const topDivider = showPanel
    ? hLine.repeat(leftWidth) + topJoin + hLine.repeat(Math.max(0, panelWidth - 1))
    : hLine.repeat(width);
  const botDivider = showPanel
    ? hLine.repeat(leftWidth) + botJoin + hLine.repeat(Math.max(0, panelWidth - 1))
    : hLine.repeat(width);

  const visibleInputRows = Math.min(MAX_INPUT_ROWS, Math.max(1, draft.lines.length));
  const showSummaryRow = !showPanel && state.agents.length > 0;
  const showFollowIndicator = !following && newLines > 0;
  const fixedRows =
    1 + // status
    1 + // top divider
    (banner ? 1 : 0) +
    (showSummaryRow ? 1 : 0) +
    (showFollowIndicator ? 1 : 0) +
    1 + // bottom divider
    visibleInputRows +
    1; // hints
  const bodyHeight = Math.max(1, height - fixedRows);

  const { rows: allTranscriptRows, itemFirstRow, itemLastRow } = buildTranscriptRows(props, g, ascii, noColor, leftWidth - 1);
  const showTranscriptHeader = focus === 'transcript' && allTranscriptRows.length > 0;
  const transcriptHeight = showTranscriptHeader ? Math.max(0, bodyHeight - 1) : bodyHeight;
  let endIdx = allTranscriptRows.length;
  let startIdx = Math.max(0, endIdx - transcriptHeight);
  if (!following && selected !== undefined) {
    const targetRow = itemFirstRow.get(selected);
    if (targetRow !== undefined) {
      const lastRow = itemLastRow.get(selected) ?? targetRow;
      endIdx = Math.min(allTranscriptRows.length, Math.max(transcriptHeight, lastRow + 1));
      startIdx = Math.min(targetRow, Math.max(0, endIdx - transcriptHeight));
      endIdx = Math.min(allTranscriptRows.length, startIdx + transcriptHeight);
    }
  }
  const visibleTranscriptRows = allTranscriptRows.slice(startIdx, endIdx);

  const inputStart = Math.max(
    0,
    Math.min(draft.lines.length - visibleInputRows, draft.row - visibleInputRows + 1),
  );
  const inputElements: React.ReactElement[] = [];
  for (let i = 0; i < visibleInputRows; i++) {
    const rowIndex = inputStart + i;
    inputElements.push(
      renderInputRow(
        draft.lines[rowIndex] ?? '',
        rowIndex,
        rowIndex === draft.row,
        draft.col,
        focus === 'input',
        g,
        noColor,
      ),
    );
  }

  const statusText = buildStatusLine(props, g, ascii);
  const followArrow = ascii ? 'v' : '↓';
  const dot = ascii ? '|' : '·';

  return h(
    Box,
    { flexDirection: 'column', width, height },
    h(Text, { wrap: 'truncate-end' }, statusText),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, topDivider),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      h(
        Box,
        { flexDirection: 'column', width: leftWidth, height: bodyHeight },
        showTranscriptHeader
          ? h(Text, { inverse: true, dimColor: true }, ' transcript ')
          : null,
        ...visibleTranscriptRows,
      ),
      showPanel
        ? h(
            Box,
            { flexDirection: 'column', width: 1, height: bodyHeight },
            ...Array.from({ length: bodyHeight }, (_, i) =>
              h(Text, { key: `sep-${i}`, dimColor: true }, vLine),
            ),
          )
        : null,
      showPanel
        ? renderAgentPanel(
            state.agents,
            panelWidth,
            bodyHeight,
            focus === 'agents',
            g,
            ascii,
            noColor,
            nowMs,
          )
        : null,
    ),
    showFollowIndicator
      ? h(
          Text,
          { ...colorProp(noColor, 'yellow') },
          ` ${followArrow} ${newLines} new lines ${dot} G`,
        )
      : null,
    showSummaryRow
      ? renderAgentSummary(state.agents, g, ascii, noColor, nowMs, focus === 'agents')
      : null,
    banner
      ? h(Text, { ...colorProp(noColor, 'red'), bold: true, wrap: 'truncate-end' }, ` ${clean(banner)}`)
      : null,
    h(Text, { dimColor: true, wrap: 'truncate-end' }, botDivider),
    h(Box, { flexDirection: 'column', height: visibleInputRows }, ...inputElements),
    h(Text, { dimColor: true, wrap: 'truncate-end' }, ` ${HINTS}`),
  );
}
