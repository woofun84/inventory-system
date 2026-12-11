// 单据列表（入库 / 出库）后端分页共用工具。
// 两个列表的筛选、排序、KPI 与合计口径完全对称，抽出来避免两份复制代码各自漂移。
// 约定：调用方不传 pageSize 时仍返回原来的全量裸数组（编辑页 / 弹层 / 候选下拉都依赖它）。
const db = require('../db');

const MAX_PAGE_SIZE = 500;
const DEFAULT_PAGE_SIZE = 15;
const text = v => String(v == null ? '' : v).trim();

// 解析分页参数：pageSize 缺省走 15，非法值回落 15，上限 500 与前端 App.PAGE_SIZES 最大档一致。
// paged=false 表示老调用点（没有 pageSize），路由继续走全量裸数组分支。
function paging(q) {
  const raw = parseInt(q && q.pageSize, 10);
  const paged = Number.isFinite(raw) && raw >= 0;
  const size = Math.min(raw > 0 ? raw : DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const page = Math.max(1, parseInt(q && q.page, 10) || 1);
  return { paged, page, size, offset: (page - 1) * size };
}

// 单号排序：主号 + 修订号数字，保证 -R2 排在 -R10 之前（与前端 compareDocNoText 一致）。
function docNoOrder(col) {
  const base = `CASE WHEN instr(${col},'-R')>0 THEN substr(${col},1,instr(${col},'-R')-1) ELSE ${col} END`;
  const rev = `CASE WHEN instr(${col},'-R')>0 THEN CAST(substr(${col},instr(${col},'-R')+2) AS INTEGER) ELSE 0 END`;
  return { base, rev };
}

// 构造 ORDER BY。sortMap 的键与前端 sortTh 的 key 对齐，值为 { sql, type, tie }：
//   type='docno' 修订号感知；type='zh' 中文列用 zh-CN collator 排名（SQLite 默认按字节序，
//   与前端 localeCompare 顺序不同）；其余为普通列。未知键一律回落到调用方默认排序。
function orderBy(q, sortMap, baseFrom, whereSql, whereParams, fallback, tieExpr, cte) {
  const spec = sortMap[text(q && q.sortKey)];
  if (!spec) return { sql: fallback, params: [] };
  const d = text(q && q.sortDir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  if (spec.type === 'docno') {
    const { base, rev } = docNoOrder(spec.sql);
    return { sql: `${base} ${d}, ${rev} ${d}, ${spec.sql} ${d}`, params: [] };
  }
  if (spec.type === 'zh') {
    const collator = new Intl.Collator('zh-CN');
    const vals = db.prepare(`${cte || ''} SELECT DISTINCT ${spec.sql} AS v ${baseFrom} ${whereSql}`)
      .all(...whereParams)
      .map(x => (x.v == null ? '' : String(x.v)))
      .sort((a, b) => collator.compare(a.toLowerCase(), b.toLowerCase()));
    if (!vals.length) return { sql: fallback, params: [] };
    const cases = vals.map((_, i) => `WHEN ? THEN ${i}`).join(' ');
    return { sql: `CASE ${spec.sql} ${cases} ELSE ${vals.length} END ${d}, ${tieExpr || 'd.doc_no ASC'}`, params: vals };
  }
  return { sql: `${spec.sql} ${d}, ${spec.tie || tieExpr || 'd.doc_no ASC'}`, params: [] };
}

// 在给定范围内一次性算单据数、各状态数与金额合计。
// 金额列必须命名为 amount —— scaled-db 按列名把定点整数还原成元。
// 无价格权限时不查金额，避免通过合计旁路泄露金额。
function summary(baseFrom, whereSql, whereParams, amountExpr, canViewPrice, statusCol) {
  const st = statusCol || 'd.status';
  const amountSql = canViewPrice && amountExpr ? `, COALESCE(SUM(${amountExpr}),0) AS amount` : '';
  const r = db.prepare(`SELECT COUNT(*) AS docs,
      SUM(CASE WHEN ${st}='draft' THEN 1 ELSE 0 END) AS draft,
      SUM(CASE WHEN ${st}='posted' THEN 1 ELSE 0 END) AS posted,
      SUM(CASE WHEN ${st}='voided' THEN 1 ELSE 0 END) AS voided
      ${amountSql}
    ${baseFrom} ${whereSql}`).get(...whereParams) || {};
  const out = {
    docs: Number(r.docs || 0),
    draft: Number(r.draft || 0),
    posted: Number(r.posted || 0),
    voided: Number(r.voided || 0),
  };
  if (canViewPrice && amountExpr) out.amount = Number(r.amount || 0);
  return out;
}

// KPI 计数用的查询上下文：保留实体/业务类型范围（txnType、poNo、contractNo、supplier 等），
// 去掉关键字、日期与状态分段这些用户临时筛选。这样选中某个 KPI 后，其它分段仍显示各自数量，
// 与入库/出库/退货既有口径一致；total 与底部合计仍用原始 req.query 的筛选。
function kpiScopeQuery(q) {
  const out = { ...(q || {}) };
  for (const k of ['keyword', 'dateFrom', 'dateTo', 'startDate', 'endDate',
    'kpi', 'deliveryStatus', 'status', 'diff']) delete out[k];
  return out;
}

// 分页响应：items 是 rows 的别名，兼容 13-returns.js 等用 res.items || res 消费的调用点。
function listResponse(rows, total, page, size, sum, kpiCounts) {
  return {
    rows,
    items: rows,
    total,
    summary: sum,
    kpiCounts,
    page,
    page_size: size,
  };
}

module.exports = { paging, orderBy, summary, kpiScopeQuery, listResponse };
