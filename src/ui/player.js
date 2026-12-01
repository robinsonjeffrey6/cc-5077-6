// Web Audio playback for reconstructed IEC 60958 / AES3 subframe audio.
//
// Two channels arrive as Float32 arrays at a declared sample rate. They are
// scheduled through an AudioBufferSourceNode into a stereo panner-free graph so
// the left/right identity is preserved exactly (channel A -> left, B -> right).
// Muting is already baked into the samples by the parser policy; this module
// never reinterprets status.

export class PanelPlayer {
  constructor() {
    this.ctx = null;
    this.source = null;
    this.analyser = null;
    this.gain = null;
    this.startedAt = 0;
    this.bufferDuration = 0;
    this.onEnded = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctor();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 0.9;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.gain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  get state() {
    return this.ctx ? this.ctx.state : 'closed';
  }

  get playing() {
    return this.source != null;
  }

  stop() {
    if (this.source) {
      try {
        this.source.onended = null;
        this.source.stop();
      } catch {
        /* already stopped */
      }
      this.source.disconnect();
      this.source = null;
    }
  }

  // Play a looping stereo buffer. `loop` lets the panel audition continuously
  // until stopped, so block boundaries are heard as they repeat.
  play({ A, B, sampleRate, loop = true }) {
    this.stop();
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') ctx.resume();
    const length = Math.min(A.length, B.length);
    const buffer = ctx.createBuffer(2, length, sampleRate);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    left.set(A.subarray(0, length));
    right.set(B.subarray(0, length));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    source.connect(this.gain);
    this.source = source;
    this.bufferDuration = buffer.duration;
    this.startedAt = ctx.currentTime;
    source.onended = () => {
      if (this.source === source) {
        this.source = null;
        if (this.onEnded) this.onEnded();
      }
    };
    source.start();
    return { duration: buffer.duration, sampleRate };
  }

  getAnalyserData() {
    if (!this.analyser) return null;
    const bins = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(bins);
    return bins;
  }

  getWaveform() {
    if (!this.analyser) return null;
    const data = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(data);
    return data;
  }
}
