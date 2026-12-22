/**
 * 阶段十：现有 inventory.db 迁移为默认 demo 项目（一次性迁移脚本）
 *
 * 按实施文档第 488-512 行步骤：
 *   1. 创建 control.db（启动时自动建）
 *   2. 创建项目 demo
 *   3. 复制现有 inventory.db 到 data/projects/demo/inventory.db
 *   4. 平台管理员账号已由 control-db 自动创建
 *   5. 现有用户导入中央用户表（syncUser）
 *   6. 给现有用户分配 demo 项目
 *   7. 旧库保留备份，不删除
 *
 * 幂等：demo 项目已存在时跳过创建，只补用户分配。
 * 用法：node scripts/migrate-to-demo-project.js
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DB = process.env.DB_PATH || path.join(ROOT, 'inventory.db');
const CONTROL_DB = process.env.CONTROL_DB_PATH || path.join(ROOT, 'data', 'control.db');
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.join(ROOT, 'data', 'projects');

const DEMO_CODE = 'demo';
const DEMO_NAME = '默认项目';

function main() {
  console.log('=== 多租户迁移：现有库 → 默认 demo 项目 ===');
  console.log('默认库:', DEFAULT_DB);
  console.log('中央库:', CONTROL_DB);

  // 1. 检查默认库存在
  if (!fs.existsSync(DEFAULT_DB)) {
    console.error('默认库不存在，无法迁移:', DEFAULT_DB);
    process.exit(1);
  }

  // 2. 打开中央库
  if (!fs.existsSync(CONTROL_DB)) {
    console.error('中央库不存在，请先启动一次服务让其自动初始化');
    process.exit(1);
  }
  const controlDb = new Database(CONTROL_DB);

  // 3. 检查 demo 项目是否已存在（幂等）
  let demoRow = controlDb.prepare("SELECT id, db_path FROM projects WHERE project_code=? AND deleted_at=''").get(DEMO_CODE);
  if (!demoRow) {
    // 4. 复制默认库到 data/projects/demo/inventory.db
    const demoDir = path.join(PROJECTS_DIR, DEMO_CODE);
    fs.mkdirSync(demoDir, { recursive: true });
    const demoDbPath = path.join(demoDir, 'inventory.db');
    // 先备份旧库再复制
    const backupPath = path.join(ROOT, 'data', `inventory.db.pre-demo-migrate-${Date.now()}.bak`);
    fs.copyFileSync(DEFAULT_DB, backupPath);
    console.log('旧库已备份到:', backupPath);
    fs.copyFileSync(DEFAULT_DB, demoDbPath);
    console.log('已复制默认库到 demo 项目库:', demoDbPath);

    // 5. 创建 demo 项目记录
    const info = controlDb.prepare(`INSERT INTO projects (project_code, project_name, db_path)
      VALUES (?,?,?)`).run(DEMO_CODE, DEMO_NAME, demoDbPath);
    demoRow = { id: info.lastInsertRowid, db_path: demoDbPath };
    console.log('已创建 demo 项目, id =', demoRow.id);
  } else {
    console.log('demo 项目已存在, id =', demoRow.id, '，跳过创建');
  }

  // 6. 打开默认库，把 users 表同步到中央库
  const defaultDb = new Database(DEFAULT_DB, { readonly: true });
  const users = defaultDb.prepare('SELECT * FROM users').all();
  console.log(`默认库共 ${users.length} 个用户`);

  const controlUsers = controlDb.prepare('SELECT id, username FROM control_users').all();
  const existingUsernames = new Set(controlUsers.map(u => u.username.toLowerCase()));

  let synced = 0;
  for (const u of users) {
    if (existingUsernames.has(u.username.toLowerCase())) {
      // 已存在，更新密码哈希（以防默认库改了密码）
      controlDb.prepare(`UPDATE control_users SET password_hash=?, name=?, role=?, status=?, must_change_pwd=?
        WHERE username=? COLLATE NOCASE`).run(
        u.password_hash, u.name || '', u.role || 'operator', u.status || 'active',
        u.must_change_pwd ? 1 : 0, u.username
      );
    } else {
      controlDb.prepare(`INSERT INTO control_users (username, password_hash, name, role, status, must_change_pwd, is_platform_admin)
        VALUES (?,?,?,?,?,?,?)`).run(
        u.username, u.password_hash, u.name || '', u.role || 'operator', u.status || 'active',
        u.must_change_pwd ? 1 : 0, u.role === 'admin' ? 1 : 0
      );
    }
    synced++;
  }
  console.log(`已同步 ${synced} 个用户到中央库`);
  defaultDb.close();

  // 7. 给所有中央用户分配 demo 项目
  const allControlUsers = controlDb.prepare('SELECT id FROM control_users').all();
  for (const cu of allControlUsers) {
    const existing = controlDb.prepare('SELECT 1 FROM user_projects WHERE user_id=? AND project_id=?').get(cu.id, demoRow.id);
    if (!existing) {
      controlDb.prepare('INSERT INTO user_projects (user_id, project_id, is_default) VALUES (?,?,1)').run(cu.id, demoRow.id);
    }
  }
  console.log(`已给 ${allControlUsers.length} 个用户分配 demo 项目`);

  controlDb.close();
  console.log('=== 迁移完成 ===');
  console.log('下一步：启动服务，用现有账号 + demo 项目登录验证');
}

main();
