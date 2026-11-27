import { expect, test } from '@playwright/test';

// The Projects room renders, with Leia in it. The capture is saved to test-results/leia.png so it can
// be copied to docs/screenshots/ when the README screenshot needs refreshing.

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });

test('the Projects room shows Leia', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/');
  await page.locator('#tab-office').click();
  await page.locator('#office-tabs').getByRole('tab', { name: /Projects/ }).click();

  const office = page.locator('#office');
  await expect(office.locator('canvas')).toBeVisible();
  // Give the agents and the dog a few seconds to leave their starting spots.
  await page.waitForTimeout(6_000);

  await office.screenshot({ path: testInfo.outputPath('leia.png') });
  expect(errors).toEqual([]);
});
