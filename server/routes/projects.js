/**
 * 项目管理接口（中央管理库）
 *
 * 阶段一：项目的创建、列表、停用/启用。
 * 阶段九：归档/恢复（软删，可恢复）。
 * 硬删（彻底删除）：DELETE /api/projects/:id，高风险，需输入确认 + 项目必须先停用。
 * 安全约束：
 *  - project_code 只允许小写字母/数字/中划线，服务端生成或严格白名单校验，杜绝路径穿越；
 *  - db_path 由服务端按 PROJECTS_DIR 拼装，客户端不可提交；
 *  - 仅平台管理员可写（is_platform_admin，以中央库身份为准，见阶段六）。
 */
const express = require('express');
const path = require('path');
const controlDb = require('../control-db');
const { PROJECTS_DIR } = require('../config');
const { createProjectDatabase } = require('../services/project-template');
const controlUsers = require('../services/control-users');
const projectHistory = require('../services/project-history');
const platformLog = require('../services/platform-log');
const { requirePlatformAdmin } = require('../middleware/platform-admin');

// 当前平台操作人（requirePlatformAdmin 已把 control_user 挂到 req.user）
function actorOf(req) { return (req.user && req.user.username) || 'system'; }

const router = express.Router();

// 项目编码白名单：与目录名直接相关，必须严格
const PROJECT_CODE_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

// 公开项目列表（登录页选择用，免登录）：返回所有未删除项目（含 disabled）。
// 普通用户选 disabled 项目会被登录接口 403 拒绝；平台管理员可登录 disabled 项目用于恢复/管理。
// 不泄露路径/状态，只返回 id/编码/名称。
router.get('/api/projects/public', (req, res) => {
  const rows = controlDb.prepare(`SELECT id, project_code, project_name, status
    FROM projects WHERE deleted_at='' ORDER BY id`).all();
  res.json(rows);
});

// requirePlatformAdmin 已统一收敛到 server/middleware/platform-admin.js（含 status='active' 校验）

// 项目列表（管理页）
router.get('/api/projects', requirePlatformAdmin, (req, res) => {
  const rows = controlDb.prepare(`SELECT id, project_code, project_name, db_path, status, created_at
    FROM projects WHERE deleted_at='' ORDER BY id`).all();
  res.json(rows);
});

router.get('/api/project-history', requirePlatformAdmin, (req, res) => {
  const q = req.query || {};
  res.json(projectHistory.list({
    projectId: q.project_id,
    keyword: q.keyword,
    page: q.page,
    pageSize: q.pageSize,
    limit: q.limit,
  }));
});

// 平台统一日志（覆盖项目/用户/登录/设置等平台级活动）
// 权限双层保护：① requirePlatformAdmin 路由中间件；② platformLog.list() 服务层独立校验
router.get('/api/platform-log', requirePlatformAdmin, (req, res) => {
  const q = req.query || {};
  try {
    res.json(platformLog.list({
      category: q.category,
      keyword: q.keyword,
      status: q.status,
      projectId: q.project_id,
      page: q.page,
      pageSize: q.pageSize,
      limit: q.limit,
      callerUsername: (req.user || {}).username,
    }));
  } catch (e) {
    if (e.message === 'PLATFORM_ADMIN_REQUIRED') {
      return res.status(403).json({ error: '仅活跃的平台管理员可以查看平台日志', code: 'PLATFORM_ADMIN_REQUIRED' });
    }
    throw e;
  }
});

// 清空平台日志（破坏性操作：仅平台管理员 + 确认短语）
// 对齐系统日志 DELETE /api/audit-logs 的模式：输入确认短语后才执行
router.delete('/api/platform-log', requirePlatformAdmin, (req, res) => {
  // 清空平台日志是纯平台级安全事件，路由内部已写 platformLog.record 留痕；
  // 跳过通用审计中间件兜底，避免在项目系统日志产生归口错误的记录。
  req.skipGenericAudit = true;
  const confirm = (req.body && req.body.confirm) || '';
  // 双语确认短语：中文界面输「确认」，英文界面输「CONFIRM」，后端都接受（大小写不敏感）
  const candidates = ['确认', 'CONFIRM'];
  if (!candidates.some(c => c.toUpperCase() === confirm.trim().toUpperCase())) {
    return res.status(400).json({
      error: '请输入确认短语「确认 / CONFIRM」后重试',
      error_en: 'Type the confirmation phrase "CONFIRM" to continue.',
    });
  }
  try {
    const deleted = platformLog.clear((req.user || {}).username);
    // 清空前写一条操作记录（记录本次清空行为）
    platformLog.record({
      actor: (req.user || {}).username || 'system',
      category: 'system', action: 'platform-log-cleared',
      description: `清空平台日志，删除 ${deleted} 条`,
    });
    res.json({ success: true, deleted });
  } catch (e) {
    if (e.message === 'PLATFORM_ADMIN_REQUIRED') {
      return res.status(403).json({ error: '仅活跃的平台管理员可以清空平台日志', code: 'PLATFORM_ADMIN_REQUIRED' });
    }
    console.error('[platform-log] clear failed:', e);
    res.status(500).json({ error: '清空失败，请稍后重试', error_en: 'Failed to clear logs. Please retry.' });
  }
});

// 创建项目
router.post('/api/projects', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  try {
  const projectCode = String((req.body || {}).project_code || '').trim().toLowerCase();
  const projectName = String((req.body || {}).project_name || '').trim();
  if (!PROJECT_CODE_RE.test(projectCode)) {
    return res.status(400).json({ error: '项目编码只能包含小写字母、数字、中划线，长度 2-32' });
  }
  if (!projectName || projectName.length > 64) {
    return res.status(400).json({ error: '项目名称必填，长度不超过 64' });
  }
  const dup = controlDb.prepare("SELECT id FROM projects WHERE project_code=? AND deleted_at=''").get(projectCode);
  if (dup) return res.status(409).json({ error: '项目编码已存在', code: 'PROJECT_CODE_DUP' });

  // db_path 由服务端拼装：data/projects/{code}/inventory.db
  const dbPath = path.join(PROJECTS_DIR, projectCode, 'inventory.db');
  // 以干净模板生成项目独立业务库（阶段二）
  createProjectDatabase(projectCode, dbPath);
  const info = controlDb.prepare(`INSERT INTO projects (project_code, project_name, db_path)
    VALUES (?,?,?)`).run(projectCode, projectName, dbPath);
  projectHistory.record(info.lastInsertRowid, 'created', projectName);
  platformLog.record({
    actor: actorOf(req),
    category: 'project', action: 'created',
    target: projectName, targetType: 'project', targetId: String(info.lastInsertRowid),
    projectId: info.lastInsertRowid,
    detail: { project_code: projectCode },
    description: `创建项目 ${projectName}（${projectCode}）`,
  });
  res.json({ id: info.lastInsertRowid, project_code: projectCode, project_name: projectName, db_path: dbPath });
  } catch (e) {
    console.error('[projects] create failed:', e.stack || e.message);
    res.status(500).json({ error: '创建项目失败，请检查项目模板和数据库目录权限', code: 'PROJECT_CREATE_FAILED' });
  }
});

// 修改项目名称（编码/库路径不可改，避免破坏已建的独立数据库文件）
router.put('/api/projects/:id', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  const id = Number(req.params.id);
  const projectName = String((req.body || {}).project_name || '').trim();
  if (!projectName || projectName.length > 64) {
    return res.status(400).json({ error: '项目名称必填，长度不超过 64' });
  }
  const info = controlDb.prepare("UPDATE projects SET project_name=? WHERE id=? AND deleted_at=''").run(projectName, id);
  if (!info.changes) return res.status(404).json({ error: '项目不存在' });
  projectHistory.record(id, 'renamed', projectName);
  platformLog.record({
    actor: actorOf(req),
    category: 'project', action: 'renamed',
    target: projectName, targetType: 'project', targetId: String(id),
    projectId: id,
    description: `项目重命名为 ${projectName}`,
  });
  res.json({ ok: true, id, project_name: projectName });
});

// 停用 / 启用项目：停用后登录与业务接口拒绝访问（阶段四起生效），数据库文件保留
router.post('/api/projects/:id/status', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  const id = Number(req.params.id);
  const status = String((req.body || {}).status || '').trim();
  if (!['active', 'disabled'].includes(status)) {
    return res.status(400).json({ error: '状态只能是 active 或 disabled' });
  }
  const proj = controlDb.prepare("SELECT project_code, project_name FROM projects WHERE id=? AND deleted_at=''").get(id);
  const info = controlDb.prepare("UPDATE projects SET status=? WHERE id=? AND deleted_at=''").run(status, id);
  if (!info.changes) return res.status(404).json({ error: '项目不存在' });
  const pLabel = proj ? `${proj.project_name}（${proj.project_code}）` : `项目 ${id}`;
  projectHistory.record(id, status, '');
  platformLog.record({
    actor: actorOf(req),
    category: 'project', action: status === 'active' ? 'active' : 'disabled',
    target: proj ? proj.project_code : String(id), targetType: 'project', targetId: String(id),
    projectId: id,
    detail: { project_code: proj && proj.project_code, project_name: proj && proj.project_name },
    description: status === 'active' ? `启用项目 ${pLabel}` : `停用项目 ${pLabel}`,
  });
  res.json({ ok: true, id, status });
});

// 归档项目（阶段九）：停用 + 关闭连接 + 把项目库移到 data/archive/{code}/
// 归档不物理删除，可恢复。第一版不做物理删除（文档建议）。
router.post('/api/projects/:id/archive', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  const id = Number(req.params.id);
  const project = controlDb.prepare("SELECT id, project_code, db_path, status FROM projects WHERE id=? AND deleted_at=''").get(id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  if (project.status === 'archived') return res.status(400).json({ error: '项目已归档' });

  // 1. 关闭该项目数据库连接（避免文件占用）
  try {
    const { closeProjectDb } = require('../services/project-db');
    closeProjectDb(id);
  } catch (e) { /* 连接可能未建立，忽略 */ }

  // 2. 移动项目库到 data/archive/{code}/
  const fs = require('fs');
  const archiveDir = path.join(path.dirname(PROJECTS_DIR), 'archive', project.project_code);
  fs.mkdirSync(archiveDir, { recursive: true });
  const src = project.db_path;
  const dest = path.join(archiveDir, 'inventory.db');
  if (src && fs.existsSync(src)) {
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      return res.status(500).json({ error: '归档失败：数据库文件移动失败 ' + e.message, code: 'ARCHIVE_MOVE_FAILED' });
    }
  }

  // 3. 更新状态为 archived，记录归档路径
  controlDb.prepare("UPDATE projects SET status='archived', db_path=? WHERE id=?").run(dest, id);
  projectHistory.record(id, 'archived', '');
  platformLog.record({
    actor: actorOf(req),
    category: 'project', action: 'archived',
    target: project.project_code, targetType: 'project', targetId: String(id),
    projectId: id,
    description: `归档项目 ${project.project_code}`,
  });
  res.json({ ok: true, id, status: 'archived', archive_path: dest });
});

// 恢复归档项目：把库从 archive 移回 data/projects/{code}/，状态回 active
router.post('/api/projects/:id/restore', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  const id = Number(req.params.id);
  const project = controlDb.prepare("SELECT id, project_code, db_path, status FROM projects WHERE id=? AND deleted_at=''").get(id);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  if (project.status !== 'archived') return res.status(400).json({ error: '只有归档项目可以恢复' });

  const fs = require('fs');
  const targetDir = path.join(PROJECTS_DIR, project.project_code);
  fs.mkdirSync(targetDir, { recursive: true });
  const src = project.db_path;
  const dest = path.join(targetDir, 'inventory.db');
  if (src && fs.existsSync(src)) {
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      return res.status(500).json({ error: '恢复失败：数据库文件移动失败 ' + e.message, code: 'RESTORE_MOVE_FAILED' });
    }
  }
  controlDb.prepare("UPDATE projects SET status='active', db_path=? WHERE id=?").run(dest, id);
  projectHistory.record(id, 'restored', '');
  platformLog.record({
    actor: actorOf(req),
    category: 'project', action: 'restored',
    target: project.project_code, targetType: 'project', targetId: String(id),
    projectId: id,
    description: `恢复项目 ${project.project_code}`,
  });
  res.json({ ok: true, id, status: 'active', db_path: dest });
});

// 彻底删除项目（硬删，不可恢复）：高风险操作
// 安全约束：
//  1. 仅平台管理员；
//  2. 请求体必须传 confirm = "DELETE PROJECT {project_code}"，输入项目编码确认；
//  3. 项目必须先停用（status='disabled'），不能直接删 active 项目；
//  4. 系统必须保留至少一个项目（不能删最后一个），否则登录/新建项目全锁死；
//  5. 删除后项目目录/归档目录/备份目录全部物理清除，中央库关系一并清除。
router.delete('/api/projects/:id', requirePlatformAdmin, (req, res) => {
  req.skipGenericAudit = true; // 平台级事件，路由内部已写 platformLog.record + projectHistory.record
  const fs = require('fs');
  const id = Number(req.params.id);
  const project = controlDb.prepare("SELECT id, project_code, project_name, db_path, status FROM projects WHERE id=? AND deleted_at=''").get(id);
  if (!project) return res.status(404).json({ error: '项目不存在' });

  // 1. 必须先停用（不能直接删 active 项目）
  if (project.status === 'active') {
    return res.status(400).json({ error: '项目仍在启用中，请先停用再彻底删除', code: 'PROJECT_MUST_DISABLED' });
  }

  // 2. 不能删最后一个项目（否则登录/新建项目全锁死，无法自恢复）
  const remaining = controlDb.prepare("SELECT COUNT(*) as c FROM projects WHERE deleted_at=''").get().c;
  if (remaining <= 1) {
    return res.status(400).json({ error: '系统必须保留至少一个项目，不能删除最后一个', code: 'LAST_PROTECTED' });
  }

  // 3. 输入确认：confirm 必须等于 "DELETE PROJECT {project_code}"
  const confirm = String((req.body || {}).confirm || '').trim();
  const expected = `DELETE PROJECT ${project.project_code}`;
  if (confirm !== expected) {
    return res.status(400).json({ error: `确认输入不匹配，请输入 "${expected}"`, code: 'CONFIRM_MISMATCH', expected });
  }

  try {
    // 4. 关闭该项目数据库连接（避免 SQLite 文件占用，含 -wal/-shm）
    try {
      const { closeProjectDb } = require('../services/project-db');
      closeProjectDb(id);
    } catch (e) { /* 连接可能未建立，忽略 */ }

    // 5. 删除项目目录 data/projects/{code}/（含 inventory.db / -wal / -shm / uploads/）
    const projectDir = path.join(PROJECTS_DIR, project.project_code);
    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }

    // 6. 删除归档目录 data/archive/{code}/
    const archiveDir = path.join(path.dirname(PROJECTS_DIR), 'archive', project.project_code);
    if (fs.existsSync(archiveDir)) {
      fs.rmSync(archiveDir, { recursive: true, force: true });
    }

    // 7. 删除备份目录 backups/{code}/
    const { BACKUP_DIR } = require('../config');
    const backupDir = path.join(BACKUP_DIR, project.project_code);
    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    // 8. 清除中央库：user_projects 关系 + 项目变更历史 + projects 记录
    controlDb.prepare('DELETE FROM user_projects WHERE project_id=?').run(id);
    controlDb.prepare('DELETE FROM project_change_history WHERE project_id=?').run(id);
    controlDb.prepare('DELETE FROM projects WHERE id=?').run(id);

    // 9. 写平台日志（删除人、项目编码、时间）
    platformLog.record({
      actor: actorOf(req),
      category: 'project',
      action: 'deleted',
      target: project.project_code,
      targetType: 'project', targetId: String(id),
      projectId: id,
      description: `彻底删除项目：${project.project_name} (${project.project_code})`,
    });

    res.json({ ok: true, id, deleted: project.project_code });
  } catch (e) {
    console.error('[projects] hard delete failed:', e.stack || e.message);
    res.status(500).json({ error: '彻底删除失败：' + e.message, code: 'PROJECT_DELETE_FAILED' });
  }
});

// ==================== 用户-项目关系（阶段五） ====================

// 查某个中央用户被分配的项目
router.get('/api/users/:id/projects', requirePlatformAdmin, (req, res) => {
  const userId = Number(req.params.id);
  const user = controlDb.prepare('SELECT id, username FROM control_users WHERE id=?').get(userId);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  res.json({ user, projects: controlUsers.getUserProjects(userId) });
});

// 分配用户项目（覆盖式）
router.put('/api/users/:id/projects', requirePlatformAdmin, (req, res) => {
  // 分配/移除项目归属是纯平台级事件，不走项目系统日志；
  // 显式跳过通用审计中间件的兜底写入，避免在当前项目 audit_logs 里产生归口错误的记录。
  req.skipGenericAudit = true;
  const userId = Number(req.params.id);
  const { project_ids, default_project_id } = req.body || {};
  const user = controlDb.prepare('SELECT id, username FROM control_users WHERE id=?').get(userId);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  if (!Array.isArray(project_ids)) return res.status(400).json({ error: 'project_ids 必须是数组' });
  // 校验项目都存在
  for (const pid of project_ids) {
    const p = controlDb.prepare("SELECT id FROM projects WHERE id=? AND deleted_at=''").get(Number(pid));
    if (!p) return res.status(400).json({ error: `项目 ${pid} 不存在` });
  }
  // 分配是覆盖式：先取旧归属，按项目 diff 出「新增分配 / 移除分配」记入变更历史。
  const oldPids = new Set(controlUsers.getUserProjects(userId).map(p => p.id));
  const newPids = project_ids.map(Number);
  controlUsers.assignProjects(userId, newPids, default_project_id || newPids[0]);
  // 分配完成后立即为新分配项目初始化业务身份（密码/姓名/状态按中央库同步），
  // 否则用户登录新项目时会因项目库无业务身份被 NO_BUSINESS_USER 拒绝。
  const cu = controlDb.prepare('SELECT * FROM control_users WHERE id=?').get(userId);
  controlUsers.ensureBusinessUsersForAssignedProjects(cu);
  for (const pid of newPids) {
    if (!oldPids.has(pid)) {
      projectHistory.record(pid, 'user-assigned', user.username);
      const p = controlDb.prepare("SELECT project_code, project_name FROM projects WHERE id=?").get(pid);
      const pLabel = p ? `${p.project_name}（${p.project_code}）` : `项目 ${pid}`;
      platformLog.record({
        actor: actorOf(req),
        category: 'assignment', action: 'user-assigned',
        target: user.username, targetType: 'assignment', targetId: `${userId}:${pid}`,
        projectId: pid,
        detail: { project_code: p && p.project_code, project_name: p && p.project_name },
        description: `分配用户 ${user.username} 到项目 ${pLabel}`,
      });
    }
  }
  for (const oldPid of oldPids) {
    if (!newPids.includes(oldPid)) {
      projectHistory.record(oldPid, 'user-unassigned', user.username);
      const p = controlDb.prepare("SELECT project_code, project_name FROM projects WHERE id=?").get(oldPid);
      const pLabel = p ? `${p.project_name}（${p.project_code}）` : `项目 ${oldPid}`;
      platformLog.record({
        actor: actorOf(req),
        category: 'assignment', action: 'user-unassigned',
        target: user.username, targetType: 'assignment', targetId: `${userId}:${oldPid}`,
        projectId: oldPid,
        detail: { project_code: p && p.project_code, project_name: p && p.project_name },
        description: `移除用户 ${user.username} 的项目归属 ${pLabel}`,
      });
    }
  }
  res.json({ ok: true, user_id: userId, projects: controlUsers.getUserProjects(userId) });
});

// 列出全部中央用户（平台管理员分配项目用）
router.get('/api/control-users', requirePlatformAdmin, (req, res) => {
  const rows = controlDb.prepare(`SELECT id, username, name, role, is_platform_admin, status, last_login
    FROM control_users ORDER BY id`).all();
  res.json(rows);
});

module.exports = router;
