/**
 * 中央用户同步 & 用户-项目关系（阶段五）
 *
 * 设计原则（最少代码、不搞屎山）：
 *   - 业务库 users 表继续作为用户资料（姓名/角色/权限）的唯一来源；
 *   - 中央库 control_users 只承担「登录身份 + 平台管理员标记」，通过 syncUser 从业务库镜像；
 *   - user_projects 表管理用户-项目归属，普通用户只能登录被分配的项目。
 *
 * 阶段五先做关系管理接口 + 登录归属校验，用户管理页 UI 留到下一步。
 */
const bcrypt = require('bcryptjs');
const controlDb = require('../control-db');
const db = require('../db');
const { runWithProject, getCurrentProjectId } = require('./project-context');

// 把业务库用户镜像到中央库（已存在则更新密码哈希/姓名/状态）。
// 用户创建/改密/停用时调用，保证中央库始终有最新登录凭证。
function syncUser(bizUser) {
  if (!bizUser || !bizUser.username) return null;
  const existing = controlDb.prepare('SELECT id FROM control_users WHERE username=? COLLATE NOCASE').get(bizUser.username);
  const base = {
    password_hash: bizUser.password_hash || '',
    name: bizUser.name || '',
    role: bizUser.role || 'operator',
    status: bizUser.status || 'active',
    must_change_pwd: bizUser.must_change_pwd ? 1 : 0,
  };
  if (existing) {
    controlDb.prepare(`UPDATE control_users SET password_hash=?, name=?, role=?, status=?, must_change_pwd=?
      WHERE id=?`).run(base.password_hash, base.name, base.role, base.status, base.must_change_pwd, existing.id);
    return controlDb.prepare('SELECT id FROM control_users WHERE id=?').get(existing.id).id;
  }
  const info = controlDb.prepare(`INSERT INTO control_users (username, password_hash, name, role, status, must_change_pwd, is_platform_admin)
    VALUES (?,?,?,?,?,?,?)`).run(
    bizUser.username, base.password_hash, base.name, base.role, base.status, base.must_change_pwd,
    bizUser.role === 'admin' ? 1 : 0 // 业务库 admin 自动成为平台管理员（过渡期）
  );
  return info.lastInsertRowid;
}

// 从中央库按用户名查登录身份
function getControlUserByUsername(username) {
  return controlDb.prepare('SELECT * FROM control_users WHERE username=? COLLATE NOCASE').get(username);
}

// 查用户被分配的项目列表
function getUserProjects(controlUserId) {
  return controlDb.prepare(`
    SELECT p.id, p.project_code, p.project_name, up.is_default
    FROM user_projects up
    JOIN projects p ON p.id = up.project_id
    WHERE up.user_id=? AND p.deleted_at=''
    ORDER BY up.is_default DESC, p.id
  `).all(controlUserId);
}

// 校验用户是否属于某项目（登录时调用）
function userBelongsToProject(controlUserId, projectId) {
  const row = controlDb.prepare(
    "SELECT 1 FROM user_projects WHERE user_id=? AND project_id=?"
  ).get(controlUserId, Number(projectId));
  return !!row;
}

// 分配用户项目（覆盖式：先清后插）
function assignProjects(controlUserId, projectIds, defaultProjectId) {
  const tx = controlDb.transaction(() => {
    controlDb.prepare('DELETE FROM user_projects WHERE user_id=?').run(controlUserId);
    for (const pid of projectIds) {
      controlDb.prepare('INSERT INTO user_projects (user_id, project_id, is_default) VALUES (?,?,?)')
        .run(controlUserId, Number(pid), Number(pid) === Number(defaultProjectId) ? 1 : 0);
    }
  });
  tx();
}

// 全局用户列表（平台管理员用户管理页）：
// 从中央库 control_users 取身份，逐条拼接 user_projects 所属项目。
// 不按当前项目上下文过滤——「用户是谁、属于哪些项目」是平台级事实。
function listAllControlUsers() {
  const users = controlDb.prepare(`SELECT id, username, password_hash, name, role, status,
      must_change_pwd, is_platform_admin, last_login, created_at
    FROM control_users ORDER BY id`).all();
  for (const u of users) {
    u.projects = getUserProjects(u.id);
  }
  return users;
}

// 在指定项目业务库内，为中央用户建立/对齐业务身份（与登录时的 ensureBusinessUser 同口径）。
// - 已存在：同步全局字段（密码/姓名/状态/must_change_pwd），保留项目内 role 与权限；
// - 不存在：按中央库镜像一份，role 默认 operator（新项目业务身份无历史包袱）。
// 强制按 projectId 进入该项目上下文执行——不能复用调用方当前上下文，
// 否则在 demo 里为 alice 建身份时会误写到 demo 库而非 project-a 库。
function ensureBusinessUserInProject(cu, projectId) {
  const pid = Number(projectId);
  if (!pid) throw new Error('ensureBusinessUserInProject: projectId 无效');
  return runWithProject(pid, () => {
    let biz = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(cu.username);
    if (!biz) {
      const info = db.prepare(
        'INSERT INTO users (username, password_hash, name, role, status, must_change_pwd) VALUES (?,?,?,?,?,?)'
      ).run(cu.username, cu.password_hash, cu.name || '', cu.role || 'operator', cu.status || 'active', cu.must_change_pwd ? 1 : 0);
      biz = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
    } else {
      db.prepare(`UPDATE users SET
        password_hash=?,
        name=?,
        status=?,
        must_change_pwd=?,
        last_login=datetime('now')
        WHERE id=?`).run(
        cu.password_hash,
        cu.name || biz.name || '',
        cu.status || 'active',
        cu.must_change_pwd ? 1 : 0,
        biz.id
      );
      biz = db.prepare('SELECT * FROM users WHERE id=?').get(biz.id);
    }
    return biz;
  });
}

// 为用户已分配的所有项目初始化业务身份（创建用户 / 分配项目后调用）。
// 只处理「未开通业务身份」的项目，已开通的同步全局字段即可。
function ensureBusinessUsersForAssignedProjects(cu) {
  const projects = getUserProjects(cu.id);
  for (const p of projects) {
    try {
      ensureBusinessUserInProject(cu, p.id);
    } catch (e) {
      // 单个项目库异常（停用/归档/文件缺失）不阻断其它项目的初始化
      console.error(`[control-users] 项目 ${p.project_code} 业务身份初始化失败:`, e.message);
    }
  }
}

module.exports = {
  syncUser,
  getControlUserByUsername,
  getUserProjects,
  userBelongsToProject,
  assignProjects,
  listAllControlUsers,
  ensureBusinessUserInProject,
  ensureBusinessUsersForAssignedProjects,
};
