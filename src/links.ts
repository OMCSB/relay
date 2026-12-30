import fs from 'node:fs';
import path from 'node:path';

export type Ask = (question: string, detail: string) => Promise<boolean>;
export type LinkResult = 'created' | 'ok' | 'replaced' | 'skipped' | 'written' | 'removed' | 'moved' | 'linked' | 'conflict';

export async function ensureLink(target: string, source: string, ask: Ask, now = new Date()): Promise<LinkResult> {
  if (!fs.existsSync(source)) throw new Error(`Missing source: ${source}`);
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!current) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(source, target);
    return 'created';
  }

  const realSource = fs.realpathSync(source);
  // Also covers a target that is the source itself, reached through a linked parent.
  if (fs.existsSync(target) && fs.realpathSync(target) === realSource) return 'ok';
  if (current.isDirectory() && realSource.startsWith(fs.realpathSync(target) + path.sep)) {
    throw new Error(`Cannot link ${target}: it contains the source ${source}`);
  }

  const files = current.isFile() && fs.statSync(source).isFile();
  if (!(files && fs.readFileSync(target).equals(fs.readFileSync(source)))) {
    let detail = 'Not a regular file';
    if (current.isSymbolicLink()) detail = `Currently a link to ${fs.readlinkSync(target)}`;
    else if (current.isDirectory()) detail = `Directory containing:\n${fs.readdirSync(target).sort().join('\n')}`;
    else if (files) detail = diff(target, source);
    else if (current.isFile()) detail = 'Currently a regular file (source is a directory)';
    if (!(await ask(`Replace ${target} with a link to ${source}?`, detail))) return 'skipped';
  }

  const backup = `${target}.relay-bak-${stamp(now)}`;
  // rename would silently clobber an earlier backup made in the same second.
  if (fs.lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`Backup already exists: ${backup}`);
  fs.renameSync(target, backup);
  try {
    fs.symlinkSync(source, target);
  } catch (error) {
    fs.renameSync(backup, target);
    throw error;
  }
  return 'replaced';
}

export function stamp(d: Date): string {
  const parts = [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
  return d.getFullYear() + parts.map((n) => String(n).padStart(2, '0')).join('');
}

function diff(oldFile: string, newFile: string): string {
  const a = fs.readFileSync(oldFile, 'utf8').split('\n');
  const b = fs.readFileSync(newFile, 'utf8').split('\n');
  // shortcut: the LCS table is O(lines^2); use a Myers diff if large files ever need one.
  if (a.length * b.length > 4_000_000) return 'Files differ (too large to diff)';

  // lcs[i][j] = common lines between a.slice(i) and b.slice(j)
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const out = [`--- ${oldFile}`, `+++ ${newFile}`];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i++]}`);
      j++;
    } else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
      out.push(`-${a[i++]}`);
    } else {
      out.push(`+${b[j++]}`);
    }
  }
  return out.join('\n');
}
