// Maintenance-hardening regression checks. These exercise the SAME pure
// verification primitives and the shipped samples/ catalog that
// `npm run samples:check` and the browser panel use. The suite must fail if a
// planted defect is missed, a status-bit mutation is localized at the wrong
// bit, the clip is treated as a confirmed width, or the transition is released
// before a reliable block boundary.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readFileSync,
  writeFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseBaseband, policyById } from '../src/core/parser.js';
import {
  compareFrameTruth,
  compareStatusTruth,
  firstStatusBitMismatch,
  flipStatusBit,
  probeWrongWidth,
  interpretationReport,
  toUint8Bytes,
} from '../src/core/maintenance.js';
import {
  buildCatalog,
  buildCanonicalFormat,
  buildWidthSwitchFull,
  buildWidthSwitchClip,
  buildMarkerHisame,
  buildMarkerPublishedBad,
  buildMutePattern,
  MATRIX_SPECS,
} from '../tools/sample-kit.mjs';
import { runMaintenanceVerification, runMutationMatrixForEntry, sha256 } from '../tools/verify-kit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const samplesDir = path.join(root, 'samples');

function readManifest() {
  return JSON.parse(readFileSync(path.join(samplesDir, 'manifest.json'), 'utf8'));
}

test('shipped manifest checksums match the published bin files', () => {
  const manifest = readManifest();
  assert.equal(manifest.samples.length, 13);
  for (const entry of manifest.samples) {
    const bytes = new Uint8Array(readFileSync(path.join(samplesDir, entry.file)));
    assert.equal(sha256(bytes), entry.sha256, `${entry.id} sha256`);
    assert.equal(bytes.length, entry.bytes, `${entry.id} length`);
  }
});

test('full catalog verification report is green with all evidence counts', async () => {
  const report = await runMaintenanceVerification({ root, writeReport: false });
  assert.equal(report.ok, true, `errors: ${report.errors.join(' | ')}`);
  assert.equal(report.summary.sampleCount, 13);
  assert.equal(report.summary.checksumMatched, 13);
  assert.equal(report.summary.mutationCases, 70);
  assert.equal(report.summary.mutationLocated, 70);
  assert.equal(report.summary.canariesDetected, 1);
  assert.equal(report.summary.docFiguresOk, true);

  const canary = report.samples.find((s) => s.id === 'marker-published-bad');
  assert.equal(canary.canary.detected, true);
  assert.equal(canary.canary.located.frame, 137);
  assert.equal(canary.canary.located.channel, 'A');

  const clip = report.samples.find((s) => s.id === 'width-switch-clip');
  assert.equal(clip.clip.ok, true);
  assert.equal(clip.clip.undetermined, true);
  assert.equal(clip.clip.audibleNonSilentFrames, 160);

  const transition = report.samples.find((s) => s.id === 'width-switch-full');
  assert.equal(transition.transitionCheck.ok, true);
});

test('status bit flip is localized at the injected C-bit index (parity restamped)', () => {
  const canonical = buildCanonicalFormat();
  const truth0 = canonical.truth.statusBytes.A[0];
  const mutated = flipStatusBit(canonical.bytes, { channel: 'A', blockIndex: 0, cBitIndex: 25, fixParity: true });
  const parsed = parseBaseband(mutated, { policy: policyById('broadcast-safe') });
  const rec0 = parsed.blocks.A.find((r) => r.blockIndex === 0);
  const first = firstStatusBitMismatch(truth0, rec0.status.bytes);
  assert.ok(first);
  assert.equal(first.cBitIndex, 25);
  assert.equal(first.byteIndex, 3);
  assert.equal(first.bitIndex, 1);
  assert.equal(parsed.stats.parityErrors, 0, 'restamped parity must stay valid');
  // The flipped rate bit re-decodes as 44.1 kHz.
  assert.equal(rec0.status.fs, 44100);
});

test('raw status bit flip (parity left inconsistent) is still localized and trips parity', () => {
  const canonical = buildCanonicalFormat();
  const truth0 = canonical.truth.statusBytes.A[0];
  const mutated = flipStatusBit(canonical.bytes, { channel: 'A', blockIndex: 0, cBitIndex: 7, fixParity: false });
  const parsed = parseBaseband(mutated, { policy: policyById('broadcast-safe') });
  assert.ok(parsed.stats.parityErrors >= 1);
  const rec0 = parsed.blocks.A.find((r) => r.blockIndex === 0);
  const first = firstStatusBitMismatch(truth0, rec0.status.bytes);
  assert.equal(first.cBitIndex, 7);
});

test('mutation matrix localizes every position for every rate/width fixture', () => {
  for (const spec of MATRIX_SPECS) {
    const item = buildCatalog().find((c) => c.id === spec.id);
    const entry = { id: spec.id, mutable: true };
    const matrix = runMutationMatrixForEntry(entry, item.bytes, item.truth);
    assert.equal(matrix.ok, true, `${spec.id}: ${JSON.stringify(matrix.results.filter((r) => !r.located))}`);
    assert.equal(matrix.results.length, 10);
  }
});

test('professional status mutation breaks CRC but the bit is still localized', () => {
  const item = buildCatalog().find((c) => c.id === 'professional-48000-16');
  const mutated = flipStatusBit(item.bytes, { channel: 'A', blockIndex: 0, cBitIndex: 25, fixParity: true });
  const parsed = parseBaseband(mutated);
  const rec0 = parsed.blocks.A.find((r) => r.blockIndex === 0);
  assert.equal(rec0.integrity.crcOk, false);
  assert.equal(rec0.reliable, false);
  const first = firstStatusBitMismatch(item.truth.statusBytes.A[0], rec0.status.bytes);
  assert.equal(first.cBitIndex, 25);
});

test('width switch releases 16->24 only at frame 384 reliable boundary', () => {
  const full = buildWidthSwitchFull();
  const parsed = parseBaseband(full.bytes);
  const plan = parsed.wordLengthPlan.channels.A;
  assert.equal(plan.transitions.length, 1);
  assert.deepEqual(
    plan.transitions[0],
    {
      channel: 'A', blockIndex: 2, boundaryFrame: 384,
      fromWordBits: 16, toWordBits: 24, adopted: true,
      basis: 'reliable-complete-block-boundary',
    },
  );
  const states = plan.segments.map((s) => `${s.blockIndex}:${s.state}:${s.wordBits}`);
  assert.deepEqual(states, ['0:established:16', '1:established:16', '2:established:24', '3:established:24']);
  assert.equal(parsed.frames[383].channels.A.wordBits, 16);
  assert.equal(parsed.frames[384].channels.A.wordBits, 24);
  const report = interpretationReport(parsed);
  assert.ok(report.anomalies.some((a) => a.code === 'word-length-transition' && a.frame === 384));
});

test('mid-block clip is auditionable under clip-audition but stays undetermined', () => {
  const full = buildWidthSwitchFull();
  const clip = buildWidthSwitchClip(full);
  const parsed = parseBaseband(clip.bytes, { policy: policyById('clip-audition') });
  assert.equal(parsed.stats.frames, 160);
  for (const ch of ['A', 'B']) {
    const cp = parsed.wordLengthPlan.channels[ch];
    assert.ok(cp.undetermined, `${ch} undetermined`);
    assert.equal(cp.transitions.length, 0);
    assert.ok(cp.segments.every((s) => s.state === 'provisional' && s.wordBits === 24));
    assert.equal(parsed.frames[0].channels[ch].interpretation, 'undetermined');
  }
  let nonSilent = 0;
  for (const fr of parsed.frames) {
    if (fr.channels.A.sample !== 0 || fr.channels.B.sample !== 0) nonSilent++;
  }
  assert.ok(nonSilent >= 100, `audible frames ${nonSilent}`);
  const report = interpretationReport(parsed);
  assert.ok(report.anomalies.some((a) => a.code === 'word-length-undetermined' && a.text.includes('解释未定')));

  // Under the default broadcast-safe policy a status-less excerpt is muted,
  // proving the audition policy is the deliberate opt-in for clip listening.
  const safe = parseBaseband(clip.bytes);
  assert.ok(safe.frames.every((fr) => fr.channels.A.muted && fr.channels.B.muted));
  assert.ok(safe.frames.every((fr) => fr.channels.A.sample === 0 && fr.channels.B.sample === 0));
});

test('marker recording matches truth at 16-bit and wrong 24-bit width first diverges at frame 0', () => {
  const marker = buildMarkerHisame();
  const parsed = parseBaseband(marker.bytes);
  const tc = compareFrameTruth(parsed, marker.truth);
  assert.equal(tc.pcm.mismatchCount, 0);
  assert.equal(tc.validity.mismatchCount, 0);
  const sc = compareStatusTruth(parsed, marker.truth.statusBytes);
  assert.equal(sc.ok, true);
  const probe = probeWrongWidth(parsed, marker.truth, 24);
  assert.ok(probe);
  assert.equal(probe.frame, 0);
  assert.equal(probe.channel, 'A');
  assert.equal(probe.lowMarkerNibble, 3); // markerNibble(0,'A') = (3) & 0xf
});

test('published bad marker canary is located exactly at frame 137 A despite restamped parity', () => {
  const clean = buildMarkerHisame();
  const bad = buildMarkerPublishedBad(clean);
  const parsed = parseBaseband(bad.bytes);
  assert.equal(parsed.stats.parityErrors, 0);
  const tc = compareFrameTruth(parsed, clean.truth);
  assert.equal(tc.validity.mismatchCount, 1);
  assert.deepEqual(tc.validity.first, { frame: 137, channel: 'A', expected: 0, actual: 1 });
  assert.equal(tc.firstErrorFrame, 137);
  assert.equal(tc.pcm.mismatchCount, 0);
  const sc = compareStatusTruth(parsed, clean.truth.statusBytes);
  assert.equal(sc.ok, true);
  const report = interpretationReport(parsed, tc);
  assert.ok(report.anomalies.some((a) => a.code === 'v-truth-mismatch' && a.frame === 137 && a.channel === 'A'));
});

test('mute pattern keeps true silent run zero and flags+mutes V-invalid frames', () => {
  const mute = buildMutePattern();
  const parsed = parseBaseband(mute.bytes, { policy: policyById('broadcast-safe') });
  for (let i = 100; i <= 127; i++) {
    for (const ch of ['A', 'B']) {
      const fr = parsed.frames[i];
      assert.equal(fr.raw[ch].slot24, 0, `silent slot frame ${i} ${ch}`);
      assert.equal(fr.channels[ch].sample, 0);
    }
  }
  for (let i = 200; i <= 203; i++) {
    for (const ch of ['A', 'B']) {
      const fr = parsed.frames[i];
      assert.equal(fr.raw[ch].V, 1, `V flag frame ${i} ${ch}`);
      assert.equal(fr.channels[ch].muted, true, `muted frame ${i} ${ch}`);
      assert.equal(fr.channels[ch].sample, 0);
    }
  }
  assert.equal(parsed.stats.invalidFrames, 4);
  // Frames just outside the invalid run stay audible and valid.
  assert.equal(parsed.frames[199].raw.A.V, 0);
  assert.equal(parsed.frames[204].raw.A.V, 0);
  assert.equal(parsed.frames[199].channels.A.muted, false);
});

test('catalog builds 13 deterministic items with expected manifest kinds', () => {
  const catalog = buildCatalog();
  assert.equal(catalog.length, 13);
  assert.deepEqual(catalog.map((i) => i.id), [
    'canonical-format',
    'width-switch-full',
    'width-switch-clip',
    'marker-hisame',
    'marker-published-bad',
    'mute-pattern',
    ...MATRIX_SPECS.map((s) => s.id),
  ]);
  // Truth status bytes stored as hex strings round-trip through the byte helper.
  const hexBlock = catalog[0].truth.statusBytes.A[0];
  const bytes = toUint8Bytes(hexBlock);
  assert.equal(bytes.length, 24);
  assert.equal(bytes[0], 0x00);
});

// Honesty negative control: copy the published catalog into a temp root and
// falsify the canary's out-of-band truth at the planted frame (vBits.A[137]
// 0->1), so a truth comparison that trusts the sidecar would absorb the V lie.
// The verifier must still enforce the manifest-declared localization, turn the
// verdict red, persist a red evidence report, and the documented CLI must exit 1.
test('verifier and CLI fail loudly when the canary localization is defeated', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'aes3-maintenance-negative-'));
  try {
    cpSync(path.join(root, 'samples'), path.join(tmp, 'samples'), { recursive: true });
    mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    copyFileSync(path.join(root, 'docs', 'format-conventions.md'), path.join(tmp, 'docs', 'format-conventions.md'));

    const truthPath = path.join(tmp, 'samples', 'truth', 'marker-hisame.json');
    const falsified = JSON.parse(readFileSync(truthPath, 'utf8'));
    assert.equal(falsified.vBits.A[137], 0);
    falsified.vBits.A[137] = 1;
    writeFileSync(truthPath, `${JSON.stringify(falsified, null, 2)}\n`);

    const report = await runMaintenanceVerification({ root: tmp, writeReport: true });
    assert.equal(report.ok, false);
    assert.ok(
      report.errors.some((e) => e.includes('marker-published-bad') && e.includes('not located')),
      `expected canary localization error, got: ${report.errors.join(' | ')}`,
    );
    const canaryRec = report.samples.find((s) => s.id === 'marker-published-bad');
    assert.equal(canaryRec.canary.detected, false);
    assert.equal(canaryRec.canary.located, null);

    const onDisk = JSON.parse(readFileSync(path.join(tmp, 'reports', 'maintenance-evidence.json'), 'utf8'));
    assert.equal(onDisk.ok, false);

    let cliError = null;
    try {
      execFileSync(process.execPath, [path.join(root, 'tools', 'maintain.mjs'), 'verify'], {
        cwd: tmp,
        env: { ...process.env, AES3_MAINT_ROOT: tmp },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      cliError = err;
    }
    assert.ok(cliError, 'CLI must exit non-zero on a red verification');
    assert.equal(cliError.status, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
