/**
 * 认证接口
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET, JWT_EXPIRES } = require('../config');
const { publicUser } = require('../middleware/auth');
const { issueSession, getSession, touchSession, revokeSession, rotateSession } = require('../services/session');
const loginGuard = require('../services/login-guard');
const audit = require('../services/audit');
const { clientIp } = require('../utils/client-ip');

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
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '请输入用户名和密码' });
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

    const u = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(name);
    if (!u) {
      loginGuard.noteIpFailure(ip);
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: name, reason: 'not-found' } }, 401, name);
      return res.status(401).json({ error: '用户名或密码错误' });
    }
    // 异步比较：bcrypt 是刻意的慢哈希，同步版本会把单线程事件循环占住
    if (!(await bcrypt.compare(String(password), u.password_hash))) {
      loginGuard.noteIpFailure(ip);
      const r = loginGuard.registerFailure(name);
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: u.username, reason: 'bad-password' } }, 401, u.username);
      if (r.locked) {
        authAudit(req, 'login-locked', { key: 'audit_detail_login_locked', params: { target: u.username, reason: 'bad-password', wait: waitText(r.retryAfter) } }, 429, u.username);
        res.set('Retry-After', String(r.retryAfter));
        return res.status(429).json({ error: `密码错误，账号已锁定 ${waitText(r.retryAfter)}`, locked: true, scope: 'account', retryAfter: r.retryAfter });
      }
      // attemptsLeft 让用户知道自己还剩几次，代价是账号存在性可被反推；
      // 内部系统可用性优先，若日后对公网开放应改为统一模糊提示。
      // 策略关闭时 registerFailure 返回 0，此时不返回该字段，避免出现「还可尝试 0 次」
      const body = { error: '用户名或密码错误' };
      if (r.attemptsLeft > 0) body.attemptsLeft = r.attemptsLeft;
      return res.status(401).json(body);
    }
    if (u.status !== 'active') {
      authAudit(req, 'login-failed', { key: 'audit_detail_login_failed', params: { target: u.username, reason: 'disabled' } }, 403, u.username);
      return res.status(403).json({ error: '账号已被停用，请联系管理员' });
    }
    // 登录成功即清零：连续失败的计数不该跨成功会话累积
    loginGuard.clear(name);
    db.prepare("UPDATE users SET last_login=datetime('now') WHERE id=?").run(u.id);
    // 单终端登录：新会话的 sid 覆盖旧会话，先前那台终端的 token 立刻失效
    const sid = issueSession(u, req);
    const token = jwt.sign({ id: u.id, username: u.username, role: u.role, sid }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    res.json({ token, user: publicUser(u) });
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
    // 轮换会话：其它终端的旧 token 立即失效；前端用返回的新 token 续上当前会话
    const sid = rotateSession(req.user.id, req);
    const token = jwt.sign(
      { id: req.user.id, username: u.username, role: u.role, sid },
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
