/**
 * 退货与退库聚合查询
 *
 * 只做「读」的聚合：把 inbound_docs 里的「采购退货」与 outbound_docs 里的
 * 「领料退库」归一成统一字段，供前端退货模块使用。
 * 写入（创建/确认/更正）仍走 /api/inbound-docs 与 /api/outbound-docs，避免复制业务逻辑。
 *
 * 两种单据都走「作废重开」更正：作废单默认不进列表，includeHistory=1 或关键字搜索时可见。
 */
const express = require('express');
const db = require('../db');
const { requirePerm } = require('../middleware/auth');
const { kwClause } = require('../utils/search');
const { paging, orderBy, summary, listResponse } = require('../utils/doc-list');
const {
  getReturnOriginOptions,
  getPurchaseReturnOriginLines,
  getPurchaseReturnScopeLines,
} = require('../services/stock');
const { maskRows } = require('../services/price-mask');
const { withEn } = require('../services/errors');

const router = express.Router();

const SUB_PURCHASE = '采购退货';
const SUB_MISC = '零星退货';
const SUB_STOCK = '领料退库';
const TXN_STOCK = '领料退库';

// 前端/接口传参归一：支持子类型中文名、英文简写
function resolveSubType(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  if (v === SUB_PURCHASE || v === 'purchase') return SUB_PURCHASE;
  if (v === SUB_MISC || v === 'misc') return SUB_MISC;
  if (v === SUB_STOCK || v === TXN_STOCK || v === 'stock') return SUB_STOCK;
  return null;
}

// 两个账本归一后的基础集合
const BASE_SQL = `
SELECT d.doc_no AS doc_no,
       d.date AS date,
       d.txn_type AS sub_type,
       'inbound' AS ledger,
       'out' AS direction,
       CASE WHEN d.txn_type = '${SUB_MISC}'
         THEN COALESCE((SELECT o.supplier FROM inbound_docs o WHERE o.doc_no = d.origin_doc_no), '')
         ELSE COALESCE(d.supplier, '') END AS party,
       COALESCE(NULLIF(d.origin_doc_no, ''), NULLIF(d.return_ref_no, ''), NULLIF(d.po_no, ''), NULLIF(d.contract_no, ''), '') AS ref_no,
       COALESCE(d.return_tier, '') AS return_tier,
       COALESCE(d.origin_doc_no, '') AS origin_doc_no,
       COALESCE(d.return_ref_no, '') AS return_ref_no,
       COALESCE(d.return_reason, '') AS return_reason,
       (CASE WHEN d.return_tier = 'none' THEN 1 ELSE 0 END) AS no_origin_flag,
       d.status AS status,
       COALESCE(d.corrected_by_doc_no, '') AS corrected_by_doc_no,
       COALESCE(d.voided_at, '') AS voided_at,
       COALESCE(d.voided_by, '') AS voided_by,
       COALESCE(d.handler, '') AS handler,
       COALESCE(d.remarks, '') AS remarks,
       d.created_at AS created_at,
       (SELECT COUNT(*) FROM inbound i WHERE i.doc_no = d.doc_no) AS line_count,
       (SELECT COALESCE(SUM(ABS(i.qty)), 0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_qty,
       (SELECT COALESCE(SUM(i.amount), 0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_amount
  FROM inbound_docs d
 WHERE d.txn_type IN ('${SUB_PURCHASE}', '${SUB_MISC}')
UNION ALL
SELECT d.doc_no AS doc_no,
       d.date AS date,
       '${SUB_STOCK}' AS sub_type,
       'outbound' AS ledger,
       'in' AS direction,
       COALESCE(d.destination, '') AS party,
       COALESCE(d.origin_doc_no, '') AS ref_no,
       '' AS return_tier,
       COALESCE(d.origin_doc_no, '') AS origin_doc_no,
       '' AS return_ref_no,
       COALESCE(d.return_reason, '') AS return_reason,
       (CASE WHEN TRIM(COALESCE(d.origin_doc_no, '')) = '' THEN 1 ELSE 0 END) AS no_origin_flag,
       d.status AS status,
       COALESCE(d.corrected_by_doc_no, '') AS corrected_by_doc_no,
       COALESCE(d.voided_at, '') AS voided_at,
       COALESCE(d.voided_by, '') AS voided_by,
       COALESCE(d.handler, '') AS handler,
       COALESCE(d.remarks, '') AS remarks,
       d.created_at AS created_at,
       (SELECT COUNT(*) FROM outbound o WHERE o.doc_no = d.doc_no) AS line_count,
       (SELECT COALESCE(SUM(ABS(o.qty)), 0) FROM outbound o WHERE o.doc_no = d.doc_no) AS total_qty,
       (SELECT COALESCE(SUM(o.cost_amount), 0) FROM outbound o WHERE o.doc_no = d.doc_no) AS total_amount
  FROM outbound_docs d
 WHERE d.txn_type = '${TXN_STOCK}'`;

function withDerived(req, row) {
  const total = Number(row.total_qty || 0);
  const status = String(row.status || '');
  const out = {
    ...row,
    return_tier: String(row.return_tier || ''),
    no_origin: Number(row.no_origin_flag || 0) === 1,
    total_qty: total,
    total_amount: Number(row.total_amount || 0),
    is_voided: status === 'voided',
    can_correct: status === 'posted' && !String(row.corrected_by_doc_no || '').trim(),
    can_confirm: status === 'draft',
    can_edit: status === 'draft',
  };
  if (!req.canViewPrice) delete out.total_amount;
  return out;
}

// 退货/退库单据列表：筛选分 scope（类型/无原单，KPI 计数用）与 filter（再叠加关键字/日期/状态）。
// 关键字字段与前端 retVisibleRows 对齐；传 pageSize 才分页，不传仍返回全量裸数组。
const RET_KW_FIELDS = ['t.doc_no', 't.sub_type', 't.party', 't.ref_no', 't.handler', 't.remarks', 't.corrected_by_doc_no'];
const RET_SORT = {
  doc_no: { sql: 't.doc_no', type: 'zh' },
  date: { sql: 't.date', tie: 't.created_at DESC' },
  sub_type: { sql: 't.sub_type', type: 'zh' },
  party: { sql: 't.party', type: 'zh' },
  ref_no: { sql: 't.ref_no', type: 'zh' },
  line_count: { sql: 't.line_count' },
  total_qty: { sql: 't.total_qty' },
  total_amount: { sql: 't.total_amount' },
  handler: { sql: 't.handler', type: 'zh' },
  status: { sql: 't.status' },
  remarks: { sql: 't.remarks', type: 'zh' },
};
const RET_FROM = `FROM (${BASE_SQL}) t WHERE 1=1`;

function returnsWhere(q, subType) {
  const scope = [], filter = [], pScope = [], pFilter = [];
  const addBoth = (cond, ...vals) => { scope.push(cond); filter.push(cond); pScope.push(...vals); pFilter.push(...vals); };
  const addFilter = (cond, ...vals) => { filter.push(cond); pFilter.push(...vals); };
  if (subType) addBoth('t.sub_type = ?', subType);
  if (String(q.noOrigin || '') === '1') addBoth('t.no_origin_flag = 1');
  if (q.status) addFilter('t.status = ?', q.status);
  else if (!q.keyword && !q.includeHistory) addBoth("t.status <> 'voided'");
  if (q.dateFrom) addFilter('t.date >= ?', q.dateFrom);
  if (q.dateTo) addFilter('t.date < ?', q.dateTo + ' 23:59:59');
  if (q.keyword) {
    const k = kwClause(RET_KW_FIELDS, q.keyword, { escape: true });
    if (k.sql) addFilter('(' + k.sql + ')', ...k.params);
  }
  const join = (parts, ps) => ({ sql: parts.length ? ' AND ' + parts.join(' AND ') : '', params: ps });
  return { scope: join(scope, pScope), filter: join(filter, pFilter) };
}

// 聚合列表：支持 type / status / keyword / 日期区间 / 分页
router.get('/api/returns/docs', requirePerm('returns', 'view'), (req, res) => {
  const subType = resolveSubType(req.query.type);
  if (subType === null) {
    return res.status(400).json({ error: '无效的退货类型', code: 'INVALID_RETURN_TYPE' });
  }
  const pg = paging(req.query);
  const where = returnsWhere(req.query, subType);
  const base = `${RET_FROM}${where.filter.sql}`;
  if (!pg.paged) {
    // 兼容旧调用点的全量分支设硬上限：该 SQL 内含两次全表 UNION 与相关子查询
    const rows = db.prepare(`SELECT * ${base} ORDER BY t.date DESC, t.created_at DESC LIMIT 2000`)
      .all(...where.filter.params);
    return res.json(rows.map(r => withDerived(req, r)));
  }

  const canViewPrice = !!req.canViewPrice;
  const sortMap = canViewPrice ? RET_SORT : Object.fromEntries(
    Object.entries(RET_SORT).filter(([k]) => k !== 'total_amount'));
  const order = orderBy(req.query, sortMap, RET_FROM, where.filter.sql, where.filter.params, 't.date DESC, t.created_at DESC', 't.doc_no ASC');
  const rows = db.prepare(`SELECT * ${base} ORDER BY ${order.sql} LIMIT ? OFFSET ?`)
    .all(...where.filter.params.concat(order.params, pg.size, pg.offset));
  const total = Number(db.prepare(`SELECT COUNT(*) AS n ${base}`).get(...where.filter.params).n);
  const kpi = summary(`${RET_FROM}${where.scope.sql}`, '', where.scope.params, '', false, 't.status');
  const kpiCounts = { '': kpi.docs, draft: kpi.draft, posted: kpi.posted, voided: kpi.voided };
  const sum = summary(base, '', where.filter.params, 't.total_amount', canViewPrice, 't.status');
  // withDerived 内部已按 req.canViewPrice 删除 total_amount，这里只负责把 req 传进去
  const derived = rows.map(r => withDerived(req, r));
  res.json({
    ...listResponse(derived, total, pg.page, pg.size, sum, kpiCounts),
    // 兼容旧调用点：原本返回 pageSize / totalPages
    pageSize: pg.size,
    totalPages: Math.max(1, Math.ceil(total / pg.size)),
  });
});

// 单据详情：统一返回头信息、明细行、操作日志与更正资格
router.get('/api/returns/docs/:docNo', requirePerm('returns', 'view'), (req, res) => {
  const docNo = req.params.docNo;

  const ib = db.prepare("SELECT * FROM inbound_docs WHERE doc_no = ? AND txn_type IN (?, ?)").get(docNo, SUB_PURCHASE, SUB_MISC);
  if (ib) return sendInboundDetail(req, res, ib);

  const ob = db.prepare("SELECT * FROM outbound_docs WHERE doc_no = ? AND txn_type = ?").get(docNo, TXN_STOCK);
  if (ob) return sendOutboundDetail(req, res, ob);

  return res.status(404).json({ error: '退货/退库单据不存在', code: 'RETURN_DOC_NOT_FOUND' });
});

function sendInboundDetail(req, res, doc) {
  const lines = db.prepare(`SELECT i.*, m.name AS material_name, m.spec AS material_spec,
      m.unit AS material_unit, m.brand AS material_brand, m.category AS material_category
    FROM inbound i LEFT JOIN materials m ON i.code = m.code
    WHERE i.doc_no = ? ORDER BY i.id ASC`).all(doc.doc_no);
  const logs = db.prepare('SELECT * FROM inbound_doc_logs WHERE doc_no = ? ORDER BY id ASC').all(doc.doc_no);

  // 关联档明细附上来源入库单号，便于追溯成本
  const originIds = [...new Set(lines.map(l => Number(l.origin_line_id) || 0).filter(Boolean))];
  if (originIds.length) {
    const srcRows = db.prepare(`SELECT id, doc_no FROM inbound
      WHERE id IN (${originIds.map(() => '?').join(',')})`).all(...originIds);
    const srcMap = Object.fromEntries(srcRows.map(r => [String(r.id), r.doc_no]));
    lines.forEach(l => { l.source_doc_no = srcMap[String(l.origin_line_id)] || ''; });
  }

  const tierInfo = {
    return_tier: doc.return_tier || '',
    origin_doc_no: doc.origin_doc_no || '',
    return_ref_no: doc.return_ref_no || '',
    return_reason: doc.return_reason || '',
  };
  const summary = {
    line_count: lines.length,
    total_qty: lines.reduce((s, l) => s + Math.abs(Number(l.qty || 0)), 0),
    total_amount: lines.reduce((s, l) => s + Number(l.amount || 0), 0),
  };
  const status = String(doc.status || '');

  // 原入库单（反向关联）：补数量合计/金额合计，与正向关联列表字段一致
  // supplier 供零星退货展示「来源单位」
  const originDoc = tierInfo.origin_doc_no
    ? db.prepare(`SELECT d.doc_no, d.date, d.txn_type, d.status, d.supplier,
        (SELECT COUNT(*) FROM inbound i WHERE i.doc_no = d.doc_no) AS line_count,
        (SELECT COALESCE(SUM(i.qty),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_qty,
        (SELECT COALESCE(SUM(i.amount),0) FROM inbound i WHERE i.doc_no = d.doc_no) AS total_amount
      FROM inbound_docs d WHERE d.doc_no = ?`).get(tierInfo.origin_doc_no) || null
    : null;

  // 无价格权限：明细单价/金额、合计金额、原单金额整组不下发（数量类保留）
  if (!req.canViewPrice) {
    lines.forEach(l => { delete l.price; delete l.amount; });
    delete summary.total_amount;
    if (originDoc) delete originDoc.total_amount;
  }
  res.json({
    ...doc,
    ...tierInfo,
    no_origin: tierInfo.return_tier === 'none',
    sub_type: doc.txn_type,
    ledger: 'inbound',
    direction: 'out',
    party: doc.txn_type === SUB_MISC ? (originDoc ? originDoc.supplier || '' : '') : (doc.supplier || ''),
    source_unit: doc.txn_type === SUB_MISC ? (originDoc ? originDoc.supplier || '' : '') : '',
    ref_no: tierInfo.origin_doc_no || tierInfo.return_ref_no || doc.po_no || doc.contract_no || '',
    is_voided: status === 'voided',
    can_correct: status === 'posted' && !String(doc.corrected_by_doc_no || '').trim(),
    can_confirm: status === 'draft',
    can_edit: status === 'draft',
    origin_doc: originDoc,
    lines,
    logs,
    summary,
  });
}

function sendOutboundDetail(req, res, doc) {
  const lines = db.prepare(`SELECT o.*, m.name AS material_name, m.spec AS material_spec,
      m.unit AS material_unit, m.brand AS material_brand, m.category AS material_category
    FROM outbound o LEFT JOIN materials m ON o.code = m.code
    WHERE o.doc_no = ? ORDER BY o.id ASC`).all(doc.doc_no);
  const logs = db.prepare('SELECT * FROM outbound_doc_logs WHERE doc_no = ? ORDER BY id ASC').all(doc.doc_no);

  const summary = {
    line_count: lines.length,
    total_qty: lines.reduce((s, l) => s + Math.abs(Number(l.qty || 0)), 0),
    total_amount: lines.reduce((s, l) => s + Number(l.cost_amount || 0), 0),
  };
  const status = String(doc.status || '');
  // 原出库单（反向关联）：补数量合计/金额合计，与正向关联列表字段一致
  const originDoc = doc.origin_doc_no
    ? db.prepare(`SELECT d.doc_no, d.date, d.txn_type, d.status,
        (SELECT COUNT(*) FROM outbound o WHERE o.doc_no = d.doc_no) AS line_count,
        (SELECT COALESCE(SUM(o.qty),0) FROM outbound o WHERE o.doc_no = d.doc_no) AS total_qty,
        (SELECT COALESCE(SUM(o.cost_amount),0) FROM outbound o WHERE o.doc_no = d.doc_no) AS total_amount
      FROM outbound_docs d WHERE d.doc_no = ?`).get(doc.origin_doc_no) || null
    : null;

  // 无价格权限：明细成本单价/金额、合计金额、原单金额整组不下发（数量类保留）
  if (!req.canViewPrice) {
    lines.forEach(l => { delete l.cost_price; delete l.cost_amount; });
    delete summary.total_amount;
    if (originDoc) delete originDoc.total_amount;
  }
  res.json({
    ...doc,
    sub_type: SUB_STOCK,
    ledger: 'outbound',
    direction: 'in',
    party: doc.destination || '',
    ref_no: doc.origin_doc_no || '',
    no_origin: !String(doc.origin_doc_no || '').trim(),
    is_voided: status === 'voided',
    can_correct: status === 'posted' && !String(doc.corrected_by_doc_no || '').trim(),
    can_confirm: status === 'draft',
    can_edit: status === 'draft',
    origin_doc: originDoc,
    lines,
    logs,
    summary,
  });
}

// ==================== 采购退货三档只读接口（2026-11 第五批） ====================
// 档 1：可选原入库单 + 其可退明细
router.get('/api/returns/purchase/origins', requirePerm('returns', 'view'), (req, res) => {
  res.json(getReturnOriginOptions('采购入库'));
});

// 零星退货：只列零星入库原单，party 即来源单位
router.get('/api/returns/misc/origins', requirePerm('returns', 'view'), (req, res) => {
  res.json(getReturnOriginOptions('零星入库'));
});

router.get('/api/returns/misc/origin-lines', requirePerm('returns', 'view'), (req, res) => {
  const docNo = String(req.query.docNo || '').trim();
  if (!docNo) return res.status(400).json(withEn({ error: '缺少原入库单号', code: 'ORIGIN_DOC_REQUIRED' }));
  const origin = db.prepare('SELECT txn_type FROM inbound_docs WHERE doc_no=?').get(docNo);
  if (!origin || origin.txn_type !== '零星入库') {
    return res.status(400).json(withEn({ error: '零星退货只能关联零星入库单', code: 'ORIGIN_DOC_INVALID' }));
  }
  try {
    res.json(maskRows(req, getPurchaseReturnOriginLines(docNo, String(req.query.excludeDocNo || '').trim()), ['price']));
  } catch (e) {
    res.status(400).json(withEn({ error: e.message, code: e.code || 'RETURN_SOURCE_FAILED' }));
  }
});

router.get('/api/returns/purchase/origin-lines', requirePerm('returns', 'view'), (req, res) => {
  const docNo = String(req.query.docNo || '').trim();
  if (!docNo) return res.status(400).json({ error: '缺少原入库单号', code: 'ORIGIN_DOC_REQUIRED' });
  try {
    res.json(maskRows(req, getPurchaseReturnOriginLines(docNo, String(req.query.excludeDocNo || '').trim()), ['price']));
  } catch (e) {
    res.status(400).json({ error: e.message, code: e.code || 'RETURN_SOURCE_FAILED' });
  }
});

// 档 2：采购单/合同范围内跨多张入库单的可退明细
router.get('/api/returns/purchase/scope-lines', requirePerm('returns', 'view'), (req, res) => {
  const scope = String(req.query.scope || 'po');
  const refNo = String(req.query.refNo || '').trim();
  if (!['po', 'contract'].includes(scope)) {
    return res.status(400).json({ error: '关联范围必须是采购单或合同', code: 'INVALID_RETURN_SCOPE' });
  }
  if (!refNo) return res.status(400).json({ error: '缺少采购单号或合同号', code: 'RETURN_REF_REQUIRED' });
  try {
    res.json(maskRows(req, getPurchaseReturnScopeLines(scope, refNo, String(req.query.excludeDocNo || '').trim()), ['price']));
  } catch (e) {
    res.status(400).json({ error: e.message, code: e.code || 'RETURN_SOURCE_FAILED' });
  }
});

module.exports = router;
