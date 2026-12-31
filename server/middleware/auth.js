/**
 * 鉴权中间件 & 用户序列化
 *
 * 多租户身份模型（P0/P1 审查修复后）：
 *  - JWT 载荷：{ control_user_id, username, project_id, sid }
 *  - 会话 user_sessions：主键 control_user_id（中央库 control_users.id）
 *  - req.user.control_id：中央库 id（会话、平台管理员判断使用）
 *  - req.user.id：当前项目业务库 users.id（项目库内权限/审计/用户管理使用）
 *  - 严禁把中央库 id 与项目库 id 混用：两个库各自自增，数值上无对应关系
 *
 * 关键顺序（P0-01）：
 *   验证 JWT → 中央库查 control_users → 验证项目启用 → runWithProject(pid)
 *   → 项目业务库 users 查询 → grantsForUser → 会话/空闲过期 → 业务路由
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

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (e) {
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }

  // ① 从 JWT 解析中央身份与项目
  const controlUserId = Number(payload.control_user_id) || null;
  const username = String(payload.username || '').trim();
  const pid = Number(payload.project_id) || null;
  if (!controlUserId || !username || !pid) {
    return res.status(401).json({ error: '登录凭证不完整，请重新登录', code: 'SESSION_REQUIRED' });
  }

  // ② 中央库查 control_users（唯一登录身份来源）
  const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(controlUserId);
  if (!cu || cu.username.toLowerCase() !== username.toLowerCase()) {
    return res.status(401).json({ error: '用户不存在或已变更，请重新登录', code: 'SESSION_REQUIRED' });
  }
  if (cu.status !== 'active') return res.status(403).json({ error: '账号已被停用' });

  // ③ 项目存在且启用
  const project = controlDb.prepare(
    "SELECT id, project_code, project_name, status FROM projects WHERE id=? AND deleted_at=''"
  ).get(pid);
  if (!project) return res.status(401).json({ error: '项目不存在，请重新登录', code: 'PROJECT_NOT_FOUND' });
  // 项目停用：普通用户拒绝访问；平台管理员放行（用于恢复/管理，避免唯一项目被停用后死锁）。
  if (project.status !== 'active' && !cu.is_platform_admin) {
    return res.status(403).json({ error: '项目已停用', code: 'PROJECT_DISABLED' });
  }

  // ④ 用户必须被分配到该项目（平台管理员不限制）
  if (!cu.is_platform_admin) {
    const belongs = controlDb.prepare(
      "SELECT 1 FROM user_projects WHERE user_id=? AND project_id=?"
    ).get(cu.id, pid);
    if (!belongs) {
      return res.status(403).json({ error: '您无权访问该项目', code: 'NO_PROJECT_ACCESS' });
    }
  }

  // ⑤ 会话校验（按中央库 user_id + project_id，单终端登录）
  const session = getSession(cu.id, pid);
  if (!payload.sid || !session) return res.status(401).json(SESSION_REQUIRED);
  if (session.sid !== payload.sid) return res.status(401).json(SESSION_KICKED);
  // 服务端空闲过期
  const lastSeenMs = Date.parse(String(session.last_seen || '').replace(' ', 'T') + 'Z');
  if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > SESSION_IDLE_HOURS * 3600 * 1000) {
    revokeSession(cu.id, pid, payload.sid);
    return res.status(401).json(SESSION_REQUIRED);
  }

  // ⑥ 进入项目上下文：之后所有 db.prepare / grantsForUser / 修改密码 都落到项目库
  return runWithProject(pid, () => {
    // 项目业务库 users 行（项目库内权限/审计/用户管理使用）
    let bizU = null;
    try {
      bizU = db.prepare('SELECT id, username, name, role, status, must_change_pwd, last_login FROM users WHERE username=? COLLATE NOCASE').get(cu.username);
    } catch (e) {
      // 项目库结构损坏时给出明确错误，不能回退到默认库
      console.error('[auth] 项目业务库用户查询失败:', e.message);
      return res.status(500).json({ error: '项目数据库异常', code: 'PROJECT_DB_ERROR' });
    }
    if (!bizU) {
      // 中央库有该用户、但当前项目库内不存在 → 该项目未为该用户开通业务身份
      return res.status(403).json({ error: '当前项目内未开通该账号', code: 'NO_BUSINESS_USER' });
    }
    if (bizU.status !== 'active') return res.status(403).json({ error: '账号已被停用' });

    // 业务用户对象：id = 项目库 users.id；control_id = 中央库 id
    const u = {
      id: bizU.id,
      control_id: cu.id,
      username: bizU.username,
      name: bizU.name || cu.name || '',
      role: bizU.role || cu.role || 'operator',
      status: bizU.status,
      must_change_pwd: bizU.must_change_pwd ? 1 : 0,
      last_login: bizU.last_login || '',
      is_platform_admin: !!cu.is_platform_admin,
    };

    req.user = u;
    req.user.project = req.project;
    req.sessionSid = payload.sid;
    req.projectId = project.id;
    req.project = { id: project.id, code: project.project_code, name: project.project_name };
    req.isPlatformAdmin = !!cu.is_platform_admin;

    // ⑦ 项目库内解析业务权限（grantsForUser 内部用项目库 user_permissions）
    req.grants = grantsForUser(u);
    req.canViewPrice = canViewPrice(u, req.grants);
    req.canEditPrice = canEditPrice(u, req.grants);

    // ⑧ 强制改密拦截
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

    next();
  });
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
    // control_id 必须暴露给前端：用户管理页「编辑自己时禁止降级/停用」的拦截要靠它比对被编辑行 id
    control_id: u.control_id,
    must_change_pwd: !!u.must_change_pwd, last_login: u.last_login || '',
    is_platform_admin: !!u.is_platform_admin,
    project: u.project || null,
    grants: grants || grantsForUser(u),
  };
}


module.exports = {
  requireAuth,
  requirePerm,
  hasGrant,
  publicUser,
};
