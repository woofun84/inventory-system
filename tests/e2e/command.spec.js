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

  test('侧栏导航：从系统日志/盘点页离开或重复进入不会被冲成查询中心', async ({ page }) => {
    const nav = async (name, hash, title) => {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(hash + '$'));
      await expect(page.locator('.page-title')).toContainText(title);
    };
    // 首次进入 audit 后，模块 document 委托已注册；重复点当前菜单最容易暴露双调用
    await nav('系统日志', '#audit', '系统日志');
    await nav('系统日志', '#audit', '系统日志');
    await nav('用户管理', '#users', '用户管理');
    await nav('系统日志', '#audit', '系统日志');
    await nav('查询中心', '#query', '查询中心');
    await nav('系统日志', '#audit', '系统日志');
    await nav('主页看板', '#dashboard', /主页看板|Dashboard/);

    // 盘点页同样曾在 document 上重复分发 data-act
    await nav('库存盘点', '#stocktake', '库存盘点');
    await nav('系统日志', '#audit', '系统日志');
  });

  test('设置页：立即自动备份只发送一次请求', async ({ page }) => {
    await page.getByRole('button', { name: '参数设置', exact: true }).click();
    await expect(page.locator('.page-title')).toContainText('参数设置');
    const runBtn = page.getByRole('button', { name: /立即备份|立即执行/ });
    await expect(runBtn.first()).toBeVisible();
    let runs = 0;
    page.on('request', r => {
      if (r.url().includes('/api/settings/backup/auto/run') && r.method() === 'POST') runs++;
    });
    await runBtn.first().click();
    await expect.poll(() => runs, { timeout: 15000 }).toBe(1);
    await page.waitForTimeout(800);
    expect(runs, '同一次点击不应触发两次备份').toBe(1);
  });
});
