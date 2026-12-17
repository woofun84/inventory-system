/**
 * 系统参数（类别/单位/去向等）
 */
const express = require('express');
const db = require('../db');
const { requirePerm } = require('../middleware/auth');
const { hasGrant } = require('../permissions');
const docno = require('../services/docno');
const loginGuard = require('../services/login-guard');

const router = express.Router();

// 领用去向不预设：destinations 表初始为空，全部由用户自行增删；接口始终读真实表。
const PARAM_LABELS = { categories: '类别', units: '单位', destinations: '领用去向' };

// --- 参数 ---
router.get('/api/params', (req, res) => {
  // 全站统一人民币：库中历史值可能是文档示例里的外币代码（如 SAR），对外一律按 ¥ 返回，不写库
  const currency = '¥';
  const categories = db.prepare("SELECT * FROM categories ORDER BY id").all();
  const units = db.prepare("SELECT * FROM units ORDER BY id").all();
  const destinations = db.prepare("SELECT * FROM destinations ORDER BY id").all();
  const destinationsEmpty = destinations.length === 0;
  // 单据编号规则仅设置页消费，只发给有 settings.view 权限的用户；
  // 类别/单位/去向是全站基础字典，所有登录用户都需要，保持可见。
  const body = { currency, categories, units, destinations, destinationsEmpty };
  if (hasGrant(req.grants, 'settings', 'view')) {
    const rules = docno.getRules();
    body.docNoRules = {
      prefixes: rules.prefixes,
      pad: rules.pad,
      dateStyle: rules.dateStyle,
      dateStyles: docno.DATE_STYLES,
      defaults: docno.DEFAULT_PREFIXES,
      defaultPad: docno.DEFAULT_PAD,
      labels: Object.fromEntries(docno.TYPE_KEYS.map(k => [k, docno.TYPES[k].label]))
    };
    // 登录保护策略：ladder 内部按秒存，页面按分钟编辑（下发时同时给分钟值，避免前端反复换算）
    // 属于安全策略（settings:security），默认只给 admin；主管等业务角色不下发，前端因此不渲染该卡片
    if (hasGrant(req.grants, 'settings', 'security')) {
      const policy = loginGuard.getPolicy();
      body.loginLock = {
        enabled: policy.enabled,
        threshold: policy.threshold,
        ladder: policy.ladder,
        ladderMinutes: policy.ladder.map(s => Math.round(s / 60)),
        resetHours: policy.resetHours,
      };
    }
  }
  res.json(body);
});

router.post('/api/params/:type', requirePerm('settings', 'create'), (req, res) => {
  const rawName = String(req.body?.name || '');
  const cleanName = rawName.trim();
  const type = req.params.type;
  const tableMap = { categories: 'categories', units: 'units', destinations: 'destinations' };
  const table = tableMap[type];
  if (!table) return res.status(400).json({ error: '无效类型' });
  if (!cleanName) return res.status(400).json({ error: '名称不能为空', code: 'PARAM_NAME_REQUIRED' });
  try {
    if (table === 'categories') {
      db.prepare("INSERT INTO categories (name, prefix) VALUES (?, ?)").run(cleanName, (req.body?.prefix || '').trim());
    } else {
      db.prepare(`INSERT INTO ${table} (name) VALUES (?)`).run(cleanName);
    }
    req.auditTarget = '参数：' + PARAM_LABELS[type] + '-' + cleanName;
    res.json({ success: true });
  } catch (e) {
    // 唯一约束转成可读的 409，其余驱动异常不回显原文（含表名/列名）
    if (/UNIQUE constraint failed/i.test(String(e.message || ''))) {
      return res.status(409).json({ error: '该名称已存在', code: 'PARAM_DUPLICATE' });
    }
    console.error('[params] 新增参数失败:', e.message);
    res.status(500).json({ error: '保存参数失败', code: 'PARAM_SAVE_FAILED' });
  }
});

// 删除前查引用：类别/单位被物料档案按名称文本引用，去向被出库单按名称文本引用。
// 都是纯文本字段（无外键），若不拦截会留下孤儿值，筛选下拉里消失但历史数据仍在。
// 一个字典项可能被多张表引用（如去向同时写在出库单表头 outbound_docs 和明细 outbound），
// 因此每项配置为 {table,col} 数组，任一命中即拒绝删除。
const REF_CHECK = {
  categories: [{ table: 'materials', col: 'category' }],
  units: [{ table: 'materials', col: 'unit' }],
  // 领用去向：明细表 outbound 与单据头表 outbound_docs 都存去向名称，两处都要查。
  // 只查明细时，若某单据被清空明细只剩表头，删去向会漏检并留下孤儿文本。
  destinations: [
    { table: 'outbound', col: 'destination' },
    { table: 'outbound_docs', col: 'destination' },
  ],
};

function referenceCount(type, name) {
  const refs = REF_CHECK[type];
  if (!refs || !name) return 0;
  let total = 0;
  for (const ref of refs) {
    // 老库可能没有新表，跳过不存在的表避免启动/删除报错
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(ref.table);
    if (!exists) continue;
    total += db.prepare(`SELECT COUNT(*) n FROM ${ref.table} WHERE ${ref.col}=?`).get(name).n;
  }
  return total;
}

router.delete('/api/params/:type/:id', requirePerm('settings', 'delete'), (req, res) => {
  const tableMap = { categories: 'categories', units: 'units', destinations: 'destinations' };
  const table = tableMap[req.params.type];
  if (!table) return res.status(400).json({ error: '无效类型' });
  try {
    const row = db.prepare(`SELECT name FROM ${table} WHERE id=?`).get(req.params.id);
    if (!row) return res.status(404).json({ error: '该项不存在' });
    const used = referenceCount(req.params.type, row.name);
    if (used > 0) {
      return res.status(409).json({
        error: `「${row.name}」已被 ${used} 条记录使用，请先修改这些记录后再删除`,
        code: 'PARAM_IN_USE',
        refCount: used,
      });
    }
    db.prepare(`DELETE FROM ${table} WHERE id=?`).run(req.params.id);
    req.auditTarget = '参数：' + PARAM_LABELS[req.params.type] + (row && row.name ? '-' + row.name : '');
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// 保存单据编号规则（前缀 + 序号位数）
router.put('/api/params/doc-no-rules', requirePerm('settings', 'edit'), (req, res) => {
  const { prefixes, pad, dateStyle } = req.body;
  try {
    const before = docno.getRules();
    const rules = docno.setRules(prefixes, pad, dateStyle);
    // 审计对象写明实际改动的单据类型，而不是内部路径键 doc-no-rules
    const changed = docno.TYPE_KEYS
      .filter(k => String((prefixes || {})[k] || '').trim().toUpperCase() !== String(before.prefixes[k] || '').toUpperCase())
      .map(k => docno.TYPES[k].label);
    if (pad != null && Number(pad) !== Number(before.pad)) changed.push('序号位数');
    if (dateStyle && dateStyle !== before.dateStyle) changed.push('日期格式');
    req.auditTarget = '参数：单号规则' + (changed.length
      ? '-' + changed.slice(0, 3).join('、') + (changed.length > 3 ? '等' : '')
      : '');
    res.json({ success: true, docNoRules: rules });
  } catch (e) {
    if (e.invalid) return res.status(400).json({ error: e.message });
    console.error('[params] save doc-no-rules failed:', e);
    res.status(500).json({ error: '保存单号规则失败，请稍后重试' });
  }
});


// 保存登录保护策略：连续失败阈值、各档锁定时长（分钟）、计数自然重置时长
// 权限用 settings:security（不是 settings:edit）：这是全站安全策略，改错会让全站账号被锁死，
// 或把防爆破阈值调到形同虚设，因此默认只给 admin，主管等业务角色一律无权。
router.put('/api/params/login-lock', requirePerm('settings', 'security'), (req, res) => {
  const { enabled, threshold, ladder, resetHours } = req.body || {};
  const mins = Array.isArray(ladder) ? ladder.map(n => Number(n)) : null;
  if (!mins || mins.length < 1 || mins.length > 8) {
    return res.status(400).json({ error: '锁定时长需配置 1-8 档' });
  }
  if (mins.some(n => !Number.isInteger(n) || n < 1 || n > 1440)) {
    return res.status(400).json({ error: '锁定时长需为 1-1440 分钟的整数' });
  }
  try {
    const next = loginGuard.setPolicy({
      enabled: !!enabled,
      threshold: Number(threshold),
      ladder: mins.map(m => m * 60),   // 页面按分钟编辑，落库统一转秒
      resetHours: Number(resetHours),
    });
    req.auditTarget = '参数：登录保护';
    res.json({ success: true, loginLock: { ...next, ladderMinutes: next.ladder.map(s => Math.round(s / 60)) } });
  } catch (e) {
    if (e.invalid) return res.status(400).json({ error: e.message });
    console.error('[params] save login-lock failed:', e);
    res.status(500).json({ error: '保存登录保护设置失败，请稍后重试' });
  }
});

// 单号规则实时预览：用「待保存的前缀/位数 + 当天」算真实下一号，便于保存前确认
// 注意：路径不能是 /api/params/:type 的子形态，否则会被上面的通用参数写入路由截获
router.post('/api/params/docno/preview', requirePerm('settings', 'view'), (req, res) => {
  // 只读预览，不产生业务变更，不写审计（避免日志里出现内部键名 preview）
  req.skipGenericAudit = true;
  const { prefixes, pad, date, dateStyle } = req.body || {};
  const p = Number(pad);
  if (!Number.isInteger(p) || p < 1 || p > 8) return res.status(400).json({ error: '序号位数需为 1-8 的整数' });
  try {
    const previews = {};
    docno.TYPE_KEYS.forEach(k => {
      const prefix = String((prefixes || {})[k] || '').trim().toUpperCase();
      previews[k] = prefix ? docno.previewDocNo(k, date, prefix, p, dateStyle) : '';
    });
    res.json({ previews });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});


module.exports = router;
