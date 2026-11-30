import { test, expect } from './fixtures.js';

test('手機：版面不橫向捲動，ⓘ 點擊顯示說明並可關閉', async ({ page }) => {
  await page.goto('/index.html');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  const btn = page.locator('#step1 button.ibtn[data-term="execution_tf"]').first();
  await btn.tap();
  const pop = page.locator('#info-pop');
  await expect(pop).toBeVisible();
  await expect(pop).toContainText('常見誤解');
  const box = await pop.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1);
  await pop.locator('.pop-close').tap();
  await expect(pop).toBeHidden();
});

test('手機：可完成一次手動回測', async ({ page }) => {
  await page.goto('/index.html');
  await page.locator('#tab-manual').tap();
  await page.selectOption('#m-template', 'overbought');
  await page.selectOption('#days', '90');
  await page.locator('#btn-manual').tap();
  await expect(page.getByTestId('compare')).toBeVisible({ timeout: 60000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('手機：新手篇不橫向捲動、可翻到最後一頁並關閉', async ({ page }) => {
  await page.goto('/index.html');
  await page.locator('#btn-tutorial').click();
  const dlg = page.getByTestId('tutorial');
  await expect(dlg).toBeVisible();
  for (let i = 0; i < 11; i++) {
    const over = await page.evaluate(() => { const b = document.querySelector('.tut-panel'); return b.scrollWidth - b.clientWidth; });
    expect(over).toBeLessThanOrEqual(1);
    if (i < 11) await dlg.locator('.tut-next').click();
  }
  await expect(dlg).toContainText('注意事項（請務必看）');
  await dlg.locator('[data-tut-close]').click();
  await expect(dlg).toBeHidden();
});

test('手機：模擬下單畫面不橫向捲動，可下單與播放', async ({ page }) => {
  await page.goto('/index.html');
  await page.locator('#tab-replay').click();
  await page.locator('#btn-replay').click();
  const box = page.getByTestId('replay');
  await expect(box).toBeVisible({ timeout: 60000 });
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over).toBeLessThanOrEqual(1);
  await box.locator('#rp-margin').fill('50');
  await box.locator('[data-rp="place"]').click();
  await box.locator('[data-rp="step"][data-n="1"]').click();
  await expect(box.getByTestId('rp-stats')).toBeVisible();
});

test('手機：對戰 AI 畫面不橫向捲動', async ({ page }) => {
  await page.goto('/index.html');
  await page.locator('#tab-arena').click();
  await page.selectOption('#ar-start', 'latest');
  await page.locator('#btn-arena').click();
  const box = page.getByTestId('arena');
  await expect(box.getByTestId('arena-board')).toBeVisible({ timeout: 60000 });
  await box.locator('[data-rp="reveal"]').click();
  await expect(box.getByTestId('arena-final')).toBeVisible();
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over).toBeLessThanOrEqual(1);
});
