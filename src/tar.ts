import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { finished } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import { ArchiveError } from './errors.ts';
import {
  assertSafeEntryName,
  assertSafeSymlinkTarget,
  createSymlink,
  removeExistingEntry,
  resolveInside,
  safeMkdir,
} from './safety.ts';

const BLOCK = 512;

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

export type TarEntryKind = 'file' | 'dir' | 'symlink' | 'hardlink';

export interface TarHeaderInput {
  name: string;
  kind: TarEntryKind;
  size?: number;
  mtime?: Date;
  mode?: number;
  linkname?: string;
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  const digits = length - 1;
  const octal = value.toString(8);
  if (octal.length > digits) {
    throw new ArchiveError(`value ${value} does not fit in a ${length}-byte ustar field`);
  }
  header.write(octal.padStart(digits, '0'), offset, digits, 'ascii');
  header[offset + digits] = 0;
}

function writeName(header: Buffer, name: string): void {
  const bytes = Buffer.from(name, 'utf8');
  if (bytes.length <= 100) {
    bytes.copy(header, 0);
    return;
  }
  for (let i = name.length - 1; i > 0; i--) {
    if (name[i] !== '/') continue;
    const prefix = Buffer.from(name.slice(0, i), 'utf8');
    const rest = Buffer.from(name.slice(i + 1), 'utf8');
    if (rest.length === 0) continue;
    if (prefix.length <= 155 && rest.length <= 100) {
      prefix.copy(header, 345);
      rest.copy(header, 0);
      return;
    }
  }
  throw new ArchiveError(
    `path is too long for the ustar format (max 100 bytes, or 155 + 100 split at a slash): ${name}`,
  );
}

const TYPE_FLAGS: Record<TarEntryKind, string> = {
  file: '0',
  dir: '5',
  symlink: '2',
  hardlink: '1',
};

/** Build a 512-byte ustar header with a correct checksum. */
export function createTarHeader(input: TarHeaderInput): Buffer {
  const header = Buffer.alloc(BLOCK);
  const isDir = input.kind === 'dir';
  const name = isDir && !input.name.endsWith('/') ? `${input.name}/` : input.name;
  writeName(header, name);
  const mode = input.mode ?? (isDir ? 0o755 : 0o644);
  writeOctal(header, 100, 8, mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, input.size ?? 0);
  writeOctal(header, 136, 12, Math.floor((input.mtime ?? new Date()).getTime() / 1000));
  header.write('ustar', 257, 5, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header[156] = TYPE_FLAGS[input.kind].charCodeAt(0);
  if (input.linkname !== undefined) {
    const linkBytes = Buffer.from(input.linkname, 'utf8');
    if (linkBytes.length > 100) {
      throw new ArchiveError(`link target is too long for the ustar format: ${input.linkname}`);
    }
    linkBytes.copy(header, 157);
  }
  // Checksum: fields are summed with the checksum field itself read as spaces.
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += header[i]!;
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type ParsedTarKind =
  | 'file'
  | 'dir'
  | 'symlink'
  | 'hardlink'
  | 'pax'
  | 'gnu-long'
  | 'fifo'
  | 'device'
  | 'other';

export interface TarEntryHeader {
  name: string;
  kind: ParsedTarKind;
  typeflag: string;
  size: number;
  mode: number;
  mtime: Date;
  linkname: string;
}

export type TarEvent =
  | { type: 'entry'; header: TarEntryHeader }
  | { type: 'data'; chunk: Buffer }
  | { type: 'end' };

function readString(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  return field.toString('utf8', 0, nul === -1 ? field.length : nul);
}

function readOctal(block: Buffer, offset: number, length: number): number {
  if ((block[offset]! & 0x80) !== 0) {
    throw new ArchiveError('unsupported tar field encoding (GNU base-256)');
  }
  const text = block.toString('ascii', offset, offset + length).replace(/[\0 ]+$/g, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new ArchiveError(`corrupt tar header (invalid octal field "${text}")`);
  }
  return parseInt(text, 8);
}

function classify(typeflag: string): ParsedTarKind {
  switch (typeflag) {
    case '0':
    case '\0':
      return 'file';
    case '5':
      return 'dir';
    case '2':
      return 'symlink';
    case '1':
      return 'hardlink';
    case 'x':
    case 'g':
      return 'pax';
    case 'L':
    case 'K':
      return 'gnu-long';
    case '6':
      return 'fifo';
    case '3':
    case '4':
      return 'device';
    default:
      return 'other';
  }
}

function parseHeader(block: Buffer): TarEntryHeader {
  const storedChecksum = readOctal(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  if (sum !== storedChecksum) {
    throw new ArchiveError('corrupt tar header (checksum mismatch)');
  }
  const magic = block.toString('ascii', 257, 262);
  const prefix = readString(block, 345, 155);
  let name = readString(block, 0, 100);
  if (prefix.length > 0 && magic === 'ustar') name = `${prefix}/${name}`;
  const typeflag = String.fromCharCode(block[156]!);
  return {
    name,
    kind: classify(typeflag),
    typeflag,
    size: readOctal(block, 124, 12),
    mode: readOctal(block, 100, 8),
    mtime: new Date(readOctal(block, 136, 12) * 1000),
    linkname: readString(block, 157, 100),
  };
}

/** Incrementally parse a tar stream (e.g. the output of gunzip). */
export async function* parseTar(source: AsyncIterable<Buffer>): AsyncGenerator<TarEvent> {
  let pending: Buffer = Buffer.alloc(0);
  let dataRemaining = 0;
  let entrySize = 0;
  let padding = 0;

  for await (const chunk of source) {
    pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length > 0) {
      if (dataRemaining > 0) {
        const take = Math.min(dataRemaining, pending.length);
        const data = pending.subarray(0, take);
        pending = pending.subarray(take);
        dataRemaining -= take;
        if (dataRemaining === 0) padding = (BLOCK - (entrySize % BLOCK)) % BLOCK;
        yield { type: 'data', chunk: data };
        continue;
      }
      if (padding > 0) {
        const take = Math.min(padding, pending.length);
        pending = pending.subarray(take);
        padding -= take;
        continue;
      }
      if (pending.length < BLOCK) break;
      const block = pending.subarray(0, BLOCK);
      pending = pending.subarray(BLOCK);
      if (block.every((byte) => byte === 0)) {
        yield { type: 'end' };
        return;
      }
      const header = parseHeader(block);
      dataRemaining = header.size;
      entrySize = header.size;
      yield { type: 'entry', header };
    }
  }
  if (dataRemaining > 0) {
    throw new ArchiveError('corrupt tar archive (truncated entry data)');
  }
  if (pending.some((byte) => byte !== 0)) {
    throw new ArchiveError('corrupt tar archive (truncated header)');
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface TarCreateEntry {
  name: string;
  kind: 'file' | 'dir';
  size: number;
  mtime: Date;
  mode: number;
  absolutePath: string;
}

export interface TarCreateResult {
  entries: number;
  totalSize: number;
  compressedSize: number;
}

function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

/** Stream entries into a gzipped ustar archive on disk. */
export async function createTarGz(
  entries: AsyncIterable<TarCreateEntry>,
  outPath: string,
): Promise<TarCreateResult> {
  const tempPath = `${outPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const gzip = zlib.createGzip();
  const out = fs.createWriteStream(tempPath);
  const drained = finished(out);
  gzip.pipe(out);
  let count = 0;
  let totalSize = 0;
  try {
    for await (const entry of entries) {
      count++;
      totalSize += entry.size;
      const header = createTarHeader({
        name: entry.name,
        kind: entry.kind,
        size: entry.kind === 'file' ? entry.size : 0,
        mtime: entry.mtime,
        mode: entry.mode & 0o777,
      });
      await writeChunk(gzip, header);
      if (entry.kind === 'file') {
        let written = 0;
        for await (const chunk of fs.createReadStream(entry.absolutePath, {
          highWaterMark: 64 * 1024,
        })) {
          written += chunk.length;
          if (written > entry.size) {
            throw new ArchiveError(`file grew while archiving: ${entry.absolutePath}`);
          }
          await writeChunk(gzip, chunk as Buffer);
        }
        if (written < entry.size) {
          await writeChunk(gzip, Buffer.alloc(entry.size - written));
        }
        const pad = (BLOCK - (entry.size % BLOCK)) % BLOCK;
        if (pad > 0) await writeChunk(gzip, Buffer.alloc(pad));
      }
    }
    await writeChunk(gzip, Buffer.alloc(BLOCK * 2));
    gzip.end();
    await drained;
    const compressedSize = fs.statSync(tempPath).size;
    fs.renameSync(tempPath, outPath);
    return { entries: count, totalSize, compressedSize };
  } catch (error) {
    gzip.destroy();
    out.destroy();
    await drained.catch(() => {});
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// List / extract
// ---------------------------------------------------------------------------

export interface TarListEntry {
  name: string;
  kind: ParsedTarKind;
  size: number;
  mtime: Date;
  linkname: string;
}

export interface TarListResult {
  entries: TarListEntry[];
  totalSize: number;
  compressedSize: number;
}

function openTarGz(archivePath: string): AsyncIterable<Buffer> {
  const gunzip = fs.createReadStream(archivePath).pipe(zlib.createGunzip());
  return gunzip as AsyncIterable<Buffer>;
}

async function withArchiveContext<T>(archivePath: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ArchiveError) {
      throw new ArchiveError(`${archivePath}: ${error.message}`);
    }
    throw new ArchiveError(`${archivePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function listTarGz(archivePath: string): Promise<TarListResult> {
  return withArchiveContext(archivePath, async () => {
    const entries: TarListEntry[] = [];
    let totalSize = 0;
    for await (const event of parseTar(openTarGz(archivePath))) {
      if (event.type === 'entry') {
        entries.push({
          name: event.header.name,
          kind: event.header.kind,
          size: event.header.size,
          mtime: event.header.mtime,
          linkname: event.header.linkname,
        });
        totalSize += event.header.size;
      }
    }
    return { entries, totalSize, compressedSize: fs.statSync(archivePath).size };
  });
}

export interface TarVerifyResult {
  entries: number;
  totalSize: number;
}

/** Decompress the whole tar.gz and validate every header, data length and gzip CRC. */
export function verifyTarGz(archivePath: string): Promise<TarVerifyResult> {
  return withArchiveContext(archivePath, async () => {
    let entries = 0;
    let totalSize = 0;
    for await (const event of parseTar(openTarGz(archivePath))) {
      if (event.type !== 'entry') continue;
      entries++;
      totalSize += event.header.size;
    }
    return { entries, totalSize };
  });
}

export interface TarExtractResult {
  entries: number;
  files: number;
  dirs: number;
  links: number;
  skippedLinks: number;
}

const UNSUPPORTED_KINDS: Partial<Record<ParsedTarKind, string>> = {
  pax: 'pax extended headers are not supported (plain ustar only)',
  'gnu-long': 'GNU long names are not supported (plain ustar only)',
  fifo: 'named pipes cannot be extracted',
  device: 'device files cannot be extracted',
  other: 'unsupported tar entry type',
};

export async function extractTarGz(
  archivePath: string,
  outDir: string,
  options: { force?: boolean } = {},
): Promise<TarExtractResult> {
  return withArchiveContext(archivePath, async () => {
    const root = path.resolve(outDir);
    interface Planned {
      header: TarEntryHeader;
      rel: string;
      target: string;
      linkTarget?: string;
    }

    // Pass 1: validate every entry before anything is written.
    const planned: Planned[] = [];
    for await (const event of parseTar(openTarGz(archivePath))) {
      if (event.type !== 'entry') continue;
      const header = event.header;
      const unsupported = UNSUPPORTED_KINDS[header.kind];
      if (unsupported) {
        throw new ArchiveError(`unsupported tar entry "${header.name}": ${unsupported}`);
      }
      const rel = assertSafeEntryName(header.name.replace(/\/+$/, ''));
      const target = resolveInside(root, rel);
      let linkTarget: string | undefined;
      if (header.kind === 'symlink') {
        linkTarget = header.linkname;
        assertSafeSymlinkTarget(root, rel, linkTarget);
      } else if (header.kind === 'hardlink') {
        linkTarget = resolveInside(root, assertSafeEntryName(header.linkname));
      }
      planned.push({ header, rel, target, linkTarget });
    }

    if (!options.force) {
      const conflicts = planned.filter(({ header, target }) => {
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat) return false;
        return header.kind === 'dir' ? !stat.isDirectory() : true;
      });
      if (conflicts.length > 0) {
        throw new ArchiveError(
          `refusing to overwrite ${conflicts.length} existing path(s), e.g. "${conflicts[0]!.target}" (pass --force to overwrite)`,
        );
      }
    }

    // Pass 2: extract.
    fs.mkdirSync(root, { recursive: true });
    let index = 0;
    let fd: number | null = null;
    let currentFile: string | null = null;
    let files = 0;
    let dirs = 0;
    let links = 0;
    let skippedLinks = 0;
    const closeFd = (): void => {
      if (fd !== null) {
        fs.closeSync(fd);
        fd = null;
        currentFile = null;
      }
    };
    try {
      for await (const event of parseTar(openTarGz(archivePath))) {
        if (event.type === 'end') break;
        if (event.type === 'data') {
          if (fd !== null) fs.writeSync(fd, event.chunk);
          continue;
        }
        closeFd();
        const plan = planned[index++]!;
        if (plan.header.kind === 'dir') {
          safeMkdir(root, plan.rel);
          dirs++;
          continue;
        }
        if (plan.header.kind === 'file') {
          safeMkdir(root, path.posix.dirname(plan.rel));
          if (fs.lstatSync(plan.target, { throwIfNoEntry: false })) removeExistingEntry(plan.target);
          fd = fs.openSync(plan.target, 'w');
          currentFile = plan.target;
          files++;
          continue;
        }
        if (fs.lstatSync(plan.target, { throwIfNoEntry: false })) removeExistingEntry(plan.target);
        if (plan.header.kind === 'symlink') {
          if (createSymlink(plan.linkTarget!, plan.target)) links++;
          else skippedLinks++;
        } else {
          fs.linkSync(plan.linkTarget!, plan.target);
          links++;
        }
      }
      closeFd();
    } catch (error) {
      const partialFile = currentFile;
      closeFd();
      if (partialFile !== null) fs.rmSync(partialFile, { force: true });
      throw error;
    }
    return { entries: planned.length, files, dirs, links, skippedLinks };
  });
}
