/**
 * 项目业务库连接池
 *
 * 按 projectId 缓存 better-sqlite3 连接：projectId → wrappedDb。
 * 连接由服务端统一管理，前端永远拿不到、也提交不了数据库路径。
 *
 * 阶段三：只负责「按项目id拿到对应的 wrappedDb」。
 * 真实路径由中央库 projects.db_path 提供，这里不做任何路径猜测。
 */
const Database = require('better-sqlite3');
const controlDb = require('../control-db');
const { wrapDb } = require('./scaled-db');

// projectId → { db: wrappedDb, raw: Database }
const pool = new Map();

function openRaw(dbPath) {
  const raw = new Database(dbPath);
  raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');
  raw.pragma('busy_timeout = 5000');
  return raw;
}

// 按 projectId 取连接；项目不存在或已删除时抛错，由路由转成明确错误
function getProjectDb(projectId) {
  const pid = Number(projectId);
  if (!pid) throw new Error('无效的项目标识');

  const hit = pool.get(pid);
  if (hit) return hit.db;

  const row = controlDb.prepare(
    "SELECT id, db_path, status FROM projects WHERE id=? AND deleted_at=''"
  ).get(pid);
  if (!row) {
    // 中央库可能在本进程之外被改动（直接 SQL/另一个实例），这里直接查文件确认一次，
    // 避免连接池缓存的控制库句柄读不到新行。
    const fs = require('fs');
    const dbPath2 = require('../config').CONTROL_DB_PATH;
    if (fs.existsSync(dbPath2)) {
      const Database2 = require('better-sqlite3');
      const probe = new Database2(dbPath2, { readonly: true });
      const fresh = probe.prepare("SELECT id, db_path, status FROM projects WHERE id=? AND deleted_at=''").get(pid);
      probe.close();
      if (fresh) return openAndCache(pid, fresh);
    }
    throw new Error('项目不存在');
  }
  return openAndCache(pid, row);
}

function openAndCache(pid, row) {
  // 注意：不在连接池层强制拒绝 disabled 项目。
  // 项目状态校验由 auth 中间件负责（普通用户被拒，平台管理员放行用于恢复）。
  // 连接池只负责"能不能打开 SQLite 文件"，不负责"该不该访问"。
  if (!row.db_path) throw new Error('项目数据库路径缺失');
  const raw = openRaw(row.db_path);
  const wrapped = wrapDb(raw);
  pool.set(pid, { db: wrapped, raw });
  return wrapped;
}

// 关闭指定项目连接（停用/归档/删除前调用）
function closeProjectDb(projectId) {
  const pid = Number(projectId);
  const hit = pool.get(pid);
  if (!hit) return;
  try { hit.raw.close(); } catch (e) { /* 已关闭 */ }
  pool.delete(pid);
}

// 关闭所有项目连接（进程优雅退出时调用）
function closeAll() {
  for (const [pid, hit] of pool) {
    try { hit.raw.close(); } catch (e) { /* 已关闭 */ }
    pool.delete(pid);
  }
}

module.exports = { getProjectDb, closeProjectDb, closeAll };
