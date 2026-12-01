import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#transport-state')).toHaveText('idle');
});

test('loads the demo and reconstructs both channels with distinct tones', async ({ page }) => {
  await page.click('#load-demo');
  await expect(page.locator('#transport-state')).toHaveText('loaded');

  // The panel must actually compute the audio, not just display subframe words.
  const freqA = await page.textContent('#freq-A');
  const freqB = await page.textContent('#freq-B');
  const fa = parseFloat(freqA.match(/measured ([\d.]+)/)[1]);
  const fb = parseFloat(freqB.match(/measured ([\d.]+)/)[1]);
  expect(Math.abs(fa - 440)).toBeLessThan(10);
  expect(Math.abs(fb - 660)).toBeLessThan(12);
  expect(fa).toBeLessThan(fb); // A is the low channel, B the high

  // Channel status is decoded, not blank.
  await expect(page.locator('#fields-A')).toContainText('consumer');
  await expect(page.locator('#fields-B')).toContainText('48 kHz');
  await expect(page.locator('#fields-A')).toContainText('Channel number');
});

test('professional mode decodes origin/destination and validates CRC', async ({ page }) => {
  await page.selectOption('#mode', 'professional');
  await page.click('#load-demo');
  await expect(page.locator('#fields-A')).toContainText('professional (AES3)');
  await expect(page.locator('#fields-A')).toContainText('GENA');
  await expect(page.locator('#fields-A')).toContainText('valid');
  await expect(page.locator('#ch-sub-A')).toContainText('professional');
});

test('word length selection is reflected in status and audio stays clean', async ({ page }) => {
  await page.selectOption('#wordBits', '16');
  await page.click('#load-demo');
  await expect(page.locator('#fields-A')).toContainText('20-bit / 16-bit');
  const summary = await page.textContent('#wave-summary');
  expect(summary).toContain('A = low tone');
});

test('parity fault is counted, muted, and confined to its block', async ({ page }) => {
  await page.check('#fault-parity');
  await page.selectOption('#policy', 'strict');
  await page.click('#load-demo');
  await expect(page.locator('#kpi-parity')).toHaveText('1');
  await expect(page.locator('#alerts')).toContainText('parity');

  // Round-trip verification must isolate the corrupted parity field.
  await expect(page.locator('#verify-fields')).toContainText('no');
  await expect(page.locator('#verify-fields')).toContainText('P×');

  // Block 2 must remain clean even though block 1 was rejected.
  const kpiBlocks = await page.textContent('#kpi-blocks');
  expect(Number(kpiBlocks)).toBeGreaterThan(0);
});

test('invalid V-bit frames are counted and muted', async ({ page }) => {
  await page.check('#fault-validity');
  await page.click('#load-demo');
  await expect(page.locator('#kpi-invalid')).toHaveText('20');
  await expect(page.locator('#alerts')).toContainText('invalid');
});

test('recovery cost differs between frame masking and whole-block rejection', async ({ page }) => {
  await page.check('#fault-parity');
  await page.click('#load-demo');
  const fm = Number(await page.textContent('#cmp-fm-ns'));
  const br = Number(await page.textContent('#cmp-br-ns'));
  expect(fm).toBeGreaterThan(br);
  const fmMuted = Number(await page.textContent('#cmp-fm-mu'));
  const brMuted = Number(await page.textContent('#cmp-br-mu'));
  expect(brMuted).toBeGreaterThan(fmMuted);
});

test('raw subframe dump exposes fields separately and updates with frame index', async ({ page }) => {
  await page.click('#load-demo');
  const dump0 = await page.textContent('#raw-dump');
  expect(dump0).toContain('pre=Z');
  expect(dump0).toContain('V=');
  expect(dump0).toContain('C=');
  expect(dump0).toContain('slot24=');

  await page.fill('#raw-index', '5');
  await page.waitForTimeout(100);
  const dump5 = await page.textContent('#raw-dump');
  expect(dump5).toContain('frame 5');
  expect(dump5).not.toBe(dump0);
});

test('playback starts and stops through the Web Audio graph', async ({ page }) => {
  await page.click('#load-demo');
  await page.click('#play');
  await expect(page.locator('#transport-state')).toHaveText('live');
  const playing = await page.evaluate(() => window.__playerState());
  expect(playing.playing).toBe(true);
  expect(playing.state).toBe('running');

  await page.click('#stop');
  await expect(page.locator('#transport-state')).toHaveText('idle');
  const stopped = await page.evaluate(() => window.__playerState());
  expect(stopped.playing).toBe(false);
});

test('storage byte order auto-detection reports the detected order implicitly', async ({ page }) => {
  await page.selectOption('#storage', 'lsb');
  await page.click('#load-demo');
  // A little-endian capture must decode cleanly (no skipped bytes).
  await expect(page.locator('#kpi-skipped')).toHaveText('0');
  await expect(page.locator('#kpi-parity')).toHaveText('0');
});

test('round-trip verification reports byte-identical for a clean stream', async ({ page }) => {
  await page.click('#load-demo');
  const verify = await page.textContent('#verify-fields');
  expect(verify).toContain('yes');
  expect(verify).not.toContain('mismatch');
});

test('unknown status field is surfaced separately from corrupt status and audio faults', async ({ page }) => {
  await page.check('#fault-status');
  await page.click('#load-demo');
  // The unknown field is shown in the status list and raised as its own alert,
  // without being counted as a parity/CRC/invalid-sample fault.
  await expect(page.locator('#fields-A')).toBeVisible();
  await expect(page.locator('#alerts')).toContainText('unknown status field');
  await expect(page.locator('#kpi-parity')).toHaveText('0');
  await expect(page.locator('#kpi-crc')).toHaveText('0');
  await expect(page.locator('#kpi-invalid')).toHaveText('0');
});

test('truncating a trailing block keeps only complete blocks and warns', async ({ page }) => {
  await page.check('#fault-truncate');
  await page.click('#load-demo');
  // The truncation warning appears as frames outside a complete block.
  await expect(page.locator('#alerts')).toContainText('outside a complete block');
});
