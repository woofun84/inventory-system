const { test, expect } = require('@playwright/test');
const { login } = require('./helpers');

test.describe('命令面板与扫码', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('Ctrl+K 过滤并跳转页面，Esc 关闭', async ({ page }) => {
    await page.keyboard.press('Control+k');
    const palette = page.locator('#cmdk');
    await expect(palette).toBeVisible();
    await expect(page.locator('.cmdk-item').first()).toBeVisible();

    await page.locator('#cmdk-input').fill('查询');
    await expect(page.locator('.cmdk-item')).toHaveCount(1);
    await expect(page.locator('.cmdk-item')).toContainText('查询中心');
    await page.keyboard.press('Enter');
    await expect(palette).toHaveCount(0);
    await expect(page).toHaveURL(/#query/);
    await expect(page.locator('.page-title')).toContainText('查询中心');

    // 无匹配 → 空态；Esc 关闭
    await page.keyboard.press('Control+k');
    await page.locator('#cmdk-input').fill('zzzz-no-match');
    await expect(page.locator('.cmdk-empty')).toContainText('没有匹配项');
    await page.keyboard.press('Escape');
    await expect(page.locator('#cmdk')).toHaveCount(0);
  });

  test('扫码枪输入物料编码直达查询中心', async ({ page }) => {
    await page.locator('body').click({ position: { x: 700, y: 200 } });
    // 模拟扫码枪：极短间隔连续字符 + 回车
    await page.keyboard.type('BG0001', { delay: 8 });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\?code=BG0001/);
    await expect(page.locator('.page-title')).toContainText('查询中心');
  });
});
