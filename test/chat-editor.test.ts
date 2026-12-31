import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { edit, empty, text, type Draft, type Key } from '../src/chat/editor.ts';

function typeAll(start: Draft, keys: Key[]): Draft {
  return keys.reduce((d, k) => edit(d, k), start);
}

describe('chat editor', () => {
  it('starts empty with one blank line at (0, 0)', () => {
    assert.deepEqual(empty, { lines: [''], row: 0, col: 0 });
    assert.equal(text(empty), '');
  });

  it('typing ab gives text === "ab"', () => {
    const d = typeAll(empty, [{ input: 'a' }, { input: 'b' }]);
    assert.equal(text(d), 'ab');
    assert.deepEqual(d, { lines: ['ab'], row: 0, col: 2 });
  });

  it('Ctrl+J inserts a newline and moves to start of next line', () => {
    const d1 = typeAll(empty, [{ input: 'a' }, { input: 'b' }, { input: 'c' }]);
    const d2 = edit(d1, { input: '', leftArrow: true });
    const d3 = edit(d2, { input: 'j', ctrl: true });
    assert.equal(d3.lines.length, 2);
    assert.deepEqual(d3, { lines: ['ab', 'c'], row: 1, col: 0 });
    assert.equal(text(d3), 'ab\nc');
  });

  it('bare newline input inserts a newline', () => {
    const d1 = edit(empty, { input: 'hi' });
    const d2 = edit(d1, { input: '\n' });
    assert.deepEqual(d2, { lines: ['hi', ''], row: 1, col: 0 });
  });

  it('backspace deletes before cursor and joins lines at column 0', () => {
    const d = typeAll(empty, [
      { input: 'ab' },
      { input: 'j', ctrl: true },
      { input: 'cd' },
      { input: '', backspace: true },
    ]);
    assert.deepEqual(d, { lines: ['ab', 'c'], row: 1, col: 1 });

    const atStart = edit(d, { input: 'a', ctrl: true });
    const joined = edit(atStart, { input: '', backspace: true });
    assert.deepEqual(joined, { lines: ['abc'], row: 0, col: 2 });

    const topLeft = edit(empty, { input: '', backspace: true });
    assert.equal(topLeft, empty);
  });

  it('delete removes character after cursor and joins next line at end', () => {
    const d = typeAll(empty, [
      { input: 'ab' },
      { input: 'j', ctrl: true },
      { input: 'cd' },
      { input: '', upArrow: true },
    ]);
    const joined = edit(d, { input: '', delete: true });
    assert.deepEqual(joined, { lines: ['abcd'], row: 0, col: 2 });

    const atLineStart = edit(joined, { input: 'a', ctrl: true });
    const delFirst = edit(atLineStart, { input: '', delete: true });
    assert.deepEqual(delFirst, { lines: ['bcd'], row: 0, col: 0 });
  });

  it('Ctrl+A and Ctrl+E move to start and end of current line', () => {
    const d = typeAll(empty, [{ input: 'hello' }, { input: 'a', ctrl: true }]);
    assert.equal(d.col, 0);
    const e = edit(d, { input: 'e', ctrl: true });
    assert.equal(e.col, 5);
  });

  it('Ctrl+U deletes from cursor to start of line', () => {
    const d = typeAll(empty, [
      { input: 'abcdef' },
      { input: '', leftArrow: true },
      { input: '', leftArrow: true },
      { input: 'u', ctrl: true },
    ]);
    assert.deepEqual(d, { lines: ['ef'], row: 0, col: 0 });
  });

  it('Ctrl+K deletes from cursor to end of line', () => {
    const d = typeAll(empty, [
      { input: 'abcdef' },
      { input: '', leftArrow: true },
      { input: '', leftArrow: true },
      { input: 'k', ctrl: true },
    ]);
    assert.deepEqual(d, { lines: ['abcd'], row: 0, col: 4 });
  });

  it('Ctrl+W deletes the previous word', () => {
    const d1 = edit(empty, { input: 'hello world' });
    const d2 = edit(d1, { input: 'w', ctrl: true });
    assert.deepEqual(d2, { lines: ['hello '], row: 0, col: 6 });

    const d3 = edit(d2, { input: 'w', ctrl: true });
    assert.deepEqual(d3, { lines: [''], row: 0, col: 0 });
  });

  it('pasted multi-line input inserts all lines at cursor', () => {
    const d1 = typeAll(empty, [
      { input: 'XY' },
      { input: '', leftArrow: true },
    ]);
    const d2 = edit(d1, { input: 'a\nb\nc' });
    assert.deepEqual(d2, { lines: ['Xa', 'b', 'cY'], row: 2, col: 1 });
    assert.equal(text(d2), 'Xa\nb\ncY');
  });

  it('normalizes CRLF in pasted multi-line input', () => {
    const d = edit(empty, { input: 'one\r\ntwo\rthree' });
    assert.deepEqual(d, { lines: ['one', 'two', 'three'], row: 2, col: 5 });
  });

  it('Enter (return) leaves the draft unchanged', () => {
    const d = edit(empty, { input: 'hello' });
    assert.equal(edit(d, { input: '', return: true }), d);
  });

  it('left/right arrows wrap across lines and stay within bounds', () => {
    const d = edit(empty, { input: 'ab\nc' });
    assert.deepEqual(d, { lines: ['ab', 'c'], row: 1, col: 1 });

    const rEnd = edit(d, { input: '', rightArrow: true });
    assert.equal(rEnd, d);

    const l1 = edit(d, { input: '', leftArrow: true });
    assert.deepEqual(l1, { lines: ['ab', 'c'], row: 1, col: 0 });

    const wrapUp = edit(l1, { input: '', leftArrow: true });
    assert.deepEqual(wrapUp, { lines: ['ab', 'c'], row: 0, col: 2 });

    const wrapDown = edit(wrapUp, { input: '', rightArrow: true });
    assert.deepEqual(wrapDown, { lines: ['ab', 'c'], row: 1, col: 0 });

    const topLeft = typeAll(empty, [{ input: '', leftArrow: true }]);
    assert.equal(topLeft, empty);
  });

  it('up/down arrows move between lines and clamp column', () => {
    const d = edit(empty, { input: 'abcdef\nhi\n123456' });
    assert.equal(d.row, 2);
    assert.equal(d.col, 6);

    const up1 = edit(d, { input: '', upArrow: true });
    assert.deepEqual({ row: up1.row, col: up1.col }, { row: 1, col: 2 });

    const up2 = edit(up1, { input: '', upArrow: true });
    assert.deepEqual({ row: up2.row, col: up2.col }, { row: 0, col: 2 });

    const upClamped = edit(up2, { input: '', upArrow: true });
    assert.equal(upClamped, up2);

    const down1 = edit(up2, { input: '', downArrow: true });
    assert.deepEqual({ row: down1.row, col: down1.col }, { row: 1, col: 2 });

    const down2 = edit(down1, { input: '', downArrow: true });
    assert.deepEqual({ row: down2.row, col: down2.col }, { row: 2, col: 2 });

    const downClamped = edit(down2, { input: '', downArrow: true });
    assert.equal(downClamped, down2);
  });

  it('ignores unhandled ctrl, meta, and empty keys', () => {
    const d = edit(empty, { input: 'hello' });
    assert.equal(edit(d, { input: 'c', ctrl: true }), d);
    assert.equal(edit(d, { input: 'x', meta: true }), d);
    assert.equal(edit(d, { input: '' }), d);
  });

  it('never mutates the passed draft', () => {
    const d: Draft = { lines: ['hello', 'world'], row: 0, col: 5 };
    const snapshot = structuredClone(d);
    edit(d, { input: '!' });
    edit(d, { input: 'j', ctrl: true });
    edit(d, { input: '', backspace: true });
    edit(d, { input: 'u', ctrl: true });
    edit(d, { input: 'k', ctrl: true });
    edit(d, { input: 'w', ctrl: true });
    edit(d, { input: '', leftArrow: true });
    assert.deepEqual(d, snapshot);
  });

  it('backspace after an astral character removes the full code point', () => {
    const d = edit(empty, { input: '😀' });
    const after = edit(d, { input: '', backspace: true });
    assert.deepEqual(after, { lines: [''], row: 0, col: 0 });
  });

  it('delete before an astral character removes the full code point', () => {
    const d = edit(empty, { input: '😀x' });
    const atStart = edit(d, { input: 'a', ctrl: true });
    const after = edit(atStart, { input: '', delete: true });
    assert.deepEqual(after, { lines: ['x'], row: 0, col: 0 });
  });

  it('left and right arrows step across surrogate pairs on code point boundaries', () => {
    const d = edit(empty, { input: 'a😀b' });
    assert.equal(d.col, 4);

    const l1 = edit(d, { input: '', leftArrow: true });
    assert.equal(l1.col, 3);
    const l2 = edit(l1, { input: '', leftArrow: true });
    assert.equal(l2.col, 1);
    const l3 = edit(l2, { input: '', leftArrow: true });
    assert.equal(l3.col, 0);

    const r1 = edit(l3, { input: '', rightArrow: true });
    assert.equal(r1.col, 1);
    const r2 = edit(r1, { input: '', rightArrow: true });
    assert.equal(r2.col, 3);
    const r3 = edit(r2, { input: '', rightArrow: true });
    assert.equal(r3.col, 4);
  });

  it('up and down arrows never place col inside a surrogate pair', () => {
    const d: Draft = { lines: ['a😀b', '01', 'c😀d'], row: 1, col: 2 };
    const up = edit(d, { input: '', upArrow: true });
    assert.deepEqual({ row: up.row, col: up.col }, { row: 0, col: 1 });

    const down = edit(d, { input: '', downArrow: true });
    assert.deepEqual({ row: down.row, col: down.col }, { row: 2, col: 1 });
  });

  it('Ctrl+W deletes an astral word cleanly without splitting surrogate pairs', () => {
    const d = edit(empty, { input: 'hi 😀' });
    const after = edit(d, { input: 'w', ctrl: true });
    assert.deepEqual(after, { lines: ['hi '], row: 0, col: 3 });
  });

  it('pasting text with control characters drops them except newline and tab', () => {
    const d = edit(empty, { input: 'a\x07b' });
    assert.equal(text(d), 'ab');
    const withNlTab = edit(empty, { input: 'a\x07\tb\nc\x1b[31md' });
    assert.equal(text(withNlTab), 'a\tb\nc[31md');
  });
});
