#!/usr/bin/env node
/**
 * 应急解锁：清除账号的登录失败计数与锁定时间。
 *
 * 用途：唯一的管理员账号被锁死、又没人能登录后台点「解锁」时，
 * 在服务器上直接执行本脚本恢复访问（需要服务器登录权限）。
 *
 * 用法：
 *   node tools/unlock-user.js                列出当前锁定中的账号
 *   node tools/unlock-user.js admin          解锁指定账号
 *   node tools/unlock-user.js --all          清空全部锁定记录
 */
const db = require('../server/db');
const loginGuard = require('../server/services/login-guard');

function listLocked() {
  const rows = db.prepare(`SELECT username, failed, locked_until,
      CAST(strftime('%s', locked_until) - strftime('%s','now') AS INTEGER) AS rem
    FROM login_attempts ORDER BY locked_until DESC`).all();
  if (!rows.length) {
    console.log('当前没有任何登录失败计数。');
    return;
  }
  console.log('账号\t连续失败\t状态');
  rows.forEach(r => {
    const rem = Number(r.rem) || 0;
    console.log(`${r.username}\t${r.failed}\t${rem > 0 ? `锁定中，剩余 ${rem} 秒` : '未锁定（计数待衰减）'}`);
  });
}

const args = process.argv.slice(2);
const all = args.includes('--all');
const name = args.find(a => !a.startsWith('--'));

if (all) {
  const n = db.prepare('DELETE FROM login_attempts').run().changes;
  console.log(`已清空 ${n} 条登录失败计数。`);
} else if (name) {
  const user = db.prepare('SELECT username FROM users WHERE username=? COLLATE NOCASE').get(name);
  loginGuard.clear(name);
  console.log(user
    ? `已解除「${name}」的登录锁定，可立即重新登录。`
    : `已清除「${name}」的失败计数（该用户名在用户表中不存在）。`);
} else {
  listLocked();
  console.log('\n用法: node tools/unlock-user.js <用户名> | --all');
}
