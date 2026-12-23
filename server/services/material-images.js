/**
 * 物料参考图片文件管理（多租户隔离）
 *
 * 目录约定：按项目隔离，每个项目独立一份 uploads/materials/
 *   {PROJECTS_DIR}/{project_code}/uploads/materials/<id>.<ext>
 *
 * 路径解析统一走 services/project-paths.js（P1-01 修复）：
 *  - 写操作（saveImage / deleteImageFiles / clearImages）：调用方必须处于项目上下文（runWithProject）
 *    否则回退到旧单库目录 uploads/materials/（兼容无项目上下文的迁移期）。
 *  - 匿名读图片（GET /uploads/:projectCode/materials/:name）：URL 里显式携带 projectCode，
 *    服务端按 projectCode 解析真实路径，前端不能提交任意目录路径。
 *
 * 文件名只用物料自增 id（<id>.<ext>），不用编码 —— 编码允许修改，图片不能因此失效。
 * materials.image_path 只存相对路径 materials/<id>.<ext>，image_updated_at 存更新时间。
 * 类型按魔数判断，不信任扩展名 / Content-Type。
 */
const fs = require('fs');
const path = require('path');
const { currentImageDir, projectImageDir, sanitizeProjectCode } = require('./project-paths');

// 兼容回退根目录（旧单库模式）
const LEGACY_ROOT = path.join(__dirname, '..', '..', 'uploads');
const REL_PREFIX = 'materials/';
const MAX_BYTES = 300 * 1024;
const ALLOWED_EXT = ['jpg', 'png', 'webp'];

// 当前项目上下文的图片目录（写操作使用）
function currentDir() {
  return currentImageDir();
}

// 对外暴露当前目录 getter（兼容旧调用方 materialImages.DIR）
function getCurrentDir() {
  return currentDir();
}

// 按 projectCode 直接取图片目录（匿名读路由使用，无需请求上下文）
function dirForProjectCode(projectCode) {
  const code = sanitizeProjectCode(projectCode);
  if (!code) return null;
  const dir = projectImageDir(code);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ensureDir() {
  fs.mkdirSync(currentDir(), { recursive: true });
}

// 按魔数识别图片类型；只接受 JPEG / PNG / WebP（SVG 可带脚本，直接拒绝）
function detect(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function relOf(id, ext) {
  return REL_PREFIX + id + '.' + ext;
}

// 删除某物料的全部后缀文件（替换图片时旧后缀可能不同）
function deleteImageFiles(id) {
  const dir = currentDir();
  fs.mkdirSync(dir, { recursive: true });
  let removed = 0;
  ALLOWED_EXT.forEach(ext => {
    try {
      fs.rmSync(path.join(dir, id + '.' + ext), { force: true });
      removed++;
    } catch (e) { /* 文件不存在或无权限时忽略 */ }
  });
  return removed;
}

// 保存（替换）图片：先清理旧文件，再写入新文件，返回相对路径
function saveImage(id, buf, ext) {
  const dir = currentDir();
  fs.mkdirSync(dir, { recursive: true });
  ALLOWED_EXT.forEach(e => {
    if (e !== ext) fs.rmSync(path.join(dir, id + '.' + e), { force: true });
  });
  fs.writeFileSync(path.join(dir, id + '.' + ext), buf);
  return relOf(id, ext);
}

// 列出目录内全部物料图片（只认 <数字>.<jpg|png|webp>）
function listFiles() {
  const dir = currentDir();
  fs.mkdirSync(dir, { recursive: true });
  return fs.readdirSync(dir)
    .filter(n => /^\d+\.(jpg|png|webp)$/.test(n))
    .map(n => {
      const abs = path.join(dir, n);
      const stat = fs.statSync(abs);
      return { name: n, rel: REL_PREFIX + n, abs, size: stat.size, mtime: stat.mtime };
    });
}

// 清空目录（旧 .db 备份恢复时使用：备份里没有图片，避免旧图错配到新数据）
function clearImages() {
  const dir = currentDir();
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  fs.readdirSync(dir).forEach(name => {
    const abs = path.join(dir, name);
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) { fs.rmSync(abs, { force: true }); n++; }
    } catch (e) { /* 忽略单个文件异常 */ }
  });
  return n;
}

module.exports = {
  get DIR() { return currentDir(); },
  REL_PREFIX,
  MAX_BYTES,
  currentDir,
  dirForProjectCode,
  ensureDir,
  detect,
  saveImage,
  deleteImageFiles,
  listFiles,
  clearImages,
};
