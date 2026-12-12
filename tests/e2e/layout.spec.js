const { test, expect } = require('@playwright/test');
const { login } = require('./helpers');

test.describe('布局细节', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('看板次要指标条铺满容器，无右侧死区', async ({ page }) => {
    const grid = page.locator('.dash-mini-grid').first();
    await expect(grid).toBeVisible();
    const stats = await page.evaluate(() => {
      const g = document.querySelector('.dash-mini-grid');
      const kids = [...g.children];
      const gr = g.getBoundingClientRect();
      const last = kids[kids.length - 1].getBoundingClientRect();
      return { count: kids.length, gap: Math.round(gr.right - last.right) };
    });
    expect(stats.count).toBeGreaterThan(0);
    expect(stats.gap, '最后一列应贴齐网格右缘（最多 1px 边框误差）').toBeLessThanOrEqual(2);
  });

  test('查询中心排序箭头默认隐藏', async ({ page }) => {
    await page.getByRole('button', { name: /查询中心/ }).click();
    await expect(page.locator('.page-title')).toContainText('查询中心');
    await page.locator('#q-root table tbody tr').first().waitFor();
    const opacity = await page.evaluate(() => {
      const el = document.querySelector('#q-root thead th .sort-arrow');
      return el ? getComputedStyle(el).opacity : 'none';
    });
    expect(opacity).toBe('0');
  });

  test('看板移动端无横向溢出', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await page.reload();
    await expect(page.locator('.page-title')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
