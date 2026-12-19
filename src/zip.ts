import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from './crc32.ts';
import { ArchiveError } from './errors.ts';
import {
  assertSafeEntryName,
  assertSafeSymlinkTarget,
  createSymlink,
  removeExistingEntry,
  resolveInside,
  safeMkdir,
} from './safety.ts';

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;

const VERSION_NEEDED = 20;
const VERSION_MADE_BY = (3 << 8) | VERSION_NEEDED;

function toDosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
  };
}

function fromDosDateTime(time: number, date: number): Date {
  return new Date(
    1980 + ((date >> 9) & 0x7f),
    ((date >> 5) & 0x0f) - 1,
    date & 0x1f,
    (time >> 11) & 0x1f,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  );
}

function hex(value: number): string {
  return value.toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface ZipEntryInput {
  /** POSIX entry name without a trailing slash ("dir" not "dir/"). */
  name: string;
  kind: 'file' | 'dir' | 'symlink';
  data?: Buffer;
  mtime?: Date;
  /** Unix mode bits including the file type, e.g. 0o100644. */
  mode?: number;
}

export interface ZipWriteResult {
  entries: number;
  totalSize: number;
  totalPacked: number;
  bytesWritten: number;
}

/**
 * Write a real zip: local file headers + data, central directory, EOCD.
 * Entries are compressed with deflateRaw and stored when that would not help.
 */
export async function writeZip(
  entries: Iterable<ZipEntryInput> | AsyncIterable<ZipEntryInput>,
  write: (chunk: Buffer) => void,
): Promise<ZipWriteResult> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  let totalSize = 0;
  let totalPacked = 0;

  const emit = (chunk: Buffer): void => {
    write(chunk);
    offset += chunk.length;
  };

  for await (const entry of entries) {
    const isDir = entry.kind === 'dir';
    const name = isDir ? `${entry.name.replace(/\/+$/, '')}/` : entry.name;
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = entry.data ?? Buffer.alloc(0);
    const crc = crc32(raw);

    let method = METHOD_STORE;
    let packed = raw;
    if (!isDir && raw.length > 0) {
      const deflated = zlib.deflateRawSync(raw);
      if (deflated.length < raw.length) {
        method = METHOD_DEFLATE;
        packed = deflated;
      }
    }

    if (raw.length >= ZIP64_SENTINEL_32 || packed.length >= ZIP64_SENTINEL_32) {
      throw new ArchiveError(`entry too large for a non-zip64 archive (4 GiB limit): ${name}`);
    }
    if (offset >= ZIP64_SENTINEL_32) {
      throw new ArchiveError('archive too large for a non-zip64 archive (4 GiB limit)');
    }
    if (count >= ZIP64_SENTINEL_16) {
      throw new ArchiveError('too many entries for a non-zip64 archive (65535 limit)');
    }

    const { time, date } = toDosDateTime(entry.mtime ?? new Date());
    const mode = entry.mode ?? (isDir ? 0o40755 : entry.kind === 'symlink' ? 0o120777 : 0o100644);
    const external = ((mode << 16) | (isDir ? 0x10 : 0)) >>> 0;
    const localOffset = offset;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    emit(local);
    if (packed.length > 0) emit(packed);

    const centralEntry = Buffer.alloc(46 + nameBytes.length);
    centralEntry.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
    centralEntry.writeUInt16LE(VERSION_MADE_BY, 4);
    centralEntry.writeUInt16LE(VERSION_NEEDED, 6);
    centralEntry.writeUInt16LE(FLAG_UTF8, 8);
    centralEntry.writeUInt16LE(method, 10);
    centralEntry.writeUInt16LE(time, 12);
    centralEntry.writeUInt16LE(date, 14);
    centralEntry.writeUInt32LE(crc, 16);
    centralEntry.writeUInt32LE(packed.length, 20);
    centralEntry.writeUInt32LE(raw.length, 24);
    centralEntry.writeUInt16LE(nameBytes.length, 28);
    centralEntry.writeUInt16LE(0, 30);
    centralEntry.writeUInt16LE(0, 32);
    centralEntry.writeUInt16LE(0, 34);
    centralEntry.writeUInt16LE(0, 36);
    centralEntry.writeUInt32LE(external, 38);
    centralEntry.writeUInt32LE(localOffset, 42);
    nameBytes.copy(centralEntry, 46);
    central.push(centralEntry);

    count++;
    totalSize += raw.length;
    totalPacked += packed.length;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const entry of central) {
    emit(entry);
    centralSize += entry.length;
  }
  if (centralOffset >= ZIP64_SENTINEL_32 || centralSize >= ZIP64_SENTINEL_32) {
    throw new ArchiveError('archive too large for a non-zip64 archive (4 GiB limit)');
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  emit(eocd);

  return { entries: count, totalSize, totalPacked, bytesWritten: offset };
}

/** Write a zip to disk; a failed write never leaves a partial archive behind. */
export async function createZipFile(
  entries: AsyncIterable<ZipEntryInput> | Iterable<ZipEntryInput>,
  outPath: string,
): Promise<ZipWriteResult> {
  const tempPath = `${outPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outputFd = fs.openSync(tempPath, 'w');
  let fd: number | null = outputFd;
  let committed = false;
  try {
    const result = await writeZip(entries, (chunk) => {
      fs.writeSync(outputFd, chunk);
    });
    fs.closeSync(outputFd);
    fd = null;
    fs.renameSync(tempPath, outPath);
    committed = true;
    return result;
  } finally {
    if (fd !== null) fs.closeSync(fd);
    if (!committed) fs.rmSync(tempPath, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface ZipEntryMeta {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  mode: number;
  isDir: boolean;
  isSymlink: boolean;
  mtime: Date;
}

function readFully(fd: number, target: Buffer, position: number): void {
  let done = 0;
  while (done < target.length) {
    const read = fs.readSync(fd, target, done, target.length - done, position + done);
    if (read === 0) throw new ArchiveError('unexpected end of file');
    done += read;
  }
}

/** Parse the central directory of a zip file. */
export function readZipDirectory(archivePath: string): ZipEntryMeta[] {
  const fd = fs.openSync(archivePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 22) throw new ArchiveError(`${archivePath}: not a zip archive (file too small)`);
    const tailLength = Math.min(fileSize, 22 + 0xffff);
    const tail = Buffer.alloc(tailLength);
    readFully(fd, tail, fileSize - tailLength);

    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== EOCD_SIG) continue;
      // Accept only a record whose comment length reaches the end of the file,
      // so a comment containing the signature cannot shadow the real record.
      if (i + 22 + tail.readUInt16LE(i + 20) === tailLength) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      throw new ArchiveError(`${archivePath}: not a zip archive (no end-of-central-directory record)`);
    }

    const eocdAbsolute = fileSize - tailLength + eocd;
    const diskNumber = tail.readUInt16LE(eocd + 4);
    const centralDisk = tail.readUInt16LE(eocd + 6);
    const entryCount = tail.readUInt16LE(eocd + 10);
    const centralSize = tail.readUInt32LE(eocd + 12);
    const centralOffset = tail.readUInt32LE(eocd + 16);

    if (diskNumber !== 0 || centralDisk !== 0) {
      throw new ArchiveError(`${archivePath}: multi-disk zip archives are not supported`);
    }
    if (
      entryCount === ZIP64_SENTINEL_16 ||
      centralSize === ZIP64_SENTINEL_32 ||
      centralOffset === ZIP64_SENTINEL_32
    ) {
      throw new ArchiveError(`${archivePath}: zip64 archives are not supported (see README limits)`);
    }
    if (centralOffset + centralSize > eocdAbsolute) {
      throw new ArchiveError(`${archivePath}: corrupt zip (central directory out of bounds)`);
    }

    const directory = Buffer.alloc(centralSize);
    readFully(fd, directory, centralOffset);

    const entries: ZipEntryMeta[] = [];
    let pos = 0;
    for (let index = 0; index < entryCount; index++) {
      if (pos + 46 > directory.length) {
        throw new ArchiveError(`${archivePath}: corrupt zip (truncated central directory)`);
      }
      if (directory.readUInt32LE(pos) !== CENTRAL_HEADER_SIG) {
        throw new ArchiveError(`${archivePath}: corrupt zip (bad central directory signature)`);
      }
      const flags = directory.readUInt16LE(pos + 8);
      const method = directory.readUInt16LE(pos + 10);
      const time = directory.readUInt16LE(pos + 12);
      const date = directory.readUInt16LE(pos + 14);
      const crc = directory.readUInt32LE(pos + 16);
      const compressedSize = directory.readUInt32LE(pos + 20);
      const size = directory.readUInt32LE(pos + 24);
      const nameLength = directory.readUInt16LE(pos + 28);
      const extraLength = directory.readUInt16LE(pos + 30);
      const commentLength = directory.readUInt16LE(pos + 32);
      const externalAttributes = directory.readUInt32LE(pos + 38);
      const localOffset = directory.readUInt32LE(pos + 42);
      if (pos + 46 + nameLength + extraLength + commentLength > directory.length) {
        throw new ArchiveError(`${archivePath}: corrupt zip (truncated central directory)`);
      }
      const name = directory.toString('utf8', pos + 46, pos + 46 + nameLength);
      pos += 46 + nameLength + extraLength + commentLength;

      if (
        compressedSize === ZIP64_SENTINEL_32 ||
        size === ZIP64_SENTINEL_32 ||
        localOffset === ZIP64_SENTINEL_32
      ) {
        throw new ArchiveError(`${archivePath}: zip64 archives are not supported (see README limits)`);
      }
      if (localOffset + 30 > fileSize) {
        throw new ArchiveError(`${archivePath}: corrupt zip (entry offset out of bounds)`);
      }

      const mode = externalAttributes >>> 16;
      entries.push({
        name,
        method,
        flags,
        crc,
        compressedSize,
        size,
        localOffset,
        mode,
        isDir: /[\\/]$/.test(name) || (externalAttributes & 0x10) !== 0,
        isSymlink: (mode & 0o170000) === 0o120000,
        mtime: fromDosDateTime(time, date),
      });
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function readDataStart(fd: number, meta: ZipEntryMeta, label: string): number {
  const local = Buffer.alloc(30);
  readFully(fd, local, meta.localOffset);
  if (local.readUInt32LE(0) !== LOCAL_HEADER_SIG) {
    throw new ArchiveError(`${label}: corrupt zip (bad local header for "${meta.name}")`);
  }
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  return meta.localOffset + 30 + nameLength + extraLength;
}

/**
 * Stream one entry through inflate into `onChunk`, returning the CRC and byte
 * count actually seen.
 */
async function pumpEntry(
  archivePath: string,
  meta: ZipEntryMeta,
  dataStart: number,
  onChunk: (chunk: Buffer) => void,
): Promise<{ crc: number; bytes: number }> {
  const state = { crc: 0, bytes: 0 };
  if (meta.compressedSize === 0) return state;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      state.crc = crc32(chunk, state.crc);
      state.bytes += chunk.length;
      try {
        onChunk(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  try {
    await pipeline(
      fs.createReadStream(archivePath, {
        start: dataStart,
        end: dataStart + meta.compressedSize - 1,
      }),
      meta.method === METHOD_DEFLATE ? zlib.createInflateRaw() : new PassThrough(),
      counter,
    );
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError(
      `${archivePath}: cannot read entry "${meta.name}": ${(error as Error).message}`,
    );
  }
  return state;
}

async function readEntryBuffer(
  archivePath: string,
  meta: ZipEntryMeta,
  dataStart: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const state = await pumpEntry(archivePath, meta, dataStart, (chunk) => {
    chunks.push(Buffer.from(chunk));
  });
  if (state.crc !== meta.crc) {
    throw new ArchiveError(`${archivePath}: corrupt entry "${meta.name}" (CRC mismatch)`);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Extract / verify
// ---------------------------------------------------------------------------

export interface ZipExtractResult {
  entries: number;
  files: number;
  dirs: number;
  links: number;
  skippedLinks: number;
}

export async function extractZip(
  archivePath: string,
  outDir: string,
  options: { force?: boolean } = {},
): Promise<ZipExtractResult> {
  const metas = readZipDirectory(archivePath);
  const root = path.resolve(outDir);
  const fd = fs.openSync(archivePath, 'r');
  try {
    interface Planned {
      meta: ZipEntryMeta;
      rel: string;
      target: string;
      linkTarget?: string;
    }
    const planned: Planned[] = [];
    for (const meta of metas) {
      if ((meta.flags & FLAG_ENCRYPTED) !== 0) {
        throw new ArchiveError(`${archivePath}: encrypted entries are not supported ("${meta.name}")`);
      }
      if (meta.method !== METHOD_STORE && meta.method !== METHOD_DEFLATE) {
        throw new ArchiveError(
          `${archivePath}: unsupported compression method ${meta.method} for "${meta.name}"`,
        );
      }
      const rel = assertSafeEntryName(meta.name);
      const target = resolveInside(root, rel);
      let linkTarget: string | undefined;
      if (meta.isSymlink) {
        const dataStart = readDataStart(fd, meta, archivePath);
        linkTarget = (await readEntryBuffer(archivePath, meta, dataStart)).toString('utf8');
        assertSafeSymlinkTarget(root, rel, linkTarget);
      }
      planned.push({ meta, rel, target, linkTarget });
    }

    if (!options.force) {
      const conflicts = planned.filter(({ meta, target }) => {
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat) return false;
        return meta.isDir ? !stat.isDirectory() : true;
      });
      if (conflicts.length > 0) {
        throw new ArchiveError(
          `refusing to overwrite ${conflicts.length} existing path(s), e.g. "${conflicts[0]!.target}" (pass --force to overwrite)`,
        );
      }
    }

    fs.mkdirSync(root, { recursive: true });
    let files = 0;
    let dirs = 0;
    let links = 0;
    let skippedLinks = 0;
    for (const { meta, rel, target, linkTarget } of planned) {
      if (meta.isDir) {
        safeMkdir(root, rel);
        dirs++;
        continue;
      }
      safeMkdir(root, path.posix.dirname(rel));
      if (meta.isSymlink) {
        if (fs.lstatSync(target, { throwIfNoEntry: false })) removeExistingEntry(target);
        if (createSymlink(linkTarget!, target)) links++;
        else skippedLinks++;
        continue;
      }
      if (fs.lstatSync(target, { throwIfNoEntry: false })) removeExistingEntry(target);
      const out = fs.openSync(target, 'w');
      try {
        const dataStart = readDataStart(fd, meta, archivePath);
        const state = await pumpEntry(archivePath, meta, dataStart, (chunk) => {
          fs.writeSync(out, chunk);
        });
        if (state.crc !== meta.crc) {
          throw new ArchiveError(`${archivePath}: corrupt entry "${meta.name}" (CRC mismatch)`);
        }
        if (state.bytes !== meta.size) {
          throw new ArchiveError(`${archivePath}: corrupt entry "${meta.name}" (size mismatch)`);
        }
      } catch (error) {
        fs.closeSync(out);
        fs.rmSync(target, { force: true });
        throw error;
      }
      fs.closeSync(out);
      files++;
    }
    return { entries: planned.length, files, dirs, links, skippedLinks };
  } finally {
    fs.closeSync(fd);
  }
}

export interface ZipVerifyIssue {
  name: string;
  reason: string;
}

export interface ZipVerifyResult {
  checked: number;
  issues: ZipVerifyIssue[];
}

/** Check the CRC of every entry; corrupt entries are reported, not thrown. */
export async function verifyZip(archivePath: string): Promise<ZipVerifyResult> {
  const metas = readZipDirectory(archivePath);
  const fd = fs.openSync(archivePath, 'r');
  try {
    const issues: ZipVerifyIssue[] = [];
    let checked = 0;
    for (const meta of metas) {
      if (meta.isDir) continue;
      if ((meta.flags & FLAG_ENCRYPTED) !== 0) {
        issues.push({ name: meta.name, reason: 'encrypted entries cannot be verified' });
        continue;
      }
      if (meta.method !== METHOD_STORE && meta.method !== METHOD_DEFLATE) {
        issues.push({ name: meta.name, reason: `unsupported compression method ${meta.method}` });
        continue;
      }
      checked++;
      const dataStart = readDataStart(fd, meta, archivePath);
      try {
        const state = await pumpEntry(archivePath, meta, dataStart, () => {});
        if (state.crc !== meta.crc) {
          issues.push({
            name: meta.name,
            reason: `CRC mismatch (expected 0x${hex(meta.crc)}, got 0x${hex(state.crc)})`,
          });
        } else if (state.bytes !== meta.size) {
          issues.push({
            name: meta.name,
            reason: `size mismatch (expected ${meta.size} bytes, got ${state.bytes})`,
          });
        }
      } catch (error) {
        issues.push({
          name: meta.name,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { checked, issues };
  } finally {
    fs.closeSync(fd);
  }
}
