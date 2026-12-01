// Maintenance verification primitives shared by the Node sample tooling, the
// node:test maintenance checks and the browser panel. Everything here is pure
// ESM over the same src/core parser used by the panel and CLI, so a check that
// passes here is checking the implementation the GUI actually runs.
//
// Three localization duties are covered:
//   * status-bit localization: the 192 C bits of a block map one-to-one to
//     status byte `cBitIndex >> 3`, bit `cBitIndex & 7` (LSB first). A flipped
//     status bit is reported at that exact position — the first mismatching
//     bit in accumulation order;
//   * PCM truth comparison: raw 24-bit slots are decoded with the width the
//     parser actually resolved (the block-boundary-gated timeline) and compared
//     to the out-of-band ground-truth integers;
//   * validity (V) comparison: per-frame V flags are checked against truth so
//     the first erroneous subframe (a V-bit lie) is located exactly.

import { FRAME_BYTES, SUBFRAME_BYTES, STATUS_BYTES, parityBit } from './format.js';
import { decodeSample } from './parser.js';

export function toUint8Bytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === 'string') {
      return Uint8Array.from(value.map((h) => Number.parseInt(String(h).replace(/^0x/i, ''), 16)));
    }
    return Uint8Array.from(value);
  }
  if (typeof value === 'string') {
    const hex = value.replace(/^0x/i, '').replace(/\s+/g, '');
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  throw new TypeError('unsupported status bytes');
}

// All bit positions where expected and actual 24-byte status blocks differ, in
// C-bit accumulation order (frame index within the 192-frame block).
export function statusBitDifferences(expectedBytes, actualBytes) {
  const expected = toUint8Bytes(expectedBytes);
  const actual = toUint8Bytes(actualBytes);
  const count = Math.min(expected.length, actual.length, STATUS_BYTES) * 8;
  const differences = [];
  for (let cBitIndex = 0; cBitIndex < count; cBitIndex++) {
    const byteIndex = cBitIndex >> 3;
    const bitIndex = cBitIndex & 7;
    const e = (expected[byteIndex] >>> bitIndex) & 1;
    const a = (actual[byteIndex] >>> bitIndex) & 1;
    if (e !== a) differences.push({ cBitIndex, byteIndex, bitIndex, expected: e, actual: a });
  }
  return differences;
}

// The first misinterpreted status bit, or null when the assembled status block
// matches the ground truth bit-for-bit.
export function firstStatusBitMismatch(expectedBytes, actualBytes) {
  return statusBitDifferences(expectedBytes, actualBytes)[0] ?? null;
}

// Compare every block record of a parsed stream against per-block truth status
// bytes. `truthStatus[ch]` is an array indexed by blockIndex of 24-byte
// values (Uint8Array / number[] / hex strings).
export function compareStatusTruth(parsed, truthStatus) {
  const result = { channels: {}, mismatchCount: 0, first: null };
  for (const ch of ['A', 'B']) {
    const perBlock = [];
    const truthBlocks = truthStatus?.[ch] ?? [];
    for (const rec of parsed.blocks[ch]) {
      const expected = truthBlocks[rec.blockIndex];
      if (expected == null) {
        perBlock.push({ channel: ch, blockIndex: rec.blockIndex, checked: false, reason: 'no-truth' });
        continue;
      }
      const diffs = statusBitDifferences(expected, rec.status.bytes);
      const entry = {
        channel: ch,
        blockIndex: rec.blockIndex,
        checked: true,
        reliable: rec.reliable,
        crcOk: rec.integrity.crcOk,
        differences: diffs,
        first: diffs[0] ?? null,
      };
      perBlock.push(entry);
      if (diffs.length) {
        result.mismatchCount += diffs.length;
        if (!result.first) result.first = { channel: ch, blockIndex: rec.blockIndex, ...diffs[0] };
      }
    }
    result.channels[ch] = perBlock;
  }
  result.ok = result.mismatchCount === 0;
  return result;
}

// Compare decoded integer PCM and V flags against out-of-band truth. PCM is
// decoded from the RAW slot with the parser-resolved width so policy muting
// (which zeros `channels[ch].sample`) cannot hide an audio-slot discrepancy.
export function compareFrameTruth(parsed, truth) {
  const pcmMismatches = [];
  const vMismatches = [];
  let pcmChecked = 0;
  let vChecked = 0;

  for (let i = 0; i < parsed.frames.length; i++) {
    const fr = parsed.frames[i];
    for (const ch of ['A', 'B']) {
      const wb = fr.channels[ch].wordBits;
      const actual = decodeSample(fr.raw[ch].slot24, wb);
      const expectedPcm = truth.pcm?.[ch]?.[i];
      if (expectedPcm != null) {
        pcmChecked++;
        if (actual !== expectedPcm) {
          pcmMismatches.push({ frame: i, channel: ch, wordBits: wb, expected: expectedPcm, actual });
        }
      }
      const expectedV = truth.vBits?.[ch]?.[i];
      if (expectedV != null) {
        vChecked++;
        const actualV = fr.raw[ch].V;
        if (actualV !== expectedV) {
          vMismatches.push({ frame: i, channel: ch, expected: expectedV, actual: actualV });
        }
      }
    }
  }

  const firstPcm = pcmMismatches[0] ?? null;
  const firstV = vMismatches[0] ?? null;
  return {
    pcm: { checked: pcmChecked, mismatchCount: pcmMismatches.length, first: firstPcm, mismatches: pcmMismatches.slice(0, 50) },
    validity: { checked: vChecked, mismatchCount: vMismatches.length, first: firstV, mismatches: vMismatches.slice(0, 50) },
    ok: pcmMismatches.length === 0 && vMismatches.length === 0,
    firstErrorFrame: firstV?.frame ?? firstPcm?.frame ?? null,
    firstError: firstV ? { kind: 'V', ...firstV } : firstPcm ? { kind: 'PCM', ...firstPcm } : null,
  };
}

// Re-decode captured slots under a candidate (possibly wrong) word width and
// locate the first subframe whose integer sample diverges from truth. This is
// the diagnostic used with the "high bits identical, low bits carry a marker"
// recording: a wrong width drags the low marker bits into the sample and the
// first divergence pinpoints the first misinterpreted subframe.
export function probeWrongWidth(parsed, truth, candidateWordBits) {
  for (let i = 0; i < parsed.frames.length; i++) {
    for (const ch of ['A', 'B']) {
      const raw = parsed.frames[i].raw[ch];
      const actual = decodeSample(raw.slot24, candidateWordBits);
      const expected = truth.pcm?.[ch]?.[i];
      if (expected != null && actual !== expected) {
        return {
          candidateWordBits,
          frame: i,
          channel: ch,
          expected,
          actual,
          slot24: raw.slot24,
          lowMarkerNibble: raw.slot24 & 0x0f,
        };
      }
    }
  }
  return { candidateWordBits, firstMismatch: null };
}

// Flip one C (channel-status) bit in a raw baseband buffer. `cBitIndex` is the
// frame position inside the 192-frame block (0..191) for `blockIndex`. When
// `fixParity` is true the subframe P bit is recomputed over the altered word
// so the mutation isolates status interpretation instead of also tripping
// parity; when false the raw capture bit error (C and P now inconsistent) is
// left as-is.
export function flipStatusBit(bytes, { channel = 'A', blockIndex = 0, cBitIndex, fixParity = true } = {}) {
  const out = new Uint8Array(bytes);
  const frame = blockIndex * 192 + cBitIndex;
  const subOffset = frame * FRAME_BYTES + (channel === 'A' ? 0 : SUBFRAME_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let word = view.getUint32(subOffset, true) >>> 0;
  word ^= 1 << 30; // C bit
  if (fixParity) {
    word &= 0x7fffffff; // clear old P
    word |= parityBit(word) << 31;
  }
  view.setUint32(subOffset, word >>> 0, true);
  return out;
}

// Flip one V (validity) bit and optionally re-stamp parity, producing a
// "validity lie": the flag changes while every checksum still validates.
export function flipValidityBit(bytes, { channel = 'A', frame, fixParity = true } = {}) {
  const out = new Uint8Array(bytes);
  const subOffset = frame * FRAME_BYTES + (channel === 'A' ? 0 : SUBFRAME_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let word = view.getUint32(subOffset, true) >>> 0;
  word ^= 1 << 28; // V bit
  if (fixParity) {
    word &= 0x7fffffff;
    word |= parityBit(word) << 31;
  }
  view.setUint32(subOffset, word >>> 0, true);
  return out;
}

// Classify everything the panel/CLI must surface about channel status and
// reconstructed sound. Returns ordered, categorized anomalies plus the
// word-length transition/undetermined summary. Each message keeps the stable
// phrases older checks and docs rely on.
export function interpretationReport(parsed, truthCheck = null) {
  const anomalies = [];
  const plan = parsed.wordLengthPlan ?? { channels: {} };

  for (const ch of ['A', 'B']) {
    const cp = plan.channels?.[ch];
    if (!cp) continue;
    for (const t of cp.transitions) {
      anomalies.push({
        category: 'channel-status',
        code: 'word-length-transition',
        level: 'info',
        channel: ch,
        frame: t.boundaryFrame,
        text: `[channel-status] ${ch} word length ${t.fromWordBits}→${t.toWordBits} released only at reliable block boundary frame ${t.boundaryFrame} (block ${t.blockIndex})`,
      });
    }
    if (cp.undetermined) {
      const u = cp.undetermined;
      const provisional = cp.segments?.find((s) => s.state === 'provisional')?.wordBits ?? plan.provisionalWordBits;
      anomalies.push({
        category: 'channel-status',
        code: 'word-length-undetermined',
        level: 'warn',
        channel: ch,
        frame: u.firstFrame,
        text: `[channel-status] ${ch} word length 解释未定 (undetermined mid-block clip: ${u.reason}); audition uses provisional ${provisional}-bit width, not a confirmed word length`,
      });
    }
  }

  const s = parsed.stats;
  if (s.parityErrors > 0) {
    anomalies.push({ category: 'reconstructed-audio', code: 'parity', level: 'bad', text: `[reconstructed-audio] ${s.parityErrors} parity error(s) — affected subframes muted by policy` });
  }
  if (s.invalidFrames > 0) {
    anomalies.push({ category: 'reconstructed-audio', code: 'validity', level: 'warn', text: `[reconstructed-audio] ${s.invalidFrames} invalid V-bit frame(s) (validity=1) — muted/flagged per policy` });
  }
  if (s.statusCrcErrors > 0) {
    anomalies.push({ category: 'channel-status', code: 'status-crc', level: 'bad', text: `[channel-status] ${s.statusCrcErrors} status CRC error(s) — unreliable block(s) rejected and carried forward` });
  }
  if (s.paddingIssues > 0) {
    anomalies.push({ category: 'reconstructed-audio', code: 'padding', level: 'warn', text: `[reconstructed-audio] ${s.paddingIssues} frame(s) with non-zero declared padding` });
  }
  if (s.blocksDiscarded > 0) {
    anomalies.push({ category: 'channel-status', code: 'block-outside', level: 'warn', text: `[channel-status] ${s.blocksDiscarded} block group(s) outside a complete block (${s.discardedFrames} frames) — no complete status block` });
  }

  const unknown = [];
  for (const ch of ['A', 'B']) {
    const st = parsed.activeStatus[ch];
    if (st) for (const f of st.fields) if (!f.known) unknown.push(`${ch}.${f.label}`);
  }
  if (unknown.length) {
    anomalies.push({ category: 'channel-status', code: 'unknown-field', level: 'warn', text: `[channel-status] unknown status field(s): ${unknown.join(', ')} — flagged, not guessed, does not mute` });
  }

  if (truthCheck?.validity?.first) {
    const e = truthCheck.validity.first;
    anomalies.push({ category: 'channel-status', code: 'v-truth-mismatch', level: 'bad', frame: e.frame, channel: e.channel, text: `[channel-status] first erroneous subframe: frame ${e.frame} ${e.channel} V bit ${e.actual} != truth ${e.expected}` });
  }
  if (truthCheck?.pcm?.first) {
    const e = truthCheck.pcm.first;
    anomalies.push({ category: 'reconstructed-audio', code: 'pcm-truth-mismatch', level: 'bad', frame: e.frame, channel: e.channel, text: `[reconstructed-audio] first PCM mismatch: frame ${e.frame} ${e.channel} decoded ${e.actual} != truth ${e.expected} (${e.wordBits}-bit)` });
  }
  if (truthCheck?.status?.first) {
    const e = truthCheck.status.first;
    anomalies.push({ category: 'channel-status', code: 'status-bit-mismatch', level: 'bad', frame: e.cBitIndex, channel: e.channel, text: `[channel-status] first misinterpreted status bit: ${e.channel} block ${e.blockIndex} C-bit ${e.cBitIndex} (byte ${e.byteIndex} bit ${e.bitIndex})` });
  }

  return {
    anomalies,
    transitions: { A: plan.channels?.A?.transitions ?? [], B: plan.channels?.B?.transitions ?? [] },
    undetermined: { A: plan.channels?.A?.undetermined ?? null, B: plan.channels?.B?.undetermined ?? null },
  };
}
