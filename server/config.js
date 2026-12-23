/**
 * 应用配置
 *
 * 敏感配置一律从环境变量读取，本地开发放在项目根目录的 .env
 * （已被 .gitignore 忽略，模板见 .env.example）。
 * 进程环境中已存在的同名变量优先于 .env 文件中的值。
 */
const path = require('path');

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // .env 不存在时忽略，其余错误（格式错误等）直接暴露
  }
}

const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();

if (JWT_SECRET.length < 32) {
  throw new Error(
    '配置错误：JWT_SECRET 未配置或长度不足 32 个字符。\n' +
    '  1) 复制 .env.example 为项目根目录的 .env\n' +
    '  2) 生成随机密钥：node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"\n' +
    '  3) 把生成结果写入 .env 的 JWT_SECRET=...\n' +
    '  注意：.env 已被 .gitignore 忽略，切勿把真实密钥提交到仓库。'
  );
}

// 数据库文件路径：默认放在项目根目录，可用环境变量 DB_PATH 指向其它位置
// （例如项目所在的盘符不支持 SQLite WAL 时，可把数据库放到本机磁盘）
const DB_PATH = String(process.env.DB_PATH || '').trim()
  ? path.resolve(String(process.env.DB_PATH).trim())
  : path.join(__dirname, '..', 'inventory.db');

// 中央管理库：存放项目列表、平台用户、用户-项目关系与会话（多租户改造，见 docs/project-multitenancy-implementation-plan.md）
const CONTROL_DB_PATH = String(process.env.CONTROL_DB_PATH || '').trim()
  ? path.resolve(String(process.env.CONTROL_DB_PATH).trim())
  : path.join(__dirname, '..', 'data', 'control.db');

// 项目业务库根目录：data/projects/{project_code}/inventory.db
const PROJECTS_DIR = String(process.env.PROJECTS_DIR || '').trim()
  ? path.resolve(String(process.env.PROJECTS_DIR).trim())
  : path.join(__dirname, '..', 'data', 'projects');

// 备份目录：backups/{project_code}/（多租户按项目隔离）
const BACKUP_DIR = String(process.env.BACKUP_DIR || '').trim()
  ? path.resolve(String(process.env.BACKUP_DIR).trim())
  : path.join(__dirname, '..', 'backups');

// 服务端会话空闲过期（小时）：last_seen 超过该时长即失效，防止关闭浏览器后旧 token 长期可用。
// 限制在 1~720 小时，非法值回落 12 小时；前端 5 分钟空闲退出仍先于该阈值生效。
const idleHours = Number(process.env.SESSION_IDLE_HOURS);

// 登录失败锁定：连续输错密码后临时锁定账号，再错则锁定时间按阶梯递增。
// 这里是「未在参数设置里配置过」时使用的默认值；参数设置页保存后以 params 表的
// login_lock_policy 为准（见 services/login-guard.js）。ladder 单位是秒。
const LOGIN_LOCK_DEFAULTS = {
  enabled: true,
  threshold: 3,                              // 连续失败达到该次数开始锁定
  ladder: [60, 300, 900, 3600, 86400],       // 第 3/4/5/6/7 次失败分别锁 1 分 / 5 分 / 15 分 / 1 时 / 24 时
  resetHours: 24,                            // 超过该时长未再失败，计数自然归零
  ipLimit: 20,                               // 同一 IP 在窗口内允许的失败次数（挡换用户名扫描）
  ipWindowMin: 10,                           // IP 计数窗口（分钟）
};

module.exports = {
  DB_PATH,
  CONTROL_DB_PATH,
  PROJECTS_DIR,
  BACKUP_DIR,
  HOST: process.env.HOST || '0.0.0.0',
  PORT: Number(process.env.PORT) || 4000,
  JWT_SECRET,
  JWT_EXPIRES: '7d',
  SESSION_IDLE_HOURS: Number.isInteger(idleHours) && idleHours >= 1 && idleHours <= 720 ? idleHours : 12,
  LOGIN_LOCK_DEFAULTS,
  INITIAL_ADMIN_USERNAME: String(process.env.INITIAL_ADMIN_USERNAME || '').trim() || 'admin',
  INITIAL_ADMIN_PASSWORD: String(process.env.INITIAL_ADMIN_PASSWORD || '').trim() || 'admin123',
};
