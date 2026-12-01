import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSubframe,
  parityBit,
  encodeSample,
  decodeSample,
  signExtend,
  PREAMBLE,
  BLOCK_FRAMES,
  FRAME_BYTES,
} from '../src/core/format.js';
import {
  generateBaseband,
  channelSignal,
  buildExpectedSignal,
  buildStatus,
} from '../src/core/generate.js';
import {
  parseBaseband,
  renderChannels,
  compareRecovery,
  frameMasked,
  blockRejected,
  repolicy,
  evenParityOk,
  detectOrder,
  policyById,
} from '../src/core/parser.js';
import { encodeConsumerStatus, encodeProfessionalStatus, crc8, decodeStatus } from '../src/core/status.js';
import { reencode, verifyReencode } from '../src/core/reencode.js';
import { encodeWav } from '../src/core/wav.js';
import { fingerprint, measureFrequency } from '../src/ui/analysis.js';

function maxErr(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

test('subframe fields are packed at the documented bit positions', () => {
  const word = buildSubframe({ preamble: PREAMBLE.Z, slot24: 0xa123456 & 0xffffff, validity: 1, user: 0, channelStatus: 1 });
  assert.equal(word & 0x0f, PREAMBLE.Z);
  assert.equal((word >>> 4) & 0xffffff, 0xa123456 & 0xffffff, 'audio field occupies bits 4..27');
  assert.equal((word >>> 28) & 1, 1);
  assert.equal((word >>> 29) & 1, 0);
  assert.equal((word >>> 30) & 1, 1);
  assert.ok(evenParityOk(word), 'parity must check out');
  // Parity bit (bit 31) equals the popcount parity of bits 4..30.
  let pop = 0;
  for (let i = 4; i <= 30; i++) pop ^= (word >>> i) & 1;
  assert.equal((word >>> 31) & 1, pop);
});

test('parity bit makes bits 4..31 even and detects a single flipped bit', () => {
  for (let s = 0; s < 500; s++) {
    const w = buildSubframe({ preamble: 0x2, slot24: (s * 2654435761) & 0xffffff, aux: s & 0xf });
    assert.ok(evenParityOk(w));
    const broken = (w ^ (1 << (4 + (s % 27)))) >>> 0;
    assert.ok(!evenParityOk(broken), 'single bit flip must break parity');
  }
});

test('sample encode/decode round-trips at each supported word length', () => {
  for (const bits of [16, 18, 20, 24]) {
    const lo = -(1 << (bits - 1));
    const hi = (1 << (bits - 1)) - 1;
    for (const v of [lo, lo + 1, -1, 0, 1, hi - 1, hi]) {
      const slot = encodeSample(v, bits);
      assert.equal(decodeSample(slot, bits), v, `${bits}-bit value ${v}`);
      // Slot is left-justified: low padding bits zero.
      const pad = 24 - bits;
      assert.equal(slot & ((1 << pad) - 1), 0, 'padding bits must be zero');
    }
  }
});

test('whole-subframe casts would be wrong: audio slot never includes header bits', () => {
  // A synthetic word with status/validity flags set and a small sample must
  // decode to only the sample when the slot is extracted.
  const slot = encodeSample(1234, 24);
  const word = buildSubframe({ preamble: PREAMBLE.X, slot24: slot, validity: 1, user: 1, channelStatus: 1 });
  assert.equal(decodeSample((word >>> 4) & 0xffffff, 24), 1234);
  // If someone cast the full word, the header bits would show up:
  assert.notEqual(word | 0, 1234);
});

test('clean round-trip reproduces each channel signal within one LSB', () => {
  for (const mode of ['consumer', 'professional']) {
    for (const bits of [16, 18, 20, 24]) {
      const gen = generateBaseband({ blockCount: 3, mode, wordBits: bits });
      const parsed = parseBaseband(gen.bytes);
      assert.equal(parsed.stats.parityErrors, 0, `${mode} ${bits}: no parity errors`);
      assert.equal(parsed.stats.skippedBytes, 0);
      const sig = renderChannels(parsed);
      const lsb = 1 / 2 ** (bits - 1);
      assert.ok(maxErr(sig.A, gen.expected.A) <= lsb + 1e-9, `${mode} ${bits} A`);
      assert.ok(maxErr(sig.B, gen.expected.B) <= lsb + 1e-9, `${mode} ${bits} B`);
    }
  }
});

test('channels are identified by preamble, not byte order (A != B)', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const parsed = parseBaseband(gen.bytes);
  const sig = renderChannels(parsed);
  // A is the low tone, B the high tone (lower amplitude); they must not swap.
  const fs = parsed.activeStatus.A.fs;
  const fa = measureFrequency(sig.A, fs);
  const fb = measureFrequency(sig.B, fs);
  assert.ok(Math.abs(fa - gen.options.freqA) < 8, `A frequency ~${gen.options.freqA}, got ${fa}`);
  assert.ok(Math.abs(fb - gen.options.freqB) < 12, `B frequency ~${gen.options.freqB}, got ${fb}`);
  assert.ok(fa < fb, 'channel A must carry the lower tone');
  // Cross-channel correlation should be near zero (they are different tones).
  let dot = 0;
  for (let i = 0; i < sig.A.length; i++) dot += sig.A[i] * sig.B[i];
  assert.ok(Math.abs(dot) / sig.A.length < 0.05, 'A and B should not be copies');
});

test('byte-order autodetection works for both storage layouts', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const msb = new Uint8Array(gen.bytes);
  // Swap each 4-byte subframe to big-endian to simulate 'msb' storage.
  for (let off = 0; off + 4 <= msb.length; off += 4) {
    const w = gen.bytes[off] | (gen.bytes[off + 1] << 8) | (gen.bytes[off + 2] << 16) | (gen.bytes[off + 3] << 24);
    msb[off] = (w >>> 24) & 0xff;
    msb[off + 1] = (w >>> 16) & 0xff;
    msb[off + 2] = (w >>> 8) & 0xff;
    msb[off + 3] = w & 0xff;
  }
  assert.equal(detectOrder(gen.bytes).order, 'lsb');
  assert.equal(detectOrder(msb).order, 'msb');
  const pl = parseBaseband(gen.bytes);
  const pm = parseBaseband(msb);
  assert.ok(maxErr(renderChannels(pl).A, renderChannels(pm).A) < 1e-9);
});

test('channel status decodes consumer fields from the correct bytes', () => {
  const bytes = encodeConsumerStatus({ fs: 48000, wordBits: 24, category: 0x02, channel: 1 });
  const st = decodeStatus(bytes);
  assert.equal(st.mode, 'consumer');
  assert.equal(st.fs, 48000);
  assert.equal(st.wordBits, 24);
  const byId = Object.fromEntries(st.fields.map((f) => [f.id, f.value]));
  assert.equal(byId.channel, 1);
  assert.match(String(byId.category), /PCM/);
});

test('channel status decodes professional fields and validates CRC', () => {
  const bytes = encodeProfessionalStatus({ fs: 44100, wordBits: 20, channelMode: 0x2, origin: 'STUD', destination: 'MONI' });
  assert.equal(crc8(bytes, 0, 23), bytes[23], 'encoder must write a valid CRC');
  const st = decodeStatus(bytes);
  assert.equal(st.mode, 'professional');
  assert.equal(st.fs, 44100);
  assert.equal(st.wordBits, 20);
  assert.equal(st.crcOk, true);
  const byId = Object.fromEntries(st.fields.map((f) => [f.id, f.value]));
  assert.equal(byId.origin, 'STUD');
  assert.equal(byId.destination, 'MONI');
  // Corrupting any status byte must break the CRC.
  const bad = Uint8Array.from(bytes);
  bad[6] ^= 0x01;
  assert.equal(decodeStatus(bad).crcOk, false);
});

test('a parity-bad frame does not pollute the following block status', () => {
  const gen = generateBaseband({ blockCount: 4, parityFrames: [200], parityChannels: ['A'] });
  const parsed = parseBaseband(gen.bytes);
  assert.equal(parsed.stats.parityErrors, 1);
  const aBlocks = parsed.blocks.A;
  // Block 1 (contains frame 200) must be marked unreliable; blocks 0,2,3 are fine.
  const b1 = aBlocks.find((r) => r.blockIndex === 1);
  assert.ok(b1 && !b1.reliable, 'block with parity error must be unreliable');
  assert.ok(aBlocks.find((r) => r.blockIndex === 0).reliable);
  assert.ok(aBlocks.find((r) => r.blockIndex === 2).reliable, 'next block stays reliable');
  // Active status still comes from a reliable block, so A's rate is still known.
  assert.equal(parsed.activeStatus.A.fs, 48000);
});

test('parity damage in one block mutes only that block under strict policy', () => {
  const gen = generateBaseband({ blockCount: 3, parityFrames: [250], parityChannels: ['A'] });
  const parsed = parseBaseband(gen.bytes, { policy: policyById('strict') });
  const b0 = parsed.frames.slice(0, 192);
  const b1 = parsed.frames.slice(192, 384);
  const b2 = parsed.frames.slice(384, 576);
  assert.equal(b0.filter((f) => f.channels.A.muted).length, 0, 'block 0 clean');
  assert.equal(b2.filter((f) => f.channels.A.muted).length, 0, 'block 2 clean');
  // Block 1's status is unreliable; strict policy mutes those frames for A.
  assert.ok(b1.filter((f) => f.channels.A.muted).length > 0, 'block 1 muted under strict');
});

test('V-bit invalidity is reported and muted per frame under default policy', () => {
  const gen = generateBaseband({ blockCount: 2, invalidFrames: [50, 51, 52] });
  const parsed = parseBaseband(gen.bytes);
  assert.equal(parsed.stats.invalidFrames >= 3, true);
  for (const i of [50, 51, 52]) {
    assert.ok(parsed.frames[i].channels.A.muted, `frame ${i} A muted`);
    assert.ok(parsed.frames[i].channels.B.muted, `frame ${i} B muted`);
  }
  // Frames before/after remain audible.
  assert.ok(!parsed.frames[49].channels.A.muted);
  assert.ok(!parsed.frames[53].channels.A.muted);
});

test('rough-pass policy keeps invalid samples but still flags them', () => {
  const gen = generateBaseband({ blockCount: 2, invalidFrames: [50] });
  const parsed = parseBaseband(gen.bytes, { policy: policyById('rough-pass') });
  assert.equal(parsed.frames[50].channels.A.muted, false);
  assert.ok(parsed.frames[50].channels.A.issues.includes('validity'));
});

test('professional status CRC failure rejects that block only', () => {
  const gen = generateBaseband({ blockCount: 4, mode: 'professional', crcBlock: { channel: 'A', blockIndex: 1 } });
  const parsed = parseBaseband(gen.bytes);
  assert.equal(parsed.stats.statusCrcErrors, 1);
  const b1 = parsed.blocks.A.find((r) => r.blockIndex === 1);
  assert.ok(b1 && !b1.reliable);
  assert.equal(parsed.blocks.A.find((r) => r.blockIndex === 2).reliable, true);
});

test('truncated trailing block is discarded, complete blocks kept', () => {
  const gen = generateBaseband({ blockCount: 3, truncateFrames: 7 });
  const parsed = parseBaseband(gen.bytes);
  assert.equal(parsed.stats.frames, 3 * BLOCK_FRAMES - 7);
  // Only the two complete blocks (0,1) are decoded; block 2 is partial.
  assert.equal(parsed.blocks.A.length, 2);
  assert.equal(parsed.blocks.B.length, 2);
  // Block 2 is incomplete: 192 - 7 = 185 frames were parsed but no status.
  assert.equal(parsed.stats.discardedFrames, 185);
  assert.equal(parsed.stats.blocksDiscarded, 1);
});

test('leading garbage is skipped and playback still aligns to a real block start', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const padded = new Uint8Array(gen.bytes.length + 3);
  padded.set(gen.bytes, 3); // shift by a non-frame amount
  padded[0] = 0x55;
  padded[1] = 0xaa;
  padded[2] = 0x00;
  const parsed = parseBaseband(padded);
  assert.equal(parsed.stats.skippedBytes, 3);
  const sig = renderChannels(parsed);
  assert.ok(maxErr(sig.A, gen.expected.A) < 1e-6, 'audio aligns after resync');
});

test('frame masking retains more audio than whole-block rejection', () => {
  const gen = generateBaseband({ blockCount: 4, parityFrames: [100], parityChannels: ['A'] });
  const parsed = parseBaseband(gen.bytes);
  const frame = frameMasked(parsed);
  const block = blockRejected(parsed);
  let frameNonSilent = 0;
  let blockNonSilent = 0;
  for (let i = 0; i < frame.A.length; i++) {
    if (frame.A[i] !== 0 || frame.B[i] !== 0) frameNonSilent++;
    if (block.A[i] !== 0 || block.B[i] !== 0) blockNonSilent++;
  }
  assert.ok(blockNonSilent < frameNonSilent, 'block rejection costs more audio');
  // The difference is one block's worth of non-silent frames. Frame 0 of the
  // sine is exactly zero, so a mute of frame 0 is not counted as lost audio.
  assert.ok(frameNonSilent - blockNonSilent >= BLOCK_FRAMES - 1, 'roughly one block of extra audio lost');
  assert.ok(frameNonSilent - blockNonSilent <= BLOCK_FRAMES);
});

test('compareRecovery reports both strategies', () => {
  const gen = generateBaseband({ blockCount: 3, parityFrames: [50] });
  const parsed = parseBaseband(gen.bytes);
  const cmp = compareRecovery(parsed, gen.expected);
  assert.ok(cmp.frameMasking.nonSilentFrames >= cmp.blockRejection.nonSilentFrames);
  assert.ok(cmp.frameMasking.errorEnergy != null);
});

test('re-encode reproduces the original bytes exactly for clean streams', () => {
  for (const mode of ['consumer', 'professional']) {
    for (const bits of [16, 20, 24]) {
      const gen = generateBaseband({ blockCount: 3, mode, wordBits: bits });
      const parsed = parseBaseband(gen.bytes);
      const re = reencode(parsed, { use: 'raw' });
      const result = verifyReencode(gen.bytes, re, { order: parsed.order });
      assert.equal(result.identical, true, `${mode} ${bits} must round-trip byte-identically`);
      assert.deepEqual(result.fieldMismatches, {});
    }
  }
});

test('re-encode of a faulted stream differs only in the injected field', () => {
  const gen = generateBaseband({ blockCount: 2, parityFrames: [10], parityChannels: ['A'] });
  const parsed = parseBaseband(gen.bytes);
  const re = reencode(parsed, { use: 'raw' });
  const result = verifyReencode(gen.bytes, re, { order: parsed.order });
  assert.equal(result.identical, false);
  // Only the A-subframe parity bit of frame 10 should differ.
  assert.deepEqual(Object.keys(result.fieldMismatches), ['P']);
  assert.equal(result.fieldMismatches.P, 1);
  assert.equal(result.firstMismatchFrame, 10);
});

test('recovered samples re-encode to a stream that parses back identically', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const parsed = parseBaseband(gen.bytes);
  const re = reencode(parsed, { use: 'policy' });
  const reparsed = parseBaseband(re);
  const a = renderChannels(parsed);
  const b = renderChannels(reparsed);
  // Under a clean stream, policy re-encode should match within 1 LSB.
  const lsb = 1 / 2 ** (parsed.wordBits.A - 1);
  assert.ok(maxErr(a.A, b.A) <= lsb + 1e-9);
  assert.ok(maxErr(a.B, b.B) <= lsb + 1e-9);
});

test('fingerprints of A and B are distinct and stable', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const parsed = parseBaseband(gen.bytes);
  const sig = renderChannels(parsed);
  const fa = fingerprint(sig.A, 48000);
  const fb = fingerprint(sig.B, 48000);
  assert.notEqual(fa.checksum, fb.checksum, 'channels carry different signals');
  assert.ok(Math.abs(fa.frequency - gen.options.freqA) < 8);
  assert.ok(Math.abs(fb.frequency - gen.options.freqB) < 12);
  // Determinism.
  const gen2 = generateBaseband({ blockCount: 2 });
  const parsed2 = parseBaseband(gen2.bytes);
  const fa2 = fingerprint(renderChannels(parsed2).A, 48000);
  assert.equal(fa.checksum, fa2.checksum);
});

test('user bits and aux do not leak into the waveform', () => {
  // Build a single-channel buffer where U=1 and aux=0xf on every subframe but
  // audio is silence; the recovered sample must be exactly 0.
  const frames = BLOCK_FRAMES * 2;
  const bytes = new Uint8Array(frames * FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  const statusA = buildStatus('consumer', { sampleRate: 48000, wordBits: 16, channel: 'A' });
  const statusB = buildStatus('consumer', { sampleRate: 48000, wordBits: 16, channel: 'B' });
  const bitA = new Uint8Array(BLOCK_FRAMES);
  const bitB = new Uint8Array(BLOCK_FRAMES);
  for (let b = 0; b < 24; b++) {
    for (let k = 0; k < 8; k++) {
      bitA[b * 8 + k] = (statusA[b] >>> k) & 1;
      bitB[b * 8 + k] = (statusB[b] >>> k) & 1;
    }
  }
  for (let i = 0; i < frames; i++) {
    const inBlock = i % BLOCK_FRAMES;
    for (const [ch, bits, pre] of [
      ['A', bitA, inBlock === 0 ? PREAMBLE.Z : PREAMBLE.X],
      ['B', bitB, PREAMBLE.Y],
    ]) {
      // slot 0x00000f sets the aux nibble (low 4 bits of the audio field) but
      // no audio; with 16-bit words the aux nibble must not become audio.
      const word = buildSubframe({ preamble: pre, slot24: 0x00000f, validity: 0, user: 1, channelStatus: bits[inBlock] });
      view.setUint32(i * FRAME_BYTES + (ch === 'A' ? 0 : 4), word >>> 0, true);
    }
  }
  const parsed = parseBaseband(bytes);
  const sig = renderChannels(parsed);
  for (let i = 0; i < sig.A.length; i++) {
    assert.equal(sig.A[i], 0);
    assert.equal(sig.B[i], 0);
  }
});

test('unknown status is reported, not guessed', () => {
  const gen = generateBaseband({ blockCount: 1, mode: 'professional' });
  const parsed = parseBaseband(gen.bytes);
  const st = decodeStatus(parsed.blocks.A[0].status.bytes);
  assert.equal(st.unknown.length, 0, 'well-formed professional status has no unknown fields');
});

test('a reserved status field is flagged as unknown while the block stays reliable', () => {
  // Consumer: category 0x60 is not in the category table.
  const consumer = generateBaseband({ blockCount: 2, mode: 'consumer', invalidStatus: { channel: 'A', byte: 1, value: 0x60 } });
  const pc = parseBaseband(consumer.bytes);
  const category = pc.activeStatus.A.fields.find((f) => f.id === 'category');
  assert.equal(category.known, false, 'reserved category decodes as unknown');
  assert.equal(pc.stats.channelReliable.A, 2, 'the block itself is not rejected');

  // Professional: channel mode 0x1 is undefined; CRC is re-stamped so the block
  // is trustworthy — the unknown field is isolated from corruption handling.
  const pro = generateBaseband({ blockCount: 2, mode: 'professional', invalidStatus: { channel: 'A', byte: 1, value: 0x81 } });
  const pp = parseBaseband(pro.bytes);
  const mode = pp.activeStatus.A.fields.find((f) => f.id === 'channelMode');
  assert.equal(mode.known, false, 'undefined channel mode decodes as unknown');
  assert.equal(pp.activeStatus.A.crcOk, true, 'status CRC remains valid');
  assert.equal(pp.stats.statusCrcErrors, 0, 'no CRC error is recorded');
  assert.equal(pp.stats.invalidFrames, 0, 'no audio invalidity is recorded');
});

test('WAV output is well-formed 2-channel 16-bit PCM with distinct channels', () => {
  const gen = generateBaseband({ blockCount: 2 });
  const parsed = parseBaseband(gen.bytes);
  const sig = renderChannels(parsed);
  const wav = encodeWav({ A: sig.A, B: sig.B, sampleRate: 48000 });
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (o, n) => String.fromCharCode(...wav.slice(o, o + n));
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(36, 4), 'data');
  assert.equal(view.getUint16(20, true), 1, 'PCM format');
  assert.equal(view.getUint16(22, true), 2, 'stereo');
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint16(34, true), 16, '16-bit');
  assert.equal(view.getUint32(40, true), sig.A.length * 4, 'data length');
  // First two non-silent samples must differ between L and R.
  let found = false;
  for (let i = 1; i < Math.min(20, sig.A.length); i++) {
    const l = view.getInt16(44 + i * 4, true);
    const r = view.getInt16(46 + i * 4, true);
    if (l !== r) {
      found = true;
      break;
    }
  }
  assert.ok(found, 'left and right carry different samples');
});
