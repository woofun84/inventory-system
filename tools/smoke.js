/**
 * 冒烟测试（无第三方依赖）
 *
 * 覆盖本次 UI/前端评审修复中最容易回归的链路：
 *   1. 静态资源内容指纹 + immutable 缓存头
 *   2. 中英词典键完全对齐（两边逐条比对，防止新增文案只补一边）
 *   3. 服务启动、登录鉴权、列表接口与会话鉴权（需要 SMOKE_USER / SMOKE_PASS）
 *
 * 用法：
 *   npm run smoke                 # 只跑不依赖账号的检查
 *   $env:SMOKE_USER='admin'; $env:SMOKE_PASS='***'; npm run smoke
 *
 * 测试使用临时端口 + 数据库副本，不会碰真实库与正在运行的服务。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
let failed = 0;
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
function skip(name, why) {
  console.log(`SKIP  ${name}${why ? ' — ' + why : ''}`);
}

// 在隔离上下文里执行词典文件，拿到真实的键集合（比文本正则更可靠）
function loadDictionaries() {
  const vm = require('vm');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'js', '00-i18n.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'js', '00-i18n-en.js'), 'utf8'), ctx);
  const i18n = ctx.window.I18N || {};
  return { zh: Object.keys(i18n.zh || {}), en: Object.keys(i18n.en || {}) };
}

function testDictionaries() {
  const { zh, en } = loadDictionaries();
  const missingEn = zh.filter(k => !en.includes(k));
  const missingZh = en.filter(k => !zh.includes(k));
  check('中英词典条数一致', zh.length === en.length && zh.length > 0, `zh=${zh.length} en=${en.length}`);
  check('英文缺失键为 0', missingEn.length === 0, missingEn.slice(0, 5).join(','));
  check('中文缺失键为 0', missingZh.length === 0, missingZh.slice(0, 5).join(','));
}

function testEntryAssets() {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const scripts = (html.match(/<script src="js\//g) || []).length;
  check('入口页脚本数量与预期一致', scripts >= 10, `${scripts} 个`);
  check('英文词典不阻塞首屏', !/00-i18n-en\.js/.test(html), '按需加载');
  const hasCss = /href="css\/pages\.css"/.test(html);
  check('入口页引用设计系统样式', hasCss);
}

function copyDbToTmp(tmp) {
  const src = process.env.DB_PATH || path.join(ROOT, 'inventory.db');
  if (!fs.existsSync(src)) return null;
  const dest = path.join(tmp, 'smoke.db');
  fs.copyFileSync(src, dest);
  for (const suffix of ['-wal', '-shm']) {
    const extra = src + suffix;
    if (fs.existsSync(extra)) fs.copyFileSync(extra, dest + suffix);
  }
  return dest;
}

async function waitForPort(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

async function testServer() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-smoke-'));
  const db = copyDbToTmp(tmp);
  if (!db) { skip('服务与接口检查', '未找到 inventory.db'); return; }
  const port = 4300 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port), HOST: '127.0.0.1', DB_PATH: db,
      BACKUP_DIR: path.join(tmp, 'backups'), AUTO_BACKUP: '0',
    }),
    stdio: 'ignore',
  });
  try {
    const up = await waitForPort(base + '/api/health', 15000);
    check('服务可在临时端口启动', up, `port=${port}`);
    if (!up) return;

    const health = await fetch(base + '/api/health').then(r => r.json()).catch(() => ({}));
    check('健康检查返回正常', health.ok === true || health.status === 'ok' || health.db === 'ok', JSON.stringify(health).slice(0, 80));

    // 入口页：资源地址必须带内容指纹
    const html = await fetch(base + '/').then(r => r.text());
    const m = /js\/01-core\.js\?v=([0-9a-f]{10})/.exec(html);
    check('入口页资源带内容指纹', !!m, m ? m[1] : '未找到 ?v=');

    if (m) {
      const res = await fetch(`${base}/js/01-core.js?v=${m[1]}`);
      const cc = res.headers.get('cache-control') || '';
      check('带指纹资源可长期缓存', /immutable/.test(cc) && /max-age=31536000/.test(cc), cc);
      check('带指纹资源带 ETag', !!res.headers.get('etag'));
    }
    const plain = await fetch(base + '/js/01-core.js');
    check('无指纹资源走协商缓存', /no-cache/.test(plain.headers.get('cache-control') || ''));

    const en = await fetch(base + '/js/00-i18n-en.js');
    check('英文词典可被按需加载', en.ok);

    // 鉴权链路（需要账号）
    const user = process.env.SMOKE_USER;
    const pass = process.env.SMOKE_PASS;
    if (!user || !pass) { skip('登录与列表接口', '未设置 SMOKE_USER / SMOKE_PASS'); return; }
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass, terminal: 'smoke-' + Date.now() }),
    });
    check('登录成功', login.ok, 'status=' + login.status);
    if (!login.ok) return;
    const { token } = await login.json();
    const auth = { Authorization: 'Bearer ' + token };
    for (const url of ['/api/inbound-docs?page=1&pageSize=5', '/api/outbound-docs?page=1&pageSize=5', '/api/materials?page=1&pageSize=5']) {
      const r = await fetch(base + url, { headers: auth });
      check(`受保护接口 ${url.split('?')[0]} 可读`, r.ok, 'status=' + r.status);
    }
    const anon = await fetch(base + '/api/inbound-docs?page=1&pageSize=5');
    check('未登录访问被拒绝', anon.status === 401 || anon.status === 403, 'status=' + anon.status);
  } finally {
    child.kill();
    setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ } }, 500);
  }
}

(async () => {
  console.log('--- 冒烟测试（临时端口 + 数据库副本）---');
  testDictionaries();
  testEntryAssets();
  await testServer();
  console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'}  检查项 ${results.length}`);
  process.exit(failed ? 1 : 0);
})();
