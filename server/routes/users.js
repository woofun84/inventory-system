/**
 * 用户管理
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requirePerm } = require('../middleware/auth');
const { ROLE_PERMISSIONS, actionsOf, grantsOf } = require('../permissions');
const { GRANTABLE_MODULES, normalizeGrants, grantsForUser, writeGrants, invalidateGrantsCache } = require('../services/user-permissions');
const { revokeAllSessions } = require('../services/session');
const loginGuard = require('../services/login-guard');
const audit = require('../services/audit');
const { clientIp } = require('../utils/client-ip');
const controlUsers = require('../services/control-users');
const controlDb = require('../control-db');

const router = express.Router();

// 按项目库 users 行反查中央库 control_users.id（会话/单终端登录按中央库 id 撤销）
function controlIdOf(bizUser) {
  if (!bizUser || !bizUser.username) return null;
  const row = controlDb.prepare('SELECT id FROM control_users WHERE username=? COLLATE NOCASE').get(bizUser.username);
  return row ? row.id : null;
}
function revokeBusinessUserSessions(bizUser) {
  const cid = controlIdOf(bizUser);
  if (cid) revokeAllSessions(cid);
}

// P1-1: 用户管理统一 admin-only（注释=实际行为=安全边界一致）
// requirePerm 仍保留在各路由上作为第一关（确保至少有 users:* 才进得来），
// requireAdmin 作为第二关——最终只有 role === 'admin' 能操作。双层防御。
function requireAdmin(req, res, next) {
  if (req.user.role === 'admin') next();
  else res.status(403).json({ error: '仅管理员可以操作用户管理' });
}

// P1-3: 合法状态白名单。登录逻辑只认 'active'，其他一律视为停用；
// 数据库暂不加 CHECK 约束（SQLite 不能 ALTER COLUMN），入口先拦住。
const VALID_STATUS = new Set(['active', 'disabled']);

// 用户管理的关键动作单独写结构化审计（旧值 → 新值），并跳过通用中间件避免重复。
function userAudit(req, action, detail, target) {
  const u = req.user || {};
  audit.record({
    user_id: u.id || null, username: u.username || '', name: u.name || '', role: u.role || '',
    module: 'users', action, target: target || '', method: req.method,
    path: req.originalUrl.split('?')[0], ip: clientIp(req), status: 200, detail,
  });
  req.skipGenericAudit = true;
}

const USER_COLS = 'id,username,name,role,status,must_change_pwd,last_login,created_at';

// 用户名与姓名的字符白名单。
// 用户名参与登录、唯一索引与审计展示；姓名只用于显示。两者都会出现在前端 innerHTML 里，
// 只要有一处忘了 docEsc 就是存储型 XSS，因此在入口直接拒绝 HTML 元字符与尖括号，
// 让「即使前端漏转义也不会执行脚本」。存量数据不做回填（避免改坏已有账号）。
const USERNAME_RE = /^[A-Za-z0-9_.@-]{1,32}$/;
const DISPLAY_NAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9_.@()（）\-\s]{0,32}$/;

function validateUsername(v) {
  const s = String(v == null ? '' : v).trim();
  if (!USERNAME_RE.test(s)) {
    return '用户名只能包含字母、数字、下划线、点、@ 或连字符，长度 1-32';
  }
  return null;
}

function validateDisplayName(v) {
  const s = String(v == null ? '' : v).trim();
  if (!DISPLAY_NAME_RE.test(s)) {
    return '姓名只能包含中英文、数字、空格与常见分隔符，长度不超过 32';
  }
  return null;
}

function userOut(u) {
  return { ...u, must_change_pwd: !!u.must_change_pwd, grants: grantsForUser(u) };
}

// ==================== 用户管理（仅管理员） ====================
router.get('/api/users', requirePerm('users', 'view'), requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY id`).all();
  // 登录锁定剩余秒数（0 = 未锁定）：列表直接显示「锁定至 HH:mm」，避免再点开详情
  // 计数键统一小写（Admin 与 admin 是同一份计数），取用时同步规范化
  const locks = loginGuard.lockRemainMap();
  // 多租户：给每个用户挂上所属项目（按用户名映射中央库用户 id）
  const controlDb = require('../control-db');
  const userProjectsMap = {};
  for (const u of rows) {
    const cu = controlDb.prepare('SELECT id FROM control_users WHERE username=? COLLATE NOCASE').get(u.username);
    userProjectsMap[u.id] = cu ? controlUsers.getUserProjects(cu.id) : [];
  }
  res.json(rows.map(u => ({
    ...userOut(u),
    lock_remain: locks.get(loginGuard.normUser(u.username)) || 0,
    projects: userProjectsMap[u.id] || [],
  })));
});

// 解除登录锁定：清空失败计数与 locked_until，不动密码与会话
router.post('/api/users/:id/unlock', requirePerm('users', 'edit'), requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  loginGuard.clear(u.username);
  userAudit(req, 'unlock', { key: 'audit_detail_unlock', params: { target: u.username } }, u.username);
  res.json({ success: true });
});

// 权限矩阵元数据：模块/动作全集 + 四个角色的默认值（用户管理页勾选面板用）
router.get('/api/permissions/catalog', requirePerm('users', 'view'), requireAdmin, (req, res) => {
  res.json({
    modules: GRANTABLE_MODULES.map(key => ({ key, actions: actionsOf(key) })),
    roles: Object.fromEntries(Object.keys(ROLE_PERMISSIONS).map(r => [r, grantsOf(r)])),
  });
});

router.post('/api/users', requirePerm('users', 'create'), requireAdmin, async (req, res) => {
  const actorIsAdmin = req.user.role === 'admin';
  const { username, password, name, role, permissions } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请填写用户名和密码' });
  const unErr = validateUsername(username);
  if (unErr) return res.status(400).json({ error: unErr, code: 'INVALID_USERNAME' });
  const nameErr = validateDisplayName(name);
  if (nameErr) return res.status(400).json({ error: nameErr, code: 'INVALID_NAME' });
  if (String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  if (!ROLE_PERMISSIONS[role]) return res.status(400).json({ error: '无效的角色' });
  // P0-2: 非管理员不能创建 admin
  if (!actorIsAdmin && role === 'admin') {
    return res.status(403).json({ error: '只有管理员可以创建管理员账号' });
  }
  try {
    const dup = db.prepare('SELECT id FROM users WHERE username=? COLLATE NOCASE').get(String(username).trim());
    if (dup) return res.status(400).json({ error: '用户名已存在' });
    // 哈希放在事务外：bcrypt 是异步的，better-sqlite3 的事务回调必须保持同步
    const pwdHash = await bcrypt.hash(String(password), 10);
    const id = db.transaction(() => {
      const info = db.prepare(`INSERT INTO users (username,password_hash,name,role) VALUES (?,?,?,?)`)
        .run(String(username).trim(), pwdHash, String(name || '').trim(), role);
      // 管理员恒定全量；其他角色默认按角色矩阵初始化，页面显式提交时以提交值为准
      const grants = role === 'admin' ? grantsOf('admin')
        : (permissions !== undefined ? normalizeGrants(permissions, { adminAllowed: actorIsAdmin }) : grantsOf(role));
      writeGrants(info.lastInsertRowid, grants);
      return info.lastInsertRowid;
    })();
    const u = db.prepare(`SELECT ${USER_COLS} FROM users WHERE id=?`).get(id);
    userAudit(req, 'create', { key: 'audit_detail_user_create', params: { target: u.username, role: u.role } }, u.username);
    // 同步到中央库 control_users（多租户登录身份来源）
    const fullUser = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    controlUsers.syncUser(fullUser);
    res.json(userOut(u));
  } catch (e) {
    console.error('[users] create failed:', e);
    res.status(400).json({ error: '创建用户失败，请稍后重试' });
  }
});

router.put('/api/users/:id', requirePerm('users', 'edit'), requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { name, role, status, password, permissions } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: '用户不存在' });

  // P1-3: status 白名单校验（active / disabled）
  if (status !== undefined && status !== u.status && !VALID_STATUS.has(status)) {
    return res.status(400).json({ error: '用户状态只能为 active 或 disabled' });
  }

  if (name !== undefined) {
    const nameErr = validateDisplayName(name);
    if (nameErr) return res.status(400).json({ error: nameErr, code: 'INVALID_NAME' });
  }
  if (role && !ROLE_PERMISSIONS[role]) return res.status(400).json({ error: '无效的角色' });
  if (password && String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  try {
    // 防止把最后一个管理员降级或停用
    if (u.role === 'admin' && (role && role !== 'admin' || status === 'disabled')) {
      const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active'").get().c;
      if (admins <= 1) return res.status(400).json({ error: '系统至少需要保留一个启用的管理员' });
    }
    const roleChanged = !!role && role !== u.role;
    const effectiveRole = role || u.role;
    const before = { name: u.name, role: u.role, status: u.status, grants: grantsForUser(u) };
    // 哈希放在事务外：bcrypt 是异步的，better-sqlite3 的事务回调必须保持同步
    const pwdHash = password ? await bcrypt.hash(String(password), 10) : '';
    db.transaction(() => {
      if (name !== undefined) db.prepare('UPDATE users SET name=? WHERE id=?').run(String(name).trim(), id);
      if (role) db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id);
      if (status) db.prepare('UPDATE users SET status=? WHERE id=?').run(status, id);
      if (password) {
        // 管理员在用户管理页重置「自己」的密码：视为本人主动改密，
        // 不强制二次改密、也不撤销会话——单终端模型下当前 token 就是当前会话，
        // 撤销会把自己直接踢下线。重置「他人」仍撤销全部会话强制重新登录。
        const isSelf = Number(id) === Number(req.user.id);
        db.prepare('UPDATE users SET password_hash=?, must_change_pwd=? WHERE id=?')
          .run(pwdHash, isSelf ? 0 : 1, id);
        if (!isSelf) revokeBusinessUserSessions(u);
        // 重置密码意味着「帮用户恢复访问」，锁定一并解除，否则用户改完密码仍然进不来
        loginGuard.clear(u.username);
      }
      if (status === 'disabled') {
        // 停用账号同时撤销会话，避免停用后旧 token 仍可用
        revokeBusinessUserSessions(u);
      }
      if (effectiveRole === 'admin') {
        // 管理员恒定全量：不落库也无妨，但顺手重置，避免以后降级时残留旧授权
        if (roleChanged) writeGrants(id, grantsOf('admin'));
      } else if (permissions !== undefined) {
        writeGrants(id, normalizeGrants(permissions, { adminAllowed: true }));
      } else if (roleChanged) {
        // 角色变更未显式提交权限时，按新角色默认值重置，避免保留旧角色的权限
        writeGrants(id, grantsOf(effectiveRole));
      }
    })();

    // P2-1: 权限变更后立即让目标账号重新登录，防止其它进程的授权缓存或旧会话
    // 继续持有已被收回的高风险权限。触发条件按「收缩」判定：
    //   - 角色降权；或
    //   - 授权表里任何一项动作被移除（直接取消 settings:ops / audit:delete / price:edit 也算）。
    // 单纯新增权限只清缓存，让新权限立即生效，不影响在线会话。
    const roleDowngraded = roleChanged && (effectiveRole === 'viewer' || effectiveRole === 'operator' || effectiveRole === 'manager');
    invalidateGrantsCache(id);
    const out = db.prepare(`SELECT ${USER_COLS} FROM users WHERE id=?`).get(id);
    const afterGrants = grantsForUser(out);
    const grantsShrunk = Object.keys(before.grants).some(m => {
      const prev = before.grants[m] || [];
      const next = afterGrants[m] || [];
      return prev.some(a => !next.includes(a));
    });
    if (roleDowngraded || grantsShrunk) {
      revokeBusinessUserSessions(out);
    }
    // 逐项写「旧值 → 新值」：角色、状态、权限、密码（只记是否被重置，绝不记值）
    if (roleChanged) userAudit(req, 'role-change', { key: 'audit_detail_user_role', params: { target: u.username, old: u.role, new: effectiveRole } }, u.username);
    if (status && status !== before.status) userAudit(req, 'status-change', { key: 'audit_detail_user_status', params: { target: u.username, old: before.status, new: status } }, u.username);
    if (password) userAudit(req, 'password-reset', { key: 'audit_detail_user_pwd_reset', params: { target: u.username } }, u.username);
    if (JSON.stringify(before.grants) !== JSON.stringify(afterGrants)) {
      const changed = [];
      Object.keys({ ...before.grants, ...afterGrants }).forEach(m => {
        const a = (before.grants[m] || []).join(',');
        const b = (afterGrants[m] || []).join(',');
        if (a !== b) changed.push(m + ': ' + (a || '—') + ' → ' + (b || '—'));
      });
      userAudit(req, 'permission-change', { key: 'audit_detail_user_perms', params: { target: u.username, changes: changed.join('；') || '—' } }, u.username);
    }
    if (!req.skipGenericAudit) {
      userAudit(req, 'update', { key: 'audit_detail_user_update', params: { target: u.username, name: out.name } }, u.username);
    }
    res.json(userOut(out));
  } catch (e) {
    console.error('[users] update failed:', e);
    res.status(400).json({ error: '保存用户失败，请稍后重试' });
  }
});

router.delete('/api/users/:id', requirePerm('users', 'delete'), requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: '不能删除当前登录的账号' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  // 保护最后一个启用管理员（admin 自己也不能删）
  if (u.role === 'admin') {
    const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND status='active'").get().c;
    if (admins <= 1) return res.status(400).json({ error: '系统至少需要保留一个启用的管理员' });
  }
  db.prepare('DELETE FROM users WHERE id=?').run(id);
  // 授权行随用户级联删除，读缓存里的旧授权要一并清掉
  invalidateGrantsCache(id);
  revokeBusinessUserSessions(u);
  userAudit(req, 'delete', { key: 'audit_detail_user_delete', params: { target: u.username, role: u.role } }, u.username);
  res.json({ success: true });
});



module.exports = router;
