/**
 * 仪表盘
 */
const express = require('express');
const db = require('../db');
const { requirePerm } = require('../middleware/auth');
const { getStockSummary, stripSummaryPrice, RECEIVED_BY_LINE } = require('../services/stock');
const time = require('../services/time');

const router = express.Router();

// 入出库统一取数：本月统计与近 6 个月趋势共用同一口径，避免逐月/逐项重复建语句与全表扫描。
// 内部别名 amount 用分存储，只有最外层结果列会被定点换算层还原成元。
const TXN_UNION = `
  SELECT 'in' AS side, amount, date, status FROM inbound
  UNION ALL
  SELECT 'out' AS side, cost_amount AS amount, date, status FROM outbound
`;

// prepared statement 按当前项目库缓存（与 audit.js cacheForDb / auto-backup upsert 同一思路）：
// better-sqlite3 的 statement 绑定在「生成它的连接」上，多租户下 db 是按上下文切换的代理，
// 若在模块顶层一次性 prepare，会永远绑在默认连接（demo/旧单库）上，导致新项目看板读出旧库金额。
const stmtCache = new Map(); // db.name → { month, trend }
function stmts() {
  const key = db.name || 'default';
  let c = stmtCache.get(key);
  if (!c) {
    c = {
      month: db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN side='in' THEN amount ELSE 0 END),0) AS amount_in,
               COALESCE(SUM(CASE WHEN side='out' THEN amount ELSE 0 END),0) AS amount_out,
               COALESCE(SUM(CASE WHEN side='in' THEN 1 ELSE 0 END),0) AS c_in,
               COALESCE(SUM(CASE WHEN side='out' THEN 1 ELSE 0 END),0) AS c_out
        FROM (${TXN_UNION}) t
        WHERE t.date>=? AND t.date<? AND t.status='posted'
      `),
      trend: db.prepare(`
        SELECT substr(date,1,7) AS ym,
               COALESCE(SUM(CASE WHEN side='in' THEN amount ELSE 0 END),0) AS amount_in,
               COALESCE(SUM(CASE WHEN side='out' THEN amount ELSE 0 END),0) AS amount_out
        FROM (${TXN_UNION}) t
        WHERE t.date>=? AND t.date<? AND t.status='posted'
        GROUP BY substr(date,1,7)
      `),
    };
    stmtCache.set(key, c);
  }
  return c;
}

// 成本差异阈值：|累计未结转差异| 超过库存总金额的 5% 时，前端标黄提示。
// 需要调整口径时只改这一个常量（0.05 = 5%）。
const COST_VARIANCE_ALERT_RATIO = 0.05;

// --- 仪表盘 ---
router.get('/api/dashboard', requirePerm('dashboard', 'view'), (req, res) => {
  const summary = getStockSummary();
  const totalItems = summary.length;
  const totalValue = summary.reduce((s, m) => s + m.stock_value, 0);

  // 本月入库金额 / 出库金额 / 笔数：一次扫描同时算出四个指标
  const now = new Date();
  const monthStart = time.toLocalDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const monthEnd = time.toLocalDate(new Date(now.getFullYear(), now.getMonth() + 1, 1));
  const monthStats = stmts().month.get(monthStart, monthEnd);
  const monthInAmount = monthStats.amount_in;
  const monthOutAmount = monthStats.amount_out;
  const monthInCount = monthStats.c_in;
  const monthOutCount = monthStats.c_out;

  // 本月业务构成：一次查询拿到入库侧/出库侧的分组，再在内存里归并为固定六行。
  // 出库侧按 outbound_docs.origin_doc_no 是否为空区分「领料退库（有/无原单）」。
  const breakdownRaw = db.prepare(`
    SELECT 'in' AS side, t.txn_type AS txn_type, -1 AS has_origin,
           COUNT(DISTINCT t.doc_no) AS doc_count,
           COALESCE(SUM(t.qty),0) AS qty,
           COALESCE(SUM(t.amount),0) AS amount
    FROM inbound t
    WHERE t.date>=? AND t.date<? AND t.status='posted'
    GROUP BY t.txn_type
    UNION ALL
    SELECT 'out' AS side, t.txn_type AS txn_type,
           CASE WHEN COALESCE(d.origin_doc_no,'')='' THEN 0 ELSE 1 END AS has_origin,
           COUNT(DISTINCT t.doc_no) AS doc_count,
           COALESCE(SUM(t.qty),0) AS qty,
           COALESCE(SUM(t.cost_amount),0) AS amount
    FROM outbound t
    LEFT JOIN outbound_docs d ON d.doc_no = t.doc_no
    WHERE t.date>=? AND t.date<? AND t.status='posted'
    GROUP BY t.txn_type, CASE WHEN COALESCE(d.origin_doc_no,'')='' THEN 0 ELSE 1 END
  `).all(monthStart, monthEnd, monthStart, monthEnd);

  const compAgg = {};
  for (const r of breakdownRaw) {
    let key = null;
    if (r.side === 'in') {
      key = ({ '采购入库': 'purchase_in', '零星入库': 'misc_in', '采购退货': 'purchase_return', '零星退货': 'misc_return' })[r.txn_type] || null;
    } else if (r.txn_type === '正常出库') {
      key = 'normal_out';
    } else if (r.txn_type === '领料退库') {
      key = r.has_origin === 1 ? 'return_with' : 'return_without';
    }
    if (!key) continue;
    if (!compAgg[key]) compAgg[key] = { doc_count: 0, qty: 0, amount: 0 };
    // 方向化有符号口径：入库照存储值，出库取反（正常出库为负、退库为正）
    const sign = r.side === 'out' ? -1 : 1;
    compAgg[key].doc_count += r.doc_count;
    compAgg[key].qty += r.qty * sign;
    compAgg[key].amount += r.amount * sign;
  }
  const compKeys = ['purchase_in', 'misc_in', 'purchase_return', 'misc_return', 'normal_out', 'return_with', 'return_without'];
  const monthBreakdown = compKeys.map(k => {
    const v = compAgg[k] || { doc_count: 0, qty: 0, amount: 0 };
    return {
      key: k,
      doc_count: v.doc_count,
      qty: Math.round(v.qty * 1000) / 1000,
      amount: Math.round(v.amount * 100) / 100
    };
  });
  const monthBreakdownTotal = monthBreakdown.reduce((s, r) => ({
    doc_count: s.doc_count + r.doc_count,
    qty: Math.round((s.qty + r.qty) * 1000) / 1000,
    amount: Math.round((s.amount + r.amount) * 100) / 100
  }), { doc_count: 0, qty: 0, amount: 0 });

  const alerts = summary.filter(m => m.stock_status === '补货' || m.stock_status === '缺货');

  // 近6个月趋势：一次分组查询覆盖全部月份，空月份补零保持原有 6 行结构
  const trendStart = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  const trendEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const trendMap = new Map();
  stmts().trend.all(time.toLocalDate(trendStart), time.toLocalDate(trendEnd))
    .forEach(r => trendMap.set(r.ym, r));
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const ms = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const label = `${ms.getFullYear()}-${String(ms.getMonth() + 1).padStart(2, '0')}`;
    const t = trendMap.get(label) || {};
    months.push({
      label,
      in_amount: Math.round((t.amount_in || 0) * 100) / 100,
      out_amount: Math.round((t.amount_out || 0) * 100) / 100
    });
  }

  // 类别库存金额
  const categoryValues = {};
  summary.forEach(m => {
    if (!categoryValues[m.category]) categoryValues[m.category] = 0;
    categoryValues[m.category] += m.stock_value;
  });

  // Top 5 物料库存金额
  const topItems = [...summary].sort((a, b) => b.stock_value - a.stock_value).slice(0, 5).map(m => ({
    name: m.name, value: m.stock_value
  }));

  // 逾期采购订单：到货数量/金额统一走采购明细行级口径（services/stock.js RECEIVED_BY_LINE），
  // 与采购模块的「已到货 / 未到货」判断保持一致（退货按有符号数量净扣）。
  // 逾期判断统一用「服务器本地日历日」：date('now') 是 UTC，
  // 与业务日期（本地日历日）混用会导致本地 00:00-08:00 漏报并少算天数
  const todayLocal = time.todayLocal();
  const overdueOrders = db.prepare(`
    SELECT po.po_no, po.supplier, po.expected_date, po.project,
           (SELECT COUNT(*) FROM order_lines ol WHERE ol.po_no = po.po_no) as line_count,
           (SELECT COALESCE(SUM(ol.order_qty),0) FROM order_lines ol WHERE ol.po_no = po.po_no) as order_qty,
           (SELECT COALESCE(SUM(ol.order_amount),0) FROM order_lines ol WHERE ol.po_no = po.po_no) as order_amount,
           (SELECT COALESCE(SUM(${RECEIVED_BY_LINE}),0) FROM order_lines ol WHERE ol.po_no = po.po_no) as received_qty
    FROM purchase_orders po
    WHERE po.manual_status NOT IN ('已关闭','已取消')
      AND po.expected_date != '' AND po.expected_date < ?
    ORDER BY po.expected_date ASC
  `).all(todayLocal).map(po => {
    const received = Number(po.received_qty || 0);
    const ordered = Number(po.order_qty || 0);
    let deliveryStatus;
    if (po.line_count === 0) deliveryStatus = '无明细';
    else if (received <= 0) deliveryStatus = '未到货';
    else if (received + 0.0001 < ordered) deliveryStatus = '部分到货';
    else deliveryStatus = '已到货';
    // 两个业务日期都按本地零点解析，避免用 UTC 零点相减少算一天
    const overdueDays = Math.round((new Date(`${todayLocal}T00:00:00`) - new Date(`${po.expected_date}T00:00:00`)) / 86400000);
    return { ...po, delivery_status: deliveryStatus, overdue_days: overdueDays };
  }).filter(po => po.delivery_status === '未到货' || po.delivery_status === '部分到货');

  // 累计成本差异（未结转）：数量归零时被抹平的账面残值，正负都算差异
  // 别名与金额列同名，scaled-db 会把「分」换算成「元」
  const cvAgg = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(amount),0) AS amount
    FROM cost_variances WHERE status='open'`).get();
  const costVarianceTotal = Math.round(Number(cvAgg.amount) * 100) / 100;
  const costVarianceCount = Number(cvAgg.count);
  const stockValueTotal = Math.round(totalValue * 100) / 100;

  // 全站统一人民币：库中历史值可能是文档示例里的外币代码（如 SAR），对外一律按 ¥ 返回，不写库
  const currency = '¥';
  const vp = req.canViewPrice;

  // 无价格权限：金额 / 占比 / 趋势金额 / 类目金额整组不下发，数量与笔数口径保持不变
  const body = {
    total_items: totalItems,
  };
  if (vp) {
    body.total_value = Math.round(totalValue * 100) / 100;
    body.month_in_amount = Math.round(monthInAmount * 100) / 100;
    body.month_out_amount = Math.round(monthOutAmount * 100) / 100;
  }
  body.month_in_count = monthInCount;
  body.month_out_count = monthOutCount;
  // 查询中心「库存分析」在无价格权限时仍用合计笔数
  body.month_txn_count = monthInCount + monthOutCount;
  body.month_breakdown = vp
    ? monthBreakdown
    : monthBreakdown.map(r => ({ key: r.key, doc_count: r.doc_count, qty: r.qty }));
  body.month_breakdown_total = vp
    ? monthBreakdownTotal
    : { doc_count: monthBreakdownTotal.doc_count, qty: monthBreakdownTotal.qty };
  body.alert_count = alerts.length;
  body.alerts = (vp ? alerts : alerts.map(stripSummaryPrice)).slice(0, 10);
  body.months_trend = vp ? months : months.map(m => ({ label: m.label }));
  if (vp) {
    body.category_values = categoryValues;
    body.top_items = topItems;
    body.overdue_orders = overdueOrders;
    body.cost_variance = {
      total: costVarianceTotal,
      count: costVarianceCount,
      stock_value: stockValueTotal,
      ratio: COST_VARIANCE_ALERT_RATIO,
      exceeded: Math.abs(costVarianceTotal) > stockValueTotal * COST_VARIANCE_ALERT_RATIO,
    };
  } else {
    body.overdue_orders = overdueOrders.map(po => {
      const o = { ...po };
      delete o.order_amount;
      return o;
    });
  }
  body.currency = currency;
  res.json(body);
});


module.exports = router;
