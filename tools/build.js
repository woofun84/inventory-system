/**
 * 生产构建：把 public/js 与 public/css 按 index.html 的引用顺序逐个压缩后合并，
 * 产出带内容指纹的文件与 sourcemap 到 public/dist/，并写 manifest.json 供服务端引用。
 *
 * 为什么是「按顺序拼接」而不是 esbuild bundle：
 * 本项目所有脚本都是普通 <script>，靠全局作用域互相引用（App / I18N / appIcon），
 * bundle 会把每个文件包进独立模块作用域，切断这些引用；逐个压缩再拼接与浏览器逐文件加载语义一致。
 *
 * 为什么逐个文件压缩再合并 map：
 * 合并后的 sourcemap 仍以原始 js/css 文件为 sources，生产堆栈可直接定位到 05-inbound.js:123 这样的位置，
 * 而不是指向一个巨大的合并文件。
 *
 * 用法：
 *   npm run build                # 生成 public/dist/（默认不带 sourcemap）
 *   BUILD_SOURCEMAP=1 npm run build  # 需要排查生产堆栈时再连 .map 一起产出
 *   USE_BUILD=1 npm start        # 服务端改用构建产物
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const esbuild = require('esbuild');
const { decode, encode } = require('@jridgewell/sourcemap-codec');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DIST = path.join(PUBLIC, 'dist');
const INDEX = path.join(PUBLIC, 'index.html');

const LAZY_I18N = '/js/00-i18n-en.js';
// sourcemap 默认关闭：产物不含 *.map 与 sourceMappingURL，避免把 69 份源码结构暴露到浏览器。
// 需要定位生产堆栈时用 BUILD_SOURCEMAP=1 重新构建（.map 只补传不参与线上引用）。
const SOURCEMAP = process.env.BUILD_SOURCEMAP === '1';

function hashOf(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
}
function gzipSize(text) {
  return zlib.gzipSync(Buffer.from(text)).length;
}
function kb(n) {
  return (n / 1024).toFixed(1) + ' KB';
}
function read(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8');
}

// 单个文件压缩，同时拿到只指向该文件的 sourcemap（仅在 BUILD_SOURCEMAP=1 时生成）
function compile(rel, loader) {
  const out = esbuild.transformSync(read(rel), {
    loader,
    minify: true,
    target: 'es2019',
    legalComments: 'none',
    charset: 'utf8',
    sourcemap: SOURCEMAP,
    sourcefile: rel,
  });
  if (out.warnings && out.warnings.length) out.warnings.forEach(w => console.warn('[build] 警告：' + w.text));
  return { code: out.code.endsWith('\n') ? out.code : out.code + '\n', map: out.map };
}

// 把多段「单文件 map」按拼接后的行偏移合并成一份 map（sources 仍是原始文件）
function mergeMaps(parts, file) {
  const sources = [];
  const sourcesContent = [];
  const names = [];
  const byLine = [];
  for (const part of parts) {
    const map = JSON.parse(part.map);
    const srcIdx = map.sources.map((s, i) => {
      let gi = sources.indexOf(s);
      if (gi < 0) {
        gi = sources.length;
        sources.push(s);
        sourcesContent.push(map.sourcesContent ? map.sourcesContent[i] : null);
      }
      return gi;
    });
    const nameIdx = (map.names || []).map(n => {
      let gi = names.indexOf(n);
      if (gi < 0) { gi = names.length; names.push(n); }
      return gi;
    });
    decode(map.mappings).forEach((segs, i) => {
      const outLine = part.startLine - 1 + i;
      byLine[outLine] = segs.map(seg => {
        const s = seg.slice();
        if (s.length >= 4) s[1] = srcIdx[s[1]];
        if (s.length >= 5) s[4] = nameIdx[s[4]];
        return s;
      });
    });
  }
  const max = byLine.length ? byLine.length - 1 : 0;
  const lines = [];
  for (let i = 0; i <= max; i++) lines.push(byLine[i] || []);
  return JSON.stringify({
    version: 3,
    file,
    sources,
    sourcesContent,
    names,
    mappings: encode(lines),
  });
}

// 依次压缩多个文件并拼接，返回最终代码与合并后的 map
function concatFiles(files, loader, replaceUrl) {
  const parts = [];
  let code = '';
  let nextLine = 1;
  for (const rel of files) {
    const src = read(rel);
    const prepared = replaceUrl ? src.split(LAZY_I18N).join(replaceUrl) : src;
    const one = compileSource(rel, prepared, loader);
    parts.push({ startLine: nextLine, map: one.map });
    code += one.code;
    nextLine += (one.code.match(/\n/g) || []).length;
  }
  return { code, map: parts };
}

function compileSource(rel, source, loader) {
  const out = esbuild.transformSync(source, {
    loader,
    minify: true,
    target: 'es2019',
    legalComments: 'none',
    charset: 'utf8',
    sourcemap: SOURCEMAP,
    sourcefile: rel,
  });
  if (out.warnings && out.warnings.length) out.warnings.forEach(w => console.warn('[build] 警告：' + w.text));
  return { code: out.code.endsWith('\n') ? out.code : out.code + '\n', map: out.map };
}

function emit(kind, code, parts, ext) {
  const base = `${kind}.${hashOf(code)}`;
  const file = `${base}.${ext}`;
  if (!SOURCEMAP) {
    fs.writeFileSync(path.join(DIST, file), code);
    return 'dist/' + file;
  }
  const comment = ext === 'css'
    ? `\n/*# sourceMappingURL=${file}.map */\n`
    : `\n//# sourceMappingURL=${file}.map\n`;
  fs.writeFileSync(path.join(DIST, file), code + comment);
  fs.writeFileSync(path.join(DIST, file + '.map'), mergeMaps(parts, file));
  return 'dist/' + file;
}

function main() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const cssFiles = [...html.matchAll(/<link rel="stylesheet" href="(css\/[\w.-]+)">/g)].map(m => m[1]);
  const jsFiles = [...html.matchAll(/<script src="(js\/[\w.-]+)"><\/script>/g)].map(m => m[1]);
  if (!cssFiles.length || !jsFiles.length) {
    throw new Error('未从 index.html 解析到 css/js 引用，构建中止');
  }
  // 每个被引用的文件都必须存在，避免改名后构建静默漏文件
  for (const rel of [...cssFiles, ...jsFiles]) {
    if (!fs.existsSync(path.join(PUBLIC, rel))) throw new Error('缺少源文件：' + rel);
  }

  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  // 1) 英文词典（按需加载）：先算出指纹地址，供主包内引用替换
  const enOne = compile('js/00-i18n-en.js', 'js');
  const enUrl = '/' + emit('i18n-en', enOne.code, [{ startLine: 1, map: enOne.map }], 'js');

  // 2) 应用主包：按 index.html 顺序拼接，替换懒加载词典地址
  const app = concatFiles(jsFiles, 'js', enUrl);
  const appUrl = emit('app', app.code, app.map, 'js');

  // 3) 登录页图标（login.html 只引这一个 js）
  const iconOne = compile('js/00-icons.js', 'js');
  const iconUrl = emit('icons', iconOne.code, [{ startLine: 1, map: iconOne.map }], 'js');

  // 4) 样式：按 index.html 顺序拼接
  const css = concatFiles(cssFiles, 'css');
  const cssUrl = emit('app', css.code, css.map, 'css');

  const manifest = {
    generatedAt: new Date().toISOString(),
    'app.js': appUrl,
    'app.css': cssUrl,
    'icons.js': iconUrl,
    i18nEn: enUrl,
  };
  fs.writeFileSync(path.join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const rows = [
    ['app.js', app.code, jsFiles.map(read).join('\n'), jsFiles.length],
    ['app.css', css.code, cssFiles.map(read).join('\n'), cssFiles.length],
    ['i18n-en.js', enOne.code, read('js/00-i18n-en.js'), 1],
    ['icons.js', iconOne.code, read('js/00-icons.js'), 1],
  ];
  console.log(SOURCEMAP ? '[build] 产出（含 .map）：' : '[build] 产出（不含 sourcemap）：');
  for (const [name, code, src, count] of rows) {
    console.log(`  ${name.padEnd(12)} ${kb(Buffer.byteLength(src)).padStart(10)} → ${kb(Buffer.byteLength(code)).padStart(10)}` +
      `（gzip ${kb(gzipSize(code))}，合并 ${count} 个源文件）`);
  }
  console.log('[build] 清单：public/dist/manifest.json');
  console.log('[build] 启用生产资源：设置环境变量 USE_BUILD=1 后启动服务');
}

main();
