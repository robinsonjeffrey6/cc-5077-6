import { test, expect } from '@playwright/test';

// End-to-end coverage for the maintenance sample loader in the broadcast panel:
// the same shipped samples/ catalog the Node verifier checks is fetched by the
// browser, parsed by src/core, displayed with categorized anomalies, and played
// through the real Web Audio graph.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#transport-state')).toHaveText('idle');
  // The catalog fetch from samples/manifest.json must populate the picker and
  // enable Load sample before any sample test proceeds.
  await expect(page.locator('#load-sample')).toBeEnabled({ timeout: 15000 });
  await expect(page.locator('#sample-picker option')).toHaveCount(14); // placeholder + 13 samples
});

test('width-switch-full shows the frame-384 boundary transition, clean truth, and plays', async ({ page }) => {
  await page.selectOption('#sample-picker', 'width-switch-full');
  await page.click('#load-sample');

  await expect(page.locator('#transport-state')).toHaveText('sample loaded');
  await expect(page.locator('#sample-picker')).toHaveValue('width-switch-full');
  await expect(page.locator('#sample-meta')).toContainText('6144 B');

  // The 16→24 change is released only at the reliable block boundary frame 384.
  await expect(page.locator('#sample-bar')).toContainText('frame 384');
  await expect(page.locator('#sample-bar')).toContainText('16→24');
  await expect(page.locator('#anomaly-list')).toContainText('released only at reliable block boundary frame 384');

  // Out-of-band truth: zero PCM / V / status mismatches.
  await expect(page.locator('#sample-check-fields')).toContainText('PCM mismatches');
  await expect(page.locator('#sample-check-fields')).toContainText('0');
  await expect(page.locator('#verify-fields')).toContainText('yes');

  // Channel status cards still show the final 24-bit block.
  await expect(page.locator('#fields-A')).toContainText('48 kHz');
  await expect(page.locator('#fields-A')).toContainText('24-bit');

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

test('width-switch-clip is auditionable with the clip policy and stays 解释未定', async ({ page }) => {
  await page.selectOption('#sample-picker', 'width-switch-clip');
  await page.click('#load-sample');

  // The sample recommends clip-audition; the policy select follows it.
  await expect(page.locator('#policy')).toHaveValue('clip-audition');
  await expect(page.locator('#sample-bar')).toContainText('解释未定');
  await expect(page.locator('#anomaly-list')).toContainText('解释未定');
  await expect(page.locator('#sample-check-fields')).toContainText('undetermined');
  await expect(page.locator('#sample-check-fields')).toContainText('out-of-band true width');

  // The reconstructed signal must actually be non-silent (the clip is auditioned
  // with the provisional width, not muted and not claimed as confirmed).
  const rms = await page.evaluate(() => {
    const sig = window.__panel.state.signal;
    let energy = 0;
    for (const x of sig.A) energy += x * x;
    return Math.sqrt(energy / sig.A.length);
  });
  expect(rms).toBeGreaterThan(0.05);

  await page.click('#play');
  await expect(page.locator('#transport-state')).toHaveText('live');
  await page.click('#stop');
  await expect(page.locator('#transport-state')).toHaveText('idle');
});

test('marker-published-bad surfaces the planted first erroneous subframe at frame 137 A', async ({ page }) => {
  await page.selectOption('#sample-picker', 'marker-published-bad');
  await page.click('#load-sample');

  // Truth localization in the maintenance check dl and the categorized list.
  await expect(page.locator('#sample-check-fields')).toContainText('first erroneous subframe');
  await expect(page.locator('#sample-check-fields')).toContainText('frame 137');
  await expect(page.locator('#sample-check-fields')).toContainText('A');
  await expect(page.locator('#anomaly-list')).toContainText('first erroneous subframe: frame 137 A');
  // The footer live region carries the same evidence.
  await expect(page.locator('#alerts')).toContainText('137');
  // Exactly one hard (bad-level) anomaly: the truth-discovered V lie; the
  // raw V count is a separate warn-level audio anomaly.
  await expect(page.locator('.anomaly-bad')).toHaveCount(1);
  await expect(page.locator('.anomaly-tag.tag-channel-status')).toBeVisible();
});

test('mutable matrix professional fixture decodes CRC and matches status truth', async ({ page }) => {
  await page.selectOption('#sample-picker', 'professional-48000-16');
  await page.click('#load-sample');

  await expect(page.locator('#fields-A')).toContainText('professional');
  await expect(page.locator('#fields-A')).toContainText('valid');
  await expect(page.locator('#sample-check-fields')).toContainText('status C-bit mismatches');
  await expect(page.locator('#sample-check-fields')).toContainText('0');
  await expect(page.locator('#anomaly-list')).toContainText('No channel-status or reconstructed-audio anomalies');
});

test('loading a sample then switching policy re-parses without refetching', async ({ page }) => {
  await page.selectOption('#sample-picker', 'mute-pattern');
  await page.click('#load-sample');
  await expect(page.locator('#transport-state')).toHaveText('sample loaded');
  await expect(page.locator('#kpi-invalid')).toHaveText('4');

  await page.selectOption('#policy', 'strict');
  await expect(page.locator('#kpi-invalid')).toHaveText('4');
  // The V-invalid frames are muted under strict too; the mute check rows stay.
  await expect(page.locator('#sample-check-fields')).toContainText('V mismatches');

  // Loading the demo afterwards returns to the generated source path.
  await page.click('#load-demo');
  await expect(page.locator('#transport-state')).toHaveText('loaded');
  await expect(page.locator('#verify-fields')).toContainText('source');
});
