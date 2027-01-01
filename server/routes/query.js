/**
 * 查询中心聚合接口（只读）
 *
 *   GET /api/query/docs             单据查询：入库/出库/盘点统一视图（服务端分页 + 排序）
 *   GET /api/query/receivers        领用人聚合（按 outbound_docs.receiver）
 *   GET /api/query/receivers/:name  某领用人的领用单据清单
 *   GET /api/analysis/stagnant      呆滞分析（阈值天数可配）
 *   GET /api/analysis/abc           ABC 分类（按区间出库成本累计占比）
 *   GET /api/analysis/turnover      库存周转率（区间净出库成本 / 每日结存金额均值）
 *
 * 说明：
 *  - 金额一律取生成列（inbound.amount / outbound.cost_amount），不在这里用 JS 乘算，
 *    避免 qty*price 超出 2^53 后丢精度；scaled-db 会按列名把「分」还原成「元」。
 *  - 盘点单状态 confirmed 在本接口统一对外呈现为 posted，与「draft / posted / voided」对齐，
 *    不改动盘点模块自身状态机。
 */
const express = require('express');
const db = require('../db');
const units = require('../services/units');
const { kwClause, kwClauseExpr } = require('../utils/search');
const { requirePerm } = require('../middleware/auth');

const router = express.Router();

const MAX_PAGE_SIZE = 10000; // 分页上限；导出/打印用 pageSize=0 时自动升到这个值
const DEFAULT_PAGE_SIZE = 15;

function paging(q) {
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  let size = parseInt(q.pageSize, 10);
  if (!Number.isFinite(size) || size < 0) size = DEFAULT_PAGE_SIZE;
  if (size === 0) size = MAX_PAGE_SIZE; // 兼容历史请求里残留的「全部」，前端已无该选项
  size = Math.min(size, MAX_PAGE_SIZE);
  return { page, size, offset: (page - 1) * size };
}

const text = v => String(v == null ? '' : v).trim();
const has = v => text(v) !== '';

// 出库对方的展示口径与台账一致：去向 / 领用人
const outParty = a => `TRIM(COALESCE(${a}.destination,'') || CASE WHEN TRIM(COALESCE(${a}.receiver,''))='' THEN '' ELSE ' / ' || ${a}.receiver END)`;

// ==================== 单据查询 ====================
// 三个来源统一成同一列集合；盘点单状态 confirmed 在此映射为 posted。
// 每行的明细数/金额改为按单据一次性聚合后 LEFT JOIN，避免每行触发相关子查询；
// 外层用 MATERIALIZED CTE 固定结果集，计数、汇总、分页不再各自重算三遍 UNION。
const DOCS_UNION = `
  WITH ib_lines AS (
    SELECT doc_no, COUNT(*) AS line_count, COALESCE(SUM(amount),0) AS amount
    FROM inbound GROUP BY doc_no
  ),
  ob_lines AS (
    SELECT doc_no, COUNT(*) AS line_count, COALESCE(SUM(cost_amount),0) AS amount
    FROM outbound GROUP BY doc_no
  ),
  st_lines AS (
    SELECT stocktake_no, COUNT(*) AS line_count
    FROM stocktake_lines GROUP BY stocktake_no
  )
  SELECT od.doc_no AS doc_no, od.date AS date, od.txn_type AS doc_type, 'inbound' AS source,
         CASE WHEN od.txn_type = '零星退货'
           THEN COALESCE(orig.supplier,'')
           ELSE COALESCE(od.supplier,'') END AS party,
         od.status AS status, COALESCE(od.handler,'') AS handler,
         COALESCE(od.origin_doc_no,'') AS origin_doc_no,
         COALESCE(ib.line_count,0) AS line_count,
         COALESCE(ib.amount,0) AS amount,
         od.created_at AS created_at, od.confirmed_at AS confirmed_at
  FROM inbound_docs od
  LEFT JOIN ib_lines ib ON ib.doc_no = od.doc_no
  LEFT JOIN inbound_docs orig ON od.txn_type = '零星退货' AND orig.doc_no = od.origin_doc_no
  UNION ALL
  SELECT od.doc_no, od.date, od.txn_type, 'outbound',
         ${outParty('od')}, od.status, COALESCE(od.handler,''),
         COALESCE(od.origin_doc_no,''),
         COALESCE(ob.line_count,0), COALESCE(ob.amount,0),
         od.created_at, od.confirmed_at
  FROM outbound_docs od
  LEFT JOIN ob_lines ob ON ob.doc_no = od.doc_no
  UNION ALL
  SELECT s.stocktake_no, s.date, '盘点单', 'stocktake', '', CASE s.status WHEN 'confirmed' THEN 'posted' ELSE s.status END,
         COALESCE(s.handler,''), '',
         COALESCE(st.line_count,0),
         NULL,
         s.created_at, s.confirmed_at
  FROM stocktakes s
  LEFT JOIN st_lines st ON st.stocktake_no = s.stocktake_no`;

const DOCS_CTE = `WITH docs AS MATERIALIZED (${DOCS_UNION}) `;

const DOCS_SORT = {
  date: 'date',
  doc_no: 'doc_no',
  doc_type: 'doc_type',
  party: 'party',
  status: 'status',
  handler: 'handler',
  amount: 'amount',
};

function docsWhere(q) {
  const w = [];
  const p = [];
  if (has(q.docType)) { w.push('doc_type = ?'); p.push(text(q.docType)); }
  const status = text(q.status);
  if (status) {
    if (status === 'posted') w.push("status IN ('posted','confirmed')");
    else { w.push('status = ?'); p.push(status); }
  }
  if (has(q.startDate)) { w.push('date >= ?'); p.push(text(q.startDate)); }
  if (has(q.endDate)) { w.push('date <= ?'); p.push(text(q.endDate)); }
  // 单一关键字：空格分隔多个词（与库存查询一致），每个词需在单号 / 对方 / 明细物料编码、名称、规格、品牌中任一命中
  // 通配符与反斜杠按字面量转义
  const k = kwClauseExpr([
    `doc_no LIKE ? ESCAPE '\\'`,
    `party LIKE ? ESCAPE '\\'`,
    `(source='inbound' AND EXISTS (SELECT 1 FROM inbound l LEFT JOIN materials m ON m.code=l.code
      WHERE l.doc_no = x.doc_no AND (l.code LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\' OR m.spec LIKE ? ESCAPE '\\' OR m.brand LIKE ? ESCAPE '\\')))`,
    `(source='outbound' AND EXISTS (SELECT 1 FROM outbound l LEFT JOIN materials m ON m.code=l.code
      WHERE l.doc_no = x.doc_no AND (l.code LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\' OR m.spec LIKE ? ESCAPE '\\' OR m.brand LIKE ? ESCAPE '\\')))`,
    `(source='stocktake' AND EXISTS (SELECT 1 FROM stocktake_lines l LEFT JOIN materials m ON m.code=l.code
      WHERE l.stocktake_no = x.doc_no AND (l.code LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\' OR m.spec LIKE ? ESCAPE '\\' OR m.brand LIKE ? ESCAPE '\\')))`,
  ], q.keyword, { escape: true });
  if (k.sql) { w.push('(' + k.sql + ')'); p.push(...k.params); }
  return { sql: w.length ? ' WHERE ' + w.join(' AND ') : '', params: p };
}

router.get('/api/query/docs', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const { page, size, offset } = paging(req.query);
  const where = docsWhere(req.query);
  const sortKey = text(req.query.sortKey);
  const dir = text(req.query.sortDir) === 'asc' ? 'ASC' : 'DESC';
  const order = sortKey && DOCS_SORT[sortKey]
    ? `${DOCS_SORT[sortKey]} ${dir}, doc_no DESC`
    : 'date DESC, doc_no DESC';

  const base = `FROM docs x${where.sql}`;
  // 计数与金额合计共用一次 UNION 物化，少一次全量扫描
  const meta = db.prepare(`${DOCS_CTE} SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS amount,
    COUNT(DISTINCT doc_no) AS docs ${base}`).get(...where.params);
  const rows = db.prepare(`${DOCS_CTE} SELECT * ${base} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...where.params, size, offset);

  res.json({
    total: Number(meta.c || 0),
    page,
    page_size: size,
    totals: vp
      ? { amount: meta.amount || 0, docs: Number(meta.docs || 0) }
      : { docs: Number(meta.docs || 0) },
    rows: rows.map(r => {
      const row = {
        doc_no: r.doc_no,
        doc_type: r.doc_type || '',
        date: r.date || '',
        party: r.party || '',
        status: r.status || '',
        handler: r.handler || '',
        source: r.source,
        origin_doc_no: r.origin_doc_no || '',
        line_count: Number(r.line_count || 0),
        // 业务日期只有日历日粒度，前端展示到分钟时用真实操作/过账时刻补时间部分
        created_at: r.created_at || '',
        confirmed_at: r.confirmed_at || '',
      };
      if (vp) row.amount = r.amount == null ? null : r.amount;
      return row;
    }),
  });
});

// ==================== 全局搜索 ====================
// 跨三个板块的轻量聚合：只返回「落到哪个板块 + 用什么键开卡」所需的最小字段。
// 单据复用上面的 DOCS_UNION 口径；物料 / 领用人只做关键字命中 + LIMIT，
// 不复制各板块的分页、金额聚合逻辑（金额栏仅在 canViewPrice 时下发）。
const SEARCH_LIMIT_DEFAULT = 5;
const SEARCH_LIMIT_MAX = 10;

router.get('/api/query/search', requirePerm('query', 'view'), (req, res) => {
  const kw = text(req.query.q);
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit < 1) limit = SEARCH_LIMIT_DEFAULT;
  limit = Math.min(limit, SEARCH_LIMIT_MAX);
  const empty = { materials: { total: 0, rows: [] }, docs: { total: 0, rows: [] }, receivers: { total: 0, rows: [] } };
  if (!kw) return res.json({ keyword: '', limit, groups: empty });

  const vp = req.canViewPrice;

  // 物料：编码 / 名称 / 规格 / 品牌；停用物料与库存汇总口径一致，不进入结果
  // 注意：数量列保持原名 stock_qty 输出，别直接别名成 on_hand——scaled-db 按结果列名还原定点数
  const matKw = kwClause(['m.code', 'm.name', 'm.spec', 'm.brand'], kw, { escape: true });
  const matWhere = `${matKw.sql}
    AND (m.status IS NULL OR m.status = '' OR m.status <> '停用')`;
  const matParams = matKw.params;
  const matTotal = db.prepare(`SELECT COUNT(*) AS c FROM materials m WHERE ${matWhere}`).get(...matParams).c;
  const matRows = db.prepare(`SELECT m.code, m.name, m.spec, m.brand, m.unit, COALESCE(b.stock_qty,0) AS stock_qty
    FROM materials m LEFT JOIN stock_balance b ON b.code = m.code
    WHERE ${matWhere} ORDER BY m.code LIMIT ?`).all(...matParams, limit);

  // 单据：单号 / 对方（入库对方即供应商，出库对方含去向与领用人）
  const docKw = kwClause(['doc_no', 'party'], kw, { escape: true });
  const docWhere = `(${docKw.sql})`;
  const docParams = docKw.params;
  const docBase = `FROM docs x WHERE ${docWhere}`;
  const docTotal = db.prepare(`${DOCS_CTE} SELECT COUNT(*) AS c ${docBase}`).get(...docParams).c;
  const docRows = db.prepare(`${DOCS_CTE} SELECT * ${docBase} ORDER BY date DESC, doc_no DESC LIMIT ?`)
    .all(...docParams, limit);

  // 领用人：与领用人列表同源（正常出库 + 领料退库，均限已过账且有领用人），只取姓名与单数
  // 退库单也纳入，否则「只有退库、没有出库单」的领用人能出现在列表却搜不到
  const rcvKw = kwClause(['receiver'], kw, { escape: true });
  const rcvWhere = `TRIM(COALESCE(receiver,''))<>'' AND ${rcvKw.sql}`;
  const rcvUnion = `SELECT receiver, doc_no, date, txn_type FROM outbound_docs
      WHERE txn_type='正常出库' AND status='posted' AND ${rcvWhere}
    UNION ALL
    SELECT receiver, doc_no, date, txn_type FROM outbound_docs
      WHERE txn_type='领料退库' AND status='posted' AND ${rcvWhere}`;
  const rcvParams = rcvKw.params.concat(rcvKw.params);
  const rcvTotal = db.prepare(`SELECT COUNT(*) AS c FROM (
    SELECT receiver FROM (${rcvUnion}) GROUP BY receiver)`).get(...rcvParams).c;
  // 单数与最近日期都优先取出库口径，与领用人列表保持一致；只有退库的人回落到退库日期
  const rcvRows = db.prepare(`SELECT receiver,
      COUNT(DISTINCT CASE WHEN txn_type='正常出库' THEN doc_no END) AS doc_count,
      COALESCE(MAX(CASE WHEN txn_type='正常出库' THEN date END), MAX(date)) AS last_date
    FROM (${rcvUnion})
    GROUP BY receiver ORDER BY doc_count DESC, last_date DESC, receiver LIMIT ?`).all(...rcvParams, limit);

  res.json({
    keyword: kw,
    limit,
    groups: {
      materials: {
        total: Number(matTotal || 0),
        rows: matRows.map(r => ({
          code: r.code,
          name: r.name || '',
          spec: r.spec || '',
          brand: r.brand || '',
          unit: r.unit || '',
          on_hand: r.stock_qty || 0,
        })),
      },
      docs: {
        total: Number(docTotal || 0),
        rows: docRows.map(r => {
          const row = {
            doc_no: r.doc_no,
            doc_type: r.doc_type || '',
            date: r.date || '',
            party: r.party || '',
            status: r.status || '',
            source: r.source,
          };
          if (vp) row.amount = r.amount == null ? null : r.amount;
          return row;
        }),
      },
      receivers: {
        total: Number(rcvTotal || 0),
        rows: rcvRows.map(r => ({
          receiver: r.receiver,
          doc_count: Number(r.doc_count || 0),
          last_date: r.last_date || '',
        })),
      },
    },
  });
});

// ==================== 领用人查询 ====================
// 口径：净领用 = 正常出库数量 − 已关联领料退库数量（退库按原出库行的领用人归集）；
//       只有退库单、没有正常出库单的领用人也会列出，出库类指标为 0
//
// 服务端分页改造：把「正常出库聚合」「退库补充」「已退数量」三部分合并到一个物化 CTE，
// 外层做 COUNT + LIMIT/OFFSET。排序放在 CTE 内，分页参数走 paging() 统一解析。
const RECEIVERS_CTE = `WITH out_rows AS (
  SELECT od.receiver AS receiver,
    COUNT(DISTINCT od.doc_no) AS doc_count,
    COUNT(DISTINCT o.code) AS material_kinds,
    COALESCE(SUM(o.qty),0) AS total_qty,
    COALESCE(SUM(o.cost_amount),0) AS total_amount,
    MAX(od.date) AS last_date
  FROM outbound_docs od JOIN outbound o ON o.doc_no = od.doc_no
  WHERE __OUT_WHERE__
  GROUP BY od.receiver
),
ret_rows AS (
  SELECT rd.receiver AS receiver, MAX(rd.date) AS last_date
  FROM outbound_docs rd
  WHERE __RET_WHERE__
  GROUP BY rd.receiver
),
ret_only AS (
  SELECT r.receiver, r.last_date, 0 AS doc_count, 0 AS material_kinds, 0 AS total_qty, 0 AS total_amount
  FROM ret_rows r LEFT JOIN out_rows o ON o.receiver = r.receiver
  WHERE o.receiver IS NULL
),
returned_map AS (
  -- 领料退库 qty 存储为负数，取绝对值：returned_qty 显示正数，net_qty = 出库 - 退库
  -- 领用人归属两种场景互斥覆盖（项目记忆约定）：
  --   ① 退库行通过 origin_line_id 关联回已过账原出库行，且原出库行有 receiver -> 用原出库行 receiver
  --   ② 否则（无原单退库 / 原出库行未过账 / 原出库行无 receiver）-> 用退库单头 receiver
  -- 用 NOT EXISTS 保证每行只归属一次，避免 UNION ALL 重复计数
  SELECT receiver, COALESCE(ABS(SUM(qty)),0) AS total_qty FROM (
    -- 场景①：原出库行归属领用人
    SELECT od.receiver AS receiver, r.qty
    FROM outbound r
    JOIN outbound origin ON origin.id = r.origin_line_id
    JOIN outbound_docs od ON od.doc_no = origin.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND origin.status='posted'
      AND TRIM(COALESCE(od.receiver,''))<>''
    UNION ALL
    -- 场景②：退库单头 receiver 直接归属（排除已被场景①覆盖的行）
    SELECT rd.receiver AS receiver, r.qty
    FROM outbound r
    JOIN outbound_docs rd ON rd.doc_no = r.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND rd.status='posted'
      AND TRIM(COALESCE(rd.receiver,''))<>''
      AND NOT EXISTS (
        SELECT 1 FROM outbound origin2
        JOIN outbound_docs od2 ON od2.doc_no = origin2.doc_no
        WHERE origin2.id = r.origin_line_id
          AND origin2.status='posted'
          AND TRIM(COALESCE(od2.receiver,''))<>''
      )
  )
  GROUP BY receiver
),
ret_doc_count_map AS (
  -- 按 receiver 统计关联的退库单数（按退库单 doc_no 去重），口径与 returned_map 双场景互斥一致
  -- 用于列表行 doc_count = 正常出库单数 + 退库单数，与详情卡顶部单据数、页签「领用单据 N」一致
  SELECT receiver, COUNT(DISTINCT doc_no) AS ret_doc_count FROM (
    SELECT od.receiver AS receiver, r.doc_no
    FROM outbound r
    JOIN outbound origin ON origin.id = r.origin_line_id
    JOIN outbound_docs od ON od.doc_no = origin.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND origin.status='posted'
      AND TRIM(COALESCE(od.receiver,''))<>''
    UNION ALL
    SELECT rd.receiver AS receiver, r.doc_no
    FROM outbound r
    JOIN outbound_docs rd ON rd.doc_no = r.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND rd.status='posted'
      AND TRIM(COALESCE(rd.receiver,''))<>''
      AND NOT EXISTS (
        SELECT 1 FROM outbound origin2
        JOIN outbound_docs od2 ON od2.doc_no = origin2.doc_no
        WHERE origin2.id = r.origin_line_id
          AND origin2.status='posted'
          AND TRIM(COALESCE(od2.receiver,''))<>''
      )
  )
  GROUP BY receiver
),
all_rows AS MATERIALIZED (
  SELECT * FROM out_rows
  UNION ALL
  SELECT * FROM ret_only
)
SELECT x.*,
  COALESCE(rm.total_qty,0) AS returned_qty,
  x.total_qty - COALESCE(rm.total_qty,0) AS net_qty,
  -- 单据数 = 正常出库单数 + 退库单数（与详情卡顶部、页签一致）
  x.doc_count + COALESCE(rdcm.ret_doc_count,0) AS doc_count
FROM all_rows x
LEFT JOIN returned_map rm ON rm.receiver = x.receiver
LEFT JOIN ret_doc_count_map rdcm ON rdcm.receiver = x.receiver`;

function receiversBuildWhere(q) {
  const outW = ["od.txn_type='正常出库'", "od.status='posted'", "TRIM(COALESCE(od.receiver,''))<>''"];
  const retW = ["rd.txn_type='领料退库'", "rd.status='posted'", "TRIM(COALESCE(rd.receiver,''))<>''"];
  const p = [];
  if (has(q.startDate)) { outW.push('od.date >= ?'); retW.push('rd.date >= ?'); p.push(text(q.startDate)); p.push(text(q.startDate)); }
  if (has(q.endDate)) { outW.push('od.date <= ?'); retW.push('rd.date <= ?'); p.push(text(q.endDate)); p.push(text(q.endDate)); }
  if (has(q.keyword)) {
    const k = kwClause(['od.receiver'], q.keyword);
    const rk = kwClause(['rd.receiver'], q.keyword);
    if (k.sql) { outW.push(k.sql); p.push(...k.params); }
    if (rk.sql) { retW.push(rk.sql); p.push(...rk.params); }
  }
  const sql = RECEIVERS_CTE
    .replaceAll('__OUT_WHERE__', outW.join(' AND '))
    .replaceAll('__RET_WHERE__', retW.join(' AND '));
  return { sql, params: p };
}

router.get('/api/query/receivers', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const { page, size, offset } = paging(req.query);
  const { sql, params } = receiversBuildWhere(req.query);
  // 可排序列（与前端 sortTh key 对齐）
  const sortKey = text(req.query.sortKey);
  const sortDir = text(req.query.sortDir) === 'asc' ? 'ASC' : 'DESC';
  const SORT_COLS = {
    receiver: 'x.receiver',
    doc_count: 'x.doc_count',
    material_kinds: 'x.material_kinds',
    out_qty: 'x.total_qty',
    returned_qty: 'x.returned_qty',
    net_qty: 'x.net_qty',
    amount: 'x.total_amount',
    last_date: 'x.last_date',
  };
  const order = sortKey && SORT_COLS[sortKey]
    ? `${SORT_COLS[sortKey]} ${sortDir}, x.last_date DESC, x.receiver`
    : 'x.last_date DESC, x.receiver';

  const total = db.prepare(`WITH cte AS (${sql}) SELECT COUNT(*) AS c FROM cte`).get(...params).c;
  const rows = db.prepare(`${sql} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, size, offset);

  res.json({
    total: Number(total || 0),
    page,
    page_size: size,
    rows: rows.map(r => ({
      receiver: r.receiver,
      doc_count: Number(r.doc_count || 0),
      material_kinds: Number(r.material_kinds || 0),
      // total_qty / total_amount 已被 scaled-db 按列名自动换算回人读单位（在 QTY_COLS / AMOUNT_COLS 登记表里），
      // 直接用即可；returned_qty / net_qty 是 CTE 聚合别名不在登记表里，拿到的是微单位原始值，需手动换算
      out_qty: r.total_qty || 0,
      returned_qty: Math.round(Math.abs(Number(r.returned_qty || 0)) / 1e6 * 10000) / 10000,
      net_qty: Math.round(Number(r.net_qty || 0) / 1e6 * 10000) / 10000,
      last_date: r.last_date || '',
      ...(vp ? { amount: r.total_amount || 0 } : {}),
    })),
  });
});

router.get('/api/query/receivers/:name', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const name = req.params.name;
  // 只统计已过账单据：草稿/作废都不进入清单，与列表口径一致
  const docs = db.prepare(`SELECT od.doc_no AS doc_no, od.date AS date, od.destination AS destination,
      od.handler AS handler, od.status AS status,
      COUNT(o.id) AS line_count, COALESCE(SUM(o.qty),0) AS total_qty,
      COALESCE(SUM(o.cost_amount),0) AS total_amount
    FROM outbound_docs od LEFT JOIN outbound o ON o.doc_no = od.doc_no
    WHERE od.txn_type='正常出库' AND od.receiver=? AND od.status='posted'
    GROUP BY od.doc_no
    ORDER BY od.date DESC, od.doc_no DESC`).all(name);

  // 每单「已退」= 关联到该单原出库行、且已过账的领料退库数量
  const back = new Map();
  db.prepare(`SELECT origin.doc_no AS base_doc, COALESCE(SUM(r.qty),0) AS total_qty
    FROM outbound r JOIN outbound origin ON origin.id = r.origin_line_id
    WHERE r.txn_type='领料退库' AND r.status='posted' AND origin.status='posted'
      AND origin.doc_no IN (SELECT doc_no FROM outbound_docs WHERE txn_type='正常出库' AND receiver=? AND status='posted')
    GROUP BY origin.doc_no`).all(name).forEach(r => back.set(r.base_doc, Math.abs(Number(r.total_qty || 0))));

  // 该领用人全部已过账退库绝对值（双场景互斥口径，与列表 returned_map 一致）：
  // ① 退库行关联到已过账原出库行且原出库行有 receiver -> 用原出库行 receiver
  // ② 否则 -> 用退库单头 receiver
  // 用于 summary.returned_qty，避免 back Map 只按原出库行归集漏算单头归属的退库
  const allReturnedRow = db.prepare(`SELECT COALESCE(ABS(SUM(qty)),0) AS total_qty FROM (
    SELECT od.receiver AS receiver, r.qty
    FROM outbound r
    JOIN outbound origin ON origin.id = r.origin_line_id
    JOIN outbound_docs od ON od.doc_no = origin.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND origin.status='posted'
      AND TRIM(COALESCE(od.receiver,''))<>''
    UNION ALL
    SELECT rd.receiver AS receiver, r.qty
    FROM outbound r
    JOIN outbound_docs rd ON rd.doc_no = r.doc_no
    WHERE r.txn_type='领料退库' AND r.status='posted' AND rd.status='posted'
      AND TRIM(COALESCE(rd.receiver,''))<>''
      AND NOT EXISTS (
        SELECT 1 FROM outbound origin2
        JOIN outbound_docs od2 ON od2.doc_no = origin2.doc_no
        WHERE origin2.id = r.origin_line_id
          AND origin2.status='posted'
          AND TRIM(COALESCE(od2.receiver,''))<>''
      )
  )
  WHERE receiver=?`).get(name);
  const allReturnedQty = Math.abs(Number(allReturnedRow.total_qty || 0));

  // 领料退库单：两种归属口径取并集，一张单只出一行
  //  1) 单头领用人即该领用人：无原单退库必填领用人，关联原单时也继承原单领用人，
  //     这条能覆盖「无原单退库」以及「关联了原单号但明细行没挂原行」的退库单
  //  2) 退库行指向的原出库行归属该领用人：与上面「已退数量」同口径，兜住单头领用人被改写的情况
  const retDocs = db.prepare(`SELECT rd.doc_no AS doc_no, rd.date AS date,
      rd.destination AS destination, rd.handler AS handler, rd.status AS status,
      (SELECT COUNT(*) FROM outbound r WHERE r.doc_no = rd.doc_no
        AND r.txn_type='领料退库' AND r.status='posted') AS line_count,
      (SELECT COALESCE(SUM(r.qty),0) FROM outbound r WHERE r.doc_no = rd.doc_no
        AND r.txn_type='领料退库' AND r.status='posted') AS total_qty,
      (SELECT COALESCE(SUM(r.cost_amount),0) FROM outbound r WHERE r.doc_no = rd.doc_no
        AND r.txn_type='领料退库' AND r.status='posted') AS total_amount
    FROM outbound_docs rd
    WHERE rd.txn_type='领料退库' AND rd.status='posted'
      AND (TRIM(COALESCE(rd.receiver,''))=?
        OR EXISTS (SELECT 1 FROM outbound r
            JOIN outbound origin ON origin.id = r.origin_line_id
            JOIN outbound_docs od ON od.doc_no = origin.doc_no
          WHERE r.doc_no = rd.doc_no AND r.txn_type='领料退库' AND r.status='posted'
            AND origin.status='posted' AND od.txn_type='正常出库' AND od.receiver=? AND od.status='posted'))
    ORDER BY rd.date DESC, rd.doc_no DESC`).all(name, name);

  const rows = docs.map(d => {
    const row = {
      doc_no: d.doc_no,
      date: d.date || '',
      destination: d.destination || '',
      handler: d.handler || '',
      status: d.status || '',
      line_count: Number(d.line_count || 0),
      qty: d.total_qty || 0,
      kind: 'out',
    };
    if (vp) row.amount = d.total_amount || 0;
    row.returned_qty = back.get(d.doc_no) || 0;
    return row;
  }).concat(retDocs.map(d => {
    const row = {
      doc_no: d.doc_no,
      date: d.date || '',
      destination: d.destination || '',
      handler: d.handler || '',
      status: d.status || '',
      line_count: Number(d.line_count || 0),
      qty: d.total_qty || 0,
      kind: 'return',
      returned_qty: 0,
    };
    if (vp) row.amount = d.total_amount || 0;
    return row;
  }));
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.doc_no).localeCompare(String(a.doc_no)));

  const summary = rows.reduce((s, d) => {
    // 退库单只进清单，不计入出库量：那部分已由 returned_qty 扣减，
    // 再累加会重复扣、并与列表页 doc_count 口径分裂
    if (d.kind === 'return') return s;
    const next = {
      qty: s.qty + d.qty,
    };
    if (vp) next.amount = s.amount + d.amount;
    return next;
  }, vp ? { qty: 0, amount: 0 } : { qty: 0 });
  // 单据数 = 该领用人关联的全部已过账单据（正常出库 + 领料退库），
  // 与页签「领用单据 N」和明细表格行数一致，避免顶部显示 5、下面明细 8 的口径分裂
  summary.doc_count = rows.length;
  // returned_qty 用双场景互斥口径的全部退库绝对值（与列表 returned_map 一致），
  // 不按每单 back 累加——back 只覆盖原出库行归属，会漏算单头归属的退库
  summary.returned_qty = allReturnedQty;
  summary.net_qty = Math.round((summary.qty - summary.returned_qty) * 1000000) / 1000000;

  // 物料构成：按物料聚合该领用人的正常出库数量与金额（仅已过账单据，与 summary 口径一致）
  const materials = db.prepare(`SELECT o.code AS code, COALESCE(m.name,'') AS name, COALESCE(m.spec,'') AS spec,
      COALESCE(m.category,'') AS category, COALESCE(m.brand,'') AS brand,
      COALESCE(m.unit,'') AS unit,
      COALESCE(SUM(o.qty),0) AS qty, COALESCE(SUM(o.cost_amount),0) AS amount
    FROM outbound o JOIN outbound_docs od ON od.doc_no = o.doc_no
    LEFT JOIN materials m ON m.code = o.code
    WHERE od.txn_type='正常出库' AND od.receiver=? AND od.status='posted'
    GROUP BY o.code
    ORDER BY amount DESC, qty DESC, o.code`).all(name).map(r => {
    const row = {
      code: r.code,
      name: r.name || '',
      spec: r.spec || '',
      category: r.category || '',
      brand: r.brand || '',
      unit: r.unit || '',
      qty: Number(r.qty || 0),
    };
    if (vp) row.amount = Number(r.amount || 0);
    return row;
  });

  res.json({ receiver: name, summary, rows, materials });
});

// ==================== 库存分析（只读） ====================
// 数据源统一为 stock_ledger（成本核算权威流水）+ stock_balance（最新余额快照），不新建表。
// 数量 1e6 / 金额 1e2 / 单价 1e8 的定点换算由 scaled-db 按列名自动完成。

const pad2 = n => String(n).padStart(2, '0');
const fmtDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const todayStr = () => fmtDate(new Date());
const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const r8 = v => Math.round((Number(v) || 0) * 1e8) / 1e8;

function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
function daysBetween(a, b) {
  const x = parseDay(a), y = parseDay(b);
  return (x == null || y == null) ? null : Math.round((y - x) / 86400000);
}
// 区间口径：按自然月对齐（本月 = 当月 1 日至今；近 N 月 = 含本月在内往前 N-1 个月的 1 日至今）
function rangeOf(q) {
  const key = ['month', '3m', '6m', '12m'].includes(text(q.range)) ? text(q.range) : '3m';
  const n = { month: 1, '3m': 3, '6m': 6, '12m': 12 }[key];
  const now = new Date();
  const startDate = fmtDate(new Date(now.getFullYear(), now.getMonth() - (n - 1), 1));
  const endDate = fmtDate(now);
  return { key, startDate, endDate, days: Math.max(1, daysBetween(startDate, endDate) + 1) };
}

/**
 * 呆滞分析
 * 判定：当前结存 > 0，且「最后一次正常出库」距今天数 > 阈值（无出库记录时退化为最后一次流水日期）。
 * 说明：判定「区间内无出库」与「距最后一次出库 > 阈值」等价，直接按后者实现，避免两个条件重复。
 * 参数：days（30/60/90/180 或自定义，默认 90）
 */
router.get('/api/analysis/stagnant', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const { page, size, offset } = paging(req.query);
  let limitDays = parseInt(req.query.days, 10);
  if (!Number.isFinite(limitDays) || limitDays < 1) limitDays = 90;
  limitDays = Math.min(limitDays, 3650);

  const today = todayStr();
  const totalStockAmount = vp
    ? (db.prepare('SELECT COALESCE(SUM(stock_amount),0) AS amount FROM stock_balance').get().amount || 0)
    : 0;

  // 把 JS 里的 days_idle 计算 + 过滤全部搬回 SQL：
  //   idle_days = CASE WHEN lo.last_out_date IS NOT NULL
  //                      THEN julianday('now') - julianday(lo.last_out_date)
  //                      WHEN lf.last_flow_date IS NOT NULL
  //                        THEN julianday('now') - julianday(lf.last_flow_date)
  //                        ELSE NULL END  (NULL 视为永久呆滞，最优先)
  //   WHERE idle_days IS NULL OR idle_days > limitDays
  // 排序：永久呆滞最前 → 天数倒序 → 金额倒序（有权限时）→ 编码
  const cte = `WITH base AS MATERIALIZED (
    SELECT m.code, m.name, m.spec, m.unit, m.category,
           b.stock_qty, b.stock_amount, b.avg_cost,
           lo.last_out_date, lf.last_flow_date,
           -- 自然日口径：date('now') 取今天 00:00，与旧 daysBetween(parseDay→UTC 0点) 对齐
           CASE WHEN lo.last_out_date IS NOT NULL
                  THEN CAST(julianday(date('now')) - julianday(lo.last_out_date) AS INTEGER)
                WHEN lf.last_flow_date IS NOT NULL
                  THEN CAST(julianday(date('now')) - julianday(lf.last_flow_date) AS INTEGER)
                ELSE NULL END AS idle_days
    FROM materials m
    JOIN stock_balance b ON b.code = m.code
    LEFT JOIN (SELECT code, MAX(business_date) AS last_out_date
               FROM stock_ledger
               WHERE status='active' AND source_type='outbound' AND business_type='正常出库' AND qty_out > 0
               GROUP BY code) lo ON lo.code = m.code
    LEFT JOIN (SELECT code, MAX(business_date) AS last_flow_date
               FROM stock_ledger WHERE status='active' GROUP BY code) lf ON lf.code = m.code
    WHERE b.stock_qty > 0 AND COALESCE(m.status,'') <> '停用'
  ), filtered AS MATERIALIZED (
    SELECT * FROM base WHERE idle_days IS NULL OR idle_days > ?
  )`;

  const count = db.prepare(`${cte} SELECT COUNT(*) AS c FROM filtered`).get(limitDays).c;
  const summaryRows = db.prepare(`${cte}
    SELECT COALESCE(SUM(stock_amount),0) AS stock_value,
           COUNT(*) AS cnt
    FROM filtered`).get(limitDays);

  const orderExpr = (() => {
    const sk = text(req.query.sortKey);
    const sd = text(req.query.sortDir) === 'asc' ? 'ASC' : 'DESC';
    const S = {
      days_idle: `CASE WHEN idle_days IS NULL THEN 999999 ELSE idle_days END`,
      code: 'code',
      on_hand: 'stock_qty',
      stock_value: 'COALESCE(stock_amount,0)',
      last_out_date: 'last_out_date',
      last_flow_date: 'last_flow_date',
    };
    if (sk && S[sk]) return `${S[sk]} ${sd}, code`;
    // 默认：永久呆滞最前 → 天数倒序 → 金额 → 编码
    return vp
      ? `CASE WHEN idle_days IS NULL THEN -1 ELSE idle_days END DESC, COALESCE(stock_amount,0) DESC, code`
      : `CASE WHEN idle_days IS NULL THEN -1 ELSE idle_days END DESC, code`;
  })();

  const rows = db.prepare(`${cte}
    SELECT code, name, spec, unit, category, stock_qty, stock_amount, avg_cost,
           last_out_date, last_flow_date, idle_days
    FROM filtered ORDER BY ${orderExpr} LIMIT ? OFFSET ?`)
    .all(limitDays, size, offset);

  // 无价格权限时不能下发金额/均价列（会泄露相对价值）
  const outRows = vp ? rows : rows.map(r => {
    const o = { ...r };
    delete o.stock_amount; delete o.avg_cost;
    return o;
  });

  // 把定点数还原成元（scaled-db 不对外自动还原 CTE 里的聚合别名）
  const mapped = outRows.map(r => ({
    code: r.code,
    name: r.name || '',
    spec: r.spec || '',
    unit: r.unit || '',
    category: r.category || '',
    on_hand: r.stock_qty || 0,
    ...(vp ? { stock_value: r2(r.stock_amount), avg_cost: r8(r.avg_cost) } : {}),
    last_out_date: r.last_out_date || '',
    last_flow_date: r.last_flow_date || '',
    days_idle: r.idle_days == null ? null : Math.round(Number(r.idle_days)),
    never_out: r.last_out_date == null,
  }));

  res.json({
    days: limitDays,
    as_of: today,
    total: Number(count || 0),
    page,
    page_size: size,
    rows: mapped,
    summary: vp
      ? {
        count: Number(summaryRows.cnt || 0),
        // scaled-db 不处理 CTE 里的聚合别名，SUM(stock_amount) 返回的是「分」定点整数值
        stock_value: r2(Number(summaryRows.stock_value || 0) / 100),
        share: totalStockAmount > 0 ? r2(Number(summaryRows.stock_value || 0) / 100 / totalStockAmount * 10000) / 100 : 0,
        total_stock_value: r2(totalStockAmount),
      }
      : { count: Number(summaryRows.cnt || 0) },
  });
});

/** 区间净出库成本（按物料）：正常出库成本 − 已过账领料退库恢复成本 */
function netOutCostMap(startDate, endDate) {
  const map = new Map();
  db.prepare(`
    SELECT code,
      COALESCE(SUM(CASE WHEN business_type='正常出库' THEN amount_out ELSE 0 END),0) AS amount_out,
      COALESCE(SUM(CASE WHEN business_type='领料退库' THEN amount_in ELSE 0 END),0) AS amount_in
    FROM stock_ledger
    WHERE status='active' AND source_type='outbound' AND business_date >= ? AND business_date <= ?
    GROUP BY code
  `).all(startDate, endDate).forEach(r => {
    map.set(r.code, Math.max(0, (Number(r.amount_out) || 0) - (Number(r.amount_in) || 0)));
  });
  return map;
}

/**
 * ABC 分类
 * 口径：区间「净出库成本」= 正常出库成本 − 领料退库恢复成本（成本口径，非售价）。
 * 分类：按净出库成本降序累计，加入本行前的累计占比 < 70% 为 A、< 90% 为 B，其余为 C；
 *      区间内净出库为 0 但有库存的归「无出库」。跨过 70%/90% 的那一行仍留在原类，
 *      否则单一物料占 100% 时会出现 A 类为空的反常结果。
 * 参数：range（month/3m/6m/12m，默认 3m）
 */
router.get('/api/analysis/abc', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const range = rangeOf(req.query);
  // ABC 分级本身由出库金额排序切分（A 70% / B 90%），没有价格查看权限时不返回该视图，
  // 否则分级档位会泄露物料之间的相对价值，属于「先算后脱敏」的典型可反推场景。
  if (!vp) {
    return res.json({
      range: range.key,
      start_date: range.startDate,
      end_date: range.endDate,
      price_required: true,
      rows: [],
      summary: {},
    });
  }
  const mats = db.prepare(`
    SELECT m.code, m.name, m.spec, m.unit, m.category,
           COALESCE(b.stock_qty,0) AS stock_qty, COALESCE(b.stock_amount,0) AS stock_amount
    FROM materials m LEFT JOIN stock_balance b ON b.code = m.code
    WHERE COALESCE(m.status,'') <> '停用'
  `).all();
  const netMap = netOutCostMap(range.startDate, range.endDate);

  const rows = mats.map(m => ({
    code: m.code,
    name: m.name || '',
    spec: m.spec || '',
    unit: m.unit || '',
    category: m.category || '',
    out_amount: r2(netMap.get(m.code) || 0),
    share: 0,
    cum_share: 0,
    abc: '',
    on_hand: m.stock_qty || 0,
    stock_value: r2(m.stock_amount),
  }));

  const positive = rows.filter(r => r.out_amount > 0).sort((a, b) => b.out_amount - a.out_amount || a.code.localeCompare(b.code));
  const total = positive.reduce((s, r) => s + r.out_amount, 0);
  let cum = 0;
  for (const r of positive) {
    const before = cum;
    cum += r.out_amount;
    r.share = total > 0 ? r.out_amount / total : 0;
    r.cum_share = total > 0 ? cum / total : 0;
    r.abc = before / total < 0.7 ? 'A' : (before / total < 0.9 ? 'B' : 'C');
  }
  for (const r of rows) {
    if (r.out_amount > 0) continue;
    r.abc = r.on_hand > 0 ? 'N' : '';
    r.out_amount = 0;
  }

  const order = { A: 0, B: 1, C: 2, N: 3, '': 4 };
  const keep = rows.filter(r => r.abc !== '');
  keep.sort((a, b) => order[a.abc] - order[b.abc] || b.out_amount - a.out_amount || b.stock_value - a.stock_value || a.code.localeCompare(b.code));

  const summary = { A: { count: 0, out_amount: 0, share: 0, stock_value: 0 },
    B: { count: 0, out_amount: 0, share: 0, stock_value: 0 },
    C: { count: 0, out_amount: 0, share: 0, stock_value: 0 },
    N: { count: 0, out_amount: 0, share: 0, stock_value: 0 } };
  keep.forEach(r => {
    const s = summary[r.abc];
    s.count += 1;
    s.out_amount += r.out_amount;
    s.stock_value += r.stock_value;
  });
  Object.keys(summary).forEach(k => {
    summary[k].out_amount = r2(summary[k].out_amount);
    summary[k].stock_value = r2(summary[k].stock_value);
    summary[k].share = total > 0 && k !== 'N' ? r2(summary[k].out_amount / total * 10000) / 100 : 0;
  });

  // 到这里一定有价格查看权限（无权限已在入口提前返回）
  const body = {
    range: range.key,
    start_date: range.startDate,
    end_date: range.endDate,
    total_amount: r2(total),
    rows: keep,
    summary,
  };
  res.json(body);
});

/**
 * 库存周转率
 * 口径：周转率 = 区间净出库成本 ÷ 区间平均库存金额；
 *      平均库存金额 = 区间内「每日结存金额」的算术平均（逐日回放有效流水，含期初），比期初期末两点法更能反映真实占用。
 * 参数：range（month/3m/6m/12m，默认 3m）
 */
router.get('/api/analysis/turnover', requirePerm('query', 'view'), (req, res) => {
  const vp = req.canViewPrice;
  const range = rangeOf(req.query);
  const netMap = netOutCostMap(range.startDate, range.endDate);

  const mats = db.prepare(`
    SELECT m.code, m.name, m.spec, m.unit, m.category,
           COALESCE(b.stock_qty,0) AS stock_qty, COALESCE(b.stock_amount,0) AS stock_amount
    FROM materials m LEFT JOIN stock_balance b ON b.code = m.code
    WHERE COALESCE(m.status,'') <> '停用'
  `).all();

  // 区间内逐日结存金额的均值直接在 SQL 聚合：每个流水行按「该日到区间末」的天数加权，
  // 等价于逐日回放，但不需要把全历史流水读进内存再按物料逐日循环
  const avgMap = new Map();
  db.prepare(`
    SELECT code,
           SUM((COALESCE(amount_in,0) - COALESCE(amount_out,0)) *
               CASE WHEN business_date <= @start THEN @days
                    ELSE julianday(@end) - julianday(business_date) + 1 END) / @days AS avg_amount
    FROM stock_ledger
    WHERE status='active' AND business_date <= @end
    GROUP BY code
  `).all({ start: range.startDate, end: range.endDate, days: range.days }).forEach(r => {
    // 聚合别名不在 scaled-db 的金额列登记表里，拿到的是「分」定点值，这里显式还原成元
    avgMap.set(r.code, units.fromAmountInt(BigInt(Math.round(Number(r.avg_amount) || 0))));
  });

  const catMap = new Map();
  let outCost = 0, avgStock = 0;
  const matsOut = mats.map(m => {
    const out = netMap.get(m.code) || 0;
    const avg = avgMap.get(m.code) || 0;
    outCost += out;
    avgStock += avg;
    const key = m.category || '';
    const c = catMap.get(key) || { category: key, out_cost: 0, avg_stock: 0 };
    c.out_cost += out;
    c.avg_stock += avg;
    catMap.set(key, c);
    const turns = avg > 0 ? out / avg : null;
    return {
      code: m.code, name: m.name || '', spec: m.spec || '', unit: m.unit || '', category: m.category || '',
      on_hand: m.stock_qty || 0, stock_value: r2(m.stock_amount),
      out_cost: r2(out), avg_stock: r2(avg),
      turns: turns == null ? null : Math.round(turns * 10000) / 10000,
      turn_days: turns != null && turns > 0 ? Math.round(range.days / turns * 10) / 10 : null,
    };
  });

  const rate = avgStock > 0 ? outCost / avgStock : null;
  const turnDays = rate != null && rate > 0 ? Math.round(range.days / rate * 10) / 10 : null;

  const categories = [...catMap.values()]
    .filter(c => c.avg_stock > 0 || c.out_cost > 0)
    .map(c => {
      const t = c.avg_stock > 0 ? c.out_cost / c.avg_stock : null;
      const row = {
        category: c.category || '',
      };
      if (vp) {
        row.out_cost = r2(c.out_cost);
        row.avg_stock = r2(c.avg_stock);
      }
      row.turns = t == null ? null : Math.round(t * 10000) / 10000;
      row.turn_days = t != null && t > 0 ? Math.round(range.days / t * 10) / 10 : null;
      return row;
    })
    // 无价格权限时不能按已隐藏的金额排序，退化为按类目名（周转率本身不是金额）
    .sort(vp
      ? (a, b) => (b.out_cost || 0) - (a.out_cost || 0) || a.category.localeCompare(b.category)
      : (a, b) => a.category.localeCompare(b.category));

  const slowest = matsOut
    .filter(m => m.avg_stock > 0)
    .sort((a, b) => (a.turns == null ? 0 : a.turns) - (b.turns == null ? 0 : b.turns)
      || (vp ? b.avg_stock - a.avg_stock : 0) || a.code.localeCompare(b.code))
    .slice(0, 10)
    .map(m => {
      const row = {
        code: m.code, name: m.name, spec: m.spec, unit: m.unit, category: m.category,
        on_hand: m.on_hand,
      };
      if (vp) {
        row.stock_value = m.stock_value;
        row.out_cost = m.out_cost;
        row.avg_stock = m.avg_stock;
      }
      row.turns = m.turns;
      row.turn_days = m.turn_days;
      return row;
    });

  const body = {
    range: range.key,
    start_date: range.startDate,
    end_date: range.endDate,
    days: range.days,
  };
  if (vp) {
    body.out_cost = r2(outCost);
    body.avg_stock = r2(avgStock);
  }
  body.turns = rate == null ? null : Math.round(rate * 10000) / 10000;
  body.turn_days = turnDays;
  body.no_avg = !(avgStock > 0);
  body.categories = categories;
  body.slowest = slowest;
  res.json(body);
});

module.exports = router;
