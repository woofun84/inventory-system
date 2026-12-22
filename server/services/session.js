/**
 * 登录会话（单终端登录）
 *
 * 规则：每个账号在 user_sessions 里最多一条记录。登录即覆盖 sid，
 * 于是先前签发的 token 因 sid 不匹配而立即失效——这就是「后登录挤下线先登录」。
 *
 * 终端（terminal）：前端 localStorage 中的稳定随机标识，同一浏览器的多个标签页共享同一个值。
 * 同一终端再次登录（例如刷新登录页、在另一个标签页重新登录）沿用原 sid，不互相挤下线；
 * 只有来自其它终端（其它浏览器/电脑/手机）的登录才会顶掉旧会话。
 */
const crypto = require('crypto');
const controlDb = require('../control-db');
const { clientIp } = require('../utils/client-ip');

// 会话统一存在中央库 control.db（平台级，不随项目库切换）。
// user_id 对应中央库 control_users.id。
const sessionDb = controlDb;

// 确保中央库有 user_sessions 表（阶段五从业务库迁入）
sessionDb.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
  user_id INTEGER PRIMARY KEY,
  sid TEXT NOT NULL,
  terminal TEXT DEFAULT '',
  login_at TEXT DEFAULT (datetime('now')),
  last_seen TEXT DEFAULT (datetime('now')),
  ip TEXT DEFAULT '',
  user_agent TEXT DEFAULT ''
)`);

function newSid() {
  return crypto.randomBytes(24).toString('hex');
}

function clientUa(req) {
  return String(req.headers['user-agent'] || '').slice(0, 200);
}

function getSession(userId) {
  return sessionDb.prepare(`SELECT user_id, sid, terminal, login_at, last_seen, ip, user_agent
    FROM user_sessions WHERE user_id=?`).get(userId) || null;
}

// 登录成功后签发/沿用会话，返回写入 token 的 sid
function issueSession(user, req) {
  const terminal = String((req.body && req.body.terminal) || '').slice(0, 64);
  const ip = clientIp(req);
  const ua = clientUa(req);
  // user.id 是中央库 control_users.id
  const cid = user.control_id || user.id;
  const existing = getSession(cid);

  if (existing && terminal && existing.terminal === terminal) {
    sessionDb.prepare(`UPDATE user_sessions
      SET login_at=datetime('now'), last_seen=datetime('now'), ip=?, user_agent=?
      WHERE user_id=?`).run(ip, ua, cid);
    return existing.sid;
  }

  const sid = newSid();
  sessionDb.prepare(`INSERT INTO user_sessions (user_id, sid, terminal, login_at, last_seen, ip, user_agent)
    VALUES (?,?,?,datetime('now'),datetime('now'),?,?)
    ON CONFLICT(user_id) DO UPDATE SET
      sid=excluded.sid, terminal=excluded.terminal, login_at=excluded.login_at,
      last_seen=excluded.last_seen, ip=excluded.ip, user_agent=excluded.user_agent`)
    .run(cid, sid, terminal, ip, ua);
  return sid;
}

// 心跳：只更新时间戳，顺带证明服务器仍在（60 秒内的重复心跳不写库，避免无谓的写锁）
function touchSession(userId) {
  sessionDb.prepare(`UPDATE user_sessions SET last_seen=datetime('now')
    WHERE user_id=? AND last_seen < datetime('now','-60 seconds')`).run(userId);
}

// 主动退出：仅当 sid 仍是当前会话时才删除，避免旧标签页把新会话踢掉
function revokeSession(userId, sid) {
  if (!sid) return;
  sessionDb.prepare('DELETE FROM user_sessions WHERE user_id=? AND sid=?').run(userId, sid);
}

// 改密后轮换 sid：当前终端换发新 token 继续用，其它终端持有的旧 token 因 sid 不匹配立即失效。
// 会话记录异常缺失时补建一条，保证登录态可继续校验。
function rotateSession(userId, req) {
  const sid = newSid();
  const terminal = String((req && req.body && req.body.terminal) || '').slice(0, 64);
  const changed = sessionDb.prepare('UPDATE user_sessions SET sid=?, last_seen=datetime(\'now\') WHERE user_id=?').run(sid, userId);
  if (!changed.changes) {
    sessionDb.prepare(`INSERT INTO user_sessions (user_id, sid, terminal, login_at, last_seen, ip, user_agent)
      VALUES (?,?,?,datetime('now'),datetime('now'),?,?)`)
      .run(userId, sid, terminal, clientIp(req), clientUa(req));
  }
  return sid;
}

// 重置他人密码：撤销该用户全部会话，强制其重新登录
function revokeAllSessions(userId) {
  sessionDb.prepare('DELETE FROM user_sessions WHERE user_id=?').run(userId);
}

module.exports = { issueSession, getSession, touchSession, revokeSession, rotateSession, revokeAllSessions };
