const { test, expect } = require('@playwright/test');
const { login, gotoInbound, seedInboundDraft, stamp } = require('./helpers');

test.describe('入库单据', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('中宽度筛选收起为抽屉，宽屏恢复内联', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 820 });
    await gotoInbound(page);

    const toggle = page.locator('.filter-toggle');
    await expect(toggle).toBeVisible();
    await expect(page.getByLabel('入库类型')).toBeHidden();
    await expect(page.locator('.pu-search input')).toBeVisible();

    await toggle.click();
    await expect(page.getByLabel('入库类型')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    // 宽屏：抽屉按钮消失，筛选回到工具栏
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await page.locator('#ib-root table tbody tr').first().waitFor();
    await expect(page.locator('.filter-toggle')).toBeHidden();
    await expect(page.getByLabel('入库类型')).toBeVisible();
  });

  test('勾选两张草稿并批量确认过账', async ({ page }) => {
    const remark = stamp();
    const no1 = await seedInboundDraft(page, remark);
    const no2 = await seedInboundDraft(page, remark);
    expect(no1).not.toBe(no2);

    await gotoInbound(page);
    await page.locator('.pu-search input').fill(remark);
    const rows = page.locator('#ib-root table tbody tr');
    await expect(rows).toHaveCount(2);

    // 表头全选 → 批量条出现
    await page.locator('[data-ib-all]').check();
    const bar = page.locator('#ib-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('已选 2 单');

    await bar.getByRole('button', { name: '批量确认' }).click();
    await page.locator('#cf-ok').click();

    const toast = page.locator('.toast').filter({ hasText: '成功 2 张，失败 0 张' });
    await expect(toast).toBeVisible();
    // toast 必须在页头下方，不能压住语言/主题按钮
    const toastBox = await page.locator('.toast-stack').boundingBox();
    expect(toastBox.y).toBeGreaterThanOrEqual(60);

    // 过账后两张单仍在筛选结果中，状态变为已过账
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('已过账');
    await expect(rows.nth(1)).toContainText('已过账');
  });

  test('导出所选生成清单 CSV', async ({ page }) => {
    const remark = stamp();
    await seedInboundDraft(page, remark);

    await gotoInbound(page);
    await page.locator('.pu-search input').fill(remark);
    await expect(page.locator('#ib-root table tbody tr')).toHaveCount(1);
    await page.locator('[data-ib-all]').check();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ib-batch').getByRole('button', { name: '导出所选' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^inbound-batch-.*\.csv$/);
  });

  test('新建入库单入口可选择类型并进入编辑页', async ({ page }) => {
    await gotoInbound(page);
    await page.getByRole('button', { name: /新建入库单/ }).click();
    const modal = page.locator('.modal-overlay');
    await expect(modal).toBeVisible();
    await modal.getByRole('radio', { name: /零星入库/ }).check();
    await modal.getByRole('button', { name: '下一步' }).click();
    await expect(page.locator('.page-title')).toContainText('新建入库单');
    await expect(page.locator('.page-title')).toBeVisible();
  });
});
