// IEC 60958 / AES3 baseband parser.
//
// Input is a "baseband" byte buffer in which each channel's 32-bit subframe is
// four bytes. Two storage orders are supported:
//   'lsb' : little-endian subframe (byte0 = bits 0..7). Matches raw S/PDIF
//           capture and the ALSA 32-bit IEC958 sample on a little-endian host.
//   'msb' : big-endian subframe (byte0 = bits 24..31).
//
// Per frame:
//   * channel identity comes from the X/Y/Z preamble (X or Z = channel A,
//     Y = channel B; Z marks the first frame of a block), so A/B are assigned
//     by the frame marker, never by byte order;
//   * the 24-bit audio slot, aux field and V/U/C/P flags are extracted
//     individually. A whole 32-bit subframe is never cast to a PCM sample.
//
// Per block (192 frames = 192 C bits = 24 status bytes per channel):
//   * the C bit of every frame is appended to its channel's block accumulator;
//   * accumulation resets exactly at each Z, so a frame (even a parity-bad one)
//     in block N can never write into block N+1's channel status;
//   * a block is decoded only if it is complete (exactly 192 frames, opened by
//     a Z). A block with any frame parity error, or a failing professional
//     CRC-8, is marked unreliable and is *not* adopted; the frames of that
//     block use the last reliable status instead (carry-forward), so corrupt
//     status cannot redefine the channel for the following audio.
//
// Audio is sign-extended from the declared word length; the padding bits below
// that length are shifted out and never mixed into the waveform.

import {
  BLOCK_FRAMES,
  FRAME_BYTES,
  SUBFRAME_BYTES,
  AUDIO_SHIFT,
  AUDIO_MASK,
  PREAMBLE_MASK,
  PREAMBLE_NAME,
  WORD_LENGTHS,
  signExtend,
  paddingIsClean,
} from './format.js';
import { decodeStatus, crc8, isProfessional } from './status.js';

export const STORAGE = Object.freeze({ LSB: 'lsb', MSB: 'msb' });

export const DEFAULT_POLICY = Object.freeze({
  invalid: 'mute', // V bit set: 'mute' | 'zero' | 'pass'
  parity: 'mute', // subframe parity failed: 'mute' | 'pass'
  unknownStatus: 'mute', // no status for this block yet: 'mute' | 'pass'
  corruptStatus: 'mute', // this block's status was unreliable: 'mute' | 'hold'
  fallbackWordBits: 24,
  // Width used only to audition a capture that contains no complete status
  // block (a mid-block clip). It is always labelled provisional; it must
  // never be reported as a confirmed word length.
  provisionalWordBits: 24,
});

export const POLICIES = Object.freeze([
  { id: 'broadcast-safe', label: 'Broadcast-safe (frame mask)', invalid: 'mute', parity: 'mute', unknownStatus: 'mute', corruptStatus: 'hold', fallbackWordBits: 24, provisionalWordBits: 24 },
  { id: 'strict', label: 'Strict (reject bad blocks)', invalid: 'mute', parity: 'mute', unknownStatus: 'mute', corruptStatus: 'mute', fallbackWordBits: 24, provisionalWordBits: 24 },
  { id: 'rough-pass', label: 'Rough pass (flag only)', invalid: 'pass', parity: 'pass', unknownStatus: 'pass', corruptStatus: 'hold', fallbackWordBits: 24, provisionalWordBits: 24 },
  // Audition a status-less mid-block clip: real V/parity faults are still
  // muted, but frames with no assembled status block are decoded at the
  // provisional width so the clip can be listened to. The interpretation stays
  // 'undetermined' in the result and the UI must say so.
  { id: 'clip-audition', label: 'Clip audition (provisional width; interpretation undetermined)', invalid: 'mute', parity: 'mute', unknownStatus: 'pass', corruptStatus: 'hold', fallbackWordBits: 24, provisionalWordBits: 24 },
]);

export function policyById(id) {
  return POLICIES.find((p) => p.id === id) ?? POLICIES[0];
}

function readWord(bytes, offset, order) {
  if (order === STORAGE.MSB) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  }
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

// Bits 4..31 must have even parity; bit 31 is the parity bit for bits 4..30.
export function evenParityOk(word) {
  let x = word >>> 4;
  x ^= x >>> 16;
  x ^= x >>> 8;
  x ^= x >>> 4;
  x ^= x >>> 2;
  x ^= x >>> 1;
  return (x & 1) === 0;
}

export function subframeFields(word) {
  const slot24 = (word & AUDIO_MASK) >>> AUDIO_SHIFT;
  return {
    word,
    preambleBits: word & PREAMBLE_MASK,
    preamble: PREAMBLE_NAME[word & PREAMBLE_MASK] ?? null,
    slot24,
    validity: (word >>> 28) & 1,
    user: (word >>> 29) & 1,
    channelStatus: (word >>> 30) & 1,
    parity: (word >>> 31) & 1,
    parityOk: evenParityOk(word),
  };
}

export function decodeSample(slot24, wordBits) {
  const shift = 24 - wordBits;
  return signExtend(slot24 >>> shift, wordBits);
}

function auxOf(slot24, wordBits) {
  return wordBits < 24 ? slot24 & 0x0f : 0;
}

function legalFramePair(a, b) {
  return (a === 0x2 || a === 0x8) && b === 0x4;
}

export function detectOrder(bytes) {
  let best = { order: STORAGE.LSB, offset: 0, score: -1 };
  for (const order of [STORAGE.LSB, STORAGE.MSB]) {
    for (let phase = 0; phase < FRAME_BYTES; phase++) {
      let score = 0;
      for (let off = phase; off + FRAME_BYTES <= bytes.length; off += FRAME_BYTES) {
        const a = readWord(bytes, off, order) & PREAMBLE_MASK;
        const b = readWord(bytes, off + SUBFRAME_BYTES, order) & PREAMBLE_MASK;
        if (legalFramePair(a, b)) score++;
      }
      if (score > best.score) best = { order, offset: phase, score };
    }
  }
  return best;
}

class ChannelBlock {
  constructor(blockIndex, startFrame) {
    this.blockIndex = blockIndex;
    this.startFrame = startFrame;
    this.bits = new Uint8Array(BLOCK_FRAMES);
    this.count = 0;
    this.parityErrors = 0;
  }
  push(cBit, parityOk) {
    if (this.count >= BLOCK_FRAMES) return;
    this.bits[this.count++] = cBit ? 1 : 0;
    if (!parityOk) this.parityErrors++;
  }
  get complete() {
    return this.count === BLOCK_FRAMES;
  }
  toBytes() {
    const out = new Uint8Array(24);
    for (let i = 0; i < this.count; i++) if (this.bits[i]) out[(i / 8) | 0] |= 1 << (i % 8);
    return out;
  }
}

export function parseBaseband(bytes, options = {}) {
  const detect = options.order ? { order: options.order, offset: options.startOffset ?? 0 } : detectOrder(bytes);
  const order = detect.order;
  const policy = { ...DEFAULT_POLICY, ...(options.policy ?? {}) };

  // ---- Pass 1: frames + per-channel C-bit accumulation ------------------
  const rawFrames = [];
  const blockList = { A: [], B: [] };
  let offset = detect.offset;
  let skippedBytes = detect.offset;
  let blockIndex = -1;
  let frameInBlock = 0;
  let inBlock = false;
  let cur = null;
  let parityErrors = 0;
  let invalidFrames = 0;

  const closeBlock = () => {
    if (!cur) return;
    for (const ch of ['A', 'B']) if (cur[ch].complete) blockList[ch].push(cur[ch]);
    cur = null;
  };

  while (offset + FRAME_BYTES <= bytes.length) {
    const firstWord = readWord(bytes, offset, order);
    const secondWord = readWord(bytes, offset + SUBFRAME_BYTES, order);
    const aBits = firstWord & PREAMBLE_MASK;
    const bBits = secondWord & PREAMBLE_MASK;

    if (!legalFramePair(aBits, bBits)) {
      closeBlock();
      inBlock = false;
      offset++;
      skippedBytes++;
      continue;
    }

    if (aBits === 0x8) {
      closeBlock();
      blockIndex++;
      frameInBlock = 0;
      inBlock = true;
      cur = { A: new ChannelBlock(blockIndex, rawFrames.length), B: new ChannelBlock(blockIndex, rawFrames.length) };
    } else if (!inBlock || !cur) {
      // Mid-block entry or a run of X/Y without a preceding Z: these frames
      // belong to no well-formed block.
      inBlock = false;
      cur = null;
    }

    const a = subframeFields(firstWord);
    const b = subframeFields(secondWord);
    if (!a.parityOk || !b.parityOk) parityErrors++;
    if (a.validity || b.validity) invalidFrames++;

    if (inBlock && cur) {
      cur.A.push(a.channelStatus, a.parityOk);
      cur.B.push(b.channelStatus, b.parityOk);
    }

    rawFrames.push({
      index: rawFrames.length,
      blockIndex: inBlock ? blockIndex : -1,
      frameInBlock: inBlock ? frameInBlock : -1,
      firstWord,
      secondWord,
      a,
      b,
      parityOk: a.parityOk && b.parityOk,
    });
    if (inBlock) frameInBlock++;
    offset += FRAME_BYTES;
  }
  closeBlock();

  // ---- Decode complete blocks; decide reliability + carry-forward -------
  const blockRecords = { A: [], B: [] };
  const blockMap = { A: new Map(), B: new Map() };
  const lastReliable = { A: null, B: null };
  let blocksDecoded = 0;
  let blocksUnreliable = 0;
  let statusCrcErrors = 0;

  for (const ch of ['A', 'B']) {
    for (const acc of blockList[ch]) {
      const decoded = decodeStatus(acc.toBytes());
      const crcOk = decoded.mode !== 'professional' || decoded.crcOk;
      if (!crcOk) statusCrcErrors++;
      const reliable = acc.parityErrors === 0 && crcOk;
      const record = {
        channel: ch,
        blockIndex: acc.blockIndex,
        startFrame: acc.startFrame,
        endFrame: acc.startFrame + acc.count - 1,
        status: decoded,
        integrity: { complete: true, parityErrors: acc.parityErrors, crcOk },
        reliable,
        adopted: reliable,
        effectiveStatus: reliable ? decoded : lastReliable[ch],
      };
      if (reliable) lastReliable[ch] = decoded;
      blockRecords[ch].push(record);
      blockMap[ch].set(acc.blockIndex, record);
      blocksDecoded++;
      if (!reliable) blocksUnreliable++;
    }
    // Note partial (incomplete) blocks were never pushed to blockList; their
    // frames carry a blockIndex with no decoded record.
  }
  const discardedBlockIndexes = new Set();
  for (const f of rawFrames) {
    if (!blockMap.A.has(f.blockIndex) && !blockMap.B.has(f.blockIndex)) discardedBlockIndexes.add(f.blockIndex);
  }
  const discardedFrames = rawFrames.filter((f) => discardedBlockIndexes.has(f.blockIndex)).length;

  // ---- Pass 2: word length + policy -------------------------------------
  const wordBitsOf = (st) => (st && WORD_LENGTHS.includes(st.wordBits) ? st.wordBits : policy.fallbackWordBits);
  const provisionalBits = WORD_LENGTHS.includes(policy.provisionalWordBits) ? policy.provisionalWordBits : policy.fallbackWordBits;
  let paddingIssues = 0;

  // Resolve, per channel and per block index, the word length that may be
  // applied. The rule is strict: a new word length is released only when a
  // *complete, reliable* status block is reached at its Z boundary. An
  // unreliable block holds the previous confirmed width (carry-forward); a
  // Z-opened but incomplete trailing block inherits the preceding reliable
  // block; frames with blockIndex -1 (a mid-block excerpt with no Z and no
  // assembled status in the capture) get only a PROVISIONAL width and are
  // flagged 'undetermined' — they may be auditioned but never interpreted as
  // a confirmed word length.
  const blockFrameRange = new Map();
  const blockIndexOrder = [];
  for (const rf of rawFrames) {
    if (!blockFrameRange.has(rf.blockIndex)) {
      blockFrameRange.set(rf.blockIndex, { first: rf.index, last: rf.index, count: 0 });
      blockIndexOrder.push(rf.blockIndex);
    }
    const range = blockFrameRange.get(rf.blockIndex);
    range.last = rf.index;
    range.count++;
  }

  const widthByBlock = { A: new Map(), B: new Map() };
  const wordLengthPlan = { provisionalWordBits: provisionalBits, channels: { A: null, B: null } };

  for (const ch of ['A', 'B']) {
    const segments = [];
    const transitions = [];
    let undetermined = null;
    let lastConfirmed = null; // { blockIndex, wordBits }

    const markUndetermined = (bi, range, reason) => {
      if (!undetermined) {
        undetermined = { blockIndex: bi, firstFrame: range.first, lastFrame: range.last, frameCount: range.count, reason };
      }
    };

    for (const bi of blockIndexOrder) {
      const range = blockFrameRange.get(bi);
      const rec = blockMap[ch].get(bi);

      if (bi === -1) {
        segments.push({ blockIndex: -1, firstFrame: range.first, lastFrame: range.last, frameCount: range.count, wordBits: provisionalBits, state: 'provisional', status: null });
        markUndetermined(-1, range, 'mid-block excerpt: no Z boundary and no complete status block in capture');
        widthByBlock[ch].set(-1, segments[segments.length - 1]);
        continue;
      }

      if (rec && rec.reliable && rec.status && WORD_LENGTHS.includes(rec.status.wordBits)) {
        const wb = rec.status.wordBits;
        if (lastConfirmed && lastConfirmed.wordBits !== wb) {
          transitions.push({
            channel: ch,
            blockIndex: bi,
            boundaryFrame: rec.startFrame,
            fromWordBits: lastConfirmed.wordBits,
            toWordBits: wb,
            adopted: true,
            basis: 'reliable-complete-block-boundary',
          });
        }
        lastConfirmed = { blockIndex: bi, wordBits: wb };
        const seg = { blockIndex: bi, firstFrame: rec.startFrame, lastFrame: rec.endFrame, wordBits: wb, state: 'established', status: rec.status, reliable: true };
        segments.push(seg);
        widthByBlock[ch].set(bi, seg);
        continue;
      }

      if (rec) {
        // Complete but unreliable block: its own declared width is never
        // adopted; hold the last confirmed width (or stay provisional).
        const wb = lastConfirmed ? lastConfirmed.wordBits : provisionalBits;
        const seg = {
          blockIndex: bi, firstFrame: rec.startFrame, lastFrame: rec.endFrame, wordBits: wb,
          state: lastConfirmed ? 'carried' : 'provisional', status: rec.effectiveStatus, reliable: false,
          declaredWordBits: rec.status?.wordBits ?? null,
        };
        segments.push(seg);
        widthByBlock[ch].set(bi, seg);
        if (!lastConfirmed) markUndetermined(bi, range, 'first status block is unreliable: no confirmed word length');
        continue;
      }

      // A Z-opened block that never reached 192 frames (truncated tail): no
      // record, but the preceding reliable block still defines the width.
      const wb = lastConfirmed ? lastConfirmed.wordBits : provisionalBits;
      const seg = {
        blockIndex: bi, firstFrame: range.first, lastFrame: range.last, frameCount: range.count,
        wordBits: wb, state: lastConfirmed ? 'carried' : 'provisional', status: null, incomplete: true,
      };
      segments.push(seg);
      widthByBlock[ch].set(bi, seg);
      if (!lastConfirmed) markUndetermined(bi, range, 'incomplete block and no preceding reliable status');
    }

    wordLengthPlan.channels[ch] = { segments, transitions, undetermined };
  }

  const frames = rawFrames.map((rf) => {
    const recA = blockMap.A.get(rf.blockIndex);
    const recB = blockMap.B.get(rf.blockIndex);
    const segA = widthByBlock.A.get(rf.blockIndex);
    const segB = widthByBlock.B.get(rf.blockIndex);
    const statusA = segA?.status ?? (recA ? recA.effectiveStatus : null);
    const statusB = segB?.status ?? (recB ? recB.effectiveStatus : null);
    const reliableA = recA ? recA.reliable : false;
    const reliableB = recB ? recB.reliable : false;
    const wbA = segA?.wordBits ?? wordBitsOf(statusA);
    const wbB = segB?.wordBits ?? wordBitsOf(statusB);
    const wlStateA = segA?.state ?? 'provisional';
    const wlStateB = segB?.state ?? 'provisional';
    const auxA = auxOf(rf.a.slot24, wbA);
    const auxB = auxOf(rf.b.slot24, wbB);
    const padA = paddingIsClean(rf.a.slot24, wbA);
    const padB = paddingIsClean(rf.b.slot24, wbB);
    if (!padA || !padB) paddingIssues++;

    return {
      index: rf.index,
      blockIndex: rf.blockIndex,
      frameInBlock: rf.frameInBlock,
      parityOk: rf.parityOk,
      raw: {
        A: rawView(rf.firstWord, rf.a, auxA),
        B: rawView(rf.secondWord, rf.b, auxB),
      },
      status: { A: statusA, B: statusB },
      statusReliable: { A: reliableA, B: reliableB },
      wordLengthState: { A: wlStateA, B: wlStateB },
      channels: {
        A: applyPolicy({ f: rf.a, status: statusA, statusReliable: reliableA, wordBits: wbA, wordLengthState: wlStateA, paddingClean: padA, aux: auxA }, policy),
        B: applyPolicy({ f: rf.b, status: statusB, statusReliable: reliableB, wordBits: wbB, wordLengthState: wlStateB, paddingClean: padB, aux: auxB }, policy),
      },
    };
  });

  const stats = {
    bytes: bytes.length,
    order,
    framePhase: detect.offset,
    frames: frames.length,
    skippedBytes,
    parityErrors,
    invalidFrames,
    paddingIssues,
    blocksDecoded,
    blocksUnreliable,
    blocksDiscarded: discardedBlockIndexes.size,
    discardedFrames,
    statusCrcErrors,
    channelBlocks: { A: blockRecords.A.length, B: blockRecords.B.length },
    channelReliable: {
      A: blockRecords.A.filter((r) => r.reliable).length,
      B: blockRecords.B.filter((r) => r.reliable).length,
    },
  };

  return {
    order,
    policy,
    stats,
    frames,
    blocks: blockRecords,
    wordLengthPlan,
    activeStatus: { A: lastReliable.A, B: lastReliable.B },
    wordBits: { A: wordBitsOf(lastReliable.A), B: wordBitsOf(lastReliable.B) },
  };
}

function rawView(word, f, aux) {
  return {
    word,
    preamble: f.preamble,
    preambleBits: f.preambleBits,
    slot24: f.slot24,
    aux,
    V: f.validity,
    U: f.user,
    C: f.channelStatus,
    P: f.parity,
    parityOk: f.parityOk,
  };
}

function applyPolicy({ f, status, statusReliable, wordBits, wordLengthState = 'established', paddingClean, aux }, policy) {
  const issues = [];
  if (!f.parityOk) issues.push('parity');
  if (f.validity) issues.push('validity');
  if (status == null) issues.push('status-pending');
  if (status != null && !statusReliable) issues.push('status-unreliable');
  if (!paddingClean) issues.push('padding');
  if (aux !== 0) issues.push('aux');

  let sample = decodeSample(f.slot24, wordBits);
  if (policy.invalid === 'zero' && f.validity) sample = 0;

  let muted = false;
  if (policy.parity === 'mute' && !f.parityOk) muted = true;
  if (policy.invalid === 'mute' && f.validity) muted = true;
  if (policy.unknownStatus === 'mute' && status == null) muted = true;
  if (status != null && !statusReliable) {
    if (policy.corruptStatus === 'mute') muted = true;
  }

  if (muted) sample = 0;

  return {
    sample,
    normalized: muted ? 0 : sample / 2 ** (wordBits - 1),
    muted,
    issues,
    wordBits,
    wordLengthState,
    interpretation: wordLengthState === 'provisional' ? 'undetermined' : wordLengthState,
    declaredValid: !f.validity,
    auxLeak: aux !== 0,
    paddingLeak: !paddingClean,
    statusReliable,
  };
}

// --- Rendering and recovery strategies -----------------------------------

export function renderChannels(parsed) {
  const n = parsed.frames.length;
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    A[i] = parsed.frames[i].channels.A.normalized;
    B[i] = parsed.frames[i].channels.B.normalized;
  }
  return { A, B };
}

// Re-apply a different policy without reparsing (uses stored raw fields).
export function repolicy(parsed, policyOverride) {
  const policy = { ...parsed.policy, ...policyOverride };
  const frames = parsed.frames.map((fr) => {
    const wbA = fr.channels.A.wordBits;
    const wbB = fr.channels.B.wordBits;
    const wlA = fr.channels.A.wordLengthState ?? 'established';
    const wlB = fr.channels.B.wordLengthState ?? 'established';
    const rA = fr.raw.A;
    const rB = fr.raw.B;
    return {
      ...fr,
      channels: {
        A: applyPolicy({ f: fieldsFromRaw(rA), status: fr.status.A, statusReliable: fr.statusReliable.A, wordBits: wbA, wordLengthState: wlA, paddingClean: !fr.channels.A.paddingLeak, aux: rA.aux }, policy),
        B: applyPolicy({ f: fieldsFromRaw(rB), status: fr.status.B, statusReliable: fr.statusReliable.B, wordBits: wbB, wordLengthState: wlB, paddingClean: !fr.channels.B.paddingLeak, aux: rB.aux }, policy),
      },
    };
  });
  return { ...parsed, policy, frames };
}

function fieldsFromRaw(r) {
  return {
    slot24: r.slot24,
    validity: r.V,
    user: r.U,
    channelStatus: r.C,
    parity: r.P,
    parityOk: r.parityOk,
  };
}

// Frame masking: mute only the individual frames whose own parity or V-bit
// fails; keep audio for every other frame, including frames whose block status
// was unreliable (their audio is still usable). This is the lenient strategy
// and is independent of the parser's selected policy.
export function frameMasked(parsed) {
  const n = parsed.frames.length;
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const fr = parsed.frames[i];
    const wbA = fr.channels.A.wordBits;
    const wbB = fr.channels.B.wordBits;
    const badA = !fr.raw.A.parityOk || fr.raw.A.V;
    const badB = !fr.raw.B.parityOk || fr.raw.B.V;
    A[i] = badA ? 0 : decodeSample(fr.raw.A.slot24, wbA) / 2 ** (wbA - 1);
    B[i] = badB ? 0 : decodeSample(fr.raw.B.slot24, wbB) / 2 ** (wbB - 1);
  }
  return { A, B };
}

// Whole-block rejection: any error in a block (any frame parity/V failure, or
// an unreliable status block) mutes the entire block for both channels. Also
// independent of the parser's selected policy.
export function blockRejected(parsed) {
  const n = parsed.frames.length;
  const bad = new Set();
  for (const fr of parsed.frames) {
    if (!fr.parityOk || fr.raw.A.V || fr.raw.B.V) bad.add(fr.blockIndex);
  }
  for (const ch of ['A', 'B']) for (const rec of parsed.blocks[ch]) if (!rec.reliable) bad.add(rec.blockIndex);
  const A = new Float32Array(n);
  const B = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const fr = parsed.frames[i];
    const wbA = fr.channels.A.wordBits;
    const wbB = fr.channels.B.wordBits;
    const isBad = bad.has(fr.blockIndex);
    A[i] = isBad ? 0 : decodeSample(fr.raw.A.slot24, wbA) / 2 ** (wbA - 1);
    B[i] = isBad ? 0 : decodeSample(fr.raw.B.slot24, wbB) / 2 ** (wbB - 1);
  }
  return { A, B };
}

function signalMeasure(sig, reference) {
  const n = sig.A.length;
  let nonSilent = 0;
  let energy = 0;
  let errorEnergy = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = sig.A[i];
    const b = sig.B[i];
    if (a !== 0 || b !== 0) nonSilent++;
    energy += a * a + b * b;
    peak = Math.max(peak, Math.abs(a), Math.abs(b));
    if (reference) {
      const da = a - reference.A[i];
      const db = b - reference.B[i];
      errorEnergy += da * da + db * db;
    }
  }
  return { nonSilentFrames: nonSilent, energy, peak, errorEnergy: reference ? errorEnergy : null };
}

export function compareRecovery(parsed, reference = null) {
  return {
    frames: parsed.frames.length,
    frameMasking: signalMeasure(frameMasked(parsed), reference),
    blockRejection: signalMeasure(blockRejected(parsed), reference),
  };
}

export { crc8, isProfessional };
