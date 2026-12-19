import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hashTree, makeTempDir, patchCentralCrc, pseudoRandom, runCli, writeFile } from './helpers.ts';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'sample');

/**
 * Copy the committed fixtures into a temp dir and add the cases a fixture
 * cannot carry in git: an empty directory, a large incompressible file and a
 * large compressible one.
 */
function buildSource(t: { after: (fn: () => void) => void }): { dir: string; source: string } {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'sample');
  fs.cpSync(FIXTURES, source, { recursive: true });
  fs.mkdirSync(path.join(source, 'empty-dir'), { recursive: true });
  writeFile(source, 'generated/large-random.bin', pseudoRandom(42, 2 * 1024 * 1024));
  writeFile(source, 'generated/large-text.txt', Buffer.from('compress me please '.repeat(80000)));
  return { dir, source };
}

for (const format of ['zip', 'tar.gz'] as const) {
  test(`round trip: create -> list -> extract -> compare hashes (${format})`, async (t) => {
    const { dir, source } = buildSource(t);
    const archive = path.join(dir, `bundle.${format}`);

    const created = await runCli(['create', archive, source], dir);
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, /created /);

    const listed = await runCli(['list', archive], dir);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /sample\/hello\.txt/);
    assert.match(listed.stdout, /ünïcode-文件\.txt/);
    assert.match(listed.stdout, /large-random\.bin/);
    assert.match(listed.stdout, /entries,/);

    const out = path.join(dir, 'out');
    const extracted = await runCli(['extract', archive, '--out', out], dir);
    assert.equal(extracted.code, 0, extracted.stderr);

    const expected = hashTree(source);
    const actual = hashTree(path.join(out, 'sample'));
    assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
    for (const [rel, hash] of expected) {
      assert.equal(actual.get(rel), hash, `content mismatch: ${rel}`);
    }
    assert.equal(fs.statSync(path.join(out, 'sample', 'empty-dir')).isDirectory(), true);
  });

  test(`--exclude keeps matching entries out (${format})`, async (t) => {
    const { dir, source } = buildSource(t);
    const archive = path.join(dir, `filtered.${format}`);
    const result = await runCli(
      ['create', archive, source, '--exclude', '*.log', '--exclude', 'generated'],
      dir,
    );
    assert.equal(result.code, 0, result.stderr);

    const listed = await runCli(['list', archive], dir);
    assert.doesNotMatch(listed.stdout, /skip\.log/);
    assert.doesNotMatch(listed.stdout, /generated/);
    assert.match(listed.stdout, /hello\.txt/);

    const out = path.join(dir, 'out');
    const extracted = await runCli(['extract', archive, '--out', out], dir);
    assert.equal(extracted.code, 0, extracted.stderr);
    assert.equal(fs.existsSync(path.join(out, 'sample', 'skip.log')), false);
    assert.equal(fs.existsSync(path.join(out, 'sample', 'hello.txt')), true);
  });
}

test('create reports a missing source with exit code 1', async (t) => {
  const dir = makeTempDir(t);
  const result = await runCli(['create', path.join(dir, 'out.zip'), path.join(dir, 'nope')], dir);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /source not found/);
});

test('creating an archive inside the source tree does not archive itself', async (t) => {
  const { dir, source } = buildSource(t);
  const archive = path.join(source, 'self.zip');
  const result = await runCli(['create', archive, source], dir);
  assert.equal(result.code, 0, result.stderr);
  const listed = await runCli(['list', archive], dir);
  assert.doesNotMatch(listed.stdout, /self\.zip/);
});

test('verify exits 1 and names the corrupt entry', async (t) => {
  const { dir, source } = buildSource(t);
  const archive = path.join(dir, 'verify.zip');
  const created = await runCli(['create', archive, source], dir);
  assert.equal(created.code, 0, created.stderr);

  const ok = await runCli(['verify', archive], dir);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /^OK:/);

  patchCentralCrc(archive, 'sample/hello.txt');
  const bad = await runCli(['verify', archive], dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /CORRUPT sample\/hello\.txt/);
});

test('extracting twice refuses without --force and succeeds with it', async (t) => {
  const { dir, source } = buildSource(t);
  const archive = path.join(dir, 'twice.zip');
  await runCli(['create', archive, source], dir);
  const out = path.join(dir, 'out');
  assert.equal((await runCli(['extract', archive, '--out', out], dir)).code, 0);
  const second = await runCli(['extract', archive, '--out', out], dir);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /--force/);
  const forced = await runCli(['extract', archive, '--out', out, '--force'], dir);
  assert.equal(forced.code, 0, forced.stderr);
});

test('an empty source directory round trips as a directory entry', async (t) => {
  const dir = makeTempDir(t);
  const source = path.join(dir, 'empty-src');
  fs.mkdirSync(source);
  for (const format of ['zip', 'tar.gz'] as const) {
    const archive = path.join(dir, `empty.${format}`);
    const created = await runCli(['create', archive, source], dir);
    assert.equal(created.code, 0, created.stderr);
    const out = path.join(dir, `out-${format}`);
    const extracted = await runCli(['extract', archive, '--out', out], dir);
    assert.equal(extracted.code, 0, extracted.stderr);
    assert.equal(fs.statSync(path.join(out, 'empty-src')).isDirectory(), true);
  }
});

test('a single file source is archived under its base name', async (t) => {
  const dir = makeTempDir(t);
  writeFile(dir, 'input/notes.txt', 'just one file\n');
  const archive = path.join(dir, 'single.zip');
  const created = await runCli(['create', archive, path.join(dir, 'input', 'notes.txt')], dir);
  assert.equal(created.code, 0, created.stderr);
  const out = path.join(dir, 'out');
  const extracted = await runCli(['extract', archive, '--out', out], dir);
  assert.equal(extracted.code, 0, extracted.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'notes.txt'), 'utf8'), 'just one file\n');
});
