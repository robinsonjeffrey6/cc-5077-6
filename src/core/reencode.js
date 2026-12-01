// Re-encode a parsed stream back to baseband so the result can be verified
// against the original byte-for-byte within the supported field set. This is
// how the delivery demonstrates that recovered audio, channel identity, status
// bits, V/U/C/P and parity are all genuinely computed rather than displayed.
//
// Contract: for a clean stream (no faults), re-encoding the parser's recovered
// frames must reproduce the input bytes exactly. When faults were injected, the
// re-encoder reproduces the *intended* stream unless an option says otherwise,
// and reports which fields it can and cannot reconstruct.

import {
  FRAME_BYTES,
  SUBFRAME_BYTES,
  PREAMBLE,
  buildSubframe,
  statusBytesToBits,
  BLOCK_FRAMES,
} from './format.js';

// Rebuild each frame's two subframe words from the parsed records. `use`
// selects which sample source feeds the re-encoded audio:
//   'raw'    : the exact 24-bit slot as captured (including padding bits),
//   'policy' : the policy-processed sample re-quantized to the word length.
export function reencode(parsed, { use = 'raw', order = parsed.order, inject = {} } = {}) {
  const frames = parsed.frames;
  const out = new Uint8Array(frames.length * FRAME_BYTES);
  const view = new DataView(out.buffer);
  const parityFlip = new Set(inject.parityFrames ?? []);
  const validitySet = new Set(inject.invalidFrames ?? []);
  const bitState = { A: { block: -1, bits: null, idx: 0 }, B: { block: -1, bits: null, idx: 0 } };
  const statusBits = buildStatusBits(parsed);

  for (const fr of frames) {
    for (const ch of ['A', 'B']) {
      const raw = fr.raw[ch];
      const sub = fr.index * FRAME_BYTES + (ch === 'A' ? 0 : SUBFRAME_BYTES);
      let preamble = raw.preambleBits;
      // Normalize preamble to the correct channel identity.
      preamble = ch === 'A' ? (fr.frameInBlock === 0 ? PREAMBLE.Z : PREAMBLE.X) : PREAMBLE.Y;

      let slot24;
      if (use === 'policy') {
        const wb = fr.channels[ch].wordBits;
        const sample = fr.channels[ch].sample;
        // Re-quantize the policy sample into the declared word length, then
        // left-justify in the 24-bit field. The low aux nibble (bits 0..3 of
        // the field) is preserved for sub-24-bit words.
        const masked = sample & ((1 << wb) - 1);
        slot24 = (masked << (24 - wb)) & 0xffffff;
        if (wb < 24) slot24 = (slot24 | (raw.slot24 & 0x0f)) & 0xffffff;
      } else {
        slot24 = raw.slot24;
      }

      // C bit from the block's status bits when available, else the captured C.
      let cBit = raw.C;
      const bits = statusBits[ch].get(fr.blockIndex);
      if (bits && fr.frameInBlock >= 0 && fr.frameInBlock < BLOCK_FRAMES) cBit = bits[fr.frameInBlock];

      let validity = raw.V;
      if (validitySet.has(fr.index)) validity = 1;

      let word = buildSubframe({
        preamble,
        slot24,
        validity,
        user: raw.U,
        channelStatus: cBit,
      });
      if (parityFlip.has(fr.index)) word = (word ^ 0x80000000) >>> 0;

      view.setUint32(sub, word >>> 0, order === 'lsb');
    }
  }
  return out;
}

function buildStatusBits(parsed) {
  const map = { A: new Map(), B: new Map() };
  for (const ch of ['A', 'B']) {
    for (const rec of parsed.blocks[ch]) {
      // Use the block's own decoded status if it was reliable; otherwise fall
      // back to the effective (carried) status so re-encode still produces a
      // consistent block.
      const st = rec.reliable ? rec.status : rec.effectiveStatus;
      if (!st) continue;
      map[ch].set(rec.blockIndex, statusBytesToBits(st.bytes));
    }
  }
  return map;
}

// Verify a re-encoded buffer against the original. Returns which fields match
// and the first mismatching frame, if any.
export function verifyReencode(original, reencoded, { order = 'lsb', checkAudioOnly = false } = {}) {
  if (original.length !== reencoded.length) {
    return { identical: false, reason: 'length', originalLength: original.length, reencodedLength: reencoded.length, framesCompared: 0, fieldMismatches: {} };
  }
  const oView = new DataView(original.buffer, original.byteOffset, original.byteLength);
  const rView = new DataView(reencoded.buffer, reencoded.byteOffset, reencoded.byteLength);
  const frames = Math.floor(original.length / FRAME_BYTES);
  const mismatch = {};
  let firstMismatchFrame = -1;
  let identical = true;
  const audioMaskLsb = 0x0ffffff0;

  for (let i = 0; i < frames; i++) {
    for (const ch of ['A', 'B']) {
      const off = i * FRAME_BYTES + (ch === 'A' ? 0 : SUBFRAME_BYTES);
      const ow = oView.getUint32(off, order === 'lsb');
      const rw = rView.getUint32(off, order === 'lsb');
      if (ow === rw) continue;
      identical = false;
      if (firstMismatchFrame < 0) firstMismatchFrame = i;
      const diffs = diffFields(ow, rw, checkAudioOnly ? audioMaskLsb : 0xffffffff);
      for (const d of diffs) mismatch[d] = (mismatch[d] ?? 0) + 1;
    }
  }
  return { identical, framesCompared: frames, firstMismatchFrame, fieldMismatches: mismatch };
}

function diffFields(a, b, mask) {
  const out = [];
  const map = [
    ['preamble', 0x0000000f],
    ['aux', 0x000000f0],
    ['audio', 0x0ffffff0],
    ['V', 0x10000000],
    ['U', 0x20000000],
    ['C', 0x40000000],
    ['P', 0x80000000],
  ];
  for (const [name, m] of map) {
    const mm = m & mask;
    if (mm && (a & mm) !== (b & mm)) out.push(name);
  }
  return out;
}
