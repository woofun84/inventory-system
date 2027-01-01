/**
 * 自动覆盖式备份
 *
 * 设计要点：
 *  1. 频率由管理员在「参数设置」里选择：每小时 / 每天 / 每周（每天、每周可指定具体时刻，每周可指定星期）。
 *  2. 每次执行都覆盖同一份文件 backups/{project_code}/auto-backup-{project_code}-latest.zip（多租户按项目隔离），
 *     文件名带项目 code 前缀，下载到本地可直观看出归属；
 *     只保留最新一份，不产生历史备份堆积；危险操作（清库 / 恢复）前的临时备份仍走 settings-ops.js 的时间戳命名。
 *  3. 配置存在 params 表（key = auto_backup），运行状态（last_run_at/last_error）单独存
 *    key = auto_backup_state，避免每次备份都覆写配置；读时兼容旧版本把状态混在配置里的格式。
 *    配置与状态都落在「当前项目业务库」，不同项目互不影响；重启后若发现已过期会立即补一次。
 *  4. 备份包与手动下载一致：数据库快照 + 物料图片 + manifest，先写 .tmp 再改名替换，
 *     避免写入中途留下半个文件。旧版本留下的 auto-backup-latest.db 不会被自动删除。
 *  5. 定时任务由 server.js 启动时调用 start() 注册，进程内单实例。
 *     多租户下 tick 遍历所有 active 项目，在各自项目上下文（runWithProject）内执行一次，
 *     因此自动备份天然按项目隔离，不会因「后台任务无项目上下文」而写到统一目录。
 */
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const db = require('../db');
const audit = require('./audit');
const controlDb = require('../control-db');
const images = require('./material-images');
const { runWithProject } = require('./project-context');

const { BACKUP_DIR } = require('../config');
const PARAM_KEY = 'auto_backup';
const STATE_KEY = 'auto_backup_state';
const TICK_MS = 30 * 1000;

const MODES = ['hourly', 'daily', 'weekly'];
// 一周从周日开始，与前端下拉顺序一致
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

const DEFAULTS = {
  enabled: false,
  mode: 'daily',
  hour: 2,
  minute: 0,
  weekday: 1,
  last_run_at: 0,
  last_error: '',
};

// 备份目录按项目隔离（阶段八）：backups/{project_code}/
// 与 settings-ops.js 的 backupDir() 同一口径；必须在项目上下文内调用。
// 这里不引入 settings-ops 反向依赖，直接按项目上下文解析目录。
function backupDir() {
  const pid = require('./project-context').getCurrentProjectId();
  if (!pid) throw new Error('缺少项目上下文：无法定位当前项目自动备份目录');
  const row = controlDb.prepare("SELECT project_code FROM projects WHERE id=? AND deleted_at=''").get(pid);
  if (row && row.project_code) return path.join(BACKUP_DIR, row.project_code);
  throw new Error('项目不存在或已删除：' + pid);
}

// 备份文件名按项目 code 前缀（下载到本地可直观看出归属；目录已按项目隔离，文件名再带 code 双保险）
function fileName() {
  const pid = require('./project-context').getCurrentProjectId();
  if (!pid) throw new Error('缺少项目上下文：无法定位当前项目自动备份文件名');
  const row = controlDb.prepare("SELECT project_code FROM projects WHERE id=? AND deleted_at=''").get(pid);
  if (!row || !row.project_code) throw new Error('项目不存在或已删除：' + pid);
  return `auto-backup-${row.project_code}-latest.zip`;
}

function targetFile() {
  return path.join(backupDir(), fileName());
}

// 列出所有启用且未删除的项目（定时任务遍历用）：id + project_code
function listActiveProjects() {
  try {
    return controlDb.prepare(
      "SELECT id, project_code FROM projects WHERE status='active' AND deleted_at='' ORDER BY id"
    ).all();
  } catch (e) {
    return [];
  }
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

// 读取设置：配置为 auto_backup，运行状态为 auto_backup_state；
// 兼容旧版本把 last_run_at/last_error 混在配置里的格式（独立 key 缺字段时取配置里的旧值）。
// 任何字段非法都回落默认值，配置损坏不影响系统启动。
function read() {
  let saved = {};
  let state = {};
  try {
    const row = db.prepare('SELECT value FROM params WHERE key=?').get(PARAM_KEY);
    if (row && row.value) saved = JSON.parse(row.value) || {};
  } catch (e) { /* 配置损坏时用默认值 */ }
  try {
    const row = db.prepare('SELECT value FROM params WHERE key=?').get(STATE_KEY);
    if (row && row.value) state = JSON.parse(row.value) || {};
  } catch (e) { /* 状态损坏时用默认值 */ }
  const lastRun = state.last_run_at !== undefined ? state.last_run_at : saved.last_run_at;
  const lastErr = state.last_error !== undefined ? state.last_error : saved.last_error;
  return {
    enabled: !!saved.enabled,
    mode: MODES.includes(saved.mode) ? saved.mode : DEFAULTS.mode,
    hour: clampInt(saved.hour, 0, 23, DEFAULTS.hour),
    minute: clampInt(saved.minute, 0, 59, DEFAULTS.minute),
    weekday: WEEKDAYS.includes(Number(saved.weekday)) ? Number(saved.weekday) : DEFAULTS.weekday,
    last_run_at: clampInt(lastRun, 0, Number.MAX_SAFE_INTEGER, 0),
    last_error: typeof lastErr === 'string' ? lastErr : '',
  };
}

// prepared statement 按当前项目库缓存（与 audit.js cacheForDb 同思路）：
// better-sqlite3 的 statement 绑定在「生成它的连接」上，多租户下 db 是按上下文切换的代理，
// 若用单一全局 statement，首次写入后永远绑在首个项目库连接，后续项目会把配置写到错库。
const stmtCache = new Map(); // db.name → upsertParam
function upsertParam() {
  const key = db.name || 'default';
  let s = stmtCache.get(key);
  if (!s) {
    s = db.prepare(`INSERT INTO params (key, value) VALUES (?, ?)
                      ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
    stmtCache.set(key, s);
  }
  return s;
}

// 写入时拆分：运行态只写 auto_backup_state，配置只写 auto_backup（不再被运行态频繁覆写）
function write(next) {
  const s = { ...read(), ...next };
  const cfg = {
    enabled: s.enabled, mode: s.mode, hour: s.hour, minute: s.minute, weekday: s.weekday,
  };
  const state = { last_run_at: s.last_run_at, last_error: s.last_error };
  const up = upsertParam();
  db.transaction(() => {
    up.run(PARAM_KEY, JSON.stringify(cfg));
    up.run(STATE_KEY, JSON.stringify(state));
  })();
  return s;
}

// 由前端提交的字段更新设置（只接受白名单字段）
function save(input) {
  const patch = {};
  if (input.enabled !== undefined) patch.enabled = !!input.enabled;
  if (input.mode !== undefined) {
    if (!MODES.includes(input.mode)) {
      const e = new Error('备份频率无效'); e.en = 'Invalid backup frequency'; e.invalid = true; throw e;
    }
    patch.mode = input.mode;
  }
  if (input.hour !== undefined) patch.hour = clampInt(input.hour, 0, 23, DEFAULTS.hour);
  if (input.minute !== undefined) patch.minute = clampInt(input.minute, 0, 59, DEFAULTS.minute);
  if (input.weekday !== undefined) {
    const wd = Number(input.weekday);
    if (!WEEKDAYS.includes(wd)) {
      const e = new Error('星期取值无效'); e.en = 'Invalid day of week'; e.invalid = true; throw e;
    }
    patch.weekday = wd;
  }
  return write(patch);
}

// 下一次应执行的时刻（毫秒）；未启用时返回 0
function nextRunAt(s, from) {
  if (!s.enabled) return 0;
  const base = from || Date.now();
  if (s.mode === 'hourly') {
    const anchor = s.last_run_at || base;
    return anchor + 3600 * 1000 > base ? anchor + 3600 * 1000 : base;
  }
  // daily / weekly：按「本地时刻」匹配
  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const d = new Date(base);
    d.setDate(d.getDate() + dayOffset);
    d.setHours(s.hour, s.minute, 0, 0);
    if (d.getTime() <= base) continue;
    if (s.mode === 'weekly' && d.getDay() !== s.weekday) continue;
    return d.getTime();
  }
  return 0;
}

// 是否到了执行时刻：
//  - hourly：距上次执行满 1 小时（没执行过则立即执行）
//  - daily：今天的 HH:MM 已过，且上次执行早于今天的 HH:MM
//  - weekly：今天是选定星期且满足上面同一条
function isDue(s, now) {
  if (!s.enabled) return false;
  const t = now || Date.now();
  if (s.mode === 'hourly') return !s.last_run_at || t - s.last_run_at >= 3600 * 1000;
  const target = new Date(t);
  target.setHours(s.hour, s.minute, 0, 0);
  if (s.mode === 'weekly' && target.getDay() !== s.weekday) return false;
  if (t < target.getTime()) return false;
  return !s.last_run_at || s.last_run_at < target.getTime();
}

// 执行一次覆盖式备份，返回 { file, size, at }。
// 打包放到 worker 线程，主线程只做文件改名/状态写入，避免大库备份时阻塞 HTTP 请求。
// tmp 文件路径加进程 PID + 毫秒后缀，避免部署重启时旧进程 worker 与新进程 runNow 撞路径。
// dest 由调用方传入（路由按项目上下文算出目录，定时任务走默认目录），worker 线程无项目上下文。
//
// worker 无项目上下文：db 代理走 AsyncLocalStorage 不跨 worker_threads 传递，
// 不能让 worker 里调 createPackage（内部 VACUUM INTO 会抛「缺少项目上下文」）。
// 由主线程在项目上下文里先 VACUUM INTO 导出 db 快照到 tmp 文件，再把快照路径 + 图片目录传给 worker，
// worker 只做 ZIP 打包（纯文件 IO，不需要 db 上下文）。
async function runNow(dest) {
  const finalDest = dest || targetFile();
  await fs.promises.mkdir(path.dirname(finalDest), { recursive: true });
  // 用 PID + 毫秒时间戳做唯一 tmp 名，防止多进程/多实例同时跑时路径冲突
  const tmp = `${finalDest}.${process.pid}.${Date.now()}.tmp`;
  const dbSnapshot = `${finalDest}.${process.pid}.${Date.now()}.snapshot.db`;
  await fs.promises.rm(tmp, { force: true });
  try {
    // 主线程在当前项目上下文里先导出 db 快照（VACUUM INTO 走 db 代理，有项目上下文）
    // 同时列出图片文件（currentDir 也是项目上下文相关），把结果传给 worker
    db.prepare('VACUUM INTO ?').run(dbSnapshot);
    const imageFiles = images.listFiles().map(f => ({ name: f.name, abs: f.abs, size: f.size, mtime: f.mtimeMs }));
    await new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'backup-worker.js'), {
        workerData: { dest: tmp, dbSnapshot, imageFiles },
      });
      let settled = false;
      const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      worker.on('message', msg => {
        if (msg && msg.ok) done(resolve, msg.result);
        else done(reject, new Error((msg && msg.error) || '自动备份失败'));
      });
      worker.on('error', err => done(reject, err));
      worker.on('exit', code => { if (code !== 0) done(reject, new Error('备份工作线程异常退出：' + code)); });
    });
    // worker 完成后先确认 tmp 文件存在且非空（防止偶发 ENOENT：worker 写了但主线程看不到）
    let stat;
    try { stat = await fs.promises.stat(tmp); }
    catch (e) { throw new Error('备份文件未生成（路径不可见）'); }
    if (!stat || stat.size === 0) throw new Error('备份文件为空');
    await fs.promises.rename(tmp, finalDest);
    const destStat = await fs.promises.stat(finalDest);
    const at = Date.now();
    write({ last_run_at: at, last_error: '' });
    return { file: path.basename(finalDest), size: destStat.size, at };
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    await fs.promises.rm(dbSnapshot, { force: true }).catch(() => {});
    write({ last_error: String(e.message || e) });
    throw e;
  }
}

// 供设置页展示的状态
function status() {
  const s = read();
  let exists = false; let size = 0; let mtime = 0;
  try {
    const stat = fs.statSync(targetFile());
    exists = true; size = stat.size; mtime = stat.mtimeMs;
  } catch (e) { /* 尚未生成 */ }
  // 状态矛盾清理：文件不存在时「最近备份时间」已无意义（可能是旧 state 残留或文件被外部删了），
  // 不返回 lastRunAt 给前端，避免界面同时显示「最近备份 2026-12-25」和「备份文件尚未生成」
  // 错误信息清理：lastError 是 e.message，含服务器 tmp 完整路径（如 /home/app/.../auto-backup.zip.12345.1700000000000.tmp），
  // 不直接外泄到前端界面；只保留人话原因，路径细节写服务端日志
  const cleanError = s.last_error
    ? String(s.last_error)
        .replace(/备份文件未生成（路径不可见）：[^\s]+/, '备份文件未生成')
        .replace(/备份文件为空：[^\s]+/, '备份文件为空')
        .replace(/备份工作线程异常退出：[^\s]+/, '备份工作线程异常退出')
        .replace(/[^\s]*\.tmp\b/g, '备份文件')
    : '';
  if (s.last_error) console.error('[auto-backup] last_error (redacted for UI):', s.last_error);
  return {
    enabled: s.enabled,
    mode: s.mode,
    hour: s.hour,
    minute: s.minute,
    weekday: s.weekday,
    lastRunAt: exists ? (s.last_run_at || 0) : 0,
    lastError: exists ? '' : cleanError,
    file: fileName(),
    exists,
    size,
    mtime,
    nextRunAt: nextRunAt(s),
  };
}

let timer = null;
let running = false;

// 在指定项目上下文内执行一次自动备份：读项目库配置 → 判到期 → 备份 → 写状态。
// runNow()/read()/write()/audit.record() 全部通过 db 代理落到当前项目库，
// targetFile() 也按当前项目上下文解析到 backups/{code}/。
async function backupOneInContext() {
  let s;
  try { s = read(); } catch (e) { return; }
  if (!isDue(s)) return;
  const r = await runNow();
  audit.record({
    username: 'system', name: 'system', role: 'system', module: 'settings', action: 'auto-backup',
    target: r.file, method: 'AUTO', path: '/api/settings/backup/auto',
    status: 200, level: 'info', source: 'system',
    detail: { key: 'audit_detail_auto_backup', params: { file: r.file } },
  });
  console.log(`自动备份完成: ${r.file} (${r.size} bytes)`);
}

async function tick() {
  if (running) return;
  running = true;
  try {
    const projects = listActiveProjects();
    if (projects.length === 0) {
      // 无 active 项目时不备份（多租户运行时无旧单库概念）。
      return;
    }
    for (const p of projects) {
      try {
        await runWithProject(p.id, () => backupOneInContext());
      } catch (e) {
        console.error(`项目 ${p.project_code} 自动备份异常:`, e.message);
      }
    }
  } catch (e) {
    console.error('自动备份任务异常:', e.message);
  } finally {
    running = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
  // 启动后先判一次：停机期间错过的周期立即补上
  setTimeout(tick, 3 * 1000);
}

module.exports = { save, runNow, status, start };
