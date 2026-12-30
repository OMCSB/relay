import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureLink, type Ask } from '../src/links.ts';

const now = new Date(2026, 11, 30, 15, 30, 0);
const never: Ask = async () => assert.fail('ask must not be called');
const yes: Ask = async () => true;

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const source = path.join(tmp, 'source.md');
  const target = path.join(tmp, 'account', 'target.md');
  fs.writeFileSync(source, 'same\nnew line\n');
  fs.mkdirSync(path.dirname(target));
  return { tmp, source, target, backup: `${target}.relay-bak-20261230153000` };
}

test('creates a missing link', async () => {
  const { tmp, source } = setup();
  const target = path.join(tmp, 'deep', 'er', 'target.md');
  assert.equal(await ensureLink(target, source, never), 'created');
  assert.equal(fs.readlinkSync(target), source);
});

test('leaves a correct link alone', async () => {
  const { source, target } = setup();
  fs.symlinkSync(source, target);
  assert.equal(await ensureLink(target, source, never), 'ok');
});

test('replaces an identical file without asking', async () => {
  const { source, target, backup } = setup();
  fs.copyFileSync(source, target);
  assert.equal(await ensureLink(target, source, never, now), 'replaced');
  assert.equal(fs.readlinkSync(target), source);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'same\nnew line\n');
});

test('asks before replacing a different file, shows a diff', async () => {
  const { source, target, backup } = setup();
  fs.writeFileSync(target, 'same\nold line\n');
  let asked: string[] = [];
  const result = await ensureLink(target, source, async (question, detail) => {
    asked = [question, detail];
    return false;
  }, now);
  assert.equal(result, 'skipped');
  assert.equal(asked[0], `Replace ${target} with a link to ${source}?`);
  assert.match(asked[1], /^ same$/m);
  assert.match(asked[1], /^-old line$/m);
  assert.match(asked[1], /^\+new line$/m);
  assert.equal(fs.lstatSync(target).isFile(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'same\nold line\n');
  assert.equal(fs.existsSync(backup), false);
});

test('backs up a real directory instead of deleting it', async () => {
  const { source, target, backup } = setup();
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'a.md'), 'keep me');
  let detail = '';
  const result = await ensureLink(target, source, async (_q, d) => {
    detail = d;
    return true;
  }, now);
  assert.equal(result, 'replaced');
  assert.match(detail, /a\.md/);
  assert.equal(fs.readlinkSync(target), source);
  assert.equal(fs.readFileSync(path.join(backup, 'a.md'), 'utf8'), 'keep me');
});

test('asks before replacing another symlink and names its old target', async () => {
  const { tmp, source, target, backup } = setup();
  const old = path.join(tmp, 'gone.md');
  fs.symlinkSync(old, target);
  let detail = '';
  const result = await ensureLink(target, source, async (_q, d) => {
    detail = d;
    return true;
  }, now);
  assert.equal(result, 'replaced');
  assert.ok(detail.includes(old));
  assert.equal(fs.readlinkSync(backup), old);
});

test('throws on a missing source', async () => {
  const { tmp, target } = setup();
  const source = path.join(tmp, 'nope');
  await assert.rejects(ensureLink(target, source, never), { message: `Missing source: ${source}` });
});

test('does not move the source when the target is the same file via a linked parent', async () => {
  const { tmp, source } = setup();
  const alias = path.join(tmp, 'alias');
  fs.symlinkSync(tmp, alias);
  assert.equal(await ensureLink(path.join(alias, 'source.md'), source, never, now), 'ok');
  assert.equal(fs.lstatSync(source).isFile(), true);
});

test('refuses to replace a directory that contains the source', async () => {
  const { target } = setup();
  fs.mkdirSync(target);
  const source = path.join(target, 'inner.md');
  fs.writeFileSync(source, 'x');
  await assert.rejects(ensureLink(target, source, yes, now), /contains/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'x');
});

test('never overwrites an existing backup', async () => {
  const { source, target, backup } = setup();
  fs.writeFileSync(target, 'current');
  fs.writeFileSync(backup, 'earlier');
  await assert.rejects(ensureLink(target, source, yes, now), /Backup already exists/);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'earlier');
  assert.equal(fs.readFileSync(target, 'utf8'), 'current');
});

test('puts the original back when linking fails', async (t) => {
  const { source, target, backup } = setup();
  fs.writeFileSync(target, 'current');
  t.mock.method(fs, 'symlinkSync', () => {
    throw new Error('EPERM');
  });
  await assert.rejects(ensureLink(target, source, yes, now), /EPERM/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'current');
  assert.equal(fs.existsSync(backup), false);
});

test('says so when a regular file would be replaced by a directory', async () => {
  const { tmp, target } = setup();
  const source = path.join(tmp, 'dir');
  fs.mkdirSync(source);
  fs.writeFileSync(target, 'current');
  let detail = '';
  await ensureLink(target, source, async (_q, d) => {
    detail = d;
    return false;
  });
  assert.equal(detail, 'Currently a regular file (source is a directory)');
});
