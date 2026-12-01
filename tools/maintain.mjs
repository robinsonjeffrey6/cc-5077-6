#!/usr/bin/env node
// Subframe sample maintenance entry point.
//
//   node tools/maintain.mjs build    Regenerate samples/*.bin + truth + manifest
//   node tools/maintain.mjs verify   Read published samples, run all checks,
//                                    write reports/maintenance-evidence.json
//   node tools/maintain.mjs mutate   Write mutated fixtures + mutation artifacts
//   node tools/maintain.mjs all      build -> verify -> mutate (default)
//
// Exit code is the verification verdict: 0 only when every check passed.
// The tool never prints "OK" for a sample whose check did not actually run.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSamples, runMaintenanceVerification, writeMutationArtifacts } from './verify-kit.mjs';
import { runFormatExamples } from './format-examples.mjs';

// The repo root is derived from this file so the entry works from any cwd;
// AES3_MAINT_ROOT lets the negative-control test point the real CLI at a
// tampered temporary catalog.
const root = process.env.AES3_MAINT_ROOT
  ? path.resolve(process.env.AES3_MAINT_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const command = process.argv[2] ?? 'all';

const line = (s = '') => console.log(s);
const ok = (b) => (b ? 'PASS' : 'FAIL');

function printReport(report) {
  line('');
  line('=== maintenance verification evidence ===');
  for (const s of report.samples) {
    const truth = s.truth ? ` PCM ${s.truth.pcmMismatches} mismatch(es), V ${s.truth.validityMismatches}, C ${s.truth.statusMismatches}` : '';
    const canary = s.canary ? ` canary=${s.canary.detected ? 'LOCATED' : 'MISSED'} @${s.canary.located?.channel ?? '?'}#${s.canary.located?.frame ?? '?'}` : '';
    const clip = s.clip ? ` clip(undetermined=${s.clip.undetermined}, provisional=${s.clip.allProvisionalWidths}, audible=${s.clip.audibleNonSilentFrames})` : '';
    const mute = s.mute ? ` mute(silentZero=${s.mute.silentSamplesZero}, vFlags=${s.mute.vFlagsCorrect}, muted=${s.mute.allMuted}, invalidFrames=${s.mute.invalidFrameCount}/${s.mute.expectedInvalidFrames})` : '';
    const transition = s.transitionCheck ? ` transition@${s.transitionCheck.expected.frame}=${s.transitionCheck.ok ? 'RELEASED' : 'MISSING'}` : '';
    const mutation = s.mutation ? ` mutation ${s.mutation.locatedCount}/${s.mutation.caseCount} localized` : '';
    line(`  [${ok(s.sha256Match && s.rebuild.identical)}] ${s.id.padEnd(22)} ${s.bytes}B sha=${s.sha256Match ? 'ok' : 'BAD'} rebuild=${s.rebuild.identical ? 'identical' : 'DIFF'}${truth}${canary}${clip}${mute}${transition}${mutation}`);
  }
  line('');
  line(`  samples ${report.summary.sampleCount} | checksums ${report.summary.checksumMatched} | mutation cases ${report.summary.mutationLocated}/${report.summary.mutationCases} localized | canaries ${report.summary.canariesDetected} | doc figures ${report.summary.docFiguresOk ? 'ok' : 'MISSING'}`);
  if (report.errors.length) {
    line('');
    line('  ERRORS:');
    for (const e of report.errors) line(`   - ${e}`);
  }
  line(`  evidence -> reports/maintenance-evidence.json`);
}

async function main() {
  if (command === 'examples') {
    const result = runFormatExamples();
    console.log(result.output);
    console.log(`example checks: ${result.checks.filter((c) => c.ok).length}/${result.checks.length} passed`);
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === 'build' || command === 'all') {
    const manifest = buildSamples(root);
    line(`built ${manifest.samples.length} samples under samples/`);
    for (const s of manifest.samples) line(`  ${s.id.padEnd(22)} ${s.file}  ${s.bytes} bytes  ${s.sha256.slice(0, 16)}…`);
  }

  if (command === 'verify' || command === 'all') {
    const report = await runMaintenanceVerification({ root, writeReport: true });
    printReport(report);
    if (!report.ok) process.exitCode = 1;
  }

  if (command === 'mutate' || command === 'all') {
    const artifacts = writeMutationArtifacts(root);
    line(`wrote ${artifacts.length} mutated fixture(s) under reports/mutations/`);
  }

  if (!['build', 'verify', 'mutate', 'all', 'examples'].includes(command)) {
    line(`unknown command: ${command} (use build | verify | mutate | all | examples)`);
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
