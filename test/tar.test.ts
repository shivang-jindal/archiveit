import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createTarGz, createTarHeader, extractTarGz, parseTar, verifyTarGz } from '../src/tar.ts';
import type { TarCreateEntry } from '../src/tar.ts';
import { ArchiveError } from '../src/errors.ts';
import { buildTar, makeTempDir } from './helpers.ts';

async function* singleChunk(data: Buffer): AsyncGenerator<Buffer> {
  yield data;
}

test('tar header checksum is valid and carries the ustar magic', () => {
  const header = createTarHeader({ name: 'hello.txt', kind: 'file', size: 5, mtime: new Date(0) });
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  const stored = parseInt(header.toString('ascii', 148, 154), 8);
  assert.equal(stored, sum);
  assert.equal(header.toString('ascii', 257, 262), 'ustar');
  assert.equal(header.toString('utf8', 0, 9), 'hello.txt');
});

test('long names are split into the ustar prefix field and parse back', async () => {
  const longName = `${'very-long-directory-name/'.repeat(5)}file.txt`;
  const header = createTarHeader({ name: longName, kind: 'file', size: 0, mtime: new Date(0) });
  assert.notEqual(header.toString('utf8', 345, 345 + 1), '\0');
  const tar = Buffer.concat([header, Buffer.alloc(1024)]);
  const names: string[] = [];
  for await (const event of parseTar(singleChunk(tar))) {
    if (event.type === 'entry') names.push(event.header.name);
  }
  assert.deepEqual(names, [longName]);
});

test('a failed create keeps the previous tar.gz', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'keep.tar.gz');
  fs.writeFileSync(archive, 'previous archive');
  async function* failing(): AsyncGenerator<TarCreateEntry> {
    yield { name: 'd', kind: 'dir', size: 0, mtime: new Date(0), mode: 0o755, absolutePath: dir };
    throw new Error('source vanished');
  }
  await assert.rejects(createTarGz(failing(), archive), /source vanished/);
  assert.equal(fs.readFileSync(archive, 'utf8'), 'previous archive');
  assert.deepEqual(fs.readdirSync(dir), ['keep.tar.gz']);
});

test('verifyTarGz reads the whole archive', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'a.tar.gz');
  fs.writeFileSync(
    archive,
    zlib.gzipSync(
      buildTar([
        { header: { name: 'a.txt', kind: 'file', size: 5, mtime: new Date(0) }, data: Buffer.from('hello') },
        { header: { name: 'empty', kind: 'dir', mtime: new Date(0) } },
      ]),
    ),
  );
  assert.deepEqual(await verifyTarGz(archive), { entries: 2, totalSize: 5 });
});

test('parseTar returns entries with their data', async () => {
  const tar = buildTar([
    { header: { name: 'a/hello.txt', kind: 'file', size: 11, mtime: new Date(0) }, data: Buffer.from('hello world') },
    { header: { name: 'a/empty', kind: 'dir', mtime: new Date(0) } },
  ]);
  const names: string[] = [];
  const dataByName = new Map<string, string>();
  let current = '';
  for await (const event of parseTar(singleChunk(tar))) {
    if (event.type === 'entry') {
      current = event.header.name;
      names.push(current);
      dataByName.set(current, '');
    } else if (event.type === 'data') {
      dataByName.set(current, (dataByName.get(current) ?? '') + event.chunk.toString());
    }
  }
  assert.deepEqual(names, ['a/hello.txt', 'a/empty/']);
  assert.equal(dataByName.get('a/hello.txt'), 'hello world');
});

test('parseTar rejects a corrupt checksum', async () => {
  const header = createTarHeader({ name: 'x', kind: 'file', size: 1, mtime: new Date(0) });
  header[0] = header[0]! ^ 0xff;
  const tar = Buffer.concat([header, Buffer.from('a'), Buffer.alloc(511), Buffer.alloc(1024)]);
  await assert.rejects(async () => {
    for await (const event of parseTar(singleChunk(tar))) void event;
  }, ArchiveError);
});

test('parseTar rejects truncated entry data', async () => {
  const header = createTarHeader({ name: 'x', kind: 'file', size: 10, mtime: new Date(0) });
  const tar = Buffer.concat([header, Buffer.from('short')]);
  await assert.rejects(async () => {
    for await (const event of parseTar(singleChunk(tar))) void event;
  }, ArchiveError);
});

test('extractTarGz refuses ../ traversal and writes nothing', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil.tar.gz');
  fs.writeFileSync(
    archive,
    zlib.gzipSync(buildTar([{ header: { name: '../evil.txt', kind: 'file', size: 4 }, data: Buffer.from('evil') }])),
  );
  const out = path.join(dir, 'out');
  await assert.rejects(extractTarGz(archive, out), ArchiveError);
  assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
  assert.equal(fs.existsSync(out), false);
});

test('extractTarGz refuses absolute entry names', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil-abs.tar.gz');
  fs.writeFileSync(
    archive,
    zlib.gzipSync(buildTar([{ header: { name: '/absolute/evil.txt', kind: 'file', size: 4 }, data: Buffer.from('evil') }])),
  );
  await assert.rejects(extractTarGz(archive, path.join(dir, 'out')), /absolute path/);
});

test('extractTarGz refuses a symlink pointing outside', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'evil-link.tar.gz');
  fs.writeFileSync(
    archive,
    zlib.gzipSync(buildTar([{ header: { name: 'link', kind: 'symlink', linkname: '../../outside.txt' } }])),
  );
  await assert.rejects(extractTarGz(archive, path.join(dir, 'out')), /symlink escapes/);
});

test('extractTarGz refuses unsupported pax headers', async (t) => {
  const dir = makeTempDir(t);
  const archive = path.join(dir, 'pax.tar.gz');
  const tar = buildTar([{ header: { name: 'PaxHeader', kind: 'file', size: 0 }, data: Buffer.alloc(0) }]);
  tar[156] = 'x'.charCodeAt(0);
  // Recompute the checksum after changing the typeflag.
  tar.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += tar[i]!;
  tar.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  tar[154] = 0;
  tar[155] = 0x20;
  fs.writeFileSync(archive, zlib.gzipSync(tar));
  await assert.rejects(extractTarGz(archive, path.join(dir, 'out')), /pax/);
});
