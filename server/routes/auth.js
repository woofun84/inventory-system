/**
 * 认证接口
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

// 把「还要等多少秒」说成人话；前端会用 retryAfter 自己算倒计时，这里主要给接口调用方看
function waitText(sec) {
  const s = Math.max(1, Math.round(sec));
  if (s >= 3600) return Math.round(s / 3600) + ' 小时';
  if (s >= 60) return Math.ceil(s / 60) + ' 分钟';
  return s + ' 秒';
}

router.post('/api/auth/login', async (req, res) => {
  const { username, password, project_id } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请输入用户名和密码' });
  // 多租户：project_id 必填。校验顺序按实施文档：项目存在→启用→用户存在→密码→JWT 带 project_id。
  // 用户归属校验（user_projects）在阶段五补齐中央用户表后启用，本阶段先放行。
  const pid = Number(project_id);
  if (!pid) return res.status(400).json({ error: '请选择项目', code: 'PROJECT_REQUIRED' });
  const project = controlDb.prepare(
    "SELECT id, project_code, project_name, status FROM projects WHERE id=? AND deleted_at=''"
  ).get(pid);
  if (!project) return res.status(400).json({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
  if (project.status !== 'active') return res.status(403).json({ error: '项目已停用', code: 'PROJECT_DISABLED' });
  // 用户名不区分大小写：库里保留原始大小写用于显示，登录时按 NOCASE 匹配。
  // 锁定计数由 loginGuard 内部统一转小写，所以 Admin / admin / ADMIN 共用一份计数，
  // 不会出现「换个写法就能绕过锁定」或「换个写法就锁错账号」。
  const name = String(username).trim();
  const ip = clientIp(req);
  try {
    // ① 锁定检查必须早于 bcrypt：锁定期内不跑哈希，避免被锁账号变成 CPU 放大器
    const lock = loginGuard.lockState(name);
    if (lock.locked) {
      authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: name, reason: 'locked', wait: waitText(lock.retryAfter) } }, 429, name);
      res.set('Retry-After', String(lock.retryAfter));
      return res.status(429).json({ error: `账号已锁定，请 ${waitText(lock.retryAfter)}后重试`, locked: true, scope: 'account', retryAfter: lock.retryAfter });
    }
    // ② 同一 IP 的批量尝试：账号锁定挡不住「换用户名扫」，这里兜一层
    const ipLock = loginGuard.ipState(ip);
    if (ipLock.blocked) {
      authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: name, reason: 'ip', wait: waitText(ipLock.retryAfter) } }, 429, name);
      res.set('Retry-After', String(ipLock.retryAfter));
      return res.status(429).json({ error: `尝试过于频繁，请 ${waitText(ipLock.retryAfter)}后重试`, locked: true, scope: 'ip', retryAfter: ipLock.retryAfter });
    }

    // ③ 用户身份：优先从中央库 control_users 取（多租户登录的唯一凭证来源）。
    //    过渡期兼容：中央库查不到时回退业务库 users，并自动镜像到中央库。
    let cu = controlUsers.getControlUserByUsername(name);
    if (!cu) {
      const bizU = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(name);
      if (!bizU) {
        loginGuard.noteIpFailure(ip);
        authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: name, reason: 'not-found' } }, 401, name);
        return res.status(401).json({ error: '用户名或密码错误' });
      }
      controlUsers.syncUser(bizU);
      cu = controlUsers.getControlUserByUsername(name);
    }
    // ④ 用户归属校验：普通用户只能登录被分配的项目。
    //    平台管理员（is_platform_admin=1）不限制项目归属（可进入任意项目，见阶段六）。
    if (!cu.is_platform_admin && !controlUsers.userBelongsToProject(cu.id, pid)) {
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: cu.username, reason: 'no-project-access' } }, 403, cu.username);
      return res.status(403).json({ error: '您无权访问该项目', code: 'NO_PROJECT_ACCESS' });
    }
    // ⑤ 异步比较密码：bcrypt 是刻意的慢哈希，同步版本会把单线程事件循环占住
    if (!(await bcrypt.compare(String(password), cu.password_hash))) {
      loginGuard.noteIpFailure(ip);
      const r = loginGuard.registerFailure(name);
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: cu.username, reason: 'bad-password' } }, 401, cu.username);
      if (r.locked) {
        authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: cu.username, reason: 'bad-password', wait: waitText(r.retryAfter) } }, 429, cu.username);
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
    // 登录成功即清零：连续失败的计数不该跨成功会话累积
    loginGuard.clear(name);
    // 业务库 users 行仍用于项目内权限/角色解析（过渡期），更新 last_login
    const bizU = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(name);
    if (bizU) db.prepare("UPDATE users SET last_login=datetime('now') WHERE id=?").run(bizU.id);
    // 单终端登录：新会话的 sid 覆盖旧会话，先前那台终端的 token 立刻失效。
    // 会话存在中央库，user_id 用中央库 control_users.id。
    const sid = issueSession({ ...cu, control_id: cu.id }, req);
    // JWT 携带 project_id：服务端据此解析真实项目库路径，前端永远不提交数据库路径。
    // JWT 里 id 仍用业务库 users.id（过渡期权限/角色解析依赖它），project_id 决定项目库。
    const token = jwt.sign({ id: (bizU || cu).id, username: cu.username, role: cu.role, sid, project_id: pid }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    res.json({ token, user: publicUser(bizU || cu), project: { id: project.id, code: project.project_code, name: project.project_name } });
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
  touchSession(req.user.id);
  const s = getSession(req.user.id);
  res.json({
    ok: true,
    user: publicUser(req.user, req.grants),
    session: s ? { login_at: s.login_at, last_seen: s.last_seen, ip: s.ip, terminal: s.terminal } : null,
  });
});

// 主动退出：只撤销当前 sid 的会话，旧标签页不会误删新会话
router.post('/api/auth/logout', (req, res) => {
  revokeSession(req.user.id, req.sessionSid);
  authAudit(req, 'logout', { key: 'audit_detail_logout' }, 200, req.user.username);
  res.json({ ok: true });
});

// 修改自己的密码
router.post('/api/auth/change-password', async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '请填写原密码和新密码' });
  if (String(newPassword).length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  try {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!(await bcrypt.compare(String(oldPassword), u.password_hash))) {
      authAudit(req, 'password-change-failed', { key: 'audit_detail_pwd_change_failed' }, 400, u.username);
      return res.status(400).json({ error: '原密码不正确' });
    }
    const pwdHash = await bcrypt.hash(String(newPassword), 10);
    db.prepare('UPDATE users SET password_hash=?, must_change_pwd=0 WHERE id=?')
      .run(pwdHash, req.user.id);
    // 同步到中央库（多租户登录身份来源）
    const updatedUser = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    controlUsers.syncUser(updatedUser);
    // 轮换会话：其它终端的旧 token 立即失效；前端用返回的新 token 续上当前会话
    const sid = rotateSession(req.user.id, req);
    const token = jwt.sign(
      { id: req.user.id, username: u.username, role: u.role, sid, project_id: req.projectId },
      JWT_SECRET, { expiresIn: JWT_EXPIRES }
    );
    authAudit(req, 'change-password', { key: 'audit_detail_change_pwd' }, 200, u.username);
    res.json({ success: true, token });
  } catch (e) {
    console.error('[auth] change-password failed:', e);
    res.status(500).json({ error: '修改密码失败，请稍后重试' });
  }
});


module.exports = router;
