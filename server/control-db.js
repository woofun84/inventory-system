/**
 * 中央管理库（control.db）
 *
 * 存放跨项目的平台级数据：项目列表、平台用户、用户-项目关系、平台会话。
 * 项目业务数据仍在各自的 inventory.db（见 server/db.js）。
 *
 * 阶段一：只建表 + 项目基础 CRUD，不接管现有登录与会话。
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { CONTROL_DB_PATH, INITIAL_ADMIN_USERNAME, INITIAL_ADMIN_PASSWORD } = require('./config');

if (!fs.existsSync(path.dirname(CONTROL_DB_PATH))) {
  fs.mkdirSync(path.dirname(CONTROL_DB_PATH), { recursive: true });
}

const controlDb = new Database(CONTROL_DB_PATH);
controlDb.pragma('journal_mode = WAL');
controlDb.pragma('foreign_keys = ON');
controlDb.pragma('busy_timeout = 5000');

controlDb.exec(`CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_code TEXT NOT NULL UNIQUE,
  project_name TEXT NOT NULL DEFAULT '',
  db_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT NOT NULL DEFAULT ''
)`);
controlDb.exec(`CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status)`);

// 项目管理变更历史，独立于各项目的业务记录。
controlDb.exec(`CREATE TABLE IF NOT EXISTS project_change_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// 平台统一日志：独立于项目业务 audit_logs 与项目变更历史。
// 只记录跨项目/平台管理行为（项目生命周期、中央用户、项目归属、平台认证失败等），
// 项目内业务操作不进入本表（见 docs/project-system-and-platform-log-separation-plan.md）。
controlDb.exec(`CREATE TABLE IF NOT EXISTS platform_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
controlDb.exec(`CREATE INDEX IF NOT EXISTS idx_platform_logs_created ON platform_logs(created_at)`);
controlDb.exec(`CREATE INDEX IF NOT EXISTS idx_platform_logs_category ON platform_logs(category)`);

// 平台日志结构化扩展列（2026-12 日志拆分）。旧库通过 ALTER TABLE 幂等补齐。
// 不建独立哈希链（与项目审计链隔离），历史镜像记录用 category='legacy-mirror' 标识。
function ensureColumn(table, column, ddl) {
  const row = controlDb.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column);
  if (!row) controlDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('platform_logs', 'actor_control_user_id', 'INTEGER');
ensureColumn('platform_logs', 'project_id', 'INTEGER');
ensureColumn('platform_logs', 'target_type', "TEXT NOT NULL DEFAULT ''");
ensureColumn('platform_logs', 'target_id', "TEXT NOT NULL DEFAULT ''");
ensureColumn('platform_logs', 'status', "TEXT NOT NULL DEFAULT 'success'");
ensureColumn('platform_logs', 'ip', "TEXT NOT NULL DEFAULT ''");
ensureColumn('platform_logs', 'detail_json', "TEXT NOT NULL DEFAULT ''");

// 平台用户表：登录身份的唯一来源（阶段四起）。
// role 保留历史字段（operator/admin），平台管理身份以 is_platform_admin 为准。
controlDb.exec(`CREATE TABLE IF NOT EXISTS control_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  name TEXT DEFAULT '',
  role TEXT DEFAULT 'operator',
  status TEXT DEFAULT 'active',
  must_change_pwd INTEGER DEFAULT 0,
  is_platform_admin INTEGER DEFAULT 0,
  last_login TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`);

// 用户-项目归属：普通用户只能登录被分配的项目。
controlDb.exec(`CREATE TABLE IF NOT EXISTS user_projects (
  user_id INTEGER NOT NULL REFERENCES control_users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  is_default INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, project_id)
)`);

// 会话与登录失败计数随阶段四从业务库迁入本库（单终端登录规则不变）。

// 初始平台管理员：与历史 admin 同账号，保证老用户首次迁移即可登录中央库。
const adminCount = controlDb.prepare("SELECT COUNT(*) c FROM control_users WHERE is_platform_admin=1").get().c;
if (adminCount === 0) {
  controlDb.prepare(`INSERT INTO control_users (username, password_hash, name, role, must_change_pwd, is_platform_admin)
    VALUES (?,?,?,?,1,1)`).run(
    INITIAL_ADMIN_USERNAME, bcrypt.hashSync(INITIAL_ADMIN_PASSWORD, 10), '系统管理员', 'admin'
  );
  console.log(`已创建平台管理员账号: ${INITIAL_ADMIN_USERNAME}（首次登录需修改密码；密码默认 admin123，可用环境变量 INITIAL_ADMIN_PASSWORD 覆盖）`);
}

module.exports = controlDb;
