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

test('verify accepts tar.gz input', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'a.txt', 'a');
  const archive = path.join(dir, 'a.tar.gz');
  assert.equal((await runCli(['create', archive, path.join(dir, 'a.txt')], dir)).code, 0);
  const result = await runCli(['verify', archive], dir);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /OK: .* verified/);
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

test('list --json emits a zip manifest', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'src/hello.txt', 'hello');
  const archive = path.join(dir, 'demo.zip');
  assert.equal((await runCli(['create', archive, path.join(dir, 'src')], dir)).code, 0);
  const result = await runCli(['list', archive, '--json'], dir);
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.archive, archive);
  assert.equal(manifest.format, 'zip');
  const file = manifest.entries.find((entry: { name: string }) => entry.name === 'src/hello.txt');
  assert.equal(file.type, 'file');
  assert.equal(file.size, 5);
  assert.equal(file.method, 'store');
  assert.equal(manifest.summary.totalSize, 5);
  assert.equal(manifest.summary.entries, manifest.entries.length);
  assert.match(result.stdout, /^\{\n {2}"archive"/);
});

test('list --json emits a tar.gz manifest', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'src/hello.txt', 'hello');
  const archive = path.join(dir, 'demo.tar.gz');
  assert.equal((await runCli(['create', archive, path.join(dir, 'src')], dir)).code, 0);
  const result = await runCli(['list', archive, '--json'], dir);
  assert.equal(result.code, 0, result.stderr);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.format, 'tar.gz');
  const file = manifest.entries.find((entry: { name: string }) => entry.name === 'src/hello.txt');
  assert.equal(file.type, 'file');
  assert.equal(file.size, 5);
  assert.equal(manifest.summary.totalSize, 5);
  assert.ok(manifest.summary.archiveSize > 0);
});

test('list --json keeps the exit code for a missing archive', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['list', path.join(dir, 'missing.zip'), '--json'], dir);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /archive not found/);
});

test('--json on other commands is a usage error', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'a.txt', 'a');
  const archive = path.join(dir, 'a.zip');
  assert.equal((await runCli(['create', archive, path.join(dir, 'a.txt')], dir)).code, 0);
  const result = await runCli(['verify', archive, '--json'], dir);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--json is only available for list/);
});

test('completions prints a script per shell', async (t) => {
  const dir = makeTempDir(t);
  for (const shell of ['bash', 'zsh', 'fish', 'pwsh']) {
    const result = await runCli(['completions', shell], dir);
    assert.equal(result.code, 0, shell);
    assert.match(result.stdout, /archiveit/, shell);
    for (const command of ['create', 'list', 'extract', 'verify']) {
      assert.ok(result.stdout.includes(command), `${shell} mentions ${command}`);
    }
  }
  const bad = await runCli(['completions', 'powershell'], dir);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown shell "powershell"/);
  const missing = await runCli(['completions'], dir);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /usage: archiveit completions/);
});

test('--help mentions completions and the JSON manifest', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['--help'], dir);
  assert.match(result.stdout, /archiveit completions/);
  assert.match(result.stdout, /--json/);
});
