/**
 * 项目模板库（阶段二）
 *
 * 干净模板 data/project-template.db 只包含：表结构、索引、初始参数。
 * 不包含：业务单据、演示库存、旧审计日志、用户/会话。
 *
 * 生成方式（最少代码、零冗余）：
 *   复用 init-db.js 建基础表 + server/db.js 的建表 SQL 补齐业务表。
 *   直接对一个「裸 Database 句柄」执行 schema，不依赖全局 DB_PATH 环境变量，
 *   避免 config.js 路径固化与 require 缓存污染。
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { PROJECTS_DIR } = require('../config');

const TEMPLATE_DIR = path.join(PROJECTS_DIR, '..'); // data/
const TEMPLATE_PATH = path.join(TEMPLATE_DIR, 'project-template.db');

// 模板库中需要清空的项目内数据（这些属于「项目运行期数据」，不属于模板）
const TEMPLATE_PURGE_TABLES = [
  'users', 'user_sessions', 'login_attempts',
  'user_permissions', 'user_perm_state',
  'audit_logs', 'inventory_recalc_logs',
];

function templateExists() {
  return fs.existsSync(TEMPLATE_PATH);
}

// 从 init-db.js 抽取 CREATE TABLE / CREATE INDEX 语句执行
function runInitDbTables(db) {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'init-db.js'), 'utf8');
  const re = /db\.exec\(`([\s\S]*?)`\);/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (!/CREATE\s+(TABLE|INDEX)/i.test(m[1])) continue;
    db.exec(m[1]);
  }
}

// 提取 server/db.js 的 initSchema 函数体并在给定连接上执行。
// 建表 SQL 只有一份（在 db.js），模板生成不复制 schema。
// initSchema 里引用了 config / bcrypt / grantsOf，沙箱作用域统一注入。
// 兼容 CRLF 换行（服务器部署环境可能是 Windows 风格换行符）。
function runSchemaOn(db) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
  // 抽取 initSchema 函数体：兼容两种结尾（有/无模块末尾的 initSchema() 调用）
  const m = /function initSchema\(\) \{([\s\S]*?)\r?\n\}/.exec(src);
  if (!m) throw new Error('project-template: 无法从 db.js 提取 initSchema');
  const config = require('../config');
  const bcrypt = require('bcryptjs');
  const { grantsOf } = require('../permissions');
  const runner = new Function('db', 'INITIAL_ADMIN_USERNAME', 'INITIAL_ADMIN_PASSWORD', 'bcrypt', 'grantsOf', `
    const tableExists = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    ${m[1]}
  `);
  runner(db, config.INITIAL_ADMIN_USERNAME, config.INITIAL_ADMIN_PASSWORD, bcrypt, grantsOf);
}

// 生成模板库：重复执行幂等（已存在则跳过，除非 force）。
function buildTemplate(force = false) {
  if (templateExists() && !force) return TEMPLATE_PATH;

  fs.rmSync(TEMPLATE_PATH, { force: true });
  for (const suffix of ['-wal', '-shm']) fs.rmSync(TEMPLATE_PATH + suffix, { force: true });
  fs.mkdirSync(TEMPLATE_DIR, { recursive: true });

  const tmpDbPath = path.join(TEMPLATE_DIR, '.template-build.db');
  fs.rmSync(tmpDbPath, { force: true });

  const db = new Database(tmpDbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // ① 基础表（params/categories/units/materials/suppliers/inbound/outbound/purchase 等）
  runInitDbTables(db);
  // ② 补齐 server/db.js 的业务表（inbound_docs/stock_ledger/audit_logs 等）
  runSchemaOn(db);
  // ③ 清掉模板不该带的项目运行期数据
  for (const t of TEMPLATE_PURGE_TABLES) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch (e) { /* 表不存在时忽略 */ }
  }

  // ④ 收尾：切回 DELETE 日志模式、清 WAL、VACUUM、序列化另存为模板文件
  db.pragma('journal_mode = DELETE');
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  const buf = db.serialize();
  db.close();

  fs.rmSync(tmpDbPath, { force: true });
  fs.rmSync(TEMPLATE_PATH, { force: true });
  fs.writeFileSync(TEMPLATE_PATH, buf);
  return TEMPLATE_PATH;
}

// 以模板库为蓝本，为新项目生成独立业务库 data/projects/{code}/inventory.db
function createProjectDatabase(projectCode, dbPath) {
  const template = buildTemplate();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.rmSync(dbPath, { force: true });
  for (const suffix of ['-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  fs.copyFileSync(template, dbPath);

  // 模板生成时 TEMPLATE_PURGE_TABLES 被清空，但 sqlite_sequence 仍保留旧自增值。
  // 若不重置，新项目中 users/user_permissions 等自增 id 会从旧模板值继续递增；
  // 多租户按 (project_id, business_user_id) 解析权限，业务 id 与模板残留值不应耦合。
  const db = new Database(dbPath);
  try {
    for (const t of TEMPLATE_PURGE_TABLES) {
      db.prepare("DELETE FROM sqlite_sequence WHERE name=?").run(t);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

module.exports = { TEMPLATE_PATH, templateExists, buildTemplate, createProjectDatabase };
