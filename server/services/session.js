/**
 * 登录会话（单终端登录）
 *
 * 规则：每个「中央用户 × 项目」在 user_sessions 里最多一条记录。
 *   - 同一用户在同一项目：后登录覆盖先登录（单终端模型）；
 *   - 同一用户在不同项目：会话独立，互不影响（多租户隔离）。
 *
 * 会话表结构（P1-01 多租户修复）：
 *   user_sessions(user_id, project_id) 复合主键
 *
 * 终端（terminal）：前端 localStorage 中的稳定随机标识，同一浏览器的多个标签页共享同一个值。
 * 同一终端在同一项目再次登录沿用原 sid，不互相挤下线；
 * 只有来自其它终端的登录才会顶掉旧会话。
 */
const crypto = require('crypto');
const controlDb = require('../control-db');
const { clientIp } = require('../utils/client-ip');

// 会话统一存在中央库 control.db（平台级，不随项目库切换）。
// user_id 对应中央库 control_users.id；project_id 对应 projects.id。
const sessionDb = controlDb;

// 确保中央库有 user_sessions 表（带 (user_id, project_id) 复合主键）
sessionDb.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
  user_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL DEFAULT 0,
  sid TEXT NOT NULL,
  terminal TEXT DEFAULT '',
  login_at TEXT DEFAULT (datetime('now')),
  last_seen TEXT DEFAULT (datetime('now')),
  ip TEXT DEFAULT '',
  user_agent TEXT DEFAULT '',
  PRIMARY KEY (user_id, project_id)
)`);

// 兼容迁移：检测旧表结构（user_id 单主键）并升级为复合主键
const sessionCols = sessionDb.prepare('PRAGMA table_info(user_sessions)').all().map(c => c.name);
const hasProjectId = sessionCols.includes('project_id');
if (!hasProjectId) {
  // 旧表存在但缺 project_id 列 → 重建
  console.log('[session] 检测到旧版 user_sessions（无 project_id），迁移为多租户复合主键...');
  sessionDb.exec('ALTER TABLE user_sessions RENAME TO user_sessions_old');
  sessionDb.exec(`CREATE TABLE user_sessions (
    user_id INTEGER NOT NULL,
    project_id INTEGER NOT NULL DEFAULT 0,
    sid TEXT NOT NULL,
    terminal TEXT DEFAULT '',
    login_at TEXT DEFAULT (datetime('now')),
    last_seen TEXT DEFAULT (datetime('now')),
    ip TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    PRIMARY KEY (user_id, project_id)
  )`);
  // 旧数据迁移：旧 user_sessions 全部视为「全局会话 project_id=0」
  sessionDb.exec(`INSERT OR IGNORE INTO user_sessions
    (user_id, project_id, sid, terminal, login_at, last_seen, ip, user_agent)
    SELECT user_id, 0, sid, terminal, login_at, last_seen, ip, user_agent FROM user_sessions_old`);
  sessionDb.exec('DROP TABLE user_sessions_old');
  console.log('[session] 旧会话数据已迁移（视为 project_id=0）');
}

function newSid() {
  return crypto.randomBytes(24).toString('hex');
}

function clientUa(req) {
  return String(req.headers['user-agent'] || '').slice(0, 200);
}

// 按 (userId, projectId) 查会话
function getSession(userId, projectId) {
  return sessionDb.prepare(`SELECT user_id, project_id, sid, terminal, login_at, last_seen, ip, user_agent
    FROM user_sessions WHERE user_id=? AND project_id=?`).get(userId, Number(projectId) || 0) || null;
}

// 登录成功后签发/沿用会话，返回写入 token 的 sid
// user: { control_id } 或 { id }（兼容）；projectId: 当前项目 id
function issueSession(user, req, projectId) {
  const terminal = String((req.body && req.body.terminal) || '').slice(0, 64);
  const ip = clientIp(req);
  const ua = clientUa(req);
  // user.id 是中央库 control_users.id（兼容旧字段名）；user.control_id 优先
  const cid = user.control_id || user.id;
  const pid = Number(projectId) || 0;
  const existing = getSession(cid, pid);

  if (existing && terminal && existing.terminal === terminal) {
    sessionDb.prepare(`UPDATE user_sessions
      SET login_at=datetime('now'), last_seen=datetime('now'), ip=?, user_agent=?
      WHERE user_id=? AND project_id=?`).run(ip, ua, cid, pid);
    return existing.sid;
  }

  const sid = newSid();
  sessionDb.prepare(`INSERT INTO user_sessions (user_id, project_id, sid, terminal, login_at, last_seen, ip, user_agent)
    VALUES (?,?,?,?,datetime('now'),datetime('now'),?,?)
    ON CONFLICT(user_id, project_id) DO UPDATE SET
      sid=excluded.sid, terminal=excluded.terminal, login_at=excluded.login_at,
      last_seen=excluded.last_seen, ip=excluded.ip, user_agent=excluded.user_agent`)
    .run(cid, pid, sid, terminal, ip, ua);
  return sid;
}

// 心跳：只更新时间戳，顺带证明服务器仍在（60 秒内的重复心跳不写库，避免无谓的写锁）
function touchSession(userId, projectId) {
  sessionDb.prepare(`UPDATE user_sessions SET last_seen=datetime('now')
    WHERE user_id=? AND project_id=? AND last_seen < datetime('now','-60 seconds')`)
    .run(userId, Number(projectId) || 0);
}

// 主动退出：仅当 sid 仍是当前会话时才删除
function revokeSession(userId, projectId, sid) {
  if (!sid) return;
  sessionDb.prepare('DELETE FROM user_sessions WHERE user_id=? AND project_id=? AND sid=?')
    .run(userId, Number(projectId) || 0, sid);
}

// 改密后轮换 sid：当前项目终端换发新 token 继续用，其它项目/终端旧 token 立即失效。
function rotateSession(userId, projectId, req) {
  const sid = newSid();
  const terminal = String((req && req.body && req.body.terminal) || '').slice(0, 64);
  const pid = Number(projectId) || 0;
  const changed = sessionDb.prepare(
    "UPDATE user_sessions SET sid=?, last_seen=datetime('now') WHERE user_id=? AND project_id=?"
  ).run(sid, userId, pid);
  if (!changed.changes) {
    sessionDb.prepare(`INSERT INTO user_sessions (user_id, project_id, sid, terminal, login_at, last_seen, ip, user_agent)
      VALUES (?,?,?, ?, datetime('now'), datetime('now'), ?, ?)`)
      .run(userId, pid, sid, terminal, clientIp(req), clientUa(req));
  }
  return sid;
}

// 重置他人密码：撤销该用户在所有项目的会话，强制其重新登录
function revokeAllSessions(userId) {
  sessionDb.prepare('DELETE FROM user_sessions WHERE user_id=?').run(userId);
}

module.exports = { issueSession, getSession, touchSession, revokeSession, rotateSession, revokeAllSessions };
