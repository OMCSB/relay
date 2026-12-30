export interface Draft {
  lines: string[];
  row: number;
  col: number;
}

export const empty: Draft = { lines: [''], row: 0, col: 0 };

export type Key = {
  input: string;
  ctrl?: boolean;
  meta?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
};

export function text(d: Draft): string {
  return d.lines.join('\n');
}

function replaceLine(d: Draft, line: string, col: number): Draft {
  const lines = d.lines.slice();
  lines[d.row] = line;
  return { lines, row: d.row, col };
}

function insertText(d: Draft, raw: string): Draft {
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (normalized.length === 0) return d;
  const parts = normalized.split('\n');
  const line = d.lines[d.row];
  const before = line.slice(0, d.col);
  const after = line.slice(d.col);

  if (parts.length === 1) {
    return replaceLine(d, before + parts[0] + after, d.col + parts[0].length);
  }

  const inserted = [
    before + parts[0],
    ...parts.slice(1, -1),
    parts[parts.length - 1] + after,
  ];
  const lines = [
    ...d.lines.slice(0, d.row),
    ...inserted,
    ...d.lines.slice(d.row + 1),
  ];
  return {
    lines,
    row: d.row + parts.length - 1,
    col: parts[parts.length - 1].length,
  };
}

function prevCodePointCol(line: string, col: number): number {
  if (col >= 2) {
    const lo = line.charCodeAt(col - 1);
    const hi = line.charCodeAt(col - 2);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
      return col - 2;
    }
  }
  return col - 1;
}

function nextCodePointCol(line: string, col: number): number {
  const cp = line.codePointAt(col);
  return col + (cp !== undefined && cp > 0xffff ? 2 : 1);
}

function clampCol(line: string, col: number): number {
  const clamped = Math.min(col, line.length);
  if (clamped > 0 && clamped < line.length) {
    const c = line.charCodeAt(clamped);
    if (c >= 0xdc00 && c <= 0xdfff) return clamped - 1;
  }
  return clamped;
}

export function edit(d: Draft, key: Key): Draft {
  if (key.return) return d;

  const line = d.lines[d.row];
  const before = line.slice(0, d.col);
  const after = line.slice(d.col);

  if (key.ctrl) {
    switch (key.input.toLowerCase()) {
      case 'j':
        return insertText(d, '\n');
      case 'a':
        return d.col === 0 ? d : { lines: d.lines, row: d.row, col: 0 };
      case 'e':
        return d.col === line.length ? d : { lines: d.lines, row: d.row, col: line.length };
      case 'u':
        return d.col === 0 ? d : replaceLine(d, after, 0);
      case 'k':
        return d.col === line.length ? d : replaceLine(d, before, d.col);
      case 'w': {
        if (d.col === 0) return d;
        const nextBefore = before.replace(/\s+$/u, '').replace(/\S+$/u, '');
        return replaceLine(d, nextBefore + after, nextBefore.length);
      }
      default:
        return d;
    }
  }

  if (key.meta) return d;

  if (key.backspace) {
    if (d.col > 0) {
      const prevCol = prevCodePointCol(line, d.col);
      return replaceLine(d, line.slice(0, prevCol) + after, prevCol);
    }
    if (d.row > 0) {
      const prev = d.lines[d.row - 1];
      const lines = [
        ...d.lines.slice(0, d.row - 1),
        prev + line,
        ...d.lines.slice(d.row + 1),
      ];
      return { lines, row: d.row - 1, col: prev.length };
    }
    return d;
  }

  if (key.delete) {
    if (d.col < line.length) {
      const nextCol = nextCodePointCol(line, d.col);
      return replaceLine(d, before + line.slice(nextCol), d.col);
    }
    if (d.row < d.lines.length - 1) {
      const lines = [
        ...d.lines.slice(0, d.row),
        line + d.lines[d.row + 1],
        ...d.lines.slice(d.row + 2),
      ];
      return { lines, row: d.row, col: d.col };
    }
    return d;
  }

  if (key.leftArrow) {
    if (d.col > 0) return { lines: d.lines, row: d.row, col: prevCodePointCol(line, d.col) };
    if (d.row > 0) return { lines: d.lines, row: d.row - 1, col: d.lines[d.row - 1].length };
    return d;
  }

  if (key.rightArrow) {
    if (d.col < line.length) return { lines: d.lines, row: d.row, col: nextCodePointCol(line, d.col) };
    if (d.row < d.lines.length - 1) return { lines: d.lines, row: d.row + 1, col: 0 };
    return d;
  }

  if (key.upArrow) {
    if (d.row > 0) {
      const row = d.row - 1;
      return { lines: d.lines, row, col: clampCol(d.lines[row], d.col) };
    }
    return d;
  }

  if (key.downArrow) {
    if (d.row < d.lines.length - 1) {
      const row = d.row + 1;
      return { lines: d.lines, row, col: clampCol(d.lines[row], d.col) };
    }
    return d;
  }

  if (key.input.length > 0) {
    return insertText(d, key.input);
  }

  return d;
}
