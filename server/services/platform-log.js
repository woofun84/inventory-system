const controlDb = require('../control-db');
const { paging, listResponse } = require('../utils/doc-list');

const insert = controlDb.prepare(`INSERT INTO platform_logs
  (actor, category, action, target, description) VALUES (?,?,?,?,?)`);

// 记录一条平台日志。
// opts: { actor, category, action, target, description }
function record(opts = {}) {
  insert.run(
    String(opts.actor || ''),
    String(opts.category || ''),
    String(opts.action || ''),
    String(opts.target || ''),
    String(opts.description || ''),
  );
}

// 查询平台日志。
// q: { category, keyword, page, pageSize }
// 不传 pageSize 时返回裸数组（limit 上限 500），供全量导出类调用点使用。
function list(q = {}) {
  const where = [];
  const args = {};
  if (q.category) {
    where.push('category = @category');
    args.category = String(q.category);
  }
  if (q.keyword) {
    where.push('(actor LIKE @kw OR action LIKE @kw OR target LIKE @kw OR description LIKE @kw)');
    const kw = String(q.keyword).replace(/[%_\\]/g, m => '\\' + m);
    args.kw = `%${kw}%`;
  }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';

  const pg = paging(q);
  if (!pg.paged) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    return controlDb.prepare(
      `SELECT id, actor, category, action, target, description, created_at
       FROM platform_logs${w} ORDER BY id DESC LIMIT ?`).all(args, limit);
  }

  const total = controlDb.prepare(`SELECT COUNT(*) c FROM platform_logs${w}`).get(args).c;
  const rows = controlDb.prepare(
    `SELECT id, actor, category, action, target, description, created_at
     FROM platform_logs${w} ORDER BY id DESC LIMIT ${pg.size} OFFSET ${pg.offset}`).all(args);
  return listResponse(rows, total, pg.page, pg.size, null, null);
}

module.exports = { record, list };
