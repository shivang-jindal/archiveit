# archiveit

Create, list, extract and verify `.zip` and `.tar.gz` archives from one Node 24 CLI - no dependencies, no paid archiver.

archiveit does the everyday job of a paid tool like WinZip or WinRAR as a scriptable command: it writes real ZIP files (local headers, central directory, EOCD, `deflateRaw`) and real ustar tarballs piped through gzip, reads archives other tools produced, and refuses the path tricks malicious archives use. It is built on `node:zlib` and nothing else.

## Requirements

- Node.js 24 or newer. It runs TypeScript directly through Node's type stripping; there is no build step.

## Install

```sh
git clone https://github.com/shivang-jindal/archiveit.git
cd archiveit
node src/cli.ts --help
```

A global `npm install` is not supported yet: Node refuses to type-strip `.ts` files inside `node_modules`, so the CLI has to run from a checkout. Add a shell alias if you want a short name:

```sh
alias archiveit="node /path/to/archiveit/src/cli.ts"
```

## Usage

```
archiveit create <archive.zip|archive.tar.gz> <src> [--exclude <glob>]...
archiveit list <archive.zip|archive.tar.gz> [--json]
archiveit extract <archive.zip|archive.tar.gz> --out <dir> [--force]
archiveit verify <archive.zip|archive.tar.gz>
archiveit completions <bash|zsh|fish|pwsh>
```

### Create

```sh
archiveit create backup.zip ./src --exclude "*.log"
archiveit create backup.tar.gz ./src
```

The format follows the output extension (`.zip`, `.tar.gz` or `.tgz`). Entries keep the source's base name, so `create out.zip project/` stores `project/...` and extracting recreates `project/`. Directories are archived as directory entries (empty folders survive), files are deflated when that saves space and stored when it does not, and zip entry names are written as UTF-8. A failed create leaves any existing archive at that path untouched.

`--exclude` takes a glob (`*`, `**`, `?`). A pattern without `/` matches any path segment - `*.log` excludes `a/b/error.log` too; a pattern with `/` matches the whole entry path. Repeat the flag for several patterns.

### List

```sh
$ archiveit list demo.zip
NAME                 SIZE      PACKED  SAVED  METHOD
src/                  0 B         0 B     0%  store
src/hello.txt        20 B        20 B     0%  store
2 entries, 20 B -> 20 B (0% saved)
```

`SAVED` is `100 - 100 * packed / size`. gzip compresses the tar stream as a whole, so for `.tar.gz` there is no per-entry packed size; the listing shows entry sizes and the archive size on disk instead:

```
NAME                 SIZE  TYPE
src/                  0 B  dir
src/hello.txt        20 B  file
2 entries, 20 B uncompressed, 200 B on disk (0% saved)
```

`--json` prints the same data as a manifest for scripts:

```json
{
  "archive": "demo.zip",
  "format": "zip",
  "entries": [
    { "name": "src/", "type": "dir", "size": 0, "packedSize": 0, "method": "store", "modified": "2026-01-01T00:00:00.000Z" },
    { "name": "src/hello.txt", "type": "file", "size": 20, "packedSize": 20, "method": "store", "modified": "2026-01-01T00:00:00.000Z" }
  ],
  "summary": { "entries": 2, "totalSize": 20, "packedSize": 20, "savedPercent": 0 }
}
```

For `.tar.gz`, `format` is `"tar.gz"`, each entry has `name`, `type`, `size`, `modified` (and `link` for links), and the summary has `archiveSize` instead of `packedSize`.

### Extract

```sh
archiveit extract backup.zip --out ./restored
```

`--out` is required and created if missing. Existing files are refused unless `--force` is passed.

### Verify

```sh
archiveit verify demo.zip
```

For zip, inflates every entry and compares its CRC-32 and size with the central directory. For tar.gz, decompresses the whole stream, validates every tar header and data length, and lets gzip check its own CRC. Corrupt zip entries are printed and the exit code is 1:

```
CORRUPT src/hello.txt: CRC mismatch (expected 0x66688882, got 0x6668887d)
1 of 1 entry failed verification in demo.zip
```

### Completions

```sh
archiveit completions bash > /etc/bash_completion.d/archiveit
archiveit completions zsh  > "${fpath[1]}/_archiveit"
archiveit completions fish > ~/.config/fish/completions/archiveit.fish
archiveit completions pwsh | Out-String | Invoke-Expression   # or append to $PROFILE
```

The scripts complete commands, each command's options (including `--exclude` and `--out` values) and archive paths.

## Exit codes

| code | meaning |
| ---- | ------- |
| 0 | success |
| 1 | runtime failure or findings (corrupt archive, refused entry, missing source) |
| 2 | usage error (unknown command or flag, missing `--out`, `--json` outside `list`) |

## Safety

Extraction validates every entry before writing anything, and refuses:

- absolute paths (`/etc/passwd`, `C:\Windows\...`, UNC paths)
- `..` traversal (`../evil`, `a/../../evil`), including backslash-separated variants
- symlinks whose target resolves outside the output directory
- on Windows: alternate-data-stream colons, reserved device names (`CON`, `NUL`, `COM1`, ...) and components with trailing dots or spaces

Directory creation never walks through a symlink planted by the archive, and a file that fails its CRC check is deleted rather than left half-written.

## Honest limits

- Formats: zip and tar.gz only. No 7z, rar, bz2, xz, zstd, plain `.tar` or multi-volume archives.
- No zip64: archives or entries over 4 GiB, or more than 65535 entries, are refused with an error.
- No encryption or passwords.
- Tar side is plain ustar: no pax or GNU long-name headers, paths up to 255 bytes, files up to 8 GiB.
- `verify` checks zip entry CRCs and fully decompresses tar.gz; it does not repair either format.
- Symlinks are skipped (never followed) when creating an archive.
- Zip creation holds one file at a time in memory, so the largest single file has to fit in RAM.
- No zip-bomb quotas: extracting a hostile archive can fill the disk.
- UTF-8 entry names only; legacy zips with CP437 names may display oddly.
- Self-extracting zips (data prepended to the archive) are not supported.

## Layout

```
src/cli.ts      argument parsing, commands, text and JSON output
src/completions.ts  bash/zsh/fish/pwsh completion scripts
src/zip.ts      zip writer (local headers + central directory + EOCD), reader, extract, verify
src/tar.ts      ustar headers with checksums, streaming parser, tar.gz create/list/extract
src/walk.ts     sorted, symlink-aware directory walk
src/glob.ts     --exclude glob matching
src/safety.ts   entry-name validation, containment checks, safe mkdir/symlink
src/crc32.ts    CRC-32
test/           node:test suites and fixtures
```

## Tests

```sh
node --test "test/*.test.ts"
```

68 tests cover header formats, CRC math, glob matching, path safety, corrupt-archive handling, failed-create rollback and full create -> list -> extract -> hash round trips (unicode names, empty files, nested and empty directories, multi-megabyte files) for both formats, plus the JSON manifests and completion scripts. The written archives were also checked against PowerShell's `Expand-Archive` and bsdtar.

## License

MIT
