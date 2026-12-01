// Baseband generator for tests, the CLI and the panel's demo signal.
//
// Produces an IEC 60958 / AES3 baseband buffer with two channels carrying
// distinct, known signals so channel identity can be checked by ear and by
// measurement:
//   * channel A = a left-channel tone (default 440 Hz),
//   * channel B = a right-channel tone at a different frequency (default 660 Hz)
//     with a distinct amplitude, so swapping A/B is immediately audible.
//
// Supports both consumer and professional status, all supported word lengths,
// and deliberate fault injection: subframe parity damage, V-bit invalidity,
// status CRC corruption, and block-boundary truncation.

import {
  BLOCK_FRAMES,
  FRAME_BYTES,
  SUBFRAME_BYTES,
  PREAMBLE,
  STATUS_BYTES,
  encodeSample,
  statusBytesToBits,
  buildSubframe,
} from './format.js';
import { encodeConsumerStatus, encodeProfessionalStatus, crc8 } from './status.js';

export const DEFAULT_SIGNAL = Object.freeze({
  sampleRate: 48000,
  wordBits: 24,
  mode: 'consumer', // 'consumer' | 'professional'
  blockCount: 6,
  amplitude: 0.5,
  freqA: 440,
  freqB: 660,
});

function sampleAt(kind, i, sampleRate, amplitude) {
  const t = i / sampleRate;
  if (kind === 'sineA') return amplitude * Math.sin(2 * Math.PI * 440 * t);
  if (kind === 'sineB') return amplitude * 0.75 * Math.sin(2 * Math.PI * 660 * t);
  if (kind === 'ramp') return amplitude * ((i % 96) / 48 - 1);
  return 0;
}

// Deterministic per-channel test signals: A and B differ in both frequency and
// amplitude so any channel swap or blend is audible and measurable.
export function channelSignal(channel, i, { sampleRate = 48000, amplitude = 0.5, freqA = 440, freqB = 660 } = {}) {
  if (channel === 'A') return amplitude * Math.sin((2 * Math.PI * freqA * i) / sampleRate);
  return amplitude * 0.75 * Math.sin((2 * Math.PI * freqB * i) / sampleRate);
}

// Snap a frequency to the nearest integer number of cycles over `frames` so a
// looped playback has no discontinuity. Falls back to the requested frequency
// if that would move it more than ~2 Hz.
export function snapFrequency(target, frames, sampleRate, toleranceHz = 2) {
  if (frames <= 0) return target;
  const cycles = Math.max(1, Math.round((target * frames) / sampleRate));
  const snapped = (cycles * sampleRate) / frames;
  return Math.abs(snapped - target) <= toleranceHz ? snapped : target;
}

// Build status bytes for each channel; channel number in byte 2 differs so the
// identity is recoverable from status too, not only from the preamble.
export function buildStatus(mode, { sampleRate, wordBits, channel }) {
  if (mode === 'professional') {
    return encodeProfessionalStatus({ fs: sampleRate, wordBits, channel: channel === 'A' ? 0 : 1, origin: 'GENA', destination: channel === 'A' ? 'CHAN' : 'CHBN' });
  }
  return encodeConsumerStatus({ fs: sampleRate, wordBits, channel: channel === 'A' ? 0 : 1, source: 0, category: 0x02 });
}

// Fault plan:
//   parityFrames: array of frame indices whose A and/or B parity bit is flipped
//   invalidFrames: array of frame indices where the V bit is set
//   crcBlock: { channel, blockIndex } corrupts that block's status CRC
//   invalidStatus: { channel, byte, value } writes a reserved/unknown status
//     field without breaking the CRC, so the block stays reliable but one
//     field decodes as "unknown" (distinct from a corrupt status block)
//   truncateFrames: drop this many frames off the end
export function generateBaseband(options = {}) {
  const opts = { ...DEFAULT_SIGNAL, ...options };
  const { sampleRate, wordBits, mode, blockCount, amplitude } = opts;
  const parityFrames = new Set(options.parityFrames ?? []);
  const invalidFrames = new Set(options.invalidFrames ?? []);
  const parityChannels = options.parityChannels ?? ['A', 'B'];
  const crcBlock = options.crcBlock ?? null;
  const invalidStatus = options.invalidStatus ?? null;
  const truncateFrames = options.truncateFrames ?? 0;

  const totalFrames = Math.max(0, blockCount * BLOCK_FRAMES - truncateFrames);
  // Snap the demo tones to a whole number of cycles so looped playback is
  // seamless; record the frequencies actually used.
  const freqA = snapFrequency(opts.freqA, totalFrames, sampleRate);
  const freqB = snapFrequency(opts.freqB, totalFrames, sampleRate);
  const signalOpts = { ...opts, freqA, freqB };
  const status = {
    A: buildStatus(mode, { sampleRate, wordBits, channel: 'A' }),
    B: buildStatus(mode, { sampleRate, wordBits, channel: 'B' }),
  };
  // Corrupt a status CRC for a chosen block by mutating a copy used for that
  // block only.
  const statusPerBlock = { A: {}, B: {} };
  for (const ch of ['A', 'B']) {
    for (let b = 0; b < blockCount; b++) {
      const copy = Uint8Array.from(status[ch]);
      if (crcBlock && crcBlock.channel === ch && crcBlock.blockIndex === b) {
        copy[STATUS_BYTES - 1] ^= 0xff; // break CRC byte
      }
      statusPerBlock[ch][b] = copy;
    }
  }
  // Write a reserved status field in every block for one channel, then re-stamp
  // the professional CRC so the block itself remains reliable. The result is an
  // "unknown field" — decoded and flagged, but not a corrupt block.
  if (invalidStatus) {
    for (let b = 0; b < blockCount; b++) {
      const copy = statusPerBlock[invalidStatus.channel][b];
      copy[invalidStatus.byte] = invalidStatus.value & 0xff;
      if (mode === 'professional' && invalidStatus.byte < STATUS_BYTES - 1) {
        copy[STATUS_BYTES - 1] = crc8(copy, 0, STATUS_BYTES - 1);
      }
    }
  }

  const bits = { A: {}, B: {} };
  for (const ch of ['A', 'B']) {
    for (let b = 0; b < blockCount; b++) bits[ch][b] = statusBytesToBits(statusPerBlock[ch][b]);
  }

  const out = new Uint8Array(totalFrames * FRAME_BYTES);
  const view = new DataView(out.buffer);
  const wordSeen = { A: null, B: null };

  for (let i = 0; i < totalFrames; i++) {
    const block = Math.floor(i / BLOCK_FRAMES);
    const frameInBlock = i % BLOCK_FRAMES;
    for (const ch of ['A', 'B']) {
      const sampleF = channelSignal(ch, i, signalOpts);
      const slot24 = encodeSample(sampleF * 2 ** (wordBits - 1), wordBits);
      let preamble = ch === 'A' ? (frameInBlock === 0 ? PREAMBLE.Z : PREAMBLE.X) : PREAMBLE.Y;
      const cBit = bits[ch][block] ? bits[ch][block][frameInBlock] : 0;
      const validity = invalidFrames.has(i) && (options.invalidChannels ? options.invalidChannels.includes(ch) : true) ? 1 : 0;
      let word = buildSubframe({ preamble, slot24, validity, user: 0, channelStatus: cBit });
      // Optionally inject parity damage after the parity bit was computed.
      if (parityFrames.has(i) && parityChannels.includes(ch)) {
        word = (word ^ 0x80000000) >>> 0; // flip parity bit only
      }
      const chOffset = i * FRAME_BYTES + (ch === 'A' ? 0 : SUBFRAME_BYTES);
      view.setUint32(chOffset, word, true); // little-endian 'lsb' order
      wordSeen[ch] = word;
    }
    // Preserve the first generated word as a reference.
    if (i === 0) {
      // no-op; firstWord retained below
    }
  }

  return {
    bytes: out,
    order: 'lsb',
    options: { ...opts, freqA, freqB },
    status,
    statusPerBlock,
    totalFrames,
    expected: buildExpectedSignal(totalFrames, signalOpts),
    firstWord: view.getUint32(0, true),
  };
}

// The ideal (fault-free) channel signals the parser should reproduce for the
// same input, returned as Float32 arrays in the same scale as the parser's
// normalized output.
export function buildExpectedSignal(frames, opts = {}) {
  const o = { ...DEFAULT_SIGNAL, ...opts };
  const A = new Float32Array(frames);
  const B = new Float32Array(frames);
  const scale = 2 ** (o.wordBits - 1);
  for (let i = 0; i < frames; i++) {
    const aSlot = encodeSample(channelSignal('A', i, o) * scale, o.wordBits);
    const bSlot = encodeSample(channelSignal('B', i, o) * scale, o.wordBits);
    // Mirror the parser: sign-extend and normalize by the full-scale of the
    // declared word length.
    const sa = signExtend24(aSlot >>> (24 - o.wordBits), o.wordBits);
    const sb = signExtend24(bSlot >>> (24 - o.wordBits), o.wordBits);
    A[i] = sa / scale;
    B[i] = sb / scale;
  }
  return { A, B };
}

function signExtend24(raw, bits) {
  const shift = 32 - bits;
  return (raw << shift) >> shift;
}

// Convenience for writing raw captured S/PDIF: take a 32-bit little-endian
// word stream (as ALSA exposes) and produce the same baseband buffer.
export function fromWords(words, order = 'lsb') {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) view.setUint32(i * 4, words[i] >>> 0, order === 'lsb');
  return out;
}
