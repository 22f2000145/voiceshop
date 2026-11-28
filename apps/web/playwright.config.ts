import { defineConfig, devices } from '@playwright/test';

// Browser tests of the real web app against the real API and a throwaway database (e2e/server.ts).
// Run: npm run test:e2e -w @voiceshop/web   (builds the web app first)
const PORT = 4173;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 8_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: 'en-IN',
    contextOptions: { reducedMotion: 'reduce' }, // the listening mic pulses; a moving button is never "stable" to click
    timezoneId: 'Asia/Kolkata',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Pixel 7'],
  },
  projects: [{ name: 'chromium-mobile', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npx tsx e2e/server.ts',
    url: 'http://127.0.0.1:4174/health',
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
