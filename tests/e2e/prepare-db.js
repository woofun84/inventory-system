/**
 * 准备 E2E 测试库
 *
 * 以项目根目录的 inventory.db 为模板复制到 .e2e/db/，并把 admin 密码重置为测试口令，
 * 保证测试可重复登录；真实库只读，不做任何写入。
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, '.e2e', 'db');
const SRC = process.env.E2E_SRC_DB || path.join(ROOT, 'inventory.db');
const PASS = process.env.E2E_PASS || 'E2e#Passw0rd';

if (!fs.existsSync(SRC)) {
  console.error('[e2e] 未找到模板库 inventory.db，请先 npm run init-db 或部署一份真实库');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const dest = path.join(OUT_DIR, 'inventory.db');
for (const suffix of ['', '-wal', '-shm']) {
  const from = SRC + suffix;
  if (fs.existsSync(from)) fs.copyFileSync(from, dest + suffix);
  else if (fs.existsSync(dest + suffix)) fs.rmSync(dest + suffix);
}

const db = new Database(dest);
const hash = bcrypt.hashSync(PASS, 10);
const updated = db.prepare("UPDATE users SET password_hash=?, must_change_pwd=0, status='active' WHERE username=?").run(hash, 'admin');
if (!updated.changes) {
  db.prepare("INSERT INTO users (username, password_hash, name, role, status, must_change_pwd) VALUES (?,?,?,?,?,0)")
    .run('admin', hash, '端到端测试', 'admin', 'active');
}
// 清空登录失败计数：模板库若带着锁定状态，测试会一上来就登不进去
db.prepare('DELETE FROM login_attempts').run();
// 测试库不做自动备份，避免把副本写进真实备份目录
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();

console.log(`[e2e] 测试库已准备：${dest}（账号 admin / ${PASS}）`);
