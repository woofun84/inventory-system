/**
 * E2E 公共操作
 *
 * 登录态存在 sessionStorage，所以每个测试用同一个 page 登录一次即可；
 * 需要造数据时复用页面内 token 调接口，避免二次登录把浏览器会话挤下线。
 */
const { expect } = require('@playwright/test');

const PASS = process.env.E2E_PASS || 'E2e#Passw0rd';
const USER = process.env.E2E_USER || 'admin';

async function login(page) {
  await page.goto('/login.html');
  await page.locator('#username').fill(USER);
  await page.locator('#password').fill(PASS);
  await page.locator('#btn-login').click();
  // 登录后跳转根路径，路由默认渲染看板（hash 可能为空，不能以 #dashboard 判定）
  await expect(page.locator('.page-title')).toContainText(/主页看板|Dashboard/, { timeout: 20000 });
}

// 用当前页面的登录 token 直接调接口造数据（不新增登录会话）
async function api(page, method, url, data) {
  const token = await page.evaluate(() => sessionStorage.getItem('token'));
  expect(token, '页面应已登录').toBeTruthy();
  const res = await page.request.fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + token },
    data,
  });
  return res;
}

async function gotoInbound(page) {
  await page.getByRole('button', { name: /入库管理|Inbound Management/ }).click();
  await expect(page.locator('.page-title')).toContainText(/入库管理|Inbound Management/);
  await page.locator('#ib-root table tbody tr').first().waitFor();
}

// 造一张零星入库草稿；返回单据号
async function seedInboundDraft(page, remark) {
  const matRes = await api(page, 'GET', '/api/materials?page=1&pageSize=1');
  const matBody = await matRes.json();
  const code = matBody.rows?.[0]?.code;
  expect(code, '模板库中应至少有一个物料').toBeTruthy();
  const res = await api(page, 'POST', '/api/inbound-docs', {
    txn_type: '零星入库',
    supplier: 'E2E 测试供应商',
    handler: 'e2e',
    remarks: remark,
    lines: [{ code, qty: 1, price: 0 }],
  });
  expect(res.ok(), '造草稿应成功：' + res.status()).toBeTruthy();
  const body = await res.json();
  return body.doc_no;
}

function stamp() {
  return 'E2E-' + Date.now().toString(36);
}

module.exports = { login, api, gotoInbound, seedInboundDraft, stamp, PASS, USER };
