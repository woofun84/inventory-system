// 截图像素测量工具（零依赖，仅用 node:zlib 手写 PNG 解码）
//
// 用途：本环境浏览器截图常报 "no rendered frame"，或截图无法直接读出坐标；
// 需要"某个按钮在哪、多宽、颜色是多少"时，对已有 PNG 截图做像素级测量，
// 比反复截图/目测可靠得多。
//
// 用法：
//   node tools/pxscan.js <png> px   x1,y1 x2,y2 ...      取若干点颜色
//   node tools/pxscan.js <png> h    <y> <x0> <x1>        水平扫描：找该行上的元素段（起点..终点 宽）
//   node tools/pxscan.js <png> v    <x> <y0> <y1>        垂直扫描：找该列上的元素段（起点..终点 高）
//   node tools/pxscan.js <png> grid <y> <x0> <x1> r,g,b   找该行上的竖向分隔线并输出列宽
//
// 注意：
//   - 扫描以 x0/y0 处的像素作为背景基准，所以起点要落在空白处；
//   - 元素内部若有与背景同色的文字（如白字按钮），会把元素切段，取无文字的高度测量；
//   - 只支持 8bit 的 RGB/RGBA 灰度 PNG，截图默认就是这个格式。
const fs = require('fs');
const zlib = require('zlib');

function decodePng(buf) {
  let off = 8, w = 0, h = 0, bd = 8, ct = 6;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const d = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; }
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const ch = ct === 6 ? 4 : ct === 2 ? 3 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const st = w * ch;
  const out = Buffer.alloc(h * st);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + st); p += st;
    const cur = out.subarray(y * st, (y + 1) * st);
    const pr = y > 0 ? out.subarray((y - 1) * st, y * st) : null;
    for (let x = 0; x < st; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = pr ? pr[x] : 0, c = (pr && x >= ch) ? pr[x - ch] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      cur[x] = v & 255;
    }
  }
  return { w, h, ch, data: out };
}

const img = decodePng(fs.readFileSync(process.argv[2]));
const px = (x, y) => { const i = (y * img.w + x) * img.ch; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
const hex = (x, y) => '#' + px(x, y).map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();

// 一行内找"非背景色"的连续段（元素外框）
function runsH(y, x0, x1, bgTol = 6) {
  const bg = px(x0, y);
  const out = [];
  let start = -1;
  for (let x = x0; x <= x1; x++) {
    const c = px(x, y);
    const diff = Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
    if (diff > bgTol) { if (start < 0) start = x; }
    else { if (start >= 0) { if (x - start >= 2) out.push([start, x - 1, x - start]); start = -1; } }
  }
  if (start >= 0) out.push([start, x1, x1 - start + 1]);
  return out;
}
function runsV(x, y0, y1, bgTol = 6) {
  const bg = px(x, y0);
  const out = [];
  let start = -1;
  for (let y = y0; y <= y1; y++) {
    const c = px(x, y);
    const diff = Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
    if (diff > bgTol) { if (start < 0) start = y; }
    else { if (start >= 0) { if (y - start >= 2) out.push([start, y - 1, y - start]); start = -1; } }
  }
  if (start >= 0) out.push([start, y1, y1 - start + 1]);
  return out;
}
// 找竖向分隔线：沿一行，颜色接近目标色的 x 列表
function linesV(y, x0, x1, target, tol = 8) {
  const out = [];
  for (let x = x0; x <= x1; x++) {
    const c = px(x, y);
    if (Math.abs(c[0] - target[0]) + Math.abs(c[1] - target[1]) + Math.abs(c[2] - target[2]) < tol) out.push(x);
  }
  // 合并相邻
  const merged = [];
  for (const x of out) {
    if (merged.length && x - merged[merged.length - 1][1] <= 1) merged[merged.length - 1][1] = x;
    else merged.push([x, x]);
  }
  return merged;
}

const cmd = process.argv[3];
if (cmd === 'h') {
  const y = +process.argv[4], x0 = +process.argv[5], x1 = +process.argv[6];
  console.log(`水平扫描 y=${y}  x:${x0}→${x1}  bg=${hex(x0, y)}`);
  for (const [a, b, w] of runsH(y, x0, x1)) console.log(`  x ${a}..${b}  w=${w}`);
} else if (cmd === 'v') {
  const x = +process.argv[4], y0 = +process.argv[5], y1 = +process.argv[6];
  console.log(`垂直扫描 x=${x}  y:${y0}→${y1}  bg=${hex(x, y0)}`);
  for (const [a, b, hh] of runsV(x, y0, y1)) console.log(`  y ${a}..${b}  h=${hh}`);
} else if (cmd === 'grid') {
  const y = +process.argv[4], x0 = +process.argv[5], x1 = +process.argv[6];
  const t = process.argv[7].split(',').map(Number);
  console.log(`竖向网格线 y=${y}:`);
  const ls = linesV(y, x0, x1, t);
  console.log('  ' + ls.map(([a, b]) => a).join(', '));
  if (ls.length > 1) {
    console.log('  列宽:');
    for (let i = 1; i < ls.length; i++) console.log(`    col${i}: ${ls[i][0] - ls[i - 1][0]}px  (${ls[i - 1][0]}→${ls[i][0]})`);
  }
} else if (cmd === 'px') {
  for (const pair of process.argv.slice(4)) {
    const [x, y] = pair.split(',').map(Number);
    console.log(`  (${x},${y}) = ${hex(x, y)}`);
  }
}
