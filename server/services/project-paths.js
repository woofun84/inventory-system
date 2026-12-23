/**
 * 项目路径统一解析（P1-01 / 5.2 设计建议）
 *
 * 所有项目相关文件系统路径（项目库、图片目录、备份目录、归档目录）
 * 都从这里统一解析，禁止各模块自行拼接 data/projects/{code}。
 *
 * 配置来源：
 *  - PROJECTS_DIR：项目根目录（默认 <repo>/data/projects）
 *  - 项目库真实路径优先取中央库 projects.db_path（绝对路径，创建时写入）
 *  - 图片/备份/归档目录统一在 PROJECTS_DIR 下按项目 code 组织
 */
const path = require('path');
const fs = require('fs');
const { PROJECTS_DIR, BACKUP_DIR } = require('../config');
const controlDb = require('../control-db');

// 项目编码白名单（与创建项目时一致）：小写字母、数字、中划线，不超过 32 字符
const CODE_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

function sanitizeProjectCode(projectCode) {
  const code = String(projectCode || '').trim().toLowerCase();
  if (!CODE_RE.test(code)) return null;
  return code;
}

// 项目根目录：{PROJECTS_DIR}/{code}
function projectDir(projectCode) {
  const code = sanitizeProjectCode(projectCode);
  if (!code) return null;
  return path.join(PROJECTS_DIR, code);
}

// 项目业务库文件路径（项目库 db_path 以中央库为准，这里只是默认值生成器）
function projectDbPath(projectCode) {
  const dir = projectDir(projectCode);
  return dir ? path.join(dir, 'inventory.db') : null;
}

// 项目物料图片目录：{PROJECTS_DIR}/{code}/uploads/materials
function projectImageDir(projectCode) {
  const dir = projectDir(projectCode);
  return dir ? path.join(dir, 'uploads', 'materials') : null;
}

// 项目备份目录：{BACKUP_DIR}/{code}
function projectBackupDir(projectCode) {
  const code = sanitizeProjectCode(projectCode);
  if (!code) return null;
  return path.join(BACKUP_DIR, code);
}

// 项目归档目录：{PROJECTS_DIR}/../archive/{code}（归档时从 projects 目录移走）
function projectArchiveDir(projectCode) {
  const code = sanitizeProjectCode(projectCode);
  if (!code) return null;
  return path.join(PROJECTS_DIR, '..', 'archive', code);
}

// 按 projectId 查 projectCode（从中央库），便于其他模块通过 id 解析路径
function projectCodeById(projectId) {
  const pid = Number(projectId);
  if (!pid) return null;
  const row = controlDb.prepare(
    "SELECT project_code FROM projects WHERE id=? AND deleted_at=''"
  ).get(pid);
  return row ? row.project_code : null;
}

// 按当前项目上下文（AsyncLocalStorage）解析项目 code
function currentProjectCode() {
  const { getCurrentProjectId } = require('./project-context');
  const pid = getCurrentProjectId();
  return pid ? projectCodeById(pid) : null;
}

// 当前项目图片目录（写操作用）
function currentImageDir() {
  const code = currentProjectCode();
  if (code) {
    const dir = projectImageDir(code);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  }
  // 兼容：无项目上下文（旧单库模式 / 迁移期）
  const legacy = path.join(__dirname, '..', '..', 'uploads', 'materials');
  fs.mkdirSync(legacy, { recursive: true });
  return legacy;
}

module.exports = {
  sanitizeProjectCode,
  projectDir,
  projectDbPath,
  projectImageDir,
  projectBackupDir,
  projectArchiveDir,
  projectCodeById,
  currentProjectCode,
  currentImageDir,
};
