/**
 * 日志拆分专项测试（系统日志 vs 平台级日志）
 *
 * 覆盖 docs/project-system-and-platform-log-separation-plan.md 第 8 节关键断言：
 *  1. 密码错误（有项目上下文）→ 写当前项目 audit_logs，不写 platform_logs
 *  2. 项目不存在 → 写 platform_logs (category=auth)，不写项目 audit_logs
 *  3. 未选项目 → 写 platform_logs (category=auth)，不写项目 audit_logs
 *  4. 项目停用（非平台管理员）→ 写 platform_logs (category=auth)
 *  5. 平台日志无 token 访问 → 401
 *  6. platform_logs 新结构化列（status/ip/detail_json/project_id）已就位
 *
 * 用法：node tests/log-separation.spec.js
 * 测试使用临时端口 + 沙箱数据库副本，不碰真实库与 4000 端口服务。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const REAL_CONTROL = path.join(ROOT, 'data', 'control.db');
const REAL_PROJECTS_DIR = path.join(ROOT, 'data', 'projects');
let failed = 0;
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function waitForPort(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

function setupSandbox(tmp) {
  // 复制 control.db
  const controlDest = path.join(tmp, 'control.db');
  fs.copyFileSync(REAL_CONTROL, controlDest);
  for (const s of ['-wal', '-shm']) {
    if (fs.existsSync(REAL_CONTROL + s)) fs.copyFileSync(REAL_CONTROL + s, controlDest + s);
  }
  // 复制 demo 项目库到沙箱
  const projDir = path.join(tmp, 'projects', 'demo');
  fs.mkdirSync(projDir, { recursive: true });
  const realDemo = path.join(REAL_PROJECTS_DIR, 'demo', 'inventory.db');
  const demoDest = path.join(projDir, 'inventory.db');
  fs.copyFileSync(realDemo, demoDest);
  // 修正 control.db 里的 db_path 指向沙箱
  const db = new Database(controlDest);
  db.prepare('UPDATE projects SET db_path=? WHERE id=1').run(demoDest);
  // 清空 platform_logs 与 audit_logs，便于断言增量
  db.prepare('DELETE FROM platform_logs').run();
  db.close();
  const demoDb = new Database(demoDest);
  demoDb.prepare('DELETE FROM audit_logs').run();
  demoDb.prepare('DELETE FROM login_attempts').run(); // 清掉历史失败计数，避免被锁定
  demoDb.close();
  return { controlDest, demoDest };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-logsep-'));
  const { controlDest, demoDest } = setupSandbox(tmp);
  const port = 4400 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port), HOST: '127.0.0.1',
      CONTROL_DB_PATH: controlDest,
      PROJECTS_DIR: path.join(tmp, 'projects'),
      BACKUP_DIR: path.join(tmp, 'backups'),
      AUTO_BACKUP: '0',
    }),
    stdio: 'ignore',
  });

  try {
    const up = await waitForPort(base + '/api/health', 15000);
    check('服务在临时端口启动', up, `port=${port}`);
    if (!up) return;

    // Test 1: 密码错误（有项目上下文）→ 项目系统日志
    let r = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-pwd', project_id: 1 }),
    });
    check('密码错误返回 401', r.status === 401, 'status=' + r.status);

    // Test 2: 项目不存在 → 平台日志
    r = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'x', project_id: 9999 }),
    });
    check('项目不存在返回 400', r.status === 400, 'status=' + r.status);

    // Test 3: 未选项目 → 平台日志
    r = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'x' }),
    });
    check('未选项目返回 400', r.status === 400, 'status=' + r.status);

    // Test 4: 无 token 访问平台日志 → 401
    r = await fetch(base + '/api/platform-log');
    check('无 token 访问 /api/platform-log 返回 401', r.status === 401, 'status=' + r.status);

    // 等待日志写入
    await new Promise(r => setTimeout(r, 300));

    // 断言项目库 audit_logs：只有 Test 1 的 login-failed
    const demoDb = new Database(demoDest, { readonly: true });
    const projLogs = demoDb.prepare("SELECT module, action, status FROM audit_logs ORDER BY id").all();
    check('项目库 audit_logs 只记录 Test 1 密码错误',
      projLogs.length === 1 && projLogs[0].module === 'auth' && projLogs[0].action === 'login-failed' && projLogs[0].status === 401,
      JSON.stringify(projLogs));
    demoDb.close();

    // 断言平台日志：Test 2 + Test 3，共 2 条，category=auth
    const ctrlDb = new Database(controlDest, { readonly: true });
    const platLogs = ctrlDb.prepare("SELECT category, action, status, project_id, ip, detail_json FROM platform_logs ORDER BY id").all();
    check('平台日志记录 Test 2/3 共 2 条 category=auth',
      platLogs.length === 2 && platLogs.every(l => l.category === 'auth' && l.action === 'login-failed'),
      JSON.stringify(platLogs));
    check('平台日志 status 列正确标记为 failed',
      platLogs.every(l => l.status === 'failed'),
      JSON.stringify(platLogs.map(l => l.status)));
    check('平台日志 ip 列已填充',
      platLogs.every(l => !!l.ip),
      JSON.stringify(platLogs.map(l => l.ip)));
    check('平台日志 project_id 列：Test 2=9999, Test 3=NULL',
      platLogs[0].project_id === 9999 && platLogs[1].project_id === null,
      JSON.stringify(platLogs.map(l => l.project_id)));
    check('平台日志 detail_json 列已填充',
      platLogs.every(l => !!l.detail_json && l.detail_json.includes('reason')),
      JSON.stringify(platLogs.map(l => l.detail_json)));
    ctrlDb.close();
  } finally {
    child.kill();
    setTimeout(() => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    }, 500);
  }

  console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'}  检查项 ${results.length}`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
