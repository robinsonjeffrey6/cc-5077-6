// Channel-status (C-bit) decoding for consumer (IEC 60958-3 / S/PDIF) and
// professional (AES3 / IEC 60958-4) modes. 192 C bits per block = 24 bytes.
//
// The status word is transported one bit per frame per channel, so a single
// damaged frame can corrupt bytes. The decoder therefore:
//   * collects a full 192-bit block per channel before decoding,
//   * validates the byte-23 CRC (professional) and reports it separately,
//   * never lets a damaged block leak into the next block's accumulation,
//   * reports unknown/reserved field values explicitly instead of guessing.

import {
  CONSUMER_FS,
  CONSUMER_WORDLEN_CODE,
  CONSUMER_WORDLEN_FIELD,
  CONSUMER_CATEGORY,
  PRO_FS,
  PRO_FS_CODE,
  PRO_WORDLEN_CODE,
  PRO_WORDLEN_FIELD,
  PRO_CHANNEL_MODE,
  PRO_USERBITS,
  EMPHASIS_CONSUMER,
  EMPHASIS_PRO,
  STATUS_BYTES,
  asciiFromBytes,
} from './format.js';

const CRC8_POLY = 0x1d; // x^8 + x^4 + x^3 + x^2 + 1

export function crc8(bytes, start = 0, end = bytes.length) {
  let c = 0;
  for (let i = start; i < end; i++) {
    c ^= bytes[i] & 0xff;
    for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ CRC8_POLY) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

export function isProfessional(bytes) {
  return (bytes[0] & 0x01) !== 0;
}

function fieldStatus(value, table, key) {
  const entry = table[key];
  if (entry === undefined || entry === null) {
    return { value, known: false, label: 'unknown' };
  }
  if (typeof entry === 'string') return { value, known: true, label: entry };
  return { value, known: true, label: entry.label, ...entry };
}

export function decodeConsumerStatus(bytes) {
  const b = bytes;
  const fsCode = ((b[3] >> 0) & 0x0f) | (((b[3] >> 7) & 0x01) << 7);
  const fsEntry = CONSUMER_FS[fsCode];
  const wlField = (b[4] >> 1) & 0x07;
  const wlSelect = CONSUMER_WORDLEN_FIELD[wlField];
  const maxBits = b[4] & 0x01 ? 24 : 20;
  const wordBits = wlSelect && wlSelect.removed != null ? maxBits - wlSelect.removed : null;

  const fields = [
    { id: 'pro', label: 'Format', value: 'consumer (S/PDIF)', known: true },
    { id: 'nonAudio', label: 'Non-audio (compressed)', value: (b[0] >> 1) & 1 ? 'yes' : 'no', known: true },
    { id: 'copyright', label: 'Copyright', value: (b[0] >> 2) & 1 ? 'not asserted' : 'asserted', known: true },
    {
      id: 'emphasis',
      label: 'Emphasis',
      value: EMPHASIS_CONSUMER[(b[0] >> 3) & 0x07] ?? 'unknown',
      known: EMPHASIS_CONSUMER[(b[0] >> 3) & 0x07] !== 'reserved' && EMPHASIS_CONSUMER[(b[0] >> 3) & 0x07] !== undefined,
    },
    { id: 'mode', label: 'Mode', value: (b[0] >> 6) & 0x03, known: true },
    {
      id: 'category',
      label: 'Category',
      value: CONSUMER_CATEGORY[b[1] & 0x7f] ?? `0x${(b[1] & 0x7f).toString(16).padStart(2, '0')}`,
      known: CONSUMER_CATEGORY[b[1] & 0x7f] !== undefined,
    },
    { id: 'source', label: 'Source number', value: b[2] & 0x0f, known: true },
    { id: 'channel', label: 'Channel number', value: (b[2] >> 4) & 0x0f, known: true },
    {
      id: 'fs',
      label: 'Sample rate',
      value: fsEntry ? fsEntry.label : 'unknown',
      numeric: fsEntry ? fsEntry.value : null,
      known: fsEntry !== undefined,
    },
    {
      id: 'clock',
      label: 'Clock accuracy',
      value: ['1000 ppm', '50 ppm', 'variable', 'reserved'][(b[3] >> 4) & 0x03],
      known: ((b[3] >> 4) & 0x03) !== 3,
    },
    {
      id: 'wordLength',
      label: 'Word length',
      value: wlSelect ? wlSelect.label : 'unknown',
      wordBits,
      maxBits,
      known: !!wlSelect,
    },
  ];

  return {
    mode: 'consumer',
    bytes: Uint8Array.from(b),
    fs: fsEntry ? fsEntry.value : null,
    fsLabel: fsEntry ? fsEntry.label : 'unknown',
    wordBits,
    maxBits,
    fields,
    unknown: fields.filter((f) => !f.known).map((f) => f.id),
  };
}

export function decodeProfessionalStatus(bytes) {
  const b = bytes;
  const fsCode = (b[0] >> 6) & 0x03;
  const fsEntry = PRO_FS[fsCode];
  const sbitsCode = b[2] & 0x07;
  const maxBits = sbitsCode === 4 ? 24 : sbitsCode === 2 ? 20 : null;
  const wlField = (b[2] >> 3) & 0x07;
  const wlEntry = PRO_WORDLEN_FIELD[wlField];
  const wordBits = maxBits != null && wlEntry && wlEntry.removed != null ? maxBits - wlEntry.removed : null;

  const crcOk = crc8(b, 0, 23) === b[23];
  const reliability = b[22];
  const fields = [
    { id: 'pro', label: 'Format', value: 'professional (AES3)', known: true },
    { id: 'nonAudio', label: 'Non-audio (compressed)', value: (b[0] >> 1) & 1 ? 'yes' : 'no', known: true },
    {
      id: 'emphasis',
      label: 'Emphasis',
      value: EMPHASIS_PRO[(b[0] >> 2) & 0x07] ?? 'unknown',
      known: EMPHASIS_PRO[(b[0] >> 2) & 0x07] !== 'reserved' && EMPHASIS_PRO[(b[0] >> 2) & 0x07] !== undefined,
    },
    { id: 'locked', label: 'Clock', value: (b[0] >> 5) & 1 ? 'unlocked' : 'locked', known: true },
    {
      id: 'fs',
      label: 'Sample rate',
      value: fsEntry ? fsEntry.label : 'unknown',
      numeric: fsEntry ? fsEntry.value : null,
      known: fsEntry !== undefined,
    },
    {
      id: 'channelMode',
      label: 'Channel mode',
      value: PRO_CHANNEL_MODE[b[1] & 0x0f] ?? `0x${(b[1] & 0x0f).toString(16)}`,
      known: PRO_CHANNEL_MODE[b[1] & 0x0f] !== undefined,
    },
    {
      id: 'userBits',
      label: 'User bit format',
      value: PRO_USERBITS[(b[1] >> 4) & 0x0f] ?? 'unknown',
      known: PRO_USERBITS[(b[1] >> 4) & 0x0f] !== undefined,
    },
    {
      id: 'sbits',
      label: 'Sample bits',
      value: sbitsCode === 2 ? '20-bit coordination' : sbitsCode === 4 ? '24-bit main audio' : sbitsCode === 6 ? 'user defined' : 'unknown',
      known: sbitsCode === 2 || sbitsCode === 4 || sbitsCode === 6,
    },
    {
      id: 'alignment',
      label: 'Alignment level',
      value: ['not indicated', 'EBU R68', 'SMPTE RP155', 'reserved'][(b[2] >> 6) & 0x03],
      known: ((b[2] >> 6) & 0x03) !== 3,
    },
    {
      id: 'wordLength',
      label: 'Word length',
      value: wlEntry ? wlEntry.label : 'unknown',
      wordBits,
      maxBits,
      known: !!wlEntry && maxBits != null,
    },
    { id: 'origin', label: 'Origin', value: asciiFromBytes(b.subarray(6, 10)), known: true },
    { id: 'destination', label: 'Destination', value: asciiFromBytes(b.subarray(10, 14)), known: true },
    { id: 'crc', label: 'Status CRC', value: crcOk ? 'ok' : 'MISMATCH', known: crcOk },
  ];

  return {
    mode: 'professional',
    bytes: Uint8Array.from(b),
    fs: fsEntry ? fsEntry.value : null,
    fsLabel: fsEntry ? fsEntry.label : 'unknown',
    wordBits,
    maxBits,
    crcOk,
    reliability,
    fields,
    unknown: fields.filter((f) => !f.known).map((f) => f.id),
  };
}

export function decodeStatus(bytes) {
  return isProfessional(bytes) ? decodeProfessionalStatus(bytes) : decodeConsumerStatus(bytes);
}

// Encode consumer status bytes. `wordBits` selects the length code, `fs` the
// sample-frequency code. Unknown rates throw rather than silently writing a
// wrong code.
export function encodeConsumerStatus({ fs = 48000, wordBits = 24, category = 0x00, source = 0, channel = 0, copy = false } = {}) {
  const fsCode = lookupConsumerFs(fs);
  const wl = CONSUMER_WORDLEN_CODE.get(wordBits);
  if (fsCode == null) throw new RangeError(`consumer status cannot represent ${fs} Hz`);
  if (!wl) throw new RangeError(`consumer status cannot represent ${wordBits}-bit`);
  const b = new Uint8Array(STATUS_BYTES);
  b[0] = 0; // consumer, PCM, copyright asserted, no emphasis, mode 0
  if (copy) b[0] |= 0x04;
  b[1] = category & 0x7f;
  b[2] = ((channel & 0x0f) << 4) | (source & 0x0f);
  b[3] = (fsCode & 0x0f) | (fsCode & 0x80 ? 0x80 : 0);
  b[4] = (wl.maxBits === 24 ? 0x01 : 0x00) | ((wl.field & 0x07) << 1);
  return b;
}

function lookupConsumerFs(fs) {
  for (const [code, entry] of Object.entries(CONSUMER_FS)) {
    if (entry.value === fs) return Number(code);
  }
  return null;
}

export function encodeProfessionalStatus({ fs = 48000, wordBits = 24, channelMode = 0x2, origin = 'SRC1', destination = 'DST1', channel = 0 } = {}) {
  const fsCode = PRO_FS_CODE.get(fs);
  const wl = PRO_WORDLEN_CODE.get(wordBits);
  if (fsCode == null) throw new RangeError(`professional status cannot represent ${fs} Hz`);
  if (!wl) throw new RangeError(`professional status cannot represent ${wordBits}-bit`);
  const b = new Uint8Array(STATUS_BYTES);
  b[0] = 0x01 | (fsCode << 6);
  b[0] |= 0x04; // emphasis none
  b[1] = (0x8 << 4) | (channelMode & 0x0f); // 192-bit user structure
  b[2] = (wl.sbits & 0x07) | ((wl.wordlen & 0x07) << 3);
  b[3] = channel & 0x1f; // multichannel channel number
  for (let i = 0; i < 4; i++) {
    b[6 + i] = origin.charCodeAt(i) & 0x7f;
    b[10 + i] = destination.charCodeAt(i) & 0x7f;
  }
  b[23] = crc8(b, 0, 23);
  return b;
}
