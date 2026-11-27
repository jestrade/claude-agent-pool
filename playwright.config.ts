import { defineConfig, devices } from '@playwright/test';

/**
 * Browser checks. Run them with `npm run check:browser` from this folder: that exact command is
 * excluded from the Claude Code sandbox, so headless Chrome can start.
 */
export default defineConfig({
  testDir: './e2e',
  // *.pw.ts keeps these files out of `npm test`, which runs test/*.test.ts.
  testMatch: '**/*.pw.ts',
  reporter: 'list',
  workers: 2,
  use: {
    baseURL: 'http://127.0.0.1:4399',
    screenshot: 'only-on-failure',
  },
  // The installed Google Chrome, so no Playwright browser download is needed.
  projects: [{ name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
  webServer: {
    // A clean copy of the board with an empty data/, never the real pool (see e2e/clean-board.mjs).
    command: 'node e2e/clean-board.mjs 4399',
    url: 'http://127.0.0.1:4399',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
