import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, runCli, writeFile } from './helpers.ts';

test('--help prints usage and exits 0', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['--help'], dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /archiveit create/);
});

test('--version prints the version', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['--version'], dir);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^archiveit \d+\.\d+\.\d+/);
});

test('no arguments is a usage error (exit 2)', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli([], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /missing command/);
});

test('unknown command exits 2', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['frobnicate'], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown command/);
});

test('unknown option exits 2', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['list', '--bogus'], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown option/);
});

test('extract without --out exits 2', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'a.txt', 'a');
  const archive = path.join(dir, 'a.zip');
  await runCli(['create', archive, path.join(dir, 'a.txt')], dir);
  const result = await runCli(['extract', archive], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--out/);
});

test('create refuses an unknown archive extension', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'a.txt', 'a');
  const result = await runCli(['create', path.join(dir, 'a.rar'), path.join(dir, 'a.txt')], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /must end with/);
});

test('verify refuses tar.gz input with a usage error', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'a.txt', 'a');
  const archive = path.join(dir, 'a.tar.gz');
  assert.equal((await runCli(['create', archive, path.join(dir, 'a.txt')], dir)).code, 0);
  const result = await runCli(['verify', archive], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /zip archives only/);
});

test('list on a missing archive exits 1', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['list', path.join(dir, 'missing.zip')], dir);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /archive not found/);
});

test('list rejects a file that is not an archive', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'plain.txt', 'not an archive');
  const result = await runCli(['list', path.join(dir, 'plain.txt')], dir);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unrecognised archive format/);
});
