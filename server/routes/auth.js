/**
 * 认证接口
 *
 * 多租户登录流程（P0-02 修复后）：
 *  ① 校验项目存在且启用
 *  ② 中央库 control_users 查登录身份（密码以中央库为准）
 *  ③ 项目归属校验（user_projects）
 *  ④ 进入 runWithProject(pid)：在项目业务库 users 中查/镜像业务身份
 *  ⑤ 签发会话（control_user_id）与 JWT（control_user_id + project_id）
 *
 * 关键约束：
 *  - 密码校验只用中央库 control_users.password_hash；
 *  - 项目业务库 users 只承担「项目内业务身份/权限」，首次登录时按需镜像；
 *  - JWT 不再带业务库 users.id（避免跨库自增 ID 错配）。
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const controlDb = require('../control-db');
const { JWT_SECRET, JWT_EXPIRES } = require('../config');
const { publicUser } = require('../middleware/auth');
const { issueSession, getSession, touchSession, revokeSession, rotateSession } = require('../services/session');
const loginGuard = require('../services/login-guard');
const audit = require('../services/audit');
const { clientIp } = require('../utils/client-ip');
const controlUsers = require('../services/control-users');
const { runWithProject } = require('../services/project-context');
const projectHistory = require('../services/project-history');
const platformLog = require('../services/platform-log');

const router = express.Router();

function authAudit(req, action, detail, status, target) {
  audit.record({
    user_id: (req.user || {}).id || null,
    username: (req.user || {}).username || String((req.body || {}).username || ''),
    name: (req.user || {}).name || '', role: (req.user || {}).role || '',
    module: 'auth', action, target: target || '', method: req.method,
    path: req.originalUrl.split('?')[0], ip: clientIp(req), status,
    detail,
  });
  req.skipGenericAudit = true;
}

// 平台级认证事件（无项目上下文时使用）：写入中央库 platform_logs。
// 与 authAudit 的区别：后者写当前项目库 audit_logs（系统日志），本函数只写平台日志。
const AUTH_FAIL_DESC = {
  'project-not-found': '项目不存在',
  'no-project-id': '未选择项目',
  'project-disabled': '项目已停用',
  'wrong-password': '原密码不正确',
};
function platformAuthAudit(req, action, status, target, reason, projectId) {
  const reasonText = AUTH_FAIL_DESC[reason] || reason || '未知原因';
  const desc = `登录失败：${target || '匿名'}（${reasonText}）`;
  platformLog.record({
    actor: String(target || (req.body || {}).username || 'anonymous'),
    category: 'auth',
    action,
    target: String(target || ''),
    status: status >= 400 ? 'failed' : 'success',
    ip: clientIp(req),
    projectId: projectId || undefined,
    detail: { reason },
    description: desc,
  });
  req.skipGenericAudit = true;
}

// 把「还要等多少秒」说成人话；前端会用 retryAfter 自己算倒计时，这里主要给接口调用方看
function waitText(sec) {
  const s = Math.max(1, Math.round(sec));
  if (s >= 3600) return Math.round(s / 3600) + ' 小时';
  if (s >= 60) return Math.ceil(s / 60) + ' 分钟';
  return s + ' 秒';
}

// 进入项目上下文后：在项目业务库内为中央用户建立/对齐业务身份。
// - 已存在：直接返回，更新 last_login
// - 不存在：按中央库镜像一份（首次登录到该项目时自动开通业务身份）
// 字段唯一来源约定（P2-01 修复，见审查报告 5.1）：
//   密码 / must_change_pwd / status → 中央库 control_users（登录时同步到项目库）
//   name → 中央库 control_users（用户改名时全项目统一）
//   role / 细粒度权限 → 项目库 users / user_permissions（项目独立，不同步）
function ensureBusinessUser(cu) {
  let biz = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(cu.username);
  if (!biz) {
    const info = db.prepare(
      'INSERT INTO users (username, password_hash, name, role, status, must_change_pwd) VALUES (?,?,?,?,?,?)'
    ).run(cu.username, cu.password_hash, cu.name || '', cu.role || 'operator', cu.status || 'active', cu.must_change_pwd ? 1 : 0);
    biz = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  } else {
    // 已存在：从中央库同步非业务字段（密码 / must_change_pwd / status / name），
    // 解决跨项目改密后其他项目 must_change_pwd 残留旧值的问题。
    db.prepare(`UPDATE users SET
      password_hash=?,
      name=?,
      status=?,
      must_change_pwd=?,
      last_login=datetime('now')
      WHERE id=?`).run(
      cu.password_hash,
      cu.name || biz.name || '',
      cu.status || 'active',
      cu.must_change_pwd ? 1 : 0,
      biz.id
    );
    biz = db.prepare('SELECT * FROM users WHERE id=?').get(biz.id);
  }
  return biz;
}

router.post('/api/auth/login', async (req, res) => {
  const { username, password, project_id } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请输入用户名和密码' });

  const pid = Number(project_id);
  if (!pid) {
    platformAuthAudit(req, 'login-failed', 400, username, 'no-project-id');
    return res.status(400).json({ error: '请选择项目', code: 'PROJECT_REQUIRED' });
  }
  const project = controlDb.prepare(
    "SELECT id, project_code, project_name, status FROM projects WHERE id=? AND deleted_at=''"
  ).get(pid);
  if (!project) {
    platformAuthAudit(req, 'login-failed', 400, username, 'project-not-found', pid);
    return res.status(400).json({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
  }
  // 项目停用：普通用户拒绝登录；平台管理员允许登录（用于恢复/管理，避免唯一项目被停用后死锁）。
  // 必须先查中央库用户身份（不依赖项目上下文），再按身份决定是否放行。
  const cu = controlDb.prepare(
    'SELECT id, username, is_platform_admin, status FROM control_users WHERE username=? COLLATE NOCASE'
  ).get(String(username).trim());
  if (project.status !== 'active') {
    if (!cu || !cu.is_platform_admin) {
      platformAuthAudit(req, 'login-failed', 403, username, 'project-disabled', pid);
      return res.status(403).json({ error: '项目已停用', code: 'PROJECT_DISABLED' });
    }
  }

  const name = String(username).trim();
  const ip = clientIp(req);
  // 锁定检查、密码校验、业务身份对齐、审计留痕都需要查项目业务库（login_attempts / users / audit_logs），
  // 因此整个登录流程在项目上下文内执行。
  try {
    await runWithProject(pid, async () => {
    // ① 锁定检查必须早于 bcrypt：锁定期内不跑哈希，避免被锁账号变成 CPU 放大器
    const lock = loginGuard.lockState(name);
    if (lock.locked) {
      authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: name, reason: 'locked', wait: waitText(lock.retryAfter) } }, 429, name);
      // 全局登录锁定是平台安全事件，平台管理员需能从平台日志看到
      platformLog.record({
        actor: name, category: 'security', action: 'user-login-locked',
        target: name, targetType: 'control-user', projectId: pid,
        status: 'denied', ip,
        detail: { scope: 'account', reason: 'locked', retry_after: lock.retryAfter },
      });
      res.set('Retry-After', String(lock.retryAfter));
      return res.status(429).json({ error: `账号已锁定，请 ${waitText(lock.retryAfter)}后重试`, locked: true, scope: 'account', retryAfter: lock.retryAfter });
    }
    const ipLock = loginGuard.ipState(ip);
    if (ipLock.blocked) {
      authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: name, reason: 'ip', wait: waitText(ipLock.retryAfter) } }, 429, name);
      platformLog.record({
        actor: name, category: 'security', action: 'user-login-locked',
        target: name, targetType: 'control-user', projectId: pid,
        status: 'denied', ip,
        detail: { scope: 'ip', reason: 'ip-blocked', retry_after: ipLock.retryAfter },
      });
      res.set('Retry-After', String(ipLock.retryAfter));
      return res.status(429).json({ error: `尝试过于频繁，请 ${waitText(ipLock.retryAfter)}后重试`, locked: true, scope: 'ip', retryAfter: ipLock.retryAfter });
    }

    // ② 中央库 control_users 是登录身份唯一来源（多租户）
    const cu = controlUsers.getControlUserByUsername(name);
    if (!cu) {
      loginGuard.noteIpFailure(ip);
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: name, reason: 'not-found' } }, 401, name);
      return res.status(401).json({ error: '用户名或密码错误' });
    }

    // ③ 项目归属校验：普通用户只能登录被分配的项目；平台管理员不限制
    if (!cu.is_platform_admin && !controlUsers.userBelongsToProject(cu.id, pid)) {
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: cu.username, reason: 'no-project-access' } }, 403, cu.username);
      return res.status(403).json({ error: '您无权访问该项目', code: 'NO_PROJECT_ACCESS' });
    }

    // ④ 异步比较密码（bcrypt 刻意慢哈希）
    if (!(await bcrypt.compare(String(password), cu.password_hash))) {
      loginGuard.noteIpFailure(ip);
      const r = loginGuard.registerFailure(name);
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: cu.username, reason: 'bad-password' } }, 401, cu.username);
      if (r.locked) {
        authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: cu.username, reason: 'bad-password', wait: waitText(r.retryAfter) } }, 429, cu.username);
        platformLog.record({
          actor: cu.username, actorControlUserId: cu.id, category: 'security', action: 'user-login-locked',
          target: cu.username, targetType: 'control-user', targetId: String(cu.id), projectId: pid,
          status: 'denied', ip,
          detail: { scope: 'account', reason: 'bad-password', retry_after: r.retryAfter },
        });
        res.set('Retry-After', String(r.retryAfter));
        return res.status(429).json({ error: `密码错误，账号已锁定 ${waitText(r.retryAfter)}`, locked: true, scope: 'account', retryAfter: r.retryAfter });
      }
      const body = { error: '用户名或密码错误' };
      if (r.attemptsLeft > 0) body.attemptsLeft = r.attemptsLeft;
      return res.status(401).json(body);
    }
    if (cu.status !== 'active') {
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: cu.username, reason: 'disabled' } }, 403, cu.username);
      return res.status(403).json({ error: '账号已被停用，请联系管理员' });
    }
    loginGuard.clear(name);

    // ⑤ 进入项目业务库上下文：建/对齐业务身份
    const bizUser = runWithProject(pid, () => ensureBusinessUser(cu));

    // 平台登录事件记入中央库项目变更历史（按项目归属）与平台统一日志。
    // 放在会话签发之前，保证记录与「成功登录」状态一致。
    projectHistory.record(pid, 'login', cu.username);
    platformLog.record({
      actor: cu.username,
      category: 'auth', action: 'login',
      target: project.project_name || project.project_code,
      targetType: 'project', targetId: String(pid),
      projectId: pid,
      detail: { project_code: project.project_code },
      description: `登录项目 ${project.project_name}（${project.project_code}）`,
    });

    // 系统日志：显式写入当前项目 audit_logs（中间件层 req.user 为空且 runWithProject 上下文
    // 在 res.on('finish') 时已退出，无法兜底），避免登录成功事件丢失或被误写到平台日志。
    audit.record({
      user_id: bizUser.id,
      username: bizUser.username,
      name: bizUser.name || cu.name || '',
      role: bizUser.role || cu.role || 'operator',
      module: 'auth', action: 'login', target: bizUser.username,
      method: req.method, path: req.originalUrl.split('?')[0], ip, status: 200,
      detail: { key: 'audit_detail_login_success' },
    });
    req.skipGenericAudit = true;

    // ⑥ 签发会话（中央库 user_id + 当前项目 id，单终端登录）
    const sid = issueSession(cu, req, pid);

    // ⑦ JWT：control_user_id + project_id（业务库 users.id 不再入 JWT）
    const token = jwt.sign(
      { control_user_id: cu.id, username: cu.username, project_id: pid, sid },
      JWT_SECRET, { expiresIn: JWT_EXPIRES }
    );

    const uOut = {
      id: bizUser.id,
      control_id: cu.id,
      username: bizUser.username,
      name: bizUser.name || cu.name || '',
      role: bizUser.role || cu.role || 'operator',
      status: bizUser.status,
      must_change_pwd: bizUser.must_change_pwd ? 1 : 0,
      is_platform_admin: !!cu.is_platform_admin,
      project: { id: project.id, code: project.project_code, name: project.project_name },
    };
    res.json({
      token,
      user: publicUser(uOut),
      project: { id: project.id, code: project.project_code, name: project.project_name },
    });
    }); // runWithProject(pid, ...)
  } catch (e) {
    console.error('[auth] login failed:', e);
    res.status(500).json({ error: '登录失败，请稍后重试' });
  }
});


router.get('/api/auth/me', (req, res) => {
  res.json(publicUser(req.user, req.grants));
});

// 会话心跳：前端定时调用，用于「被挤下线」的及时提示；顺带刷新 last_seen
router.get('/api/auth/session', (req, res) => {
  const cid = req.user.control_id;
  const pid = req.projectId;
  touchSession(cid, pid);
  const s = getSession(cid, pid);
  res.json({
    ok: true,
    user: publicUser(req.user, req.grants),
    session: s ? { login_at: s.login_at, last_seen: s.last_seen, ip: s.ip, terminal: s.terminal } : null,
  });
});

// 主动退出：只撤销当前 sid 的会话
router.post('/api/auth/logout', (req, res) => {
  // 先写系统日志再撤销会话：req.user 与项目上下文在 revoke 后仍可用于 audit.record，
  // 但按方案 5.2 的顺序约定，撤销前留痕更稳妥（避免 revoke 后任何异常导致留痕丢失）。
  authAudit(req, 'logout', { key: 'audit_detail_logout' }, 200, req.user.username);
  revokeSession(req.user.control_id, req.projectId, req.sessionSid);
  res.json({ ok: true });
});

// 修改自己的密码（项目库内 users.password_hash + 中央库 control_users.password_hash 双写）
router.post('/api/auth/change-password', async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '请填写原密码和新密码' });
  if (String(newPassword).length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  try {
    const cid = req.user.control_id;
    // 以中央库密码为校验基准（登录时也是中央库校验）
    const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(cid);
    if (!cu) return res.status(401).json({ error: '用户不存在，请重新登录' });
    if (!(await bcrypt.compare(String(oldPassword), cu.password_hash))) {
      authAudit(req, 'password-change-failed', { key: 'audit_detail_pwd_change_failed' }, 400, cu.username);
      // 密码属于平台身份事件，原密码错误也写平台 security 日志（留痕防暴力试探）
      platformLog.record({
        actor: cu.username, category: 'security', action: 'user-password-change-failed',
        targetType: 'control-user', targetId: String(cid), target: cu.username, projectId: req.projectId,
        status: 'failed', ip: (req.ip || '').replace('::ffff:', ''),
        detail: { reason: 'wrong-old-password' },
        description: `修改密码失败：${cu.username}（原密码不正确）`,
      });
      return res.status(400).json({ error: '原密码不正确' });
    }
    const pwdHash = await bcrypt.hash(String(newPassword), 10);
    // 双写：中央库 + 当前项目业务库（其它项目库不主动改密，下次登录时按中央库重新对齐）
    controlDb.prepare('UPDATE control_users SET password_hash=?, must_change_pwd=0 WHERE id=?').run(pwdHash, cid);
    db.prepare('UPDATE users SET password_hash=?, must_change_pwd=0 WHERE id=?').run(pwdHash, req.user.id);

    // 轮换会话：其它终端旧 token 立即失效
    const sid = rotateSession(cid, req.projectId, req);
    const token = jwt.sign(
      { control_user_id: cid, username: cu.username, project_id: req.projectId, sid },
      JWT_SECRET, { expiresIn: JWT_EXPIRES }
    );
    authAudit(req, 'change-password', { key: 'audit_detail_change_pwd' }, 200, cu.username);
    // 密码属于平台身份事件，成功改密同步写平台 platform-user 日志
    platformLog.record({
      actor: cu.username, category: 'platform-user', action: 'user-password-changed',
      targetType: 'control-user', targetId: String(cid), target: cu.username, projectId: req.projectId,
      status: 'success', ip: (req.ip || '').replace('::ffff:', ''),
      detail: { must_change_pwd_cleared: true },
      description: `修改密码成功：${cu.username}`,
    });
    res.json({ success: true, token });
  } catch (e) {
    console.error('[auth] change-password failed:', e);
    res.status(500).json({ error: '修改密码失败，请稍后重试' });
  }
});


module.exports = router;
