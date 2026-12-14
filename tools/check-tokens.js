#!/usr/bin/env node
/**
 * CSS 令牌纪律闸门（阻断式）
 *
 * 五条铁律：
 *   1. 字体尺寸只允许 7 档（11/12/13/14/16/20/28px）或 var(--fs-*)
 *   2. padding/margin/gap 只允许 8 档间距（4/6/8/10/12/16/20/24px）或 var(--space-*)
 *      注意：border / outline / box-shadow 里的 px 值不算间距违规；list-style 序号、定位偏移、
 *      图标/控件尺寸（--control-h / --sidebar-w）等也不算。正则已用边界排除。
 *   3. 颜色只允许语义令牌 var(--xxx)：CSS 声明值与 JS 内联 style 中的 #hex / rgb() / hsl()
 *      字面量一律拦截（防止硬编码颜色绕开暗色主题）。
 *   4. base.css :root 令牌区、theme-dark.css 令牌覆盖行、docPrintCss 打印样式中的字面量
 *      （各属「合法定义」或「独立于应用主题的打印主题」）不计违规。
 *   5. 例外区域显式标记：成对的 CSS 注释「check-tokens-off」与「check-tokens-on」之间的行豁免
 *      （如 login.html 的独立品牌视觉区）。标记必须成对，且仅在确属「独立视觉主题」时使用。
 *
 * 扫描范围：
 *   - public/css/*.css 的字号 / 间距 / 颜色
 *   - public/*.html 内联 <style> 的字号 / 间距 / 颜色（login.html 等独立页面不豁免）
 *   - public/js/*.js 内联 style="..." 的字号 / 间距 / 颜色
 *
 * 设计取向：阻断式 + allowlist 登记
 *   发现违规立即 exit 1；确有理由（过渡性存量、视觉对齐微调、功能性净空尺寸）在
 *   allowlist.tokenViolations 登记豁免。allowlist 只记经过人工判断的合理特例，
 *   不能用它掩盖实际违规。
 *
 *   allowlist 三种 key 格式（推荐第 2 种，抗行号漂移）：
 *     1. "public/css/pages.css:153"        — 精确 file:line（老格式，行号变化会断）
 *     2. "public/css/pages.css|margin-top: 2px"  — 文件内行内容包含片段即豁免（推荐）
 *     3. "margin-top: 2px"                 — 全局行内容包含即豁免（用于跨模块通用模式）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ALLOW_PATH = path.join(ROOT, 'tools', 'check-unused-allowlist.json');
const allow = fs.existsSync(ALLOW_PATH) ? JSON.parse(fs.readFileSync(ALLOW_PATH, 'utf8')) : {};
if (!allow.tokenViolations) allow.tokenViolations = [];

// 把三种 key 格式解析成匹配器数组
const EXACT_SET = new Set();      // 格式 1：file:line
const FILE_SNIPPETS = new Map();   // 格式 2：file -> Set(snippet)
const GLOBAL_SNIPPETS = new Set(); // 格式 3：snippet

for (const raw of allow.tokenViolations) {
  const v = Array.isArray(raw) ? raw.join(':') : String(raw);
  if (v.includes('|')) {
    const [frag, snippet] = v.split('|');
    if (!FILE_SNIPPETS.has(frag)) FILE_SNIPPETS.set(frag, new Set());
    FILE_SNIPPETS.get(frag).add(snippet.trim());
  } else if (/^public\/[a-z]+\.[a-z]+:\d+$/.test(v)) {
    EXACT_SET.add(v);
  } else {
    GLOBAL_SNIPPETS.add(v.trim());
  }
}

const CSS_DIR = path.join(ROOT, 'public', 'css');
const FS_OK = new Set([11, 12, 13, 14, 16, 20, 28]);
const SP_OK = new Set([4, 6, 8, 10, 12, 16, 20, 24]);
const verbose = process.argv.includes('--verbose');

function read(p) { return fs.readFileSync(p, 'utf8'); }
function stripCommentsPreserveLines(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, m => '\n'.repeat((m.match(/\n/g) || []).length));
}
function keyOf(rel, line) { return `${rel}:${line}`; }
function snippetKey(rel, lineContent) { return `${rel}|${lineContent.trim().slice(0, 60)}`; }

/** 当前违规行是否已登记豁免（三种 key 格式均会命中） */
function isAllowed(rel, line, ln) {
  if (EXACT_SET.has(keyOf(rel, line))) return true;
  const snippets = FILE_SNIPPETS.get(rel);
  if (snippets) { for (const s of snippets) { if (ln.includes(s)) return true; } }
  for (const s of GLOBAL_SNIPPETS) { if (ln.includes(s)) return true; }
  return false;
}

// ---------- 豁免区域 ----------
function inBaseTokenBlock(lines, idx) {
  let depth = 0, started = false;
  for (let i = 0; i <= idx; i++) {
    const ln = lines[i];
    if (!started) { if (/^\s*:root\s*\{/.test(ln)) { started = true; depth = 1; } continue; }
    if (/\{/.test(ln)) depth += (ln.match(/\{/g) || []).length;
    if (/\}/.test(ln)) depth -= (ln.match(/\}/g) || []).length;
    if (depth <= 0) return true;
  }
  return started && depth > 0;
}
function inDarkTokenLine(ln) { return /^\s*--[\w-]+\s*:/.test(ln); }
function inPrintCss(text, offset) {
  const last = text.lastIndexOf('docPrintCss', offset);
  if (last < 0) return false;
  const open = text.indexOf('`{', last);
  const close = text.indexOf('`;\s*},\s*\n', last);
  return open >= 0 && close > open && offset >= open && offset <= close + 2;
}

/**
 * 显式例外区：成对注释标记「check-tokens-off」到「check-tokens-on」之间的行（含标记行本身）豁免。
 * 在「去注释前」的原始行上识别标记，返回需豁免的 0 基行号集合。
 */
function markerExemptLines(rawLines) {
  const exempt = new Set();
  let off = false;
  rawLines.forEach((ln, i) => {
    if (ln.includes('check-tokens-off')) { off = true; exempt.add(i); return; }
    if (ln.includes('check-tokens-on')) { off = false; exempt.add(i); return; }
    if (off) exempt.add(i);
  });
  return exempt;
}

// ---------- 单行检查（CSS 文件 / HTML <style> / JS style="" 共用） ----------
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;
const COLOR_FN_RE = /\b(?:rgb|rgba|hsl|hsla)\(/g;

/**
 * 从 CSS 行里提取「声明值片段」用于颜色检查，避免把选择器里的 #id 误判成颜色：
 *   1) 整行以属性名（含 --自定义属性）开头 → 整行是声明；
 *   2) 行内有 { → 取 { 之后的部分（单行规则的声明区）。
 */
function declSegments(ln) {
  const segs = [];
  if (/^\s*(-{0,2}[a-zA-Z][\w-]*)\s*:/.test(ln)) segs.push(ln);
  const brace = ln.indexOf('{');
  if (brace >= 0) segs.push(ln.slice(brace + 1));
  return segs;
}

/**
 * 对一行样式文本跑字号 / 间距 / 颜色三项检查，把违规 push 进 issues。
 * rel/lineNo 用于报告与 allowlist 匹配；ln 必须是「已去注释」的行。
 */
function checkStyleLine(rel, lineNo, ln, issues) {
  if (!ln.trim()) return;

  // font-size
  const fsRe = /font-size\s*:\s*([^;}]+)/g; let m;
  while ((m = fsRe.exec(ln))) {
    const v = m[1].trim();
    if (/var\(--fs-/.test(v) || /calc\(/.test(v)) continue;
    const px = v.match(/^(\d+(?:\.\d+)?)px$/);
    const bad = px ? !FS_OK.has(+px[1]) : (v.includes('px') || /(em|rem)$/.test(v));
    if (bad) {
      if (isAllowed(rel, lineNo, ln)) continue;
      issues.push({ type: 'font-size', file: rel, line: lineNo, value: v, snippet: snippetKey(rel, ln) });
    }
  }

  // 间距（只扫 padding/margin/gap 的 px 值，border/box-shadow/定位排除）
  const spRe = /(?:^|[;{\s])(padding|margin|gap|row-gap|column-gap)(-(?:top|right|bottom|left|inline|block|inline-start|inline-end))?\s*:\s*([^;}]+)/g;
  while ((m = spRe.exec(ln))) {
    const v = m[3].trim();
    if (/^var\(--space-[\w-]+\)\s*$/.test(v) || /calc\(/.test(v)) continue;
    const nums = [...v.matchAll(/(\d+(?:\.\d+)?)px/g)].map(x => +x[1]).filter(n => n > 0);
    if (!nums.length) continue;
    const bad = nums.filter(n => !SP_OK.has(n));
    if (bad.length) {
      if (isAllowed(rel, lineNo, ln)) continue;
      issues.push({ type: 'spacing', file: rel, line: lineNo, value: v.slice(0, 60), bad, snippet: snippetKey(rel, ln) });
    }
  }

  // 颜色（只查声明值片段，选择器里的 #id 不会误报）
  for (const seg of declSegments(ln)) {
    const hex = seg.match(HEX_RE);
    const fn = seg.match(COLOR_FN_RE);
    if (hex || fn) {
      if (isAllowed(rel, lineNo, ln)) continue;
      issues.push({ type: 'color', file: rel, line: lineNo, value: (hex || []).concat(fn || []).join(' '), snippet: snippetKey(rel, ln) });
    }
  }
}

// ---------- 扫描 ----------
function scanCss(file, rel) {
  const issues = [];
  const raw = read(file);
  const rawLines = raw.split('\n');
  const exempt = markerExemptLines(rawLines);
  const clean = stripCommentsPreserveLines(raw).split('\n');
  const isBase = rel === 'base.css';
  const isDark = rel === 'theme-dark.css';

  clean.forEach((ln, i) => {
    const lineNo = i + 1;
    if (exempt.has(i)) return;
    if (isBase && inBaseTokenBlock(clean, i)) return;
    if (isDark && inDarkTokenLine(ln)) return;
    checkStyleLine(rel, lineNo, ln, issues);
  });
  return issues;
}

/** HTML 内联 <style>：行号映射回文件真实行，allowlist 可用 public/xxx.html 登记 */
function scanHtml(file) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const raw = read(file);
  const exempt = markerExemptLines(raw.split('\n'));
  const issues = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(raw))) {
    const startLine = raw.slice(0, m.index).split('\n').length; // <style> 标签所在行（1 基）
    const clean = stripCommentsPreserveLines(m[1]).split('\n');
    clean.forEach((ln, j) => {
      const lineNo = startLine + j;
      if (exempt.has(lineNo - 1)) return;
      checkStyleLine(rel, lineNo, ln, issues);
    });
  }
  return issues;
}

function scanJs() {
  const issues = [];
  const jsFiles = fs.readdirSync(path.join(ROOT, 'public', 'js')).filter(f => f.endsWith('.js'));
  for (const f of jsFiles) {
    const file = path.join(ROOT, 'public', 'js', f);
    const raw = read(file);
    const re = /style="([^"]+)"/g; let m;
    while ((m = re.exec(raw))) {
      const inner = m[1];
      const col = raw.slice(0, m.index).split('\n').length;
      if (inPrintCss(raw, m.index)) continue;
      if (isAllowed(f, col, inner)) continue;
      // 颜色：沿用原口径单独提取（模板变量 ${...} 不影响字面量匹配）
      const hex = inner.match(/#[0-9a-fA-F]{3,8}\b/g);
      const rgb = inner.match(/rgba?\([^)]*\)/g);
      if (hex || rgb) {
        issues.push({ type: 'inline-color', file: f, line: col, value: (hex || []).concat(rgb || []).join(' '), snippet: snippetKey(f, inner) });
        continue;
      }
      // 字号 / 间距：把内联样式当成一行声明文本检查
      const before = issues.length;
      checkStyleLine(f, col, inner, issues);
      // checkStyleLine 的颜色分支对 JS 内联文本可能误判（如 width:100% 无影响），
      // 这里只保留字号/间距结果，颜色已由上面的原口径处理
      for (let k = issues.length - 1; k >= before; k--) {
        if (issues[k].type === 'color') issues.splice(k, 1);
      }
    }
  }
  return issues;
}

function main() {
  const all = [];
  for (const f of fs.readdirSync(CSS_DIR).filter(f => f.endsWith('.css'))) {
    all.push(...scanCss(path.join(CSS_DIR, f), f));
  }
  for (const f of fs.readdirSync(path.join(ROOT, 'public')).filter(f => f.endsWith('.html'))) {
    all.push(...scanHtml(path.join(ROOT, 'public', f)));
  }
  all.push(...scanJs());

  if (!all.length) {
    console.log('[check-tokens] PASS (font-size/spacing/color/inline-color 零违规)');
    return 0;
  }

  const groups = {};
  for (const t of ['font-size', 'spacing', 'color', 'inline-color']) { groups[t] = []; }
  for (const x of all) groups[x.type].push(x);

  const labels = {
    'font-size': '字体尺寸非七档',
    spacing: '间距非八档',
    color: 'CSS/HTML 声明中的颜色字面量（应走语义令牌）',
    'inline-color': 'JS 内联样式中的颜色字面量（应走 CSS 变量）',
  };

  console.error(`[check-tokens] FAIL — ${all.length} 处违规：`);
  for (const t of Object.keys(groups)) {
    if (!groups[t].length) continue;
    console.error(`\n  [${labels[t]}] ${groups[t].length} 处`);
    for (const x of groups[t]) {
      const extra = t === 'spacing' ? `(bad:${x.bad.join(',')})` : (t === 'font-size' ? `(${x.value})` : '');
      console.error(`    ${x.file}:${x.line} ${x.value} ${extra}`);
      if (verbose) console.error(`      → allowlist 可登记: ${x.snippet}`);
    }
  }
  if (verbose) console.error('\n  allowlist.tokenViolations 当前: ' + allow.tokenViolations.length + ' 条');
  return 1;
}

process.exit(main());
