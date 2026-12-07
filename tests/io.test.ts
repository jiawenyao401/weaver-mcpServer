import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readInput, MAX_INPUT_BYTES } from '../src/runtime/io.js';

test('input reads are bounded and reject invalid UTF-8 without echoing bytes', async () => {
  await assert.rejects(readInput({ input: '-', stdin: Readable.from([Buffer.alloc(MAX_INPUT_BYTES + 1)]) }), { code: 'INPUT_TOO_LARGE' });
  await assert.rejects(readInput({ input: '-', stdin: Readable.from([Buffer.from([0xff, 0xfe])]) }), { code: 'INPUT_UNREADABLE' });
});

test('input numbers are not coerced to IDs and BOM is accepted', async () => {
  assert.deepEqual(await readInput({ json: '\uFEFF{"id":"90071992547409931234"}' }), { id: '90071992547409931234' });
});
