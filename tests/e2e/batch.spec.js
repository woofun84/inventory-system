const { test, expect } = require('@playwright/test');
const { login } = require('./helpers');

// 各模块「可勾选 + 批量条」的对齐用例：只做选择与导出，不改单据状态
test.describe('列表批量勾选', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  const go = async (page, nav) => {
    await page.getByRole('button', { name: nav }).click();
    await expect(page.locator('.page-title')).toBeVisible();
  };

  test('采购单：勾选不打开详情，批量条动作按页签裁剪', async ({ page }) => {
    await go(page, /采购管理/);
    const boxes = page.locator('#pu-scroll tbody tr td.pu-batch-col input');
    await boxes.first().waitFor();
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    const bar = page.locator('#pu-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('已选 2 单');
    await expect(bar).toContainText('批量确认');
    // 勾选不能把行打开成右侧详情
    await expect(page.locator('#pu-insp')).toBeHidden();
    await bar.getByRole('button', { name: '取消选择' }).click();
    await expect(bar).toBeHidden();
  });

  test('退货：勾选出现批量条并可导出所选', async ({ page }) => {
    await go(page, /退货与退库/);
    const boxes = page.locator('#ret-scroll tbody tr td.pu-batch-col input');
    await boxes.first().waitFor();
    await boxes.nth(0).check();
    const bar = page.locator('#ret-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('已选 1 单');
    await expect(page.locator('#ret-insp')).toBeHidden();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      bar.getByRole('button', { name: '导出所选' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^returns-batch-.*\.csv$/);
  });

  test('盘点：只提供导出/打印，不提供批量确认', async ({ page }) => {
    await go(page, /库存盘点/);
    const boxes = page.locator('#st-scroll tbody tr td.pu-batch-col input');
    await boxes.first().waitFor();
    await boxes.first().check();
    const bar = page.locator('#st-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('打印所选');
    await expect(bar).not.toContainText('批量确认');
    await expect(page.locator('#st-insp')).toBeHidden();
  });

  test('查询中心·单据查询：当前页全选与取消选择', async ({ page }) => {
    await go(page, /查询中心/);
    await page.locator('#q-tabs .pu-viewtab').nth(1).click();
    const rows = page.locator('#q_docs_scroll tbody tr');
    await rows.first().waitFor();
    const total = await rows.count();
    await page.locator('#q_docs_scroll thead input[data-q-all]').check();
    const bar = page.locator('#q-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText(`已选 ${total} 单`);
    await expect(bar).not.toContainText('批量确认');
    await bar.getByRole('button', { name: '取消选择' }).click();
    await expect(bar).toBeHidden();
  });

  test('查询中心·库存查询：勾选物料后可导出/打印所选流水', async ({ page }) => {
    await go(page, /查询中心/);
    const boxes = page.locator('#q_stock_scroll input[data-qstock-pick]');
    await boxes.first().waitFor();
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    const bar = page.locator('#qstock-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('已选 2 单');
    await expect(bar).toContainText('导出所选');
    await expect(bar).toContainText('打印所选');
    // 导出的是勾选物料的台账流水，不是列表汇总
    const dl = page.waitForEvent('download');
    await bar.getByRole('button', { name: '导出所选' }).click();
    expect((await dl).suggestedFilename()).toContain('库存流水');
    await bar.getByRole('button', { name: '取消选择' }).click();
    await expect(bar).toBeHidden();
  });

  test('查询中心·领用人查询：勾选后出现批量条并可取消', async ({ page }) => {
    await go(page, /查询中心/);
    await page.locator('#q-tabs .pu-viewtab', { hasText: '领用人' }).click();
    const boxes = page.locator('#q_rcv_scroll input[data-qrcv-pick]');
    await boxes.first().waitFor();
    await boxes.nth(0).check();
    const bar = page.locator('#qrcv-batch');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('已选 1 单');
    await expect(bar).toContainText('打印所选');
    await bar.getByRole('button', { name: '取消选择' }).click();
    await expect(bar).toBeHidden();
  });

  test('工具栏同排控件高度一致', async ({ page }) => {
    for (const nav of [/物料档案/, /入库管理/, /采购管理/, /查询中心/]) {
      await go(page, nav);
      await page.waitForTimeout(400);
      const heights = await page.evaluate(() => {
        const bar = document.querySelector('.data-toolbar .pu-toolbar, .data-page .pu-toolbar');
        if (!bar) return [];
        const out = [];
        bar.querySelectorAll('button, input, select, .pu-daterange, .pu-search, .filter-toggle').forEach(el => {
          if (!el.offsetParent) return;
          if (el.closest('.pu-search') !== el && el.closest('.pu-search')) return;
          if (el.closest('.pu-daterange') !== el && el.closest('.pu-daterange')) return;
          if (el.matches('.pu-viewtab')) return; // 页签槽内的分段按钮随槽高居中
          const h = el.getBoundingClientRect().height;
          if (h) out.push(Math.round(h));
        });
        return out;
      });
      expect(heights.length, nav + ' 应有工具栏控件').toBeGreaterThan(0);
      expect(new Set(heights).size, nav + ' 控件高度应一致：' + heights.join('/')).toBe(1);
    }
  });
});
