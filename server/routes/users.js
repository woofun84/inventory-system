/**
 * 用户管理（全局用户管理，仅平台管理员）
 *
 * 多租户职责划分（见 docs/cross-project-user-management-fix-plan.md）：
 *   - 用户「是谁」（用户名/密码/姓名/状态/平台管理员标记）→ 中央库 control_users（全局唯一）
 *   - 用户「属于哪些项目」→ 中央库 user_projects（全局唯一）
 *   - 用户「在项目里的角色和权限」→ 项目库 users / user_permissions（项目隔离）
 *
 * 本路由只操作中央库全局用户身份；项目内角色权限仍在当前项目业务库内修改。
 * 旧版按当前项目库 users 列表展示全局用户的做法已废弃——那会让新项目只能看到本项目库的用户。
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
const platformLog = require('../services/platform-log');
const { runWithProject } = require('../services/project-context');
const { requirePlatformAdmin } = require('../middleware/platform-admin');

const router = express.Router();

// P1-1: 用户管理统一 admin-only（注释=实际行为=安全边界一致）
// requirePerm 仍保留在各路由上作为第一关（确保至少有 users:* 才进得来），
// requireAdmin 作为第二关——最终只有 role === 'admin' 能操作。双层防御。
// 多租户下再加第三关：平台管理员才允许全局用户管理（身份/项目归属跨项目）。
function requireAdmin(req, res, next) {
  if (req.user.role === 'admin') next();
  else res.status(403).json({ error: '仅管理员可以操作用户管理' });
}

// requirePlatformAdmin 已统一收敛到 server/middleware/platform-admin.js（含 status='active' 校验）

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

// 中央用户 → 前端列表行。password_hash 绝不外泄。
function controlUserOut(cu) {
  return {
    id: cu.id,
    control_id: cu.id,
    username: cu.username,
    name: cu.name || '',
    role: cu.role || 'operator',
    status: cu.status || 'active',
    must_change_pwd: !!cu.must_change_pwd,
    is_platform_admin: !!cu.is_platform_admin,
    last_login: cu.last_login || '',
    created_at: cu.created_at || '',
    projects: cu.projects || [],
  };
}

// ==================== 全局用户列表（仅平台管理员） ====================
router.get('/api/users', requirePerm('users', 'view'), requireAdmin, requirePlatformAdmin, (req, res) => {
  const users = controlUsers.listAllControlUsers();
  // 登录锁定剩余秒数（0 = 未锁定）：列表直接显示「锁定至 HH:mm」，避免再点开详情
  // 计数键统一小写（Admin 与 admin 是同一份计数），取用时同步规范化
  const locks = loginGuard.lockRemainMap();
  res.json(users.map(u => ({
    ...controlUserOut(u),
    lock_remain: locks.get(loginGuard.normUser(u.username)) || 0,
  })));
});

// 解除登录锁定：清空失败计数与 locked_until，不动密码与会话
router.post('/api/users/:id/unlock', requirePerm('users', 'edit'), requireAdmin, requirePlatformAdmin, (req, res) => {
  // 路由内部已手写 userAudit('unlock') + platformLog.record，跳过通用审计中间件兜底避免重复
  req.skipGenericAudit = true;
  const id = Number(req.params.id);
  const u = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  loginGuard.clear(u.username);
  userAudit(req, 'unlock', { key: 'audit_detail_unlock', params: { target: u.username } }, u.username);
  // 解除的是全局登录保护状态，属于平台安全事件，写平台 security 日志
  platformLog.record({
    actor: (req.user || {}).username || 'system', category: 'security', action: 'user-login-unlocked',
    targetType: 'control-user', targetId: String(id), target: u.username, projectId: req.projectId,
    status: 'success', ip: (req.ip || '').replace('::ffff:', ''),
    detail: { cleared_lock: true },
  });
  res.json({ success: true });
});

// 权限矩阵元数据：模块/动作全集 + 四个角色的默认值（用户管理页勾选面板用）
router.get('/api/permissions/catalog', requirePerm('users', 'view'), requireAdmin, requirePlatformAdmin, (req, res) => {
  res.json({
    modules: GRANTABLE_MODULES.map(key => ({ key, actions: actionsOf(key) })),
    roles: Object.fromEntries(Object.keys(ROLE_PERMISSIONS).map(r => [r, grantsOf(r)])),
  });
});

// 全局创建用户：先写中央库 control_users，再为已分配项目初始化业务身份。
// body: { username, password, name, role, status, project_ids, default_project_id, permissions }
router.post('/api/users', requirePerm('users', 'create'), requireAdmin, requirePlatformAdmin, async (req, res) => {
  // 路由内部已手写 userAudit('create') + platformLog.record，跳过通用审计中间件兜底避免重复
  req.skipGenericAudit = true;
  const actorIsPlatformAdmin = req.isPlatformAdmin;
  const { username, password, name, role, status, project_ids, default_project_id, permissions } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请填写用户名和密码' });
  const unErr = validateUsername(username);
  if (unErr) return res.status(400).json({ error: unErr, code: 'INVALID_USERNAME' });
  const nameErr = validateDisplayName(name);
  if (nameErr) return res.status(400).json({ error: nameErr, code: 'INVALID_NAME' });
  if (String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  if (!ROLE_PERMISSIONS[role]) return res.status(400).json({ error: '无效的角色' });
  if (status !== undefined && !VALID_STATUS.has(status)) {
    return res.status(400).json({ error: '用户状态只能为 active 或 disabled' });
  }
  // P0-2: 非平台管理员不能创建 admin
  if (!actorIsPlatformAdmin && role === 'admin') {
    return res.status(403).json({ error: '只有平台管理员可以创建管理员账号' });
  }
  try {
    const uname = String(username).trim();
    const dup = controlDb.prepare('SELECT id FROM control_users WHERE username=? COLLATE NOCASE').get(uname);
    if (dup) return res.status(400).json({ error: '用户名已存在' });

    // 哈希放在事务外：bcrypt 是异步的，better-sqlite3 的事务回调必须保持同步
    const pwdHash = await bcrypt.hash(String(password), 10);
    // 平台管理员标记：只允许平台管理员本人在创建时指定；默认跟随「是否创建 admin 角色」
    const isPlatformAdmin = actorIsPlatformAdmin ? (role === 'admin' ? 1 : 0) : 0;

    const info = controlDb.transaction(() => controlDb.prepare(`
      INSERT INTO control_users (username, password_hash, name, role, status, must_change_pwd, is_platform_admin)
      VALUES (?,?,?,?,?,?,?)`).run(uname, pwdHash, String(name || '').trim(), role,
      status || 'active', 1, isPlatformAdmin))();

    const cid = info.lastInsertRowid;

    // 分配项目（覆盖式）；未传 project_ids 时不分配任何项目
    const pidList = Array.isArray(project_ids) ? project_ids.map(p => Number(p)).filter(Boolean) : [];
    if (pidList.length) {
      controlUsers.assignProjects(cid, pidList, default_project_id || pidList[0]);
    }

    // 为已分配项目初始化业务身份（密码/姓名/状态按中央库同步）；
    // 项目内 role 与权限：新建时按传入 role/权限在每个分配项目里初始化
    const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(cid);
    for (const p of controlUsers.getUserProjects(cid)) {
      try {
        // 强制进入目标项目上下文建业务身份 + 写权限，不能复用当前项目（demo）的 db
        controlUsers.ensureBusinessUserInProject(cu, p.id);
        runWithProject(p.id, () => {
          const biz = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(cu.username);
          if (biz && biz.role !== 'admin') {
            const grants = permissions !== undefined
              ? normalizeGrants(permissions, { adminAllowed: actorIsPlatformAdmin })
              : grantsOf(role);
            writeGrants(biz.id, grants);
          }
        });
      } catch (e) {
        console.error(`[users] 项目 ${p.project_code} 业务身份初始化失败:`, e.message);
      }
    }

    userAudit(req, 'create', { key: 'audit_detail_user_create', params: { target: cu.username, role: cu.role } }, cu.username);
    platformLog.record({
      actor: (req.user && req.user.username) || 'system',
      category: 'platform-user', action: 'user-created',
      target: cu.username, targetType: 'control-user', targetId: String(cid),
      detail: { role: cu.role },
      description: `创建用户 ${cu.username}（role=${cu.role}）`,
    });
    const out = controlUserOut({ ...cu, projects: controlUsers.getUserProjects(cid) });
    res.json(out);
  } catch (e) {
    console.error('[users] create failed:', e);
    res.status(400).json({ error: '创建用户失败，请稍后重试' });
  }
});

// 修改全局用户：name/status/password/must_change_pwd 写中央库；
// role/permissions 作用于「当前项目」业务身份（项目隔离，不同项目角色可以不同）。
// 全局 role 字段仅作登录镜像默认值，项目内业务角色以项目库 users.role 为准。
router.put('/api/users/:id', requirePerm('users', 'edit'), requireAdmin, requirePlatformAdmin, async (req, res) => {
  // 本接口是混合事件（中央身份变更 + 项目内权限变更），路由内部已逐项手写精确审计：
  //   - 项目内 role/permissions 变更 → userAudit 写项目系统日志
  //   - 中央库 name/status/password 变更 → 同步 platformLog.record 写平台日志
  // 通用审计中间件的兜底 update 会造成项目系统日志重复，这里显式跳过。
  req.skipGenericAudit = true;
  const id = Number(req.params.id);
  const { name, status, password, role, permissions } = req.body || {};
  const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(id);
  if (!cu) return res.status(404).json({ error: '用户不存在' });

  // P1-3: status 白名单校验（active / disabled）
  if (status !== undefined && status !== cu.status && !VALID_STATUS.has(status)) {
    return res.status(400).json({ error: '用户状态只能为 active 或 disabled' });
  }

  if (name !== undefined) {
    const nameErr = validateDisplayName(name);
    if (nameErr) return res.status(400).json({ error: nameErr, code: 'INVALID_NAME' });
  }
  if (role && !ROLE_PERMISSIONS[role]) return res.status(400).json({ error: '无效的角色' });
  if (password && String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });

  // 当前项目业务身份（项目内 role/权限的修改对象）
  let biz = null;
  try {
    biz = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(cu.username);
  } catch (e) {
    console.error('[users] 当前项目业务库用户查询失败:', e.message);
  }

  // 防止把最后一个平台管理员降级为停用（平台管理员是全局账号，保护按中央库判断）
  if (cu.is_platform_admin && status === 'disabled') {
    const admins = controlDb.prepare("SELECT COUNT(*) c FROM control_users WHERE is_platform_admin=1 AND status='active'").get().c;
    if (admins <= 1) return res.status(400).json({ error: '系统至少需要保留一个启用的平台管理员' });
  }
  // 防止把当前登录的自己停用（与前端拦截一致）
  if (Number(id) === Number(req.user.control_id) && status === 'disabled') {
    return res.status(400).json({ error: '不能停用当前登录的账号' });
  }

  try {
    const roleChanged = !!role && biz && role !== biz.role;
    const effectiveRole = role || (biz && biz.role) || cu.role || 'operator';
    const before = {
      name: cu.name, status: cu.status,
      role: biz ? biz.role : cu.role,
      grants: biz ? grantsForUser(biz) : {},
    };

    // 哈希放在事务外：bcrypt 是异步的，better-sqlite3 的事务回调必须保持同步
    const pwdHash = password ? await bcrypt.hash(String(password), 10) : '';

    // ===== ① 中央库全局字段 =====
    controlDb.transaction(() => {
      if (name !== undefined) controlDb.prepare('UPDATE control_users SET name=? WHERE id=?').run(String(name).trim(), id);
      if (status) controlDb.prepare('UPDATE control_users SET status=? WHERE id=?').run(status, id);
      if (password) {
        // 管理员在用户管理页重置「自己」的密码：视为本人主动改密，
        // 不强制二次改密、也不撤销会话——单终端模型下当前 token 就是当前会话，
        // 撤销会把自己直接踢下线。重置「他人」仍撤销全部会话强制重新登录。
        const isSelf = Number(id) === Number(req.user.control_id);
        controlDb.prepare('UPDATE control_users SET password_hash=?, must_change_pwd=? WHERE id=?')
          .run(pwdHash, isSelf ? 0 : 1, id);
        if (!isSelf) revokeAllSessions(id);
        // 重置密码意味着「帮用户恢复访问」，锁定一并解除，否则用户改完密码仍然进不来
        loginGuard.clear(cu.username);
      }
      if (status === 'disabled') {
        // 停用账号同时撤销会话，避免停用后旧 token 仍可用
        revokeAllSessions(id);
      }
    })();

    // ===== ② 当前项目业务身份（role / permissions） =====
    if (biz) {
      db.transaction(() => {
        if (role) db.prepare('UPDATE users SET role=? WHERE id=?').run(role, biz.id);
        if (effectiveRole === 'admin') {
          // 管理员恒定全量：不落库也无妨，但顺手重置，避免以后降级时残留旧授权
          if (roleChanged) writeGrants(biz.id, grantsOf('admin'));
        } else if (permissions !== undefined) {
          writeGrants(biz.id, normalizeGrants(permissions, { adminAllowed: true }));
        } else if (roleChanged) {
          // 角色变更未显式提交权限时，按新角色默认值重置，避免保留旧角色的权限
          writeGrants(biz.id, grantsOf(effectiveRole));
        }
      })();
    }

    // P2-1: 权限变更后立即让目标账号重新登录，防止其它进程的授权缓存或旧会话
    // 继续持有已被收回的高风险权限。触发条件按「收缩」判定：
    //   - 角色降权；或
    //   - 授权表里任何一项动作被移除（直接取消 settings:ops / audit:delete / price:edit 也算）。
    // 单纯新增权限只清缓存，让新权限立即生效，不影响在线会话。
    const roleDowngraded = roleChanged && (effectiveRole === 'viewer' || effectiveRole === 'operator' || effectiveRole === 'manager');
    invalidateGrantsCache(biz ? biz.id : undefined);
    const afterCu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(id);
    const afterBiz = biz
      ? db.prepare('SELECT * FROM users WHERE id=?').get(biz.id)
      : null;
    const afterGrants = afterBiz ? grantsForUser(afterBiz) : {};
    const grantsShrunk = Object.keys(before.grants).some(m => {
      const prev = before.grants[m] || [];
      const next = afterGrants[m] || [];
      return prev.some(a => !next.includes(a));
    });
    if (roleDowngraded || grantsShrunk) {
      revokeAllSessions(id);
    }

    // 逐项写「旧值 → 新值」：角色、状态、权限、密码（只记是否被重置，绝不记值）
    // 日志边界（见 docs/project-system-and-platform-log-separation-plan.md 5.3）：
    //  - 项目库 users.role / user_permissions 变更 → 只写项目库 audit_logs（系统日志）
    //  - 中央库 control_users 的 name/status/password 变更 → 同时写平台日志 platform_logs
    if (roleChanged && afterBiz) {
      userAudit(req, 'role-change', { key: 'audit_detail_user_role', params: { target: cu.username, old: before.role, new: afterBiz.role } }, cu.username);
    }
    if (status && status !== before.status) {
      userAudit(req, 'status-change', { key: 'audit_detail_user_status', params: { target: cu.username, old: before.status, new: status } }, cu.username);
      platformLog.record({
        actor: (req.user && req.user.username) || 'system',
        category: 'platform-user', action: 'user-status-changed', target: cu.username,
        targetType: 'control-user', targetId: String(id),
        detail: { old: before.status, new: status },
        description: `${cu.username}: ${before.status} → ${status}`,
      });
    }
    if (password) {
      userAudit(req, 'password-reset', { key: 'audit_detail_user_pwd_reset', params: { target: cu.username } }, cu.username);
      platformLog.record({
        actor: (req.user && req.user.username) || 'system',
        category: 'platform-user', action: 'user-password-reset', target: cu.username,
        targetType: 'control-user', targetId: String(id),
        description: `重置 ${cu.username} 的登录密码`,
      });
    }
    if (JSON.stringify(before.grants) !== JSON.stringify(afterGrants)) {
      const changed = [];
      Object.keys({ ...before.grants, ...afterGrants }).forEach(m => {
        const a = (before.grants[m] || []).join(',');
        const b = (afterGrants[m] || []).join(',');
        if (a !== b) changed.push(m + ': ' + (a || '—') + ' → ' + (b || '—'));
      });
      userAudit(req, 'permission-change', { key: 'audit_detail_user_perms', params: { target: cu.username, changes: changed.join('；') || '—' } }, cu.username);
    }
    if (!req.skipGenericAudit) {
      userAudit(req, 'update', { key: 'audit_detail_user_update', params: { target: cu.username, name: (afterCu && afterCu.name) || '' } }, cu.username);
      // 改名写的是中央库 control_users.name，需同步平台日志
      platformLog.record({
        actor: (req.user && req.user.username) || 'system',
        category: 'platform-user', action: 'user-updated', target: cu.username,
        targetType: 'control-user', targetId: String(id),
        detail: { name: (afterCu && afterCu.name) || '' },
        description: `更新 ${cu.username} 的资料`,
      });
    }

    const out = controlUserOut({ ...afterCu, projects: controlUsers.getUserProjects(id) });
    // 当前项目内的 role / grants 一并返回，前端权限矩阵回显
    if (afterBiz) {
      out.business_role = afterBiz.role;
      out.grants = afterGrants;
    }
    res.json(out);
  } catch (e) {
    console.error('[users] update failed:', e);
    res.status(400).json({ error: '保存用户失败，请稍后重试' });
  }
});

// 删除全局用户：中央库 control_users + user_projects 一并删除（外键级联）。
// 项目业务身份不主动清理——项目库 users 行由项目自己的「清空/重置」维护，
// 避免跨项目批量删除破坏项目内审计/单据的 created_by 引用。
router.delete('/api/users/:id', requirePerm('users', 'delete'), requireAdmin, requirePlatformAdmin, (req, res) => {
  // 路由内部已手写 userAudit('delete') + platformLog.record，跳过通用审计中间件兜底避免重复
  req.skipGenericAudit = true;
  const id = Number(req.params.id);
  if (id === req.user.control_id) return res.status(400).json({ error: '不能删除当前登录的账号' });
  const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(id);
  if (!cu) return res.status(404).json({ error: '用户不存在' });
  // 保护最后一个启用平台管理员（平台管理员自己也不能删）
  if (cu.is_platform_admin) {
    const admins = controlDb.prepare("SELECT COUNT(*) c FROM control_users WHERE is_platform_admin=1 AND status='active'").get().c;
    if (admins <= 1) return res.status(400).json({ error: '系统至少需要保留一个启用的平台管理员' });
  }
  controlDb.prepare('DELETE FROM control_users WHERE id=?').run(id);
  // 会话与授权缓存一并清理
  revokeAllSessions(id);
  invalidateGrantsCache();
  userAudit(req, 'delete', { key: 'audit_detail_user_delete', params: { target: cu.username, role: cu.role || '' } }, cu.username);
  platformLog.record({
    actor: (req.user && req.user.username) || 'system',
    category: 'platform-user', action: 'user-deleted', target: cu.username,
    targetType: 'control-user', targetId: String(id),
    description: `删除用户 ${cu.username}`,
  });
  res.json({ success: true });
});

module.exports = router;
