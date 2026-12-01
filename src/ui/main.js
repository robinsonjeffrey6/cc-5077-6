import { generateBaseband } from '../core/generate.js';
import { parseBaseband, renderChannels, compareRecovery, POLICIES, policyById } from '../core/parser.js';
import { reencode, verifyReencode } from '../core/reencode.js';
import { encodeWav } from '../core/wav.js';
import { PanelPlayer } from './player.js';
import { measureFrequency, rms, drawWaveform } from './analysis.js';

const $ = (id) => document.getElementById(id);
const player = new PanelPlayer();

const state = {
  generated: null,
  parsed: null,
  signal: null,
  policyId: 'broadcast-safe',
  rawIndex: 0,
  rafId: null,
};

function currentOptions() {
  const crcApplicable = $('mode').value === 'professional';
  const faults = {
    parityFrames: $('fault-parity').checked ? Array.from({ length: 1 }, (_, k) => 200 + k) : [],
    invalidFrames: $('fault-validity').checked ? Array.from({ length: 20 }, (_, k) => 300 + k) : [],
    crcBlock: $('fault-crc').checked && crcApplicable ? { channel: 'A', blockIndex: 2 } : null,
    // A reserved status code: decoded as "unknown" while the block itself stays
    // reliable (no CRC damage), so it demonstrates unknown-field handling
    // separately from corrupt-status handling.
    invalidStatus: $('fault-status').checked
      ? ($('mode').value === 'professional'
          ? { channel: 'A', byte: 1, value: 0x81 } // user bits ok, channel mode 0x1 = undefined
          : { channel: 'A', byte: 1, value: 0x60 }) // consumer category 0x60 = reserved
      : null,
    truncateFrames: $('fault-truncate').checked ? 7 : 0,
  };
  return {
    mode: $('mode').value,
    wordBits: Number($('wordBits').value),
    sampleRate: Number($('sampleRate').value),
    blockCount: Number($('blocks').value) || 6,
    amplitude: Number($('amplitude').value),
    ...faults,
  };
}

function storageOption() {
  const v = $('storage').value;
  return v === 'auto' ? undefined : v;
}

function setAlerts(messages) {
  const el = $('alerts');
  if (!messages.length) {
    el.textContent = '';
    el.className = 'alerts';
    return;
  }
  el.textContent = messages.map((m) => m.text).join('   ·   ');
  el.className = `alerts ${messages.some((m) => m.level === 'bad') ? 'bad' : 'warn'}`;
}

function loadDemo() {
  const opts = currentOptions();
  const gen = generateBaseband(opts);
  const order = storageOption();
  const policy = policyById(state.policyId);
  const parsed = parseBaseband(gen.bytes, order ? { order, policy } : { policy });
  state.generated = gen;
  state.parsed = parsed;
  state.signal = renderChannels(parsed);
  state.rawIndex = 0;
  $('raw-index').max = String(Math.max(0, parsed.frames.length - 1));

  $('clock').textContent = `${(opts.sampleRate / 1000).toFixed(1)} kHz`;
  renderStatus(parsed);
  renderIntegrity(parsed, gen);
  renderVerify(parsed, gen);
  renderRaw(parsed, state.rawIndex);
  $('play').disabled = false;
  $('stop').disabled = false;
  $('download').disabled = false;
  $('transport-state').textContent = 'loaded';
  $('transport-state').className = 'badge';
  drawMeters();
  reportAlerts(parsed);
}

function reportAlerts(parsed) {
  const s = parsed.stats;
  const alerts = [];
  if (s.parityErrors > 0) alerts.push({ level: 'bad', text: `${s.parityErrors} parity error(s) — muted by policy` });
  if (s.invalidFrames > 0) alerts.push({ level: 'warn', text: `${s.invalidFrames} invalid V-bit frame(s)` });
  if (s.statusCrcErrors > 0) alerts.push({ level: 'bad', text: `${s.statusCrcErrors} status CRC error(s) — block rejected` });
  if (s.paddingIssues > 0) alerts.push({ level: 'warn', text: `${s.paddingIssues} frame(s) with non-zero padding` });
  if (s.blocksDiscarded > 0) alerts.push({ level: 'warn', text: `${s.blocksDiscarded} block(s) outside a complete block` });

  // Unknown/reserved status fields are reported separately from audio faults:
  // they never mute the audio, they warn that the field's meaning is undefined.
  const unknown = [];
  for (const ch of ['A', 'B']) {
    const st = parsed.activeStatus[ch];
    if (st) for (const f of st.fields) if (!f.known) unknown.push(`${ch}.${f.label}`);
  }
  if (unknown.length) alerts.push({ level: 'warn', text: `unknown status field(s): ${unknown.join(', ')}` });

  setAlerts(alerts);
}

function renderStatus(parsed) {
  const mode = parsed.activeStatus.A?.mode ?? parsed.activeStatus.B?.mode ?? '—';
  $('status-mode').textContent = mode === '—' ? '' : `(${mode})`;
  for (const ch of ['A', 'B']) {
    const st = parsed.activeStatus[ch];
    const card = $(`card-${ch}`);
    const dl = $(`fields-${ch}`);
    const sub = $(`ch-sub-${ch}`);
    dl.innerHTML = '';
    if (!st) {
      sub.textContent = 'no reliable status';
      card.classList.add('error');
      dl.innerHTML = '<dt>status</dt><dd class="unknown">not yet decoded</dd>';
      continue;
    }
    card.classList.remove('error');
    const unreliable = parsed.stats.channelReliable[ch] < parsed.stats.channelBlocks[ch];
    sub.textContent = `${st.mode} · ${st.fsLabel}`;
    for (const f of st.fields) {
      const dt = document.createElement('dt');
      dt.textContent = f.label;
      const dd = document.createElement('dd');
      dd.textContent = typeof f.value === 'number' ? String(f.value) : f.value;
      if (!f.known) dd.className = 'unknown';
      dl.append(dt, dd);
    }
    if (st.mode === 'professional') {
      const dt = document.createElement('dt');
      dt.textContent = 'CRC';
      const dd = document.createElement('dd');
      dd.textContent = st.crcOk ? 'valid' : 'MISMATCH';
      if (!st.crcOk) dd.className = 'unknown';
      dl.append(dt, dd);
    }
    if (unreliable) {
      card.classList.add('error');
    }
  }
}

function renderIntegrity(parsed, gen) {
  const s = parsed.stats;
  const setKpi = (id, value, cls) => {
    const el = $(id);
    el.textContent = String(value);
    el.parentElement.className = `kpi ${cls ?? ''}`;
  };
  setKpi('kpi-frames', s.frames, 'good');
  setKpi('kpi-parity', s.parityErrors, s.parityErrors ? 'bad' : '');
  setKpi('kpi-invalid', s.invalidFrames, s.invalidFrames ? 'warn' : '');
  setKpi('kpi-blocks', `${parsed.stats.channelReliable.A + parsed.stats.channelReliable.B}`, '');
  setKpi('kpi-crc', s.statusCrcErrors, s.statusCrcErrors ? 'bad' : '');
  setKpi('kpi-skipped', s.skippedBytes, s.skippedBytes ? 'warn' : '');

  const cmp = compareRecovery(parsed, gen.expected);
  $('cmp-fm-ns').textContent = cmp.frameMasking.nonSilentFrames;
  $('cmp-fm-mu').textContent = parsed.frames.length - cmp.frameMasking.nonSilentFrames;
  $('cmp-fm-en').textContent = cmp.frameMasking.energy.toFixed(2);
  $('cmp-br-ns').textContent = cmp.blockRejection.nonSilentFrames;
  $('cmp-br-mu').textContent = parsed.frames.length - cmp.blockRejection.nonSilentFrames;
  $('cmp-br-en').textContent = cmp.blockRejection.energy.toFixed(2);
}

function renderVerify(parsed, gen) {
  const re = reencode(parsed, { use: 'raw' });
  const result = verifyReencode(gen.bytes, re, { order: parsed.order });
  const dl = $('verify-fields');
  dl.innerHTML = '';
  const add = (k, v, cls) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    if (cls) dd.style.color = cls;
    dl.append(dt, dd);
  };
  add('frames compared', result.framesCompared);
  add('byte-identical', result.identical ? 'yes' : 'no', result.identical ? 'var(--good)' : 'var(--warn)');
  if (!result.identical) {
    add('first mismatch frame', result.firstMismatchFrame);
    const fields = Object.entries(result.fieldMismatches).map(([k, v]) => `${k}×${v}`).join(', ');
    add('field mismatches', fields || '—');
  }
  add('audio slot re-quantized', 'exact (raw)');
}

function renderRaw(parsed, index) {
  const frame = parsed.frames[index];
  if (!frame) {
    $('raw-dump').textContent = 'no frame';
    return;
  }
  const hex = (n, w = 8) => `0x${(n >>> 0).toString(16).padStart(w, '0')}`;
  const lines = [];
  lines.push(`frame ${index}  block ${frame.blockIndex}  pos ${frame.frameInBlock}`);
  for (const ch of ['A', 'B']) {
    const r = frame.raw[ch];
    lines.push(
      `${ch}: word ${hex(r.word)}  pre=${r.preamble ?? '?'}  aux=${r.aux}  slot24=${hex(r.slot24, 6)}  ` +
        `V=${r.V} U=${r.U} C=${r.C} P=${r.P}  parity=${r.parityOk ? 'ok' : 'BAD'}`,
    );
    const c = frame.channels[ch];
    lines.push(`   -> sample ${c.sample}  (${c.wordBits}-bit)  muted=${c.muted}  [${c.issues.join(', ') || 'clean'}]`);
  }
  $('raw-dump').textContent = lines.join('\n');
}

function drawMeters() {
  const parsed = state.parsed;
  if (!parsed) return;
  const sig = renderChannels(parsed);
  drawWaveform($('canvas-A'), sig.A, '#4cc2ff');
  drawWaveform($('canvas-B'), sig.B, '#ff7a90');
  const fs = parsed.activeStatus.A?.fs ?? state.generated?.options.sampleRate ?? 48000;
  const fa = measureFrequency(sig.A, fs);
  const fb = measureFrequency(sig.B, fs);
  const expectA = state.generated?.options.freqA ?? 440;
  const expectB = state.generated?.options.freqB ?? 660;
  $('freq-A').textContent = `measured ${fa ? fa.toFixed(1) : '—'} Hz   rms ${rms(sig.A).toFixed(3)}`;
  $('freq-B').textContent = `measured ${fb ? fb.toFixed(1) : '—'} Hz   rms ${rms(sig.B).toFixed(3)}`;
  $('tone-A').textContent = `${expectA.toFixed(1)} Hz`;
  $('tone-B').textContent = `${expectB.toFixed(1)} Hz`;
  const identityOk = fa != null && fb != null && fa < fb;
  $('wave-summary').textContent =
    `A: ${sig.A.length} samples, peak ${peakText(sig.A)}   ` +
    `B: peak ${peakText(sig.B)}   ` +
    `identity: ${fa == null || fb == null ? 'pending' : identityOk ? 'A = low tone, B = high tone ✓' : 'A/B appear swapped ✗'}`;
}

function peakText(sig) {
  return peak(sig).toFixed(3);
}

function peak(sig) {
  let p = 0;
  for (let i = 0; i < sig.length; i++) p = Math.max(p, Math.abs(sig[i]));
  return p;
}

async function play() {
  if (!state.parsed) return;
  const sig = renderChannels(state.parsed);
  const fs = state.parsed.activeStatus.A?.fs ?? 48000;
  player.play({ A: sig.A, B: sig.B, sampleRate: fs, loop: true });
  $('transport-state').textContent = 'live';
  $('transport-state').className = 'badge live';
  startAnimation();
}

function stop() {
  player.stop();
  stopAnimation();
  $('transport-state').textContent = 'idle';
  $('transport-state').className = 'badge';
}

function startAnimation() {
  if (state.rafId) return;
  const analyserCanvas = $('canvas-A');
  const tick = () => {
    if (!player.playing) {
      state.rafId = null;
      return;
    }
    const wave = player.getWaveform();
    if (wave) drawWaveform($('canvas-A'), wave, '#4cc2ff', { normalizedByte: true });
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

function stopAnimation() {
  if (state.rafId) cancelAnimationFrame(state.rafId);
  state.rafId = null;
  drawMeters();
}

function downloadWav() {
  if (!state.parsed) return;
  const sig = renderChannels(state.parsed);
  const fs = state.parsed.activeStatus.A?.fs ?? 48000;
  const wav = encodeWav({ A: sig.A, B: sig.B, sampleRate: fs });
  const blob = new Blob([wav], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `subframe-${state.parsed.activeStatus.A?.mode ?? 'audio'}-${fs}.wav`;
  a.click();
  URL.revokeObjectURL(url);
}

function wire() {
  $('load-demo').addEventListener('click', loadDemo);
  $('play').addEventListener('click', play);
  $('stop').addEventListener('click', stop);
  $('download').addEventListener('click', downloadWav);
  $('policy').addEventListener('change', () => {
    state.policyId = $('policy').value;
    if (state.generated) loadDemo();
  });
  for (const id of ['mode', 'wordBits', 'sampleRate', 'blocks', 'amplitude']) {
    $(id).addEventListener('change', () => {
      if (state.generated) loadDemo();
    });
  }
  for (const id of ['fault-parity', 'fault-validity', 'fault-crc', 'fault-status', 'fault-truncate', 'storage']) {
    $(id).addEventListener('change', () => {
      if (state.generated) loadDemo();
    });
  }
  $('raw-index').addEventListener('input', () => {
    if (!state.parsed) return;
    const n = Math.max(0, Math.min(state.parsed.frames.length - 1, Number($('raw-index').value) || 0));
    state.rawIndex = n;
    renderRaw(state.parsed, n);
  });
  // Populate policy labels.
  const policySelect = $('policy');
  policySelect.innerHTML = POLICIES.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
  policySelect.value = state.policyId;
}

wire();
window.__panel = { state, loadDemo, play, stop, parseBaseband, generateBaseband, reencode, verifyReencode, renderChannels, compareRecovery };
window.__playerState = () => ({ playing: player.playing, state: player.state, duration: player.bufferDuration });
