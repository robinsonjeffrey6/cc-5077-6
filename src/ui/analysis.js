// Signal analysis for the panel: true amplitude measurement and a robust
// frequency estimate of the reconstructed waveform (zero-crossing based, which is
// enough to confirm channel identity and tone presence without pulling in an
// FFT library).

export function rms(sig) {
  let sum = 0;
  for (let i = 0; i < sig.length; i++) sum += sig[i] * sig[i];
  return Math.sqrt(sum / Math.max(1, sig.length));
}

// Estimate the dominant frequency by counting upward zero crossings over the
// whole buffer. Returns null for silence.
export function measureFrequency(sig, sampleRate) {
  let crossings = 0;
  let firstCross = -1;
  let lastCross = -1;
  let prev = sig[0] ?? 0;
  for (let i = 1; i < sig.length; i++) {
    const cur = sig[i];
    if (prev < 0 && cur >= 0) {
      // Linear interpolation for a sub-sample crossing position.
      const frac = prev === cur ? 0 : -prev / (cur - prev);
      const pos = i - 1 + frac;
      if (firstCross < 0) firstCross = pos;
      lastCross = pos;
      crossings++;
    }
    prev = cur;
  }
  if (crossings < 2 || lastCross <= firstCross) return null;
  const cycles = crossings - 1;
  const spanSeconds = (lastCross - firstCross) / sampleRate;
  if (spanSeconds <= 0) return null;
  return cycles / spanSeconds;
}

// Draw a waveform onto a canvas. Accepts either a Float32 array in [-1, 1] or a
// Uint8 byte waveform (128 = zero) when `normalizedByte` is set.
export function drawWaveform(canvas, sig, color = '#4cc2ff', { normalizedByte = false } = {}) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Grid baseline.
  ctx.strokeStyle = '#1e2833';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  if (!sig || sig.length === 0) return;

  const n = sig.length;
  const stride = Math.max(1, Math.floor(n / w));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let started = false;
  for (let x = 0; x < w; x++) {
    const start = x * stride;
    if (start >= n) break;
    // Min/max envelope per column for dense buffers.
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < stride && start + k < n; k++) {
      const v = normalizedByte ? (sig[start + k] - 128) / 128 : sig[start + k];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const yLo = h / 2 - hi * (h / 2 - 4);
    const yHi = h / 2 - lo * (h / 2 - 4);
    if (!started) {
      ctx.moveTo(x, yLo);
      started = true;
    } else {
      ctx.lineTo(x, yLo);
    }
    if (Math.abs(yHi - yLo) > 1) ctx.lineTo(x, yHi);
  }
  ctx.stroke();
}

// Compute a compact fingerprint for tests: sample count, peak, rms, measured
// frequency, and a checksum of the first N samples.
export function fingerprint(sig, sampleRate) {
  let checksum = 0;
  const n = Math.min(sig.length, 2048);
  for (let i = 0; i < n; i++) checksum = (checksum * 31 + Math.round(sig[i] * 1000)) | 0;
  return {
    length: sig.length,
    peak: peakOf(sig),
    rms: rms(sig),
    frequency: measureFrequency(sig, sampleRate),
    checksum,
  };
}

function peakOf(sig) {
  let p = 0;
  for (let i = 0; i < sig.length; i++) p = Math.max(p, Math.abs(sig[i]));
  return p;
}
