import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createZipFile,
  extractZip,
  readZipDirectory,
  verifyZip,
} from '../src/zip.ts';
import { crc32 } from '../src/crc32.ts';
import { ArchiveError } from '../src/errors.ts';
import {
  corruptEntryData,
  makeTempDir,
  patchCentralCrc,
  pseudoRandom,
} from './helpers.ts';

test('writeZip produces a readable central directory', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'a.zip');
  await createZipFile(
    [
      { name: 'dir', kind: 'dir' },
      { name: 'dir/hello.txt', kind: 'file', data: Buffer.from('hello world') },
      { name: 'empty.bin', kind: 'file', data: Buffer.alloc(0) },
    ],
    archive,
  );
  const metas = readZipDirectory(archive);
  assert.deepEqual(
    metas.map((meta) => meta.name),
    ['dir/', 'dir/hello.txt', 'empty.bin'],
  );
  assert.equal(metas[1]!.size, 11);
  assert.equal(metas[1]!.crc, crc32(Buffer.from('hello world')));
});

test('a failed create keeps the previous archive', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'keep.zip');
  fs.writeFileSync(archive, 'previous archive');
  async function* failing() {
    yield { name: 'a.txt', kind: 'file' as const, data: Buffer.from('a') };
    throw new Error('source vanished');
  }
  await assert.rejects(createZipFile(failing(), archive), /source vanished/);
  assert.equal(fs.readFileSync(archive, 'utf8'), 'previous archive');
  assert.deepEqual(fs.readdirSync(dir), ['keep.zip']);
});

test('readZipDirectory rejects a truncated central directory entry', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'truncated.zip');
  await createZipFile([{ name: 'a.txt', kind: 'file', data: Buffer.from('a') }], archive);
  const bytes = fs.readFileSync(archive);
  const eocd = bytes.length - 22;
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  bytes.writeUInt16LE(0xffff, centralOffset + 30); // extra field length
  fs.writeFileSync(archive, bytes);
  assert.throws(() => readZipDirectory(archive), /truncated central directory/);
});

test('compressible data is deflated, incompressible data is stored', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'methods.zip');
  await createZipFile(
    [
      { name: 'text.txt', kind: 'file', data: Buffer.from('compress me '.repeat(5000)) },
      { name: 'random.bin', kind: 'file', data: pseudoRandom(7, 4096) },
    ],
    archive,
  );
  const [text, random] = readZipDirectory(archive);
  assert.equal(text!.method, 8);
  assert.ok(text!.compressedSize < text!.size);
  assert.equal(random!.method, 0);
  assert.equal(random!.compressedSize, random!.size);
});

test('an empty zip is valid and readable', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'empty.zip');
  const result = await createZipFile([], archive);
  assert.equal(result.entries, 0);
  assert.deepEqual(readZipDirectory(archive), []);
  const verified = await verifyZip(archive);
  assert.equal(verified.issues.length, 0);
});

test('extractZip refuses ../ traversal before writing anything', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil.zip');
  await createZipFile([{ name: '../evil.txt', kind: 'file', data: Buffer.from('evil') }], archive);
  const out = path.join(dir, 'out');
  await assert.rejects(extractZip(archive, out), ArchiveError);
  assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
  assert.equal(fs.existsSync(out), false);
});

test('extractZip refuses absolute entry names', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil-abs.zip');
  await createZipFile(
    [
      { name: '/absolute/evil.txt', kind: 'file', data: Buffer.from('evil') },
      { name: 'C:\\evil.txt', kind: 'file', data: Buffer.from('evil') },
    ],
    archive,
  );
  await assert.rejects(extractZip(archive, path.join(dir, 'out')), /absolute path/);
});

test('extractZip refuses a symlink pointing outside the output directory', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil-link.zip');
  await createZipFile(
    [{ name: 'link', kind: 'symlink', data: Buffer.from('../../outside.txt'), mode: 0o120777 }],
    archive,
  );
  await assert.rejects(extractZip(archive, path.join(dir, 'out')), /symlink escapes/);
});

test('extractZip refuses to overwrite existing files unless forced', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'a.zip');
  await createZipFile([{ name: 'a.txt', kind: 'file', data: Buffer.from('new') }], archive);
  const out = path.join(dir, 'out');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'a.txt'), 'old');
  await assert.rejects(extractZip(archive, out), /--force/);
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'old');
  const result = await extractZip(archive, out, { force: true });
  assert.equal(result.files, 1);
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'new');
});

test('verifyZip passes a good archive and reports a bad CRC', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'verify.zip');
  await createZipFile(
    [
      { name: 'good.txt', kind: 'file', data: Buffer.from('good data') },
      { name: 'bad.txt', kind: 'file', data: Buffer.from('bad data') },
    ],
    archive,
  );
  const good = await verifyZip(archive);
  assert.deepEqual(good.issues, []);
  patchCentralCrc(archive, 'bad.txt');
  const bad = await verifyZip(archive);
  assert.equal(bad.issues.length, 1);
  assert.equal(bad.issues[0]!.name, 'bad.txt');
  assert.match(bad.issues[0]!.reason, /CRC mismatch/);
});

test('verifyZip reports an entry whose compressed data is corrupt', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'corrupt-data.zip');
  await createZipFile(
    [{ name: 'payload.txt', kind: 'file', data: Buffer.from('compress me '.repeat(2000)) }],
    archive,
  );
  corruptEntryData(archive, 'payload.txt');
  const result = await verifyZip(archive);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0]!.name, 'payload.txt');
});
