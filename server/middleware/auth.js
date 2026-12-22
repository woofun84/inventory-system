/**
 * 鉴权中间件 & 用户序列化
 */
const jwt = require('jsonwebtoken');
const { JWT_SECRET, SESSION_IDLE_HOURS } = require('../config');
const { canViewPrice, canEditPrice, hasGrant } = require('../permissions');
const { grantsForUser } = require('../services/user-permissions');
const { getSession, revokeSession } = require('../services/session');
const controlDb = require('../control-db');
const { runWithProject } = require('../services/project-context');
const db = require('../db');

// 会话失效的两种情形，前端据 code 区分提示方式
const SESSION_KICKED = {
  code: 'SESSION_KICKED',
  error: '该账号已在其它终端登录，当前登录已失效',
  error_en: 'This account was signed in on another device, so this session has ended.',
};
const SESSION_REQUIRED = {
  code: 'SESSION_REQUIRED',
  error: '登录状态已更新，请重新登录',
  error_en: 'Your session is out of date, please log in again.',
};

// ==================== 鉴权中间件 ====================
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: '未登录或登录已过期' });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });

    // 多租户：先解析 JWT 里的 project_id。
    // 用户身份优先从中央库 control_users 取（多租户登录的唯一凭证来源，阶段五起）。
    // 过渡期兼容：中央库查不到时回退默认业务库 users。
    const pid = Number(payload.project_id) || null;

    let u;
    const cuRow = controlDb.prepare('SELECT * FROM control_users WHERE username=? COLLATE NOCASE').get(
      (payload.username || '').trim()
    );
    if (cuRow) {
      // 中央库用户：映射成鉴权中间件需要的 u 结构（角色/状态/改密标记全部以中央库为准）
      u = {
        id: cuRow.id,
        username: cuRow.username,
        name: cuRow.name || '',
        role: cuRow.role || 'operator',
        status: cuRow.status || 'active',
        must_change_pwd: cuRow.must_change_pwd ? 1 : 0,
      };
      // 业务库 users 行（权限/会话用）：从默认库按用户名查；只取 id，不再覆盖 must_change_pwd
      const bizU = db.prepare('SELECT id FROM users WHERE username=? COLLATE NOCASE').get(cuRow.username);
      if (bizU) u.id = bizU.id; // JWT 里 id 仍是业务库 id（权限/会话用）
    } else {
      // 过渡期：中央库没有，查默认业务库
      u = db.prepare('SELECT id,username,name,role,status,must_change_pwd FROM users WHERE id=?').get(payload.id);
    }
    if (!u) return res.status(401).json({ error: '用户不存在' });
    if (u.status !== 'active') return res.status(403).json({ error: '账号已被停用' });
    // 单终端登录：会话在中央库 user_sessions，用业务库 users.id 查（过渡期 id 对齐）
    const session = getSession(u.id);
    if (!payload.sid || !session) return res.status(401).json(SESSION_REQUIRED);
    if (session.sid !== payload.sid) return res.status(401).json(SESSION_KICKED);
    // 服务端空闲过期
    const lastSeenMs = Date.parse(String(session.last_seen || '').replace(' ', 'T') + 'Z');
    if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > SESSION_IDLE_HOURS * 3600 * 1000) {
      revokeSession(u.id, payload.sid);
      return res.status(401).json(SESSION_REQUIRED);
    }

    req.user = u;
    req.sessionSid = payload.sid;

    // 项目上下文校验（不切 db，只记录项目信息）
    if (pid) {
      const project = controlDb.prepare(
        "SELECT id, status FROM projects WHERE id=? AND deleted_at=''"
      ).get(pid);
      if (!project) return res.status(401).json({ error: '项目不存在，请重新登录', code: 'PROJECT_NOT_FOUND' });
      if (project.status !== 'active') return res.status(403).json({ error: '项目已停用', code: 'PROJECT_DISABLED' });
      req.projectId = project.id;
      req.project = project;
    }

    // 首次登录强制改密拦截
    if (u.must_change_pwd) {
      const rawP = String(req.originalUrl || req.url || '').split('?')[0];
      let p;
      try { p = decodeURIComponent(rawP); } catch (_) { p = rawP; }
      p = p.toLowerCase().replace(/\/+$/, '');
      const allowed = p === '/api/auth/me' || p === '/api/auth/session'
        || p === '/api/auth/logout' || p === '/api/auth/change-password';
      if (!allowed) {
        return res.status(403).json({
          code: 'PASSWORD_CHANGE_REQUIRED',
          error: '首次登录需先修改密码',
          error_en: 'You must change your password before continuing.',
        });
      }
    }
    // 权限按用户解析（默认库）
    req.grants = grantsForUser(u);
    req.canViewPrice = canViewPrice(u, req.grants);
    req.canEditPrice = canEditPrice(u, req.grants);
    // 平台管理员标记（中央库）
    const cu = controlDb.prepare('SELECT is_platform_admin FROM control_users WHERE username=? COLLATE NOCASE').get(u.username);
    req.isPlatformAdmin = !!(cu && cu.is_platform_admin);
    u.is_platform_admin = req.isPlatformAdmin; // 供 publicUser 下发前端

    // 业务路由：用项目上下文包裹 next()，让业务 SQL 落到对应项目库
    if (pid) return runWithProject(pid, next);
    next();
  } catch (e) {
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

function requirePerm(module, action) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: '未登录' });
    if (!hasGrant(req.grants, module, action)) {
      return res.status(403).json({ error: '权限不足：无该操作权限' });
    }
    next();
  };
}

// ==================== 用户信息序列化 ====================
function publicUser(u, grants) {
  return {
    id: u.id, username: u.username, name: u.name, role: u.role, status: u.status,
    must_change_pwd: !!u.must_change_pwd, last_login: u.last_login || '',
    is_platform_admin: !!u.is_platform_admin,
    grants: grants || grantsForUser(u),
  };
}


module.exports = {
  requireAuth,
  requirePerm,
  hasGrant,
  publicUser,
};
