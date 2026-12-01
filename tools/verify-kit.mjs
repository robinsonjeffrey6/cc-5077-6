// Maintenance verification orchestration (Node only). Builds the shipped sample
// catalog, then independently reads the published .bin files + sidecar truth,
// runs the same src/core parser the panel uses, compares PCM / V / status bits,
// checks rebuild byte-diffs, exercises the status-bit mutation matrix and the
// doc figures, and writes reports/maintenance-evidence.json as execution
// evidence. The process exit code is the honest verdict: any missed planted
// defect or drifted figure fails the run — the tool never reports a sample as
// good when a check did not actually pass.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseBaseband, renderChannels, policyById, decodeSample } from '../src/core/parser.js';
import { reencode, verifyReencode } from '../src/core/reencode.js';
import {
  compareFrameTruth,
  compareStatusTruth,
  firstStatusBitMismatch,
  probeWrongWidth,
  flipStatusBit,
  interpretationReport,
  toUint8Bytes,
} from '../src/core/maintenance.js';
import { buildCatalog } from './sample-kit.mjs';
import { checkDocFigures } from './format-examples.mjs';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Regenerate samples/manifest.json, samples/*.bin and samples/truth/*.json.
export function buildSamples(root = process.cwd()) {
  const samplesDir = path.join(root, 'samples');
  const truthDir = path.join(samplesDir, 'truth');
  mkdirSync(truthDir, { recursive: true });

  const items = buildCatalog();
  const manifestSamples = [];
  for (const item of items) {
    const file = item.file ?? `${item.id}.bin`;
    writeFileSync(path.join(samplesDir, file), item.bytes);
    if (item.truth) writeFileSync(path.join(truthDir, `${item.id}.json`), `${JSON.stringify(item.truth, null, 2)}\n`);

    const entry = {
      id: item.id,
      file,
      bytes: item.bytes.length,
      sha256: sha256(item.bytes),
      order: 'lsb',
    };
    if (item.truth) entry.truthFile = `truth/${item.id}.json`;
    if (item.truthRef) entry.truthFile = `truth/${item.truthRef}.json`;
    Object.assign(entry, item.manifest ?? {});
    manifestSamples.push(entry);
  }

  const manifest = {
    schemaVersion: 1,
    generatedBy: 'tools/sample-kit.mjs (npm run samples:build)',
    format: 'raw IEC 60958/AES3 baseband, 4 bytes per subframe, 8 bytes per frame, little-endian subframe words',
    samples: manifestSamples,
  };
  writeFileSync(path.join(samplesDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function summarizeTruth(tc, sc) {
  return {
    pcmChecked: tc.pcm.checked,
    pcmMismatches: tc.pcm.mismatchCount,
    firstPcm: tc.pcm.first,
    validityChecked: tc.validity.checked,
    validityMismatches: tc.validity.mismatchCount,
    firstValidity: tc.validity.first,
    statusMismatches: sc.mismatchCount,
    firstStatus: sc.first,
    ok: tc.ok && sc.ok,
  };
}

// Mutation matrix: flip one C status bit at several positions, once with parity
// re-stamped (isolates status interpretation) and once raw (real capture bit
// error that also trips P). The localizer must name the injected cBitIndex.
export function runMutationMatrixForEntry(entry, bytes, truth) {
  const positions = [0, 7, 25, 40, 120];
  const results = [];
  const expectedBlock0 = truth?.statusBytes?.A?.[0] ? toUint8Bytes(truth.statusBytes.A[0]) : null;

  for (const cBitIndex of positions) {
    for (const fixParity of [true, false]) {
      const mutated = flipStatusBit(bytes, { channel: 'A', blockIndex: 0, cBitIndex, fixParity });
      const parsed = parseBaseband(mutated, { policy: policyById('broadcast-safe') });
      const rec0 = parsed.blocks.A.find((r) => r.blockIndex === 0);
      let first = null;
      if (expectedBlock0 && rec0) first = firstStatusBitMismatch(expectedBlock0, rec0.status.bytes);
      const located = !!first && first.cBitIndex === cBitIndex;
      results.push({
        cBitIndex,
        fixParity,
        injected: 'C',
        located,
        firstMismatch: first,
        parityErrors: parsed.stats.parityErrors,
        blockReliable: rec0?.reliable ?? null,
        crcOk: rec0?.integrity?.crcOk ?? null,
        decodedFs: rec0?.status?.fsLabel ?? null,
        decodedWordBits: rec0?.status?.wordBits ?? null,
      });
    }
  }
  return { ok: results.every((r) => r.located), results };
}

function verifyClip(entry, parsed) {
  const channels = parsed.wordLengthPlan.channels;
  const allProvisional = ['A', 'B'].every((ch) => (channels[ch]?.segments ?? []).every((s) => s.state === 'provisional'));
  const noTransitions = channels.A.transitions.length === 0 && channels.B.transitions.length === 0;
  const undetermined = !!(channels.A.undetermined && channels.B.undetermined);
  const sig = renderChannels(parsed);
  let nonSilent = 0;
  for (let i = 0; i < sig.A.length; i++) if (sig.A[i] !== 0 || sig.B[i] !== 0) nonSilent++;
  const min = entry.expect?.minAudibleNonSilent ?? 100;
  const ok = allProvisional && noTransitions && undetermined && nonSilent >= min;
  return {
    ok,
    allProvisionalWidths: allProvisional,
    noWordLengthTransition: noTransitions,
    undetermined,
    audibleNonSilentFrames: nonSilent,
    requiredMin: min,
    reason: ok ? null : `provisional=${allProvisional} transitions=${!noTransitions} undetermined=${undetermined} nonSilent=${nonSilent}/${min}`,
  };
}

function verifyMutePattern(parsed, truth) {
  const [sLo, sHi] = truth.silentRanges?.[0] ?? [100, 127];
  const [vLo, vHi] = truth.invalidRanges?.[0] ?? [200, 203];
  let silentSamplesZero = true;
  for (let i = sLo; i <= sHi; i++) {
    for (const ch of ['A', 'B']) {
      const wb = parsed.frames[i].channels[ch].wordBits;
      if (decodeSample(parsed.frames[i].raw[ch].slot24, wb) !== 0) silentSamplesZero = false;
    }
  }
  let vFlagsCorrect = true;
  let allMuted = true;
  for (let i = vLo; i <= vHi; i++) {
    for (const ch of ['A', 'B']) {
      if (parsed.frames[i].raw[ch].V !== 1) vFlagsCorrect = false;
      if (!parsed.frames[i].channels[ch].muted) allMuted = false;
    }
  }
  const invalidFrameCount = parsed.stats.invalidFrames; // frames with A or B V set
  const expectedInvalidFrames = vHi - vLo + 1;
  const ok = silentSamplesZero && vFlagsCorrect && allMuted && invalidFrameCount === expectedInvalidFrames;
  return { ok, silentRange: [sLo, sHi], silentSamplesZero, invalidRange: [vLo, vHi], vFlagsCorrect, allMuted, invalidFrameCount, expectedInvalidFrames };
}

export async function runMaintenanceVerification({ root = process.cwd(), writeReport = true } = {}) {
  const samplesDir = path.join(root, 'samples');
  const manifest = JSON.parse(readFileSync(path.join(samplesDir, 'manifest.json'), 'utf8'));
  const report = {
    schemaVersion: 1,
    ranAt: new Date().toISOString(),
    root,
    ok: true,
    errors: [],
    samples: [],
    mutationMatrix: [],
    docFigures: null,
    summary: {},
  };
  const fail = (msg) => {
    report.ok = false;
    report.errors.push(msg);
  };

  const docCheck = checkDocFigures(path.join(root, 'docs', 'format-conventions.md'));
  report.docFigures = docCheck;
  if (!docCheck.ok) fail(`doc PCM figures not cross-checked: ${JSON.stringify(docCheck.missing)}`);

  for (const entry of manifest.samples) {
    const file = path.join(samplesDir, entry.file);
    const bytes = new Uint8Array(readFileSync(file));
    const sha = sha256(bytes);
    const rec = {
      id: entry.id,
      kind: entry.kind,
      file: entry.file,
      bytes: bytes.length,
      sha256Match: sha === entry.sha256,
      checks: [],
    };
    if (sha !== entry.sha256) fail(`${entry.id}: sha256 mismatch (manifest ${entry.sha256}, file ${sha})`);

    const truth = entry.truthFile ? JSON.parse(readFileSync(path.join(samplesDir, entry.truthFile), 'utf8')) : null;
    const policyId = entry.expect?.auditionPolicy ?? 'broadcast-safe';
    const parsed = parseBaseband(bytes, { policy: policyById(policyId) });
    rec.parse = {
      frames: parsed.stats.frames,
      order: parsed.order,
      skippedBytes: parsed.stats.skippedBytes,
      parityErrors: parsed.stats.parityErrors,
      invalidFrames: parsed.stats.invalidFrames,
      statusCrcErrors: parsed.stats.statusCrcErrors,
      blocks: { A: parsed.stats.channelBlocks.A, B: parsed.stats.channelBlocks.B },
      reliable: { A: parsed.stats.channelReliable.A, B: parsed.stats.channelReliable.B },
    };

    const re = reencode(parsed, { use: 'raw' });
    const rebuild = verifyReencode(bytes, re, { order: parsed.order });
    rec.rebuild = { identical: rebuild.identical, firstMismatchFrame: rebuild.firstMismatchFrame, fieldMismatches: rebuild.fieldMismatches };
    if (!rebuild.identical) fail(`${entry.id}: rebuild differs from published bytes: ${JSON.stringify(rebuild.fieldMismatches)} @frame ${rebuild.firstMismatchFrame}`);

    const interp = interpretationReport(parsed);
    rec.interpretation = {
      transitions: interp.transitions,
      undetermined: interp.undetermined,
      anomalyCodes: interp.anomalies.map((a) => a.code),
    };

    if (entry.kind === 'width-switch-clip') {
      const clip = verifyClip(entry, parsed);
      rec.clip = clip;
      if (!clip.ok) fail(`${entry.id}: clip interpretation/audition check failed: ${clip.reason}`);
    } else if (entry.expect?.plantedDefect) {
      // Canary: the published bin carries a planted defect; compare against the
      // CLEAN source truth and require the exact declared localization.
      const tc = compareFrameTruth(parsed, truth);
      const sc = compareStatusTruth(parsed, truth.statusBytes);
      rec.truth = summarizeTruth(tc, sc);
      const pd = entry.expect.plantedDefect;
      const found = tc.validity.first;
      const detected = !!found && found.frame === pd.frame && found.channel === pd.channel && found.expected === 0 && found.actual === 1;
      rec.canary = { planted: pd, located: found, detected };
      if (!detected) fail(`${entry.id}: planted ${pd.kind} defect not located at ${pd.channel} frame ${pd.frame} (found ${JSON.stringify(found)})`);
      if (tc.pcm.mismatchCount !== 0) fail(`${entry.id}: unexpected PCM mismatches: ${tc.pcm.mismatchCount}`);
      if (!sc.ok) fail(`${entry.id}: status truth mismatch`);
      const probe = probeWrongWidth(parsed, truth, 24);
      rec.markerProbe24 = probe ? { frame: probe.frame, channel: probe.channel, lowMarkerNibble: probe.lowMarkerNibble } : null;
      if (!probe || probe.frame !== entry.expect.markerProbeFirstFrame) fail(`${entry.id}: marker wrong-width probe first frame was ${probe?.frame} expected 0`);
    } else if (truth) {
      const tc = compareFrameTruth(parsed, truth);
      const sc = compareStatusTruth(parsed, truth.statusBytes);
      rec.truth = summarizeTruth(tc, sc);
      if (entry.expect?.pcmExact && tc.pcm.mismatchCount !== 0) {
        fail(`${entry.id}: PCM truth mismatch count=${tc.pcm.mismatchCount} first=${JSON.stringify(tc.pcm.first)}`);
      }
      if (tc.validity.mismatchCount !== 0) {
        fail(`${entry.id}: V truth mismatch count=${tc.validity.mismatchCount} first=${JSON.stringify(tc.validity.first)}`);
      }
      if (!sc.ok) fail(`${entry.id}: status bit mismatch first=${JSON.stringify(sc.first)}`);

      if (entry.kind === 'marker') {
        const probe = probeWrongWidth(parsed, truth, 24);
        rec.markerProbe24 = probe ? { frame: probe.frame, channel: probe.channel, lowMarkerNibble: probe.lowMarkerNibble } : null;
        if (!probe || probe.frame !== 0) fail(`${entry.id}: marker 24-bit probe must first diverge at frame 0, got ${probe?.frame}`);
      }
      if (entry.kind === 'mute-pattern') {
        const mute = verifyMutePattern(parsed, truth);
        rec.mute = mute;
        if (!mute.ok) fail(`${entry.id}: mute/subframe checks failed: ${JSON.stringify(mute)}`);
      }
      if (entry.expect?.transition) {
        const t = entry.expect.transition;
        const found = interp.transitions.A.find((x) => x.boundaryFrame === t.frame && x.fromWordBits === t.fromWordBits && x.toWordBits === t.toWordBits);
        const early = interp.transitions.A.filter((x) => x.boundaryFrame < t.frame);
        rec.transitionCheck = { expected: t, found: found ?? null, ok: !!found && early.length === 0 };
        if (!found) fail(`${entry.id}: word-length transition not released at frame ${t.frame} ${t.fromWordBits}->${t.toWordBits}`);
        if (early.length) fail(`${entry.id}: word length released early before reliable boundary: ${JSON.stringify(early)}`);
      }
    }

    if (entry.mutable) {
      const matrix = runMutationMatrixForEntry(entry, bytes, truth);
      rec.mutation = { ok: matrix.ok, caseCount: matrix.results.length, locatedCount: matrix.results.filter((r) => r.located).length, results: matrix.results };
      report.mutationMatrix.push({ id: entry.id, ok: matrix.ok, results: matrix.results });
      if (!matrix.ok) fail(`${entry.id}: mutation matrix failed to localize every injected status bit`);
    }

    report.samples.push(rec);
  }

  report.summary = {
    sampleCount: report.samples.length,
    checksumMatched: report.samples.filter((s) => s.sha256Match).length,
    mutationCases: report.mutationMatrix.reduce((n, m) => n + m.results.length, 0),
    mutationLocated: report.mutationMatrix.reduce((n, m) => n + m.results.filter((r) => r.located).length, 0),
    docFiguresOk: docCheck.ok,
    canariesDetected: report.samples.filter((s) => s.canary?.detected).length,
  };

  if (writeReport) {
    mkdirSync(path.join(root, 'reports'), { recursive: true });
    writeFileSync(path.join(root, 'reports', 'maintenance-evidence.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

// Write human-inspectable mutated fixtures plus a mutation evidence report.
export function writeMutationArtifacts(root = process.cwd()) {
  const samplesDir = path.join(root, 'samples');
  const outDir = path.join(root, 'reports', 'mutations');
  mkdirSync(outDir, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(samplesDir, 'manifest.json'), 'utf8'));
  const artifacts = [];
  for (const entry of manifest.samples.filter((e) => e.mutable)) {
    const bytes = new Uint8Array(readFileSync(path.join(samplesDir, entry.file)));
    const truth = JSON.parse(readFileSync(path.join(samplesDir, entry.truthFile), 'utf8'));
    for (const cBitIndex of [25, 120]) {
      const mutated = flipStatusBit(bytes, { channel: 'A', blockIndex: 0, cBitIndex, fixParity: true });
      const name = `${entry.id}-cbit${cBitIndex}-parityfixed.bin`;
      writeFileSync(path.join(outDir, name), mutated);
      artifacts.push({ sample: entry.id, cBitIndex, file: `reports/mutations/${name}`, bytes: mutated.length });
    }
    const raw = flipStatusBit(bytes, { channel: 'A', blockIndex: 0, cBitIndex: 25, fixParity: false });
    const name = `${entry.id}-cbit25-rawflip.bin`;
    writeFileSync(path.join(outDir, name), raw);
    artifacts.push({ sample: entry.id, cBitIndex: 25, file: `reports/mutations/${name}`, bytes: raw.length });
  }
  writeFileSync(path.join(root, 'reports', 'mutation-artifacts.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), artifacts }, null, 2)}\n`);
  return artifacts;
}
