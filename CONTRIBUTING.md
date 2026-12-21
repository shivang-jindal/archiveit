# Contributing to archiveit

Zero-dependency zip and tar.gz archiver: create, list, extract and verify from one Node 24 CLI.

## Setup

```sh
git clone https://github.com/shivang-jindal/archiveit.git
cd archiveit
npm install
```

Node 24+ is required - the code runs `.ts` files directly via native type stripping.

## Tests

```sh
npm test
```

That is `node --test "test/*.test.ts"`; tests live in `test/`. Run the whole suite before opening a pull request and add a test for every behavior change - a bug fix should come with a test that fails without it.

## Code style

- No runtime dependencies - keep `package.json` dependency-free.
- Strict TypeScript, ES modules, explicit `.ts` extensions on relative imports.
- Follow the existing layout (`src/`, `test/`) and keep modules small and single-purpose.
- CLI output stays plain text and pipe-friendly; errors go to stderr with a non-zero exit code.

## Proposing changes

1. Open an issue first for anything bigger than a small fix - describe the problem, not just the patch.
2. Fork and branch from `main`: `git switch -c fix/short-description`.
3. Make the change, add tests, and update the README if usage changes.
4. Open a pull request with the template filled in. One logical change per PR.

## Sign-off

Every commit needs a DCO-style sign-off:

```
Signed-off-by: Your Name <you@example.com>
```

`git commit -s` adds it. Signing off certifies you wrote the change (or have the right to submit it) and that it may be distributed under the project's MIT license.