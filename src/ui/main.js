import { generateBaseband } from '../core/generate.js';
import { parseBaseband, renderChannels, compareRecovery, POLICIES, policyById } from '../core/parser.js';
import { reencode, verifyReencode } from '../core/reencode.js';
import { encodeWav } from '../core/wav.js';
import { interpretationReport, compareFrameTruth, compareStatusTruth } from '../core/maintenance.js';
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
  manifest: null,
  source: null, // normalized active source: { kind:'demo'|'sample', label, bytes, ... }
  sample: null, // { entry, bytes, truth } when a maintenance sample is loaded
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

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setAlerts(messages) {
  const el = $('alerts');
  if (!messages.length) {
    el.textContent = '';
    el.className = 'alerts';
    return;
  }
  el.textContent = messages.map((m) => m.text).join('   ·   ');
  const worst = messages.some((m) => m.level === 'bad') ? 'bad' : messages.some((m) => m.level === 'warn') ? 'warn' : 'info';
  el.className = `alerts ${worst}`;
}

// Build out-of-band truth comparisons for a loaded sample sidecar.
function buildTruthChecks(parsed, truth) {
  if (!truth) return null;
  const frame = compareFrameTruth(parsed, truth);
  const status = compareStatusTruth(parsed, truth.statusBytes ?? {});
  return { frame, status, view: { ...frame, status: status.first } };
}

// Shared pipeline for both the generated demo and a fetched maintenance sample.
function activateSource(source) {
  const policy = policyById(state.policyId);
  const order = storageOption();
  const parsed = parseBaseband(source.bytes, order ? { order, policy } : { policy });
  state.source = source;
  state.parsed = parsed;
  state.signal = renderChannels(parsed);
  state.rawIndex = 0;
  $('raw-index').max = String(Math.max(0, parsed.frames.length - 1));

  const truthChecks = buildTruthChecks(parsed, source.truth);
  const rate = parsed.activeStatus.A?.fs ?? source.sampleRate ?? 48000;
  $('clock').textContent = `${(rate / 1000).toFixed(1)} kHz`;
  $('transport-state').textContent = source.kind === 'sample' ? 'sample loaded' : 'loaded';
  $('transport-state').className = 'badge';

  renderStatus(parsed);
  renderIntegrity(parsed, source);
  renderVerify(parsed, source);
  renderMaintenance(parsed, source, truthChecks);
  renderRaw(parsed, state.rawIndex);
  $('play').disabled = false;
  $('stop').disabled = false;
  $('download').disabled = false;
  drawMeters();
  reportAlerts(parsed, truthChecks?.view ?? null);
}

function loadDemo() {
  const opts = currentOptions();
  const gen = generateBaseband(opts);
  state.generated = gen;
  state.sample = null;
  const source = {
    kind: 'demo',
    label: 'generated demo signal',
    bytes: gen.bytes,
    expected: gen.expected,
    freqA: gen.options?.freqA ?? 440,
    freqB: gen.options?.freqB ?? 660,
    sampleRate: opts.sampleRate,
    truth: null,
    entry: null,
    gen,
  };
  activateSource(source);
}

async function initSampleCatalog() {
  const select = $('sample-picker');
  const meta = $('sample-meta');
  try {
    const res = await fetch('manifest.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();
    state.manifest = manifest;
    select.innerHTML =
      '<option value="">— choose a maintained sample —</option>' +
      manifest.samples.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} · ${escapeHtml(s.kind ?? '')}</option>`).join('');
    $('load-sample').disabled = false;
    meta.textContent = `${manifest.samples.length} samples catalogued from samples/manifest.json. Build with npm run samples:build; verify with npm run samples:check.`;
  } catch (err) {
    select.innerHTML = '<option value="">catalog unavailable</option>';
    meta.textContent = `Could not load samples/manifest.json (${err.message}). Run “npm run samples:build” and open the panel through “npm run dev”.`;
  }
}

async function loadSampleById(id) {
  const entry = state.manifest?.samples.find((s) => s.id === id);
  if (!entry) return;
  stop();
  const binRes = await fetch(entry.file, { cache: 'no-store' });
  if (!binRes.ok) throw new Error(`failed to fetch ${entry.file}: HTTP ${binRes.status}`);
  const bytes = new Uint8Array(await binRes.arrayBuffer());
  let truth = null;
  if (entry.truthFile) {
    const tRes = await fetch(entry.truthFile, { cache: 'no-store' });
    if (tRes.ok) truth = await tRes.json();
  }

  if ($('sample-auto-policy').checked && entry.expect?.auditionPolicy) {
    state.policyId = entry.expect.auditionPolicy;
    $('policy').value = state.policyId;
  }

  state.generated = null;
  state.sample = { entry, bytes, truth };
  const toneKinds = new Set(['width-switch-full', 'width-switch-clip', 'mute-pattern', 'mutable-matrix']);
  const source = {
    kind: 'sample',
    label: entry.id,
    bytes,
    expected: null,
    freqA: toneKinds.has(entry.kind) ? 440 : null,
    freqB: toneKinds.has(entry.kind) ? 660 : null,
    sampleRate: truth?.sampleRate ?? (entry.kind === 'width-switch-clip' ? 48000 : null),
    truth,
    entry,
  };
  activateSource(source);
  $('sample-meta').innerHTML = `${escapeHtml(entry.description ?? entry.kind)} · ${bytes.length} B · sha256 ${escapeHtml(entry.sha256.slice(0, 16))}… · policy <code>${escapeHtml(state.policyId)}</code>`;
  $('sample-picker').value = entry.id;
}

function reactivateCurrentSource() {
  if (state.source) activateSource(state.source);
}

function reportAlerts(parsed, truthView = null) {
  const report = interpretationReport(parsed, truthView);
  setAlerts(report.anomalies.map((a) => ({ level: a.level, text: a.text })));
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
      dl.innerHTML = '<dt>status</dt><dd class="unknown">not yet decoded (provisional / undetermined)</dd>';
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

function renderIntegrity(parsed, source) {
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

  const cmp = compareRecovery(parsed, source.expected ?? null);
  $('cmp-fm-ns').textContent = cmp.frameMasking.nonSilentFrames;
  $('cmp-fm-mu').textContent = parsed.frames.length - cmp.frameMasking.nonSilentFrames;
  $('cmp-fm-en').textContent = cmp.frameMasking.energy.toFixed(2);
  $('cmp-br-ns').textContent = cmp.blockRejection.nonSilentFrames;
  $('cmp-br-mu').textContent = parsed.frames.length - cmp.blockRejection.nonSilentFrames;
  $('cmp-br-en').textContent = cmp.blockRejection.energy.toFixed(2);
}

function addVerifyRow(dl, k, v, cls) {
  const dt = document.createElement('dt');
  dt.textContent = k;
  const dd = document.createElement('dd');
  dd.textContent = v;
  if (cls) dd.style.color = cls;
  dl.append(dt, dd);
}

function renderVerify(parsed, source) {
  const re = reencode(parsed, { use: 'raw' });
  const result = verifyReencode(source.bytes, re, { order: parsed.order });
  const dl = $('verify-fields');
  dl.innerHTML = '';
  addVerifyRow(dl, 'source', source.label);
  addVerifyRow(dl, 'frames compared', result.framesCompared);
  addVerifyRow(dl, 'byte-identical', result.identical ? 'yes' : 'no', result.identical ? 'var(--good)' : 'var(--warn)');
  if (!result.identical) {
    addVerifyRow(dl, 'first mismatch frame', String(result.firstMismatchFrame));
    const fields = Object.entries(result.fieldMismatches).map(([k, v]) => `${k}×${v}`).join(', ');
    addVerifyRow(dl, 'field mismatches', fields || '—');
  }
  addVerifyRow(dl, 'audio slot re-quantized', 'exact (raw)');
}

// Word-length provenance chips + out-of-band truth rows + categorized anomalies.
function renderMaintenance(parsed, source, truthChecks) {
  renderSampleBar(parsed, source);

  const dl = $('sample-check-fields');
  dl.innerHTML = '';
  if (source.kind === 'demo') {
    addVerifyRow(dl, 'maintenance truth', 'none — demo uses the generator recovery reference');
  } else if (source.entry?.kind === 'width-switch-clip') {
    const cpA = parsed.wordLengthPlan.channels.A;
    const provisional = cpA?.segments.find((s) => s.state === 'provisional')?.wordBits ?? parsed.wordLengthPlan.provisionalWordBits;
    addVerifyRow(dl, 'sample', source.label);
    addVerifyRow(dl, 'interpretation', 'undetermined (解释未定)', 'var(--warn)');
    addVerifyRow(dl, 'provisional audition width', `${provisional}-bit`);
    addVerifyRow(dl, 'out-of-band true width', `A ${source.truth?.outOfBandTrueWidth?.A ?? '?'} / B ${source.truth?.outOfBandTrueWidth?.B ?? '?'} (not enforceable from the clip)`);
    addVerifyRow(dl, 'clip frames', String(parsed.frames.length));
  } else if (truthChecks) {
    const { frame, status } = truthChecks;
    addVerifyRow(dl, 'sample', source.label);
    addVerifyRow(dl, 'PCM compared', `${frame.pcm.checked} values`);
    addVerifyRow(dl, 'PCM mismatches', String(frame.pcm.mismatchCount), frame.pcm.mismatchCount ? 'var(--bad)' : 'var(--good)');
    if (frame.pcm.first) {
      const e = frame.pcm.first;
      addVerifyRow(dl, 'first PCM mismatch', `frame ${e.frame} ${e.channel}: decoded ${e.actual} != truth ${e.expected} (${e.wordBits}-bit)`, 'var(--bad)');
    }
    addVerifyRow(dl, 'V flags compared', `${frame.validity.checked} subframes`);
    addVerifyRow(dl, 'V mismatches', String(frame.validity.mismatchCount), frame.validity.mismatchCount ? 'var(--bad)' : 'var(--good)');
    if (frame.validity.first) {
      const e = frame.validity.first;
      addVerifyRow(dl, 'first erroneous subframe', `frame ${e.frame} ${e.channel} V=${e.actual} != truth ${e.expected}`, 'var(--bad)');
    }
    addVerifyRow(dl, 'status C-bit mismatches', String(status.mismatchCount), status.mismatchCount ? 'var(--bad)' : 'var(--good)');
    if (status.first) {
      const e = status.first;
      addVerifyRow(dl, 'first misinterpreted status bit', `${e.channel} block ${e.blockIndex} C-bit ${e.cBitIndex} (byte ${e.byteIndex} bit ${e.bitIndex})`, 'var(--bad)');
    }
  } else {
    addVerifyRow(dl, 'sample', source.label);
    addVerifyRow(dl, 'truth', 'no sidecar truth file');
  }

  const report = interpretationReport(parsed, truthChecks?.view ?? null);
  renderAnomalyList(report.anomalies);
}

function renderSampleBar(parsed, source) {
  const bar = $('sample-bar');
  bar.dataset.empty = '0';
  const chips = [`<span class="sample-chip source-chip">${source.kind === 'sample' ? '◆ maintenance sample' : '● generated demo'} · ${escapeHtml(source.label)}</span>`];
  for (const ch of ['A', 'B']) {
    const cp = parsed.wordLengthPlan?.channels?.[ch];
    if (!cp) continue;
    const first = parsed.frames[0]?.channels[ch];
    if (cp.undetermined) {
      const provisional = cp.segments.find((s) => s.state === 'provisional')?.wordBits ?? parsed.wordLengthPlan.provisionalWordBits;
      chips.push(`<span class="sample-chip chip-warn">${ch} 字长 解释未定 · provisional ${provisional}-bit 试听</span>`);
    }
    for (const t of cp.transitions) {
      chips.push(`<span class="sample-chip chip-info">${ch} ${t.fromWordBits}→${t.toWordBits} released @frame ${t.boundaryFrame} · block ${t.blockIndex} reliable boundary</span>`);
    }
    if (!cp.undetermined && cp.transitions.length === 0) {
      const widths = [...new Set(cp.segments.filter((s) => s.state === 'established').map((s) => s.wordBits))];
      chips.push(`<span class="sample-chip chip-ok">${ch} established ${widths.join('/') || first?.wordBits}-bit · first frame ${first?.wordLengthState ?? 'established'}</span>`);
    }
    const carried = cp.segments.filter((s) => s.state === 'carried');
    if (carried.length) {
      chips.push(`<span class="sample-chip chip-warn">${ch} carry-forward ${carried.map((s) => `${s.wordBits}-bit@b${s.blockIndex}`).join(', ')}</span>`);
    }
  }
  bar.innerHTML = chips.join('');
}

function renderAnomalyList(anomalies) {
  const ul = $('anomaly-list');
  ul.innerHTML = '';
  if (!anomalies.length) {
    const li = document.createElement('li');
    li.className = 'anomaly-empty';
    li.textContent = 'No channel-status or reconstructed-audio anomalies for this source.';
    ul.append(li);
    return;
  }
  for (const a of anomalies) {
    const li = document.createElement('li');
    li.className = `anomaly anomaly-${a.level} cat-${a.category}`;
    const tag = document.createElement('span');
    tag.className = `anomaly-tag tag-${a.category}`;
    tag.textContent = a.category === 'channel-status' ? 'CH STATUS' : 'AUDIO';
    const txt = document.createElement('span');
    txt.className = 'anomaly-text';
    txt.textContent = a.text.replace(/^\[(channel-status|reconstructed-audio)\]\s*/, '');
    li.append(tag, txt);
    ul.append(li);
  }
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
    lines.push(`   -> sample ${c.sample}  (${c.wordBits}-bit, ${c.interpretation})  muted=${c.muted}  [${c.issues.join(', ') || 'clean'}]`);
  }
  $('raw-dump').textContent = lines.join('\n');
}

function drawMeters() {
  const parsed = state.parsed;
  if (!parsed) return;
  const sig = renderChannels(parsed);
  drawWaveform($('canvas-A'), sig.A, '#4cc2ff');
  drawWaveform($('canvas-B'), sig.B, '#ff7a90');
  const fs = parsed.activeStatus.A?.fs ?? state.source?.sampleRate ?? 48000;
  const fa = measureFrequency(sig.A, fs);
  const fb = measureFrequency(sig.B, fs);
  const expectA = state.source?.freqA ?? 440;
  const expectB = state.source?.freqB ?? 660;
  $('freq-A').textContent = `measured ${fa ? fa.toFixed(1) : '—'} Hz   rms ${rms(sig.A).toFixed(3)}`;
  $('freq-B').textContent = `measured ${fb ? fb.toFixed(1) : '—'} Hz   rms ${rms(sig.B).toFixed(3)}`;
  $('tone-A').textContent = expectA ? `${expectA.toFixed(1)} Hz` : 'pattern / DC';
  $('tone-B').textContent = expectB ? `${expectB.toFixed(1)} Hz` : 'pattern / DC';
  const identityOk = fa != null && fb != null && fa < fb;
  $('wave-summary').textContent =
    `A: ${sig.A.length} samples, peak ${peakText(sig.A)}   ` +
    `B: peak ${peakText(sig.B)}   ` +
    `identity: ${fa == null || fb == null ? 'pending (non-tone source)' : identityOk ? 'A = low tone, B = high tone ✓' : 'A/B appear swapped ✗'}`;
}

function peakText(sig) {
  return peak(sig).toFixed(3);
}

function peak(sig) {
  let p = 0;
  for (let i = 0; i < sig.length; i++) p = Math.max(p, Math.abs(sig[i]));
  return p;
}

function playbackRate() {
  return state.parsed?.activeStatus.A?.fs ?? state.source?.sampleRate ?? 48000;
}

async function play() {
  if (!state.parsed) return;
  const sig = renderChannels(state.parsed);
  player.play({ A: sig.A, B: sig.B, sampleRate: playbackRate(), loop: true });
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
  const fs = playbackRate();
  const wav = encodeWav({ A: sig.A, B: sig.B, sampleRate: fs });
  const blob = new Blob([wav], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `subframe-${state.source?.label ?? state.parsed.activeStatus.A?.mode ?? 'audio'}-${fs}.wav`.replace(/[^a-z0-9._-]+/gi, '-');
  a.click();
  URL.revokeObjectURL(url);
}

function wire() {
  $('load-demo').addEventListener('click', loadDemo);
  $('load-sample').addEventListener('click', () => {
    const id = $('sample-picker').value;
    if (id) loadSampleById(id).catch((err) => {
      $('sample-meta').textContent = `Failed to load sample: ${err.message}`;
    });
  });
  $('play').addEventListener('click', play);
  $('stop').addEventListener('click', stop);
  $('download').addEventListener('click', downloadWav);
  $('policy').addEventListener('change', () => {
    state.policyId = $('policy').value;
    if (state.source?.kind === 'sample') reactivateCurrentSource();
    else if (state.generated) loadDemo();
  });
  for (const id of ['mode', 'wordBits', 'sampleRate', 'blocks', 'amplitude']) {
    $(id).addEventListener('change', () => {
      if (state.generated) loadDemo();
    });
  }
  for (const id of ['fault-parity', 'fault-validity', 'fault-crc', 'fault-status', 'fault-truncate']) {
    $(id).addEventListener('change', () => {
      if (state.generated) loadDemo();
    });
  }
  $('storage').addEventListener('change', () => {
    if (state.source?.kind === 'sample') reactivateCurrentSource();
    else if (state.generated) loadDemo();
  });
  $('raw-index').addEventListener('input', () => {
    if (!state.parsed) return;
    const n = Math.max(0, Math.min(state.parsed.frames.length - 1, Number($('raw-index').value) || 0));
    state.rawIndex = n;
    renderRaw(state.parsed, n);
  });
  // Populate policy labels from the core policy table (includes clip-audition).
  const policySelect = $('policy');
  policySelect.innerHTML = POLICIES.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
  policySelect.value = state.policyId;
  initSampleCatalog();
}

wire();
window.__panel = {
  state,
  loadDemo,
  loadSampleById,
  reactivateCurrentSource,
  play,
  stop,
  parseBaseband,
  generateBaseband,
  reencode,
  verifyReencode,
  renderChannels,
  compareRecovery,
};
window.__playerState = () => ({ playing: player.playing, state: player.state, duration: player.bufferDuration });
