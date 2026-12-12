/**
 * 库存进出库管理系统 - 后端入口
 *
 * 按功能拆分为 server/ 下的模块：
 *   config.js          配置
 *   db.js              数据库连接与迁移
 *   permissions.js     角色权限矩阵
 *   middleware/auth.js 鉴权中间件
 *   services/stock.js  库存计算与业务辅助函数
 *   routes/*           各业务 API 路由
 */
const express = require('express');
const path = require('path');
const os = require('os');
let config;
try {
  config = require('./server/config');
} catch (e) {
  console.error(e.message); // 配置缺失/非法：只输出可读提示，不打印无关堆栈
  process.exit(1);
}
const { HOST, PORT } = config;
const { requireAuth } = require('./server/middleware/auth');
const { auditMiddleware } = require('./server/middleware/audit');
const audit = require('./server/services/audit');
const { clientIp } = require('./server/utils/client-ip');

// 加载数据库（执行迁移）
const db = require('./server/db');
// 期初结存纳入流水，保证库存余额可由流水完整推导
require('./server/services/costing').ensureOpeningBalances();
// 自动覆盖式备份：按「参数设置」里保存的频率定时执行（设置存库，重启后仍生效）
require('./server/services/auto-backup').start();

const app = express();

// ==================== 基础安全响应头 ====================
// 本系统是同源 SPA，脚本/样式/图表全部来自本站，因此 CSP 可以收得比较紧。
// 不引入 helmet：只有这几条头，自己写更可控，也少一个依赖。
// 注意：前端大量使用内联 onclick 与打印页内联 <style>，所以必须保留 'unsafe-inline'；
// 真正防 XSS 靠的是转义（见 users.js 的字符白名单与各处 docEsc），CSP 是第二道防线。
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '));
  next();
});

// JSON 请求体上限：业务接口都是小报文（单次批量物料上限 500 行，实测 < 300KB），
// 收紧到 1MB 即可，避免一个畸形请求把堆吃满。大文件走各自的 octet-stream 路由。
app.use(express.json({ limit: '1mb' }));

// 请求体解析失败兜底 —— 必须紧跟 express.json() 注册
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: '请求数据格式有误（JSON 解析失败）' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: '请求数据过大' });
  }
  return next(err);
});

// 系统审计埋点：记录所有 /api 写操作（登录/新增/修改/删除/确认/作废/冲销）
app.use(auditMiddleware);

// 静态文件禁用缓存，确保浏览器每次加载最新 JS/CSS
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filepath) => {
    if (filepath.endsWith('.js') || filepath.endsWith('.css') || filepath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    }
  }
}));

// 物料参考图片：文件名由服务端按物料 id 生成，只读静态访问。
// 图片要直接给 <img> 用（无法附带 Authorization 头），所以这条路由不要求登录 ——
// 等价于「知道文件名就能匿名读到」。因此额外加一层限制：拒绝跨站发起（防止被别的站点
// 嵌入或批量抓取），并且只允许浏览器私有缓存。
// 只保留这一条显式路由、不再挂 /uploads 全目录静态：后者会让 /uploads/materials/./1.jpg
// 这类未规范化路径绕过本路由，等于校验形同虚设。
// 单独一条显式路由的另一个原因：Windows 上文件刚写入时可能被杀软短暂占用，
// express.static 遇到读取错误会 fall through 到 SPA 兜底并返回 HTML（<img> 变成破图），这里短暂重试。
const MATERIAL_IMG_DIR = path.join(__dirname, 'uploads', 'materials');
app.get('/uploads/materials/:name', (req, res, next) => {
  const name = String(req.params.name || '');
  if (!/^\d+\.(jpg|png|webp)$/.test(name)) return res.status(404).end();
  // 跨站引用一律拒绝；同源页面、地址栏直开（none）放行
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin' && site !== 'none') return res.status(403).end();
  const ref = String(req.headers.referer || '');
  if (ref) {
    let host = '';
    try { host = new URL(ref).host; } catch (e) { return res.status(403).end(); }
    if (host !== String(req.headers.host || '')) return res.status(403).end();
  }
  const abs = path.join(MATERIAL_IMG_DIR, name);
  let tries = 0;
  const send = () => {
    res.sendFile(abs, { maxAge: 0, headers: { 'Cache-Control': 'private, no-cache' } }, err => {
      if (!err) return;
      if (res.headersSent) return next(err);
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return res.status(404).end();
      if (tries++ < 4) return setTimeout(send, 40);
      next(err);
    });
  };
  send();
});

// 健康检查：前端用它判断「服务器是否还在」，因此不要求登录
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, time: Date.now() });
});

// ==================== 路由挂载 ====================
// 以下 /api 接口需要登录（login 单独放行）
app.use('/api', (req, res, next) => {
  // login 与前端异常采样上报免鉴权（上报只收类型+消息，服务端限流，不碰业务数据）
  if (req.path === '/auth/login' || req.path === '/client-errors') return next();
  return requireAuth(req, res, next);
});

// 认证路由（login 免鉴权；me / change-password 由上方统一鉴权注入 req.user）
app.use(require('./server/routes/auth'));

app.use(require('./server/routes/users'));
app.use(require('./server/routes/dashboard'));
app.use(require('./server/routes/materials'));
app.use(require('./server/routes/suppliers'));
app.use(require('./server/routes/inbound'));
app.use(require('./server/routes/outbound'));
app.use(require('./server/routes/returns'));
app.use(require('./server/routes/stock'));
app.use(require('./server/routes/query'));
app.use(require('./server/routes/stocktake'));
app.use(require('./server/routes/purchase'));
app.use(require('./server/routes/params'));
app.use(require('./server/routes/settings-ops'));
app.use(require('./server/routes/audit'));

// 未匹配的 /api 请求必须返回 JSON 404，不能落到下面的 SPA 兜底。
// 否则前端 fetch 一个写错的接口会拿到 200 + HTML，res.json() 解析失败后
// 只能显示「请求失败」，排查时看不到真实原因。
app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在', code: 'API_NOT_FOUND' });
});

// 前端 SPA 兜底
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ==================== 运行期异常入库 ====================
// 全局错误中间件（必须放在所有路由之后）：5xx 写一条 error 级审计，前端日志页可追溯。
function recordServerError(err, req, level) {
  try {
    const u = req && req.user ? req.user : {};
    const msg = String((err && err.message) || err || 'unknown error').slice(0, 400);
    audit.record({
      user_id: u.id || null, username: u.username || '', name: u.name || '', role: u.role || '',
      module: 'system', action: level === 'fatal' ? 'fatal-error' : 'server-error',
      target: req && req.path ? String(req.path).slice(0, 120) : '',
      method: req ? req.method || '' : '', path: req ? String(req.originalUrl || req.path || '').split('?')[0].slice(0, 160) : '',
      ip: req ? clientIp(req) : '', status: level === 'fatal' ? 500 : ((err && err.status) || 500),
      level, source: 'system',
      detail: { key: level === 'fatal' ? 'audit_detail_fatal_error' : 'audit_detail_server_error', params: { msg } },
    });
  } catch (e) { console.error('[audit] 异常入库失败:', e.message); }
}
app.use((err, req, res, next) => {
  recordServerError(err, req, 'error');
  console.error('[server] unhandled error:', err && err.stack ? err.stack : err);
  if (res.headersSent) return next(err);
  res.status((err && err.status) || 500).json({ error: '服务器内部错误，请稍后重试' });
});

// ==================== 局域网地址探测 ====================
function getLanIPs() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (/^169\.254\./.test(net.address)) continue;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(net.address)) continue;
      ips.push({ name, address: net.address });
    }
  }
  return ips;
}

// 进程级兜底：只在 stderr 之外多写一条审计，随后按 Node 推荐做法退出，交给 systemd 重启。
process.on('uncaughtException', err => {
  console.error('[fatal] uncaughtException:', err && err.stack ? err.stack : err);
  recordServerError(err, null, 'fatal');
  process.exit(1);
});
process.on('unhandledRejection', reason => {
  console.error('[fatal] unhandledRejection:', reason);
  recordServerError(reason instanceof Error ? reason : new Error(String(reason)), null, 'fatal');
  process.exit(1);
});

const server = app.listen(PORT, HOST, () => {
  const lan = getLanIPs();
  console.log(`\n========================================`);
  console.log(`  库存进出库管理系统已启动`);
  console.log(`  本机访问: http://localhost:${PORT}`);
  if (lan.length) {
    console.log(`  局域网访问（同局域网电脑可用）:`);
    for (const it of lan) {
      console.log(`    - http://${it.address}:${PORT}    [${it.name}]`);
    }
  } else {
    console.log(`  局域网访问: 未检测到局域网 IP（请确认已连接 Wi-Fi / 网线）`);
  }
  console.log(`========================================\n`);
});

// ==================== 优雅关闭 ====================
// systemd restart / 手工 Ctrl+C 时先停止接收新请求、等当前请求结束，再关库。
// 直接 SIGKILL 不会损坏数据（WAL 下次打开会自动恢复），但正在写的请求会拿到 502，
// 且 WAL 来不及 checkpoint。10 秒兜底强制退出，避免卡死部署流程。
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] 收到 ${signal}，正在关闭（等待进行中的请求）...`);
  const force = setTimeout(() => {
    console.error('[server] 关闭超时，强制退出');
    process.exit(0);
  }, 10000);
  if (force.unref) force.unref();
  server.close(() => {
    try { db.close(); } catch (e) { console.error('[server] 关闭数据库失败:', e.message); }
    console.log('[server] 已关闭');
    clearTimeout(force);
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
