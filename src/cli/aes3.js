#!/usr/bin/env node
// Command-line companion to the subframe audio panel.
//
// The panel (index.html, started with `npm run dev`) is the primary interface
// for listening to and inspecting subframe audio. This CLI exists only to help:
// it generates the same test baseband, runs the same parser, and writes a WAV
// so the reconstructed audio can be checked without a browser. It is not a
// substitute for the panel's live metering and status display.
//
// Usage:
//   node src/cli/aes3.js demo   [--mode consumer|professional] [--bits 24]
//                                [--rate 48000] [--blocks 6] [--out demo.wav]
//                                [--policy broadcast-safe|strict|rough-pass]
//                                [--faults]
//   node src/cli/aes3.js inspect <file.bin> [--order lsb|msb]
//                                [--policy broadcast-safe|strict|rough-pass|clip-audition]
//                                [--truth samples/truth/<id>.json]
//
// Sample catalog maintenance lives in `npm run samples:build|samples:check`
// (tools/maintain.mjs); this inspect command is the auxiliary entry for one
// published baseband file.
//
// The baseband file format is raw 4-byte-per-subframe, 8 bytes per frame.

import { readFileSync, writeFileSync } from 'node:fs';
import { generateBaseband } from '../core/generate.js';
import { parseBaseband, renderChannels, compareRecovery, policyById, POLICIES } from '../core/parser.js';
import { reencode, verifyReencode } from '../core/reencode.js';
import { encodeWav } from '../core/wav.js';
import { interpretationReport, compareFrameTruth } from '../core/maintenance.js';
import path from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

function summarizeStatus(st) {
  if (!st) return '  (no reliable status)';
  const lines = [`  mode: ${st.mode}`, `  fs: ${st.fsLabel}`, `  wordBits: ${st.wordBits}`];
  if (st.mode === 'professional') lines.push(`  status CRC: ${st.crcOk ? 'valid' : 'MISMATCH'}`);
  for (const f of st.fields) {
    if (['pro', 'fs', 'wordLength'].includes(f.id)) continue;
    lines.push(`  ${f.label}: ${f.value}${f.known ? '' : '  (unknown)'}`);
  }
  return lines.join('\n');
}

function cmdDemo() {
  const mode = arg('mode', 'consumer');
  const bits = Number(arg('bits', '24'));
  const rate = Number(arg('rate', '48000'));
  const blocks = Number(arg('blocks', '6'));
  const out = arg('out', 'demo.wav');
  const policy = policyById(arg('policy', 'broadcast-safe'));

  const faults = flag('faults')
    ? { parityFrames: [200], invalidFrames: Array.from({ length: 20 }, (_, k) => 300 + k) }
    : {};

  const gen = generateBaseband({ mode, wordBits: bits, sampleRate: rate, blockCount: blocks, ...faults });
  const parsed = parseBaseband(gen.bytes, { policy });
  const sig = renderChannels(parsed);
  const wav = encodeWav({ A: sig.A, B: sig.B, sampleRate: parsed.activeStatus.A?.fs ?? rate });
  writeFileSync(out, wav);

  console.log(`Generated ${gen.totalFrames} frames, ${gen.bytes.length} bytes (${mode}, ${bits}-bit, ${rate} Hz)`);
  console.log(`Channel A`); console.log(summarizeStatus(parsed.activeStatus.A));
  console.log(`Channel B`); console.log(summarizeStatus(parsed.activeStatus.B));
  console.log(`Statistics:`);
  console.log(`  frames recovered : ${parsed.stats.frames}`);
  console.log(`  parity errors    : ${parsed.stats.parityErrors}`);
  console.log(`  invalid frames   : ${parsed.stats.invalidFrames}`);
  console.log(`  reliable blocks  : A=${parsed.stats.channelReliable.A}/${parsed.stats.channelBlocks.A} B=${parsed.stats.channelReliable.B}/${parsed.stats.channelBlocks.B}`);
  console.log(`  status CRC errors: ${parsed.stats.statusCrcErrors}`);
  console.log(`  skipped bytes    : ${parsed.stats.skippedBytes}`);

  const cmp = compareRecovery(parsed, gen.expected);
  console.log(`Recovery cost:`);
  console.log(`  frame masking    : ${cmp.frameMasking.nonSilentFrames} non-silent frames, energy ${cmp.frameMasking.energy.toFixed(2)}`);
  console.log(`  whole-block reject: ${cmp.blockRejection.nonSilentFrames} non-silent frames, energy ${cmp.blockRejection.energy.toFixed(2)}`);

  const re = reencode(parsed, { use: 'raw' });
  const verify = verifyReencode(gen.bytes, re, { order: parsed.order });
  console.log(`Round-trip: ${verify.identical ? 'byte-identical' : 'differences: ' + JSON.stringify(verify.fieldMismatches)}`);
  console.log(`Wrote ${out}`);
}

function printWordLengthPlan(parsed) {
  const plan = parsed.wordLengthPlan;
  if (!plan) return;
  console.log('Word-length plan (block-boundary gated):');
  for (const ch of ['A', 'B']) {
    const cp = plan.channels[ch];
    if (!cp) { console.log(`  ${ch}: (no plan)`); continue; }
    for (const t of cp.transitions) {
      console.log(`  ${ch}: ${t.fromWordBits}->${t.toWordBits} released at reliable block boundary frame ${t.boundaryFrame} (block ${t.blockIndex}) [${t.basis}]`);
    }
    if (cp.undetermined) {
      const u = cp.undetermined;
      const provisional = cp.segments.find((s) => s.state === 'provisional')?.wordBits ?? plan.provisionalWordBits;
      console.log(`  ${ch}: word length 解释未定 / UNDETERMINED (frames ${u.firstFrame}..${u.lastFrame}, ${u.frameCount} frames): ${u.reason}`);
      console.log(`  ${ch}: audition uses provisional ${provisional}-bit width (not a confirmed word length)`);
    }
    if (!cp.transitions.length && !cp.undetermined) {
      const established = cp.segments.filter((s) => s.state === 'established').map((s) => `${s.wordBits}-bit@block${s.blockIndex}`);
      const carried = cp.segments.filter((s) => s.state === 'carried').map((s) => `${s.wordBits}-bit(carry)@block${s.blockIndex}`);
      console.log(`  ${ch}: established ${established.join(', ') || '—'}${carried.length ? `; carried ${carried.join(', ')}` : ''}`);
    }
  }
}

function cmdInspect() {
  const file = process.argv[3];
  if (!file) {
    console.error('usage: aes3.js inspect <file.bin> [--order lsb|msb] [--policy broadcast-safe|strict|rough-pass|clip-audition] [--truth <truth.json>]');
    process.exit(2);
  }
  const bytes = new Uint8Array(readFileSync(file));
  const order = arg('order', undefined);
  const policy = policyById(arg('policy', 'broadcast-safe'));
  const parsed = parseBaseband(bytes, { ...(order ? { order } : {}), policy });
  console.log(`File: ${file} (${bytes.length} bytes), order ${parsed.order}, policy ${policy.id}`);
  console.log(`Channel A`); console.log(summarizeStatus(parsed.activeStatus.A));
  console.log(`Channel B`); console.log(summarizeStatus(parsed.activeStatus.B));
  console.log(`Frames recovered: ${parsed.stats.frames}`);
  console.log(`Parity errors: ${parsed.stats.parityErrors}, invalid: ${parsed.stats.invalidFrames}, blocks: A=${parsed.stats.channelBlocks.A} B=${parsed.stats.channelBlocks.B}`);
  printWordLengthPlan(parsed);

  const truthPath = arg('truth', undefined);
  let truthCheck = null;
  if (truthPath) {
    const truth = JSON.parse(readFileSync(path.resolve(truthPath), 'utf8'));
    truthCheck = compareFrameTruth(parsed, truth);
    console.log(`Truth cross-check (${truthPath}): PCM ${truthCheck.pcm.mismatchCount} mismatch(es)/${truthCheck.pcm.checked}, V ${truthCheck.validity.mismatchCount} mismatch(es)/${truthCheck.validity.checked}`);
    if (truthCheck.firstError) console.log(`  first error: ${JSON.stringify(truthCheck.firstError)}`);
  }

  const report = interpretationReport(parsed, truthCheck);
  if (report.anomalies.length) {
    console.log('Interpretation anomalies:');
    for (const a of report.anomalies) console.log(`  [${a.category}/${a.code}/${a.level}] ${a.text}`);
  } else {
    console.log('Interpretation anomalies: none');
  }
}

function main() {
  const cmd = process.argv[2];
  if (cmd === 'demo') return cmdDemo();
  if (cmd === 'inspect') return cmdInspect();
  console.log('subframe audio CLI (helper for the panel in index.html)');
  console.log('commands:');
  console.log('  demo    generate a test baseband, parse it, and write a WAV');
  console.log('  inspect parse a raw baseband file and print channel status');
  console.log(`policies: ${POLICIES.map((p) => p.id).join(', ')}`);
}

main();
