const controlDb = require('../control-db');
const { paging, listResponse } = require('../utils/doc-list');

const insert = controlDb.prepare(`INSERT INTO project_change_history
  (project_id, action, description) VALUES (?,?,?)`);

function record(projectId, action, description) {
  insert.run(projectId, action, String(description || ''));
}

// 查询项目变更历史。
// q: { projectId, keyword, page, pageSize }
// - 不传 pageSize 时返回裸数组（limit 上限 500），供全量导出类调用点使用；
// - 传 pageSize 时返回 listResponse 结构（rows/total/page/page_size），供前端分页。
function list(q = {}) {
  const where = [];
  const args = {};
  if (q.projectId) {
    where.push('h.project_id = @projectId');
    args.projectId = Number(q.projectId);
  }
  if (q.keyword) {
    const kw = String(q.keyword).replace(/[%_\\]/g, m => '\\' + m);
    where.push('(p.project_name LIKE @kw OR h.description LIKE @kw OR h.action LIKE @kw)');
    args.kw = `%${kw}%`;
  }
  const w = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const baseSql = `FROM project_change_history h
    LEFT JOIN projects p ON p.id=h.project_id`;

  // 裸数组分支：无 pageSize 时全量返回（硬上限 500，避免大表全量读入）
  const pg = paging(q);
  if (!pg.paged) {
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    return controlDb.prepare(
      `SELECT h.id, h.project_id, p.project_name, h.action, h.description, h.created_at
       ${baseSql}${w} ORDER BY h.id DESC LIMIT ?`).all({ ...args }, limit);
  }

  const total = controlDb.prepare(`SELECT COUNT(*) c ${baseSql}${w}`).get(args).c;
  const rows = controlDb.prepare(
    `SELECT h.id, h.project_id, p.project_name, h.action, h.description, h.created_at
     ${baseSql}${w} ORDER BY h.id DESC LIMIT ${pg.size} OFFSET ${pg.offset}`).all(args);
  return listResponse(rows, total, pg.page, pg.size, null, null);
}

module.exports = { record, list };
