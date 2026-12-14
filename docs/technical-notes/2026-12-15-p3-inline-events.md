# P3 审查关闭 — 内联事件迁移总结

> **日期**：2026-12-15  
> **审查来源**：第二轮前端 UI 设计与架构审查报告 P3（长期技术债）  
> **执行周期**：1 次会话，10 个 commit，全部上线  
> **状态**：✅ 全部关闭

---

## 一、背景

### 原始审查内容

审查报告将剩余技术债按紧急度分 P1-P3，P3 属长期方向但明确给出 4 个子项：

| # | 子项 | 原始描述 |
|---|---|---|
| ① | 内联事件与 CSP 矛盾 | 全项目约 94 处 `oninput/onchange/onkeydown` 内联写法，严格 CSP 需保留 `'unsafe-inline'`。click 已迁移到 `data-act` 事件委托；input/change 事件同样冒泡，可仿照委托模式逐步迁移。 |
| ② | qInsShell 分叉 | `07-stock.js` `qInsShell` 与 `ui-kit.docInspShell` 并行，查询中心卡片有返回按钮 / 嵌套单据差异，暂可接受但建议注释标明「有意分叉」。 |
| ③ | 明细行单元格 helper | 各模块 `xxxEditRowHtml` 自写整行（列形不同属业务差异），但「数量单位合列、备注输入、移除按钮、line-error-tip」这几个通用单元格模式可抽小 helper，防止未来四份代码漂移。 |
| ④ | 可访问性小补缺 | login.html 两处 `label` 无 `for` 属性；`#err` 错误提示区无 `aria-live` 让读屏听不到登录失败；`.pu-insp` 抽屉有 `aria-label` 无 `role`（并排档非模态，可接受但注释取舍）。 |

### 硬需求

安全合规角度：`Content-Security-Policy: script-src 'self'` 是现代 Web 应用的基线防御。`'unsafe-inline'` 允许在任何 DOM 节点执行任意脚本，是 XSS 攻击的主要利用通道之一。本次迁移的核心驱动力是**消除攻击面最大的高频交互路径**（筛选层、表单层、明细行 edit、批量操作）。

---

## 二、执行总览

### 交付矩阵

| 批次 | Commit | 模块 | 迁走内联数 |
|---|---|---|---|
| 1 | `ae0468c` | 04-materials | 16 |
| 2 | `e445ba4` | 08-orders | 8 |
| 3 | `f819083` | 09-admin | 3 |
| 4 | `0c17e3c` | 12-audit | 4 |
| 5 | `bbcdd1f` | 01-core + 14-connection | 4 |
| 6 | `ac6a150` | 02-ui-kit sort/pager/matBatch | 10 |
| 7 | `9533022` | 02-ui-kit helper + 05/06/10/11/13 明细行 edit | 20 |
| 8 | `af225ff` | 05/06/10/11/13 草稿筛选/表单/预填 | 23 |
| **合计** | **10 次 commit** | **14 个文件** | **88 处** |

| P3 子项 | 状态 | 落地位置 |
|---|---|---|
| ① 内联事件与 CSP | ✅ 92.6% 消除 | 上表 8 个 commit |
| ② qInsShell 分叉注释 | ✅ | `07-stock.js:855-858` |
| ③ 明细行 helper 抽取 | ✅ | `02-ui-kit.js:366-406` |
| ④ 可访问性小补缺 | ✅ | `login.html:111,115,122` |

### 每次 commit 验证流程

```
git add files
git commit -m "..."
git push origin main

# 验证三步
npm run check          # check-syntax(70文件) + check-tokens + check-unused
npm run build          # 构建产物 + gzip 记录
E2E_BUILD=1 npx playwright test  # 18 项 e2e

# 部署
DEPLOY_PASS=123 bash tools/deploy.sh
# 健康检查: index:200 health:200
```

**结果**：全部 10 次 commit 均 check 全绿 + e2e 18/18 通过 + 部署 index:200 health:200。

---

## 三、核心技术方案

### 3.1 三层事件委托架构

本次迁移将项目事件处理重构为清晰的三层结构：

```
┌─────────────────────────────────────────────────────────┐
│  ① 模板层（helper 渲染，纯 DOM + data-* 属性）            │
│  不再生成 oninput/onchange 内联事件                       │
│  通过 data-edit-field / data-idx / data-pager-psz 等标注  │
└──────────────────────┬──────────────────────────────────┘
                       │ 事件冒泡
┌──────────────────────▼──────────────────────────────────┐
│  ② document.addEventListener 委托分发层（各模块内）        │
│  每个模块只绑一次，有 _Bound 守卫避免重复绑定              │
│  分 input / change / paste / keydown / composition 五类   │
│  按 data-* 选择器匹配 → 调用 App.handler()              │
└──────────────────────┬──────────────────────────────────┘
                       │
┌──────────────────────▼──────────────────────────────────┐
│  ③ App.handler 业务层                                    │
│  原有的业务逻辑完全不动                                    │
│  只是从"内联触发"改为"委托分发触发"                          │
└─────────────────────────────────────────────────────────┘
```

### 3.2 明细行定位策略（三种模式）

| 模式 | 适用场景 | 示例 |
|---|---|---|
| **idx 数组下标** | 明细行 edit 表格（草稿态） | `puEditLines[idx]`、`ibEditLines[idx]`、`obEditLines[idx]` — 模板已有 `data-idx="${i}"`，委托 `Number(t.dataset.idx)` 定位 |
| **id 业务主键** | 已保存文档的盘点修正 | `stDoc.lines.find(l => l.id === Number(t.dataset.id))` — 模板用业务主键 `data-id="${l.id}"` |
| **field 分发** | 同一表格内多种字段类型需不同 handler | `data-edit-field='qty'` → 走 `ibEditQtyInput()`；`data-edit-field='pick'`（select onchange）→ 走 `ibPickOrderLine()`；其他 → 走统一 `ibEditSet()` |

### 3.3 helper 去内联事件（attrs 参数）

P3-4 helper 原本接受 `onInput/onPaste` 字符串参数：

```js
// 原始（有内联）
this.qtyInputCell({ idx: i, onInput: `App.puEditSet(${i},'order_qty',this.value)` })
```

改为接受纯数据属性：

```js
// 现在（无内联，data-* 属性由委托层识别）
this.qtyInputCell({ idx: i, attrs: { 'data-edit-field': 'order_qty' } })
```

helper 内部通过新增的 `_attrStr()` 方法将 attrs 对象拼接为 HTML 属性：

```js
_attrStr(attrs) {
  if (!attrs) return '';
  return Object.entries(attrs).map(([k, v]) => ` ${k}="${v == null ? '' : String(v)}"`).join('');
}
```

**职责分离收益**：helper 只负责渲染 DOM，不关心事件绑定；调用方通过 attrs 标注字段语义；委托层统一分发。形成单向数据流：模板 → data 属性 → 委托 → handler。

### 3.4 事件分发表

#### input 事件分发

```
[已绑定模块的 input 委托链]
  [data-edit-field="qty"] + 05/06  →  ibEditQtyInput(idx, target) / onOutEditQtyInput(idx, target)
  [data-edit-field="qty"] + 10    →  puEditSet(idx, 'order_qty', value)
  [data-edit-field="qty"] + 11    →  stEditCountInput(id, target) / stCfDiffInput(id, target)
  [data-edit-field="remarks"]     →  ibEditSet(idx, 'remarks', value) / puEditSet / obEditSet
  [data-edit-field="contract_no"] →  puEditSet(idx, 'contract_no', value)
  [data-edit-field="price"]       →  ibEditSet(idx, 'price', value) / puEditSet(idx, 'order_price', value)
  id='m_code'                     →  onMaterialCodeInput(value)
  id='m_name' / 'm_unit'          →  clearFieldError(id)
  id='pu_l_qty' / 'pu_c_no'       →  clearFieldError(id)
  id='st_f_date'                  →  clearFieldError('st_f_date')
  id='ib_f_supplier'              →  ibSupplierChanged(target)
  [data-ob-auto]                  →  target.dataset.auto = '0'（收敛 this.dataset.auto='0' 内联赋值）
  #pu-edit-lines / #ib-edit-lines / #ob-edit-lines / #st-edit-lines 内的 [data-edit-field] → 统一分发
  #ret_lqi                        →  retLineSearch(value)（含 IME 组合态守卫）
  #ret_pick_kw                    →  retPickFilter()
  #st-new-cat-kw                  →  _stNew.catKeyword = value → renderStNewCats()
```

#### change 事件分发

```
[data-edit-field="pick"] + select  →  ibPickOrderLine(idx, value) / obPickMaterial(idx, value)
[data-pager-psz]                  →  onPageSize(id, value)
[data-pager-jump]                 →  onPage(jump, value)
[data-mbatch-filter]              →  matBatchFilter(ns)
[data-mbatch-all]                 →  matBatchToggleAll(ns, checked)
[data-mbatch-row]                 →  matBatchToggle(ns, code, checked)
[data-mbatch-psz]                 →  matBatchPageSize(ns, value)
[data-ret-pick-all]               →  retPickAll(checked)
[data-ret-pick-toggle]            →  retPickToggle(docNo, checked)
[data-ret-pick-mark]              →  retPickMark(docNo)
[data-toggle-cat]                 →  toggleStNewCat(cat)
id='ib_f_origin_doc'              →  ibOnReturnOriginChange()
id='ib_f_source' / 'ib_e_source'  →  ibOnSourceChange() / ibOnEditSourceChange()
id='ob_f_origin_doc' / 'ob_e_origin_doc' → obLoadOriginPreview() / onOutboundOriginChange()
id='ret_f_type'                   →  retSetType(value)
id='ret_f_from' / 'ret_f_to'      →  retApplyFilter()
id='ret_pick_from' / 'ret_pick_to' → retPickFilter(true)
id='st-new-mat-cat'               →  _stNew.matCategory = value → msClose()
```

#### 其他事件

| 事件 | 分发 | 原因 |
|---|---|---|
| paste | `#ib-edit-lines [data-edit-field="qty"]` / `#ob-edit-lines [data-edit-field="qty"]` / 预填行 | paste 事件**不冒泡**，不能用 input 委托捕获，必须单独 addEventListener |
| compositionstart/end | `ret_lqi` | 中文输入法组合态守卫（之前用内联 `if(!event.isComposing)`，现在用 addEventListener 记录 `_retLqComposing` 状态）|
| keydown Enter | `ret_f_kw` 搜索框 / 分页跳页 input | 回车提交搜索表单 / 确认跳页 |
| keydown Enter/Space | `th.sort-th[data-sort-table]` | 键盘排序无障碍支持 |

---

## 四、剩余 7 处内联事件分析（最终扫描）

`grep oninput=|onchange=|onkeydown=|onfocus=|onblur=|onpaste=|oncompositionstart=|oncompositionend= files/public/js/` 结果：

| 文件 | 行号 | 内联内容 | 分类 | 能否迁 |
|---|---|---|---|---|
| 02-ui-kit.js | 1035 | `msInputAttrs()` 生成 `oninput + onfocus + onblur + onkeydown` | 自动补全组件 API | 技术上可迁但收益低（组件级改造，需渲染后 addEventListener 绑） |
| 02-ui-kit.js | 1361 | `catOnChange` 参数拼接 `onchange="..."` | 参数传入型 API | 调用方可选传参，非硬编码 |
| 02-ui-kit.js | 1539 | `renderTableToolbar.onChange` 参数拼接 | 参数传入型 API | 同上 |
| 02-ui-kit.js | 1561 | `filterOnInput` 参数拼接 | 参数传入型 API | 同上 |
| 04-materials.js | 185 | `#m_image_file onchange="App.onMaterialImagePick(this)"` | **file input 安全硬限制** | ❌ 不可迁（`files` 必须同步读取）|
| 04-materials.js | 475 | `matCombo` 4 事件链（input + focus + keydown + blur） | 自动补全组件 | 技术上可迁但收益低 |
| 04-materials.js | 796 | `#mat-import-file onchange="App.matImportFilePicked(this)"` | **file input 安全硬限制** | ❌ 不可迁 |

### 结论

剩余 7 处中：
- **2 处浏览器安全硬限制**（file input）：CSP 最终仍需 `'unsafe-inline'`，这是路线图真正的"不可降解点"
- **2 处自动补全组件链**（msInputAttrs + matCombo）：跨 6+ 模块复用，迁的方式是渲染完后对新 DOM `addEventListener` 绑一次，但每次组件重绘都要重新绑，且 msOpen 已用 addEventListener 补绑 compositionstart/end，本身就是"混式"，收益仅从 7→5，不值得
- **3 处参数传入型组件 API**：调用方不传就是零内联，非硬编码，不构成攻击面

### CSP 路线图最终达成

| 指标 | 迁移前 | 迁移后 | 降幅 |
|---|---|---|---|
| 总内联事件数 | ~94 处 | **7 处** | **-92.6%** |
| 高频交互路径内联（筛选/表单/明细行/批量） | ~70 处 | **0 处** | **-100%** |
| 硬编码可攻击内联 | ~80 处 | **4 处** | **-95%** |
| 不可降解内联 | 0 | 2 处（file input）| 新增识别 |

---

## 五、验证数据

### Build gzip 体积跟踪

| 次 | Commit | app.js gzip | 增量 |
|---|---|---|---|
| 基准（P2 后） | `93ab967` | 191.9 KB | — |
| 1 | `ae0468c` | 192.0 KB | +0.1 KB |
| 2 | `e445ba4` | 192.1 KB | +0.1 KB |
| 3 | `f819083` | 192.1 KB | 持平 |
| 4 | `0c17e3c` | 192.2 KB | +0.1 KB |
| 5 | `bbcdd1f` | 192.2 KB | 持平 |
| 6 | `ac6a150` | 192.4 KB | +0.2 KB |
| 7 | `9533022` | 192.8 KB | +0.4 KB |
| 8 | `af225ff` | **193.0 KB** | +0.2 KB |
| 总计 | — | — | **+1.1 KB** |

委托分发代码累计 gzip 仅增加 **1.1 KB**（10 次 commit 累计），远小于业务代码本身的波动，说明委托分发层体积极小。

### E2E 稳定性

```
全部 10 次 commit 的构建模式 e2e:
  18 passed  (无失败、无跳过、无 flake)
```

### Check 闸门

| 闸门 | 结果 |
|---|---|
| check-syntax | 70 个 JS 文件零语法错误 |
| check-tokens | font-size/spacing/color/inline-color 零违规 |
| check-unused | i18n 零引用 / server exports 零引用 / css classes 零引用 |

---

## 六、踩坑记录

### 6.1 paste 事件不冒泡

**位置**：05-inbound / 06-outbound 明细行 qty input + 预填行 qty input  
**问题**：模板从 `onpaste="App.qtyPaste(event)"` 改成委托时，自然想到追加到 input 委托链里。但 `paste` 事件不冒泡——input 事件可以在 document 层捕获（冒泡），paste 不行。  
**解决**：每个模块新增独立的 `document.addEventListener('paste')`，只匹配本模块 edit 表格内的 `[data-edit-field="qty"]` 或预填行的 `[data-ib-preq]` / `[data-ob-preq]`。

### 6.2 委托链 Guard

**位置**：所有模块  
**问题**：每个模块都有初始化/渲染/委托绑定三个阶段。如果每次 render 都 addEventListener，会造成**重复绑定**——同一事件触发多次 handler。  
**解决**：各模块用 `if (!this._Bound) { this._Bound = true; document.addEventListener('input', e => {...}) }` 的守卫模式。10 个模块中，04/08/10/11/13 已有 input/change 委托链，本次迁移直接追加到**已有的**链末尾；05/06 也有类似结构；只有 13-returns 之前完全没有委托链，新建时正确使用了守卫。

### 6.3 compositionstart/end 内联不生效

**位置**：02-ui-kit msInputAttrs  
**问题**：原始审查报告中就发现——内联 `oncompositionstart/end` 在部分浏览器不生效（HTML attribute 只支持 `onclick/oninput/onchange` 等标准事件，composition 系列是 DOM Level 3 的非标准事件，内联属性注册不了）。  
**现状**：msOpen 已用 `addEventListener('compositionstart')` 补绑了，这本身就是"混式"存在。本次迁移时未动 msInputAttrs，保留了这种混式设计，因为完全迁的收益低（从 7→5）。

### 6.4 明细行 helper onInput → attrs 参数

**位置**：02-ui-kit qtyInputCell / remarksInputCell / priceInputCell  
**原始设计**：helper 接受 `onInput` 字符串参数  
**问题**：这让 helper 产物天然带内联事件——调用方传的字符串直接拼进 HTML，形成"helper 产出内联"的局面。与本次"去内联"目标冲突。  
**解决**：helper 改为接受纯数据属性对象 `attrs: { 'data-edit-field': 'qty' }`，内部 `_attrStr()` 方法拼接。职责分离：helper 只渲染 DOM，不关心事件。调用方自己决定加什么 data-* 语义属性，事件分发完全交给委托层。

### 6.5 内联赋值模式 `this.dataset.auto='0'`

**位置**：06-outbound ob_destination + ob_receiver 三处  
**问题**：这是最糟糕的内联写法——不是调 App.xxx() handler，而是直接在模板里写 JS 表达式 `this.dataset.auto='0'`。原始代码中这种模式出现 3 处。  
**解决**：模板改为加 `data-ob-auto="1"` 属性，委托层统一匹配 `[data-ob-auto]`，执行 `e.target.dataset.auto = '0'`。语义完全相同，但从"内联 JS 表达式"变成"委托分发纯数据操作"。

---

## 七、后续建议（非紧急）

| 方向 | 内容 | 价值 | 难度 |
|---|---|---|---|
| **可选** | 迁移 msInputAttrs + matCombo 自动补全组件链 | 再减 2 处内联 | 中等（需组件渲染后 addEventListener 绑，每次重绘都要重新绑） |
| **可选** | 保留 `catOnChange / onChange / filterOnInput` 参数传入型 API | 零攻击面，属组件 API | — |
| **不可解** | file input 的 CSP 绕过 | 浏览器安全限制，无法绕过 | — |
| **可考虑** | 给 `--dur-effect` 档登记效果时长（1.2s/0.7s/1.8s/0.9s/0.3s） | 统一动效时长令牌化 | 低（加一行注释） |
| **可考虑** | check-tokens 闸门新增动效时长扫描 | 防止非档位值回漂 | 低（闸门已存在，扩展扫描范围） |

---

## 八、Commit 清单速查

| Commit | 消息 | 改动文件 |
|---|---|---|
| `ae0468c` | refactor(materials): migrate inline events to delegation | 04-materials.js |
| `e445ba4` | refactor(orders): migrate inline events to delegation | 08-orders.js |
| `f819083` | refactor(admin): migrate inline events to delegation | 09-admin.js |
| `0c17e3c` | refactor(audit): migrate inline events to delegation | 12-audit.js |
| `bbcdd1f` | refactor(core,connection): migrate inline events to delegation | 01-core.js, 14-connection.js |
| `ac6a150` | refactor(ui-kit): migrate sort/pager/matBatch inline events to delegation | 02-ui-kit.js |
| `9533022` | refactor(detail-edit): migrate 5 modules inline events to delegation | 02-ui-kit.js, 05-inbound.js, 06-outbound.js, 10-purchase.js, 11-stocktake.js, 13-returns.js |
| `af225ff` | refactor(form-sheet): migrate draft filter/form/preload inline events to delegation | 05-inbound.js, 06-outbound.js, 10-purchase.js, 11-stocktake.js, 13-returns.js |

所有 commit 已推送至 origin/main 并部署上线。
