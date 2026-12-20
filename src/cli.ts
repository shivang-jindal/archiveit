#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArchiveError, UsageError } from './errors.ts';
import { completionScript, SHELLS, type Shell } from './completions.ts';
import { createExcluder } from './glob.ts';
import { walk } from './walk.ts';
import {
  createZipFile,
  extractZip,
  readZipDirectory,
  verifyZip,
  type ZipEntryInput,
  type ZipEntryMeta,
} from './zip.ts';
import {
  createTarGz,
  extractTarGz,
  listTarGz,
  verifyTarGz,
  type TarCreateEntry,
  type TarListResult,
} from './tar.ts';

const VERSION = '0.1.0';

const HELP = `archiveit ${VERSION} - zero-dependency zip and tar.gz archiver

Usage:
  archiveit create <archive.zip|archive.tar.gz> <src> [--exclude <glob>]...
  archiveit list <archive.zip|archive.tar.gz> [--json]
  archiveit extract <archive.zip|archive.tar.gz> --out <dir> [--force]
  archiveit verify <archive.zip|archive.tar.gz>
  archiveit completions <bash|zsh|fish|pwsh>
  archiveit --help | --version

Commands:
  create    Archive a file or directory. The format follows the output
            extension (.zip, .tar.gz or .tgz). Entries keep the source's base
            name, so extracting recreates the source folder.
  list      Show entries with sizes and compression ratios (--json for a
            machine-readable manifest).
  extract   Extract into --out (required). Refuses absolute paths, ".."
            traversal and symlinks that escape the output directory. Existing
            files are refused unless --force is given.
  verify    Check every entry in a zip (CRC) or fully decompress a tar.gz.
  completions  Print a shell completion script.

Options:
  --exclude <glob>  Skip entries matching a glob (*, ** and ? are supported;
                    a pattern without "/" matches any path segment). Repeatable.
  --out <dir>       Output directory for extract.
  --force           Overwrite existing files when extracting.
  --json            Print the list manifest as JSON.
  -h, --help        Show this help.
  -v, --version     Show the version.

Examples:
  archiveit create backup.zip ./src --exclude "*.log"
  archiveit create backup.tar.gz ./src
  archiveit list backup.zip
  archiveit list backup.zip --json
  archiveit extract backup.zip --out ./restored
  archiveit verify backup.zip
  archiveit completions bash > /etc/bash_completion.d/archiveit
`;

export interface CliIo {
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${UNITS[unit]}`;
}

export function savedPercent(original: number, packed: number): number {
  if (original === 0) return 0;
  return Math.max(0, Math.round(100 - (packed * 100) / original));
}

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

interface Options {
  excludes: string[];
  out?: string;
  force: boolean;
  json: boolean;
}

function requireExistingFile(filePath: string, label: string): void {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new ArchiveError(`archive not found: ${label}`);
  }
}

function detectArchiveFormat(archivePath: string, label: string): 'zip' | 'tar.gz' {
  requireExistingFile(archivePath, label);
  const fd = fs.openSync(archivePath, 'r');
  try {
    const magic = Buffer.alloc(4);
    const read = fs.readSync(fd, magic, 0, 4, 0);
    if (read >= 4 && magic.readUInt32LE(0) === 0x04034b50) return 'zip';
    if (read >= 4 && magic.readUInt32LE(0) === 0x06054b50) return 'zip';
    if (read >= 2 && magic[0] === 0x1f && magic[1] === 0x8b) return 'tar.gz';
  } finally {
    fs.closeSync(fd);
  }
  throw new ArchiveError(`${label}: unrecognised archive format (expected zip or tar.gz)`);
}

function printZipListing(entries: ZipEntryMeta[], io: CliIo): void {
  const nameWidth = Math.max(4, ...entries.map((entry) => entry.name.length));
  const lines = [
    `${'NAME'.padEnd(nameWidth)}  ${'SIZE'.padStart(10)}  ${'PACKED'.padStart(10)}  ${'SAVED'.padStart(5)}  METHOD`,
  ];
  for (const entry of entries) {
    lines.push(
      `${entry.name.padEnd(nameWidth)}  ${formatBytes(entry.size).padStart(10)}  ` +
        `${formatBytes(entry.compressedSize).padStart(10)}  ` +
        `${`${savedPercent(entry.size, entry.compressedSize)}%`.padStart(5)}  ` +
        `${entry.method === 8 ? 'deflate' : 'store'}`,
    );
  }
  const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
  const totalPacked = entries.reduce((sum, entry) => sum + entry.compressedSize, 0);
  lines.push(
    `${count(entries.length, 'entry', 'entries')}, ${formatBytes(totalSize)} -> ${formatBytes(totalPacked)} (${savedPercent(totalSize, totalPacked)}% saved)`,
  );
  io.stdout(`${lines.join('\n')}\n`);
}

function printTarListing(result: TarListResult, io: CliIo): void {
  const nameWidth = Math.max(4, ...result.entries.map((entry) => entry.name.length));
  const lines = [`${'NAME'.padEnd(nameWidth)}  ${'SIZE'.padStart(10)}  TYPE`];
  for (const entry of result.entries) {
    lines.push(`${entry.name.padEnd(nameWidth)}  ${formatBytes(entry.size).padStart(10)}  ${entry.kind}`);
  }
  lines.push(
    `${count(result.entries.length, 'entry', 'entries')}, ${formatBytes(result.totalSize)} uncompressed, ` +
      `${formatBytes(result.compressedSize)} on disk (${savedPercent(result.totalSize, result.compressedSize)}% saved)`,
  );
  io.stdout(`${lines.join('\n')}\n`);
}

/** Machine-readable manifest for a zip listing. */
function zipManifest(archive: string, entries: ZipEntryMeta[]) {
  const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
  const packedSize = entries.reduce((sum, entry) => sum + entry.compressedSize, 0);
  return {
    archive,
    format: 'zip',
    entries: entries.map((entry) => ({
      name: entry.name,
      type: entry.isDir ? 'dir' : entry.isSymlink ? 'symlink' : 'file',
      size: entry.size,
      packedSize: entry.compressedSize,
      method: entry.method === 8 ? 'deflate' : entry.method === 0 ? 'store' : `method-${entry.method}`,
      modified: entry.mtime.toISOString(),
    })),
    summary: {
      entries: entries.length,
      totalSize,
      packedSize,
      savedPercent: savedPercent(totalSize, packedSize),
    },
  };
}

/** Machine-readable manifest for a tar.gz listing. */
function tarManifest(archive: string, result: TarListResult) {
  return {
    archive,
    format: 'tar.gz',
    entries: result.entries.map((entry) => ({
      name: entry.name,
      type: entry.kind,
      size: entry.size,
      modified: entry.mtime.toISOString(),
      ...(entry.linkname === '' ? {} : { link: entry.linkname }),
    })),
    summary: {
      entries: result.entries.length,
      totalSize: result.totalSize,
      archiveSize: result.compressedSize,
      savedPercent: savedPercent(result.totalSize, result.compressedSize),
    },
  };
}

async function createCommand(positionals: string[], options: Options, io: CliIo): Promise<number> {
  if (positionals.length !== 2) {
    throw new UsageError('usage: archiveit create <archive.zip|archive.tar.gz> <src>');
  }
  const [archiveArg, srcArg] = positionals as [string, string];
  const archivePath = path.resolve(io.cwd, archiveArg);
  const srcPath = path.resolve(io.cwd, srcArg);
  if (archivePath === srcPath) {
    throw new UsageError('the archive and the source are the same path');
  }
  if (!fs.existsSync(srcPath)) {
    throw new ArchiveError(`source not found: ${srcArg}`);
  }
  if (!fs.existsSync(path.dirname(archivePath))) {
    throw new ArchiveError(`output directory does not exist: ${path.dirname(archivePath)}`);
  }
  const lower = archivePath.toLowerCase();
  const isZip = lower.endsWith('.zip');
  const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
  if (!isZip && !isTarGz) {
    throw new UsageError('archive name must end with .zip, .tar.gz or .tgz');
  }

  const exclude = createExcluder(options.excludes);
  const walkOptions = {
    exclude,
    onSkip: (name: string, reason: string) => io.stderr(`archiveit: skipped ${reason}: ${name}\n`),
  };

  const isOutput = (absolutePath: string): boolean => {
    const resolved = path.resolve(absolutePath);
    return resolved === archivePath || resolved.startsWith(`${archivePath}.tmp-`);
  };

  if (isZip) {
    async function* entries(): AsyncGenerator<ZipEntryInput> {
      for await (const entry of walk(srcPath, walkOptions)) {
        if (isOutput(entry.absolutePath)) continue;
        if (entry.kind === 'dir') {
          yield { name: entry.name, kind: 'dir', mtime: entry.mtime, mode: entry.mode };
        } else {
          yield {
            name: entry.name,
            kind: 'file',
            data: fs.readFileSync(entry.absolutePath),
            mtime: entry.mtime,
            mode: entry.mode,
          };
        }
      }
    }
    const result = await createZipFile(entries(), archivePath);
    io.stdout(
      `created ${archiveArg}: ${count(result.entries, 'entry', 'entries')}, ${formatBytes(result.totalSize)} -> ` +
        `${formatBytes(result.bytesWritten)} (${savedPercent(result.totalSize, result.bytesWritten)}% saved)\n`,
    );
  } else {
    async function* entries(): AsyncGenerator<TarCreateEntry> {
      for await (const entry of walk(srcPath, walkOptions)) {
        if (isOutput(entry.absolutePath)) continue;
        yield {
          name: entry.name,
          kind: entry.kind,
          size: entry.size,
          mtime: entry.mtime,
          mode: entry.mode,
          absolutePath: entry.absolutePath,
        };
      }
    }
    const result = await createTarGz(entries(), archivePath);
    io.stdout(
      `created ${archiveArg}: ${count(result.entries, 'entry', 'entries')}, ${formatBytes(result.totalSize)} -> ` +
        `${formatBytes(result.compressedSize)} (${savedPercent(result.totalSize, result.compressedSize)}% saved)\n`,
    );
  }
  return 0;
}

async function extractCommand(positionals: string[], options: Options, io: CliIo): Promise<number> {
  if (positionals.length !== 1) {
    throw new UsageError('usage: archiveit extract <archive.zip|archive.tar.gz> --out <dir>');
  }
  if (options.out === undefined) {
    throw new UsageError('extract needs --out <dir>');
  }
  const archiveArg = positionals[0]!;
  const archivePath = path.resolve(io.cwd, archiveArg);
  const outDir = path.resolve(io.cwd, options.out);
  const format = detectArchiveFormat(archivePath, archiveArg);
  const result =
    format === 'zip'
      ? await extractZip(archivePath, outDir, { force: options.force })
      : await extractTarGz(archivePath, outDir, { force: options.force });
  if (result.skippedLinks > 0) {
    io.stderr(
      `archiveit: skipped ${count(result.skippedLinks, 'symlink')} (no privilege to create them on this system)\n`,
    );
  }
  const links = result.links > 0 ? `, ${count(result.links, 'link')}` : '';
  io.stdout(
    `extracted ${count(result.entries, 'entry', 'entries')} (${count(result.files, 'file')}, ${count(result.dirs, 'dir')}${links}) to ${options.out}\n`,
  );
  return 0;
}

async function verifyCommand(positionals: string[], io: CliIo): Promise<number> {
  if (positionals.length !== 1) {
    throw new UsageError('usage: archiveit verify <archive.zip|archive.tar.gz>');
  }
  const archiveArg = positionals[0]!;
  const archivePath = path.resolve(io.cwd, archiveArg);
  const format = detectArchiveFormat(archivePath, archiveArg);
  if (format === 'tar.gz') {
    const result = await verifyTarGz(archivePath);
    io.stdout(
      `OK: ${count(result.entries, 'entry', 'entries')} verified in ${archiveArg} (${formatBytes(result.totalSize)} uncompressed)\n`,
    );
    return 0;
  }
  const result = await verifyZip(archivePath);
  for (const issue of result.issues) {
    io.stdout(`CORRUPT ${issue.name}: ${issue.reason}\n`);
  }
  if (result.issues.length > 0) {
    io.stdout(`${result.issues.length} of ${count(result.checked, 'entry', 'entries')} failed verification in ${archiveArg}\n`);
    return 1;
  }
  io.stdout(`OK: ${count(result.checked, 'entry', 'entries')} verified in ${archiveArg}\n`);
  return 0;
}

async function dispatch(argv: readonly string[], io: CliIo): Promise<number> {
  const args = [...argv];
  if (args.length === 0) throw new UsageError('missing command');
  if (args.includes('--help') || args.includes('-h')) {
    io.stdout(HELP);
    return 0;
  }
  if (args.includes('--version') || args.includes('-v')) {
    io.stdout(`archiveit ${VERSION}\n`);
    return 0;
  }
  const command = args.shift()!;
  const positionals: string[] = [];
  const options: Options = { excludes: [], force: false, json: false };
  while (args.length > 0) {
    const arg = args.shift()!;
    if (arg === '--exclude') {
      const value = args.shift();
      if (value === undefined) throw new UsageError('--exclude needs a glob pattern');
      options.excludes.push(value);
    } else if (arg === '--out') {
      const value = args.shift();
      if (value === undefined) throw new UsageError('--out needs a directory');
      options.out = value;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`unknown option "${arg}"`);
    } else {
      positionals.push(arg);
    }
  }
  if (options.json && command !== 'list') {
    throw new UsageError('--json is only available for list');
  }

  switch (command) {
    case 'create':
      return createCommand(positionals, options, io);
    case 'list': {
      if (positionals.length !== 1) {
        throw new UsageError('usage: archiveit list <archive.zip|archive.tar.gz>');
      }
      const archiveArg = positionals[0]!;
      const archivePath = path.resolve(io.cwd, archiveArg);
      const format = detectArchiveFormat(archivePath, archiveArg);
      if (format === 'zip') {
        const entries = readZipDirectory(archivePath);
        if (options.json) io.stdout(`${JSON.stringify(zipManifest(archiveArg, entries), null, 2)}\n`);
        else printZipListing(entries, io);
        return 0;
      }
      const tarResult = await listTarGz(archivePath);
      if (options.json) io.stdout(`${JSON.stringify(tarManifest(archiveArg, tarResult), null, 2)}\n`);
      else printTarListing(tarResult, io);
      return 0;
    }
    case 'extract':
      return extractCommand(positionals, options, io);
    case 'verify':
      return verifyCommand(positionals, io);
    case 'completions': {
      if (positionals.length !== 1) {
        throw new UsageError(`usage: archiveit completions <${SHELLS.join('|')}>`);
      }
      const shell = positionals[0]!;
      if (!(SHELLS as readonly string[]).includes(shell)) {
        throw new UsageError(`unknown shell "${shell}": expected one of ${SHELLS.join(', ')}`);
      }
      io.stdout(completionScript(shell as Shell));
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`archiveit: ${error.message}\nrun "archiveit --help" for usage\n`);
      return 2;
    }
    if (error instanceof ArchiveError) {
      io.stderr(`archiveit: ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`archiveit: ${message}\n`);
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = await run(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
