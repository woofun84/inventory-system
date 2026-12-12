/**
 * Playwright E2E 配置
 *
 * 测试专用服务：临时端口 + .e2e/db 下的数据库副本（由 tests/e2e/prepare-db.js 生成），
 * 不会连接项目根目录的真实库，也不会占用 4000 端口。
 */
const path = require('path');

const PORT = Number(process.env.E2E_PORT || 4399);
const E2E_DIR = path.join(__dirname, '.e2e');

module.exports = {
  testDir: path.join(__dirname, 'tests', 'e2e'),
  outputDir: path.join(E2E_DIR, 'test-results'),
  timeout: 60000,
  expect: { timeout: 10000 },
  // 单据号/库存是共享状态，串行执行，避免并行建单互相干扰
  fullyParallel: false,
  workers: 1,
  retries: Number(process.env.E2E_RETRIES || 0),
  reporter: [['list'], ['html', { outputFolder: path.join(E2E_DIR, 'report'), open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node server.js',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 90000,
    env: {
      PORT: String(PORT),
      DB_PATH: path.join(E2E_DIR, 'db', 'inventory.db'),
      BACKUP_DIR: path.join(E2E_DIR, 'backups'),
      // E2E_BUILD=1 时用 npm run build 的产物跑同一套用例，验证构建包与源码行为一致
      USE_BUILD: process.env.E2E_BUILD || '',
    },
  },
};
