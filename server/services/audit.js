/**
 * 系统审计日志
 *
 * 记录"谁在什么时间做了什么"：登录、新增、修改、删除、确认、作废等。
 * 时间统一以 UTC 存储，前端按浏览器本地时区渲染。
 *
 * 完整性：每条日志带 prev_hash / hash 哈希链（sha256），任何字段被改写或中间行被删除，
 *   verifyChain() 都能定位第一个断点。存量库升级前写入的记录 hash 为空，按「链前遗留」跳过。
 * 独立留痕：清空类操作额外写一份只追加 JSON 行到当前业务库所在目录 audit-evidence.log，
 *   多租户下与项目库同目录（见 evidenceFile()），即使日志表被清空，仍可从该文件追到
 *   「谁在何时清空了多少条、清空前的链尾」。
 */
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { DB_PATH } = require('../config');
const { computeHash } = require('./audit-hash');
const { packDetail } = require('./logdetail');
const { kwTokens, likeTerm } = require('../utils/search');
const { paging, orderBy, listResponse } = require('../utils/doc-list');

// 敏感字段（请求摘要中打码）
const SENSITIVE = /pass|pwd|secret|token/i;
// 价格类字段：没有 price:view 的用户也能看审计日志，读取时必须把摘要里的金额/单价打码，
// 否则等于从 detail 里把脱敏掉的价格又读回来。写入时保留原值，按查看者权限在读取时打码。
const PRICE_LIKE = /price|amount|cost|stock_value|receive_rate/i;

// 把请求体压缩成一行摘要："改了啥 / 删了啥" 的原始素材
function summarize(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  const out = {};
  Object.keys(body).forEach(k => {
    if (SENSITIVE.test(k)) { out[k] = '***'; return; }
    const v = body[k];
    if (Array.isArray(v)) out[k] = `[${v.length} 项]`;
    else if (v && typeof v === 'object') out[k] = '{…}';
    else out[k] = (typeof v === 'string' && v.length > 100) ? v.slice(0, 100) + '…' : v;
  });
  const s = JSON.stringify(out);
  return s.length > 400 ? s.slice(0, 400) + '…' : s;
}

// 递归把价格类键打码（保留键名，值置为 ***），用于读取时的按权限脱敏
function maskPriceKeys(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(maskPriceKeys);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = PRICE_LIKE.test(k) && (v === null || typeof v !== 'object') ? '***' : maskPriceKeys(v);
  }
  return out;
}

// 读取单条日志时按查看者权限处理 detail / detail_json：
// 请求摘要（JSON 文本）解析后按价格键打码；结构化参数同理；解析失败按原文返回
function maskRowDetail(row, canViewPrice) {
  if (!row || canViewPrice) return row;
  const maskText = (text) => {
    const s = String(text || '').trim();
    if (!s || (s[0] !== '{' && s[0] !== '[')) return text;
    try { return JSON.stringify(maskPriceKeys(JSON.parse(s))); } catch (e) { return text; }
  };
  row.detail = maskText(row.detail);
  if (row.detail_json) row.detail_json = maskText(row.detail_json);
  return row;
}

// 证据文件与当前业务库同目录（多租户按项目隔离）：
// audit_logs 落在哪一个项目库，证据文件就写在该项目库所在目录，不同项目互不混淆。
// db.name 是底层 better-sqlite3 连接的文件路径（见 cacheForDb 的同一思路）；
// 无项目上下文（兼容模式）回退 DB_PATH 所在目录，与旧单库行为一致。
function evidenceFile() {
  let dir;
  try {
    const name = db.name;
    if (name) dir = path.dirname(name);
  } catch (e) { /* 回退默认目录 */ }
  if (!dir) dir = path.dirname(DB_PATH);
  return path.join(dir, 'audit-evidence.log');
}
// 只追加留痕：失败不影响主流程（文件权限不足、磁盘满等）
function appendEvidence(entry) {
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
    fs.appendFileSync(evidenceFile(), line, 'utf8');
    return true;
  } catch (e) {
    console.error('[audit] 独立留痕写入失败:', e.message);
    return false;
  }
}

// ==================== 链锚点（按日期清理后仍可校验） ====================
// 删除早期日志会让后续记录的 prev_hash 指向已不存在的行，链看起来就「断」了。
// 清理时把被删的最后一条 hash 存成锚点，校验从这里接续：
// 锚点之后第一条带 hash 的记录，其 prev_hash 必须等于锚点 hash。
const ANCHOR_KEY = 'audit_chain_anchor';

function chainAnchor() {
  try {
    const row = db.prepare('SELECT value FROM params WHERE key=?').get(ANCHOR_KEY);
    const v = row && row.value ? JSON.parse(row.value) : null;
    return v && typeof v.hash === 'string' ? v : null;
  } catch (e) {
    return null;
  }
}

function setChainAnchor(id, hash) {
  db.prepare(`INSERT INTO params (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(ANCHOR_KEY, JSON.stringify({ id: Number(id) || 0, hash: String(hash || ''), pruned_at: new Date().toISOString() }));
}

// ==================== prepared statement 缓存 ====================
// record() 是高频写路径（每个写操作一条），每次 db.prepare 都有解析开销。
// better-sqlite3 的 statement 绑定在「生成它的那个数据库连接」上，不能跨项目复用：
// 多租户下 db 是按 AsyncLocalStorage 切换的代理，若用单一全局 statement，
// 首次写入后 statement 永远绑在首个项目库连接上，后续项目的审计会写进错库。
// 因此按「当前项目库名」隔离缓存，每个项目库各自持有一份 statement。
const stmtCache = new Map(); // db 标识 → { lastHash, insertLog }
function cacheForDb() {
  // db.name 是底层 better-sqlite3 连接的文件路径，天然区分各项目库；兼容模式下也稳定。
  const key = db.name || 'default';
  let c = stmtCache.get(key);
  if (!c) {
    c = {
      lastHash: db.prepare('SELECT hash FROM audit_logs ORDER BY id DESC LIMIT 1'),
      insertLog: db.prepare(`INSERT INTO audit_logs
        (created_at,user_id,username,name,role,module,action,target,method,path,ip,status,level,source,detail,detail_json,prev_hash,hash)
        VALUES (@created_at,@user_id,@username,@name,@role,@module,@action,@target,@method,@path,@ip,@status,@level,@source,@detail,@detail_json,@prev_hash,@hash)`),
    };
    stmtCache.set(key, c);
  }
  return c;
}

// 当前链尾（最后一条有 hash 的记录）；用于清空前存档
function chainHead() {
  try {
    const row = db.prepare("SELECT id,hash FROM audit_logs WHERE hash IS NOT NULL AND hash != '' ORDER BY id DESC LIMIT 1").get();
    return row ? { id: row.id, hash: row.hash } : { id: 0, hash: '' };
  } catch (e) { return { id: 0, hash: '' }; }
}

function record(entry) {
  try {
    // detail 可传文案对象 {key, params}（结构化），也可传纯文本（请求摘要 / 动态信息）
    const { detail, ...rest } = entry || {};
    const d = packDetail(detail);
    const createdAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const base = {
      user_id: null, username: '', name: '', role: '', module: '', action: '',
      target: '', method: '', path: '', ip: '', status: 200,
      level: 'info', source: 'user',
      ...rest,
      created_at: createdAt,
      detail: d.text,
      detail_json: d.json,
    };
    // 读链尾 → 计算 hash → 插入新行 放在同一事务内，并发写入时避免链分叉。
    // statement 按当前项目库缓存，保证写到正确的项目业务库。
    const cache = cacheForDb();
    const tx = db.transaction(() => {
      const last = cache.lastHash.get();
      const prevHash = last && last.hash ? last.hash : '';
      base.prev_hash = prevHash;
      base.hash = computeHash(base, prevHash);
      cache.insertLog.run(base);
    });
    tx.immediate();
  } catch (e) {
    // 审计失败不能影响主流程
    console.error('审计日志写入失败:', e.message);
  }
}

// 完整性校验：按 id 顺序逐行重算 hash，并检查 prev_hash 与上一行是否衔接。
// 用 iterate 逐行处理（而不是 .all() 一次性载入），几十万条日志时内存保持 O(1)；
// 有链锚点时从锚点接续。hash 为空的历史记录按「链前遗留」跳过，但参与 prev_hash 衔接判断。
function verifyChain() {
  const anchor = chainAnchor();
  const startPrev = anchor && anchor.hash ? anchor.hash : '';
  const stmt = db.prepare(`SELECT id,created_at,user_id,username,name,role,module,action,target,method,path,ip,status,level,source,detail,detail_json,prev_hash,hash
    FROM audit_logs ORDER BY id`);
  let prev = startPrev;
  let checked = 0;
  let legacy = 0;
  let total = 0;
  let firstHashed = true;
  for (const r of stmt.iterate()) {
    total++;
    if (!r.hash) { legacy++; continue; }
    // 锚点之后的第一条有效记录必须接在锚点上
    if (firstHashed && startPrev && r.prev_hash !== startPrev) {
      return { ok: false, total, checked, legacy, brokenId: r.id, anchor };
    }
    if (r.prev_hash !== prev || computeHash(r, r.prev_hash) !== r.hash) {
      return { ok: false, total, checked, legacy, brokenId: r.id, anchor };
    }
    prev = r.hash;
    checked++;
    firstHashed = false;
  }
  return { ok: true, total, checked, legacy, brokenId: null, anchor };
}

/**
 * 按日期清理早期日志（保留 before 当天及之后的记录）。
 * 调用方需已通过 audit:delete 与管理员校验，并校验确认短语。
 * 清理前把被删的最后一条 hash 写成链锚点，保证剩余日志仍可校验；
 * 同时由调用方写一条独立留痕，即使日志表被删也能追溯。
 * @param {string} before 截止日期（'YYYY-MM-DD'，按 created_at 的 UTC 日期比较）
 * @returns {{deleted:number, anchor:object|null}}
 */
function pruneBefore(before) {
  const day = String(before || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const e = new Error('清理截止日期格式应为 YYYY-MM-DD');
    e.invalid = true;
    throw e;
  }
  const cutoff = day + ' 00:00:00';
  const last = db.prepare('SELECT id, hash FROM audit_logs WHERE created_at < ? ORDER BY id DESC LIMIT 1').get(cutoff);
  if (!last) return { deleted: 0, anchor: chainAnchor() };
  const info = db.prepare('DELETE FROM audit_logs WHERE created_at < ?').run(cutoff);
  if (last.hash) setChainAnchor(last.id, last.hash);
  return { deleted: info.changes, anchor: chainAnchor() };
}

// 排序列白名单：与前端 sortTh 的 key 对齐，未知键统一回落到 id DESC（最新在前）。
// 审计是证据流，默认永远按 id 倒序；只有用户主动点表头才改排序。
const AUDIT_SORT_MAP = {
  created_at: { sql: 'created_at' },
  username: { sql: 'username' },
  module: { sql: 'module' },
  action: { sql: 'action' },
  target: { sql: 'target' },
  status: { sql: 'status' },
  ip: { sql: 'ip' },
};

// 查询（服务端分页）
// q: { module, action, keyword, fromUtc, toUtc, page, pageSize, sortKey, sortDir }
// fromUtc / toUtc 由前端按其本地时区换算出的 UTC 边界（YYYY-MM-DD HH:MM:SS）
// opts.canViewPrice：查看者是否有 price:view，无权限时把摘要里的价格类字段打码
function list(q = {}, opts = {}) {
  const where = [];
  const args = {};
  if (q.module) { where.push('module=@module'); args.module = q.module; }
  if (q.action) { where.push('action=@action'); args.action = q.action; }
  if (q.keyword) {
    kwTokens(q.keyword).forEach((tk, i) => {
      const key = 'kw' + i;
      // 与全站口径一致：% / _ / \ 按字面量匹配，避免关键字里的通配符放大搜索结果
      const like = likeTerm(tk, true);
      where.push(`(username LIKE @${key} ESCAPE '\\' OR name LIKE @${key} ESCAPE '\\' OR target LIKE @${key} ESCAPE '\\' OR detail LIKE @${key} ESCAPE '\\' OR detail_json LIKE @${key} ESCAPE '\\' OR path LIKE @${key} ESCAPE '\\')`);
      args[key] = like;
    });
  }
  if (q.fromUtc) { where.push('created_at >= @fromUtc'); args.fromUtc = q.fromUtc; }
  if (q.toUtc) { where.push('created_at <= @toUtc'); args.toUtc = q.toUtc; }

  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = db.prepare('SELECT COUNT(*) c FROM audit_logs' + w).get(args).c;
  // 与单据列表共用分页契约：默认 15、上限 500；不传 pageSize 仍返回全量裸数组。
  const pg = paging(q);
  const ord = orderBy(q, AUDIT_SORT_MAP, 'FROM audit_logs', w, args, 'id DESC', 'id DESC');
  const baseSql = `SELECT * FROM audit_logs${w} ORDER BY ${ord.sql}`;
  const masked = rows => rows.map(r => maskRowDetail(r, !!opts.canViewPrice));
  // 不传 pageSize 的兼容分支也必须设硬上限，避免一次请求把整张审计表读进内存
  if (!pg.paged) return masked(db.prepare(`${baseSql} LIMIT 2000`).all(args));
  const rows = masked(db.prepare(`${baseSql} LIMIT ${pg.size} OFFSET ${pg.offset}`).all(args));
  // 审计没有金额合计 / KPI 分段，显式给 null 保持与其它分页接口响应字段一致。
  return listResponse(rows, total, pg.page, pg.size, null, null);
}

module.exports = {
  record, list, verifyChain, chainHead, appendEvidence, evidenceFile, summarize, maskRowDetail,
  chainAnchor, pruneBefore,
};
