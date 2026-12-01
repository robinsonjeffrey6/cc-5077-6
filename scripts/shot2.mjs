import { chromium } from '@playwright/test';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1300 } });
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle' });
await page.click('#load-demo');
await page.waitForTimeout(300);

// Enable all faults + strict policy
await page.check('#fault-parity');
await page.check('#fault-validity');
await page.check('#fault-crc');
await page.selectOption('#policy', 'strict');
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/panel-faults.png', fullPage: true });
console.log('alert:', (await page.textContent('#alerts')).trim());
console.log('kpi-parity:', await page.textContent('#kpi-parity'));
console.log('kpi-crc:', await page.textContent('#kpi-crc'));
console.log('cmp fm-ns:', await page.textContent('#cmp-fm-ns'), 'br-ns:', await page.textContent('#cmp-br-ns'));
console.log('cmp fm-mu:', await page.textContent('#cmp-fm-mu'), 'br-mu:', await page.textContent('#cmp-br-mu'));
console.log('verify identical:', await page.textContent('#verify-fields'));

// Professional mode
await page.uncheck('#fault-parity'); await page.uncheck('#fault-validity'); await page.uncheck('#fault-crc');
await page.selectOption('#policy', 'broadcast-safe');
await page.selectOption('#mode', 'professional');
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/panel-pro.png', fullPage: true });
console.log('PRO status A:', await page.textContent('#fields-A'));
console.log('PRO sub:', await page.textContent('#ch-sub-A'));
console.log('ERRORS:', JSON.stringify(errors));
await browser.close();
