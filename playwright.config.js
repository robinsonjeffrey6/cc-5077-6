import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';

// Rootless arm64 container workaround: the Chromium build needs system libs
// extracted under /home/node/chrome-deps/lib (see session maintenance notes).
// When that prefix exists, put it on LD_LIBRARY_PATH for the Playwright runner
// so the browser processes inherit it. On normal machines the path is absent
// and this is a no-op.
const chromeLibPrefix = '/home/node/chrome-deps/lib/usr/lib/aarch64-linux-gnu:/home/node/chrome-deps/lib/lib/aarch64-linux-gnu';
if (existsSync('/home/node/chrome-deps/lib/usr/lib/aarch64-linux-gnu') && !String(process.env.LD_LIBRARY_PATH ?? '').includes('chrome-deps')) {
  process.env.LD_LIBRARY_PATH = `${chromeLibPrefix}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`;
}

export default defineConfig({
  testDir: './tests/ui',
  timeout: 30000,
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    headless: true,
    trace: 'off',
    screenshot: 'only-on-failure',
    // Chromium autoplay: allow Web Audio to resume without a gesture so the
    // Listen test exercises the real playback graph.
    launchOptions: {
      args: ['--autoplay-policy=no-user-gesture-required'],
    },
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: true,
    timeout: 60000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
