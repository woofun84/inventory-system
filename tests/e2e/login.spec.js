const { test, expect } = require('@playwright/test');

test.describe('登录页', () => {
  test('桌面为左品牌右表单分栏，移动端回落单卡', async ({ page }) => {
    await page.goto('/login.html');
    const brand = page.locator('.login-brand');
    const card = page.locator('.login-wrap');
    await expect(brand).toBeVisible();
    await expect(card).toBeVisible();

    const brandBox = await brand.boundingBox();
    const cardBox = await card.boundingBox();
    expect(brandBox.width, '品牌区应占左侧约一半').toBeGreaterThan(560);
    expect(cardBox.x, '表单应在品牌区右侧').toBeGreaterThan(brandBox.x + brandBox.width - 1);

    // 移动端：品牌区隐藏，表单可用且无横向溢出
    await page.setViewportSize({ width: 375, height: 720 });
    await expect(brand).toBeHidden();
    await expect(page.locator('#btn-login')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, '移动端不应出现横向滚动').toBeLessThanOrEqual(1);
  });

  test('语言与主题切换后文案、属性同步', async ({ page }) => {
    await page.goto('/login.html');
    await expect(page.locator('#title')).toContainText('库存进出库管理系统');

    await page.locator('#login-lang-btn').click();
    await expect(page.locator('#title')).toContainText('Inventory Management System');
    await expect(page.locator('#brand-p1t')).toContainText('Full document trail');

    await page.locator('#login-lang-btn').click();
    await expect(page.locator('#title')).toContainText('库存进出库管理系统');

    await page.locator('#login-theme-btn').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});
