/**
 * 登录失败锁定
 *
 * 规则（默认值见 config.js:LOGIN_LOCK_DEFAULTS，可在参数设置里覆盖）：
 *   - 连续失败达到 threshold 次开始锁定，之后每多错一次进一档
 *   - 阶梯 [60,300,900,3600,86400] 秒，超出档位按最后一档封顶
 *   - 登录成功清零；距最后一次失败超过 resetHours 且未锁定，计数自然归零
 *   - 锁定期内的请求只拒绝、不累加计数（否则攻击者可把 1 分钟锁刷成永久锁）
 *
 * 时间一律交给 SQLite 计算（datetime('now') / julianday），不在 Node 里做时间运算，
 * 避免宿主时区与库内时间口径错位。
 */
const db = require('../db');
const { LOGIN_LOCK_DEFAULTS } = require('../config');

const POLICY_KEY = 'login_lock_policy';

/**
 * 用户名身份键：一律 trim + 转小写。
 * 库里保留用户输入的原始大小写用于显示，但「是不是同一个人」只按小写判断，
 * 否则 Admin / admin 会算成两个账号，计数各记一半，锁也锁不住、查也查不准。
 */
const normUser = u => String(u == null ? '' : u).trim().toLowerCase();

const clampInt = (v, min, max, def) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
};

function normalizeLadder(v) {
  if (!Array.isArray(v)) return LOGIN_LOCK_DEFAULTS.ladder.slice();
  const arr = v
    .map(n => Number(n))
    .filter(n => Number.isFinite(n) && n > 0 && n <= 7 * 86400)
    .map(n => Math.round(n));
  return arr.length ? arr : LOGIN_LOCK_DEFAULTS.ladder.slice();
}

/** 当前生效的策略：params 表覆盖默认值，非法项逐项回落 */
function getPolicy() {
  let saved = {};
  try {
    const row = db.prepare('SELECT value FROM params WHERE key=?').get(POLICY_KEY);
    if (row && row.value) saved = JSON.parse(row.value) || {};
  } catch (e) { /* 配置损坏时整份回落默认值，不影响登录 */ }

  const d = LOGIN_LOCK_DEFAULTS;
  return {
    enabled: saved.enabled !== false,
    threshold: clampInt(saved.threshold, 1, 10, d.threshold),
    ladder: normalizeLadder(saved.ladder),
    resetHours: clampInt(saved.resetHours, 1, 720, d.resetHours),
    ipLimit: clampInt(saved.ipLimit, 3, 500, d.ipLimit),
    ipWindowMin: clampInt(saved.ipWindowMin, 1, 1440, d.ipWindowMin),
  };
}

/** 保存策略（调用方需已通过 settings:edit 权限校验）。返回保存后的完整策略。 */
function setPolicy(next) {
  const merged = { ...getPolicy(), ...(next || {}) };
  if (typeof merged.enabled !== 'boolean') {
    const e = new Error('登录保护开关取值无效'); e.invalid = true; throw e;
  }
  const threshold = Number(merged.threshold);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 10) {
    const e = new Error('锁定阈值需为 1-10 的整数'); e.invalid = true; throw e;
  }
  const ladder = normalizeLadder(merged.ladder);
  if (ladder.length !== (merged.ladder || []).length) {
    const e = new Error('锁定时长需为大于 0 的秒数'); e.invalid = true; throw e;
  }
  const resetHours = Number(merged.resetHours);
  if (!Number.isInteger(resetHours) || resetHours < 1 || resetHours > 720) {
    const e = new Error('计数重置时长需为 1-720 小时'); e.invalid = true; throw e;
  }
  const value = JSON.stringify({
    enabled: merged.enabled, threshold, ladder, resetHours,
    ipLimit: merged.ipLimit, ipWindowMin: merged.ipWindowMin,
  });
  db.prepare(`INSERT INTO params (key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(POLICY_KEY, value);
  return getPolicy();
}

/**
 * 查询账号当前是否处于锁定期。
 * @returns {{locked:boolean, retryAfter:number, failed:number}}
 */
function lockState(username) {
  const p = getPolicy();
  if (!p.enabled) return { locked: false, retryAfter: 0, failed: 0 };
  const row = db.prepare(`SELECT failed, locked_until,
      CAST(strftime('%s', locked_until) - strftime('%s','now') AS INTEGER) AS rem
    FROM login_attempts WHERE username=?`).get(normUser(username));
  if (!row || !row.locked_until) return { locked: false, retryAfter: 0, failed: row ? row.failed : 0 };
  const rem = Number(row.rem) || 0;
  if (rem <= 0) return { locked: false, retryAfter: 0, failed: row.failed };
  return { locked: true, retryAfter: rem, failed: row.failed };
}

/**
 * 记一次密码错误。调用方必须已确认「当前未锁定」——锁定期内不调用本函数。
 * 计数自增、阈值判断、阶梯锁定放在同一事务里，并发写入时 SQLite 串行化避免档位错乱。
 * @returns {{failed:number, locked:boolean, retryAfter:number, attemptsLeft:number}}
 */
function registerFailure(username) {
  const p = getPolicy();
  if (!p.enabled) return { failed: 0, locked: false, retryAfter: 0, attemptsLeft: 0 };
  const key = normUser(username);

  // 整个流程放在一个事务内：自增计数 → 判断阈值 → 设置锁定时间
  // 并发错误登录时 SQLite 写锁串行化，避免两个请求读到同一 failed 值后各自设锁
  return db.transaction(() => {
    // 自增 + 自然衰减放在同一条语句里：距上次失败超过 resetHours 就从 1 重新数，
    // 避免「上个月错三次，今天手滑一次直接锁一小时」。
    const info = db.prepare(`UPDATE login_attempts
        SET failed = CASE
              WHEN last_failed <> '' AND julianday('now') - julianday(last_failed) >= ?
                THEN 1
              ELSE failed + 1 END,
            last_failed = datetime('now'),
            locked_until = ''
      WHERE username = ?`).run(p.resetHours / 24, key);
    if (!info.changes) {
      db.prepare(`INSERT INTO login_attempts (username, failed, last_failed)
        VALUES (?, 1, datetime('now'))`).run(key);
    }
    const row = db.prepare('SELECT failed FROM login_attempts WHERE username=?').get(key);
    const failed = row.failed;

    if (failed < p.threshold) {
      return { failed, locked: false, retryAfter: 0, attemptsLeft: p.threshold - failed };
    }
    const step = Math.min(failed - p.threshold, p.ladder.length - 1);
    const seconds = p.ladder[step];
    db.prepare(`UPDATE login_attempts SET locked_until = datetime('now', ?) WHERE username=?`)
      .run(`+${seconds} seconds`, key);
    return { failed, locked: true, retryAfter: seconds, attemptsLeft: 0 };
  })();
}

/** 登录成功 / 管理员解锁：计数清零 */
function clear(username) {
  db.prepare('DELETE FROM login_attempts WHERE username=?').run(normUser(username));
}

/** 批量取锁定剩余秒数（用户管理列表用）。键统一小写，调用方按 normUser 对齐 */
function lockRemainMap() {
  const map = new Map();
  db.prepare(`SELECT username,
      CAST(strftime('%s', locked_until) - strftime('%s','now') AS INTEGER) AS rem
    FROM login_attempts WHERE locked_until <> ''`).all()
    .forEach(r => {
      const n = Math.max(0, Number(r.rem) || 0);
      if (n > 0) map.set(normUser(r.username), n);
    });
  return map;
}

// ==================== IP 层限流（内存） ====================
// 只用于挡「换着用户名挨个试」的扫描：账号锁定按用户名生效，换 IP 绕不过；
// IP 计数则挡同一来源的批量尝试。进程重启即清零，不需要持久化。
const ipHits = new Map();

function sweepIpHits(windowMs) {
  const now = Date.now();
  for (const [ip, hit] of ipHits) {
    if (now - hit.t > windowMs) ipHits.delete(ip);
  }
}

/** @returns {{blocked:boolean, retryAfter:number}} */
function ipState(ip) {
  const p = getPolicy();
  if (!p.enabled) return { blocked: false, retryAfter: 0 };
  const hit = ipHits.get(ip);
  if (!hit) return { blocked: false, retryAfter: 0 };
  const windowMs = p.ipWindowMin * 60000;
  const elapsed = Date.now() - hit.t;
  if (elapsed > windowMs) { ipHits.delete(ip); return { blocked: false, retryAfter: 0 }; }
  if (hit.n >= p.ipLimit) {
    return { blocked: true, retryAfter: Math.max(1, Math.ceil((windowMs - elapsed) / 1000)) };
  }
  return { blocked: false, retryAfter: 0 };
}

function noteIpFailure(ip) {
  const p = getPolicy();
  if (!p.enabled) return;
  const windowMs = p.ipWindowMin * 60000;
  const now = Date.now();
  const hit = ipHits.get(ip);
  if (!hit || now - hit.t > windowMs) ipHits.set(ip, { t: now, n: 1 });
  else hit.n++;
  // 防止 Map 无界增长：超过阈值时清掉过期项 + 压缩到合理规模
  if (ipHits.size > 5000) {
    sweepIpHits(windowMs);
    // 清完过期项后如果还大，只保留最近 2000 条（按时间降序删最旧的）
    if (ipHits.size > 2000) {
      const sorted = [...ipHits.entries()].sort((a, b) => b[1].t - a[1].t);
      ipHits.clear();
      sorted.slice(0, 2000).forEach(([k, v]) => ipHits.set(k, v));
    }
  }
}

// 定时清理：每 60 秒扫一次过期 IP 记录，避免无活跃流量时 Map 长期滞留无效条目
const IP_SWEEP_INTERVAL_MS = 60_000;
const _ipSweepTimer = setInterval(() => {
  try {
    const p = getPolicy();
    sweepIpHits(p.ipWindowMin * 60000);
  } catch (e) { /* 清理失败不影响主流程 */ }
}, IP_SWEEP_INTERVAL_MS);
_ipSweepTimer.unref(); // 不阻止进程退出

module.exports = {
  getPolicy, setPolicy, normUser,
  lockState, registerFailure, clear, lockRemainMap,
  ipState, noteIpFailure,
};
