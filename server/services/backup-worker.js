/**
 * 自动备份工作线程
 *
 * 打包过程（读 db 快照 + 读图片 + 计算 SHA256 + 写 ZIP）全部是同步 CPU/IO 操作，
 * 放在独立线程执行，避免大库备份期间阻塞 HTTP 请求处理线程。
 * 结果通过 postMessage 回传，失败时回传错误信息由主线程统一记审计与状态。
 *
 * 注意：worker_threads 是独立事件循环，AsyncLocalStorage 不跨线程传递，
 * worker 拿不到项目上下文，不能在里面调 db 代理 / createPackage（会抛「缺少项目上下文」）。
 * db 快照与图片文件清单由主线程在项目上下文里准备好，worker 只做纯文件 ZIP 打包。
 */
const fs = require('fs');
const crypto = require('crypto');
const { parentPort, workerData } = require('worker_threads');
const { writeZip } = require('./zip');

const FORMAT = 'warehouse-backup';
const VERSION = 1;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

try {
  const { dest, dbSnapshot, imageFiles } = workerData;
  const dbBuf = fs.readFileSync(dbSnapshot);
  const files = Array.isArray(imageFiles) ? imageFiles : [];
  const manifest = {
    format: FORMAT,
    version: VERSION,
    created_at: new Date().toISOString(),
    db: { path: 'inventory.db', size: dbBuf.length, sha256: sha256(dbBuf) },
    images: files.map(f => ({
      path: 'uploads/materials/' + f.name,
      size: f.size,
      sha256: sha256(fs.readFileSync(f.abs)),
    })),
  };
  const entries = [
    { name: 'inventory.db', data: dbBuf },
    ...files.map(f => ({ name: 'uploads/materials/' + f.name, filePath: f.abs, mtime: f.mtime ? new Date(f.mtime) : undefined })),
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
  ];
  writeZip(dest, entries);
  // 清理主线程传进来的 db 快照
  try { fs.rmSync(dbSnapshot, { force: true }); } catch (_) {}
  parentPort.postMessage({ ok: true, result: { file: dest, dbSize: dbBuf.length, imageCount: files.length } });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
}
