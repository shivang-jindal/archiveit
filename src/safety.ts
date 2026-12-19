import fs from 'node:fs';
import path from 'node:path';
import { ArchiveError } from './errors.ts';

/**
 * Validate an archive entry name and return it normalized (forward slashes,
 * no empty or "." segments). Rejects absolute paths, drive letters, NUL bytes
 * and any ".." segment.
 */
export function assertSafeEntryName(raw: string, platform: string = process.platform): string {
  if (raw.includes('\0')) {
    throw new ArchiveError(`unsafe archive entry (NUL byte in name): ${JSON.stringify(raw)}`);
  }
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ArchiveError(`unsafe archive entry (absolute path): ${raw}`);
  }
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) {
    throw new ArchiveError(`unsafe archive entry (empty path): ${JSON.stringify(raw)}`);
  }
  for (const part of parts) {
    // Windows strips trailing dots and spaces, so ".. " is still "..".
    if (part === '..' || part.replace(/[. ]+$/, '') === '..') {
      throw new ArchiveError(`unsafe archive entry (path traversal): ${raw}`);
    }
  }
  if (platform === 'win32') {
    for (const part of parts) {
      // Colons create alternate data streams; trailing dots/spaces are
      // stripped by Windows; device names open a device instead of a file.
      if (/[<>:"|?*]/.test(part) || /[. ]$/.test(part)) {
        throw new ArchiveError(`unsafe archive entry (invalid Windows path component "${part}"): ${raw}`);
      }
      const device = part.split('.')[0]!.toUpperCase();
      if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(device)) {
        throw new ArchiveError(`unsafe archive entry (reserved Windows device name "${part}"): ${raw}`);
      }
    }
  }
  return parts.join('/');
}

/** Resolve `relative` under `root`, refusing anything that escapes it. */
export function resolveInside(root: string, relative: string): string {
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new ArchiveError(`unsafe archive entry (escapes the output directory): ${relative}`);
  }
  return target;
}

/** Refuse a symlink whose resolved target ends up outside the output root. */
export function assertSafeSymlinkTarget(root: string, entryName: string, target: string): void {
  if (target.length === 0) {
    throw new ArchiveError(`unsafe archive entry (empty symlink target): ${entryName}`);
  }
  if (target.includes('\0')) {
    throw new ArchiveError(`unsafe archive entry (NUL byte in symlink target): ${entryName}`);
  }
  const base = path.resolve(root);
  const linkPath = path.resolve(base, entryName);
  const resolved = path.resolve(path.dirname(linkPath), target);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new ArchiveError(
      `unsafe archive entry (symlink escapes the output directory): ${entryName} -> ${target}`,
    );
  }
}

/**
 * mkdir -p that never walks through a symlink: each component is created one
 * level at a time after an lstat check, so an archive cannot plant a link and
 * then write through it.
 */
export function safeMkdir(root: string, relativeDir: string): void {
  const base = path.resolve(root);
  const parts = relativeDir.split('/').filter((part) => part.length > 0 && part !== '.');
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      fs.mkdirSync(current);
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new ArchiveError(`refusing to extract through a symbolic link: ${relativeDir}`);
    }
    if (!stat.isDirectory()) {
      throw new ArchiveError(`cannot create directory, a file is in the way: ${current}`);
    }
  }
}

/** Remove whatever sits at `target` unless it is a directory. */
export function removeExistingEntry(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    throw new ArchiveError(`refusing to replace a directory with a file: ${target}`);
  }
  fs.unlinkSync(target);
}

/**
 * Create a symlink. On Windows without Developer Mode this needs a privilege
 * the user may not have; returns false instead of failing the extraction.
 */
export function createSymlink(target: string, linkPath: string): boolean {
  let type: 'file' | 'dir' = 'file';
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (stat?.isDirectory()) type = 'dir';
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS')) {
      return false;
    }
    throw error;
  }
}
