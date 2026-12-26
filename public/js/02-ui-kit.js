/**
 * 通用 UI 组件 —— 表格排序、分页、表单校验、空状态、筛选、状态徽章、模态框
 */
Object.assign(App, {
  // ========== 数量输入：界面一律正数，符号由后端推导 ==========
  // 去掉各种减号/负号与非数字字符（覆盖手动输入和粘贴）
  qtySanitize(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[−–—]/g, '-')
      .replace(/[^\d.\-]/g, '')
      .replace(/-/g, '');
  },

  qtyInput(el) {
    if (!el) return '';
    const clean = this.qtySanitize(el.value);
    if (clean !== el.value) el.value = clean;
    return clean;
  },

  // 粘贴时先清洗再写入，避免 type=number 直接吞掉带负号的文本
  qtyPaste(ev) {
    const data = ev.clipboardData || window.clipboardData;
    const txt = data ? data.getData('text') : '';
    ev.preventDefault();
    const el = ev.target;
    el.value = this.qtySanitize(txt);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },

  // 数量必须是纯正数：拒绝 0、负数、空值、多个小数点
  qtyIsValid(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^\d+(\.\d+)?$/.test(s)) return false;
    return Number(s) > 0;
  },

  // 单价允许 0，不能为负；空值由调用方按 0 处理
  priceIsValid(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (s === '') return true;
    return /^\d+(\.\d+)?$/.test(s);
  },

  // ========== 数量展示：绝对值 + 方向徽标 ==========
  // 存库符号只用于口径计算，界面一律展示绝对值，方向用 +/− 徽标表示
  qtyAbs(v) {
    const n = Number(v == null ? 0 : v);
    return Number.isFinite(n) ? Math.abs(n) : 0;
  },

  qtyDir(v) {
    const n = Number(v == null ? 0 : v);
    if (!Number.isFinite(n) || n === 0) return '';
    return n > 0 ? '+' : '−';
  },

  qtyDirBadge(v) {
    const dir = this.qtyDir(v);
    if (!dir) return '';
    const cls = dir === '+' ? 'badge-success' : 'badge-danger';
    const title = dir === '+' ? this.t('qty_dir_plus') : this.t('qty_dir_minus');
    return `<span class="badge ${cls}" title="${title}">${dir}</span>`;
  },

  // 表格单元格：绝对值 + 方向徽标
  qtyCell(v) {
    const dir = this.qtyDirBadge(v);
    return `${this.fmtQty(this.qtyAbs(v))}${dir ? ' ' + dir : ''}`;
  },

  // 数量 + 单位后缀：宽屏整表与窄栏统一走这里，保证单位只出现一次
  qtyWithUnit(v, unit) {
    const u = this.docEsc(unit);
    return `${this.fmtQty(v)}${u ? ' ' + u : ''}`;
  },

  // 纯文本数量 + 单位：打印 / CSV 用，不能带 HTML 徽标
  qtyUnitText(v, unit) {
    const u = unit == null ? '' : String(unit);
    return `${this.fmtQty(v)}${u ? ' ' + u : ''}`;
  },

  // 数量列名按单据类型取名：退货/退库不再借用入库、出库数量
  docQtyLabel(type) {
    const k = String(type || '');
    if (k === '采购退货' || k === '零星退货') return this.t('ret_qty_return');
    if (k === '领料退库') return this.t('ret_qty_stock');
    if (k === '采购入库' || k === '零星入库') return this.t('in_qty');
    if (k === '正常出库') return this.t('out_qty');
    return this.t('ret_qty');
  },

  // 成本依据徽标：当前均价 / 历史均价 / 无依据（空值不显示）
  costBasisBadge(v) {
    const key = String(v || '');
    if (!key) return '';
    if (key === 'CURRENT_AVG') return `<span class="badge badge-muted">${this.t('cost_basis_current')}</span>`;
    if (key === 'HISTORICAL_AVG') return `<span class="badge badge-warning">${this.t('cost_basis_historical')}</span>`;
    if (key === 'NO_BASIS') return `<span class="badge badge-no-basis" title="${this.t('cost_basis_none_tip')}">${this.t('cost_basis_none')}</span>`;
    return `<span class="badge badge-muted">${this.docEsc(key)}</span>`;
  },

  // ========== 只读/联动字段的空值占位 ==========
  // 空白只读框在用户眼里和「待填写」长得一样。给一个灰字占位，说明这是系统算出来的、
  // 只是现在还没有值；同时不把它做成可编辑，避免误触。
  roText(v) {
    const s = (v == null ? '' : String(v)).trim();
    return s ? this.docEsc(s) : `<span class="u-ro-empty">${this.docEsc(this.t('pu_no_content'))}</span>`;
  },
  roPlaceholder() {
    return ` placeholder="${this.docEsc(this.t('pu_no_content'))}"`;
  },

  // ========== 详情上一条 / 下一条 ==========
  // 复用列表里已经渲染出来的行，不额外请求、不记新状态。
  // 点击目标行即可：各模块的行点击委托（或 returns 的行内 onclick）会打开对应详情。
  docNavRows() {
    let sel = document.querySelector('tr.pu-row.sel[data-ra][data-id]');
    let rowSel = 'tr[data-ra][data-id]';
    // 查询中心单据卡：行是 .q-row[data-key] 且不带 sel 类，用当前卡片 key 定位
    if (!sel && this._qDocsCard && this._qDocsCard.key) {
      const key = String(this._qDocsCard.key);
      sel = document.querySelector(`#q_docs_scroll tr.q-row[data-key="${CSS.escape(key)}"]`);
      rowSel = 'tr.q-row[data-key]';
    }
    if (!sel) return { sel: null, rows: [], i: -1 };
    const box = sel.closest('.pu-list') || sel.closest('.data-scroll') || document;
    const rows = Array.from(box.querySelectorAll(rowSel));
    return { sel, rows, i: rows.indexOf(sel) };
  },
  docNavHtml() {
    const { rows, i } = this.docNavRows();
    if (i < 0 || !rows.length) return '';
    const btn = (d, key, sym, off) =>
      `<button type="button" class="pu-docnav-btn" data-docnav="${d}" title="${this.docEsc(this.t(key))}" aria-label="${this.docEsc(this.t(key))}"${off ? ' disabled' : ''}>${sym}</button>`;
    return `<div class="pu-docnav" role="group" aria-label="${this.docEsc(this.t('pu_doc_nav'))}">` +
      btn(-1, 'pu_prev_doc', '‹', i === 0) +
      `<span class="pu-docnav-pos">${i + 1}/${rows.length}</span>` +
      btn(1, 'pu_next_doc', '›', i === rows.length - 1) + `</div>`;
  },
  docNavGo(delta) {
    const { rows, i } = this.docNavRows();
    if (i < 0) return;
    const target = rows[i + delta];
    if (!target) return;
    if (target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
    target.click();
  },
  initDocNav() {
    if (this._docNavReady) return;
    this._docNavReady = true;
    document.addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-docnav]') : null;
      if (!btn || btn.disabled) return;
      e.preventDefault(); e.stopPropagation();
      this.docNavGo(Number(btn.dataset.docnav));
    });
    // ←/→ 与列表行导航已有的 ↑/↓ 互补；输入框里不劫持
    document.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (!document.querySelector('.pu-insp:not([hidden])')) return;
      const t = e.target;
      if (t && t.matches && t.matches('input,textarea,select,[contenteditable="true"]')) return;
      e.preventDefault();
      this.docNavGo(e.key === 'ArrowLeft' ? -1 : 1);
    });
  },

  // ========== 表格排序 ==========
  // 全站统一每页条数档位（无「全部」选项，避免单次拉全量拖垮页面）
  PAGE_SIZES: [10, 15, 20, 50, 100, 200, 500],

  // tableState 存储各页面的排序/分页状态: { key: { sortKey, sortDir, page, pageSize } }
  tableStates: {},

  getTableState(tableId) {
    if (!this.tableStates[tableId]) {
      this.tableStates[tableId] = { sortKey: '', sortDir: 'asc', page: 1, pageSize: 15 };
    }
    // 统一每页条数白名单：非法值或历史残留的 0（旧的「全部」）回落到 15
    if (!this.PAGE_SIZES.includes(this.tableStates[tableId].pageSize)) {
      this.tableStates[tableId].pageSize = 15;
    }
    return this.tableStates[tableId];
  },

  // 详情卡明细表：默认每页 10 行（≤10 全量、>10 分页），用户在下拉里改过就按用户的
  // total 传总行数时顺带夹住越界页码（换单据/换文档后页码可能超出新数据范围）
  detailTableState(tableId, total) {
    const st = this.getTableState(tableId);
    if (!st.detailInit) { st.detailInit = true; st.pageSize = 10; }
    if (total != null) {
      const pages = Math.max(1, Math.ceil(total / st.pageSize));
      if (st.page > pages) st.page = pages;
      if (st.page < 1) st.page = 1;
    }
    return st;
  },

  sortData(data, key, dir) {
    if (!key) return data;
    const sorted = [...data].sort((a, b) => {
      let va = a[key], vb = b[key];
      // 数字比较
      if (typeof va === 'number' && typeof vb === 'number') return dir === 'asc' ? va - vb : vb - va;
      // 单号比较：带 -Rn 修订后缀时按数字段比较，保证 -R2 排在 -R10 之前
      if (typeof va === 'string' && typeof vb === 'string' && (/-R\d+$/.test(va) || /-R\d+$/.test(vb))) {
        const c = this.compareDocNoText(va, vb);
        return dir === 'asc' ? c : -c;
      }
      // 尝试数字字符串比较
      const na = parseFloat(va), nb = parseFloat(vb);
      if (!isNaN(na) && !isNaN(nb) && String(va).match(/^[\d.]+$/) && String(vb).match(/^[\d.]+$/)) return dir === 'asc' ? na - nb : nb - na;
      // 日期比较
      if (typeof va === 'string' && typeof vb === 'string' && /^\d{4}-\d{2}-\d{2}/.test(va) && /^\d{4}-\d{2}-\d{2}/.test(vb)) return dir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
      // 字符串比较
      va = (va == null ? '' : String(va)).toLowerCase();
      vb = (vb == null ? '' : String(vb)).toLowerCase();
      return dir === 'asc' ? va.localeCompare(vb) : vb.localeCompare(va);
    });
    return sorted;
  },

  // 单号比较：{主单号, -Rn 修订号}，无后缀的修订号按 0 处理
  compareDocNoText(a, b) {
    const split = v => {
      const s = String(v == null ? '' : v);
      const m = s.match(/^(.*)-R(\d+)$/);
      return m ? { base: m[1], rev: Number(m[2]) } : { base: s, rev: 0 };
    };
    const pa = split(a), pb = split(b);
    const c = pa.base.localeCompare(pb.base);
    return c !== 0 ? c : pa.rev - pb.rev;
  },

  // 修订徽标：单号带 -Rn 后缀时显示「修订 n / Revision n」
  docRevisionBadge(docNo) {
    const m = String(docNo == null ? '' : docNo).match(/-R(\d+)$/);
    if (!m) return '';
    return `<span class="badge badge-info">${this.t('doc_revision', { n: Number(m[1]) })}</span>`;
  },

  // ========== 单据详情卡骨架（所有业务模块共用，避免 5 份手写结构漂移） ==========
  // 生成 <aside class="pu-insp"> 的 innerHTML；aside 的 hidden/open/wide 态由调用方控制。
  // 设计：模块只负责准备"数据 + 已转义 HTML 片段"，shell 负责统一结构。
  //
  // a11y 取舍：aside 调用方统一加 aria-label，不加 role="dialog" ——
  //   ≥1600px 并排档下抽屉常驻页面流内、不具模态语义；
  //   1025–1599px 覆盖式虽像抽屉但无独立焦点归还策略（焦点回归列表），与对话框交互模式不同。
  //
  // cfg = {
  //   bodyPrefix           string  返回列表按钮 / 跨模块返回按钮 HTML（已含完整属性）
  //   headTypeLabel        string  类型 + 小徽标（HTML 已转义）
  //   headDocNo            string  单号（已转义）
  //   revisionBadgeHtml    string  docRevisionBadge() 输出，或 ''
  //   statusBadgeHtml      string  docStatusBadge() 输出
  //   navHtml              string  docNavHtml() 输出
  //   wideOn               boolean 是否 wide
  //   toggleWideIcon       string  icon name（maximize / restore），默认自动推断
  //   toggleWideAttr       string  放大按钮属性串（如 'onclick="App.retToggleWide()"' 或 'data-ib="wide"'）
  //   closeAttr            string  关闭按钮属性串
  //   metaRows             [[label, value], ...] 或 [[label, value, extraAttr], ...]
  //                         · value 空/null/undefined → roText → 「–」
  //                         · extraAttr 直接拼入 <div>：如 `id="ib_d_supplier" data-ib-field="supplier"`
  //   bannerHtml           string  voided 条 + 更正链 banners（已转义）
  //   tabs                 [[key, label, count], ...]
  //   activeTab            string  当前激活的 tab key
  //   tabOnClick           string  tab 的 onclick 前缀（如 'App.retSetDt('），shell 生成 `onclick="${prefix}'${key}')"`
  //   tabAction            string  第二种模式：tab 的 data-xxx 值（如 'dt'），配合 tabDataPrefix 生成 data 属性
  //   tabDataPrefix        string  tab 的 data 属性前缀（如 'ib' → 生成 `data-ib="dt" data-id="${key}"`）
  //   panelId              string  pu-dpanel 的 id
  //   footHtml             string  底部操作条按钮拼接
  // }
  docInspShell(cfg) {
    const c = cfg || {};
    const ro = (v) => (v == null || v === '') ? this.roText(v) : this.docEsc(String(v));
    // metaRows: 支持 [label, value] 或 [label, value, extraAttr]
    const meta = (c.metaRows || []).map(row => {
      const [k, v, extra] = row;
      const attr = extra ? ` ${extra}` : '';
      return `<div${attr}><dt>${this.docEsc(String(k))}</dt><dd>${ro(v)}</dd></div>`;
    }).join('');
    const tabs = (c.tabs || []).map(([k, label, n]) => {
      const attrs = [];
      if (c.tabOnClick) attrs.push(`data-tab-onset="true" data-tab-key="${this.docEsc(k)}" data-tab-onclick-prefix="${this.docEsc(String(c.tabOnClick))}"`);
      if (c.tabDataAttr) attrs.push(`${c.tabDataAttr}="${c.tabDataAttr}-${k}"`);
      if (c.tabDataPrefix && c.tabAction) {
        attrs.push(`data-${c.tabDataPrefix}="${c.tabAction}" data-id="${this.docEsc(k)}"`);
      }
      return `<button type="button" class="pu-dtab" role="tab" aria-selected="${c.activeTab === k}" ${attrs.join(' ')}>${label} ${n}</button>`;
    }).join('');
    // 通用单据详情卡骨架（入库/出库/采购/退货等业务模块共用）。
    // 查询中心 stock.js.qInsShell 有意分叉：含返回按钮/嵌套单据结构，参数形状独立，不复用此处。
    return `
      <div class="pu-insp-body">
      ${c.bodyPrefix || ''}
      <div class="pu-insp-head">
        <div>
          <small>${c.headTypeLabel || ''}</small>
          <h2>${c.headDocNo || ''} ${c.revisionBadgeHtml || ''}</h2>
          <span class="pu-badge">${c.statusBadgeHtml || ''}</span>
        </div>
        <div>
          ${c.navHtml || ''}
          <button type="button" class="btn btn-outline btn-sm" aria-pressed="${!!c.wideOn}" title="${c.wideOn ? this.t('pu_collapse') : this.t('pu_expand')}" ${c.toggleWideAttr || ''}>${this.icon(c.wideOn ? (c.toggleWideIcon || 'restore') : (c.toggleWideIcon || 'maximize'), 'icon--tool')}</button>
          <button type="button" class="btn btn-outline btn-sm" title="${this.t('pu_close_detail')}" aria-label="${this.t('pu_close_detail')}" ${c.closeAttr || ''}>${this.icon('close', 'icon--tool')}</button>
        </div>
      </div>
      <dl class="pu-insp-meta">${meta}</dl>
      ${c.bannerHtml || ''}
      ${tabs ? `<div class="pu-dtabs" role="tablist">${tabs}</div>` : ''}
      <div class="pu-dpanel" id="${c.panelId || ''}"></div>
      </div>
      ${c.footHtml ? `<div class="pu-insp-foot" role="toolbar" aria-label="${this.t('doc_actions_bar')}">${c.footHtml}</div>` : ''}`;
  },

  // 单据号单元格：主单号为主视觉，关联单号压成紧凑角标（title 保留完整单号），
  // 避免「主单号 + 修订徽标 + 多行关联单号」堆叠造成的层级混乱，也不会把行高撑开。
  // 三类关联各有角标：来源单 ←、更正自 ↢、被更正为 ↣。
  // 角标带短标签（原单/源自/已更正）：纯箭头符号无法自解释，必须靠 title 才能读懂。
  // dataAttrs/openAction 由调用方提供（如 'data-ib="open"'），行为与原先一致。
  docNoCellHtml(row, dataAttrs) {
    const no = this.docEsc(row.doc_no || '');
    const links = [];
    if (row.ref_no) links.push({ mark: '←', text: this.t('docno_rel_source'), label: this.t('ret_source_doc'), no: row.ref_no });
    if (row.corrects_doc_no) links.push({ mark: '↢', text: this.t('docno_rel_from'), label: this.t('ibd_corr_from'), no: row.corrects_doc_no });
    if (row.corrected_by_doc_no) links.push({ mark: '↣', text: this.t('docno_rel_to'), label: this.t('ibd_corr_to'), no: row.corrected_by_doc_no });
    let sub = '';
    if (links.length) {
      // 列表里只留「箭头 + 短标签」角标，完整单号放 title；
      // 横向排布不额外占行高，详情页仍展示完整关联链
      const chips = links.map(l => {
        const full = this.docEsc(String(l.no || ''));
        return `<span class="docno-rel" title="${this.docEsc(l.label)} ${full}" aria-label="${this.docEsc(l.label)} ${full}">${l.mark}<b>${this.docEsc(l.text)}</b></span>`;
      }).join('');
      sub = `<span class="docno-rels">${chips}</span>`;
    }
    return `<span class="docno-cell"><button type="button" class="pu-lk" ${dataAttrs} data-id="${no}">${no}</button>${this.docRevisionBadge(row.doc_no)}${sub}</span>`;
  },

  // 徽标基元：统一 <span class="badge ..."> 结构，调用方只传类名与已转义/已国际化的标签
  badgeHtml(cls, label) { return `<span class="badge ${cls}">${label}</span>`; },

  // 单据状态徽标：kind 决定「状态 → i18n 键」映射，各模块原有映射与兜底规则保持不变
  // kind: ibd 入库 / obd 出库 / pu_order 采购单 / pu_contract 合同 / st 盘点 / ret 退货
  docStatusBadge(kind, status) {
    if (kind === 'pu_contract') {
      const active = !status || status === 'active';
      return this.badgeHtml(`badge-${active ? 'success' : 'muted'}`, `<span aria-hidden="true">${active ? '●' : '■'}</span>&nbsp;${active ? this.t('pu_status_active') : this.t('pu_status_closed_c')}`);
    }
    const maps = {
      ibd: { draft: 'ibd_status_draft', posted: 'ibd_status_posted', voided: 'ibd_status_voided' },
      obd: { draft: 'obd_status_draft', posted: 'obd_status_posted', voided: 'ibd_status_voided' },
      pu_order: { draft: 'pu_status_draft', posted: 'pu_status_posted', cancelled: 'pu_status_cancelled' },
      st: { draft: 'st_status_draft', confirmed: 'st_status_confirmed' },
      ret: { draft: 'ibd_status_draft', posted: 'ibd_status_posted', voided: 'ibd_status_voided' },
    };
    const label = (maps[kind] || {})[status];
    const cls = this.docStatusMeta(status).cls;
    if (label) return this.badgeHtml(cls, this.t(label));
    // 未映射状态：采购单沿用「已确认」，其余按原文显示
    return this.badgeHtml(cls, kind === 'pu_order' ? this.t('pu_status_posted') : this.docEsc(status));
  },

  // ========== 明细行单元格渲染 helper（避免 5 份手写结构漂移） ==========
  // 各模块 xxxEditRowHtml 允许业务差异（列形不同、锁料逻辑不同），
  // 但「数量单位合列、备注输入、移除按钮、行内错误提示、单价输入」这些通用单元格模式收敛于此。
  //
  // ⚠️ 2026-12 P3-1：helper 不再接受 onInput/onPaste 内联事件字符串，
  // 调用方通过 opts.attrs / 第三参数 attrs 传 data-* 属性（如 { 'data-edit-field': 'order_qty' }），
  // 事件分发由各模块 document.addEventListener 委托处理。

  _attrStr(attrs) {
    if (!attrs) return '';
    return Object.entries(attrs).map(([k, v]) => ` ${k}="${v == null ? '' : String(v)}"`).join('');
  },

  // 数量 input + 单位合列（pu-qty-wrap > input + pu-qty-unit）
  // opts: { idx, cls, value, step, min, max, unit, attrs }
  qtyInputCell(opts) {
    const o = opts || {};
    const val = (o.value == null || o.value === '') ? '' : String(o.value);
    return `<div class="pu-qty-wrap"><input type="number"${o.cls ? ` class="${o.cls}"` : ''} data-idx="${o.idx}"${o.step != null ? ` step="${o.step}"` : ''}${o.min != null ? ` min="${o.min}"` : ''}${o.max != null ? ` max="${o.max}"` : ''} value="${val}"${this._attrStr(o.attrs)}>${o.unit ? `<span class="pu-qty-unit">${this.docEsc(o.unit)}</span>` : ''}</div>`;
  },

  // 行内错误提示占位（放在单元格末尾，绝对定位显示）
  lineErrorTip(group, idx) {
    return `<div class="line-error-tip" data-${group}-tip="${idx}"></div>`;
  },

  // 备注 input（第三参数传 attrs 对象）
  remarksInputCell(idx, value, attrs) {
    return `<input data-idx="${idx}" value="${this.docEsc(value || '')}"${this._attrStr(attrs)}>`;
  },

  // 单价 input（opts.attrs 传 data-* 属性）
  priceInputCell(opts) {
    const o = opts || {};
    return `<input type="number"${o.cls ? ` class="${o.cls}"` : ''}${o.step != null ? ` step="${o.step}"` : ' step="0.01"'}${o.min != null ? ` min="${o.min}"` : ''} value="${o.value != null ? o.value : ''}"${this._attrStr(o.attrs)}>`;
  },

  // 移除行按钮（走 data-act 委托）
  removeRowBtn(act, idx, label) {
    return `<button type="button" class="pu-edit-del" data-act="${act}" data-row="${idx}">${label || this.t('in_remove_row')}</button>`;
  },

  // ========== 列显隐（偏好存浏览器本地，按「表 ID + 页签」隔离） ==========
  // 存储结构：localStorage.wms_column_pref = { 'inbound': ['remarks'], 'purchase:orders': [...] }
  // 只记「被隐藏的 key」：以后新增列默认显示；权限不允许的列（c[4]===false）永不出现在菜单里。
  COL_PREF_KEY: 'wms_column_pref',

  columnPrefHidden(key) {
    if (this._colMemPref && Object.prototype.hasOwnProperty.call(this._colMemPref, key)) return this._colMemPref[key];
    try {
      const all = JSON.parse(localStorage.getItem(this.COL_PREF_KEY) || '{}');
      return Array.isArray(all[key]) ? all[key].filter(k => typeof k === 'string') : [];
    } catch (_) { return []; }
  },

  columnPrefWrite(key, hidden) {
    try {
      const all = JSON.parse(localStorage.getItem(this.COL_PREF_KEY) || '{}');
      if (hidden.length) all[key] = hidden; else delete all[key];
      localStorage.setItem(this.COL_PREF_KEY, JSON.stringify(all));
    } catch (_) {
      // 隐私模式等 storage 不可用时退化成内存偏好，本次会话内仍然有效
      this._colMemPref = this._colMemPref || {};
      if (hidden.length) this._colMemPref[key] = hidden; else delete this._colMemPref[key];
    }
  },

  // cols 元素约定：[key, labelhtml, renderFn, align, visible?]
  // visible===false 表示当前用户无权查看（金额列等），不参与显隐切换
  visibleCols(key, cols) {
    const allowed = (cols || []).filter(c => c && c[4] !== false);
    const hidden = new Set(this.columnPrefHidden(key));
    const shown = allowed.filter(c => !hidden.has(c[0]));
    // 全隐藏时退回全部：避免出现没有数据列的空表
    return shown.length ? shown : allowed;
  },

  // 列显隐是非默认状态时给按钮一个浅主色底：和简道云「列/排序图标生效时亮起」一致，
  // 让用户回头能看出"我改过列"，而不是只靠打开菜单才知道。
  syncColumnBtn(key) {
    const btn = document.querySelector(`[data-col-toggle][data-col-key="${CSS.escape(String(key))}"]`);
    if (btn) btn.classList.toggle('is-active', this.columnPrefHidden(key).length > 0);
  },

  mountColumnPicker(ns, key, cols) {
    const filterBox = document.getElementById(`${ns}-filters`);
    if (!filterBox || !key) return;
    this._colPickerKeys = this._colPickerKeys || {};
    this._colPickerKeys[ns] = key;
    // 「列」按钮放在筛选行的小按钮组里，和「清除筛选 / 紧凑」同尺寸、同基线；
    // 与它们成组换行，不会像单独挂一个按钮那样跳到孤零零的第二行。
    // 筛选区每次刷新都会重写 innerHTML，所以这里每次重新挂载或复用按钮。
    let group = filterBox.querySelector(':scope > .pu-filter-actions');
    if (!group) {
      group = document.createElement('span');
      group.className = 'pu-filter-actions';
      filterBox.appendChild(group);
    }
    let btn = group.querySelector(':scope > [data-col-toggle]');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-outline btn-sm pu-col-btn';
      btn.setAttribute('data-col-toggle', '1');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      btn.title = this.t('col_title');
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="10" cy="18" r="2" fill="currentColor" stroke="none"/></svg>'
        + `<span>${this.docEsc(this.t('col_btn'))}</span>`;
      group.appendChild(btn);
    }
    btn.dataset.colKey = key;
    this.syncColumnBtn(key);
    this._colPickerDefs = this._colPickerDefs || {};
    this._colPickerDefs[key] = cols || [];
    // 菜单打开时跟随列表刷新（切页签、语言切换、权限变化）
    if (this._colMenu && !this._colMenu.hidden && this._colMenu.dataset.colKey === key) this.renderColumnMenu();
  },

  // 筛选区重绘会清空 innerHTML，这里按命名空间重新挂回「列」按钮；未启用列显隐的页面为 no-op。
  remountColumnPicker(ns) {
    const key = this._colPickerKeys && this._colPickerKeys[ns];
    if (key) this.mountColumnPicker(ns, key, (this._colPickerDefs || {})[key] || []);
  },

  initColumnPicker() {
    if (this._colPickerReady) return;
    this._colPickerReady = true;
    document.addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      const btn = t.closest('[data-col-toggle]');
      if (btn) { e.preventDefault(); this.toggleColumnMenu(btn); return; }
      if (this._colMenu && !this._colMenu.hidden) {
        const item = t.closest('[data-col-item]');
        if (item && this._colMenu.contains(item)) {
          this.toggleColumn(this._colMenu.dataset.colKey, item.getAttribute('data-col-item'), item.checked);
          return;
        }
        if (t.closest('[data-col-reset]')) { e.preventDefault(); this.resetColumns(); return; }
        if (!this._colMenu.contains(t)) this.closeColumnMenu();
      }
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') this.closeColumnMenu(); });
    window.addEventListener('resize', () => this.closeColumnMenu());
  },

  toggleColumnMenu(btn) {
    const key = btn.dataset.colKey || '';
    if (this._colMenu && !this._colMenu.hidden && this._colMenu.dataset.colKey === key) {
      this.closeColumnMenu(); return;
    }
    this.closeColumnMenu();
    this._colAnchor = btn;
    document.body.insertAdjacentHTML('beforeend', `<div class="pu-col-menu" id="pu-col-menu" data-col-key="${this.docEsc(key)}" role="dialog" aria-label="${this.docEsc(this.t('col_title'))}"></div>`);
    this._colMenu = document.getElementById('pu-col-menu');
    btn.setAttribute('aria-expanded', 'true');
    this.renderColumnMenu();
  },

  renderColumnMenu() {
    if (!this._colMenu || !this._colAnchor) return;
    const key = this._colMenu.dataset.colKey;
    const cols = ((this._colPickerDefs || {})[key] || []).filter(c => c && c[4] !== false);
    const hidden = new Set(this.columnPrefHidden(key));
    this._colMenu.innerHTML = `<div class="pu-col-menu-h">${this.docEsc(this.t('col_title'))}</div>
      <div class="pu-col-menu-l">${cols.map(c =>
        `<label class="pu-col-menu-item"><input type="checkbox" data-col-item="${this.docEsc(c[0])}"${hidden.has(c[0]) ? '' : ' checked'}><span>${c[1]}</span></label>`
      ).join('')}</div>
      <div class="pu-col-menu-f"><button type="button" class="btn btn-outline btn-sm" data-col-reset="1">${this.docEsc(this.t('col_reset'))}</button></div>`;
    this.positionColumnMenu(this._colAnchor);
  },

  positionColumnMenu(btn) {
    if (!this._colMenu || !btn) return;
    const r = btn.getBoundingClientRect();
    const m = this._colMenu;
    const w = m.offsetWidth || 220;
    const h = m.offsetHeight || 240;
    let left = r.right - w;
    if (left < 8) left = 8;
    if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
    const below = window.innerHeight - r.bottom - 8;
    m.style.left = `${Math.round(left)}px`;
    m.style.top = `${Math.round(below >= h ? r.bottom + 6 : Math.max(8, r.top - h - 6))}px`;
  },

  toggleColumn(key, colKey, checked) {
    if (!key) return;
    const cols = ((this._colPickerDefs || {})[key] || []).filter(c => c && c[4] !== false);
    const hidden = new Set(this.columnPrefHidden(key));
    if (checked) hidden.delete(colKey); else hidden.add(colKey);
    if (!cols.length || cols.every(c => hidden.has(c[0]))) {
      this.toast(this.t('col_at_least_one'), 'error');
      this.renderColumnMenu();
      return;
    }
    this.columnPrefWrite(key, Array.from(hidden));
    this.syncColumnBtn(key);
    this.rerenderColumnTable(key);
    this.renderColumnMenu();
  },

  resetColumns() {
    const key = this._colMenu && this._colMenu.dataset.colKey;
    if (!key) return;
    this.columnPrefWrite(key, []);
    this.syncColumnBtn(key);
    this.closeColumnMenu();
    this.rerenderColumnTable(key);
  },

  rerenderColumnTable(key) {
    const tableId = String(key).split(':')[0];
    if (this._tableRenderers && this._tableRenderers[tableId]) this._tableRenderers[tableId]();
  },

  closeColumnMenu() {
    if (this._colMenu) { this._colMenu.remove(); this._colMenu = null; }
    if (this._colAnchor) { this._colAnchor.setAttribute('aria-expanded', 'false'); this._colAnchor = null; }
  },

  // 生成可排序的表头：align=true/'right' 数字列右对齐，'center' 状态/类型/操作列居中，
  // 其余（文本、日期时间）左对齐，与数据单元格保持同一套规则
  sortTh(label, key, tableId, align) {
    const st = this.getTableState(tableId);
    const active = st.sortKey === key;
    const cls = this.colAlignClass(align);
    const ariaSort = active ? (st.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    return `<th class="sort-th ${active ? 'active' : ''}${cls ? ' ' + cls : ''}" tabindex="0" aria-sort="${ariaSort}" data-sort-table="${this.docEsc(String(tableId))}" data-sort-key="${this.docEsc(String(key))}">${label}<span class="sort-arrow">${active ? (st.sortDir === 'asc' ? '▲' : '▼') : '⇅'}</span></th>`;
  },

  // 列对齐统一的唯一入口：数字→右，徽标/状态/操作→居中，文本与日期→左
  colAlignClass(align) {
    if (align === true || align === 'right') return 'text-right';
    if (align === 'center') return 'text-center';
    return '';
  },

  // 长文本列表单元格：宽度封顶、超出省略，title 悬停看全文；
  // 用于备注/品牌等容易被长内容撑宽、把表格顶出屏幕的列
  cellClip(text, maxPx) {
    const s = String(text == null ? '' : text);
    const esc = this.docEsc(s);
    return `<span class="cell-clip"${maxPx ? ` style="max-width:${maxPx}px"` : ''} title="${esc}">${esc}</span>`;
  },

  onSort(tableId, key) {
    const st = this.getTableState(tableId);
    if (st.sortKey === key) {
      st.sortDir = st.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      st.sortKey = key;
      st.sortDir = 'asc';
    }
    st.page = 1;
    // 触发页面重渲染
    if (this._tableRenderers && this._tableRenderers[tableId]) this._tableRenderers[tableId]();
  },

  onSortKey(e, tableId, key) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    this.onSort(tableId, key);
  },

  // 单据列表页的统一流水线：KPI → 可见行 → 排序 → 分页 → 表格 → 分页器。
  // 各模块只注入差异（命名空间、表 ID、KPI 定义/计数源、列渲染、分页汇总），
  // 流水线本身不再复制四份；kpiRows 必须保留各模块原来的调用顺序与数据源。
  // ========== 列表批量操作条 ==========
  // 勾选后浮在工具栏与 KPI 之间，未选时不占位；按钮事件统一走各模块的 [data-ns] 委托。
  batchBarHtml(ns, count, actions) {
    if (!count) return '';
    const btns = (actions || []).map(a =>
      `<button type="button" class="btn btn-sm ${a.cls || 'btn-outline'}" data-${ns}="${a.act}">${this.docEsc(a.label)}</button>`
    ).join('');
    return `<span class="pu-batch-count">${this.t('pu_batch_selected', { n: count })}</span>${btns}` +
      `<button type="button" class="btn btn-outline btn-sm" data-${ns}="batch-clear">${this.t('pu_batch_clear')}</button>`;
  },

  batchRender(ns, count, actions) {
    const box = document.getElementById(ns + '-batch');
    if (!box) return;
    box.hidden = !count;
    box.innerHTML = count ? this.batchBarHtml(ns, count, actions) : '';
  },

  // 批量勾选集合：按命名空间存放；各模块在换页/换筛选/切页签时调用 batchPicksClear
  batchPicks(ns) {
    if (!this._batchPicks) this._batchPicks = {};
    if (!this._batchPicks[ns]) this._batchPicks[ns] = new Set();
    return this._batchPicks[ns];
  },

  batchPicksClear(ns) {
    if (!this._batchPicks) this._batchPicks = {};
    this._batchPicks[ns] = new Set();
  },

  batchPickRows(ns, rows, key) {
    const picks = this.batchPicks(ns);
    const getKey = typeof key === 'function' ? key : row => row && row[key];
    return (rows || []).filter(row => picks.has(getKey(row)));
  },
  batchPickToggle(ns, key, on) {
    const picks = this.batchPicks(ns);
    if (on) picks.add(key); else picks.delete(key);
  },
  batchPickAll(ns, rows, key, on) {
    const getKey = typeof key === 'function' ? key : row => row && row[key];
    const picks = this.batchPicks(ns);
    (rows || []).forEach(row => { const value = getKey(row); if (on) picks.add(value); else picks.delete(value); });
  },

  // 批量失败明细：逐单列出失败原因，避免只报「失败 N 张」查不到是哪张
  batchFailHtml(errors) {
    const rows = (errors || []).map(e =>
      `<tr><td class="u-nowrap">${this.docEsc(e.no)}</td><td>${this.docEsc(e.msg)}</td></tr>`).join('');
    return `<div class="table-wrap"><table><thead><tr><th>${this.t('pu_batch_fail_doc')}</th><th>${this.t('pu_batch_fail_reason')}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  },

  renderList(cfg) {
    const { ns, tableId, state, kpiDefs, kpiRows, visibleRows, hasFilter,
      listTable, renderPager, kpiExtraClass, pagerId, serverPaged, kpiCounts,
      columnKey, columnCols } = cfg;
    const s = state();
    // 被挤下线后所有列表统一显示同一句提示：此时数据已不可信，
    // 不能有的模块报接口错误、有的模块把失败渲染成「暂无数据」空列表
    if (this.conn && this.conn.kicked) {
      const scrollK = document.getElementById(`${ns}-scroll`);
      if (scrollK) scrollK.innerHTML = `<div class="pu-empty">${this.docEsc(this.t('kicked_msg'))}</div>`;
      const pgK = document.getElementById(pagerId || `${ns}-pager`);
      if (pgK) pgK.innerHTML = '';
      const kpK = document.getElementById(`${ns}-kpis`);
      if (kpK) kpK.innerHTML = '';
      return;
    }
    const kp = document.getElementById(`${ns}-kpis`);
    if (kp) {
      // 后端分页时 KPI 计数来自接口（按业务类型范围统计），不能拿当前页的行去数
      const counts = kpiCounts ? kpiCounts() : null;
      kp.innerHTML = kpiDefs().map(([k, label, fn]) => {
        const n = counts && counts[k] != null ? counts[k] : kpiRows().filter(fn).length;
        return `<button type="button" class="pu-kpi${kpiExtraClass ? kpiExtraClass(k) : ''}" aria-pressed="${s.kpi === k}" data-${ns}="kpi" data-id="${k}"><small>${label}</small><strong>${n}</strong></button>`;
      }).join('');
    }
    const rows = visibleRows();
    // 列显隐按钮挂在工具栏主操作区；列定义由模块提供（与表格渲染共用同一份）
    if (columnKey && columnCols) this.mountColumnPicker(ns, columnKey, columnCols(rows));
    const st = this.getTableState(tableId);
    // serverPaged：接口已按筛选/排序返回当前页，前端不再二次排序和切片
    const sorted = serverPaged ? rows : this.sortData(rows, st.sortKey, st.sortDir);
    const pageData = serverPaged ? rows : this.paginate(sorted, st.page, st.pageSize);
    const scroll = document.getElementById(`${ns}-scroll`);
    if (scroll) {
      // 空结果给一键还原：文案已经说了「试试调整筛选条件」，那就把按钮放在旁边
      const clr = hasFilter()
        ? `<div class="u-mt-2"><button type="button" class="btn btn-outline btn-sm" data-${ns}="clr">${this.t('pu_clear_filter')}</button></div>`
        : '';
      scroll.innerHTML = sorted.length
        ? listTable(pageData)
        : `<div class="pu-empty">${this.t('pu_no_result')}<br><span class="pu-mu">${hasFilter() ? this.t('pu_no_result_hint') : this.t('pu_empty_hint')}</span>${clr}</div>`;
    }
    renderPager(sorted);
    this.pinPager(pagerId || `${ns}-pager`);
  },

  // ========== 分页 ==========
  paginate(data, page, pageSize) {
    const start = (page - 1) * pageSize;
    return data.slice(start, start + pageSize);
  },

  // 全站唯一分页条：普通列表、单据列表、查询中心共用同一套视觉与行为
  // renderPager 仅负责把「起止条数」格式化成 totText，实际标记全部由 puPagerHtml 产出
  renderPager(tableId, total) {
    const st = this.getTableState(tableId);
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    if (st.page > pages) st.page = pages;
    if (st.page < 1) st.page = 1;
    const start = total === 0 ? 0 : (st.page - 1) * st.pageSize + 1;
    const end = Math.min(st.page * st.pageSize, total);
    // 统一带上 opts，让 puPagerHtml 总能输出 data-pager-psz，
    // 这样 pageSize 切换能被全局 change 委托统一处理（App.onPageSize）。
    return this.puPagerHtml(tableId, total, `${start}-${end} / ${total} ${this.t('records')}`, {});
  },

  // opts.ns      模块事件委托前缀（如 'ib' → data-ib="pg" data-id="-1"，select id="ib-psz"）
  // opts.selId   仅为每页条数 select 指定 id（不接 onchange，由调用方自行绑定）
  // opts.pgClick 翻页走指定全局方法（如 'retPage' → onclick="App.retPage(-1)"）
  // opts.hideEmpty 总数为 0 时不输出分页条
  puPagerHtml(tableId, total, totText, opts) {
    const st = this.getTableState(tableId);
    const sizes = this.PAGE_SIZES;
    const tp = Math.max(1, Math.ceil(total / st.pageSize));
    if (st.page > tp) st.page = tp;
    if (st.page < 1) st.page = 1;
    // 记录总数：翻页时据此夹住越界页码，避免连点/键盘触发到空页
    this._tableTotals = this._tableTotals || {};
    this._tableTotals[tableId] = total;
    if (opts && opts.hideEmpty && !total) return '';
    const page = st.page;
    const tot = totText != null ? totText : `${total} ${this.t('records')}`;
    const o = opts || {};
    const selId = o.selId || (o.ns ? `${o.ns}-psz` : `pg-${tableId}-psz`);
    // data-pager-psz：**无条件**输出（全局 change 委托靠它路由到 App.onPageSize(tableId, val)）
    // 无论带不带 ns、有没有 selId，都必须有，否则切换每页条数无人处理
    const selAttr = ` id="${selId}" data-pager-psz="${tableId}"`;
    // 事件层沿用各模块既有的 delta 语义；数字页码换算成相对当前页的 delta，
    // 因此无需改动任何模块的分页事件处理函数。
    const pgBtn = (target, label, active, disabled) => {
      const delta = target - page;
      const act = o.ns ? `data-${o.ns}="pg" data-id="${delta}"`
        : o.pgClick ? `data-pg-click="${o.pgClick}" data-pg-delta="${delta}"`
        : `data-pg-target="${target}" data-pg-table="${this.docEsc(String(tableId))}"`;
      return `<button type="button" class="btn btn-outline btn-sm${active ? ' active' : ''}" ${act}${disabled ? ' disabled' : ''}>${label}</button>`;
    };
    // 数字页码窗口尽量窄：首页 + 当前页 + 末页，最多 3 个按钮 + 省略号。
    // 页码指示「4 / 43 页」始终显示，小屏隐藏数字后仍可知当前位置并可首尾跳转。
    // 包进 .pu-pager-nums，供窄屏 CSS 整段隐藏。
    let nums = '';
    if (tp <= 3) {
      for (let i = 1; i <= tp; i++) nums += pgBtn(i, i, i === page, false);
    } else {
      nums += pgBtn(1, 1, page === 1, false);
      if (page > 2) nums += `<span class="pu-pager-gap">…</span>`;
      if (page > 1 && page < tp) nums += pgBtn(page, page, true, false);
      if (page < tp - 1) nums += `<span class="pu-pager-gap">…</span>`;
      nums += pgBtn(tp, tp, page === tp, false);
    }
    // 跳页：单据上量后逐页翻成本高，直接输页码（窄屏由 CSS 隐藏，保留首尾与箭头）
    const jump = tp > 1
      ? `<span class="pu-pager-jump">${this.t('jump_page')}<input type="number" min="1" max="${tp}" value="${page}" inputmode="numeric" aria-label="${this.t('jump_page')}" data-pager-jump="${tableId}">${this.t('page')}</span>`
      : '';
    return `<span>${page} / ${tp} ${this.t('page')}</span>
      <label>${this.t('pageSize')} <select${selAttr}>${sizes.map(n => `<option value="${n}"${n === st.pageSize ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      ${pgBtn(page - 1, '‹', false, page <= 1)}
      <span class="pu-pager-nums">${nums}</span>
      ${pgBtn(page + 1, '›', false, page >= tp)}${jump}`;
  },

  // 只有内容超出视口时才把分页条吸附到底部；内容不足一屏时随内容排在末尾
  pinPager(boxId) {
    const pb = document.querySelector('.page-body');
    const pager = document.getElementById(boxId);
    if (!pb || !pager) return;
    pager.classList.toggle('pin', pb.scrollHeight > pb.clientHeight + 2);
  },

  // 每页条数统一解析：非法值（含历史残留的 0）回落 15
  normalizePageSize(v) {
    const n = parseInt(v, 10);
    return this.PAGE_SIZES.includes(n) ? n : 15;
  },

  onPage(tableId, page) {
    const st = this.getTableState(tableId);
    // 跳页输入框可能给出空串/小数/越界值：先归一成整数再夹住范围
    const want = parseInt(page, 10);
    if (!Number.isFinite(want)) return;
    const total = this._tableTotals ? this._tableTotals[tableId] : null;
    const tp = total == null ? null : Math.max(1, Math.ceil(total / st.pageSize));
    st.page = tp == null ? Math.max(1, want) : Math.min(Math.max(1, want), tp);
    if (this._tableRenderers && this._tableRenderers[tableId]) this._tableRenderers[tableId]();
  },

  // 跳页输入框回车：先跳再失焦，避免焦点留在框里被下一次重绘吞掉
  onPageJumpKey(e, tableId) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    this.onPage(tableId, e.target.value);
    if (e.target.blur) e.target.blur();
  },

  onPageSize(tableId, size) {
    const st = this.getTableState(tableId);
    st.pageSize = this.normalizePageSize(size);
    st.page = 1;
    if (this._tableRenderers && this._tableRenderers[tableId]) this._tableRenderers[tableId]();
  },

  // ========== 表单校验 ==========
  // rules: { fieldId: [{ rule: 'required', msg?: '' }, { rule: 'number', msg?: '' }, { rule: 'positive', msg?: '' }] }
  validateForm(rules) {
    let valid = true;
    let firstBad = '';
    Object.keys(rules).forEach(fieldId => {
      const el = document.getElementById(fieldId);
      if (!el) return;
      const val = el.value.trim();
      let errorMsg = '';
      for (const r of rules[fieldId]) {
        if (r.rule === 'required' && !val) { errorMsg = r.msg || this.t('field_required'); break; }
        if (r.rule === 'number' && val && isNaN(parseFloat(val))) { errorMsg = r.msg || this.t('field_number'); break; }
        if (r.rule === 'positive' && val && parseFloat(val) < 0) { errorMsg = r.msg || this.t('field_positive'); break; }
        if (r.rule === 'minlen' && val && val.length < (r.param || 0)) { errorMsg = r.msg || this.t('pwd_min_len'); break; }
      }
      if (errorMsg) {
        this.setFieldError(fieldId, errorMsg);
        valid = false;
        if (!firstBad) firstBad = fieldId;
      } else {
        this.clearFieldError(fieldId);
      }
    });
    // 校验失败必须把人带到出错的地方：长表单里错误字段常在视口外，
    // 只标红会让用户以为「点了没反应」而重复点击。定位口径与明细行错误保持一致。
    if (firstBad) this.flagFieldError(firstBad);
    return valid;
  },

  // 清除字段错误状态
  clearFieldError(fieldId) {
    const el = document.getElementById(fieldId);
    if (!el) return;
    el.classList.remove('error');
    const errorEl = el.parentElement.querySelector('.form-error');
    if (errorEl) { errorEl.textContent = ''; errorEl.classList.remove('show'); }
  },

  // 输入即清除该字段的错误态：统一在这里挂一次，省得每个输入框各写一句 oninput
  initFieldErrorClear() {
    if (this._fieldErrReady) return;
    this._fieldErrReady = true;
    document.addEventListener('input', e => {
      const el = e.target;
      if (!el || !el.id || !el.classList || !el.classList.contains('error')) return;
      this.clearFieldError(el.id);
    }, true);
  },

  // 设置字段错误状态
  setFieldError(fieldId, msg) {
    const el = document.getElementById(fieldId);
    if (!el) return;
    el.classList.add('error');
    let errorEl = el.parentElement.querySelector('.form-error');
    // 表单没预留 .form-error 时补一个：保证行内文案在所有模块都出现，
    // 而不是"只有红框没说明"
    if (!errorEl) {
      errorEl = document.createElement('div');
      errorEl.className = 'form-error';
      el.parentElement.appendChild(errorEl);
    }
    errorEl.textContent = msg || this.t('field_required');
    errorEl.classList.add('show');
  },

  // 校验失败统一入口：标红 + 行内文案 + 滚动定位 + 聚焦闪烁 + toast。
  // 只弹 toast 不定位字段，用户不知道改哪里；所有提交前校验都走这里。
  failField(fieldId, msg) {
    if (!document.getElementById(fieldId)) {
      if (msg) this.toast(msg, 'error');
      return false;
    }
    this.setFieldError(fieldId, msg);
    this.flagFieldError(fieldId, msg);
    return false;
  },

  // 提示落在整块区域（明细表、勾选块）而不是单个输入框时用：
  // 只闪烁定位 + toast，不给块级元素套红框（它们没有 .error 语义）
  flagBlock(id, msg) {
    const el = document.getElementById(id);
    if (el) {
      el.classList.remove('field-flash');
      void el.offsetWidth;
      el.classList.add('field-flash');
      if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (this._blockFlashTimer) clearTimeout(this._blockFlashTimer);
      this._blockFlashTimer = setTimeout(() => el.classList.remove('field-flash'), 1800);
    }
    if (msg) this.toast(msg, 'error');
  },

  // 校验失败定位：滚动到字段、高亮闪烁并弹 toast，避免"点了没反应"
  flagFieldError(fieldId, msg) {
    const el = document.getElementById(fieldId);
    const box = el ? (el.closest('.form-group') || el) : null;
    if (box) {
      box.classList.remove('field-flash');
      void box.offsetWidth; // 重置动画，连续点击也能再次闪烁
      box.classList.add('field-flash');
      if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (el && el.focus) { try { el.focus({ preventScroll: true }); } catch (_) {} }
      if (this._fieldFlashTimer) clearTimeout(this._fieldFlashTimer);
      this._fieldFlashTimer = setTimeout(() => box.classList.remove('field-flash'), 1800);
    }
    if (msg) this.toast(msg, 'error');
  },

  // ========== 空状态 ==========
  // 表格内空行：colSpan 必填；text 默认「暂无数据」；opts.pad 指定内联留白（px），opts.cls 改用样式类
  emptyRow(colSpan, text, opts) {
    const o = opts || {};
    const body = text != null ? text : this.t('pu_no_data');
    // 默认走 .table-empty-row 类，不再生成 inline style（避免 padding:40px 违规）
    const cls = o.cls ? `${o.cls} table-empty-row` : 'table-empty-row';
    const padStyle = (o.pad != null) ? ` style="padding:${o.pad}px;color:var(--text-muted)"` : '';
    const action = o.actionLabel
      ? `<button type="button" class="btn btn-primary empty-state-action"${o.action ? ` data-empty-action="${this.docEsc(o.action)}"` : ''}>${this.docEsc(o.actionLabel)}</button>`
      : '';
    return `<tr><td colspan="${colSpan}" class="${cls}"${padStyle}>${body}${action}</td></tr>`;
  },

  // 区块空态：opts.icon 图标；opts.pad 留白；opts.description 说明；opts.actionLabel + opts.action 引导按钮
  // 传入的 text 若本身就是「加载中…」则自动降级为骨架屏，避免整屏文字闪烁。
  emptyState(text, opts) {
    const o = opts || {};
    if (o.skeleton || /^(加载中|Loading)([….]|$)/.test(String(text == null ? '' : text).trim())) {
      return this.skeleton(o.variant || 'list');
    }
    const pad = o.pad != null ? ` style="padding:${o.pad}px"` : '';
    const icon = o.icon ? `<div class="empty-state-icon">${o.icon}</div>` : '';
    const desc = o.description ? `<p class="empty-state-desc">${this.docEsc(o.description)}</p>` : '';
    const action = o.actionLabel
      ? `<button type="button" class="btn btn-primary empty-state-action"${o.action ? ` data-empty-action="${this.docEsc(o.action)}"` : ''}>${this.docEsc(o.actionLabel)}</button>`
      : '';
    return `<div class="empty-state"${pad}>${icon}<p>${text}</p>${desc}${action}</div>`;
  },

  // 骨架屏：list / detail / metrics / charts 四种形态，纯 CSS 动画，尊重系统减少动态效果设置
  skeleton(variant = 'list') {
    const bar = cls => `<i class="sk ${cls}"></i>`;
    if (variant === 'metrics') {
      return `<div class="skeleton-metrics">${Array.from({ length: 6 }, () =>
        `<div class="sk-card">${bar('sk-label')}${bar('sk-value')}${bar('sk-sub')}</div>`).join('')}</div>`;
    }
    if (variant === 'charts') {
      return `<div class="skeleton-charts">${Array.from({ length: 2 }, () =>
        `<div class="sk-card sk-chart">${bar('sk-chart-bar')}</div>`).join('')}</div>`;
    }
    if (variant === 'detail') {
      return `<div class="skeleton-detail">${bar('sk-title')}${Array.from({ length: 5 }, () =>
        `<div class="sk-line">${bar('sk-key')}${bar('sk-val')}</div>`).join('')}</div>`;
    }
    return `<div class="skeleton-list">${Array.from({ length: 5 }, () =>
      `<div class="sk-line">${bar('sk-lg')}${bar('sk-sm')}${bar('sk-md')}</div>`).join('')}</div>`;
  },

  // 按钮 Loading 态：保留原内容并在结束时还原，disabled + aria-busy 防重复提交
  setButtonLoading(btn, loading) {
    if (!btn) return;
    if (loading) {
      if (btn.dataset.loading === '1') return;
      btn.dataset.loading = '1';
      btn._loadingHtml = btn.innerHTML;
      btn.disabled = true;
      btn.classList.add('is-loading');
      btn.setAttribute('aria-busy', 'true');
      btn.innerHTML = `<span class="btn-spinner"></span>${this.docEsc(this.t('loading'))}`;
    } else {
      if (btn.dataset.loading !== '1') return;
      delete btn.dataset.loading;
      if (btn._loadingHtml != null) btn.innerHTML = btn._loadingHtml;
      btn.disabled = false;
      btn.classList.remove('is-loading');
      btn.removeAttribute('aria-busy');
    }
  },

  // ========== 多关键字模糊筛选 ==========
  // 规则与后端 server/utils/search.js 一致：空格分词、词间 AND、不区分大小写
  matchKeywords(values, keywords) {
    if (!keywords || !String(keywords).trim()) return true;
    const kws = String(keywords).trim().toLowerCase().split(/\s+/);
    const haystack = values.map(v => String(v == null ? '' : v).toLowerCase()).join(' ');
    return kws.every(kw => haystack.includes(kw));
  },

  // 对数据数组做多关键字 AND 筛选（每条记录需同时包含所有关键字）
  filterByKeywords(data, keywords, fields) {
    if (!keywords || !keywords.trim()) return data;
    return data.filter(row => this.matchKeywords(fields.map(f => row[f]), keywords));
  },

  // ========== 添加明细：物料即时搜索 ==========
  // 统一入口：候选的取数与过滤只在这里实现，出库/入库/采购单共用。
  // 物料与来源行在打开编辑页时已全量缓存，这里按关键字在本地过滤，按键不产生网络请求；
  // 200ms 防抖合并连续输入，最多渲染 20 条，避免大列表造成卡顿。
  msLimit() { return 20; },

  msDebounceMs() { return 200; },

  // 物料即时搜索输入框的统一事件接线：生成 oninput/onfocus/onblur/onkeydown 四个内联属性。
  // 组词事件由 msOpen() 用 addEventListener 补绑，这里不写内联 oncompositionstart/end
  // （内联 composition 属性在部分浏览器不生效，属冗余死代码）。
  msInputAttrs(inputFn, openFn) {
    return `oninput="App.${inputFn}(this)" onfocus="App.${openFn}(this)" onblur="App.msBlur()" onkeydown="App.msKey(event)"`;
  },

  msOpen(input, opts) {
    if (!input) return;
    this.msClose();
    this._ms = {
      input, opts: opts || {}, rows: [], active: -1,
      timer: null, composing: false, truncated: false,
    };
    input.setAttribute('autocomplete', 'off');
    // 用 addEventListener 绑定组词事件（内联 oncompositionstart/end 在部分浏览器不生效）
    const st = this._ms;
    st.onCompStart = () => { if (this._ms === st) st.composing = true; };
    st.onCompEnd = () => {
      if (this._ms !== st) return;
      st.composing = false;
      this.msInput(input);
    };
    input.addEventListener('compositionstart', st.onCompStart);
    input.addEventListener('compositionend', st.onCompEnd);
    // 页面内滚动/窗口尺寸变化时收起，避免固定定位浮层脱离输入框
    this._msCloseOnMove = e => {
      if (this._msPanel && e.type === 'scroll' && e.target === this._msPanel) return;
      this.msClose();
    };
    window.addEventListener('scroll', this._msCloseOnMove, true);
    window.addEventListener('resize', this._msCloseOnMove);
    this.msInput(input);
  },

  msInput(input) {
    const st = this._ms;
    if (!st || !input || st.input !== input) return;
    // 中文输入法组词过程中不触发匹配
    if (input.isComposing || st.composing) return;
    clearTimeout(st.timer);
    st.active = -1;
    const kw = String(input.value || '').trim();
    if (!kw) { this.msRender({ hint: true }); return; }
    this.msRender({ loading: true });
    st.timer = setTimeout(() => this.msRender(), this.msDebounceMs());
  },

  msCompositionStart() {
    if (this._ms) this._ms.composing = true;
  },

  msCompositionEnd(input) {
    if (this._ms) this._ms.composing = false;
    this.msInput(input);
  },

  // 唯一过滤入口：materials=物料缓存；lines=采购入库来源采购行
  msCandidates(kw, opts) {
    opts = opts || {};
    const limit = this.msLimit();
    let rows;
    if (opts.mode === 'lines') {
      const src = opts.rows ? opts.rows() : [];
      rows = this.filterByKeywords(src, kw, ['code', 'material_name', 'material_spec', 'material_brand', 'po_no']);
    } else {
      let mats = opts.rows ? opts.rows() : (this._materialsCache || []);
      const cat = opts.category ? opts.category() : '';
      if (cat) mats = mats.filter(m => m.category === cat);
      rows = this.filterByKeywords(mats, kw, ['code', 'name', 'spec', 'brand']);
    }
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  },

  msStockOf(row, opts) {
    let v;
    if (opts && opts.stockOf) v = opts.stockOf(row.code);
    if (v === undefined || v === null) v = row.on_hand;
    return v === undefined || v === null || v === '' ? null : Number(v);
  },

  msEnsurePanel() {
    if (this._msPanel && document.body.contains(this._msPanel)) return;
    const el = document.createElement('div');
    el.className = 'pu-msearch';
    el.id = 'pu-msearch-panel';
    el.hidden = true;
    document.body.appendChild(el);
    this._msPanel = el;
  },

  msRender(o) {
    o = o || {};
    const st = this._ms;
    if (!st) return;
    this.msEnsurePanel();
    const panel = this._msPanel;
    if (!panel) return;
    const esc = this.docEsc.bind(this);
    const t = (k, vars) => this.t(k, vars);
    panel.hidden = false;

    if (o.hint) {
      panel.innerHTML = `<div class="pu-msearch-state">${t('pu_mat_filter_ph')}</div>`;
      this.msPosition();
      return;
    }
    if (o.loading) {
      panel.innerHTML = `<div class="pu-msearch-state">${t('ms_loading')}</div>`;
      this.msPosition();
      return;
    }
    if (st.opts.sourceReady && !st.opts.sourceReady()) {
      st.rows = [];
      panel.innerHTML = `<div class="pu-msearch-state">${t('ms_source_first')}</div>`;
      this.msPosition();
      return;
    }

    const kw = String((st.input && st.input.value) || '').trim();
    const res = this.msCandidates(kw, st.opts);
    st.rows = res.rows;
    st.truncated = res.truncated;
    if (!st.rows.length) {
      panel.innerHTML = `<div class="pu-msearch-state">${t('ms_none')}</div>`;
      this.msPosition();
      return;
    }

    const isLines = st.opts.mode === 'lines';
    const items = st.rows.map((r, i) => {
      const name = isLines ? (r.material_name || r.name || '') : (r.name || '');
      const spec = isLines ? (r.material_spec || r.spec || '') : (r.spec || '');
      const brand = isLines ? (r.material_brand || '') : (r.brand || '');
      const unit = isLines ? (r.material_unit || r.unit || '') : (r.unit || '');
      // 规格与品牌拼接展示；品牌为空时不产生多余分隔符
      const specBrand = [spec, brand].filter(Boolean).join(' · ');
      const stock = this.msStockOf(r, st.opts);
      const stockColor = stock === null ? 'var(--text-muted)'
        : (stock < 0 ? 'var(--num-neg)' : (stock === 0 ? 'var(--num-zero)' : 'var(--num-pos)'));
      const added = !!(st.opts.isAdded && st.opts.isAdded(r));
      const unrec = isLines && r.unreceived_qty !== undefined && r.unreceived_qty !== null
        ? `<span class="pu-msearch-unrec">${t('ibd_unreceived')} ${this.fmtQty(r.unreceived_qty)}</span>` : '';
      return `<div class="pu-msearch-item${i === st.active ? ' active' : ''}${added ? ' is-added' : ''}" data-idx="${i}"
        onmousedown="event.preventDefault();App.msPickIdx(${i})">
        <span class="pu-msearch-code">${esc(r.code)}</span>
        <span class="pu-msearch-name" title="${esc(name)}">${esc(name)}</span>
        <span class="pu-msearch-spec" title="${esc(specBrand)}">${esc(specBrand)}</span>
        <span class="pu-msearch-stock" style="color:${stockColor}">${stock === null ? '-' : this.fmtQty(stock)}${unit ? ' ' + esc(unit) : ''}</span>
        ${unrec}
        ${added ? `<span class="pu-msearch-added">${t('ms_added')}</span>` : ''}
      </div>`;
    }).join('');
    const trunc = st.truncated
      ? `<div class="pu-msearch-trunc">${t('ms_truncated', { n: this.msLimit() })}</div>` : '';
    panel.innerHTML = items + trunc;
    this.msPosition();
  },

  // 固定定位：不随 .page-body 的 overflow 被裁切；下方空间不足时向上翻
  msPosition() {
    const st = this._ms, panel = this._msPanel;
    if (!st || !panel || panel.hidden) return;
    const r = st.input.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const margin = 8;
    const maxW = Math.max(160, vw - margin * 2);
    // 面板按内容自适应：离屏克隆一份、改用 max-content 量自然宽度（.pu-msearch-probe
    // 里各段不参与弹性收缩），再夹到 [输入框宽, 视口宽-16]。至少与输入框同宽。
    const probe = panel.cloneNode(true);
    probe.style.cssText = '';
    probe.removeAttribute('hidden');
    probe.classList.add('pu-msearch-probe');
    document.body.appendChild(probe);
    // 真实面板预留了滚动条槽（scrollbar-gutter: stable），把多出的那部分补进自然宽度，避免出竖条时被挤压
    const chromeDelta = (panel.offsetWidth - panel.clientWidth) - (probe.offsetWidth - probe.clientWidth);
    const natural = Math.ceil(probe.getBoundingClientRect().width) + Math.max(0, chromeDelta);
    probe.remove();
    const width = Math.min(Math.max(natural, Math.ceil(r.width)), maxW);
    panel.style.width = width + 'px';
    panel.style.maxWidth = '';
    // 右侧放不下时向内收，始终保留 8px 边距
    const left = Math.min(Math.max(margin, r.left), vw - margin - width);
    panel.style.left = Math.round(left) + 'px';
    panel.style.maxHeight = '320px';
    const h = panel.offsetHeight || 0;
    const below = vh - r.bottom - 8;
    let top = r.bottom + 4;
    if (h > below && r.top - 8 > below) top = Math.max(8, r.top - 4 - h);
    panel.style.top = top + 'px';
    panel.style.maxHeight = Math.min(320, Math.max(120, vh - top - 8)) + 'px';
  },

  msHighlight() {
    const st = this._ms, panel = this._msPanel;
    if (!st || !panel) return;
    panel.querySelectorAll('.pu-msearch-item').forEach((el, i) => {
      el.classList.toggle('active', i === st.active);
    });
    const cur = panel.querySelector('.pu-msearch-item.active');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  },

  msKey(e) {
    const st = this._ms;
    if (!st || st.input !== e.target) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // 避免冒泡触发页面/弹层的全局 Esc 关闭
      this.msClose();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!st.rows.length) return;
      e.preventDefault();
      const n = st.rows.length;
      st.active = e.key === 'ArrowDown' ? (st.active + 1) % n : (st.active - 1 + n) % n;
      this.msHighlight();
      return;
    }
    if (e.key === 'Enter') {
      if (e.isComposing || st.composing) return;
      if (st.active < 0 || !st.rows[st.active]) return;
      e.preventDefault();
      this.msPick(st.rows[st.active]);
    }
  },

  msPickIdx(idx) {
    const st = this._ms;
    if (!st) return;
    const row = st.rows[idx];
    if (row) this.msPick(row);
  },

  msPick(row) {
    const st = this._ms;
    if (!st || !row) return;
    const opts = st.opts;
    // 先收起并清空，再让调用方重渲染，避免新输入框回填旧关键字
    this.msClose();
    if (st.input) st.input.value = '';
    this._msSuppressFocus = true;
    setTimeout(() => { this._msSuppressFocus = false; }, 300);
    if (opts.onPick) opts.onPick(row);
  },

  msBlur() {
    const st = this._ms;
    if (!st) return;
    clearTimeout(st.blurTimer);
    st.blurTimer = setTimeout(() => { if (this._ms === st) this.msClose(); }, 150);
  },

  msClose() {
    const st = this._ms;
    if (st) {
      clearTimeout(st.timer);
      clearTimeout(st.blurTimer);
      if (st.input && st.onCompStart) {
        st.input.removeEventListener('compositionstart', st.onCompStart);
        st.input.removeEventListener('compositionend', st.onCompEnd);
      }
    }
    if (this._msCloseOnMove) {
      window.removeEventListener('scroll', this._msCloseOnMove, true);
      window.removeEventListener('resize', this._msCloseOnMove);
      this._msCloseOnMove = null;
    }
    if (this._msPanel) {
      this._msPanel.remove();
      this._msPanel = null;
    }
    this._ms = null;
  },

  // ========== 日期段筛选 ==========
  // 对数据按日期字段做范围筛选（from/to 均为可选，格式 YYYY-MM-DD）
  filterByDateRange(data, dateField, from, to) {
    if (!from && !to) return data;
    return data.filter(row => {
      const d = String(row[dateField] || '').slice(0, 10);
      if (!d) return false;
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  },

  // 生成表格行操作列（编辑/删除链接，按权限显隐）
  // editCall / deleteCall 形如 "App.editMaterial(id)" / "App.deleteMaterial(id)"，
  // 委托层 data-edit-cmd / data-del-cmd 存原始调用串，点击时由全局委托执行。
  // 生成表格行内「编辑 / 删除」操作链接。
  // ⚠️ 彻底避开 eval（CSP script-src 不允许 'unsafe-eval'），改走 data-act + data-xxx 属性：
  //     全局 default 分支 App[act](actEl) 会把元素传给目标函数，
  //     由目标函数从 actEl.dataset.<key> 里取实际参数（code / id 等）。
  // 参数：
  //   module    权限模块名（'materials' / 'users'）
  //   editAct   data-act 名字（'editMaterial' / 'editUser'）
  //   editKey   编辑参数在 dataset 里的 key（'code' / 'id'）
  //   editVal   编辑参数值（物料编码 / 用户 id 等）
  //   delAct / delKey / delVal  同理（删除）
  rowActions(module, editAct, editKey, editVal, delAct, delKey, delVal) {
    let html = '';
    const ev = this.docEsc(String(editVal ?? ''));
    const dv = this.docEsc(String(delVal ?? ''));
    if (this.can(module, 'edit')) html += `<span class="action-link" data-act="${editAct}" data-${editKey}="${ev}" role="button" tabindex="0">${this.t('edit')}</span>`;
    if (this.can(module, 'delete')) html += `<span class="action-link danger" data-act="${delAct}" data-${delKey}="${dv}" role="button" tabindex="0">${this.t('delete')}</span>`;
    return html;
  },

  // 清除表格关键字筛选：清空后派发 input 事件，复用各页面已有的筛选处理逻辑
  clearTableFilter(filterId) {
    const el = document.getElementById(filterId);
    if (!el) return;
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },

  // ========== 物料编辑页过滤条（入库 / 采购 / 出库共用） ==========
  // 类别下拉选项：从物料缓存去重排序生成，首项「全部」。
  matCategoryOptions(mats, selected) {
    const cats = [...new Set((mats || []).map(m => m.category).filter(Boolean))].sort();
    return `<option value="">${this.t('all')}</option>` + cats.map(c =>
      `<option value="${this.docEsc(c)}"${selected === c ? ' selected' : ''}>${this.docEsc(c)}</option>`).join('');
  },

  // 标准过滤条骨架：类别下拉 + 物料即时搜索 + 命中计数。
  // 出库的 select 历史沿用内联 onchange，通过 catOnChange 传入；其余模块走事件委托不传。
  matFilterBar(o) {
    const catOnChange = o.catOnChange ? ` onchange="${o.catOnChange}"` : '';
    return `<div class="pu-matfilter">
      <label>${this.t('mat_category')}<select id="${o.catId}"${catOnChange}>${o.catOpts}</select></label>
      <span class="pu-msearch-host"><input id="${o.kwId}" type="search" value="${this.docEsc(o.kwValue || '')}" placeholder="${this.t('pu_mat_filter_ph')}" aria-label="${this.t('pu_mat_filter_ph')}" ${this.msInputAttrs(o.kwInputFn, o.kwOpenFn)}></span>
      <span class="pu-mu" id="${o.cntId}">${o.cntText}</span>
      ${o.extra || ''}
    </div>`;
  },

  // ========== 批量添加物料弹层（出库 / 零星入库 / 采购共用） ==========
  // 候选列表的筛选、排序、分页全部下推 /api/materials；勾选状态以 code 为键跨页保留，
  // 「全选」只作用于当前页，避免把筛选全集默默塞进明细。
  async openMaterialBatchPicker(o) {
    const { ns, withStock, stockOf, cbClass, onConfirm } = o;
    if (!ns || this._matBatchLoading) return;
    this._matBatchLoading = true;
    let cats = [];
    try { cats = await this.api('/api/materials/categories') || []; } catch (e) { /* 类别下拉拿不到时留空 */ }
    this._matBatchLoading = false;
    const catOpts = `<option value="">${this.t('all')}</option>` + cats.map(c =>
      `<option value="${this.docEsc(c)}">${this.docEsc(c)}</option>`).join('');
    const st = {
      page: 1, pageSize: 15, kw: '', cat: '', inStock: false,
      sel: new Map(), seq: 0, rows: [], total: 0,
      withStock: !!withStock, stockOf, cbClass: cbClass || 'ob-batch-cb', onConfirm,
    };
    this._matBatch = this._matBatch || {};
    this._matBatch[ns] = st;
    const psz = this.PAGE_SIZES.map(n =>
      `<option value="${n}"${n === st.pageSize ? ' selected' : ''}>${n}</option>`).join('');
    const stockHead = st.withStock ? `<th class="text-right">${this.t('out_available')}</th>` : '';
    this.showModal(`<h3>${this.t('obd_batch_title')}</h3>`,
      `<div class="pu-matfilter u-mb-10">
        <label>${this.t('mat_category')}<select id="${ns}_batch_cat" data-mbatch-filter="${ns}">${catOpts}</select></label>
        <input id="${ns}_batch_kw" type="search" placeholder="${this.t('pu_mat_filter_ph')}" aria-label="${this.t('pu_mat_filter_ph')}" data-mbatch-kw="${ns}">
        ${st.withStock ? `<label class="u-row-muted"><input type="checkbox" id="${ns}_batch_only" data-mbatch-filter="${ns}" data-mbatch-only="1"> ${this.t('obd_batch_only_stock')}</label>` : ''}
        <span class="pu-mu" id="${ns}_batch_cnt"></span>
      </div>
      <div class="table-wrap u-scroll-420"><table><thead><tr>
        <th style="width:34px"><input type="checkbox" id="${ns}_batch_all" data-mbatch-all="${ns}" aria-label="${this.t('obd_batch_select_all')}"></th>
        <th>${this.t('mat_code')}</th><th>${this.t('mat_name')}</th><th>${this.t('mat_spec')}</th>
        <th>${this.t('mat_brand')}</th><th>${this.t('mat_unit')}</th>${stockHead}
      </tr></thead><tbody id="${ns}_batch_body"></tbody></table></div>
      <div class="pu-matfilter">
        <label>${this.t('pageSize')}<select id="${ns}_batch_psz" data-mbatch-psz="${ns}">${psz}</select></label>
        <span class="pu-mu" id="${ns}_batch_pg"></span>
        <span><button type="button" class="btn btn-outline btn-sm" data-mat-batch="${ns}" data-dir="-1">‹</button>
        <button type="button" class="btn btn-outline btn-sm" data-mat-batch="${ns}" data-dir="1">›</button></span>
      </div>`,
      this.t('obd_batch_join', { n: 0 }), () => this.matBatchConfirm(ns), null, true);
    await this.matBatchFetch(ns);
  },

  async matBatchFetch(ns) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    const seq = ++st.seq;
    const p = new URLSearchParams();
    p.set('page', String(st.page)); p.set('pageSize', String(st.pageSize));
    if (st.cat) p.set('category', st.cat);
    if (st.kw) p.set('keyword', st.kw);
    if (st.inStock) p.set('inStock', '1');
    let data;
    try { data = await this.api('/api/materials?' + p.toString()); }
    catch (e) { if (seq === st.seq) this.toast(e.message, 'error'); return; }
    if (seq !== st.seq || !document.getElementById(`${ns}_batch_body`)) return;
    st.rows = data.rows || [];
    st.total = Number(data.total || 0);
    const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
    if (st.page > pages) { st.page = pages; return this.matBatchFetch(ns); }
    this.matBatchRender(ns);
  },

  matBatchRender(ns) {
    const st = (this._matBatch || {})[ns];
    const body = document.getElementById(`${ns}_batch_body`);
    if (!st || !body) return;
    const cols = st.withStock ? 7 : 6;
    body.innerHTML = st.rows.length
      ? st.rows.map(m => {
        const q = st.withStock
          ? (this.hasField(m, 'on_hand') ? Number(m.on_hand || 0) : Number((st.stockOf && st.stockOf(m.code)) || 0))
          : 0;
        const cls = q < 0 ? 'num-neg' : (q === 0 ? 'num-warn' : '');
        return `<tr>
          <td><input type="checkbox" class="${st.cbClass}" data-mbatch-row="${ns}" data-code="${this.docEsc(m.code)}"${st.sel.has(m.code) ? ' checked' : ''}></td>
          <td>${this.docEsc(m.code)}</td><td>${this.docEsc(m.name || '')}</td><td>${this.docEsc(m.spec || '')}</td>
          <td>${this.docEsc(m.brand || '')}</td><td>${this.docEsc(m.unit || '')}</td>
          ${st.withStock ? `<td class="text-right u-tabular${cls ? ' ' + cls : ''}">${this.fmtQty(q)}</td>` : ''}
        </tr>`;
      }).join('')
      : this.emptyRow(cols, this.t('pu_no_data'), { pad: 20 });
    const all = document.getElementById(`${ns}_batch_all`);
    if (all) all.checked = st.rows.length > 0 && st.rows.every(m => st.sel.has(m.code));
    const cnt = document.getElementById(`${ns}_batch_cnt`);
    if (cnt) cnt.textContent = `${st.total} ${this.t('records')} · ${this.t('obd_batch_join', { n: st.sel.size })}`;
    const pg = document.getElementById(`${ns}_batch_pg`);
    const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
    if (pg) pg.textContent = `${st.page} / ${pages} ${this.t('page')}`;
    const btn = document.getElementById('modal-confirm-btn');
    if (btn) btn.textContent = this.t('obd_batch_join', { n: st.sel.size });
  },

  matBatchToggle(ns, code, checked) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    if (checked) {
      const m = st.rows.find(x => x.code === code);
      if (m) st.sel.set(code, m);
    } else st.sel.delete(code);
    // 只更新汇总，不重建表格：否则每点一个勾选框都会丢焦点
    const all = document.getElementById(`${ns}_batch_all`);
    if (all) all.checked = st.rows.length > 0 && st.rows.every(m => st.sel.has(m.code));
    const btn = document.getElementById('modal-confirm-btn');
    if (btn) btn.textContent = this.t('obd_batch_join', { n: st.sel.size });
    const cnt = document.getElementById(`${ns}_batch_cnt`);
    if (cnt) cnt.textContent = `${st.total} ${this.t('records')} · ${this.t('obd_batch_join', { n: st.sel.size })}`;
  },

  matBatchToggleAll(ns, checked) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    st.rows.forEach(m => {
      if (checked) st.sel.set(m.code, m);
      else st.sel.delete(m.code);
    });
    this.matBatchRender(ns);
  },

  matBatchFilter(ns, debounce) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    const run = () => {
      st.cat = document.getElementById(`${ns}_batch_cat`)?.value || '';
      st.kw = document.getElementById(`${ns}_batch_kw`)?.value || '';
      st.inStock = !!document.getElementById(`${ns}_batch_only`)?.checked;
      st.page = 1;
      this.matBatchFetch(ns);
    };
    if (!debounce) { run(); return; }
    this._matBatchTimer = this._matBatchTimer || {};
    clearTimeout(this._matBatchTimer[ns]);
    this._matBatchTimer[ns] = setTimeout(run, 250);
  },

  matBatchPage(ns, delta) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
    const p = Math.min(pages, Math.max(1, st.page + delta));
    if (p === st.page) return;
    st.page = p;
    this.matBatchFetch(ns);
  },

  matBatchPageSize(ns, size) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    st.pageSize = Number(size) || 15;
    st.page = 1;
    this.matBatchFetch(ns);
  },

  matBatchConfirm(ns) {
    const st = (this._matBatch || {})[ns];
    if (!st) return;
    const picked = [...st.sel.values()];
    if (!picked.length) { this.toast(this.t('obd_batch_no_pick'), 'error'); return; }
    this._matBatch[ns] = null;
    this.closeModal();
    if (st.onConfirm) st.onConfirm(picked);
  },

  // 全项目唯一的日期区间筛选结构：标签 + 起止日期 + 分隔号，统一走 .pu-daterange，
  // 焦点环由外层 chip 绘制，内部原生 date 不再叠蓝边；所有列表/查询/审计页共用。
  dateRangeHtml({ fromId, toId, fromVal = '', toVal = '', onChange = '', label = '', sep = '~' }) {
    const esc = this.docEsc.bind(this);
    const name = esc(label);
    const attrs = onChange ? ` onchange="${esc(onChange)}"` : '';
    return `<div class="pu-daterange" role="group" aria-label="${name}">
      ${label ? `<label for="${esc(fromId)}">${name}</label>` : ''}
      <input id="${esc(fromId)}" type="date" value="${esc(fromVal)}" aria-label="${name}"${attrs}>
      <span class="pu-sep" aria-hidden="true">${esc(sep)}</span>
      <input id="${esc(toId)}" type="date" value="${esc(toVal)}" aria-label="${name}"${attrs}>
    </div>`;
  },

  // 生成表格上方工具栏（新增按钮 + 关键字筛选框 + 可选日期段筛选）
  renderTableToolbar(filterId, filterOnInput, addBtnHtml, dateFilter) {
    let dateHtml = '';
    if (dateFilter) {
      dateHtml = this.dateRangeHtml({
        fromId: dateFilter.fromId, toId: dateFilter.toId,
        fromVal: dateFilter.fromVal, toVal: dateFilter.toVal,
        onChange: dateFilter.onChange, label: dateFilter.label || this.t('ledger_date')
      });
    }
    return `<div class="u-flex-wrap-center u-flex-wrap-center--gap">
      <div>${addBtnHtml || ''}</div>
      <div class="form-group" style="flex:1;max-width:400px;margin:0;margin-right:auto">
        <input id="${filterId}" type="text" placeholder="${this.t('quick_filter_ph')}" oninput="${filterOnInput}" style="width:100%">
      </div>
      <button type="button" class="btn btn-outline btn-sm" data-clear-filter="${this.docEsc(String(filterId))}" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
      ${dateHtml}
    </div>`;
  },

  // 全站统一金额格式：人民币符号（¥）+ 千分位 + 固定 2 位小数
  // 负数写法统一为 -¥5.00（负号在货币符号之前）；中英文界面同一口径，不再区分 CNY/¥
  fmtMoney(v) {
    if (v == null || isNaN(v)) return '-';
    const n = Number(v);
    const s = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (n < 0 ? '-¥' : '¥') + s;
  },
  // 单价输入框显示：固定两位小数，规避浮点尾数（如 112.30000305175781）
  fmtPrice2(v) {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    return isNaN(n) ? '' : n.toFixed(2);
  },
  // 业务日期（date 列，日历日，不做时区换算）
  fmtDate(d) { if (!d) return ''; return String(d).slice(0, 10); },
  pad2(n) { return String(n).padStart(2, '0'); },
  // 本机日历日期 YYYY-MM-DD（业务日期默认值；不要用 toISOString，那是 UTC 日期）
  today() { const d = new Date(); return `${d.getFullYear()}-${this.pad2(d.getMonth() + 1)}-${this.pad2(d.getDate())}`; },
  // 解析数据库里的 UTC 时刻（"YYYY-MM-DD HH:MM:SS"，无时区标记）为 Date
  parseUtc(s) {
    if (!s) return null;
    const t = String(s).trim();
    if (!t) return null;
    const iso = /[TZ]|[+-]\d{2}:?\d{2}$/.test(t) ? t : t.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  },
  // 时刻显示：库里存 UTC → 按浏览器本地时区渲染（不同时区的人看到各自本地时间）
  fmtDateTime(s, withSeconds) {
    const d = this.parseUtc(s);
    if (!d) return '';
    let out = `${d.getFullYear()}-${this.pad2(d.getMonth() + 1)}-${this.pad2(d.getDate())} ${this.pad2(d.getHours())}:${this.pad2(d.getMinutes())}`;
    if (withSeconds) out += ':' + this.pad2(d.getSeconds());
    return out;
  },
  // 单据业务日期（显示到分钟）：date 列本身只有日历日粒度（YYYY-MM-DD），
  // 不伪造 00:00；有真实操作时刻时直接用该时刻——已过账/已确认优先 confirmed_at，
  // 否则用 created_at；两者都没有才回退到业务日期。中英文共用同一数字格式。
  fmtDocDate(date, createdAt, confirmedAt) {
    return this.fmtDateTime(confirmedAt) || this.fmtDateTime(createdAt) || this.fmtDate(date);
  },
  // 读取 CSS 变量：图表等 Canvas 场景无法直接用 var()
  cssVar(name, fallback = '') {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  },
  chartTextColor() { return this.cssVar('--chart-text') || (this.theme === 'dark' ? '#94a3b8' : '#6b7280'); },
  chartGridColor() { return this.cssVar('--chart-grid') || (this.theme === 'dark' ? 'rgba(51,65,85,0.3)' : 'rgba(229,231,235,0.5)'); },

  // ========== 单据打印 / 导出（通用） ==========
  // 各业务模块只需把单据数据组装成 doc，无需关心打印/导出细节：
  //   doc = {
  //     title,                 // 单据号（打印标题）
  //     subtitle,              // 单据类型文案
  //     meta: [[label, value]],// 单据头字段
  //     columns: [{ label, key?, value?(row), align?: 'right' }],
  //     rows: [],              // 明细行（原始数据，由 columns 决定展示哪些字段）
  //     signatures?,           // 签字栏标签数组，如 ['盘点人','复核人','日期']
  //     filename?,             // 导出文件名，默认取 title
  //   }

  docEsc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  // 取单元格文本：优先 value(row) 函数，其次 row[key]
  docCell(row, col) {
    const v = typeof col.value === 'function' ? col.value(row) : row[col.key];
    return v == null ? '' : String(v);
  },

  // 单据编辑页行级校验提示的公共实现：rootSel 为明细容器，qtySel 为数量输入框，
  // tipAttr 为行首提示元素的 data 属性名。各业务页只传参数，不再重复 DOM 逻辑。
  clearLineErrors(rootSel, qtySel) {
    document.querySelectorAll(`${rootSel} .line-error-tip.show`).forEach(el => {
      el.classList.remove('show'); el.textContent = '';
    });
    document.querySelectorAll(`${rootSel} ${qtySel}.error`).forEach(el => el.classList.remove('error'));
  },

  showLineError(rootSel, qtySel, tipAttr, idx, msg, withToast) {
    this.clearLineErrors(rootSel, qtySel);
    const tip = document.querySelector(`${rootSel} [${tipAttr}="${idx}"]`);
    if (tip) { tip.textContent = msg || ''; tip.classList.add('show'); }
    const inp = document.querySelector(`${rootSel} ${qtySel}[data-idx="${idx}"]`);
    if (inp) {
      inp.classList.add('error');
      inp.focus();
      if (inp.scrollIntoView) inp.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    if (withToast) this.toast(msg, 'error');
  },

  // 打印样式（单张 / 批量共用一份，保证票据外观一致）
  docPrintCss(doc) {
    return `*{box-sizing:border-box}
  body{font-family:"Microsoft YaHei","PingFang SC","Helvetica Neue",Arial,sans-serif;color:#1e293b;font-size:12px;margin:0}
  .doc-head{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;border-bottom:2px solid #1e3a8a;padding-bottom:8px;margin-bottom:14px}
  .doc-title{font-size:20px;font-weight:700;line-height:1.3}
  .doc-sub{color:#64748b;font-size:12px;margin-top:2px}
  .doc-time{color:#64748b;font-size:11px;white-space:nowrap}
  .doc-meta{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px 18px;margin:0 0 16px;padding:0}
  .doc-meta>div{display:flex;gap:6px;min-width:0}
  .doc-meta dt{color:#64748b;margin:0;white-space:nowrap}
  .doc-meta dd{margin:0;font-weight:600;overflow-wrap:anywhere}
  table{width:100%;border-collapse:collapse}
  thead{display:table-header-group}
  tr{page-break-inside:avoid}
  th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word}
  th{background:#f1f5f9;font-weight:700}
  tbody tr:nth-child(even) td{background:#fafbfd}
  /* 序号列：窄、居中、等宽数字，避免挤压业务列 */
  th.doc-seq,td.doc-seq{width:40px;text-align:center;white-space:nowrap;color:#475569;font-variant-numeric:tabular-nums}
  /* 数量/金额列：保持数字与单位在同一行，避免窄列折行后难以核对 */
  .text-right{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;word-break:normal}
  .doc-empty{text-align:center;color:#94a3b8;padding:24px}
  .doc-sign{display:flex;flex-wrap:wrap;gap:20px 48px;margin-top:30px;font-size:12px;color:#334155}
  .doc-sign span{display:inline-flex;align-items:flex-end;gap:6px}
  .doc-sign i{display:inline-block;width:130px;height:16px;border-bottom:1px solid #94a3b8}
  .doc-sheet{page-break-after:always}
  .doc-sheet:last-child{page-break-after:auto}
  @page{margin:14mm${doc && doc.landscape ? ';size:A4 landscape' : ''}}`;
  },

  // 打印正文：单据头 + 元信息 + 明细表 + 签字区（不含 <html> 外壳，供批量拼接）
  docBodyHtml(doc) {
    const esc = this.docEsc.bind(this);
    const cols = doc.columns || [];
    const rows = doc.rows || [];
    const cellCls = c => (c.align === 'right' ? ' class="text-right"' : '');
    // 序号列：所有打印报表统一在最前面自动插入，按行连续编号（不参与 CSV 导出）
    const head = `<th class="doc-seq">${esc(this.t('print_seq'))}</th>`
      + cols.map(c => `<th${cellCls(c)}>${esc(c.label)}</th>`).join('');
    const body = rows.length
      ? rows.map((r, i) => `<tr><td class="doc-seq">${i + 1}</td>${cols.map(c => `<td${cellCls(c)}>${esc(this.docCell(r, c))}</td>`).join('')}</tr>`).join('')
      : this.emptyRow(Math.max(2, cols.length + 1), esc(this.t('pu_no_data')), { cls: 'doc-empty' });
    const meta = (doc.meta || []).filter(m => m && m[0] != null);
    const metaHtml = meta.length
      ? `<dl class="doc-meta">${meta.map(m => `<div><dt>${esc(m[0])}</dt><dd>${esc(m[1])}</dd></div>`).join('')}</dl>` : '';
    return `<div class="doc-head">
    <div><div class="doc-title">${esc(doc.title || '')}</div>${doc.subtitle ? `<div class="doc-sub">${esc(doc.subtitle)}</div>` : ''}</div>
    <div class="doc-time">${esc(this.t('doc_print_time'))} ${esc(this.fmtDateTime(new Date().toISOString()))}</div>
  </div>
  ${metaHtml}
  <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
  ${(doc.signatures && doc.signatures.length) ? `<div class="doc-sign">${doc.signatures.map(l => `<span>${esc(l)}：<i></i></span>`).join('')}</div>` : ''}`;
  },

  // 打印专用 HTML（单据头 + 明细表，表头跨页重复、明细行不跨页断裂）
  buildDocPrintHtml(doc) {
    const esc = this.docEsc.bind(this);
    return `<!DOCTYPE html><html lang="${this.lang === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8">
<title>${esc(doc.title || '')}</title>
<style>
  ${this.docPrintCss(doc)}
</style></head><body>
  ${this.docBodyHtml(doc)}
</body></html>`;
  },

  // 用隐藏 iframe 打印，避免 window.open 被浏览器拦截
  printHtml(html) {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(frame);
    const fdoc = frame.contentDocument || (frame.contentWindow && frame.contentWindow.document);
    if (!fdoc) { frame.remove(); return false; }
    fdoc.open(); fdoc.write(html); fdoc.close();
    const cleanup = () => { try { frame.remove(); } catch (_) {} };
    setTimeout(() => {
      try {
        const w = frame.contentWindow;
        if (w.addEventListener) w.addEventListener('afterprint', cleanup);
        w.focus(); w.print();
      } catch (_) {}
      setTimeout(cleanup, 30000); // 兜底：个别浏览器不触发 afterprint
    }, 200);                      // 等排版完成
    return true;
  },

  // 打印单据
  printDoc(doc) { return this.printHtml(this.buildDocPrintHtml(doc)); },

  // 批量打印：多张单据合成一次打印任务，每张单据各占一页
  printDocs(docs) {
    if (!Array.isArray(docs) || !docs.length) return false;
    if (docs.length === 1) return this.printDoc(docs[0]);
    const esc = this.docEsc.bind(this);
    const sheets = docs.map(d => `<div class="doc-sheet">${this.docBodyHtml(d)}</div>`).join('');
    const html = `<!DOCTYPE html><html lang="${this.lang === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8">
<title>${esc(docs.map(d => d.title || '').join(' / '))}</title>
<style>
  ${this.docPrintCss(docs[0])}
</style></head><body>${sheets}</body></html>`;
    return this.printHtml(html);
  },

  // CSV 单元格转义（含逗号/引号/换行时加引号）
  // 同时防公式注入：Excel/WPS 把 = + - @ 及前导空白后的这些字符当公式。
  // 纯数值（含合法负数）保持原样以免影响金额/数量列，其余文本前置单引号按文本解析。
  csvCell(v) {
    const s = v == null ? '' : String(v);
    const isNum = s !== '' && Number.isFinite(Number(s));
    const safe = !isNum && /^[\s]*[=+\-@]/.test(s) ? "'" + s : s;
    return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
  },

  // 统一生成表格型 CSV；业务模块只负责列定义和行数据。
  downloadTableCsv(filename, headers, rows) {
    const out = [headers.map(h => this.csvCell(h)).join(',')];
    rows.forEach(cells => out.push(cells.map(v => this.csvCell(v)).join(',')));
    this.downloadCsv(filename, out.join('\r\n'));
  },

  // 将徽章等受控 HTML 转为导出/打印所需的纯文本。
  plainText(value) { return String(value == null ? '' : value).replace(/<[^>]+>/g, ''); },

  // 导出 CSV：单据头信息 + 明细行，UTF-8 BOM 保证 Excel 中文不乱码
  exportDocCsv(doc) {
    const cols = doc.columns || [];
    const rows = doc.rows || [];
    const out = [];
    (doc.meta || []).forEach(m => { if (m && m[0] != null) out.push(this.csvCell(m[0]) + ',' + this.csvCell(m[1])); });
    out.push('');
    out.push(cols.map(c => this.csvCell(c.label)).join(','));
    rows.forEach(r => out.push(cols.map(c => this.csvCell(this.docCell(r, c))).join(',')));
    return this.downloadCsv(doc.filename || ((doc.title || 'export') + '.csv'), out.join('\r\n'));
  },

  // 通用 CSV 下载：UTF-8 BOM 保证 Excel 中文不乱码
  downloadCsv(filename, text) {
    const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    return true;
  },

  // ========== 详情卡明细：小卡只展示前 N 行，「查看全部」进入大卡 ==========
  // 形态对齐查询中心详情卡「流水」的折叠态：只显示前 5 行 + 「查看全部（共 X 条）」。
  // 点击后不再原地撑长小卡，而是切到该模块的宽屏大卡（与 ⤢ 同一渲染路径）。
  DOC_LINES_LIMIT: 5,

  // 小卡固定只展示前 N 行
  docLinesShown(scope, total) {
    return Math.min(this.DOC_LINES_LIMIT, total);
  },

  // 折叠态按钮；行数不超过阈值时不渲染
  docLinesToggleHtml(scope, total) {
    if (!(total > this.DOC_LINES_LIMIT)) return '';
    return `<button type="button" class="btn btn-outline btn-sm pu-more" data-doc-lines="${scope}" data-view-all="${this.docEsc(String(scope))}">${this.t('q_view_all_count', { n: total })}</button>`;
  },

  // 进入该模块的宽屏大卡（各模块注册的回调里统一设置 wide + dt=lines 并重渲染）
  docLinesViewAll(scope) {
    const fn = this._docLinesViewAll && this._docLinesViewAll[scope];
    if (fn) fn();
  },

  // 各模块注册「进入大卡」动作，保证「查看全部」与 ⤢ 指向同一目标
  docLinesBind(scope, viewAll) {
    this._docLinesViewAll = this._docLinesViewAll || {};
    this._docLinesViewAll[scope] = viewAll;
  },

  // ========== 键盘与焦点 ==========
  focusableSelector: 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',

  // 弹层统一键盘处理：Esc 取消、Tab 在弹层内循环
  onDialogKeydown(e, container, allowEscape, onEscape) {
    if (e.key === 'Escape' && allowEscape) {
      e.preventDefault();
      e.stopPropagation();
      onEscape();
      return;
    }
    if (e.key !== 'Tab') return;
    const nodes = Array.from(container.querySelectorAll(this.focusableSelector))
      .filter(el => el.offsetParent !== null || el === document.activeElement);
    if (!nodes.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  },

  // ========== 未保存提醒：快照 / 脏检测 ==========
  // 编辑页根：只有这些长表单才做离开确认，列表筛选框不会被误判为“未保存”
  EDIT_PAGE_ROOTS: ['#ib-new-root', '#ib-edit-root', '#ob-edit-form', '#pu-edit-root', '#st-edit-root'],

  findEditRoot() {
    for (const sel of this.EDIT_PAGE_ROOTS) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  },

  collectFormSnapshot(root) {
    if (!root) return null;
    const out = {};
    root.querySelectorAll('input, select, textarea').forEach((el, i) => {
      const type = String(el.type || '').toLowerCase();
      if (type === 'hidden' || type === 'password' || type === 'file' || el.disabled) return;
      const key = el.id || el.name || ('__i' + i);
      out[key] = (type === 'checkbox' || type === 'radio') ? { checked: !!el.checked } : { value: el.value };
    });
    return out;
  },

  isFormDirty(snapshot, root) {
    if (!snapshot || !root) return false;
    let dirty = false;
    root.querySelectorAll('input, select, textarea').forEach((el, i) => {
      if (dirty) return;
      const type = String(el.type || '').toLowerCase();
      if (type === 'hidden' || type === 'password' || type === 'file' || el.disabled) return;
      const key = el.id || el.name || ('__i' + i);
      const prev = snapshot[key];
      if (!prev) return;
      if (type === 'checkbox' || type === 'radio') dirty = !!el.checked !== !!prev.checked;
      else dirty = el.value !== prev.value;
    });
    return dirty;
  },

  hasUnsavedChanges() {
    if (this.isFormDirty(this._modalPristine, document.querySelector('.modal-body'))) return true;
    return this.isFormDirty(this._pagePristine, this.findEditRoot());
  },

  clearFormDirty() {
    this._pagePristine = null;
    this._modalPristine = null;
  },

  // 首次聚焦表单控件时记录快照：此时异步渲染的明细行已就位，且尚未发生用户修改
  initDirtyTracking() {
    if (this._dirtyTrackingReady) return;
    this._dirtyTrackingReady = true;
    document.addEventListener('focusin', e => {
      const el = e.target;
      if (!el || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
      const modalBody = document.querySelector('.modal-body');
      const root = modalBody || this.findEditRoot();
      if (!root || !root.contains(el)) return;
      const slot = modalBody ? '_modalPristine' : '_pagePristine';
      if (!this[slot]) this[slot] = this.collectFormSnapshot(root);
      // 异步插入的字段（如明细行）首次聚焦时只补记自身基线，
      // 不重新采集整表，避免把已修改字段的当前值误当成基线
      const type = String(el.type || '').toLowerCase();
      if (type === 'hidden' || type === 'password' || type === 'file' || el.disabled) return;
      const key = el.id || el.name || '';
      if (key && !(key in this[slot])) {
        this[slot][key] = (type === 'checkbox' || type === 'radio')
          ? { checked: !!el.checked }
          : { value: el.value };
      }
    });
    window.addEventListener('beforeunload', e => {
      if (!this.hasUnsavedChanges()) return;
      e.preventDefault();
      e.returnValue = '';
    });
  },

  // 返回 Promise<boolean>，供导航拦截等待用户决定
  confirmDiscardChanges() {
    // confirmDialog 是单例：已有确认框在处理时直接拒绝本次导航。
    // 否则新 Promise 的 resolve 不会被已存在的弹窗触发，导致导航流程永久挂起。
    if (document.getElementById('confirm-overlay')) return Promise.resolve(false);
    if (!this.hasUnsavedChanges()) return Promise.resolve(true);
    return new Promise(resolve => {
      this.confirmDialog(
        this.t('unsaved_title'),
        this.t('unsaved_msg'),
        () => { this.clearFormDirty(); resolve(true); },
        () => resolve(false),
        'danger',
      );
    });
  },

  // ========== 模态框 ==========
  // opts.maximizable：标题栏显示最大化/还原按钮（大面积表格类弹窗用）
  showModal(title, bodyHtml, btnText, onConfirm, onCancel, large, opts) {
    // 单例：已有弹窗时忽略重复打开（连点 / 回车二次触发），避免叠层后按钮全部点不动
    if (document.getElementById('modal-overlay')) return false;
    const opener = document.activeElement;
    const overlay = document.createElement('div'); overlay.className = 'modal-overlay'; overlay.id = 'modal-overlay';
    const modalClass = large ? 'modal modal-lg' : 'modal';
    // opts.fit：弹窗宽度跟随内容（列宽固定的表格类弹窗），避免宽弹窗里表格靠左留大片空白
    const fit = !!(opts && opts.fit);
    const maximizable = !!(opts && opts.maximizable);
    // opts.force：不可取消的弹窗（如强制改密），隐藏关闭按钮与「取消」，且点遮罩不关闭
    const force = !!(opts && opts.force);
    overlay.innerHTML = `<div class="${modalClass}${fit ? ' modal-fit' : ''}" role="dialog" aria-modal="true"><div class="modal-header">${title}<div class="modal-header-actions">${maximizable ? `<button class="modal-max-btn" id="modal-max-btn" type="button" title="${this.t('modal_maximize')}" aria-label="${this.t('modal_maximize')}">${this.icon('maximize', 'icon--tool')}</button>` : ''}${force ? '' : `<button class="modal-close" id="modal-close-btn" title="${this.t('close')}" aria-label="${this.t('close')}">${this.icon('close', 'icon--tool')}</button>`}</div></div><div class="modal-body">${bodyHtml}</div><div class="modal-footer">${force ? '' : `<button class="btn btn-outline" id="modal-cancel-btn">${this.t('cancel')}</button>`}<button class="btn btn-primary" id="modal-confirm-btn">${btnText}</button></div></div>`;
    document.body.appendChild(overlay);
    if (maximizable) {
      const box = overlay.querySelector('.modal');
      const btn = document.getElementById('modal-max-btn');
      btn.onclick = () => {
        const on = box.classList.toggle('modal-maximized');
        btn.innerHTML = this.icon(on ? 'restore' : 'maximize', 'icon--tool');
        btn.title = this.t(on ? 'modal_restore' : 'modal_maximize');
        btn.setAttribute('aria-label', btn.title);
      };
    }
    // 弹窗插入后立即采集快照，不依赖首次 focusin：
    // 异步填充字段、或初始焦点落在确认按钮时也能正确判断是否有未保存修改
    this._modalPristine = this.collectFormSnapshot(overlay.querySelector('.modal-body'));
    this._modalReturnFocus = opener;
    const doCancel = () => this.requestCloseModal(() => { if (onCancel) onCancel(); });
    const closeBtn = document.getElementById('modal-close-btn');
    const cancelBtn = document.getElementById('modal-cancel-btn');
    if (closeBtn) closeBtn.onclick = doCancel;
    if (cancelBtn) cancelBtn.onclick = doCancel;
    if (!force) overlay.addEventListener('click', e => { if (e.target === overlay) doCancel(); });
    overlay.addEventListener('keydown', e => this.onDialogKeydown(e, overlay, !force, doCancel));
    const confirmBtn = document.getElementById('modal-confirm-btn');
    confirmBtn.onclick = () => {
      if (confirmBtn.dataset.busy === '1') return; // 防连点：一次提交流程未结束前不再触发
      confirmBtn.dataset.busy = '1';
      this.setButtonLoading(confirmBtn, true);
      const reset = () => {
        if (document.body.contains(confirmBtn)) {
          confirmBtn.dataset.busy = '';
          this.setButtonLoading(confirmBtn, false);
        }
      };
      let r;
      try { r = onConfirm(); } catch (e) { reset(); throw e; }
      if (r && typeof r.then === 'function') r.then(reset, reset);
      else reset();
    };
    // 初始焦点优先落在第一个可编辑字段，其次落在确认按钮
    const firstField = overlay.querySelector('.modal-body input:not([type="hidden"]):not([disabled]):not([readonly]), .modal-body select:not([disabled]), .modal-body textarea:not([disabled])');
    (firstField || confirmBtn).focus();
  },

  // 取消路径统一走这里：有未保存修改时先二次确认；保存成功后的 closeModal() 不受影响
  requestCloseModal(afterClose) {
    const body = document.querySelector('.modal-body');
    if (this.isFormDirty(this._modalPristine, body)) {
      this.confirmDialog(
        this.t('unsaved_title'),
        this.t('unsaved_msg'),
        () => { this.closeModal(); if (afterClose) afterClose(); },
        null,
        'danger',
      );
      return;
    }
    this.closeModal();
    if (afterClose) afterClose();
  },

  closeModal() {
    this.msClose();
    const el = document.getElementById('modal-overlay');
    if (el) el.remove();
    this._modalPristine = null;
    const back = this._modalReturnFocus;
    this._modalReturnFocus = null;
    if (back && document.body.contains(back) && typeof back.focus === 'function') back.focus();
  }
});

// ========== P3-1: ui-kit 公共组件层内联事件 — 全局委托 ==========
// sortTh / puPagerHtml / matBatchBar 组件产物已移除内联事件属性，
// 统一委托到这里；msInputAttrs / matCombo 自动补全链因组件交互复杂性保留内联。

// sortTh 键盘排序（Enter / 空格）
document.addEventListener('keydown', e => {
  const th = e.target.closest && e.target.closest('th.sort-th[data-sort-table]');
  if (!th) return;
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  App.onSort(th.dataset.sortTable, th.dataset.sortKey);
});

// 分页器：翻页 size 下拉
document.addEventListener('change', e => {
  const t = e.target;
  const nsF = t.dataset.mbatchFilter;
  if (nsF != null) { App.matBatchFilter(nsF); return; }
  const nsPsz = t.dataset.pagerPsz;
  if (nsPsz != null) { App.onPageSize(nsPsz, t.value); return; }
  const nsBPsz = t.dataset.mbatchPsz;
  if (nsBPsz != null) { App.matBatchPageSize(nsBPsz, t.value); return; }
  const nsAll = t.dataset.mbatchAll;
  if (nsAll != null) { App.matBatchToggleAll(nsAll, t.checked); return; }
  const nsRow = t.dataset.mbatchRow;
  if (nsRow != null) { App.matBatchToggle(nsRow, t.dataset.code, t.checked); return; }
  const jump = t.dataset.pagerJump;
  if (jump != null) { App.onPage(jump, t.value); return; }
});

// 分页器：跳页 input（回车触发）+ matBatchBar kw input
document.addEventListener('input', e => {
  const nsKw = e.target.dataset.mbatchKw;
  if (nsKw != null) App.matBatchFilter(nsKw, 1);
});

document.addEventListener('keydown', e => {
  const jump = e.target.dataset.pagerJump;
  if (jump != null && e.key === 'Enter') {
    e.preventDefault();
    App.onPage(jump, e.target.value);
    if (e.target.blur) e.target.blur();
  }
});
