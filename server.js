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
const fs = require('fs');
const crypto = require('crypto');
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

// 加载数据库代理（多租户运行时入口；不打开任何数据库文件，建表由 project-template 负责）
const db = require('./server/db');
// 期初结存流水由各项目库在首次访问时按需确保（见 costing.ensureOpeningBalances），
// 启动时无项目上下文，不在此统一执行——旧单库时代的遗留调用已移除。
// 自动覆盖式备份：按「参数设置」里保存的频率定时执行（设置存库，重启后仍生效）
require('./server/services/auto-backup').start();

const app = express();

// ==================== 基础安全响应头 ====================
// 本系统是同源 SPA，脚本/样式/图表全部来自本站，因此 CSP 可以收得比较紧。
// 不引入 helmet：只有这几条头，自己写更可控，也少一个依赖。
// 前端已迁移到 data-act 事件委托，残留内联 onchange 仅一处；
// 'unsafe-inline' 保留为兜底，打印页 <style> 内联属合法例外。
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

// 静态文件：开发态按内容指纹协商缓存；生产态（USE_BUILD=1）直接引用 dist/ 下的打包产物。
// 指纹在请求时按文件内容计算，改文件后刷新即生效，不需要重启服务。
const PUBLIC_DIR = path.join(__dirname, 'public');
const assetVersionCache = new Map();
function assetVersion(rel) {
  const abs = path.join(PUBLIC_DIR, rel);
  let stat;
  try { stat = fs.statSync(abs); } catch (e) { return ''; }
  // 以 mtime 作为缓存键：改文件后立即生效，不需要重启服务
  const hit = assetVersionCache.get(rel);
  if (hit && hit.mtime === stat.mtimeMs) return hit.v;
  let v = '';
  try { v = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex').slice(0, 10); } catch (e) { v = ''; }
  assetVersionCache.set(rel, { mtime: stat.mtimeMs, v });
  return v;
}

// 生产构建清单：只有显式设置 USE_BUILD=1 才启用，
// 避免本地构建过一次后继续改源码却看到旧包（开发态行为保持不变）。
const BUILD_MANIFEST_PATH = path.join(PUBLIC_DIR, 'dist', 'manifest.json');
const buildManifest = (() => {
  if (!/^(1|true|yes)$/i.test(String(process.env.USE_BUILD || ''))) return null;
  try {
    return JSON.parse(fs.readFileSync(BUILD_MANIFEST_PATH, 'utf8'));
  } catch (e) {
    console.error('[build] USE_BUILD=1 但未读到 public/dist/manifest.json，已回退到源码直出；请先执行 npm run build');
    return null;
  }
})();
if (!buildManifest && fs.existsSync(BUILD_MANIFEST_PATH)) {
  console.log('[build] 检测到构建产物，设置 USE_BUILD=1 启动可启用哈希包与长缓存');
}

// sourcemap 默认随构建产物一起提供（内网排查问题需要）；
// 设置 USE_SOURCEMAP=0 后 .map 一律 404，避免对外暴露前端源码。
const allowSourceMap = !/^(0|false|no)$/i.test(String(process.env.USE_SOURCEMAP || ''));
if (buildManifest && !allowSourceMap) {
  console.log('[build] USE_SOURCEMAP=0：/dist/*.map 返回 404，生产堆栈将无法还原到源码');
}

// 带指纹的资源允许一年 immutable 缓存；不带指纹的走 ETag 协商（304）。
// dist/ 文件名自带哈希，同样直接长期缓存。
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  // 关闭 sourcemap 时连同 JS 里残留的 sourceMappingURL 一起失效（直接 404）
  if (!allowSourceMap && /^\/dist\/[\w.-]+\.map$/.test(req.path)) {
    res.status(404).type('text/plain; charset=utf-8').end('Not Found');
    return;
  }
  if (/^\/dist\/[\w.-]+\.(?:js|css|map)$/.test(req.path)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return next();
  }
  if (!/^\/(?:css|js|vendor)\/[\w.-]+\.(?:css|js)$/.test(req.path)) return next();
  const version = assetVersion(req.path.slice(1));
  if (!version) return next();
  res.setHeader('ETag', `"${version}"`);
  res.setHeader('Cache-Control', req.query.v === version
    ? 'public, max-age=31536000, immutable'
    : 'no-cache');
  if (req.headers['if-none-match'] === `"${version}"`) return res.status(304).end();
  next();
});

// 入口页资源地址：生产态替换为打包产物，开发态按内容指纹重写
function renderEntry(file) {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  if (buildManifest) {
    const built = html
      // 多条 css link → 单个合并样式
      .replace(/(?:[ \t]*<link rel="stylesheet" href="css\/[\w.-]+\.css">\r?\n?)+/, `  <link rel="stylesheet" href="${buildManifest['app.css']}">\n`)
      // 多个应用脚本 → 单个合并脚本（登录页只有图标脚本）
      .replace(/(?:[ \t]*<script src="js\/[\w.-]+\.js"><\/script>\r?\n?)+/, file === 'index.html'
        ? `  <script src="${buildManifest['app.js']}"></script>\n`
        : `  <script src="${buildManifest['icons.js']}"></script>\n`);
    // 第三方库不参与打包，仍按内容指纹加 ?v=
    return built.replace(/(src)="vendor\/([\w.-]+)"/g, (all, attr, name) => {
      const v = assetVersion(`vendor/${name}`);
      return v ? `${attr}="vendor/${name}?v=${v}"` : all;
    });
  }
  return html.replace(/(href|src)="(css|js|vendor)\/([\w.-]+)"/g, (all, attr, dir, name) => {
    const v = assetVersion(`${dir}/${name}`);
    return v ? `${attr}="${dir}/${name}?v=${v}"` : all;
  });
}
app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(renderEntry('index.html'));
});
app.get('/login.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(renderEntry('login.html'));
});

app.use(express.static(PUBLIC_DIR, {
  etag: false,
  lastModified: false,
  setHeaders: (res, filepath) => {
    if (filepath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// 物料参考图片：按项目隔离的只读静态访问。
// 安全边界（P3-01 明确）：
//   物料参考图属于非敏感业务资料，允许匿名读取。防护措施：
//   1. projectCode + name 白名单校验，拒绝路径穿越；
//   2. 拒绝跨站引用（sec-fetch-site 非 same-origin/none → 403）；
//   3. Referer 同源校验；
//   4. 私有缓存（Cache-Control: private, no-cache）。
//   若后续项目图片包含敏感资料，应改为短期签名 URL 或要求登录态。
// 路径约定：/uploads/:projectCode/materials/:name
//   - projectCode 走严格白名单（与创建项目时一致），拒绝路径穿越；
//   - name 只认 <数字>.<jpg|png|webp>；
//   - 真实目录由服务端按 projectCode 解析，前端不提交任意路径。
const materialImages = require('./server/services/material-images');
app.get('/uploads/:projectCode/materials/:name', (req, res, next) => {
  const projectCode = String(req.params.projectCode || '');
  const name = String(req.params.name || '');
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(projectCode)) return res.status(404).end();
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
  const dir = materialImages.dirForProjectCode(projectCode);
  if (!dir) return res.status(404).end();
  const abs = path.join(dir, name);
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
  // /api/projects/public 免鉴权：登录页加载项目下拉列表用
  if (req.path === '/auth/login' || req.path === '/client-errors' || req.path === '/projects/public') return next();
  return requireAuth(req, res, next);
});

// 认证路由（login 免鉴权；me / change-password 由上方统一鉴权注入 req.user）
app.use(require('./server/routes/auth'));

// 项目管理（中央库；多租户改造阶段一，仅新增，不影响现有业务）
app.use(require('./server/routes/projects'));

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
