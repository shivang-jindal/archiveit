import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { run, type CliIo } from '../src/cli.ts';
import { createTarHeader, type TarHeaderInput } from '../src/tar.ts';

/** Create a temp directory that is removed when the test finishes. */
export function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archiveit-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the CLI in-process and capture its output. */
export async function runCli(args: string[], cwd: string): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { cwd, stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await run(args, io);
  return { code, stdout: out.join(''), stderr: err.join('') };
}

export function writeFile(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Map of relative posix path -> sha256 for every regular file under root. */
export function hashTree(root: string): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (dir: string): void => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        visit(abs);
      } else if (dirent.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join('/');
        result.set(rel, createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
      }
    }
  };
  if (fs.existsSync(root)) visit(root);
  return result;
}

/** Deterministic pseudo-random bytes (xorshift32), incompressible on purpose. */
export function pseudoRandom(seed: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    buffer[i] = state & 0xff;
  }
  return buffer;
}

/** Assemble a raw tar stream from headers and payloads, ending with two zero blocks. */
export function buildTar(entries: { header: TarHeaderInput; data?: Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { header, data } of entries) {
    blocks.push(createTarHeader(header));
    if (data && data.length > 0) {
      blocks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding > 0) blocks.push(Buffer.alloc(padding));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/**
 * Flip the CRC field of one entry in a zip's central directory, so the data
 * still reads fine but the recorded CRC no longer matches.
 */
export function patchCentralCrc(archivePath: string, entryName: string): void {
  const buffer = fs.readFileSync(archivePath);
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let offset = 0;
  for (;;) {
    const pos = buffer.indexOf(signature, offset);
    if (pos < 0) throw new Error(`central header for ${entryName} not found`);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLength);
    if (name === entryName) {
      buffer.writeUInt32LE((buffer.readUInt32LE(pos + 16) ^ 0xffffffff) >>> 0, pos + 16);
      fs.writeFileSync(archivePath, buffer);
      return;
    }
    offset = pos + 4;
  }
}

/** Flip one byte inside an entry's compressed payload. */
export function corruptEntryData(archivePath: string, entryName: string): void {
  const buffer = fs.readFileSync(archivePath);
  const signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let offset = 0;
  for (;;) {
    const pos = buffer.indexOf(signature, offset);
    if (pos < 0) throw new Error(`local header for ${entryName} not found`);
    const nameLength = buffer.readUInt16LE(pos + 26);
    const extraLength = buffer.readUInt16LE(pos + 28);
    const name = buffer.toString('utf8', pos + 30, pos + 30 + nameLength);
    if (name === entryName) {
      const dataStart = pos + 30 + nameLength + extraLength;
      buffer[dataStart + 1] = buffer[dataStart + 1]! ^ 0xff;
      fs.writeFileSync(archivePath, buffer);
      return;
    }
    offset = pos + 4;
  }
}
