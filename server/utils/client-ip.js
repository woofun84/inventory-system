/**
 * 统一客户端 IP 取值（审计/会话共用）
 *
 * 安全约定：只有请求来自本机回环地址（127.0.0.1 / ::1，即 Nginx 反代）时，
 * 才采信 CF-Connecting-IP / X-Forwarded-For；来自局域网的直连请求一律用 socket 地址，
 * 杜绝客户端自带 XFF 头伪造 IP。Cloudflare 隧道场景下 CF-Connecting-IP 优先级最高。
 */
function normalize(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  return s;
}

/** 取 XFF 链的最后一个 IP —— Nginx 追加 $remote_addr 到末尾，这是可信代理添加的真实来源 */
function lastOf(value) {
  const parts = String(value || '').split(',').map(s => normalize(s.trim())).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function clientIp(req) {
  const remote = normalize(req && req.socket && req.socket.remoteAddress);
  if (isLoopback(remote)) {
    const h = req.headers || {};
    // CF-Connecting-IP 由 Cloudflare 设置，始终为单个 IP，直接取
    const cf = normalize(h['cf-connecting-ip']);
    if (cf) return cf;
    // X-Forwarded-For 可能是链，从尾部取最后一个（Nginx 追加的 $remote_addr）
    // 不取首项是因为客户端可以预置伪造的 XFF 首项，追加后首项变成伪造值
    const xff = lastOf(h['x-forwarded-for']);
    if (xff) return xff;
  }
  return remote;
}

module.exports = { clientIp, normalize };
