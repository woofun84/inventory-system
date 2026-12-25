/**
 * 审计埋点中间件
 *
 * 对所有 /api 下的写操作（POST/PUT/PATCH/DELETE）在响应结束时落一条审计日志：
 * 记录操作者、模块、动作、对象、路径、IP、HTTP 状态与请求摘要。
 * 只读请求（GET）不记录，避免噪音。
 *
 * 同时：管理类模块（物料/供应商/参数/用户）的成功写操作会镜像一份到中央库
 * platform_logs，供平台日志页面统一查看。单据流水类模块（inbound/outbound/purchase/
 * returns/stocktake）不镜像，避免高频业务流水淹没平台日志。
 */
const { record, summarize } = require('../services/audit');
const { clientIp } = require('../utils/client-ip');
const db = require('../db');
const platformLog = require('../services/platform-log');
const { getCurrentProjectId } = require('../services/project-context');

// 镜像到平台统一日志的模块类别（仅管理类活动，不含单据流水；users 已由路由显式记录）。
// key 必须与 resolveModule 返回的模块名一致（params 路由归 settings 模块）。
const PLATFORM_MIRROR = {
  materials: 'project',
  suppliers: 'project',
  settings: 'setting',
};

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const METHOD_ACTION = { POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' };

// 路径末段若为这些词，视为"动作/子资源"，不算对象标识
const VERBS = ['confirm', 'batch'];
const NON_TARGET = new Set([...VERBS, 'login', 'change-password', 'next-no', 'next-code', 'docs', 'lines', 'no-rules', 'me', 'orders', 'contracts']);

// 路径首段 → 权限模块名（与 permissions.js 的模块键保持一致）
const PATH_MODULE = {
  auth: 'auth',
  users: 'users',
  materials: 'materials',
  suppliers: 'suppliers',
  inbound: 'inbound',
  'inbound-docs': 'inbound',
  outbound: 'outbound',
  'outbound-docs': 'outbound',
  returns: 'returns',
  purchase: 'purchase',
  stocktakes: 'stocktake',
  params: 'settings',
};

// 路径中无对象标识时，从请求体里找业务主键
const ID_FIELDS = ['doc_no', 'stocktake_no', 'po_no', 'contract_no', 'gin_no', 'grn_no', 'code', 'username'];

function pickTarget(segs, body) {
  for (let i = segs.length - 1; i >= 2; i--) {
    if (!NON_TARGET.has(segs[i])) return segs[i];
  }
  if (body && typeof body === 'object') {
    for (const f of ID_FIELDS) if (body[f]) return String(body[f]);
  }
  return '';
}

// 单据类型 → 审计归口模块
// 采购退货（入库账本）/ 领料退库（出库账本）统一记为 returns，
// 其余单据类型保持 inbound / outbound；历史审计记录不回溯改写。
const RETURN_TXN_TYPES = new Set(['采购退货', '零星退货', '领料退库']);
const DOC_TABLES = { 'inbound-docs': 'inbound_docs', 'outbound-docs': 'outbound_docs' };

function docTxnType(res0, segs, body) {
  const table = DOC_TABLES[res0];
  if (!table) return '';
  // 创建时单据号可能由服务端生成，先看请求体里的 txn_type
  const bodyType = body && typeof body.txn_type === 'string' ? body.txn_type : '';
  if (bodyType) return bodyType;

  // 其余按路径中的单据号查库（如 /api/inbound-docs/RET-xxx/confirm）
  let docNo = segs[2] && !NON_TARGET.has(segs[2]) ? segs[2] : '';
  if (!docNo && body && body.doc_no) docNo = String(body.doc_no);
  if (!docNo) return '';
  try {
    const row = db.prepare(`SELECT txn_type FROM ${table} WHERE doc_no=?`).get(docNo);
    return row ? row.txn_type : '';
  } catch (e) {
    return '';
  }
}

function resolveModule(res0, segs, body) {
  if (RETURN_TXN_TYPES.has(docTxnType(res0, segs, body))) return 'returns';
  return PATH_MODULE[res0] || res0;
}

function auditMiddleware(req, res, next) {
  if (!WRITE_METHODS.has(req.method) || !req.path.startsWith('/api/')) return next();
  // 设置页运维接口由路由自行写审计（含自动备份文件名），这里跳过避免重复/被清库覆盖
  if (req.path.startsWith('/api/settings/')) return next();
  // 清空日志由路由在清空后自行补写一条，这里跳过避免重复
  if (req.path === '/api/audit-logs') return next();
  // 退出登录只是撤销会话，不属于业务写操作
  if (req.path === '/api/auth/logout') return next();
  // 物料批量新增由路由逐条写审计（一条物料一条 create），这里跳过避免重复
  if (req.path === '/api/materials/batch') return next();
  res.on('finish', () => {
    try {
      // 路由已写过更精确的审计（如物料编码变更：旧码 → 新码），这里不再重复记一条
      if (req.skipGenericAudit) return;
      const segs = req.path.split('/').filter(Boolean); // ['api','materials','CB-0001']
      // 更正确认由路由自行写审计（含原/新数量快照），避免重复记录
      if (segs[segs.length - 1] === 'confirm-correction') return;
      const res0 = segs[1] || '';
      const body = req.body;
      const module = resolveModule(res0, segs, body);

      let action = METHOD_ACTION[req.method] || req.method.toLowerCase();
      for (let i = segs.length - 1; i >= 2; i--) {
        if (VERBS.includes(segs[i])) { action = segs[i]; break; }
      }
      if (res0 === 'auth' && segs[2] === 'login') action = 'login';
      if (res0 === 'auth' && segs[2] === 'change-password') action = 'change-password';

      const u = req.user || {};
      const entry = {
        user_id: u.id || null,
        username: u.username || (body && body.username) || '',
        name: u.name || '',
        role: u.role || '',
        module,
        action,
        target: req.auditTarget || pickTarget(segs, body),
        method: req.method,
        path: req.originalUrl.split('?')[0],
        ip: clientIp(req),
        status: res.statusCode,
        level: 'info', source: 'user',
        detail: (action === 'login' || action === 'change-password') ? '' : summarize(body),
      };

      // 无项目上下文（如项目不存在的登录失败、未选项目）时，项目库 audit_logs 不可写，
      // 改写中央库 platform_logs，避免认证失败事件丢失与服务日志污染。
      const hasProjectCtx = !!getCurrentProjectId();
      if (hasProjectCtx) {
        record(entry);
      } else {
        platformLog.record({
          actor: entry.username || entry.target || 'anonymous',
          category: 'auth',
          action,
          target: entry.target || entry.path,
          description: `${entry.path} status=${entry.status} ip=${entry.ip}`,
        });
      }

      // 成功的管理类写操作镜像到中央库 platform_logs（仅 materials/suppliers/params）。
      // 4xx 以上失败不镜像，避免错误刷屏。
      const mirrorCat = PLATFORM_MIRROR[module];
      if (mirrorCat && res.statusCode < 400) {
        platformLog.record({
          actor: entry.username,
          category: mirrorCat,
          action,
          target: entry.target || module,
          description: entry.path,
        });
      }
    } catch (e) {
      console.error('审计埋点失败:', e.message);
    }
  });
  next();
}

module.exports = { auditMiddleware };
