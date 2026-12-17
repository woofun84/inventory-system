/**
 * 采购管理 —— 采购单 / 合同 / 采购明细 / 到货履历
 *
 * 信息架构（对齐 ERP 采购管理范式）：
 *   1. 采购单：一张采购单一行（表头），明细在详情页维护
 *   2. 合同：独立档案表。采购单 ↔ 合同是多对多，
 *      真实归属以明细行 order_lines.contract_no 为准，
 *      采购单头的 contract_no 仅作新建明细时带出的「默认合同」
 *   3. 采购明细：行级综合查询（可按采购单 / 合同 / 综合三个入口），可下钻到到货履历
 *
 * 到货口径（services/stock.js）：
 *   优先按 inbound.order_line_id 精确核销；
 *   否则回退「采购单 + 物料 + 有效合同号」匹配（双方都带合同号时必须一致，避免同单同料跨合同串账）
 *
 * 操作日志：直接复用系统审计表 audit_logs（module='purchase', target=单号），
 *          与「系统日志」页面同源，避免再造一张重复的日志表。
 */
const express = require('express');
const db = require('../db');
const { requirePerm, hasGrant } = require('../middleware/auth');
const audit = require('../services/audit');
const costing = require('../services/costing');
const {
  getOrderLinesForInbound,
  getOrderLinesByContract,
  getPurchaseScopeLines,
  RECEIVED_BY_LINE,
  EFF_CONTRACT,
} = require('../services/stock');
const docno = require('../services/docno');
const { maskRows, requirePriceEdit } = require('../services/price-mask');
const { kwClause, kwClauseExpr } = require('../utils/search');
const { paging, orderBy, kpiScopeQuery, listResponse } = require('../utils/doc-list');
const { isBusy, busyBody } = require('../services/errors');

const { clientIp } = require('../utils/client-ip');

const router = express.Router();

// 采购写路径统一错误出口。
// 过账/改价会连锁重算库存流水，并发实例同时写时 SQLite 抛 SQLITE_BUSY，
// 必须转成 409 + 可读提示，不能把 "database is locked" 原文甩给用户。
// 业务错误保留 code / details，前端据此做行内红框（如 PO_LAST_LINE、PO_QTY_BELOW_RECEIVED）。
function writeFail(res, e) {
  if (isBusy(e)) return res.status(409).json(busyBody());
  const raw = String((e && e.code) || '');
  // 不把 SQLite 内部约束码（SQLITE_CONSTRAINT_FOREIGNKEY 等）直接甩给前端，
  // 转成可读提示；原始堆栈仍由全局错误中间件与审计留痕。
  if (raw.startsWith('SQLITE_')) {
    return res.status(400).json({
      error: '数据校验未通过：引用的物料 / 供应商 / 采购单不存在，或字段超出允许范围',
      code: 'DATA_CONSTRAINT',
    });
  }
  return res.status(400).json({
    error: (e && e.message) || '操作失败',
    ...(e && e.code ? { code: e.code } : {}),
    ...(e && e.details !== undefined ? { details: e.details } : {}),
  });
}

// 采购明细行的统一投影：带出采购单头信息、有效合同号、已到货数量、物料档案
const LINE_SEL = `
  SELECT ol.*, po.date AS po_date, po.supplier AS po_supplier, po.project, po.expected_date, po.manual_status,
         ${EFF_CONTRACT} AS contract_no_eff,
         ${RECEIVED_BY_LINE} AS received_qty,
         m.name AS material_name, m.spec AS material_spec, m.unit AS material_unit, m.brand AS material_brand,
         m.category AS material_category
  FROM order_lines ol
  LEFT JOIN purchase_orders po ON ol.po_no = po.po_no
  LEFT JOIN materials m ON ol.code = m.code`;

const r2 = v => Math.round(Number(v || 0) * 100) / 100;

// 计算单行的到货状态 / 逾期天数 / 未到数量
function enrichLine(l) {
  const ordered = Number(l.order_qty || 0);
  const received = Number(l.received_qty || 0);
  const closed = l.manual_status === '已关闭' || l.manual_status === '已取消';
  let status;
  if (closed) status = l.manual_status;
  else if (received <= 0) status = '未到货';
  else if (received + 0.0001 < ordered) status = '部分到货';
  else status = '已到货';

  let overdue = 0;
  if (l.expected_date && (status === '未到货' || status === '部分到货')) {
    const diff = Math.floor((Date.now() - new Date(l.expected_date).getTime()) / 86400000);
    overdue = diff > 0 ? diff : 0;
  }
  return {
    ...l,
    contract_no_eff: l.contract_no_eff || '',
    received_qty: received,
    unreceived_qty: r2(ordered - received),
    line_status: status,
    overdue_days: overdue,
  };
}

// 按采购单头汇总到货状态
function poDeliveryStatus(manualStatus, lines, receivedQty, orderQty) {
  if (manualStatus === '已关闭' || manualStatus === '已取消') return manualStatus;
  if (lines.length === 0) return '无明细';
  if (receivedQty <= 0) return '未到货';
  if (receivedQty + 0.0001 < orderQty) return '部分到货';
  return '已到货';
}

function overdueDaysOf(expectedDate, deliveryStatus) {
  if (!expectedDate || (deliveryStatus !== '未到货' && deliveryStatus !== '部分到货')) return 0;
  const diff = Math.floor((Date.now() - new Date(expectedDate).getTime()) / 86400000);
  return diff > 0 ? diff : 0;
}

// ==================== 关联单据（单据级，B 口径） ====================
// 粒度＝入库单头：一张单一行。
//
// 1) 是否出现：归属判定取并集 ——
//    采购单：单头 po_no 匹配，或该单任一入库明细行 po_no 匹配 / order_line_id 核销到该采购单；
//    合同  ：单头 contract_no 匹配，或任一明细行 contract_no 匹配 /
//            order_line_id 的有效合同（EFF_CONTRACT：行级合同优先、单头合同兜底）匹配。
//    两者取或的原因：单头可能为空而关系落在明细行，也可能反过来；只比单头或只比明细行都会漏。
//    外层 GROUP BY doc_no：多个条件同时命中同一张单只出现一次，不会重复。
//
// 2) 显示的数字：只统计「属于这张采购单/合同」的明细行，SUM(qty)/SUM(amount) 有符号
//    （采购退货行本身为负，按存储值如实返回，不取绝对值）。
//    若单据因单头匹配而入列、但没有任何属于本采购单/合同的明细行，数量金额为 0，
//    单据照列（line_count = 0），由前端标注「该单无本采购单/本合同明细」。
//
// 本列表只回答「哪些单据属于这张采购单/合同」，不参与库存与净到货统计；
// 因此草稿、作废单据同样返回，由前端用状态徽标与弱化样式区分。
function relatedInboundDocs(scope) {
  const key = scope.poNo || scope.contractNo;
  const where = scope.poNo
    ? `(
        TRIM(COALESCE(d.po_no,'')) = ?
        OR EXISTS (SELECT 1 FROM inbound i WHERE i.doc_no = d.doc_no AND TRIM(COALESCE(i.po_no,'')) = ?)
        OR EXISTS (SELECT 1 FROM inbound i2 WHERE i2.doc_no = d.doc_no
             AND i2.order_line_id IN (SELECT id FROM order_lines WHERE po_no = ?))
      )`
    : `(
        TRIM(COALESCE(d.contract_no,'')) = ?
        OR EXISTS (SELECT 1 FROM inbound i WHERE i.doc_no = d.doc_no AND TRIM(COALESCE(i.contract_no,'')) = ?)
        OR EXISTS (SELECT 1 FROM inbound i2 WHERE i2.doc_no = d.doc_no
             AND i2.order_line_id IN (
               SELECT ol.id FROM order_lines ol LEFT JOIN purchase_orders po ON po.po_no = ol.po_no
               WHERE ${EFF_CONTRACT} = ?))
      )`;
  // 只有这些明细行计入数量/金额小计
  const lineCond = scope.poNo
    ? `(TRIM(COALESCE(i.po_no,'')) = ?
         OR i.order_line_id IN (SELECT id FROM order_lines WHERE po_no = ?))`
    : `(TRIM(COALESCE(i.contract_no,'')) = ?
         OR i.order_line_id IN (
           SELECT ol.id FROM order_lines ol LEFT JOIN purchase_orders po ON po.po_no = ol.po_no
           WHERE ${EFF_CONTRACT} = ?))`;
  return db.prepare(`
    SELECT d.doc_no, d.date, d.txn_type, d.status,
           COALESCE(d.supplier,'') AS supplier, COALESCE(d.handler,'') AS handler,
           COUNT(i.id) AS line_count,
           COALESCE(SUM(i.qty),0) AS total_qty,
           COALESCE(SUM(i.amount),0) AS total_amount
      FROM inbound_docs d
      LEFT JOIN inbound i ON i.doc_no = d.doc_no AND ${lineCond}
     WHERE d.doc_no <> '' AND ${where}
     GROUP BY d.doc_no
     ORDER BY d.date DESC, d.doc_no DESC`).all(key, key, key, key, key);
}

// 批量取多张采购单的明细
function linesOfOrders(poNos) {
  const map = new Map();
  if (!poNos.length) return map;
  const ph = poNos.map(() => '?').join(',');
  db.prepare(`${LINE_SEL} WHERE ol.po_no IN (${ph}) ORDER BY ol.id`).all(...poNos)
    .forEach(r => {
      const e = enrichLine(r);
      if (!map.has(e.po_no)) map.set(e.po_no, []);
      map.get(e.po_no).push(e);
    });
  return map;
}

// 合同号被引用时自动建档，保证「按合同」视图不漏单
function ensureContract(contractNo, supplier) {
  const c = String(contractNo || '').trim();
  if (!c) return;
  db.prepare("INSERT OR IGNORE INTO contracts (contract_no, supplier) VALUES (?, ?)").run(c, supplier || '');
}

// 单据操作日志：直接读系统审计表（与「系统日志」页面同源）
// detail/detail_json 可能含补价重算写入的真实金额，须与系统日志页同口径按价格权限脱敏
function fetchLogs(module, target, limit, canViewPrice) {
  const rows = db.prepare(`SELECT id, username, name, action, target, method, detail, detail_json, created_at
    FROM audit_logs WHERE module = ? AND target = ? ORDER BY id DESC LIMIT ?`)
    .all(module, target, limit || 200);
  return canViewPrice ? rows : rows.map(r => audit.maskRowDetail(r, false));
}

// 单条采购明细的已到货数量（用于编辑时的数量下限 / 删除保护）
// 别名必须是数量列登记表里的 received_qty，scaled-db 才会把库里的 1e6 定点还原成件数；
// 用任意别名（如 r）会拿到 10000000 这类原始定点值，导致与订购数量比较恒不通过。
function receivedQtyOfLine(lineId) {
  const row = db.prepare(`SELECT ${RECEIVED_BY_LINE} AS received_qty FROM order_lines ol
    LEFT JOIN purchase_orders po ON ol.po_no = po.po_no WHERE ol.id = ?`).get(lineId);
  return row ? Number(row.received_qty || 0) : 0;
}

// ==================== 已确认单编辑（modify） ====================

// 草稿走 manage（建档/编辑草稿），已确认走 modify（修改已确认单）
function editActionOf(status) {
  return status === 'draft' ? 'manage' : 'modify';
}

// 校验采购单存在 + 对应状态的编辑权限；不通过时直接写响应并返回 null
function requireOrderEdit(req, res, poNo) {
  const po = db.prepare('SELECT status FROM purchase_orders WHERE po_no = ?').get(poNo);
  if (!po) { res.status(404).json({ error: '采购单不存在' }); return null; }
  const action = editActionOf(po.status);
  if (!hasGrant(req.grants, 'purchase', action)) {
    const body = { error: action === 'modify' ? '权限不足：无「修改已确认单」权限' : '权限不足：无该操作权限' };
    if (action === 'modify') body.code = 'PERM_PURCHASE_MODIFY';
    res.status(403).json(body);
    return null;
  }
  return po;
}

const HEAD_LABELS = [
  ['date', '日期'], ['supplier', '供应商'], ['contract_no', '合同号'], ['project', '项目'],
  ['expected_date', '预计到货'], ['manual_status', '手工状态'], ['remarks', '备注'],
];

// 修改前后快照：只取会出现在审计里的业务字段（单价只判断是否变化，不落数值）
function orderSnapshot(poNo) {
  const head = db.prepare(`SELECT date,supplier,contract_no,project,expected_date,manual_status,remarks
    FROM purchase_orders WHERE po_no = ?`).get(poNo) || {};
  const lines = db.prepare(`SELECT id,code,order_qty,order_price,contract_no,remarks
    FROM order_lines WHERE po_no = ? ORDER BY id`).all(poNo);
  return { head, lines };
}

function briefText(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s.length > (max || 40) ? s.slice(0, max || 40) + '…' : s;
}

// 生成「改了哪些字段」的审计文案；价格只写「单价已调整」，避免无价格权限者从日志读回金额
function diffOrder(before, after) {
  const out = [];
  HEAD_LABELS.forEach(([k, label]) => {
    const a = String(before.head[k] == null ? '' : before.head[k]);
    const b = String(after.head[k] == null ? '' : after.head[k]);
    if (a !== b) out.push(`表头 ${label}：${briefText(a) || '空'} → ${briefText(b) || '空'}`);
  });
  const beforeMap = new Map(before.lines.map(l => [Number(l.id), l]));
  const afterMap = new Map(after.lines.map(l => [Number(l.id), l]));
  after.lines.forEach(l => {
    if (!beforeMap.has(Number(l.id))) out.push(`新增明细 ${l.code}：数量 ${l.order_qty}`);
  });
  before.lines.forEach(l => {
    const a = afterMap.get(Number(l.id));
    if (!a) { out.push(`删除明细 ${l.code}：数量 ${l.order_qty}`); return; }
    const ch = [];
    if (String(l.code) !== String(a.code)) ch.push(`物料 ${l.code} → ${a.code}`);
    if (Number(l.order_qty) !== Number(a.order_qty)) ch.push(`数量 ${l.order_qty} → ${a.order_qty}`);
    if (Number(l.order_price) !== Number(a.order_price)) ch.push('单价已调整');
    if (String(l.contract_no || '') !== String(a.contract_no || '')) {
      ch.push(`合同号 ${briefText(l.contract_no) || '空'} → ${briefText(a.contract_no) || '空'}`);
    }
    if (String(l.remarks || '') !== String(a.remarks || '')) ch.push('备注已调整');
    if (ch.length) out.push(`修改明细 ${l.code}：${ch.join('，')}`);
  });
  return out.join('；');
}

// 已确认单的改动只落审计日志：路由自行记录更精确的字段差异，跳过后台通用摘要
function recordModifyAudit(req, poNo, detail) {
  const u = req.user || {};
  audit.record({
    user_id: u.id || null,
    username: u.username || '',
    name: u.name || '',
    role: u.role || '',
    module: 'purchase',
    action: 'update',
    target: poNo,
    method: req.method,
    path: req.originalUrl.split('?')[0],
    ip: clientIp(req),
    status: 200,
    detail: detail || '表头与明细未发生变化',
  });
  req.skipGenericAudit = true;
}

// ==================== 采购单 ====================

// 生成下一个采购单号（规则见 services/docno.js，前缀可在参数设置中修改）
router.get('/api/purchase/orders/next-no', requirePerm('purchase', 'view'), (req, res) => {
  try {
    res.json({ po_no: docno.genDocNo('po', req.query.date || '') });
  } catch (e) {
    return writeFail(res, e);
  }
});

// 采购单列表的到货状态派生口径：与 poDeliveryStatus / enrichLine 完全同源，下推 SQL 后
// 筛选、排序、KPI 计数才能与列表口径一致（不能在分页后由前端再过滤，否则总数会错）。
const PO_AGG = `WITH po_agg AS (
  SELECT ol.po_no AS po_no, COUNT(*) AS n,
    COALESCE(SUM(ol.order_qty),0) AS oq,
    COALESCE(SUM(ol.order_amount),0) AS oa,
    COALESCE(SUM(${RECEIVED_BY_LINE}),0) AS rq
  FROM order_lines ol LEFT JOIN purchase_orders po ON ol.po_no = po.po_no
  GROUP BY ol.po_no
)`;
const PO_BASE = `SELECT po.*,
  CASE WHEN po.manual_status IN ('已关闭','已取消') THEN po.manual_status
       WHEN COALESCE(a.n,0)=0 THEN '无明细'
       WHEN COALESCE(a.rq,0)<=0 THEN '未到货'
       WHEN COALESCE(a.rq,0)+0.0001 < COALESCE(a.oq,0) THEN '部分到货'
       ELSE '已到货' END AS delivery_status,
  COALESCE(a.n,0) AS agg_lines, COALESCE(a.oq,0) AS agg_order_qty,
  COALESCE(a.oa,0) AS agg_order_amount, COALESCE(a.rq,0) AS agg_received_qty
  FROM purchase_orders po LEFT JOIN po_agg a ON a.po_no = po.po_no`;
const PO_OVERDUE = `(CASE WHEN x.delivery_status IN ('未到货','部分到货') AND COALESCE(x.expected_date,'') <> ''
  AND julianday('now') - julianday(x.expected_date) > 0
  THEN CAST(julianday('now') - julianday(x.expected_date) AS INTEGER) ELSE 0 END)`;
const PO_FROM = `FROM (${PO_BASE}) x WHERE 1=1`;
const PO_SORT = {
  po_no: { sql: 'x.po_no', type: 'zh' },
  status: { sql: 'x.status', type: 'zh' },
  date: { sql: 'x.date', tie: 'x.po_no DESC' },
  supplier: { sql: 'x.supplier', type: 'zh' },
  contract_display: { sql: 'x.contract_no', type: 'zh' },
  line_count: { sql: 'x.agg_lines' },
  received_qty: { sql: 'x.agg_received_qty' },
  order_amount: { sql: 'x.agg_order_amount' },
  delivery_status: { sql: 'x.delivery_status', type: 'zh' },
  overdue_days: { sql: PO_OVERDUE },
  expected_date: { sql: 'x.expected_date' },
};

// 采购单列表的「按合同筛选」必须与 mapPurchaseOrders 的 contract_nos 同源：
// 明细行的有效合同优先；只有该单所有明细都没有有效合同时，才回退单头 contract_no。
// 子查询内沿用 ol/po 别名，EFF_CONTRACT 才能直接复用。
const PO_CONTRACT_FILTER = `(EXISTS (
    SELECT 1 FROM order_lines ol LEFT JOIN purchase_orders po ON po.po_no = ol.po_no
    WHERE ol.po_no = x.po_no AND ${EFF_CONTRACT} = ?)
  OR (COALESCE(x.contract_no,'') = ? AND NOT EXISTS (
    SELECT 1 FROM order_lines ol LEFT JOIN purchase_orders po ON po.po_no = ol.po_no
    WHERE ol.po_no = x.po_no AND COALESCE(${EFF_CONTRACT},'') <> '')))`;

function purchaseOrderWhere(q) {
  const where = [], params = [];
  if (q.contractNo) {
    const c = String(q.contractNo).trim();
    where.push(PO_CONTRACT_FILTER); params.push(c, c);
  }
  if (q.dateFrom) { where.push('x.date >= ?'); params.push(q.dateFrom); }
  if (q.dateTo) { where.push('x.date <= ?'); params.push(q.dateTo + ' 23:59:59'); }
  if (q.keyword) {
    const k = kwClauseExpr([
      'x.po_no LIKE ?', 'x.contract_no LIKE ?', 'x.supplier LIKE ?', 'x.project LIKE ?', 'x.remarks LIKE ?',
      'EXISTS (SELECT 1 FROM order_lines ol2 WHERE ol2.po_no = x.po_no AND (ol2.code LIKE ? OR ol2.contract_no LIKE ?))',
      'EXISTS (SELECT 1 FROM order_lines ol3 LEFT JOIN materials m3 ON ol3.code=m3.code WHERE ol3.po_no=x.po_no AND (m3.name LIKE ? OR m3.spec LIKE ? OR m3.brand LIKE ?))',
    ], q.keyword, { escape: true });
    if (k.sql) { where.push('(' + k.sql + ')'); params.push(...k.params); }
  }
  // KPI 分段由后端过滤；'od' 逾期与前端 overdue_days>0 同源
  const kpi = String(q.kpi || q.deliveryStatus || '');
  if (['未到货', '部分到货', '已到货'].includes(kpi)) { where.push('x.delivery_status = ?'); params.push(kpi); }
  else if (kpi === 'od') where.push(PO_OVERDUE + ' > 0');
  return { sql: where.length ? ' AND ' + where.join(' AND ') : '', params };
}

// 把当前页的采购单头 + 明细投影成列表行（与旧版逐行口径完全一致）
function mapPurchaseOrders(orders) {
  const linesByPo = linesOfOrders(orders.map(o => o.po_no));
  return orders.map(po => {
    const lines = linesByPo.get(po.po_no) || [];
    const orderQty = lines.reduce((s, l) => s + Number(l.order_qty || 0), 0);
    const orderAmount = lines.reduce((s, l) => s + Number(l.order_amount || 0), 0);
    const receivedQty = lines.reduce((s, l) => s + Number(l.received_qty || 0), 0);
    const receivedAmount = lines.reduce((s, l) => s + Number(l.received_qty || 0) * Number(l.order_price || 0), 0);
    const delivery_status = poDeliveryStatus(po.manual_status, lines, receivedQty, orderQty);
    const contractNos = [...new Set(lines.map(l => l.contract_no_eff).filter(Boolean))];
    if (contractNos.length === 0 && po.contract_no) contractNos.push(po.contract_no);
    return {
      ...po,
      contract_nos: contractNos,
      contract_display: contractNos.join('、'),
      line_count: lines.length,
      order_qty: r2(orderQty),
      order_amount: r2(orderAmount),
      received_qty: r2(receivedQty),
      received_amount: r2(receivedAmount),
      delivery_status,
      overdue_days: overdueDaysOf(po.expected_date, delivery_status),
    };
  });
}

// 采购单列表（多条件 + 到货状态；传 pageSize 时改由后端分页）
router.get('/api/purchase/orders', requirePerm('purchase', 'view'), (req, res) => {
  const pg = paging(req.query);
  const where = purchaseOrderWhere(req.query);
  if (!pg.paged) {
    // 兼容老调用点：不传 pageSize 仍返回全量裸数组
    const sql = `${PO_AGG} SELECT x.* ${PO_FROM} ${where.sql} ORDER BY x.date DESC, x.po_no DESC`;
    const result = mapPurchaseOrders(db.prepare(sql).all(...where.params));
    return res.json(maskRows(req, result, ['order_amount', 'received_amount']));
  }

  const canViewPrice = !!req.canViewPrice;
  const sortMap = canViewPrice ? PO_SORT : Object.fromEntries(
    Object.entries(PO_SORT).filter(([k]) => k !== 'order_amount'));
  // 中文列 collator 排名要单独查去重值，CTE 必须放在整条语句最前面
  const order = orderBy(req.query, sortMap, PO_FROM, where.sql, where.params, 'x.date DESC, x.po_no DESC', 'x.po_no ASC', PO_AGG);
  const rows = db.prepare(`${PO_AGG} SELECT x.* ${PO_FROM} ${where.sql} ORDER BY ${order.sql} LIMIT ? OFFSET ?`)
    .all(...where.params.concat(order.params, pg.size, pg.offset));
  const total = Number(db.prepare(`${PO_AGG} SELECT COUNT(*) AS n ${PO_FROM} ${where.sql}`)
    .get(...where.params).n);
  // KPI 只按实体范围统计，不受关键字/日期/状态分段影响；逾期与到货状态同源
  const kpiWhere = purchaseOrderWhere(kpiScopeQuery(req.query));
  const kpiBase = `${PO_AGG} SELECT x.delivery_status AS delivery_status, ${PO_OVERDUE} AS overdue ${PO_FROM} ${kpiWhere.sql}`;
  const kpiRows = db.prepare(kpiBase).all(...kpiWhere.params);
  const kpiCounts = {
    '': kpiRows.length,
    '未到货': kpiRows.filter(r => r.delivery_status === '未到货').length,
    '部分到货': kpiRows.filter(r => r.delivery_status === '部分到货').length,
    '已到货': kpiRows.filter(r => r.delivery_status === '已到货').length,
    od: kpiRows.filter(r => Number(r.overdue) > 0).length,
  };
  const meta = db.prepare(`${PO_AGG} SELECT COUNT(*) AS n, COALESCE(SUM(x.agg_order_amount),0) AS amount ${PO_FROM} ${where.sql}`)
    .get(...where.params);
  const sum = { docs: Number(meta.n || 0) };
  if (canViewPrice) sum.order_amount = r2(Number(meta.amount || 0));
  const result = mapPurchaseOrders(rows);
  res.json(listResponse(maskRows(req, result, ['order_amount', 'received_amount']), total, pg.page, pg.size, sum, kpiCounts));
});

// 采购单详情（表头 + 明细含到货 + 入库单 + 汇总 + 操作日志）
router.get('/api/purchase/orders/:poNo', requirePerm('purchase', 'view'), (req, res) => {
  const poNo = req.params.poNo;
  const po = db.prepare("SELECT * FROM purchase_orders WHERE po_no = ?").get(poNo);
  if (!po) return res.status(404).json({ error: '采购单不存在' });

  const lines = db.prepare(`${LINE_SEL} WHERE ol.po_no = ? ORDER BY ol.id`).all(poNo).map(enrichLine);

  const orderQty = lines.reduce((s, l) => s + Number(l.order_qty || 0), 0);
  const orderAmount = lines.reduce((s, l) => s + Number(l.order_amount || 0), 0);
  const receivedQty = lines.reduce((s, l) => s + Number(l.received_qty || 0), 0);
  const receivedAmount = lines.reduce((s, l) => s + Number(l.received_qty || 0) * Number(l.order_price || 0), 0);
  const delivery_status = poDeliveryStatus(po.manual_status, lines, receivedQty, orderQty);

  // 该采购单关联的入库单据（含明细行直接核销到本单明细的情况）
  const inboundDocs = db.prepare(`
    SELECT d.doc_no, d.date, d.txn_type, d.supplier, d.handler, d.status, d.contract_no, d.created_by, d.confirmed_at,
      (SELECT COUNT(*) FROM inbound i WHERE i.doc_no = d.doc_no) AS line_count,
      (SELECT COALESCE(SUM(i.qty),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_qty,
      (SELECT COALESCE(SUM(i.amount),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_amount
    FROM inbound_docs d
    WHERE d.doc_no <> '' AND d.doc_no IN (
      SELECT DISTINCT i.doc_no FROM inbound i
      WHERE i.doc_no <> '' AND i.status = 'posted'
        AND (i.po_no = ? OR i.order_line_id IN (SELECT id FROM order_lines WHERE po_no = ?))
    )
    ORDER BY d.date DESC, d.created_at DESC`).all(poNo, poNo);

  const relatedDocs = relatedInboundDocs({ poNo });
  const summary = {
    line_count: lines.length,
    order_qty: r2(orderQty),
    order_amount: r2(orderAmount),
    received_qty: r2(receivedQty),
    unreceived_qty: r2(orderQty - receivedQty),
    received_amount: r2(receivedAmount),
    unreceived_amount: r2(orderAmount - receivedAmount),
    delivery_status,
    overdue_days: overdueDaysOf(po.expected_date, delivery_status),
  };

  // 无价格权限：行单价/行金额、订单与到货金额、入库单金额整组不下发（数量类保留）
  if (!req.canViewPrice) {
    lines.forEach(l => { delete l.order_price; delete l.order_amount; });
    inboundDocs.forEach(d => { delete d.total_amount; });
    relatedDocs.forEach(d => { delete d.total_amount; });
    delete summary.order_amount;
    delete summary.received_amount;
    delete summary.unreceived_amount;
  }
  res.json({
    ...po,
    lines,
    inbound_docs: inboundDocs,
    related_inbound_docs: relatedDocs.filter(r => r.txn_type !== '采购退货'),
    related_return_docs: relatedDocs.filter(r => r.txn_type === '采购退货'),
    logs: fetchLogs('purchase', poNo, 200, !!req.canViewPrice),
    summary,
  });
});

router.post('/api/purchase/orders', requirePerm('purchase', 'manage'), requirePriceEdit, (req, res) => {
  const b = req.body || {};
  // 创建接口只接受 draft，posted 必须统一走 /confirm（需 purchase:post 权限）
  // 防止 manage 权限用户绕过确认流程直接落已确认状态
  if (b.status && b.status !== 'draft') {
    return res.status(400).json({ error: '采购订单创建只能写入草稿状态，请改用确认接口', code: 'PO_STATUS_FORBIDDEN' });
  }
  const date = b.date || '';
  // 单号缺省时按编号规则自动生成（草稿流：先建单，再补明细）
  const poNo = String(b.po_no || '').trim() || (date ? docno.genDocNo('po', date) : '');
  if (!poNo) return res.status(400).json({ error: '采购单号不能为空' });
  if (b.po_no && !docno.isValidCustomDocNo(poNo)) {
    return res.status(400).json({ error: '采购单号包含非法字符', code: 'INVALID_DOC_NO' });
  }
  try {
    const exist = db.prepare("SELECT po_no FROM purchase_orders WHERE po_no = ?").get(poNo);
    if (exist) return res.status(400).json({ error: `采购单号已存在：${poNo}` });
    const tx = db.transaction(() => {
      db.prepare(`INSERT INTO purchase_orders (po_no,date,supplier,contract_no,project,expected_date,remarks,manual_status,status)
        VALUES (@po_no,@date,@supplier,@contract_no,@project,@expected_date,@remarks,@manual_status,@status)`)
        .run({
          po_no: poNo, date, supplier: b.supplier || '',
          contract_no: b.contract_no || '', project: b.project || '',
          expected_date: b.expected_date || '', remarks: b.remarks || '',
          manual_status: b.manual_status || '',
          status: 'draft', // 创建永远写入 draft
        });
      ensureContract(b.contract_no, b.supplier);
      if (Array.isArray(b.lines) && b.lines.length) insertLines(tx, poNo, b.lines, b.supplier);
    });
    tx.immediate();
    res.json({ success: true, po_no: poNo });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.put('/api/purchase/orders/:poNo', requirePriceEdit, (req, res) => {
  const poNo = req.params.poNo;
  const b = req.body || {};
  try {
    // 草稿要 manage，已确认要 modify；修改已确认单不改变状态
    const po = requireOrderEdit(req, res, poNo);
    if (!po) return;
    const before = po.status === 'posted' ? orderSnapshot(poNo) : null;
    const operator = (req.user && req.user.username) || '';
    let priceChanges = [];
    let priceSync = null;
    const tx = db.transaction(() => {
      db.prepare(`UPDATE purchase_orders SET date=@date,supplier=@supplier,contract_no=@contract_no,
        project=@project,expected_date=@expected_date,remarks=@remarks,manual_status=@manual_status
        WHERE po_no=@po_no`)
        .run({
          po_no: poNo, date: b.date || '', supplier: b.supplier || '',
          contract_no: b.contract_no || '', project: b.project || '',
          expected_date: b.expected_date || '', remarks: b.remarks || '',
          manual_status: b.manual_status || '',
        });
      ensureContract(b.contract_no, b.supplier);
      if (Array.isArray(b.lines)) {
        // 整单保存：表头 + 明细一起提交，明细按 id 增量同步（保住到货核销关联）
        syncLines(poNo, b.lines, b.supplier);
      } else if (b.contract_no) {
        // 头部的合同号是「默认合同」：只回填尚未单独指定合同的行
        db.prepare(`UPDATE order_lines SET contract_no = ?
          WHERE po_no = ? AND TRIM(COALESCE(contract_no,'')) = ''`).run(b.contract_no, poNo);
      }
      // 供应商/合同号后补：同步到已生成的入库单、退货单
      cascadePoRefs(poNo);
      // 已确认单至少保留一行有效明细；校验放在同一事务内，失败整体回滚
      if (po.status === 'posted') {
        const cnt = db.prepare('SELECT COUNT(*) AS c FROM order_lines WHERE po_no = ?').get(poNo).c;
        if (cnt === 0) {
          const err = new Error('已确认的采购单至少要保留一行有效明细');
          err.code = 'PO_LAST_LINE';
          throw err;
        }
        // 单价变化：同步引用该采购行的入库/退货，已过账单据从过账位置重算
        priceChanges = priceChangesOf(before, orderSnapshot(poNo));
        priceSync = syncPoPriceChanges(poNo, priceChanges, operator);
      }
    });
    tx.immediate();
    const after = orderSnapshot(poNo);
    if (before) recordModifyAudit(req, poNo, diffOrder(before, after));
    if (priceChanges.length) recordPriceSyncAudit(req, poNo, priceSync, priceChanges);
    res.json({ success: true, price_sync: priceSync ? priceSyncSummary(priceSync) : null });
  } catch (e) {
    // 行级校验错误带 code / details，前端据此做行内红框与提示
    return writeFail(res, e);
  }
});

// 确认采购单 —— 草稿 → 已确认
router.post('/api/purchase/orders/:poNo/confirm', requirePerm('purchase', 'post'), (req, res) => {
  const poNo = req.params.poNo;
  try {
    // 状态条件写进 UPDATE 并校验影响行数：与入库/出库过账保持同一套并发守卫，
    // 避免「另一个终端刚删掉/已确认」时仍然返回成功。
    const lineCount = db.transaction(() => {
      const po = db.prepare('SELECT status FROM purchase_orders WHERE po_no = ?').get(poNo);
      if (!po) {
        const err = new Error('采购单不存在');
        err.code = 'PO_NOT_FOUND';
        throw err;
      }
      if (po.status !== 'draft') {
        const err = new Error('只有草稿状态的采购单可以确认');
        err.code = 'PO_NOT_DRAFT';
        throw err;
      }
      const cnt = db.prepare('SELECT COUNT(*) AS c FROM order_lines WHERE po_no = ?').get(poNo).c;
      if (!cnt) {
        const err = new Error('采购单没有明细行，无法确认');
        err.code = 'PO_EMPTY';
        throw err;
      }
      const info = db.prepare("UPDATE purchase_orders SET status='posted' WHERE po_no = ? AND status='draft'").run(poNo);
      if (!info.changes) {
        const err = new Error('采购单已被其它操作修改，请刷新后重试');
        err.code = 'PO_NOT_DRAFT';
        throw err;
      }
      return cnt;
    }).immediate();
    res.json({ success: true, line_count: lineCount });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.delete('/api/purchase/orders/:poNo', requirePerm('purchase', 'delete'), (req, res) => {
  const poNo = req.params.poNo;
  try {
    // 整单删除只允许草稿：已确认的采购单已进入执行链路（可能已被入库单引用），
    // 不能凭 delete 权限直接抹掉；主数据缺失时同样按 404 处理，避免静默成功。
    const po = db.prepare('SELECT status FROM purchase_orders WHERE po_no = ?').get(poNo);
    if (!po) return res.status(404).json({ error: '采购单不存在' });
    if (po.status !== 'draft') {
      return res.status(400).json({ error: '已确认的采购单不能删除，仅草稿状态的采购单可以删除', code: 'PO_NOT_DRAFT' });
    }
    const cnt = db.prepare(`SELECT COUNT(*) AS c FROM inbound i
      WHERE i.status = 'posted' AND (i.po_no = ? OR i.order_line_id IN (SELECT id FROM order_lines WHERE po_no = ?))`)
      .get(poNo, poNo).c;
    if (cnt > 0) return res.status(400).json({ error: '该采购单已有入库记录，无法删除。请先更正关联入库单。' });
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM order_lines WHERE po_no = ?").run(poNo);
      db.prepare("DELETE FROM purchase_orders WHERE po_no = ?").run(poNo);
    });
    tx.immediate();
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

// ==================== 采购明细（行） ====================

function insertLines(tx, poNo, items, supplier) {
  const stmt = db.prepare(`INSERT INTO order_lines (po_no,code,order_qty,order_price,remarks,contract_no)
    VALUES (@po_no,@code,@order_qty,@order_price,@remarks,@contract_no)`);
  items.forEach(r => {
    if (!r.code) return;
    stmt.run({
      // 目标单号只取调用方传入的 poNo：明细自带 po_no 曾可覆盖它，
      // 从而在没有 modify 权限时把行写进已确认的采购单
      po_no: poNo, code: r.code,
      order_qty: Number(r.order_qty || 0), order_price: Number(r.order_price || 0),
      remarks: r.remarks || '', contract_no: r.contract_no || '',
    });
    ensureContract(r.contract_no, supplier);
  });
}

// 整单保存明细：按行 id 增量同步（有 id→更新，无 id→新增，缺失→删除）
// 关键点：不能整体删了重插，否则 inbound.order_line_id 会指向已删除的行，
//        导致到货核销统计失效。
function syncLines(poNo, items, supplier) {
  const exist = db.prepare("SELECT * FROM order_lines WHERE po_no = ?").all(poNo);
  const byId = new Map(exist.map(l => [Number(l.id), l]));
  const ins = db.prepare(`INSERT INTO order_lines (po_no,code,order_qty,order_price,remarks,contract_no)
    VALUES (@po_no,@code,@order_qty,@order_price,@remarks,@contract_no)`);
  const upd = db.prepare(`UPDATE order_lines SET code=@code,order_qty=@order_qty,order_price=@order_price,
    remarks=@remarks,contract_no=@contract_no WHERE id=@id`);
  const keep = new Set();

  items.forEach(r => {
    if (!r || !r.code) return;
    const id = r.id ? Number(r.id) : 0;
    const qty = Number(r.order_qty || 0);
    // 无价格权限的前端不会回传 order_price：编辑既有行时沿用原单价，避免被写成 0
    const price = r.order_price !== undefined
      ? Number(r.order_price || 0)
      : (id && byId.has(id) ? Number(byId.get(id).order_price || 0) : 0);
    const contractNo = r.contract_no || '';
    if (id && byId.has(id)) {
      const old = byId.get(id);
      const received = receivedQtyOfLine(id);
      // 已到货行禁止改物料：回退匹配按「采购单+物料」统计，
      // 先改码再改量会让已到货量归零，从而绕过下面的数量下限校验
      if (received > 0 && String(r.code) !== String(old.code)) {
        const err = new Error(`物料 ${old.code} 已有到货记录（${received}），不能变更物料`);
        err.code = 'PO_LINE_CODE_LOCKED';
        err.details = [{ line_id: id, code: old.code, received_qty: received }];
        throw err;
      }
      if (received > 0 && qty + 1e-6 < received) {
        // 带上行标识，前端按 line_id 定位到具体行做行内提示（不只弹整屏 toast）
        const err = new Error(`物料 ${old.code} 的订购数量不能小于已到货数量 ${received}`);
        err.code = 'PO_QTY_BELOW_RECEIVED';
        err.details = [{ line_id: id, code: old.code, order_qty: qty, received_qty: received }];
        throw err;
      }
      upd.run({ id, code: r.code, order_qty: qty, order_price: price, remarks: r.remarks || '', contract_no: contractNo });
      keep.add(id);
    } else {
      const info = ins.run({ po_no: poNo, code: r.code, order_qty: qty, order_price: price, remarks: r.remarks || '', contract_no: contractNo });
      keep.add(Number(info.lastInsertRowid));
    }
    ensureContract(contractNo, supplier);
  });

  exist.forEach(l => {
    if (keep.has(Number(l.id))) return;
    const received = receivedQtyOfLine(l.id);
    if (received > 0) throw new Error(`明细 ${l.code} 已有到货记录（${received}），不能删除；如需撤销请先更正关联入库单`);
    db.prepare("DELETE FROM order_lines WHERE id = ?").run(l.id);
  });
}

// 采购单供应商/合同号允许后补：保存时在同一事务内把新值同步到所有引用它的单据
//  ① 归属该采购单的入库单（含采购退货/零星退货）刷新单头 supplier / contract_no
//  ② 入库明细按 order_line_id 对齐采购行的 contract_no / po_no
//  ③ 引用这些入库单的退货单从原入库单回填
//  ④ 退货明细按 origin_line_id 从原入库行回填
// 供应商按采购单当前值原样同步（清空也同步，避免留旧值）；合同号仅在采购单有值时覆盖。
function cascadePoRefs(poNo) {
  const po = db.prepare('SELECT supplier, contract_no FROM purchase_orders WHERE po_no=?').get(poNo);
  if (!po) return;
  const supplier = String(po.supplier || '');
  const headerContract = String(po.contract_no || '');

  // 归属该采购单的入库单：单头 po_no 命中，或明细行通过 order_line_id 命中
  const docNos = new Set();
  db.prepare('SELECT doc_no FROM inbound_docs WHERE po_no=?').all(poNo).forEach(r => docNos.add(r.doc_no));
  db.prepare(`SELECT DISTINCT i.doc_no FROM inbound i
      JOIN order_lines ol ON ol.id = i.order_line_id WHERE ol.po_no=?`).all(poNo).forEach(r => docNos.add(r.doc_no));

  // ② 入库明细行
  db.prepare(`UPDATE inbound SET po_no=?,
      contract_no=COALESCE((SELECT NULLIF(TRIM(ol.contract_no),'') FROM order_lines ol WHERE ol.id=inbound.order_line_id), contract_no)
    WHERE order_line_id IN (SELECT id FROM order_lines WHERE po_no=?)`).run(poNo, poNo);

  // ① 入库单头
  const updHead = db.prepare(`UPDATE inbound_docs SET supplier=?,
      contract_no=CASE WHEN ?<>'' THEN ? ELSE contract_no END WHERE doc_no=?`);
  docNos.forEach(no => updHead.run(supplier, headerContract, headerContract, no));

  // ③ 采购退货单：来源原入库单 + 按采购单档位引用的退货单
  const retDocNos = new Set();
  docNos.forEach(no => {
    const origin = db.prepare('SELECT supplier, contract_no FROM inbound_docs WHERE doc_no=?').get(no) || {};
    db.prepare(`UPDATE inbound_docs SET supplier=?, contract_no=?
      WHERE origin_doc_no=? AND txn_type IN ('采购退货','零星退货')`)
      .run(origin.supplier || '', origin.contract_no || '', no);
    db.prepare(`SELECT doc_no FROM inbound_docs WHERE origin_doc_no=? AND txn_type IN ('采购退货','零星退货')`)
      .all(no).forEach(r => retDocNos.add(r.doc_no));
  });
  db.prepare(`UPDATE inbound_docs SET supplier=?,
      contract_no=CASE WHEN ?<>'' THEN ? ELSE contract_no END
    WHERE return_tier='po' AND return_ref_no=? AND txn_type='采购退货'`)
    .run(supplier, headerContract, headerContract, poNo);
  db.prepare(`SELECT doc_no FROM inbound_docs WHERE return_tier='po' AND return_ref_no=? AND txn_type='采购退货'`)
    .all(poNo).forEach(r => retDocNos.add(r.doc_no));

  // ④ 退货明细行
  const updRetLine = db.prepare(`UPDATE inbound SET
      po_no=COALESCE(NULLIF((SELECT o.po_no FROM inbound o WHERE o.id=inbound.origin_line_id),''), po_no),
      contract_no=COALESCE(NULLIF((SELECT o.contract_no FROM inbound o WHERE o.id=inbound.origin_line_id),''), contract_no)
    WHERE doc_no=? AND origin_line_id>0`);
  retDocNos.forEach(no => updRetLine.run(no));
}

// ==================== 改价向下游同步 ====================
const PRICE_EPS = 1e-8;
const RETURN_TXNS = new Set(['采购退货', '零星退货']);

function priceChanged(a, b) {
  return Math.abs(Number(a || 0) - Number(b || 0)) > PRICE_EPS;
}

// 对比保存前后的采购明细，找出单价变化的行
function priceChangesOf(before, after) {
  if (!before || !after) return [];
  const afterMap = new Map((after.lines || []).map(l => [Number(l.id), l]));
  const out = [];
  for (const b of before.lines || []) {
    const a = afterMap.get(Number(b.id));
    if (!a) continue;
    if (!priceChanged(b.order_price, a.order_price)) continue;
    out.push({
      id: Number(b.id),
      code: a.code || b.code,
      oldPrice: Number(b.order_price) || 0,
      newPrice: Number(a.order_price) || 0,
    });
  }
  return out;
}

// 采购单改价：草稿入库直接改价；已过账入库改价并从过账位置重算；
// 引用这些入库行的退货明细跟随改价，已过账退货同样重算。
function syncPoPriceChanges(poNo, changes, operator) {
  const out = {
    synced_docs: [], recalculated_docs: [],
    synced_returns: [], recalculated_returns: [],
    inbound_changes: [], return_changes: [], balance_after: [],
  };
  if (!changes.length) return out;
  const changeById = new Map(changes.map(c => [c.id, c]));
  const ids = changes.map(c => c.id);
  const ph = ids.map(() => '?').join(',');

  const inboundLines = db.prepare(`SELECT i.id, i.doc_no, i.code, i.price, i.order_line_id, d.status, d.txn_type
    FROM inbound i JOIN inbound_docs d ON d.doc_no = i.doc_no
    WHERE i.order_line_id IN (${ph}) AND d.status IN ('draft','posted')`).all(...ids);
  const docMap = new Map();
  const priceByInbound = new Map();
  const updInbound = db.prepare('UPDATE inbound SET price=? WHERE id=?');
  for (const l of inboundLines) {
    if (RETURN_TXNS.has(String(l.txn_type || ''))) continue;
    const ch = changeById.get(Number(l.order_line_id));
    if (!ch) continue;
    const oldPrice = Number(l.price) || 0;
    if (!priceChanged(oldPrice, ch.newPrice)) continue;
    updInbound.run(ch.newPrice, l.id);
    let rec = docMap.get(l.doc_no);
    if (!rec) { rec = { docNo: l.doc_no, status: l.status, changes: [] }; docMap.set(l.doc_no, rec); }
    rec.changes.push({ lineId: Number(l.id), code: l.code, oldPrice, newPrice: ch.newPrice });
    priceByInbound.set(Number(l.id), ch.newPrice);
    out.inbound_changes.push({
      doc_no: l.doc_no, line_id: Number(l.id), code: l.code,
      old_price: oldPrice, new_price: ch.newPrice, status: l.status,
    });
  }
  for (const rec of docMap.values()) {
    out.synced_docs.push(rec.docNo);
    if (rec.status !== 'posted') continue;
    const r = costing.updateInboundPrices(rec.docNo, rec.changes, { triggerDoc: poNo, operator });
    out.recalculated_docs.push(rec.docNo);
    const codes = new Set(rec.changes.map(c => c.code));
    (r.after || []).forEach(b => {
      if (codes.has(b.code)) out.balance_after.push({ doc_no: rec.docNo, code: b.code, qty: b.qty, amount: b.amount });
    });
  }

  const changedInboundIds = [...priceByInbound.keys()];
  if (changedInboundIds.length) {
    const rph = changedInboundIds.map(() => '?').join(',');
    const returnLines = db.prepare(`SELECT i.id, i.doc_no, i.code, i.price, i.origin_line_id, d.status
      FROM inbound i JOIN inbound_docs d ON d.doc_no = i.doc_no
      WHERE i.origin_line_id IN (${rph}) AND d.status IN ('draft','posted')`).all(...changedInboundIds);
    const retDocMap = new Map();
    const updRet = db.prepare('UPDATE inbound SET price=? WHERE id=?');
    for (const l of returnLines) {
      const newPrice = priceByInbound.get(Number(l.origin_line_id));
      if (newPrice === undefined) continue;
      const oldPrice = Number(l.price) || 0;
      if (!priceChanged(oldPrice, newPrice)) continue;
      updRet.run(newPrice, l.id);
      let rec = retDocMap.get(l.doc_no);
      if (!rec) { rec = { docNo: l.doc_no, status: l.status, changes: [] }; retDocMap.set(l.doc_no, rec); }
      rec.changes.push({ lineId: Number(l.id), code: l.code, oldPrice, newPrice });
      out.return_changes.push({
        doc_no: l.doc_no, line_id: Number(l.id), code: l.code,
        old_price: oldPrice, new_price: newPrice, status: l.status,
      });
    }
    for (const rec of retDocMap.values()) {
      out.synced_returns.push(rec.docNo);
      if (rec.status !== 'posted') continue;
      const r = costing.updateInboundPrices(rec.docNo, rec.changes, { triggerDoc: poNo, operator });
      out.recalculated_returns.push(rec.docNo);
      const codes = new Set(rec.changes.map(c => c.code));
      (r.after || []).forEach(b => {
        if (codes.has(b.code)) out.balance_after.push({ doc_no: rec.docNo, code: b.code, qty: b.qty, amount: b.amount });
      });
    }
  }
  return out;
}

// 补价与重算审计：价格键由 maskRowDetail 按权限脱敏
function recordPriceSyncAudit(req, poNo, result, changes) {
  if (!changes || !changes.length) return;
  const u = req.user || {};
  audit.record({
    user_id: u.id || null,
    username: u.username || '',
    name: u.name || '',
    role: u.role || '',
    module: 'purchase',
    action: 'price-recalc',
    target: poNo,
    method: req.method,
    path: req.originalUrl.split('?')[0],
    ip: clientIp(req),
    status: 200,
    detail: JSON.stringify({
      source: 'purchase',
      po_no: poNo,
      price_changes: changes.map(c => ({ line_id: c.id, code: c.code, field: '单价', old_price: c.oldPrice, new_price: c.newPrice })),
      inbound_changes: result.inbound_changes,
      return_changes: result.return_changes,
      synced_docs: result.synced_docs,
      recalculated_docs: result.recalculated_docs,
      synced_returns: result.synced_returns,
      recalculated_returns: result.recalculated_returns,
      balance_after: result.balance_after,
    }),
  });
  req.skipGenericAudit = true;
}

function priceSyncSummary(result) {
  return {
    synced_docs: result.synced_docs,
    recalculated_docs: result.recalculated_docs,
    synced_returns: result.synced_returns,
    recalculated_returns: result.recalculated_returns,
  };
}

router.post('/api/purchase/lines', requirePriceEdit, (req, res) => {
  const l = req.body || {};
  if (!l.po_no) return res.status(400).json({ error: '缺少采购单号' });
  const po = requireOrderEdit(req, res, l.po_no);
  if (!po) return;
  const before = po.status === 'posted' ? orderSnapshot(l.po_no) : null;
  try {
    const tx = db.transaction(() => { insertLines(tx, l.po_no, [l]); });
    tx.immediate();
    if (before) recordModifyAudit(req, l.po_no, diffOrder(before, orderSnapshot(l.po_no)));
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.put('/api/purchase/lines/:id', requirePriceEdit, (req, res) => {
  const l = req.body || {};
  try {
    const exist = db.prepare("SELECT * FROM order_lines WHERE id = ?").get(req.params.id);
    if (!exist) return res.status(404).json({ error: '采购明细不存在' });
    const targetPo = l.po_no || exist.po_no;
    const po = requireOrderEdit(req, res, targetPo);
    if (!po) return;
    // 不允许借「改 po_no」把明细从一张无权编辑的单据挪走
    if (String(targetPo) !== String(exist.po_no) && !requireOrderEdit(req, res, exist.po_no)) return;
    const qty = l.order_qty !== undefined ? Number(l.order_qty) : Number(exist.order_qty || 0);
    const received = receivedQtyOfLine(exist.id);
    // 已到货行不能改物料或挪单：否则「采购单+物料」回退匹配失效，已到货量会被算成 0
    if (received > 0 && l.code !== undefined && String(l.code) !== String(exist.code)) {
      return res.status(400).json({
        error: `物料 ${exist.code} 已有到货记录（${received}），不能变更物料`,
        code: 'PO_LINE_CODE_LOCKED',
        details: [{ line_id: Number(exist.id), code: exist.code, received_qty: received }],
      });
    }
    if (received > 0 && String(targetPo) !== String(exist.po_no)) {
      return res.status(400).json({
        error: `物料 ${exist.code} 已有到货记录（${received}），不能移动到其它采购单`,
        code: 'PO_LINE_PO_LOCKED',
        details: [{ line_id: Number(exist.id), code: exist.code, received_qty: received }],
      });
    }
    if (received > 0 && qty + 1e-6 < received) {
      return res.status(400).json({
        error: `物料 ${exist.code} 的订购数量不能小于已到货数量 ${received}`,
        code: 'PO_QTY_BELOW_RECEIVED',
        details: [{ line_id: Number(exist.id), code: exist.code, order_qty: qty, received_qty: received }],
      });
    }
    const before = po.status === 'posted' ? orderSnapshot(targetPo) : null;
    const operator = (req.user && req.user.username) || '';
    let priceChanges = [];
    let priceSync = null;
    const tx = db.transaction(() => {
      db.prepare(`UPDATE order_lines SET po_no=@po_no,code=@code,order_qty=@order_qty,
        order_price=@order_price,remarks=@remarks,contract_no=@contract_no WHERE id=@id`)
        .run({
          id: req.params.id,
          po_no: targetPo, code: l.code || exist.code,
          order_qty: qty,
          order_price: l.order_price !== undefined ? Number(l.order_price) : exist.order_price,
          remarks: l.remarks !== undefined ? l.remarks : exist.remarks,
          contract_no: l.contract_no !== undefined ? l.contract_no : exist.contract_no,
        });
      ensureContract(l.contract_no !== undefined ? l.contract_no : exist.contract_no, '');
      cascadePoRefs(targetPo);
      if (po.status === 'posted') {
        const newPrice = l.order_price !== undefined ? Number(l.order_price) : Number(exist.order_price || 0);
        const oldPrice = Number(exist.order_price || 0);
        if (priceChanged(oldPrice, newPrice)) {
          priceChanges = [{ id: Number(exist.id), code: l.code || exist.code, oldPrice, newPrice }];
          priceSync = syncPoPriceChanges(targetPo, priceChanges, operator);
        }
      }
    });
    tx.immediate();
    if (before) recordModifyAudit(req, targetPo, diffOrder(before, orderSnapshot(targetPo)));
    if (priceChanges.length) recordPriceSyncAudit(req, targetPo, priceSync, priceChanges);
    res.json({ success: true, price_sync: priceSync ? priceSyncSummary(priceSync) : null });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.delete('/api/purchase/lines/:id', requirePriceEdit, (req, res) => {
  try {
    const line = db.prepare(`${LINE_SEL} WHERE ol.id = ?`).get(req.params.id);
    if (!line) return res.status(404).json({ error: '采购明细不存在' });
    const po = requireOrderEdit(req, res, line.po_no);
    if (!po) return;
    const received = Number(line.received_qty || 0);
    if (received > 0) {
      return res.status(400).json({ error: `该明细已有到货记录（${received}），不能删除；如需撤销请先更正关联入库单` });
    }
    if (po.status === 'posted') {
      const cnt = db.prepare('SELECT COUNT(*) AS c FROM order_lines WHERE po_no = ?').get(line.po_no).c;
      if (cnt <= 1) {
        return res.status(400).json({ error: '已确认的采购单至少要保留一行有效明细', code: 'PO_LAST_LINE' });
      }
    }
    const before = po.status === 'posted' ? orderSnapshot(line.po_no) : null;
    db.prepare("DELETE FROM order_lines WHERE id = ?").run(req.params.id);
    if (before) recordModifyAudit(req, line.po_no, diffOrder(before, orderSnapshot(line.po_no)));
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

// 采购明细综合查询（全部 / 按采购单 / 按合同）
// 明细行的到货状态 / 逾期天数下推 SQL（与 enrichLine 同源）；数量存 1e6，
// 原来的 0.0001 容差换成 100 个定点单位，排序与筛选口径才与列表一致。
const LINE_DERIVED = `SELECT q.*,
  CASE WHEN q.manual_status IN ('已关闭','已取消') THEN q.manual_status
       WHEN COALESCE(q.received_qty,0) <= 0 THEN '未到货'
       WHEN COALESCE(q.received_qty,0) + 100 < COALESCE(q.order_qty,0) THEN '部分到货'
       ELSE '已到货' END AS line_status,
  (CASE WHEN COALESCE(q.expected_date,'') <> ''
     AND q.manual_status NOT IN ('已关闭','已取消')
     AND (COALESCE(q.received_qty,0) <= 0 OR COALESCE(q.received_qty,0) + 100 < COALESCE(q.order_qty,0))
     AND julianday('now') - julianday(q.expected_date) > 0
     THEN CAST(julianday('now') - julianday(q.expected_date) AS INTEGER) ELSE 0 END) AS overdue_days
  FROM (${LINE_SEL}) q`;
const LINE_FROM = `FROM (${LINE_DERIVED}) x WHERE 1=1`;
const LINE_SORT = {
  po_no: { sql: 'x.po_no', type: 'zh' },
  code: { sql: 'x.code', type: 'zh' },
  contract_no_eff: { sql: 'x.contract_no_eff', type: 'zh' },
  received_qty: { sql: 'x.received_qty' },
  order_amount: { sql: 'x.order_amount' },
  line_status: { sql: 'x.line_status', type: 'zh' },
  overdue_days: { sql: 'x.overdue_days' },
};

function purchaseLineWhere(q) {
  const w = [], p = [];
  if (q.poNo) { w.push('x.po_no = ?'); p.push(q.poNo); }
  if (q.contractNo) { w.push('x.contract_no_eff = ?'); p.push(q.contractNo); }
  if (q.supplier) { w.push('x.po_supplier LIKE ?'); p.push('%' + q.supplier + '%'); }
  if (q.dateFrom) { w.push('x.po_date >= ?'); p.push(q.dateFrom); }
  if (q.dateTo) { w.push('x.po_date <= ?'); p.push(q.dateTo + ' 23:59:59'); }
  if (q.keyword) {
    const k = kwClause(['x.code', 'x.po_no', 'x.contract_no', 'x.contract_no_eff', 'x.po_supplier',
      'x.material_name', 'x.material_spec', 'x.material_brand'], q.keyword, { escape: true });
    if (k.sql) { w.push('(' + k.sql + ')'); p.push(...k.params); }
  }
  const st = String(q.kpi || q.deliveryStatus || '');
  if (['未到货', '部分到货', '已到货'].includes(st)) { w.push('x.line_status = ?'); p.push(st); }
  else if (st === 'od') w.push('x.overdue_days > 0');
  return { sql: w.length ? ' AND ' + w.join(' AND ') : '', params: p };
}

router.get('/api/purchase/lines', requirePerm('purchase', 'view'), (req, res) => {
  const pg = paging(req.query);
  const where = purchaseLineWhere(req.query);
  if (!pg.paged) {
    const sql = `SELECT x.* ${LINE_FROM}${where.sql} ORDER BY x.po_no DESC, x.id`;
    return res.json(maskRows(req, db.prepare(sql).all(...where.params).map(enrichLine), ['order_price', 'order_amount']));
  }
  const canViewPrice = !!req.canViewPrice;
  const sortMap = canViewPrice ? LINE_SORT : Object.fromEntries(
    Object.entries(LINE_SORT).filter(([k]) => k !== 'order_amount'));
  const order = orderBy(req.query, sortMap, LINE_FROM, where.sql, where.params,
    'x.po_no DESC, x.id ASC', 'x.id ASC');
  const rows = db.prepare(`SELECT x.* ${LINE_FROM}${where.sql} ORDER BY ${order.sql} LIMIT ? OFFSET ?`)
    .all(...where.params.concat(order.params, pg.size, pg.offset));
  const total = Number(db.prepare(`SELECT COUNT(*) AS n ${LINE_FROM}${where.sql}`).get(...where.params).n);
  // KPI 按实体范围统计；底部合计仍按当前筛选全集
  const kpiWhere = purchaseLineWhere(kpiScopeQuery(req.query));
  const kpi = db.prepare(`SELECT COUNT(*) AS n,
      SUM(CASE WHEN x.line_status='未到货' THEN 1 ELSE 0 END) AS unarrived,
      SUM(CASE WHEN x.line_status='部分到货' THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN x.line_status='已到货' THEN 1 ELSE 0 END) AS arrived,
      SUM(CASE WHEN x.overdue_days > 0 THEN 1 ELSE 0 END) AS od
    ${LINE_FROM}${kpiWhere.sql}`).get(...kpiWhere.params) || {};
  const kpiCounts = {
    '': Number(kpi.n || 0), '未到货': Number(kpi.unarrived || 0),
    '部分到货': Number(kpi.partial || 0), '已到货': Number(kpi.arrived || 0), od: Number(kpi.od || 0),
  };
  // 明细单位不统一，数量求和无意义；底部只给行数与未到货行数，按筛选全集统计
  const pending = db.prepare(`SELECT COALESCE(SUM(CASE WHEN x.line_status<>'已到货' THEN 1 ELSE 0 END),0) AS n
    ${LINE_FROM}${where.sql}`).get(...where.params);
  const sum = { docs: total, pending: Number((pending && pending.n) || 0) };
  res.json(listResponse(maskRows(req, rows.map(enrichLine), ['order_price', 'order_amount']),
    total, pg.page, pg.size, sum, kpiCounts));
});

// 单个采购明细的到货履历（下钻：这张明细被哪些入库单核销了多少）
router.get('/api/purchase/lines/:id/inbound', requirePerm('purchase', 'view'), (req, res) => {
  const line = db.prepare(`${LINE_SEL} WHERE ol.id = ?`).get(req.params.id);
  if (!line) return res.status(404).json({ error: '采购明细不存在' });
  const e = enrichLine(line);
  const rows = db.prepare(`
    SELECT i.id, i.date, i.qty, i.price, i.amount, i.grn_no, i.doc_no, i.txn_type,
           i.supplier, i.handler, i.remarks, i.order_line_id, d.status AS doc_status,
           d.created_at AS doc_created_at, d.confirmed_at AS doc_confirmed_at
    FROM inbound i
    LEFT JOIN inbound_docs d ON i.doc_no = d.doc_no
    WHERE i.status = 'posted' AND (
      i.order_line_id = ? OR (
        i.order_line_id = 0 AND i.po_no = ? AND i.code = ?
        AND (? = '' OR TRIM(COALESCE(i.contract_no,'')) = '' OR i.contract_no = ?)
      )
    )
    ORDER BY i.date, i.id`).all(e.id, e.po_no, e.code, e.contract_no_eff, e.contract_no_eff);

  let acc = 0;
  const history = rows.map(r => {
    acc += Number(r.qty || 0);
    return { ...r, cum_qty: r2(acc) };
  });
  // 无价格权限：行单价/金额与履历单价/金额不下发（累计到货数量保留）
  if (!req.canViewPrice) {
    delete e.order_price;
    delete e.order_amount;
    history.forEach(r => { delete r.price; delete r.amount; });
  }
  res.json({
    line: e,
    history,
    summary: {
      received_qty: e.received_qty,
      unreceived_qty: e.unreceived_qty,
      inbound_count: history.length,
      order_qty: Number(e.order_qty || 0),
    },
  });
});

// 供入库选单：按采购单 / 按合同 带出未到齐的明细
// excludeInboundDoc：更正预填时临时排除原单已过账数量（不计入其他退货占用）
router.get('/api/purchase/lines/by-po/:poNo', requirePerm('purchase', 'view'), (req, res) => {
  try {
    res.json(maskRows(req, getOrderLinesForInbound(req.params.poNo, { excludeDocNo: req.query.excludeInboundDoc || '' }), ['order_price', 'order_amount']));
  } catch (e) { return writeFail(res, e); }
});

router.get('/api/purchase/lines/by-contract/:contractNo', requirePerm('purchase', 'view'), (req, res) => {
  try {
    res.json(maskRows(req, getOrderLinesByContract(req.params.contractNo, { excludeDocNo: req.query.excludeInboundDoc || '' }), ['order_price', 'order_amount']));
  } catch (e) { return writeFail(res, e); }
});

// ==================== 采购入库单头来源（2026-11 第八批） ====================
// 采购单/合同混排，只返回「还有未到货明细行」的来源；已全部到货的不出现。
// refs：采购单来源带出涉及的合同，合同来源带出覆盖的采购单，供前端只读派生展示。
router.get('/api/purchase/inbound-sources', requirePerm('purchase', 'view'), (req, res) => {
  const orders = db.prepare("SELECT po_no, date, supplier, manual_status FROM purchase_orders ORDER BY date DESC").all();
  const contracts = db.prepare("SELECT contract_no, supplier, status FROM contracts ORDER BY contract_no").all();
  // 先在 SQL 侧滤掉已到齐的行，避免把全部采购行（含相关子查询）读进内存
  const allLines = db.prepare(`${LINE_SEL} WHERE ol.order_qty > (${RECEIVED_BY_LINE})`).all().map(enrichLine);
  const byPo = new Map();
  const byContract = new Map();
  allLines.forEach(l => {
    if (!byPo.has(l.po_no)) byPo.set(l.po_no, []);
    byPo.get(l.po_no).push(l);
    const ct = String(l.contract_no_eff || '').trim();
    if (!ct) return;
    if (!byContract.has(ct)) byContract.set(ct, []);
    byContract.get(ct).push(l);
  });
  const out = [];
  orders.forEach(o => {
    if (o.manual_status === '已取消' || o.manual_status === '已关闭') return;
    const lines = (byPo.get(o.po_no) || []).filter(l => Number(l.unreceived_qty) > 0);
    if (!lines.length) return;
    out.push({
      kind: 'po', no: o.po_no, supplier: o.supplier || '', date: o.date || '',
      pending_lines: lines.length,
      refs: [...new Set(lines.map(l => String(l.contract_no_eff || '').trim()).filter(Boolean))].sort(),
    });
  });
  contracts.forEach(c => {
    const lines = (byContract.get(c.contract_no) || []).filter(l => Number(l.unreceived_qty) > 0);
    if (!lines.length) return;
    out.push({
      kind: 'contract', no: c.contract_no, supplier: c.supplier || '', date: '',
      pending_lines: lines.length,
      refs: [...new Set(lines.map(l => l.po_no).filter(Boolean))].sort(),
    });
  });
  res.json(out);
});

// 指定采购单/合同下的全部采购行（含已到齐），用于入库页的物料范围与未到货展示
router.get('/api/purchase/inbound-scope-lines', requirePerm('purchase', 'view'), (req, res) => {
  const poNo = String(req.query.poNo || '').trim();
  const contractNo = String(req.query.contractNo || '').trim();
  const excludeDocNo = String(req.query.excludeDocNo || '').trim();
  if (!poNo && !contractNo) return res.json([]);
  res.json(maskRows(req, getPurchaseScopeLines(poNo ? { poNo } : { contractNo }, { excludeDocNo }), ['order_price', 'order_amount']));
});

// ==================== 合同 ====================

// 合同汇总的派生数字下推 SQL。注意 db 包装层会按「结果列名」自动把
// order_amount/received_amount 从定点整数还原成元，所以 CTE 内部一律用 agg_ 前缀
// 保存定点原值，只在最外层投影成金额列名，避免二次除以 100。
// 数量 1e6 × 单价 1e8 → 分积 1e14；换算到「分」需再除以 1e12。
const CONTRACT_AGG = `WITH cagg AS (
  SELECT ${EFF_CONTRACT} AS c, COUNT(*) AS n, COUNT(DISTINCT ol.po_no) AS pos,
    COALESCE(SUM(ol.order_amount),0) AS oa,
    COALESCE(SUM(${RECEIVED_BY_LINE} * ol.order_price),0) AS ra,
    MIN(po.expected_date) AS ef, MAX(po.expected_date) AS et
  FROM order_lines ol LEFT JOIN purchase_orders po ON ol.po_no = po.po_no
  GROUP BY ${EFF_CONTRACT}
)`;
const CONTRACT_BASE = `SELECT c.*,
  COALESCE(a.pos,0) AS po_count, COALESCE(a.n,0) AS line_count,
  a.oa AS order_amount,
  CAST(ROUND(a.ra / 1000000000000.0) AS INTEGER) AS received_amount,
  COALESCE(a.ef,'') AS expected_from, COALESCE(a.et,'') AS expected_to,
  CASE WHEN a.oa > 0 THEN ROUND(a.ra / (a.oa * 1000000000000.0) * 100, 1) ELSE 0 END AS receive_rate
  FROM contracts c LEFT JOIN cagg a ON a.c = c.contract_no`;
const CONTRACT_FROM = `FROM (${CONTRACT_BASE}) x WHERE 1=1`;
const CONTRACT_SORT = {
  contract_no: { sql: 'x.contract_no', type: 'zh' },
  name: { sql: 'x.name', type: 'zh' },
  supplier: { sql: 'x.supplier', type: 'zh' },
  sign_date: { sql: 'x.sign_date' },
  amount: { sql: 'x.amount' },
  po_count: { sql: 'x.po_count' },
  line_count: { sql: 'x.line_count' },
  order_amount: { sql: 'x.order_amount' },
  receive_rate: { sql: 'x.receive_rate' },
  status: { sql: 'x.status', type: 'zh' },
};

function contractListWhere(q) {
  const w = [], p = [];
  if (q.supplier) { w.push('x.supplier LIKE ?'); p.push('%' + q.supplier + '%'); }
  const st = String(q.status || q.kpi || '');
  if (st === 'active') w.push("COALESCE(x.status,'') IN ('','active')");
  else if (st) w.push('x.status = ?'), p.push(st);
  if (q.keyword) {
    const k = kwClause(['x.contract_no', 'x.name', 'x.supplier', 'x.remarks'], q.keyword, { escape: true });
    if (k.sql) { w.push('(' + k.sql + ')'); p.push(...k.params); }
  }
  return { sql: w.length ? ' AND ' + w.join(' AND ') : '', params: p };
}

// 合同汇总列表（含采购单数、明细数、金额、到货率、预计到货区间）
router.get('/api/purchase/contracts', requirePerm('purchase', 'view'), (req, res) => {
  const pg = paging(req.query);
  const where = contractListWhere(req.query);
  const base = `${CONTRACT_FROM}${where.sql}`;
  const mapRows = rows => rows.map(c => ({
    ...c,
    order_amount: r2(c.order_amount),
    received_amount: r2(c.received_amount),
    receive_rate: Number(c.receive_rate || 0),
  }));
  if (!pg.paged) {
    const sql = `${CONTRACT_AGG} SELECT x.* ${base} ORDER BY x.contract_no`;
    return res.json(maskRows(req, mapRows(db.prepare(sql).all(...where.params)),
      ['amount', 'order_amount', 'received_amount', 'receive_rate']));
  }
  const canViewPrice = !!req.canViewPrice;
  const sortMap = canViewPrice ? CONTRACT_SORT : Object.fromEntries(
    Object.entries(CONTRACT_SORT).filter(([k]) => !['amount', 'order_amount', 'receive_rate'].includes(k)));
  const order = orderBy(req.query, sortMap, CONTRACT_FROM, where.sql, where.params,
    'x.contract_no ASC', 'x.contract_no ASC', CONTRACT_AGG);
  const rows = db.prepare(`${CONTRACT_AGG} SELECT x.* ${CONTRACT_FROM}${where.sql} ORDER BY ${order.sql} LIMIT ? OFFSET ?`)
    .all(...where.params.concat(order.params, pg.size, pg.offset));
  const total = Number(db.prepare(`${CONTRACT_AGG} SELECT COUNT(*) AS n ${base}`).get(...where.params).n);
  // KPI 按实体范围统计，不受关键字/状态分段影响
  const kpiWhere = contractListWhere(kpiScopeQuery(req.query));
  const counts = db.prepare(`${CONTRACT_AGG} SELECT x.status AS status, COUNT(*) AS n ${CONTRACT_FROM}${kpiWhere.sql} GROUP BY x.status`)
    .all(...kpiWhere.params);
  const active = counts.filter(r => !r.status || r.status === 'active').reduce((s, r) => s + Number(r.n), 0);
  const closed = counts.filter(r => r.status === 'closed').reduce((s, r) => s + Number(r.n), 0);
  const kpiCounts = { '': counts.reduce((s, r) => s + Number(r.n || 0), 0), active, closed };
  // 底部合计按当前筛选全集下推 SQL，不能拿本页求和；金额受价格权限约束
  const agg = db.prepare(`${CONTRACT_AGG} SELECT COALESCE(SUM(x.po_count),0) AS po_count,
      COALESCE(SUM(x.line_count),0) AS line_count, COALESCE(SUM(x.order_amount),0) AS order_amount
    ${base}`).get(...where.params) || {};
  const sum = {
    docs: total,
    po_count: Number(agg.po_count || 0),
    line_count: Number(agg.line_count || 0),
  };
  if (canViewPrice) sum.order_amount = r2(Number(agg.order_amount || 0));
  res.json(listResponse(maskRows(req, mapRows(rows),
    ['amount', 'order_amount', 'received_amount', 'receive_rate']), total, pg.page, pg.size, sum, kpiCounts));
});

// 合同详情（合同头 + 采购单清单 + 采购明细 + 入库明细 + 汇总 + 操作日志）
router.get('/api/purchase/contracts/:contractNo', requirePerm('purchase', 'view'), (req, res) => {
  const no = req.params.contractNo;
  const contract = db.prepare("SELECT * FROM contracts WHERE contract_no = ?").get(no);
  if (!contract) return res.status(404).json({ error: '合同不存在' });

  const lines = db.prepare(`${LINE_SEL} WHERE ${EFF_CONTRACT} = ? ORDER BY ol.po_no, ol.id`).all(no).map(enrichLine);
  const poNos = [...new Set(lines.map(l => l.po_no))];

  const orders = poNos.length
    ? db.prepare(`SELECT * FROM purchase_orders WHERE po_no IN (${poNos.map(() => '?').join(',')}) ORDER BY date DESC`).all(...poNos)
    : [];

  const orderAmount = lines.reduce((s, l) => s + Number(l.order_amount || 0), 0);
  const receivedAmount = lines.reduce((s, l) => s + Number(l.received_qty || 0) * Number(l.order_price || 0), 0);
  const receivedQty = lines.reduce((s, l) => s + Number(l.received_qty || 0), 0);
  const orderQty = lines.reduce((s, l) => s + Number(l.order_qty || 0), 0);

  const inboundDocs = db.prepare(`
    SELECT d.doc_no, d.date, d.txn_type, d.supplier, d.handler, d.status, d.po_no, d.contract_no, d.confirmed_at,
      (SELECT COUNT(*) FROM inbound i WHERE i.doc_no = d.doc_no) AS line_count,
      (SELECT COALESCE(SUM(i.qty),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_qty,
      (SELECT COALESCE(SUM(i.amount),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_amount
    FROM inbound_docs d
    WHERE d.doc_no <> '' AND d.doc_no IN (
      SELECT DISTINCT i.doc_no FROM inbound i
      WHERE i.doc_no <> '' AND i.status = 'posted'
        AND (TRIM(COALESCE(i.contract_no,'')) = ?
          OR i.order_line_id IN (
            SELECT ol.id FROM order_lines ol
            JOIN purchase_orders po ON po.po_no = ol.po_no
            WHERE ${EFF_CONTRACT} = ?))
    )
    ORDER BY d.date DESC, d.created_at DESC`).all(no, no);

  const relatedDocs = relatedInboundDocs({ contractNo: no });
  const summary = {
    po_count: poNos.length,
    line_count: lines.length,
    order_qty: r2(orderQty),
    order_amount: r2(orderAmount),
    received_qty: r2(receivedQty),
    unreceived_qty: r2(orderQty - receivedQty),
    received_amount: r2(receivedAmount),
    receive_rate: orderAmount > 0 ? Math.round(receivedAmount / orderAmount * 1000) / 10 : 0,
  };

  // 无价格权限：合同金额、行单价/金额、入库单金额、汇总金额与到货率整组不下发
  if (!req.canViewPrice) {
    delete contract.amount;
    lines.forEach(l => { delete l.order_price; delete l.order_amount; });
    inboundDocs.forEach(d => { delete d.total_amount; });
    relatedDocs.forEach(d => { delete d.total_amount; });
    delete summary.order_amount;
    delete summary.received_amount;
    delete summary.receive_rate;
  }
  res.json({
    ...contract,
    orders,
    lines,
    inbound_docs: inboundDocs,
    related_inbound_docs: relatedDocs.filter(r => r.txn_type !== '采购退货'),
    related_return_docs: relatedDocs.filter(r => r.txn_type === '采购退货'),
    logs: fetchLogs('purchase', no, 200, !!req.canViewPrice),
    summary,
  });
});

router.post('/api/purchase/contracts', requirePerm('purchase', 'manage'), requirePriceEdit, (req, res) => {
  const b = req.body || {};
  if (!b.contract_no) return res.status(400).json({ error: '合同号不能为空' });
  try {
    db.prepare(`INSERT INTO contracts (contract_no,name,supplier,sign_date,amount,status,remarks,created_by)
      VALUES (@contract_no,@name,@supplier,@sign_date,@amount,@status,@remarks,@created_by)`)
      .run({
        contract_no: String(b.contract_no).trim(), name: b.name || '', supplier: b.supplier || '',
        sign_date: b.sign_date || '', amount: Number(b.amount || 0),
        status: b.status || 'active', remarks: b.remarks || '',
        created_by: req.user?.name || req.user?.username || '',
      });
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.put('/api/purchase/contracts/:contractNo', requirePerm('purchase', 'manage'), requirePriceEdit, (req, res) => {
  const no = req.params.contractNo;
  const b = req.body || {};
  try {
    const exist = db.prepare("SELECT contract_no, amount FROM contracts WHERE contract_no = ?").get(no);
    if (!exist) return res.status(404).json({ error: '合同不存在' });
    // 无 price:edit 的前端不渲染金额输入框，也不会回传 amount：沿用原值，避免被写成 0
    const amount = !req.canEditPrice && b.amount === undefined ? exist.amount : Number(b.amount || 0);
    db.prepare(`UPDATE contracts SET name=@name,supplier=@supplier,sign_date=@sign_date,
      amount=@amount,status=@status,remarks=@remarks WHERE contract_no=@contract_no`)
      .run({
        contract_no: no, name: b.name || '', supplier: b.supplier || '',
        sign_date: b.sign_date || '', amount,
        status: b.status || 'active', remarks: b.remarks || '',
      });
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

router.delete('/api/purchase/contracts/:contractNo', requirePerm('purchase', 'delete'), (req, res) => {
  const no = req.params.contractNo;
  try {
    const used = db.prepare(`
      SELECT (SELECT COUNT(*) FROM order_lines WHERE contract_no = ?) AS a,
             (SELECT COUNT(*) FROM purchase_orders WHERE contract_no = ?) AS b,
             (SELECT COUNT(*) FROM inbound WHERE contract_no = ? AND status = 'posted') AS c`)
      .get(no, no, no);
    if (used.a + used.b + used.c > 0) {
      return res.status(400).json({ error: '合同已被采购单/入库单引用，不能删除' });
    }
    db.prepare("DELETE FROM contracts WHERE contract_no = ?").run(no);
    res.json({ success: true });
  } catch (e) {
    return writeFail(res, e);
  }
});

module.exports = router;
