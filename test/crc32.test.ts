import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from '../src/crc32.ts';

test('crc32 matches the standard check vector', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('crc32 of empty input is zero', () => {
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('crc32 is incremental across chunks', () => {
  const data = Buffer.from('the quick brown fox jumps over the lazy dog');
  const whole = crc32(data);
  const split = crc32(data.subarray(20), crc32(data.subarray(0, 20)));
  assert.equal(split, whole);
});
