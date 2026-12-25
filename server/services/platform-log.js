/**
 * 平台级日志服务（control.db.platform_logs）
 *
 * 只记录跨项目/平台管理行为：项目生命周期、中央用户、项目归属、平台认证失败、
 * 平台安全策略拒绝等。项目内业务操作（物料/供应商/单据/参数）不进入本表。
 *
 * 写入接口为结构化参数（见 docs/project-system-and-platform-log-separation-plan.md 5.6）：
 *   platformLog.record({
 *     actorControlUserId, actor, category, action,
 *     targetType, targetId, target, projectId,
 *     status, ip, detail,
 *   })
 * 服务层统一做字段白名单、敏感字段脱敏、JSON 序列化与长度限制。
 */
const controlDb = require('../control-db');
const { paging, listResponse } = require('../utils/doc-list');

// 敏感键：detail 中必须脱敏，禁止写入密码/token/哈希等
const SENSITIVE = /pass|pwd|secret|token|hash|cookie|authorization/i;

function maskDetail(value) {
  if (value === null || value === undefined) return '';
  let obj = value;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return '';
    // 已是 JSON 文本则解析后脱敏，否则按原文返回（但限制长度）
    if (t[0] !== '{' && t[0] !== '[') return t.length > 500 ? t.slice(0, 500) + '…' : t;
    try { obj = JSON.parse(t); } catch (e) { return t.length > 500 ? t.slice(0, 500) + '…' : t; }
  }
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = SENSITIVE.test(k) ? '***' : walk(val);
      }
      return out;
    }
    return v;
  };
  const json = JSON.stringify(walk(obj));
  return json.length > 1000 ? json.slice(0, 1000) + '…' : json;
}

const insert = controlDb.prepare(`INSERT INTO platform_logs
  (actor, category, action, target, description,
   actor_control_user_id, project_id, target_type, target_id, status, ip, detail_json)
  VALUES (@actor, @category, @action, @target, @description,
   @actor_control_user_id, @project_id, @target_type, @target_id, @status, @ip, @detail_json)`);

// 记录一条平台日志。向后兼容旧式 5 参数调用：{ actor, category, action, target, description }。
// 如果未显式传 actorControlUserId，自动按 actor 用户名反查 control_users.id，
// 保证历史日志即使在用户改名/删除后仍能通过中央用户 ID 关联。
function record(opts = {}) {
  const actor = String(opts.actor || '').slice(0, 100);
  const category = String(opts.category || '').slice(0, 40);
  const action = String(opts.action || '').slice(0, 60);
  const target = String(opts.target || '').slice(0, 200);
  const description = String(opts.description || '').slice(0, 500);
  let actorControlUserId = Number(opts.actorControlUserId) || null;
  if (!actorControlUserId && actor) {
    try {
      const row = controlDb.prepare('SELECT id FROM control_users WHERE username=? COLLATE NOCASE').get(actor);
      if (row) actorControlUserId = row.id;
    } catch (_) { /* control_db 不可用时保持 null */ }
  }
  insert.run({
    actor,
    category,
    action,
    target,
    description,
    actor_control_user_id: actorControlUserId,
    project_id: Number(opts.projectId) || null,
    target_type: String(opts.targetType || '').slice(0, 40),
    target_id: String(opts.targetId || '').slice(0, 60),
    status: ['success', 'failed', 'denied'].includes(opts.status) ? opts.status : 'success',
    ip: String(opts.ip || '').slice(0, 64),
    detail_json: maskDetail(opts.detail),
  });
}

// 查询平台日志。
// q: { category, keyword, status, projectId, page, pageSize, limit, callerUsername }
//
// 服务层强制保护（见 docs/project-system-and-platform-log-separation-plan.md 5.4）：
// 必须传入 callerUsername（req.user.username），服务层独立校验该用户是活跃平台管理员，
// 不依赖路由层中间件。即使未来其他路由直接调用本函数，也无法绕过权限约束。
function list(q = {}) {
  const caller = String(q.callerUsername || '').trim();
  if (!caller) {
    throw new Error('platformLog.list: 必须传入 callerUsername（req.user.username）以进行服务层权限校验');
  }
  const row = controlDb.prepare(
    "SELECT is_platform_admin, status FROM control_users WHERE username=? COLLATE NOCASE"
  ).get(caller);
  if (!row || !row.is_platform_admin || row.status !== 'active') {
    throw new Error('PLATFORM_ADMIN_REQUIRED');
  }

  const where = [];
  const args = {};
  if (q.category) {
    where.push('category = @category');
    args.category = String(q.category);
  }
  if (q.status) {
    where.push('status = @status');
    args.status = String(q.status);
  }
  if (q.projectId) {
    where.push('project_id = @project_id');
    args.project_id = Number(q.projectId);
  }
  if (q.keyword) {
    where.push('(actor LIKE @kw OR action LIKE @kw OR target LIKE @kw OR description LIKE @kw)');
    const kw = String(q.keyword).replace(/[%_\\]/g, m => '\\' + m);
    args.kw = `%${kw}%`;
  }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';

  const cols = `id, actor, category, action, target, description,
    actor_control_user_id, project_id, target_type, target_id, status, ip, detail_json, created_at`;

  const pg = paging(q);
  if (!pg.paged) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    return controlDb.prepare(
      `SELECT ${cols} FROM platform_logs${w} ORDER BY id DESC LIMIT ?`).all(args, limit);
  }

  const total = controlDb.prepare(`SELECT COUNT(*) c FROM platform_logs${w}`).get(args).c;
  const rows = controlDb.prepare(
    `SELECT ${cols} FROM platform_logs${w} ORDER BY id DESC LIMIT ${pg.size} OFFSET ${pg.offset}`).all(args);
  return listResponse(rows, total, pg.page, pg.size, null, null);
}

// 清空全部平台日志（破坏性操作）。
// 与系统日志清空对齐：服务层强制校验调用者是活跃平台管理员，不通过抛 PLATFORM_ADMIN_REQUIRED。
// 返回被清空的条数。
function clear(callerUsername) {
  const caller = String(callerUsername || '').trim();
  if (!caller) {
    throw new Error('platformLog.clear: 必须传入 callerUsername（req.user.username）以进行服务层权限校验');
  }
  const row = controlDb.prepare(
    "SELECT is_platform_admin, status FROM control_users WHERE username=? COLLATE NOCASE"
  ).get(caller);
  if (!row || !row.is_platform_admin || row.status !== 'active') {
    throw new Error('PLATFORM_ADMIN_REQUIRED');
  }
  const info = controlDb.prepare('DELETE FROM platform_logs').run();
  return info.changes;
}

module.exports = { record, list, clear };
