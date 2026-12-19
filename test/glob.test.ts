import test from 'node:test';
import assert from 'node:assert/strict';
import { createExcluder } from '../src/glob.ts';

test('a pattern without a slash matches any path segment', () => {
  const exclude = createExcluder(['*.log']);
  assert.equal(exclude('sample/skip.log'), true);
  assert.equal(exclude('a/b/c/error.log'), true);
  assert.equal(exclude('sample/keep.txt'), false);
});

test('a bare directory name excludes it at any depth', () => {
  const exclude = createExcluder(['node_modules']);
  assert.equal(exclude('node_modules'), true);
  assert.equal(exclude('project/node_modules/pkg/index.js'), true);
  assert.equal(exclude('project/src/index.ts'), false);
});

test('** crosses directories and matches zero of them', () => {
  const exclude = createExcluder(['**/*.tmp']);
  assert.equal(exclude('a.tmp'), true);
  assert.equal(exclude('a/b/c.tmp'), true);
  assert.equal(exclude('a/b/c.txt'), false);
});

test('a pattern with a slash matches the whole path', () => {
  const exclude = createExcluder(['src/*.ts']);
  assert.equal(exclude('src/a.ts'), true);
  assert.equal(exclude('src/deep/a.ts'), false);
});

test('? matches one non-slash character', () => {
  const exclude = createExcluder(['file-?.txt']);
  assert.equal(exclude('dir/file-a.txt'), true);
  assert.equal(exclude('file-ab.txt'), false);
});

test('dots are literal, not regex wildcards', () => {
  const exclude = createExcluder(['a.txt']);
  assert.equal(exclude('axtxt'), false);
  assert.equal(exclude('a.txt'), true);
});

test('no patterns excludes nothing', () => {
  const exclude = createExcluder([]);
  assert.equal(exclude('anything/at/all.txt'), false);
});
