/**
 * 平台管理员校验中间件（共享）
 *
 * 统一所有平台级接口的访问控制（见 docs/project-system-and-platform-log-separation-plan.md 5.4）：
 *  - 仅认中央库 control_users.is_platform_admin=1，不认项目库 role=admin；
 *  - 且中央库 control_users.status='active'（被停用的平台管理员立即失去访问权）；
 *  - 不依赖路由调用方式，服务层强制校验。
 *
 * 前端只有平台管理员才显示「平台日志/项目管理/全局用户」菜单，但即使手工调用接口，
 * 也由本中间件返回 403。
 */
const controlDb = require('../control-db');

function requirePlatformAdmin(req, res, next) {
  const u = req.user || {};
  // auth 中间件已在请求早期把中央库身份查好并挂到 req.isPlatformAdmin；
  // 但本中间件仍独立复查中央库 status，避免「is_platform_admin=1 但账号已停用」的残留访问。
  const row = controlDb.prepare(
    "SELECT is_platform_admin, status FROM control_users WHERE username=? COLLATE NOCASE"
  ).get(u.username);
  if (row && row.is_platform_admin && row.status === 'active') {
    req.isPlatformAdmin = true;
    return next();
  }
  return res.status(403).json({ error: '仅活跃的平台管理员可以访问', code: 'PLATFORM_ADMIN_REQUIRED' });
}

module.exports = { requirePlatformAdmin };
