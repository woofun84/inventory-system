/**
 * 请求级项目上下文（多租户改造核心）
 *
 * 用 AsyncLocalStorage 保存「当前请求属于哪个项目」。
 * 严禁用全局变量保存当前项目：并发请求会串库（用户A切到项目B），
 * ALS 按异步调用链隔离，天然避免这个问题。
 *
 * 阶段三：只提供 runWithProject / getCurrentProjectId 两个能力；
 * 阶段四由鉴权中间件在请求入口调用 runWithProject(project_id)。
 */
const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

// 在指定项目上下文里同步/异步执行 fn，fn 内所有 db 访问自动落到该项目库
function runWithProject(projectId, fn) {
  const pid = Number(projectId) || null;
  return storage.run(pid, fn);
}

function getCurrentProjectId() {
  // Node 16.4+ 用 getStore()；兼容旧版 .get()
  const v = typeof storage.getStore === 'function' ? storage.getStore() : storage.get();
  return v || null;
}

module.exports = { runWithProject, getCurrentProjectId };
