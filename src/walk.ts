import fs from 'node:fs/promises';
import path from 'node:path';
import { ArchiveError } from './errors.ts';

export type WalkEntryKind = 'file' | 'dir';

export interface WalkEntry {
  absolutePath: string;
  /** POSIX path relative to the walk root's parent, e.g. "project/src/a.ts". */
  name: string;
  kind: WalkEntryKind;
  size: number;
  mtime: Date;
  mode: number;
}

export interface WalkOptions {
  /** Return true to skip an entry (and, for directories, its subtree). */
  exclude?: (entryName: string) => boolean;
  /** Called for entries that cannot be archived (symlinks, sockets, ...). */
  onSkip?: (entryName: string, reason: string) => void;
}

/**
 * Walk a file or directory tree in sorted order. Symlinks are never followed.
 * Entry names are prefixed with the source's base name, the way `zip -r` does
 * it, so extracting an archive recreates the source folder.
 */
export async function* walk(root: string, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const absoluteRoot = path.resolve(root);
  const stat = await fs.lstat(absoluteRoot);
  const baseName = path.basename(absoluteRoot);
  if (stat.isSymbolicLink()) {
    throw new ArchiveError(`source is a symbolic link, which archiveit never follows: ${root}`);
  }
  if (stat.isFile()) {
    if (options.exclude?.(baseName)) return;
    yield { absolutePath: absoluteRoot, name: baseName, kind: 'file', size: stat.size, mtime: stat.mtime, mode: stat.mode };
    return;
  }
  if (!stat.isDirectory()) {
    throw new ArchiveError(`cannot archive ${root}: not a regular file or directory`);
  }
  yield* walkDirectory(absoluteRoot, baseName, options);
}

async function* walkDirectory(
  absoluteDir: string,
  name: string,
  options: WalkOptions,
): AsyncGenerator<WalkEntry> {
  if (options.exclude?.(name)) return;
  const dirStat = await fs.lstat(absoluteDir);
  yield { absolutePath: absoluteDir, name, kind: 'dir', size: 0, mtime: dirStat.mtime, mode: dirStat.mode };
  const dirents = await fs.readdir(absoluteDir, { withFileTypes: true });
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const dirent of dirents) {
    const childAbs = path.join(absoluteDir, dirent.name);
    const childName = `${name}/${dirent.name}`;
    if (dirent.isSymbolicLink()) {
      options.onSkip?.(childName, 'symbolic link');
      continue;
    }
    if (dirent.isDirectory()) {
      yield* walkDirectory(childAbs, childName, options);
      continue;
    }
    if (!dirent.isFile()) {
      options.onSkip?.(childName, 'not a regular file');
      continue;
    }
    if (options.exclude?.(childName)) continue;
    const childStat = await fs.lstat(childAbs);
    yield {
      absolutePath: childAbs,
      name: childName,
      kind: 'file',
      size: childStat.size,
      mtime: childStat.mtime,
      mode: childStat.mode,
    };
  }
}
