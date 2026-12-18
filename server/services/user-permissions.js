/**
 * 用户级权限：默认值来自角色矩阵，管理员可在用户管理里按用户调整。
 *
 * 存储口径：user_permissions 中某用户的全部行 = 该用户的最终授权集合（完整覆盖，不做增量合并）。
 * user_perm_state 记录「该用户已初始化」，避免管理员把权限全部取消后重启又被角色默认值填回来。
 * admin 恒定拥有全部权限（不读取授权表），防止误操作把唯一管理员锁死。
 */
const db = require('../db');
const { MODULES, actionsOf, grantsOf } = require('../permissions');

// 用户管理本身不开放给非管理员，因此不在可勾选模块里
const GRANTABLE_MODULES = MODULES.filter(m => m !== 'users');

// 高危动作：默认只由 admin 持有，非 admin 即使拿到 users:* 也不能授予他人。
// 每一项旁边标注语义来源：审查意见 + permissions.js 里的注释说明。
const HAZARDOUS_ACTIONS = new Set([
  'settings:ops',       // 运维：备份/恢复/清库/重置/成本结转
  'settings:security',  // 安全：登录策略/锁定策略/密码策略
  'audit:delete',       // 清空全部系统日志
  'outbound:no_basis',  // 零成本依据确认出库
  'stocktake:no_basis', // 零成本依据确认盘点
  'returns:no_origin',  // 无原单退货
  'price:edit',         // 价格编辑
]);

// 把前端/接口传入的授权表收敛为合法集合（未知模块/动作直接丢弃）
// adminAllowed: 是否允许高危动作通过；默认 false（非 admin 委派时调用）
function normalizeGrants(input, { adminAllowed = false } = {}) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const m of GRANTABLE_MODULES) {
    const raw = input[m];
    if (!Array.isArray(raw)) continue;
    const allowed = actionsOf(m);
    const acts = [...new Set(raw.filter(a => {
      if (!allowed.includes(a)) return false;
      if (!adminAllowed && HAZARDOUS_ACTIONS.has(`${m}:${a}`)) return false;
      return true;
    }))];
    if (acts.length) out[m] = acts;
  }
  return out;
}

function rowsToGrants(rows) {
  const g = {};
  for (const r of rows) {
    if (!Array.isArray(g[r.module])) g[r.module] = [];
    g[r.module].push(r.action);
  }
  return g;
}

// 整表覆盖写入（与调用方的用户写入可嵌套为 savepoint）
function writeGrants(userId, grants) {
  const del = db.prepare('DELETE FROM user_permissions WHERE user_id=?');
  const ins = db.prepare('INSERT OR IGNORE INTO user_permissions (user_id, module, action) VALUES (?,?,?)');
  const mark = db.prepare("INSERT OR REPLACE INTO user_perm_state (user_id, seeded_at) VALUES (?, datetime('now'))");
  db.transaction(() => {
    del.run(userId);
    for (const [m, acts] of Object.entries(grants)) {
      for (const a of acts) ins.run(userId, m, a);
    }
    mark.run(userId);
  })();
  // 授权变更后立即失效，避免缓存里留着旧权限
  invalidateGrantsCache(userId);
}

// ==================== 授权读取缓存 ====================
// 鉴权中间件每个请求都要解析一次授权。授权只会经由本模块的写路径变更（writeGrants），
// 因此按用户缓存解析结果并在写后立即失效；另加短 TTL 兜住外部直接改库的情形。
const GRANTS_TTL_MS = 5000;
const grantsCache = new Map(); // userId -> { at, grants }

function invalidateGrantsCache(userId) {
  if (userId === undefined) grantsCache.clear();
  else grantsCache.delete(Number(userId));
}

// 按角色默认矩阵初始化/重置
function seedGrants(user) {
  writeGrants(user.id, grantsOf(user.role));
}

function grantsForUser(user) {
  if (!user) return {};
  // admin 恒定全量：不读授权表。
  // 授权表只写入「当时已定义的动作」，后续新增的动作（如 settings:security）不会回填到已初始化的行；
  // 一旦管理员改读授权表，就会永久缺失这些后加的动作；若被裁掉的是 users 模块则直接自锁
  // （进不了用户管理，也就无法在矩阵里恢复自己）。因此 admin 一律返回角色矩阵全量，
  // 授权表里的 admin 行只作为历史残留，不参与鉴权。
  if (user.role === 'admin') return grantsOf('admin');
  const uid = Number(user.id);
  const cached = grantsCache.get(uid);
  if (cached && Date.now() - cached.at < GRANTS_TTL_MS) return cached.grants;
  const rows = db.prepare('SELECT module, action FROM user_permissions WHERE user_id=?').all(uid);
  let grants;
  if (rows.length) {
    grants = rowsToGrants(rows);
  } else if (!db.prepare('SELECT 1 FROM user_perm_state WHERE user_id=?').get(uid)) {
    // 从未初始化：返回角色默认授权，但**不在读路径写库**。
    grants = grantsOf(user.role);
  } else {
    // 已初始化且当前为空 = 管理员把权限全部取消了
    grants = {};
  }
  grantsCache.set(uid, { at: Date.now(), grants });
  return grants;
}

module.exports = {
  GRANTABLE_MODULES,
  normalizeGrants,
  writeGrants,
  seedGrants,
  grantsForUser,
  invalidateGrantsCache,
};
