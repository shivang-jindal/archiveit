import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeEntryName,
  assertSafeSymlinkTarget,
  resolveInside,
} from '../src/safety.ts';
import { ArchiveError } from '../src/errors.ts';

test('safe names are normalized', () => {
  assert.equal(assertSafeEntryName('a/b.txt'), 'a/b.txt');
  assert.equal(assertSafeEntryName('./a//b.txt'), 'a/b.txt');
  assert.equal(assertSafeEntryName('dir\\sub\\file.txt'), 'dir/sub/file.txt');
  assert.equal(assertSafeEntryName('unicode/ünïcode-文件.txt'), 'unicode/ünïcode-文件.txt');
});

test('parent traversal is rejected', () => {
  assert.throws(() => assertSafeEntryName('../evil.txt'), ArchiveError);
  assert.throws(() => assertSafeEntryName('a/../../evil.txt'), ArchiveError);
  assert.throws(() => assertSafeEntryName('a\\..\\evil.txt'), ArchiveError);
  assert.throws(() => assertSafeEntryName('..'), ArchiveError);
});

test('absolute paths are rejected', () => {
  assert.throws(() => assertSafeEntryName('/etc/passwd'), ArchiveError);
  assert.throws(() => assertSafeEntryName('C:\\Windows\\evil.dll'), ArchiveError);
  assert.throws(() => assertSafeEntryName('C:evil.txt'), ArchiveError);
  assert.throws(() => assertSafeEntryName('\\\\server\\share\\evil'), ArchiveError);
});

test('Windows device names, ADS and trailing dots are rejected on win32', () => {
  for (const name of ['dir/CON.txt', 'dir/file.txt:evil', 'dir/name.', 'dir/name ', 'dir/LPT1']) {
    assert.throws(() => assertSafeEntryName(name, 'win32'), ArchiveError, name);
  }
  assert.equal(assertSafeEntryName('dir/name.', 'linux'), 'dir/name.');
});

test('NUL bytes and empty names are rejected', () => {
  assert.throws(() => assertSafeEntryName('a\0b'), ArchiveError);
  assert.throws(() => assertSafeEntryName(''), ArchiveError);
});

test('resolveInside refuses escapes', () => {
  const root = path.join(os.tmpdir(), 'archiveit-root');
  assert.equal(resolveInside(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.throws(() => resolveInside(root, '../evil'), ArchiveError);
});

test('symlink targets must stay inside', () => {
  const root = path.join(os.tmpdir(), 'archiveit-root');
  assert.doesNotThrow(() => assertSafeSymlinkTarget(root, 'dir/link', '../inside.txt'));
  assert.throws(() => assertSafeSymlinkTarget(root, 'link', '../../outside.txt'), ArchiveError);
  assert.throws(() => assertSafeSymlinkTarget(root, 'link', '/etc/passwd'), ArchiveError);
  if (process.platform === 'win32') {
    // A drive path is only absolute on Windows; on POSIX it is a weird relative name.
    assert.throws(() => assertSafeSymlinkTarget(root, 'link', 'C:\\Windows\\System32'), ArchiveError);
  }
});
