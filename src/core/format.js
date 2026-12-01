// IEC 60958-1 / AES3 subframe and channel-status baseband definitions.
//
// A subframe is 32 bits carried LSB-first on the wire:
//   bits  0-3   preamble (X / Y / Z)
//   bits  4-7   auxiliary bits
//   bits  8-27  audio sample word, 24-bit slot, left-justified
//   bit  28     V  validity (0 = valid audio)
//   bit  29     U  user data
//   bit  30     C  channel status (one bit per frame per channel)
//   bit  31     P  parity (even over bits 4..30)
// A frame is two subframes: channel A, then channel B. A block is 192 frames,
// so each channel accumulates 192 C bits (24 status bytes) per block. The Z
// preamble marks the first subframe (channel A) of a block.
//
// Note: this file only defines layout. It never converts a whole subframe to
// audio: the audio slot must be extracted and sign-extended on its own.

export const BLOCK_FRAMES = 192;
export const STATUS_BYTES = 24;
export const SUBFRAME_BYTES = 4;
export const FRAME_BYTES = 8;

export const PREAMBLE = Object.freeze({ X: 0x2, Y: 0x4, Z: 0x8 });
export const PREAMBLE_NAME = Object.freeze({ 0x2: 'X', 0x4: 'Y', 0x8: 'Z' });
export const PREAMBLE_BY_NAME = Object.freeze({ X: 0x2, Y: 0x4, Z: 0x8 });

// Word lengths supported by the 24-bit audio slot. A shorter word is stored
// left-justified; the low (24 - wordBits) bits are padding and must be zero in
// a canonical stream.
export const WORD_LENGTHS = Object.freeze([16, 18, 20, 24]);

export const AUDIO_SHIFT = 4;
export const AUDIO_MASK = 0x0ffffff0;
export const AUX_SHIFT = 4;
export const AUX_MASK = 0x000000f0;
export const PREAMBLE_MASK = 0x0000000f;

export const MAX_SAMPLE_24 = 0x7fffff;
export const MIN_SAMPLE_24 = -0x800000;

export const FIELD = Object.freeze({
  PREAMBLE: { shift: 0, width: 4 },
  AUX: { shift: 4, width: 4 },
  AUDIO: { shift: 4, width: 24 }, // 24-bit audio field occupies bits 4..27
  VALIDITY: { shift: 28, width: 1 },
  USER: { shift: 29, width: 1 },
  CHANNEL_STATUS: { shift: 30, width: 1 },
  PARITY: { shift: 31, width: 1 },
});

// Consumer (IEC 60958-3) sample-frequency code: status byte 3, bits 0..3,
// with byte 3 bit 7 acting as the high extension bit.
export const CONSUMER_FS = Object.freeze({
  0x00: { value: 44100, label: '44.1 kHz' },
  0x01: { value: null, label: 'not indicated' },
  0x02: { value: 48000, label: '48 kHz' },
  0x03: { value: 32000, label: '32 kHz' },
  0x04: { value: 22050, label: '22.05 kHz' },
  0x05: { value: 384000, label: '384 kHz' },
  0x06: { value: 24000, label: '24 kHz' },
  0x08: { value: 88200, label: '88.2 kHz' },
  0x09: { value: 768000, label: '768 kHz' },
  0x0a: { value: 96000, label: '96 kHz' },
  0x0b: { value: 128000, label: '128 kHz' },
  0x0c: { value: 176400, label: '176.4 kHz' },
  0x0d: { value: 352400, label: '352.4 kHz' },
  0x0e: { value: 192000, label: '192 kHz' },
  0x8d: { value: 705600, label: '705.6 kHz' },
});

export const CONSUMER_FS_CODE = new Map(
  Object.entries(CONSUMER_FS)
    .filter(([, v]) => v.value != null)
    .map(([k, v]) => [v.value, Number(k)]),
);

// Consumer word-length code: status byte 4. Bit 0 selects the maximum slot
// (0 = 20-bit, 1 = 24-bit). Bits 1..3 encode how many bits the sample word is
// shorter than that maximum: field 5 = no bits missing (full), 4 = 1 missing,
// 2 = 2 missing, 6 = 3 missing, 1 = 4 missing, 0 = not indicated. These are
// the raw field values (byte bits 1..3), matching IEC 60958-3 / ALSA.
export const CONSUMER_WORDLEN_FIELD = Object.freeze({
  0: { removed: null, label: 'not indicated' },
  1: { removed: 4, label: '20-bit / 16-bit' },
  2: { removed: 2, label: '22-bit / 18-bit' },
  4: { removed: 1, label: '23-bit / 19-bit' },
  5: { removed: 0, label: '24-bit / 20-bit' },
  6: { removed: 3, label: '21-bit / 17-bit' },
});

export const CONSUMER_WORDLEN_CODE = new Map([
  [16, { maxBits: 20, field: 1 }], // 20-bit max, 4 bits missing
  [18, { maxBits: 20, field: 2 }], // 20-bit max, 2 bits missing
  [20, { maxBits: 24, field: 1 }], // 24-bit max, 4 bits missing
  [24, { maxBits: 24, field: 5 }], // 24-bit max, full word
]);

// Professional (AES3 / IEC 60958-4) fs code: status byte 0, bits 6..7.
// Per IEC 60958-4 / ALSA: 00 = not indicated, 01 = 44.1 kHz, 10 = 48 kHz,
// 11 = 32 kHz. Codes 44.1k and 48k differ from a common mis-summary.
export const PRO_FS = Object.freeze({
  0x0: { value: null, label: 'not indicated' },
  0x1: { value: 44100, label: '44.1 kHz' },
  0x2: { value: 48000, label: '48 kHz' },
  0x3: { value: 32000, label: '32 kHz' },
});

export const PRO_FS_CODE = new Map([
  [44100, 0x1],
  [48000, 0x2],
  [32000, 0x3],
]);

// Professional sample-word-length field: status byte 2, bits 3..5. Encodes
// how many bits are missing from the maximum selected by bits 0..2 (SBITS:
// 2 = 20-bit coordination, 4 = 24-bit main audio).
export const PRO_WORDLEN_FIELD = Object.freeze({
  0: { removed: null, label: 'not indicated' },
  2: { removed: 2, label: '22-bit / 18-bit' },
  4: { removed: 1, label: '23-bit / 19-bit' },
  5: { removed: 0, label: '24-bit / 20-bit' },
  6: { removed: 4, label: '20-bit / 16-bit' },
});

// Professional word length encoded as { sbits, wordlen } for byte 2.
export const PRO_WORDLEN_CODE = new Map([
  [16, { sbits: 2, wordlen: 6 }], // 20-bit max, 4 removed
  [18, { sbits: 2, wordlen: 2 }], // 20-bit max, 2 removed
  [19, { sbits: 2, wordlen: 4 }], // 20-bit max, 1 removed
  [20, { sbits: 2, wordlen: 5 }], // 20-bit max, full
  [24, { sbits: 4, wordlen: 5 }], // 24-bit max, full
]);

export const CONSUMER_CATEGORY = Object.freeze({
  0x00: 'general',
  0x01: 'IEC 60908 CD',
  0x02: 'PCM coder / digital-to-digital converter',
  0x03: 'DAT / magnetic tape',
  0x04: 'broadcast',
  0x05: 'musical instrument',
  0x06: 'A/D converter',
  0x07: 'solid memory',
  0x08: 'experimental',
});

export const PRO_CHANNEL_MODE = Object.freeze({
  0x0: 'not indicated',
  0x2: 'stereophonic (A = left)',
  0x4: 'single channel',
  0x8: 'two channels',
  0xc: 'primary / secondary',
  0xf: 'vector to byte 3',
});

export const PRO_USERBITS = Object.freeze({
  0x0: 'not indicated',
  0x8: '192-bit structure',
  0xc: 'user defined',
});

export const EMPHASIS_CONSUMER = Object.freeze({
  0: 'none',
  1: '50/15 µs',
  2: 'reserved',
  3: 'reserved',
  4: 'reserved',
  5: 'reserved',
  6: 'reserved',
  7: 'reserved',
});

export const EMPHASIS_PRO = Object.freeze({
  0: 'not indicated',
  1: 'none',
  2: 'reserved',
  3: '50/15 µs',
  4: 'reserved',
  5: 'reserved',
  6: 'reserved',
  7: 'CCITT J.17',
});

export function preambleName(bits) {
  return PREAMBLE_NAME[bits & PREAMBLE_MASK] ?? null;
}

export function isSupportedWordBits(wordBits) {
  return WORD_LENGTHS.includes(wordBits);
}

export function clamp16(v) {
  return v < -32768 ? -32768 : v > 32767 ? 32767 : v;
}

// Sign-extend `raw` as an `bits`-wide two's-complement value.
export function signExtend(raw, bits) {
  const shift = 32 - bits;
  return (raw << shift) >> shift;
}

// Extract the audio slot (24-bit, left justified) from a raw subframe word.
export function audioSlot(word) {
  return (word >>> AUDIO_SHIFT) & 0xffffff;
}

// Decode a 24-bit slot to a sample value in the declared word length. The
// padding bits below the declared word length are shifted out explicitly; they
// are never part of the reconstructed sample.
export function decodeSample(slot24, wordBits) {
  const shift = 24 - wordBits;
  return signExtend(slot24 >>> shift, wordBits);
}

// Whether the padding bits between the declared sample word and the bottom of
// the 24-bit slot are zero. Bits 4..7 of the subframe are the aux nibble (the
// low 4 bits of the slot); they are not sample padding and are excluded. For a
// 24-bit word there is no padding.
export function paddingMask(wordBits) {
  if (wordBits >= 24) return 0;
  return ((1 << (24 - wordBits)) - 1) & ~0x0f & 0xffffff;
}

export function paddingIsClean(slot24, wordBits) {
  const mask = paddingMask(wordBits);
  return mask === 0 || (slot24 & mask) === 0;
}

// Aux bits live in subframe bits 4..7 (slot bits 0..3) only when the sample
// word is narrower than 24 bits.
export function auxBits(slot24, wordBits) {
  return wordBits < 24 ? slot24 & 0x0f : 0;
}

// Encode a sample into a 24-bit left-justified audio slot.
export function encodeSample(sample, wordBits) {
  const shift = 24 - wordBits;
  const max = (1 << (wordBits - 1)) - 1;
  const min = -(1 << (wordBits - 1));
  let v = Math.round(sample);
  if (v > max) v = max;
  if (v < min) v = min;
  const masked = v & ((1 << wordBits) - 1);
  return (masked << shift) & 0xffffff;
}

export function sampleRange(wordBits) {
  return { min: -(1 << (wordBits - 1)), max: (1 << (wordBits - 1)) - 1 };
}

// Even parity over bits 4..30. Bit 31 is set to the popcount parity of bits
// 4..30, so bits 4..31 together have even parity.
export function parityBit(word) {
  let x = (word >>> 4) & 0x0fffffff; // bits 4..31, before parity set
  x ^= x >>> 16;
  x ^= x >>> 8;
  x ^= x >>> 4;
  x ^= x >>> 2;
  x ^= x >>> 1;
  return x & 1;
}

// The 24-bit audio field occupies subframe bits 4..27. Its low 4 bits are the
// aux nibble when the sample word is narrower than 24 bits (IEC 60958 layout),
// so `aux` is the same four bits as slot24[0..3].
export function buildSubframe({ preamble, slot24 = 0, validity = 0, user = 0, channelStatus = 0 }) {
  let word = preamble & PREAMBLE_MASK;
  word |= (slot24 & 0xffffff) << AUDIO_SHIFT;
  word |= (validity ? 1 : 0) << 28;
  word |= (user ? 1 : 0) << 29;
  word |= (channelStatus ? 1 : 0) << 30;
  word |= parityBit(word) << 31;
  return word >>> 0;
}

export function byteToBitsLE(byte) {
  const out = new Array(8);
  for (let i = 0; i < 8; i++) out[i] = (byte >>> i) & 1;
  return out;
}

export function statusBytesToBits(bytes) {
  const bits = new Uint8Array(STATUS_BYTES * 8);
  for (let i = 0; i < STATUS_BYTES; i++) {
    for (let b = 0; b < 8; b++) bits[i * 8 + b] = (bytes[i] >>> b) & 1;
  }
  return bits;
}

export function bitsToStatusBytes(bits) {
  const bytes = new Uint8Array(STATUS_BYTES);
  for (let i = 0; i < STATUS_BYTES * 8; i++) {
    if (bits[i]) bytes[(i / 8) | 0] |= 1 << (i % 8);
  }
  return bytes;
}

export function asciiFromBytes(bytes) {
  let out = '';
  for (const b of bytes) out += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '·';
  return out;
}
