// Minimal 16-bit PCM WAV writer. The parser's normalized Float32 samples are
// converted to 16-bit integers here, which is a deliberate, declared output
// depth; the recovered sample values themselves are 16/18/20/24-bit and remain
// available to the caller for verification.

export function encodeWav({ A, B, sampleRate }) {
  const frames = Math.min(A.length, B.length);
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < frames; i++) {
    view.setInt16(off, floatToInt16(A[i]), true);
    view.setInt16(off + 2, floatToInt16(B[i]), true);
    off += 4;
  }
  return new Uint8Array(buffer);
}

function floatToInt16(v) {
  const s = Math.max(-1, Math.min(1, v));
  return Math.round(s < 0 ? s * 32768 : s * 32767);
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}
