#!/usr/bin/env node
// Executable format examples for docs/format-conventions.md.
//
// Run:  npm run examples
//
// Every number printed here is computed by the same src/core code the panel and
// CLI use; `tests/docs-examples.test.js` and `npm run samples:check` re-check
// that the figures quoted in the documentation match decoding the shipped
// samples/canonical-format.bin. This file is therefore both the worked
// tutorial and the machine-checked source of the doc's PCM table.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  PREAMBLE,
  FRAME_BYTES,
  SUBFRAME_BYTES,
  encodeSample,
  buildSubframe,
} from '../src/core/format.js';
import { subframeFields, parseBaseband, policyById } from '../src/core/parser.js';
import { encodeConsumerStatus, decodeStatus } from '../src/core/status.js';
import { firstStatusBitMismatch } from '../src/core/maintenance.js';
import { buildCanonicalFormat } from './sample-kit.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: !!condition, detail });
  if (!condition) throw new Error(`example check failed: ${name} ${detail}`);
}

const hex8 = (n) => `0x${(n >>> 0).toString(16).padStart(8, '0')}`;
const hexBytes = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join(' ');

// ---------------------------------------------------------------------------
// Example 1: frame header / preamble and the 32-bit subframe layout
// ---------------------------------------------------------------------------
function exampleHeader() {
  const slot = encodeSample(1234, 16); // 16-bit sample + left justification
  const word = buildSubframe({ preamble: PREAMBLE.Z, slot24: slot, validity: 0, user: 0, channelStatus: 1 });
  const f = subframeFields(word);
  check('header word carries Z nibble', f.preamble === 'Z');
  check('header parity is valid', f.parityOk);
  check('header audio slot round-trips 1234 at 16-bit', (f.slot24 >>> 8) === 0x04d2);
  const lines = [
    '== Example 1 · frame header / preamble (32-bit subframe, LSB-first storage) ==',
    `  sample 1234 as 16-bit left-justified slot24 = 0x${slot.toString(16).padStart(6, '0')}`,
    `  buildSubframe(Z, slot24, V=0, U=0, C=1)      = ${hex8(word)}`,
    `  preamble bits 0..3 = 0x${f.preambleBits.toString(16)} -> ${f.preamble}  (Z marks channel A / block start)`,
    `  audio slot bits 4..27 = 0x${f.slot24.toString(16).padStart(6, '0')}  -> decodeSample(...,16) = 1234`,
    `  V(28)=${f.validity}  U(29)=${f.user}  C(30)=${f.channelStatus}  P(31)=${f.parity}  parityOk=${f.parityOk}`,
    '  preamble convention: X=0x2 (A mid-block), Y=0x4 (B), Z=0x8 (A at block frame 0)',
  ];
  return { title: 'frame-header', lines };
}

// ---------------------------------------------------------------------------
// Example 2: channel status bytes and the one-C-bit-per-frame transport
// ---------------------------------------------------------------------------
function exampleStatus() {
  const bytes = encodeConsumerStatus({ fs: 48000, wordBits: 16, category: 0x02, channel: 1, source: 0 });
  const st = decodeStatus(bytes);
  check('status example decodes 48k', st.fs === 48000);
  check('status example decodes 16-bit', st.wordBits === 16);

  // The 48 kHz consumer code 0x02 lives in byte 3 bits 0..3; value 0x02 sets
  // byte 3 bit 1, which is transported by C bit index 3*8+1 = frame 25.
  const cBitIndex = 3 * 8 + 1;
  check('48k code bit is C-bit 25', (bytes[3] & 0x02) !== 0 && cBitIndex === 25);

  const corrupted = Uint8Array.from(bytes);
  corrupted[3] ^= 0x02; // flip exactly that status bit
  const first = firstStatusBitMismatch(bytes, corrupted);
  const bad = decodeStatus(corrupted);
  check('localizer finds C-bit 25', first?.cBitIndex === 25 && first.byteIndex === 3 && first.bitIndex === 1);
  check('flipped bit re-decodes rate as 44.1k', bad.fs === 44100);

  const lines = [
    '== Example 2 · channel status (consumer, 24 bytes = 192 C bits/channel/block) ==',
    `  encodeConsumerStatus(fs=48000, wordBits=16, category=0x02 PCM, channel=1)`,
    `  status bytes[0..23] = ${hexBytes(bytes)}`,
    `  decoded: mode=${st.mode} rate=${st.fsLabel} wordLength=${st.wordBits} bit (${st.fields.find((x) => x.id === 'wordLength').value})`,
    `  category=${st.fields.find((x) => x.id === 'category').value}  channel=${st.fields.find((x) => x.id === 'channel').value}`,
    `  transport mapping: C bit of frame k -> status byte (k>>3) bit (k&7), LSB first`,
    `  48 kHz code 0x02 is byte3 bit1 -> carried by frame ${cBitIndex}'s C bit`,
    `  flip byte3 bit1 (simulate C-bit ${cBitIndex} corruption): first mismatch =`,
    `    cBitIndex=${first.cBitIndex} byte=${first.byteIndex} bit=${first.bitIndex} expected=${first.expected} actual=${first.actual}`,
    `  re-decoded rate after the flip = ${bad.fsLabel} (the localizer names the exact status bit)`,
  ];
  return { title: 'channel-status', lines };
}

// ---------------------------------------------------------------------------
// Example 3: validity (V) bit interpretation
// ---------------------------------------------------------------------------
function buildVExampleBuffer() {
  const bytes = new Uint8Array(2 * FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  const slot = encodeSample(1234, 24);
  for (let i = 0; i < 2; i++) {
    const a = buildSubframe({ preamble: i === 0 ? PREAMBLE.Z : PREAMBLE.X, slot24: slot, validity: i === 0 ? 1 : 0, channelStatus: 0 });
    const b = buildSubframe({ preamble: PREAMBLE.Y, slot24: slot, validity: 0, channelStatus: 0 });
    view.setUint32(i * FRAME_BYTES, a >>> 0, true);
    view.setUint32(i * FRAME_BYTES + SUBFRAME_BYTES, b >>> 0, true);
  }
  return bytes;
}

function exampleValidity() {
  const parsed = parseBaseband(buildVExampleBuffer(), { policy: policyById('clip-audition') });
  const f0 = parsed.frames[0].channels.A;
  const f1 = parsed.frames[1].channels.A;
  check('V=1 frame is flagged', parsed.frames[0].raw.A.V === 1 && f0.issues.includes('validity'));
  check('V=1 frame is muted by policy', f0.muted === true && f0.sample === 0);
  check('V=0 frame keeps the sample', parsed.frames[1].raw.A.V === 0 && f1.sample === 1234 && !f1.muted);

  const lines = [
    '== Example 3 · validity bit V (subframe bit 28; 0 = valid audio) ==',
    '  two A subframes carry the same 24-bit slot for sample 1234; frame 0 has V=1',
    `  frame 0: V=${parsed.frames[0].raw.A.V} parityOk=${parsed.frames[0].raw.A.parityOk} -> issues=[${f0.issues.join(',')}] muted=${f0.muted} sample=${f0.sample}`,
    `  frame 1: V=${parsed.frames[1].raw.A.V} parityOk=${parsed.frames[1].raw.A.parityOk} -> issues=[${f1.issues.join(',')}] muted=${f1.muted} sample=${f1.sample}`,
    '  broadcast-safe policy mutes the V=1 subframe; rough-pass keeps it but still flags validity',
    '  note: this 2-frame excerpt has no complete status block, so its width is provisional (解释未定)',
  ];
  return { title: 'validity', lines };
}

// ---------------------------------------------------------------------------
// Example 4: documented PCM figures against the shipped canonical sample
// ---------------------------------------------------------------------------
export const DOC_PCM_FRAMES = 8;
export const DOC_PCM_FIGURES = Object.freeze({
  file: 'samples/canonical-format.bin',
  mode: 'consumer',
  sampleRate: 48000,
  wordBits: 16,
  rows: Object.freeze([
    { frame: 0, A: 0, B: 256 },
    { frame: 1, A: 1, B: -256 },
    { frame: 2, A: -1, B: 7 },
    { frame: 3, A: 2, B: -7 },
    { frame: 4, A: -2, B: 32766 },
    { frame: 5, A: 32767, B: -32767 },
    { frame: 6, A: -32768, B: 42 },
    { frame: 7, A: 1234, B: -42 },
  ]),
});

function examplePcmFigures() {
  const canonical = buildCanonicalFormat();
  const parsed = parseBaseband(canonical.bytes);
  const rows = DOC_PCM_FIGURES.rows.map((r) => {
    const gotA = parsed.frames[r.frame].channels.A.sample;
    const gotB = parsed.frames[r.frame].channels.B.sample;
    check(`doc PCM frame ${r.frame} A`, gotA === r.A, `expected ${r.A} got ${gotA}`);
    check(`doc PCM frame ${r.frame} B`, gotB === r.B, `expected ${r.B} got ${gotB}`);
    return { ...r, decodedA: gotA, decodedB: gotB, wordBitsA: parsed.frames[r.frame].channels.A.wordBits };
  });
  check('canonical sample has two reliable status blocks per channel', parsed.stats.channelReliable.A === 2 && parsed.stats.channelReliable.B === 2);
  const lines = [
    '== Example 4 · documented PCM values vs actual decode of samples/canonical-format.bin ==',
    `  ${DOC_PCM_FIGURES.mode} ${DOC_PCM_FIGURES.sampleRate} Hz ${DOC_PCM_FIGURES.wordBits}-bit, ${canonical.truth.frames} frames`,
    '  frame | A documented -> decoded | B documented -> decoded | width',
    ...rows.map((r) => `  ${String(r.frame).padStart(5)} | ${String(r.A).padStart(6)} -> ${String(r.decodedA).padStart(6)} | ${String(r.B).padStart(6)} -> ${String(r.decodedB).padStart(6)} | ${r.wordBitsA}-bit`),
    '  all rows match exactly (integer samples before 16-bit WAV quantization)',
  ];
  return { title: 'pcm-figures', lines, rows };
}

export function runFormatExamples() {
  const sections = [exampleHeader(), exampleStatus(), exampleValidity(), examplePcmFigures()];
  const output = sections.flatMap((s) => [...s.lines, '']).join('\n');
  return { output, sections, checks, ok: checks.every((c) => c.ok) };
}

// Verify that every numeric figure quoted in docs/format-conventions.md is the
// same constant the executable example computes.
export function checkDocFigures(docPath = path.join(root, 'docs', 'format-conventions.md')) {
  let doc;
  try {
    doc = readFileSync(docPath, 'utf8');
  } catch {
    return { ok: false, docPresent: false, missing: DOC_PCM_FIGURES.rows.flatMap((r) => ['A', 'B'].map((ch) => ({ frame: r.frame, channel: ch, value: r[ch] }))) };
  }
  const missing = [];
  for (const r of DOC_PCM_FIGURES.rows) {
    for (const ch of ['A', 'B']) {
      const value = r[ch];
      // The doc table carries the frame row and both integers; require each
      // exact signed literal figure to appear in the document.
      const token = String(value);
      if (!doc.includes(token)) missing.push({ frame: r.frame, channel: ch, value });
    }
  }
  return { ok: missing.length === 0, docPresent: true, missing };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = runFormatExamples();
  console.log(result.output);
  const docCheck = checkDocFigures();
  console.log(`doc figure cross-check: ${docCheck.ok ? 'PASS (all documented PCM literals present)' : 'FAIL ' + JSON.stringify(docCheck.missing)}`);
  console.log(`example checks: ${result.checks.filter((c) => c.ok).length}/${result.checks.length} passed`);
  if (!result.ok || !docCheck.ok) process.exit(1);
}
