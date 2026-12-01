// Machine-checked documentation examples. `docs/format-conventions.md` quotes
// the exact output of `npm run examples`; these tests re-run the executable
// examples, require every documented PCM literal to be present in the doc,
// and decode the shipped samples/canonical-format.bin to the documented table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseBaseband } from '../src/core/parser.js';
import { runFormatExamples, checkDocFigures, DOC_PCM_FIGURES } from '../tools/format-examples.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('runFormatExamples executes all four examples and every internal check', () => {
  const result = runFormatExamples();
  const failed = result.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.deepEqual(failed, []);
  assert.equal(result.ok, true);
  assert.equal(result.sections.length, 4);
  assert.ok(result.output.includes('Example 1'));
  assert.ok(result.output.includes('Example 2'));
  assert.ok(result.output.includes('Example 3'));
  assert.ok(result.output.includes('Example 4'));
  assert.ok(result.checks.length >= 28);
});

test('docs/format-conventions.md is present and contains every PCM figure literal', () => {
  const docPath = path.join(root, 'docs', 'format-conventions.md');
  const doc = readFileSync(docPath, 'utf8');
  assert.ok(doc.length > 1000);
  const check = checkDocFigures(docPath);
  assert.equal(check.docPresent, true);
  assert.deepEqual(check.missing, []);
  assert.equal(check.ok, true);
});

test('the documented PCM table equals decoding the shipped canonical-format.bin', () => {
  const bytes = new Uint8Array(readFileSync(path.join(root, 'samples', 'canonical-format.bin')));
  const parsed = parseBaseband(bytes);
  assert.equal(parsed.stats.frames, 384);
  assert.equal(parsed.stats.channelReliable.A, 2);
  assert.equal(parsed.stats.channelReliable.B, 2);
  for (const row of DOC_PCM_FIGURES.rows) {
    assert.equal(parsed.frames[row.frame].channels.A.sample, row.A, `frame ${row.frame} channel A`);
    assert.equal(parsed.frames[row.frame].channels.B.sample, row.B, `frame ${row.frame} channel B`);
    assert.equal(parsed.frames[row.frame].channels.A.wordBits, DOC_PCM_FIGURES.wordBits);
  }
});

test('doc quotes the verified localization phrases', () => {
  const doc = readFileSync(path.join(root, 'docs', 'format-conventions.md'), 'utf8');
  for (const phrase of [
    'cBitIndex=25',
    'frame 384',
    '解释未定',
    'frame 137',
    '70/70',
    'clip-audition',
    'firstStatusBitMismatch',
    'npm run samples:check',
  ]) {
    assert.ok(doc.includes(phrase), `doc missing phrase: ${phrase}`);
  }
});
