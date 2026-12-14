/**
 * 入库管理 —— 入库单列表 / 右侧详情栏 / 独立编辑页 / 更正重开
 *
 * 交互范式对齐采购管理（10-purchase.js，2026-11-05 改造）：
 *  - 单页两段式：条件区（搜索 / 日期 / 类型下拉 / 密度 + 新建）
 *    + 状态分段条 + 列表
 *  - 状态（全部 / 草稿 / 已过账 / 已作废）是唯一的分段控件，紧贴表格；
 *    业务类型降级为工具栏下拉，不再与状态并列为两条同构页签
 *    （2026-12-08 重构：原先两组同构页签造成双「全部」、且「已作废」计数恒为 0）
 *  - 列表右侧 sticky 详情栏（.pu-split.open），点行原地展开，不再整页跳转
 *  - 详情子页签带计数：明细 / 操作日志
 *  - 底部固定操作条：添加物料 → 确认入库 → 打印 → 导出 → 更正 → 删除（高危固定最右）
 *  - 列表/详情复用 pages.css 中的 .pu-* 组件样式，保证各模块观感一致
 *
 * 仍以独立整页呈现的部分（不套详情栏）：
 *  - 新建入库单 newInboundDoc()：单据信息表单
 *  - 编辑草稿 editInboundDoc()：明细编辑（存草稿 / 确认入库）
 *  - 更正重开：prefill 草稿 → 确认后原单作废 + 新单直接过账；明细全删则只作废原单
 */
Object.assign(App, {

  // ========== 状态 ==========
  ibState() {
    if (!this._ib) this._ib = {};
    const s = this._ib;
    if (s.type === undefined) s.type = '';    // 业务类型筛选：'' | 采购入库 | 零星入库
    if (s.sel === undefined) s.sel = null;    // 右侧详情栏当前单据号
    if (!s.dt) s.dt = 'lines';                // 详情子页签：lines | logs
    if (s.wide === undefined) s.wide = false;
    if (s.dense === undefined) s.dense = false;
    if (s.kpi === undefined) s.kpi = '';
    if (!s.f) s.f = { kw: '', from: '', to: '' };
    if (!s.lq) s.lq = '';                     // 明细行内关键字
    if (!s.ex) s.ex = new Set();              // 已展开的明细行
    if (!this._ibDetailCache) this._ibDetailCache = {};
    if (!this._ibList) this._ibList = [];
    return s;
  },

  // ========== 页面骨架（对齐采购管理：页签 + 条件区 + KPI + 列表/详情栏） ==========
  async renderInbound() {
    const s = this.ibState();
    this.setMain(this.pageWrap(this.icon('inbound', 'icon--title') + ' ' + this.t('ibd_title'), this.t('ibd_desc'), '', this.ibSkeleton()));
    const pb = document.querySelector('.page-body');
    if (pb) pb.classList.add('pu-page-body');
    this.ibBindEvents();
    this.ibRenderToolbar();
    this.ibRenderFilters();
    const root = document.getElementById('ib-root');
    if (root) root.classList.toggle('ib-dense', !!s.dense);
    await this.loadInboundList();
    // 跨模块跳转（查询中心「在原模块打开」等）：先按单据真实状态把行定位到列表
    const reveal = this._ibRevealDoc;
    if (reveal) {
      this._ibRevealDoc = null;
      await this.ibRevealDoc(reveal);
    }
    // 进入页面时若有选中的单据，强制重取详情，避免复用上次的快照
    if (s.sel) await this.ibOpen(s.sel); else this.ibRenderInspector();
    if (reveal) this.docRowFlash('ib-scroll', 'tr[data-ra="inbound"][data-id="' + CSS.escape(String(reveal)) + '"]');
  },

  ibSkeleton() {
    return `<div id="ib-root" class="data-page">
      <div class="data-toolbar">
        <div class="pu-toolbar">
          <div id="ib-filters" class="pu-filter-inner"></div>
          <div id="ib-head-actions" class="pu-head-actions"></div>
        </div>
      </div>
      <div id="ib-kpis" class="pu-kpis" role="group" aria-label="${this.t('ibd_status')}"></div>
      <div id="ib-batch" class="pu-batch" hidden></div>
      <div class="pu-split" id="ib-split">
        <section class="pu-list">
          <div class="data-scroll" id="ib-scroll"></div>
          <div class="pu-pager" id="ib-pager"></div>
        </section>
        <aside class="pu-insp" id="ib-insp" hidden aria-label="${this.t('ibd_view_detail')}"></aside>
      </div>
    </div>`;
  },

  // 业务类型下拉（原「视图页签」降级而来）
  // 采购退货/零星退货已迁出到「退货与退库」模块，不在本页展示
  // 作废不再是一个「类型」：状态分段条里的「已作废」承担该职责
  ibTypeDefs() {
    return [
      ['', this.t('ibd_type_all')],
      ['采购入库', this.t('in_purchase')],
      ['零星入库', this.t('in_other')],
    ];
  },

  ibRenderToolbar() {
    const box = document.getElementById('ib-head-actions');
    if (!box) return;
    box.innerHTML = this.can('inbound', 'manage')
      ? `<button type="button" class="btn btn-primary" data-ib="new">+ ${this.t('ibd_add')}</button>` : '';
  },

  ibRenderFilters() {
    const box = document.getElementById('ib-filters');
    if (!box) return;
    const s = this.ibState();
    const ph = this.t('ibd_filter_hint');
    const typeOpts = this.ibTypeDefs().map(([k, label]) =>
      `<option value="${this.docEsc(k)}"${s.type === k ? ' selected' : ''}>${this.docEsc(label)}</option>`
    ).join('');
    box.innerHTML = `<div class="pu-search" role="search">
        ${this.icon('search')}
        <input id="ib_f_kw" type="search" value="${this.docEsc(s.f.kw)}" placeholder="${ph}" aria-label="${ph}">
      </div>
      ${this.dateRangeHtml({ fromId: 'ib_f_from', toId: 'ib_f_to', fromVal: s.f.from, toVal: s.f.to, label: this.t('pu_date') })}
      <span class="pu-filter-actions">
        <button type="button" class="btn btn-outline btn-sm" data-ib="clr">${this.t('pu_clear_filter')}</button>
        <button type="button" class="btn btn-outline btn-sm" aria-pressed="${!!s.dense}" data-ib="dense">${this.t('pu_dense')}</button>
      </span>
      <select id="ib_f_type" class="pu-select" aria-label="${this.t('ibd_type')}">${typeOpts}</select>`;
    this.remountColumnPicker('ib');
  },

  // 列表查询串：筛选 / 排序 / 分页全部下推后端（不传 pageSize 的接口仍返回全量，供各编辑页复用）
  ibListQuery() {
    const s = this.ibState();
    const st = this.getTableState('inbound');
    const p = new URLSearchParams();
    p.set('page', String(st.page));
    p.set('pageSize', String(st.pageSize));
    // 列表始终带历史版本，默认只展示链条末端；开关 / 关键字搜索时放开
    p.set('excludeType', '采购退货,零星退货');
    p.set('includeHistory', '1');
    if (s.type) p.set('txnType', s.type);
    if (s.f.kw) p.set('keyword', s.f.kw);
    if (s.f.from) p.set('dateFrom', s.f.from);
    if (s.f.to) p.set('dateTo', s.f.to);
    if (s.kpi) p.set('status', s.kpi);
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    return p.toString();
  },

  async ibFetchList() {
    const st = this.getTableState('inbound');
    const seq = (this._ibListSeq || 0) + 1;
    this._ibListSeq = seq;
    let res;
    try {
      res = await this.api('/api/inbound-docs?' + this.ibListQuery());
    } catch (e) {
      if (seq !== this._ibListSeq) return;
      this._ibList = [];
      this._ibListMeta = { total: 0, summary: null, kpiCounts: null };
      const scroll = document.getElementById('ib-scroll');
      if (scroll) scroll.innerHTML = `<div class="pu-empty">${this.docEsc(this.listErrText(e))}</div>`;
      const pg = document.getElementById('ib-pager'); if (pg) pg.innerHTML = '';
      const kp = document.getElementById('ib-kpis'); if (kp) kp.innerHTML = '';
      return;
    }
    if (seq !== this._ibListSeq) return; // 丢弃过期响应（快速翻页 / 连续输入）
    const total = Number(res.total || 0);
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    // 当前页越界（如末页删空）：夹回最后一页并重查
    if (st.page > pages) { st.page = pages; return this.ibFetchList(); }
    this._ibList = res.rows || [];
    this._ibListMeta = { total, summary: res.summary || null, kpiCounts: res.kpiCounts || null };
    // 列表换页/换筛选后清空勾选：避免「看不见的选中」被批量操作误伤
    this._ibPick = new Set();
  },

  async ibRefreshList() {
    await this.ibFetchList();
    this.ibRenderList();
  },

  async loadInboundList() {
    this._ibAllDocs = null; // 跨模块定位用的全量缓存随列表刷新失效
    await this.ibFetchList();
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['inbound'] = () => this.ibRefreshList();
    this.ibRenderList();
    this.markFresh('inbound');
  },

  // ========== 列表渲染（对齐采购：KPI 卡片 + 条件吸附分页） ==========
  // KPI 状态定义：[key, label, 计数判定]
  ibKpiDefs() {
    return [
      ['', this.t('all'), r => true],
      ['draft', this.t('ibd_status_draft'), r => r.status === 'draft'],
      ['posted', this.t('ibd_status_posted'), r => r.status === 'posted'],
      ['voided', this.t('ibd_status_voided'), r => r.status === 'voided'],
    ];
  },

  ibHasFilter() {
    const s = this.ibState();
    return !!(s.f.kw || s.f.from || s.f.to || s.kpi || s.type);
  },

  // 业务类型口径（不含关键字/日期/状态卡片），KPI 计数与列表共用。
  // 作废单不再默认隐藏：隐藏会让「已作废」计数恒为 0、点进去是空列表
  // （旧的「作废记录」页签正是为了绕开这个过滤才存在的）。
  // 作废行由 .ib-voided-row 弱化（灰底 + 单号删除线），常显不会误读。
  ibScopeRows(rows) {
    const s = this.ibState();
    let out = rows == null ? (this._ibList || []) : rows;
    if (s.type) {
      out = out.filter(r => r.txn_type === s.type);
    } else {
      out = out.filter(r => r.txn_type !== '采购退货' && r.txn_type !== '零星退货');
    }
    return out;
  },

  // 不传 rows 时后端已按筛选条件返回当前页，直接交给表格；
  // 传 rows（跨模块定位时的全量快照）时仍按旧口径本地过滤，用于判断是否需要清筛选。
  ibVisibleRows(rows) {
    if (rows == null) return this._ibList || [];
    const s = this.ibState();
    let out = this.ibScopeRows(rows);
    if (s.f.kw) out = this.filterByKeywords(out, s.f.kw, ['doc_no', 'date', 'txn_type', 'supplier', 'handler', 'po_no', 'contract_no', 'remarks', 'corrects_doc_no', 'corrected_by_doc_no']);
    out = this.filterByDateRange(out, 'date', s.f.from, s.f.to);
    const def = this.ibKpiDefs().find(d => d[0] === s.kpi);
    return def ? out.filter(def[2]) : out;
  },

  ibRenderList() {
    this.renderList({
      ns: 'ib', tableId: 'inbound',
      state: () => this.ibState(),
      kpiDefs: () => this.ibKpiDefs(),
      kpiRows: () => this.ibScopeRows(),
      visibleRows: () => this.ibVisibleRows(),
      hasFilter: () => this.ibHasFilter(),
      listTable: rows => this.ibListTable(rows),
      renderPager: rows => this.ibRenderPager(rows),
      serverPaged: true,
      kpiCounts: () => (this._ibListMeta && this._ibListMeta.kpiCounts) || null,
      columnKey: 'inbound',
      columnCols: rows => this.ibListCols(rows),
    });
    this.ibRenderBatch();
  },

  // ========== 批量选择 ==========
  ibPicks() { if (!this._ibPick) this._ibPick = new Set(); return this._ibPick; },
  ibPickRows() { const p = this.ibPicks(); return (this._ibList || []).filter(r => p.has(r.doc_no)); },
  ibPickToggle(no, on) {
    const p = this.ibPicks();
    if (on) p.add(no); else p.delete(no);
    this.ibRenderBatch();
  },
  ibPickAll(on) {
    const p = this.ibPicks();
    (this._ibList || []).forEach(r => { if (on) p.add(r.doc_no); else p.delete(r.doc_no); });
    this.ibRenderList();
  },
  ibRenderBatch() {
    this.batchRender('ib', this.ibPicks().size, [
      { act: 'batch-confirm', label: this.t('pu_batch_confirm'), cls: 'btn-primary' },
      { act: 'batch-export', label: this.t('pu_batch_export') },
      { act: 'batch-print', label: this.t('pu_batch_print') },
    ]);
  },

  ibListCols(pageData) {
    // 金额列：以接口是否下发 total_amount 为准
    const vp = pageData.length > 0 ? this.hasField(pageData[0], 'total_amount') : this.canViewPrice();
    return [
      ['doc_no', this.t('ibd_no'), r => this.docNoCellHtml(r, 'data-ib="open"')],
      ['date', this.t('ibd_date'), r => this.fmtDocDate(r.date, r.created_at, r.confirmed_at)],
      ['txn_type', this.t('ibd_type'), r => this.ibTypeBadge(r.txn_type), 'center'],
      ['supplier', this.t('ibd_supplier'), r => this.docEsc(r.supplier || '')],
      ['line_count', this.t('ibd_lines'), r => r.line_count || 0, true],
      ['total_qty', this.t('ibd_qty'), r => this.fmtQty(this.qtyAbs(r.total_qty)), true],
      ['total_amount', this.t('ibd_amount'), r => this.fmtMoney(r.total_amount), true, vp],
      ['handler', this.t('ibd_handler'), r => this.docEsc(r.handler || '')],
      ['status', this.t('ibd_status'), r => this.ibdStatusBadge(r.status), 'center'],
      ['remarks', this.t('ibd_remarks'), r => this.cellClip(r.remarks)],
    ];
  },

  ibListTable(pageData) {
    const sel = this.ibState().sel;
    const tid = 'inbound';
    const shown = this.visibleCols('inbound', this.ibListCols(pageData));
    const picks = this.ibPicks();
    const allOn = pageData.length > 0 && pageData.every(r => picks.has(r.doc_no));
    const pickCol = `<th class="pu-batch-col"><input type="checkbox" data-ib-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''}></th>`;
    const th = pickCol + shown.map(c => this.sortTh(c[1], c[0], tid, c[3])).join('');
    const body = pageData.map(r => {
      const on = sel === r.doc_no;
      const voided = r.status === 'voided';
      const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-ib-pick="${this.docEsc(r.doc_no)}" aria-label="${this.t('pu_batch_col')}"${picks.has(r.doc_no) ? ' checked' : ''}></td>`;
      return `<tr class="pu-row${on ? ' sel' : ''}${voided ? ' ib-voided-row' : ''}" data-ra="inbound" data-id="${this.docEsc(r.doc_no)}" tabindex="0">` +
        pickTd + shown.map(c => `<td class="${this.colAlignClass(c[3])}">${c[2](r)}</td>`).join('') + '</tr>';
    }).join('');
    return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
  },

  ibTypeBadge(t) {
    const keyMap = { '采购入库': 'in_purchase', '零星入库': 'in_other', '采购退货': 'in_return', '零星退货': 'in_misc_return' };
    if (keyMap[t]) return `<span class="badge ${this.docTypeBadgeClass(t)}">${this.t(keyMap[t])}</span>`;
    return `<span class="badge badge-muted">${this.docEsc(t || this.t('ibd_unknown_type'))}</span>`;
  },

  ibTypeLabel(t) {
    const keyMap = { '采购入库': 'in_purchase', '采购退货': 'in_return', '零星入库': 'in_other', '零星退货': 'in_misc_return' };
    if (keyMap[t]) return this.t(keyMap[t]);
    return t || this.t('ibd_unknown_type');
  },

  ibRenderPager() {
    const box = document.getElementById('ib-pager');
    if (!box) return;
    // 计数与金额由后端按「当前筛选全集」汇总；前端只有当前页，不能再拿页内行去求和
    const meta = this._ibListMeta || {};
    const total = Number(meta.total || 0);
    const sum = meta.summary || {};
    let tot = `${this.t('pu_sum_orders', { n: sum.docs != null ? sum.docs : total })}`
      + ` · ${this.t('ibd_status_draft')} ${sum.draft || 0}`
      + ` · ${this.t('ibd_status_posted')} ${sum.posted || 0}`;
    if (sum.amount != null) tot += ` · ${this.t('ibd_amount')} ${this.fmtMoney(sum.amount)}`;
    box.innerHTML = this.puPagerHtml('inbound', total, tot, { ns: 'ib', hideEmpty: true });
  },

  // 状态徽标
  ibdStatusBadge(status) {
    return this.docStatusBadge('ibd', status);
  },

  // ========== 采购退货：只认原入库单 ==========
  // 新建退货单：唯一的来源选择就是原入库单（已过账且仍有可退量）
  ibReturnOriginFieldHtml(selected) {
    const origins = this._ibReturnOrigins || [];
    const originOpts = origins.map(o =>
      '<option value="' + this.docEsc(o.doc_no) + '" data-supplier="' + this.docEsc(o.supplier || o.source_unit || '') + '"' +
      (o.doc_no === selected ? ' selected' : '') + '>' +
      this.docEsc(o.doc_no) + ' · ' + this.docEsc(o.date || '') + (o.supplier ? ' · ' + this.docEsc(o.supplier) : '') + '</option>'
    ).join('');
    return '<div class="form-group u-full"><label>' + this.t('ret_origin_inbound_doc') + ' *</label>' +
      '<select id="ib_f_origin_doc">' +
      '<option value="">' + this.t('please_select') + '</option>' + originOpts + '</select>' +
      '<small class="u-muted-sm">' + this.t('ret_origin_inbound_hint') + '</small></div>';
  },

  // 原入库单切换：清空预览并重新带出可退明细
  ibOnReturnOriginChange() {
    this._ibReturnTier = 'inbound';
    this._ibPreloadLines = null;
    const box = document.getElementById('ib-preload');
    if (box) box.innerHTML = '';
    this.ibLoadReturnSources();
  },

  // 选择原单后把供应商带入单头（仍允许人工修改）
  ibSyncReturnSupplier() {
    const input = document.getElementById('ib_f_supplier');
    const el = document.getElementById('ib_f_origin_doc');
    if (!input || !el || !el.value) return;
    const opt = el.options[el.selectedIndex];
    const sup = opt && opt.dataset ? (opt.dataset.supplier || '') : '';
    if (sup) input.value = sup;
    // 零星退货：来源单位只读继承，不允许手改
    const isMisc = (document.getElementById('ib_f_txn_type')?.value === '零星退货');
    if (isMisc) input.readOnly = true;
  },

  // 载入原入库单的可退明细：原数量 / 已退 / 剩余可退 / 单价
  async ibLoadReturnSources() {
    const box = document.getElementById('ib-preload');
    if (!box) return;
    this._ibPreloadLines = null;
    const docNo = document.getElementById('ib_f_origin_doc')?.value || '';
    this.ibSyncReturnSupplier();
    if (!docNo) { box.innerHTML = ''; return; }
    let rows = [];
    const isMisc = (document.getElementById('ib_f_txn_type')?.value === '零星退货');
    const linesUrl = isMisc ? '/api/returns/misc/origin-lines' : '/api/returns/purchase/origin-lines';
    try { rows = await this.api(linesUrl + '?docNo=' + encodeURIComponent(docNo)); }
    catch (e) { box.innerHTML = '<div class="info-banner">' + this.docEsc(e.message) + '</div>'; return; }
    const usable = (rows || []).filter(r => Number(r.available) > 0);
    this._ibPreloadLines = usable.map(r => ({
      code: r.code, qty: '', price: Number(r.price) || 0,
      origin_line_id: r.id, source_doc_no: r.doc_no,
      max_qty: Number(r.available) || 0, available: Number(r.available) || 0,
      po_no: r.po_no || '', contract_no: r.contract_no || '', order_line_id: r.order_line_id || 0,
      material_name: r.material_name || '', material_spec: r.material_spec || '',
      material_brand: r.material_brand || '', material_unit: r.material_unit || '', remarks: ''
    }));
    if (usable.length === 0) {
      box.innerHTML = '<div class="info-banner">' + this.t('ret_no_returnable') + '</div>';
      return;
    }
    const vp = usable.length > 0 && this.hasField(usable[0], 'price');
    const body = usable.map((r, i) => {
      const orig = Math.abs(Number(r.qty) || 0);
      const remain = Math.abs(Number(r.available) || 0);
      return '<tr>' +
        '<td>' + this.docEsc(r.code) + '</td><td>' + this.docEsc(r.material_category || '') + '</td><td>' + this.docEsc(r.material_name || '') + '</td><td>' + this.docEsc(r.material_spec || '') + '</td>' +
        '<td class="u-fs-xs">' + this.docEsc(r.doc_no || '') + '</td>' +
        '<td class="text-right">' + this.fmtQty(orig) + '</td>' +
        '<td class="text-right">' + this.fmtQty(Math.max(0, orig - remain)) + '</td>' +
        '<td class="text-right"><b>' + this.fmtQty(remain) + '</b></td>' +
        '<td class="u-min-w-110"><input type="number" step="0.01" min="0.01" max="' + remain +
        '" id="ib_pre_qty_' + i + '" data-ib-preq="' + i + '"></td>' +
        (vp ? '<td class="text-right">' + this.fmtMoney(r.price) + '</td>' : '') +
        '</tr>';
    }).join('');
    box.innerHTML = '<div class="pu-card">' +
      '<div class="pu-card-title"><span>02</span><div>' + this.t(isMisc ? 'ret_lines_misc' : 'ret_lines_purchase') +
      '<small>' + this.t('ret_source_preview_hint', { n: usable.length }) + '</small></div></div>' +
      '<div class="table-wrap u-scroll-280"><table><thead><tr>' +
      '<th>' + this.t('mat_code') + '</th><th>' + this.t('mat_category') + '</th><th>' + this.t('mat_name') + '</th><th>' + this.t('mat_spec') + '</th>' +
      '<th>' + this.t('ret_source_doc') + '</th>' +
      '<th class="text-right">' + this.t('ret_source_orig_qty') + '</th>' +
      '<th class="text-right">' + this.t('ret_source_returned_qty') + '</th>' +
      '<th class="text-right">' + this.t('ret_remaining_qty') + '</th>' +
      '<th>' + this.t('ret_qty') + '</th>' +
      (vp ? '<th class="text-right">' + this.t('in_price') + '</th>' : '') +
      '</tr></thead><tbody>' + body + '</tbody></table></div></div>';
  },

  // 新建退货单的可退明细数量输入（正数、min=0.01、粘贴纠正）
  ibPreQtyInput(idx, el) {
    const l = (this._ibPreloadLines || [])[idx];
    if (!l) return;
    l.qty = this.qtyInput(el);
  },

  // 退货明细数量未填：定位到第一行数量输入框；没有可填行时闪烁整块明细区
  ibFailPreloadQty(msg) {
    const first = document.querySelector('#ib-preload input[id^="ib_pre_qty_"]');
    if (first) this.failField(first.id, msg);
    else this.flagBlock('ib-preload', msg);
  },

  // 新建入库单：先选类型（采购入库需有未到货来源），再进入编辑页
  async ibNewDocPicker() {
    if (!this.can('inbound', 'manage')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    let srcs = [];
    try { srcs = await this.api('/api/purchase/inbound-sources'); } catch (e) { srcs = []; }
    const types = [
      { kind: '采购入库', name: this.t('in_purchase'), desc: this.t('ibd_new_type_purchase_desc'), ok: !!(srcs && srcs.length), reason: this.t('ibd_pick_no_source') },
      { kind: '零星入库', name: this.t('in_other'), desc: this.t('ibd_new_type_misc_desc'), ok: true },
    ];
    const rows = types.map((x, i) => {
      const hint = x.ok ? x.desc : `${x.desc} — ${x.reason}`;
      return `<tr data-ib-new-row="${x.kind}"${x.ok ? '' : ' class="u-muted-disabled"'}>
          <td class="u-w-36"><input type="radio" name="ib_new_type" id="ib_new_${i}" value="${x.kind}"${x.ok ? '' : ' disabled'}></td>
          <td><label for="ib_new_${i}" style="cursor:${x.ok ? 'pointer' : 'not-allowed'}"><b>${x.name}</b>
            <div class="u-muted-xs-mt-1">${hint}</div></label></td></tr>`;
    }).join('');
    const opened = this.showModal(this.t('ibd_add'),
      `<div class="table-wrap" id="ib-new-picker"><table><tbody>${rows}</tbody></table></div>`,
      this.t('ibd_new_next'), () => {
        const sel = document.querySelector('input[name="ib_new_type"]:checked');
        if (!sel) { this.toast(this.t('ibd_new_type_required'), 'error'); return; }
        this.closeModal();
        this.newInboundDoc(sel.value);
      });
    if (opened === false) return;
    const overlay = document.getElementById('modal-overlay');
    if (!overlay) return;
    // 整行点击 = 选中该类型（无可用来源的类型保持禁用）
    overlay.querySelectorAll('[data-ib-new-row]').forEach(tr => {
      tr.addEventListener('click', e => {
        if (e.target.tagName === 'INPUT') return;
        const r = tr.querySelector('input[type="radio"]');
        if (r && !r.disabled) { r.checked = true; r.focus(); }
      });
    });
    // 键盘：上下切换类型，回车确认，Esc 关闭（弹层内焦点丢失时也生效）
    if (!this._ibNewKeyBound) {
      this._ibNewKeyBound = true;
      document.addEventListener('keydown', e => {
        if (!document.getElementById('ib-new-picker')) return;
        if (e.key === 'Escape') { e.preventDefault(); this.closeModal(); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const list = [...document.querySelectorAll('#ib-new-picker input[name="ib_new_type"]:not(:disabled)')];
          if (!list.length) return;
          e.preventDefault();
          const cur = list.findIndex(r => r.checked);
          const next = cur === -1
            ? (e.key === 'ArrowDown' ? 0 : list.length - 1)
            : (e.key === 'ArrowDown' ? (cur + 1) % list.length : (cur - 1 + list.length) % list.length);
          list[next].checked = true;
          list[next].focus();
          return;
        }
        if (e.key === 'Enter') {
          const t = e.target;
          const onRadio = !!t && t.name === 'ib_new_type';
          // 焦点丢失（落在地面/弹层容器）时回车同样确认；输入框内回车不拦截
          if (!onRadio && t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
          e.preventDefault();
          const btn = document.getElementById('modal-confirm-btn');
          if (btn) btn.click();
        }
      });
    }
    const first = overlay.querySelector('input[name="ib_new_type"]:not(:disabled)');
    if (first) first.focus();
  },

  // ========== 新建入库单据：独立页面，不再使用首屏弹窗 ==========
  // presetType: 「采购入库」/「零星入库」由类型选择弹窗带入；「采购退货」/「零星退货」由退货模块复用本页
  // originDocNo: 由原单选择器/入库详情带入的原入库单，进入页面即带出可退明细
  async newInboundDoc(presetType, originDocNo) {
    const now = new Date();
    const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    const preset = ['采购入库', '零星入库', '采购退货', '零星退货'].includes(presetType) ? presetType : '';
    const isMiscReturn = preset === '零星退货';
    const isReturn = preset === '采购退货' || isMiscReturn;
    // 退货类单据只看 returns.manage，普通入库单看 inbound.manage
    if (!this.can(isReturn ? 'returns' : 'inbound', 'manage')) {
      this.toast(this.t('no_perm_msg'), 'error');
      return;
    }
    this._ibPreloadLines = null;
    let docNo = '';
    try {
      const next = await this.api('/api/inbound-docs/next-no?date=' + date + '&txnType=' + encodeURIComponent(preset || '采购入库'));
      docNo = next.doc_no || '';
    } catch (e) { /* 单号预览失败不阻断创建 */ }

    const suppliers = await this.api('/api/suppliers/options').catch(() => []);
    // 单头来源：采购单/合同混排，只列还有未到货行的来源（已全部到货的不出现）
    this._ibSourceList = await this.api('/api/purchase/inbound-sources').catch(() => []);
    this._ibSource = null;
    this._ibSourceLines = [];
    const sourceOptions = this.ibSourceOptionsHtml('');
    // 采购退货只认采购入库原单；零星退货只认零星入库原单
    let returnOrigins = [];
    if (isReturn) {
      returnOrigins = await this.api(isMiscReturn ? '/api/returns/misc/origins' : '/api/returns/purchase/origins').catch(() => []);
    }
    this._ibReturnOrigins = returnOrigins || [];
    this._ibReturnTier = 'inbound';
    const returnFields = isReturn ? this.ibReturnOriginFieldHtml(originDocNo || '') : '';
    const supOptions = this.ibSupplierOptionsHtml(suppliers);
    // 类型已在入口选定：编辑页只读展示，避免两处都能改造成不一致
    const typeVal = preset || '采购入库';
    const typeText = typeVal === '采购退货' ? this.t('in_return')
      : typeVal === '零星退货' ? this.t('in_misc_return')
        : typeVal === '零星入库' ? this.t('in_other') : this.t('in_purchase');
    const typeField = `<div class="form-group"><label>${preset.indexOf('退货') >= 0 ? this.t('ibd_doc_type') : this.t('ibd_type')}</label><input id="ib_f_type_text" value="${typeText}" readonly><input type="hidden" id="ib_f_txn_type" value="${typeVal}"></div>`;
    const pageTitle = isReturn ? this.t(isMiscReturn ? 'ret_new_misc' : 'ret_new_purchase') : this.t('ibd_add');

    this.setMain(this.pageWrap(this.icon('plus', 'icon--title') + ' ' + pageTitle, this.t('ibd_create_hint'), '',
      `<div class="data-page" id="ib-new-root">
        <div class="pu-edit-bar">
          <span class="action-link" data-act="backToInboundList">← ${this.t('ibd_back_list')}</span>
          ${this.ibdStatusBadge('draft')}
        </div>
        <div class="pu-card">
          <div class="pu-card-title"><span>01</span><div>${this.t('pu_section_header')}</div></div>
          <div class="form-grid u-max-none">
            <div class="form-group"><label>${this.t('ibd_no')}</label><input id="ib_f_no" value="${docNo}" readonly placeholder="${this.t('ibd_no_auto_hint')}"></div>
            <div class="form-group"><label>${this.t('ibd_date')} *</label><input id="ib_f_date" type="date" value="${date}"></div>
            ${typeField}
            <div class="form-group"><label id="ib_f_supplier_label">${this.t(isMiscReturn ? 'ibd_source_unit' : 'ibd_supplier')}${isMiscReturn ? '' : ' *'}</label><input id="ib_f_supplier" list="ib_sup_list" autocomplete="off"${isMiscReturn ? ' readonly' : ''}><datalist id="ib_sup_list">${supOptions}</datalist><div class="form-error" id="ib_f_supplier_error"></div><div class="form-note" id="ib_f_supplier_note"></div></div>
            <div class="form-group"><label>${this.t('ibd_handler')}</label><input id="ib_f_handler" value="${this.user?.name || this.user?.username || ''}"></div>
            <div class="form-group" id="ib_f_source_wrap"><label>${this.t('ibd_source')} *</label><select id="ib_f_source"><option value="">${this.t('ibd_src_pick')}</option>${sourceOptions}</select></div>
            <div class="form-group" id="ib_f_source_refs_wrap"><label>${this.t('ibd_source_refs')}</label><input id="ib_f_source_refs" readonly${this.roPlaceholder()}></div>
            ${returnFields}
            <div class="form-group u-full"><label>${this.t('ibd_remarks')}</label><textarea id="ib_f_remarks" rows="2"></textarea></div>
          </div>
        </div>
        <div id="ib-preload"></div>
        <div class="form-note ib-create-hint" id="ib_create_hint">${this.t('ibd_create_gate_hint')}</div>
        <div class="pu-edit-actions">
          <button class="btn btn-outline" data-act="backToInboundList">${this.t('cancel')}</button>
          <button class="btn btn-primary" data-act="createInboundDoc">${this.t('pu_create_and_add')}</button>
        </div>
      </div>`));
    this.ibOnTypeChange();
    // 新建页根容器 click 委托（闭包守卫：同一 DOM 节点只绑一次）
    const newRoot = document.getElementById('ib-new-root');
    if (newRoot) newRoot.addEventListener('click', this._ibNewRootActHandler || (this._ibNewRootActHandler = (e) => {
      const a = e.target.closest('[data-act]');
      if (!a) return;
      e.stopPropagation();
      e.preventDefault();
      switch (a.dataset.act) {
        case 'backToInboundList': App.backToInboundList(); break;
        case 'createInboundDoc': App.createInboundDoc(); break;
      }
    }));
  },

  // 空内容门槛的就地提示：把「为什么没建单」贴在按钮上方，而不是弹到屏幕右上角。
  // 文案保持「怎么才能建单」，只把颜色转为告警并轻微抖动一次，避免用户反复点击无反馈。
  ibShowCreateHint() {
    const box = document.getElementById('ib_create_hint');
    if (box) {
      box.classList.add('is-warn');
      box.classList.remove('is-shake');
      void box.offsetWidth; // 重启动画
      box.classList.add('is-shake');
    }
    const el = document.getElementById('ib_f_supplier') || document.getElementById('ib_f_remarks');
    if (el) el.focus();
  },

  // 入库类型切换：采购入库显示来源（采购单/合同二选一）；零星入库只保留可空的「来源单位」
  // 采购退货不需要来源预载，避免误带「未到货明细」
  ibOnTypeChange() {
    const type = document.getElementById('ib_f_txn_type')?.value || '采购入库';
    const isOther = type === '零星入库';
    const isMiscReturn = type === '零星退货';
    const isReturn = type === '采购退货' || isMiscReturn;
    const hideSource = isOther || isReturn;
    const label = document.getElementById('ib_f_supplier_label');
    const input = document.getElementById('ib_f_supplier');
    const srcWrap = document.getElementById('ib_f_source_wrap');
    const refsWrap = document.getElementById('ib_f_source_refs_wrap');
    const srcEl = document.getElementById('ib_f_source');
    const refsEl = document.getElementById('ib_f_source_refs');
    const box = document.getElementById('ib-preload');
    if (label) label.textContent = (isOther || isMiscReturn) ? this.t('ibd_source_unit') : this.t('ibd_supplier') + ' *';
    if (input) {
      input.placeholder = (isOther || isMiscReturn) ? this.t('ibd_source_unit_ph') : '';
      input.readOnly = isMiscReturn;
      this.clearFieldError('ib_f_supplier');
    }
    if (srcWrap) srcWrap.style.display = hideSource ? 'none' : '';
    if (refsWrap) refsWrap.style.display = hideSource ? 'none' : '';
    if (hideSource) {
      if (srcEl) srcEl.value = '';
      if (refsEl) refsEl.value = '';
      this._ibSource = null;
      this._ibSourceLines = [];
      this._ibPreloadLines = null;
      if (box) box.innerHTML = '';
    }
    // 退货：先选原入库单，选中后带出可退明细
    if (isReturn) {
      this.ibOnReturnOriginChange();
    }
  },

  // 来源下拉：采购单/合同分组混排，只含「还有未到货行」的来源；当前单据的来源即使已完成也保留
  ibSourceOptionsHtml(currentVal) {
    const cur = String(currentVal || '');
    const list = (this._ibSourceList || []).slice();
    if (cur && !list.some(s => `${s.kind}:${s.no}` === cur)) {
      const i = cur.indexOf(':');
      list.push({ kind: cur.slice(0, i), no: cur.slice(i + 1), supplier: '', pending_lines: 0, refs: [], _completed: true });
    }
    const group = (kind, labelKey) => {
      const items = list.filter(s => s.kind === kind);
      if (!items.length) return '';
      return `<optgroup label="${this.t(labelKey)}">` + items.map(s => {
        const val = `${s.kind}:${s.no}`;
        const suffix = s._completed ? this.t('ibd_src_completed') : this.t('ibd_src_pending', { n: s.pending_lines });
        return `<option value="${this.docEsc(val)}"${val === cur ? ' selected' : ''}>${this.docEsc(s.no)}` +
          `${s.supplier ? ' · ' + this.docEsc(s.supplier) : ''} · ${suffix}</option>`;
      }).join('') + '</optgroup>';
    };
    return group('po', 'ibd_src_group_po') + group('contract', 'ibd_src_group_contract');
  },

  // 供应商下拉：统一取供应商档案（含停用标记）与历史单据里出现的历史值
  ibSupplierOptionsHtml(list) {
    return (list || []).map(s => {
      const name = typeof s === 'string' ? s : (s && s.name) || '';
      if (!name) return '';
      const tag = (s && s.status === 'disabled') ? this.t('sup_disabled_tag')
        : (s && s.historical ? this.t('sup_historical_tag') : '');
      return `<option value="${this.docEsc(name)}"${tag ? ` label="${this.docEsc(tag)}"` : ''}></option>`;
    }).join('');
  },

  // 只读派生的另一侧：选采购单显示涉及的合同，选合同显示覆盖的采购单
  // 与来源字段同源：优先用已加载的来源全量行（含已到齐行）反推，其次用来源候选上的 refs，最后用单头兜底
  ibSourceRefsText() {
    if (!this._ibSource) return '';
    const kind = this._ibSource.kind;
    const lines = this._ibSourceLines || [];
    const fromLines = lines.map(l => (kind === 'po' ? (l.contract_no_eff || l.contract_no) : l.po_no));
    let refs = [...new Set(fromLines.map(v => String(v || '').trim()).filter(Boolean))].sort();
    if (!refs.length) {
      const src = (this._ibSourceList || []).find(s => s.kind === kind && s.no === this._ibSource.no);
      if (src && src.refs && src.refs.length) refs = src.refs.slice();
    }
    if (!refs.length) {
      const d = this._ibDetail || {};
      const head = kind === 'po' ? d.contract_no : d.po_no;
      if (String(head || '').trim()) refs = [String(head).trim()];
    }
    return refs.join('、') || '—';
  },

  // 编辑态切换来源：先算失配行，确认后只标记不删行、不清数量
  async ibOnEditSourceChange(el) {
    const d = this._ibDetail;
    if (!d || d.status !== 'draft' || d.txn_type !== '采购入库') return;
    const raw = el?.value || '';
    const prev = this._ibSource ? `${this._ibSource.kind}:${this._ibSource.no}` : '';
    const sep = raw.indexOf(':');
    const next = raw ? { kind: raw.slice(0, sep), no: raw.slice(sep + 1) } : null;
    if (!next) {
      this._ibSource = null;
      this._ibSourceLines = [];
      (this._ibEditLines || []).forEach(l => { l._outOfScope = false; });
      this.renderInboundEdit();
      return;
    }
    let lines = [];
    try {
      const qs = next.kind === 'po' ? 'poNo=' : 'contractNo=';
      lines = await this.api('/api/purchase/inbound-scope-lines?' + qs + encodeURIComponent(next.no));
    } catch (e) { this.toast(e.message, 'error'); el.value = prev; return; }
    const mismatch = this.ibMismatchLines(lines);
    if (!mismatch.length) { this.ibApplySource(next, lines); return; }
    const text = mismatch.map(({ l, i }) => `${i + 1}. ${this.docEsc(l.code || '—')} × ${this.fmtQty(l.qty)}`).join('<br>');
    this.confirmDialog(this.t('ibd_switch_mismatch_title'),
      `${this.t('ibd_switch_mismatch')}<br>${text}`,
      () => this.ibApplySource(next, lines, mismatch),
      () => { el.value = prev; }, 'primary');
  },

  ibMismatchLines(lines) {
    const ids = new Set((lines || []).map(x => Number(x.id)));
    const codes = new Set((lines || []).map(x => String(x.code)));
    return (this._ibEditLines || []).map((l, i) => ({ l, i })).filter(({ l }) => {
      if (Number(l.origin_line_id) > 0) return false;
      const oid = Number(l.order_line_id) || 0;
      if (oid > 0) return !ids.has(oid);
      return l.code ? !codes.has(l.code) : false;
    });
  },

  ibApplySource(next, lines, mismatch) {
    this._ibSource = next;
    this._ibSourceLines = lines || [];
    const outIds = new Set((mismatch || []).filter(({ l }) => Number(l.order_line_id) > 0).map(({ l }) => Number(l.order_line_id)));
    const outCodes = new Set((mismatch || []).filter(({ l }) => !Number(l.order_line_id)).map(({ l }) => l.code));
    (this._ibEditLines || []).forEach(l => {
      l._outOfScope = Number(l.order_line_id) > 0 ? outIds.has(Number(l.order_line_id)) : outCodes.has(l.code);
    });
    this.renderInboundEdit();
  },

  // 新建页是否有实质内容：任一带物料的明细行，或单头关键字段（供应商/来源/备注/原单）任一非空
  ibNewPageHasContent() {
    const rows = this._ibPreloadLines || [];
    if (rows.some(l => String(l.code || '').trim())) return true;
    if (document.querySelectorAll('#ib-preload tbody tr').length > 0) return true;
    const supplier = (document.getElementById('ib_f_supplier')?.value || '').trim();
    const source = (document.getElementById('ib_f_source')?.value || '').trim()
      || (this._ibSource && this._ibSource.no) || '';
    const remarks = (document.getElementById('ib_f_remarks')?.value || '').trim();
    const origin = (document.getElementById('ib_f_origin_doc')?.value || '').trim();
    return !!(supplier || source || remarks || origin);
  },

  // 离开编辑页前处理占位空草稿：零明细且单头无关键字段时自动删除（更正草稿不在此列）
  async ibDropEmptyDraftOnLeave() {
    const d = this._ibDetail;
    const docNo = this._ibDocNo;
    if (!d || !docNo || d.status !== 'draft') return false;
    if (String(d.corrects_doc_no || '').trim()) return false;
    if ((this._ibEditLines || []).length > 0) return false;
    const supplier = (document.getElementById('ib_e_supplier')?.value || '').trim();
    const source = (document.getElementById('ib_e_source')?.value || '').trim();
    const remarks = (document.getElementById('ib_e_remarks')?.value || '').trim();
    const origin = (document.getElementById('ib_e_origin_doc')?.value || '').trim()
      || String(d.origin_doc_no || '').trim();
    if (supplier || source || remarks || origin) return false;
    try {
      await this.api('/api/inbound-docs/' + encodeURIComponent(docNo), 'DELETE');
      this.toast(this.t('empty_draft_not_saved'));
    } catch (e) {
      return false; // 删除失败不阻断返回
    }
    this._ibDocNo = '';
    this._ibDetail = null;
    this._ibEditLines = [];
    this._ibCorrection = null;
    return true;
  },

  // 更正草稿：行数/数量/单价与原单完全一致且单头（仅备注可改）未改动
  ibCorrectionUnchanged() {
    const corr = this._ibCorrection;
    if (!corr) return false;
    const cur = corr.current || {};
    const curPrice = corr.currentPrice || {};
    const keys = Object.keys(cur);
    const lines = this.ibSelectedEditLines();
    if (lines.length !== keys.length) return false;
    for (const l of lines) {
      const k = this.ibCorrKey(l);
      if (!(k in cur)) return false;
      if (Math.abs(Number(l.qty) - Number(cur[k])) > 1e-9) return false;
      // 单价变化也算改动（零星入库更正可改价；其他类型单价只读、两边一致，不影响判定）
      if (k in curPrice) {
        const now = Number(l.price);
        if (Number.isFinite(now) && Math.abs(now - Number(curPrice[k])) > 1e-9) return false;
      }
    }
    const remarksNow = (document.getElementById('ib_e_remarks')?.value || '').trim();
    // 基线：原单备注，或创建更正草稿时自动写入的「更正自 XXX」标记
    const baseline = new Set([String(corr.originalRemarks || '').trim()]);
    if (String(corr.originalDocNo || '').trim()) baseline.add('更正自 ' + String(corr.originalDocNo).trim());
    return baseline.has(remarksNow);
  },

  async createInboundDoc() {
    // 空草稿不落地：没有任何明细行，且单头关键字段（供应商/来源/备注）全空时不建单
    if (!this.ibNewPageHasContent()) {
      this.ibShowCreateHint();
      // 提示必须落到具体输入框，否则用户不知道该填哪里
      const first = ['ib_f_supplier', 'ib_f_remarks'].find(id => {
        const el = document.getElementById(id);
        return el && !String(el.value || '').trim();
      }) || 'ib_f_supplier';
      this.failField(first, this.t('empty_draft_not_saved'));
      return;
    }
    if (!this.validateForm({ ib_f_date: [{ rule: 'required' }] })) return;
    const txnType = document.getElementById('ib_f_txn_type')?.value;
    const isMiscReturn = txnType === '零星退货';
    const isReturn = txnType === '采购退货' || isMiscReturn;
    if (txnType === '采购入库' && !this._ibSource) {
      this.failField('ib_f_source', this.t('ibd_source_required_first'));
      return;
    }
    const body = {
      doc_no: document.getElementById('ib_f_no')?.value || '',
      date: document.getElementById('ib_f_date')?.value,
      txn_type: txnType,
      supplier: isMiscReturn ? '' : document.getElementById('ib_f_supplier')?.value?.trim(),
      handler: document.getElementById('ib_f_handler')?.value.trim(),
      po_no: this._ibSource && this._ibSource.kind === 'po' ? this._ibSource.no : '',
      contract_no: this._ibSource && this._ibSource.kind === 'contract' ? this._ibSource.no : '',
      remarks: document.getElementById('ib_f_remarks')?.value.trim()
    };
    if (isReturn) {
      if (!isMiscReturn && !this.validateForm({ ib_f_supplier: [{ rule: 'required' }] })) return;
      body.return_tier = 'inbound';
      body.origin_doc_no = document.getElementById('ib_f_origin_doc')?.value || '';
      if (!body.origin_doc_no) { this.failField('ib_f_origin_doc', this.t('ret_origin_inbound_required')); return; }
      if (!this._ibPreloadLines || this._ibPreloadLines.length === 0) {
        this.flagBlock('ib-preload', this.t('ret_no_returnable'));
        return;
      }
      const chosen = (this._ibPreloadLines || []).filter(l => parseFloat(l.qty) > 0);
      if (chosen.length === 0) { this.ibFailPreloadQty(this.t('ret_qty_required')); return; }
      for (const l of chosen) {
        if (parseFloat(l.qty) > Number(l.max_qty || 0) + 1e-9) {
          const i = (this._ibPreloadLines || []).indexOf(l);
          this.failField('ib_pre_qty_' + i, this.t('ret_qty_over_available', { n: 1, max: this.fmtQty(l.max_qty) }));
          return;
        }
      }
      const canEditPrice = this.canEditPrice();
      body.lines = chosen.map(l => {
        const o = {
          code: l.code, qty: parseFloat(l.qty),
          origin_line_id: l.origin_line_id, po_no: l.po_no || '', contract_no: l.contract_no || '',
          remarks: l.remarks || ''
        };
        // 无 price:edit：不提交单价，服务端按原行/订单价推导
        if (canEditPrice) o.price = Number(l.price) || 0;
        return o;
      });
    }
    try {
      const r = await this.api('/api/inbound-docs', 'POST', body);
      this.toast(this.t('ibd_created'));
      // 退货单：明细已随创建提交，直接进入编辑页复核
      if (isReturn) await this.editInboundDoc(r.doc_no);
      else await this.editInboundDoc(r.doc_no, this._ibPreloadLines || []);
    } catch (e) { this.toast(e.message, 'error'); }
  },

  // 来源联动提示：不静默覆盖用户已填的供应商
  ibSetSupplierNote(msg) {
    const el = document.getElementById('ib_f_supplier_note');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('show', !!msg);
  },

  ibClearSupplierNote() {
    this.ibSetSupplierNote('');
    this.clearFieldError('ib_f_supplier');
  },

  // 用户手改供应商：与已选来源的供应商不一致时明确提示，不静默处理
  ibSupplierChanged(el) {
    el.dataset.auto = '';
    this.ibClearSupplierNote();
    if (!this._ibSource) return;
    const src = (this._ibSourceList || []).find(s => s.kind === this._ibSource.kind && s.no === this._ibSource.no);
    const sup = String((src && src.supplier) || '').trim();
    const cur = el.value.trim();
    if (sup && cur && cur !== sup) {
      this.ibSetSupplierNote(this.t('ib_source_supplier_kept', { source: sup, value: cur }));
    }
  },

  // 新建入库单：选择来源（采购单/合同）后，自动带出该来源下全部未到货明细（数量留空）
  // 手选采购单/合同后把供应商带到单头（采购单与合同都用 inbound-sources 的 supplier 字段）。
  // 只补空值或仍为自动带入的值；用户手填后保留并给出明确提示，不静默替换。
  ibApplySourceSupplier(src) {
    const input = document.getElementById('ib_f_supplier');
    if (!input) return;
    const sup = String((src && src.supplier) || '').trim();
    const cur = input.value.trim();
    if (!sup) {
      if (!cur) this.ibSetSupplierNote(this.t('ib_source_supplier_empty'));
      return;
    }
    if (!cur || input.dataset.auto === '1') {
      input.value = sup;
      input.dataset.auto = '1';
      this.ibSetSupplierNote('');
      return;
    }
    if (cur !== sup) {
      this.ibSetSupplierNote(this.t('ib_source_supplier_kept', { source: sup, value: cur }));
    }
  },

  async ibOnSourceChange() {
    const srcEl = document.getElementById('ib_f_source');
    const refsEl = document.getElementById('ib_f_source_refs');
    const box = document.getElementById('ib-preload');
    const raw = srcEl?.value || '';
    // 请求序号：快速切换来源时只允许最新一次响应写回，避免旧响应覆盖新选择
    const token = (this._ibSourceToken || 0) + 1;
    this._ibSourceToken = token;
    this._ibPreloadLines = null;
    this._ibSourceLines = [];
    const sep = raw.indexOf(':');
    this._ibSource = raw ? { kind: raw.slice(0, sep), no: raw.slice(sep + 1) } : null;
    if (refsEl) refsEl.value = '';
    if (!box) return;
    box.innerHTML = '';
    if (!this._ibSource) return;
    const src = (this._ibSourceList || []).find(s => s.kind === this._ibSource.kind && s.no === this._ibSource.no);
    if (refsEl && src) refsEl.value = (src.refs || []).join('、') || '—';
    this.ibApplySourceSupplier(src);

    const qs = this._ibSource.kind === 'po'
      ? 'poNo=' + encodeURIComponent(this._ibSource.no)
      : 'contractNo=' + encodeURIComponent(this._ibSource.no);
    let lines = [];
    try { lines = await this.api('/api/purchase/inbound-scope-lines?' + qs); }
    catch (e) {
      if (token !== this._ibSourceToken) return;
      // 保留用户已选来源与已填供应商，只提示联动失败
      const msg = this.t('ib_source_link_failed', { msg: e.message });
      box.innerHTML = `<div class="info-banner">${this.docEsc(msg)}</div>`;
      this.setFieldError('ib_f_supplier', msg);
      this.toast(msg, 'error');
      return;
    }
    if (token !== this._ibSourceToken) return;
    this._ibSourceLines = lines || [];
    // 来源明细到位后按同一数据源刷新「关联（只读）」，避免只依赖候选清单导致空白
    if (refsEl) refsEl.value = this.ibSourceRefsText();
    const pending = (this._ibSourceLines || []).filter(l => Number(l.unreceived_qty) > 0);
    this._ibPreloadLines = pending.map(l => ({
      order_line_id: l.id,
      code: l.code,
      contract_no: l.contract_no_eff || '',
      po_no: l.po_no || '',
      material_name: l.material_name || '',
      material_spec: l.material_spec || '',
      material_brand: l.material_brand || '',
      material_unit: l.material_unit || '',
      qty: '',
      price: Number(l.order_price) || 0,
      remarks: ''
    }));
    this.ibRenderPreload(pending);
  },

  ibRenderPreload(pending) {
    const box = document.getElementById('ib-preload');
    if (!box) return;
    if (!pending.length) {
      box.innerHTML = `<div class="info-banner">${this.t('ibd_no_unreceived_lines')}</div>`;
      return;
    }
    box.innerHTML = `<div class="pu-card">
      <div class="pu-card-title"><span>02</span><div>${this.t('pu_next_add_lines')}<small>${this.t('ibd_next_add_lines_hint', { n: pending.length })}</small></div></div>
      <div class="table-wrap u-scroll-280"><table><thead><tr>
        <th>${this.t('mat_code')}</th><th>${this.t('mat_name')}</th><th>${this.t('mat_spec')}</th>
        <th>${this.t('in_contract')}</th><th class="text-right">${this.t('pu_order_qty')}</th>
        <th class="text-right">${this.t('pu_received_qty')}</th><th class="text-right">${this.t('pu_unreceived_qty')}</th>
      </tr></thead><tbody>${pending.map(l => `<tr>
        <td>${this.docEsc(l.code)}</td><td>${this.docEsc(l.material_name || '')}</td><td>${this.docEsc(l.material_spec || '')}</td>
        <td class="u-fs-xs">${this.docEsc(l.contract_no_eff || '')}</td>
        <td class="text-right">${this.fmtQty(l.order_qty)}</td>
        <td class="text-right">${this.fmtQty(l.received_qty)}</td>
        <td class="text-right"><b>${this.fmtQty(l.unreceived_qty)}</b></td>
      </tr>`).join('')}</tbody></table></div>
    </div>`;
  },

  // ========== 详情栏（对齐采购：点行原地展开，不再整页跳转） ==========
  // 对外入口保持不变，供采购模块「入库单」链接跳转使用
  async openInboundDoc(docNo) {
    if (!docNo) return;
    const s = this.ibState();
    s.sel = docNo;
    if (this.currentPage !== 'inbound' || !document.getElementById('ib-root')) {
      // 由 renderInbound 统一重取列表、定位并展开该单详情
      this._ibRevealDoc = docNo;
      return this.gotoPage('inbound');
    }
    // 同页内操作后打开单据：先刷新列表，避免列表/详情状态不一致
    await this.loadInboundList();
    await this.ibRevealDoc(docNo);
    await this.ibOpen(docNo);
    this.docRowFlash('ib-scroll', 'tr[data-ra="inbound"][data-id="' + CSS.escape(String(docNo)) + '"]');
  },

  // 跨模块定位时才需要全量快照（只在当前页里找不到目标单据的极小概率场景拉一次）
  async ibEnsureAllDocs() {
    if (this._ibAllDocs) return this._ibAllDocs;
    try { this._ibAllDocs = await this.api('/api/inbound-docs?includeHistory=1'); }
    catch (e) { this._ibAllDocs = []; }
    return this._ibAllDocs;
  },

  // 按单据真实状态把行定位到列表：对齐业务类型 → 必要时清掉挡住该行的筛选 → 翻到该行所在页
  async ibRevealDoc(docNo) {
    const all = await this.ibEnsureAllDocs();
    const row = all.find(r => r.doc_no === docNo);
    if (!row) return false;
    const s = this.ibState();
    // 业务类型下拉对齐到该行；作废单已常显，不需要再切「作废记录」
    const want = row.txn_type || '';
    s.type = this.ibTypeDefs().some(d => d[0] === want) ? want : '';
    if (!this.ibVisibleRows(all).some(r => r.doc_no === docNo)) {
      s.f = { kw: '', from: '', to: '' };
      s.kpi = '';
    }
    // 类型下拉与被清空的筛选条件一并回填到控件
    this.ibRenderFilters();
    const st = this.getTableState('inbound');
    st.page = 1;
    const rows = this.sortData(this.ibVisibleRows(all), st.sortKey, st.sortDir);
    const idx = rows.findIndex(r => r.doc_no === docNo);
    if (idx >= 0) st.page = Math.floor(idx / st.pageSize) + 1;
    await this.ibRefreshList();
    return true;
  },

  // 跳转定位后：滚动到列表中的单据行并短暂高亮（各模块共用）
  docRowFlash(scrollId, selector) {
    const box = document.getElementById(scrollId);
    const row = box && box.querySelector(selector);
    if (!row) return;
    if (row.scrollIntoView) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.remove('doc-jump-flash');
    void row.offsetWidth;
    row.classList.add('doc-jump-flash');
    setTimeout(() => row.classList.remove('doc-jump-flash'), 1800);
  },

  // ========== 跨单据互链：跳转与返回 ==========
  // kind: inbound | returns | outbound；fromKind/fromDoc 为来源单据，用于目标页显示「返回」按钮
  async crossDocJump(kind, docNo, fromKind, fromDoc) {
    if (!docNo) return;
    this._linkBack = (fromKind && fromDoc) ? { fromKind, fromDoc, toKind: kind, toDoc: docNo } : null;
    if (kind === 'inbound') return this.openInboundDoc(docNo);
    if (kind === 'outbound') return this.openOutboundDoc(docNo);
    return this.openReturnDoc(docNo);
  },

  async ibOpen(docNo) {
    const s = this.ibState();
    if (s.sel !== docNo) { s.dt = 'lines'; s.lq = ''; s.ex = new Set(); }
    s.sel = docNo;
    this._ibDocNo = docNo;
    this._ibDetail = null;
    this._ibDetailCache[docNo] = { loading: true };
    this.ibRenderList();
    this.ibRenderInspector();
    try {
      const d = await this.api('/api/inbound-docs/' + encodeURIComponent(docNo));
      this._ibDetailCache[docNo] = { d };
      this._ibDetail = d;
    } catch (e) {
      this._ibDetailCache[docNo] = { error: e.message };
    }
    if (this.ibState().sel !== docNo) return;
    this.ibRenderInspector();
  },

  async ibCloseInspector() {
    const s = this.ibState();
    const prev = s.sel;
    s.sel = null; s.wide = false;
    if (this.isStale('inbound')) {
      // 详情栏开着期间发生过写操作：关闭前补拉一次列表，避免回到旧数据
      await this.loadInboundList();
    } else {
      this.ibRenderList();
    }
    this.ibRenderInspector();
    if (prev) {
      const el = document.querySelector(`#ib-scroll [data-ib="open"][data-id="${CSS.escape(String(prev))}"]`);
      if (el) el.focus();
    }
  },

  // 退货类单据的权限归属 returns 模块，其余归 inbound
  ibPermModule(d) {
    return d && ['采购退货', '零星退货'].includes(d.txn_type) ? 'returns' : 'inbound';
  },

  ibRenderInspector() {
    const s = this.ibState();
    const box = document.getElementById('ib-insp');
    const split = document.getElementById('ib-split');
    if (!box || !split) return;
    if (!s.sel) {
      box.hidden = true; box.innerHTML = '';
      split.classList.remove('open', 'wide');
      return;
    }
    box.hidden = false;
    split.classList.add('open');
    split.classList.toggle('wide', s.wide);
    const rec = this._ibDetailCache[s.sel];
    if (!rec || rec.loading) { box.innerHTML = `${this.skeleton('detail')}`; return; }
    if (rec.error) { box.innerHTML = `<div class="pu-empty">${this.docEsc(rec.error)}</div>`; return; }
    const d = rec.d;
    const lines = d.lines || [];
    const logs = d.logs || [];
    if (!['lines', 'logs', 'related'].includes(s.dt)) s.dt = 'lines';

    // 更正草稿标记在底部操作区计算（依赖 isDraft）
    const typeLabel = this.ibTypeLabel(d.txn_type);
    const isMiscReturn = d.txn_type === '零星退货';
    const isAnyReturn = isMiscReturn || d.txn_type === '采购退货';
    // metaRows：[label, value, extraAttr?] — extraAttr 用于运行时可能更新的字段（如供应商）
    const metaRows = [
      [this.t('ibd_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at)],
      [isMiscReturn ? this.t('ibd_source_unit') : this.t('ibd_supplier'), isMiscReturn ? d.source_unit : d.supplier, 'id="ib_d_supplier" data-ib-field="supplier"'],
      [this.t('ibd_handler'), d.handler],
      [this.t('in_po_no'), d.po_no],
      [this.t('in_contract'), d.contract_no],
      [this.t('ibd_created_by'), d.created_by],
      [this.t('ibd_created_at'), this.fmtDateTime(d.created_at)],
    ];
    if (d.confirmed_by) metaRows.push([this.t('ibd_confirmed_by'), d.confirmed_by]);
    if (d.confirmed_at) metaRows.push([this.t('ibd_confirmed_at'), this.fmtDateTime(d.confirmed_at)]);
    if (d.status === 'voided') {
      metaRows.push([this.t('ibd_voided_at'), this.fmtDateTime(d.voided_at)]);
      metaRows.push([this.t('ibd_voided_by'), d.voided_by]);
    }
    metaRows.push([this.t('ibd_remarks'), d.remarks]);

    const relatedReturns = Array.isArray(d.related_returns) ? d.related_returns : [];
    // 页签顺序统一：明细 → 关联退货单 → 操作日志（日志永远最后）
    // 关联页签恒显示（第二步统一口径），无数据时面板内给空态文案
    const tabs = [
      ['lines', this.t('ibd_tab_lines'), lines.length],
      ['related', this.t('ibd_tab_related_returns'), relatedReturns.length],
      ['logs', this.t('pu_tab_logs'), logs.length],
    ];

    // 底部操作条：业务操作 → 只读输出（打印/导出） → 修改 → 删除（高危固定最右）
    const isDraft = d.status === 'draft';
    const isCorrDraft = isDraft && !!String(d.corrects_doc_no || '');
    const permMod = this.ibPermModule(d);
    // 更正草稿：correct 或 void 都可继续编辑（void-only 用户删空明细后零行确认作废）
    const canCorrDraft = this.can(permMod, 'correct') || this.can(permMod, 'void');
    const canEditDoc = isCorrDraft ? canCorrDraft : this.can(permMod, 'manage');
    const canPost = this.can(permMod, 'post');
    const canCorrect = canCorrDraft;
    let foot = '';
    if (isDraft && canEditDoc) {
      if (isCorrDraft) {
        foot += `<button type="button" class="btn btn-primary" data-ib="e-doc">${this.t('ibd_corr_continue')}</button>`;
      } else {
        foot += `<button type="button" class="btn btn-outline" data-ib="e-doc">${lines.length ? this.t('ibd_edit') : '+ ' + this.t('ibd_add_line')}</button>`;
      }
    }
    // 过账是独立动作：只有 post 权限才出现确认入口
    if (isDraft && !isCorrDraft && lines.length && canPost) {
      foot += `<button type="button" class="btn btn-primary" data-ib="confirm">${this.t(isAnyReturn ? 'ibd_confirm_return' : 'ibd_confirm')}</button>`;
    }
    foot += `<button type="button" class="btn btn-outline" data-ib="print">${this.t('doc_print')}</button>`;
    foot += `<button type="button" class="btn btn-outline" data-ib="export">${this.t('doc_export')}</button>`;
    // 入库单详情直达退货（退货单自身不重复出现）
    if (!isAnyReturn && d.status === 'posted' && this.can('returns', 'manage')) {
      foot += `<button type="button" class="btn btn-outline" data-ib="to-return">${this.t('ret_from_inbound')}</button>`;
    }
    // 更正入口：已过账、非更正草稿、未被更正过（作废单不可再更正）
    if (!isCorrDraft && d.correction && d.correction.eligible && canCorrect) {
      foot += `<button type="button" class="btn btn-outline" data-ib="correct">${this.t('ibd_corr')}</button>`;
    }
    if (isDraft && this.can(permMod, 'delete')) {
      foot += `<button type="button" class="btn btn-danger" data-ib="del">${lines.length ? this.t('ibd_delete_draft') : this.t('ibd_delete_empty')}</button>`;
    }

    // —— 详情卡结构：docInspShell（ui-kit 公共骨架）——
    box.innerHTML = this.docInspShell({
      bodyPrefix: `<button type="button" class="btn btn-outline btn-sm pu-mback" data-ib="icl">← ${this.t('pu_back_list')}</button> ${this.crossLinkBackBtn('inbound', d.doc_no)}`,
      headTypeLabel: typeLabel,
      headDocNo: this.docEsc(d.doc_no),
      revisionBadgeHtml: this.docRevisionBadge(d.doc_no),
      statusBadgeHtml: this.ibdStatusBadge(d.status),
      navHtml: this.docNavHtml(),
      wideOn: s.wide,
      toggleWideAttr: 'data-ib="wide"',
      closeAttr: 'data-ib="icl"',
      metaRows: metaRows,
      bannerHtml: this.ibCorrectionBarHtml(d),
      tabs: tabs,
      activeTab: s.dt,
      tabDataPrefix: 'ib',
      tabAction: 'dt',
      panelId: 'ib-dpanel',
      footHtml: foot,
    });
    this.ibRenderDetailPanel();
    this.pinPager('ib-pager');
  },

  // 更正留痕条：作废原单 ↔ 新单双向跳转；更正草稿可继续编辑
  ibCorrectionBarHtml(d) {
    const c = d.correction || {};
    // 作废提示走公共形态（与出库/退货/查询中心一致），不再混在更正条里
    const voided = d.status === 'voided'
      ? this.docVoidBannerHtml(d, String(d.corrected_by_doc_no || '')
        ? `<button type="button" class="pu-lk" data-ib="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button>`
        : '')
      : '';
    const parts = [];
    if (String(d.corrects_doc_no || '')) {
      parts.push(`<span>${this.t('ibd_corr_from')} <button type="button" class="pu-lk" data-ib="open" data-id="${this.docEsc(d.corrects_doc_no)}">${this.docEsc(d.corrects_doc_no)}</button></span>`);
    } else if (String(d.corrected_by_doc_no || '') && d.status !== 'voided') {
      parts.push(`<span>${this.t('ibd_corr_to')} <button type="button" class="pu-lk" data-ib="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button></span>`);
    }
    if (c.has_draft && String(c.draft_doc_no || '') && (this.can(this.ibPermModule(d), 'correct') || this.can(this.ibPermModule(d), 'void'))) {
      parts.push(`<span>${this.t('ibd_corr_draft_link')} <button type="button" class="pu-lk" data-ib="open" data-id="${this.docEsc(c.draft_doc_no)}">${this.docEsc(c.draft_doc_no)}</button></span>`);
    }
    return voided + (parts.length ? `<div class="ui-note ui-note--info">${parts.join('<i>·</i>')}</div>` : '');
  },


  ibRenderDetailPanel() {
    const s = this.ibState();
    const box = document.getElementById('ib-dpanel');
    if (!box) return;
    const rec = this._ibDetailCache[s.sel];
    if (!rec || !rec.d) { box.innerHTML = ''; return; }
    const d = rec.d;
    if (s.dt === 'lines') return this.ibRenderLinesBody();
    if (s.dt === 'related') return this.ibRenderRelatedReturns(d);
    box.innerHTML = this.ibLogsPanel(d.logs || []);
  },

  // 关联单据行：一单一行（宽屏单行；窄栏自动折为两行）——六处关联列表共用
  // o.doc 必须是被渲染的那张单（类型/状态都取它自己的字段，不能取当前单据）
  relatedDocItemHtml(o) {
    const voided = String(o.doc.status || '') === 'voided';
    const cells = [];
    if (o.party) cells.push(`<span class="rel-cell rel-party"><small>${this.t('rel_party')}</small>${this.docEsc(o.party)}</span>`);
    if (o.qty != null) cells.push(`<span class="rel-cell rel-qty"><small>${this.t('rel_qty_total')}</small><b>${this.fmtQty(Number(o.qty || 0))}</b></span>`);
    if (o.amount != null) cells.push(`<span class="rel-cell rel-amount"><small>${this.t('rel_amount_total')}</small><b>${this.fmtMoney(Number(o.amount || 0))}</b></span>`);
    if (o.note) cells.push(`<span class="rel-cell rel-note">${this.docEsc(o.note)}</span>`);
    const jump = o.onClick || `App.crossDocJump('${o.target}','${this.docEsc(o.doc.doc_no)}','${o.fromKind}','${this.docEsc(o.fromDoc)}')`;
    return `<div class="rel-item${voided ? ' rel-item-voided' : ''}">
      <div class="rel-line">
        <button type="button" class="pu-lk rel-no" data-act="relDocJump" data-jump-cmd="${jump.replace(/"/g, '&quot;')}">${this.docEsc(o.doc.doc_no)}</button>
        <span class="rel-cell rel-date">${this.docEsc(this.fmtDocDate(o.doc.date, o.doc.created_at, o.doc.confirmed_at) || '–')}</span>
        <span class="rel-cell rel-type">${this.docEsc(o.typeLabel || '')}</span>
        <span class="rel-cell rel-status">${o.statusBadge || ''}</span>
        <i class="rel-break" aria-hidden="true"></i>
        ${cells.join('')}
      </div>
    </div>`;
  },

  // 关联退货单：列出以当前入库单为原单的采购退货（含草稿/已过账/已作废）
  ibRenderRelatedReturns(d) {
    const box = document.getElementById('ib-dpanel');
    if (!box) return;
    const rows = Array.isArray(d.related_returns) ? d.related_returns : [];
    if (!rows.length) {
      const key = d.txn_type === '采购退货' ? 'ibd_no_related_returns_self' : 'ibd_no_related_returns';
      box.innerHTML = `<div class="pu-empty">${this.t(key)}</div>`;
      return;
    }
    box.innerHTML = `<div class="rel-list">${rows.map(r => this.relatedDocItemHtml({
      target: 'returns',
      doc: r,
      fromKind: 'inbound',
      fromDoc: d.doc_no,
      typeLabel: this.ibTypeLabel(r.txn_type || '采购退货'),
      statusBadge: this.ibdStatusBadge(r.status),
      qty: r.total_qty,
      amount: r.total_amount,
    })).join('')}</div>`;
  },

  // --- 明细：手风琴（宽屏时切换为全表） ---
  ibRenderLinesBody() {
    const s = this.ibState();
    const box = document.getElementById('ib-dpanel');
    const rec = this._ibDetailCache[s.sel];
    if (!box || !rec || !rec.d) return;
    const d = rec.d;
    const lines = d.lines || [];
    this.docLinesBind('inbound', () => { const s = this.ibState(); s.dt = 'lines'; s.wide = true; this.ibRenderInspector(); });
    if (s.wide) {
      this._tableRenderers['inbound_detail_lines'] = () => this.ibRenderLinesBody();
      box.innerHTML = `<div id="ib-lines-body">${this.ibDetailLinesTable(lines)}</div>`;
      return;
    }
    const f = lines.filter(l => {
      if (s.lq && !this.matchKeywords([l.code, l.material_name, l.material_spec, l.material_brand, l.contract_no, l.remarks], s.lq)) return false;
      return true;
    });
    const shown = this.docLinesShown('inbound', f.length);

    let html = `<div class="pu-lqtoolbar">
      <input id="ib_lqi" type="search" value="${this.docEsc(s.lq)}" placeholder="${this.t('pu_inline_search_ph')}" aria-label="${this.t('pu_inline_search_ph')}">
    </div>`;
    if (!lines.length) {
      html += d && d.status === 'draft'
        ? `<div class="ib-empty-draft"><b>${this.t('ibd_empty_draft_title')}</b><div class="u-muted-sm ib-empty-draft-desc">${this.t('ibd_empty_draft_desc')}</div>${this.can('inbound', 'manage') ? `<button class="btn btn-primary btn-sm" data-ib="e-doc">${this.t('ibd_empty_draft_add')}</button>` : ''}</div>`
        : `<div class="pu-empty">${this.t('pu_no_lines')}</div>`;
      box.innerHTML = html; return;
    }
    html += `<p class="pu-cnt">${this.t('pu_shown_count', { shown, total: f.length })}</p>`;
    if (!f.length) {
      html += `<div class="pu-empty">${this.t('pu_no_lines')}</div>`;
      box.innerHTML = html; return;
    }
    html += `<ul class="pu-lines">` + f.slice(0, shown).map(l => {
      const ex = s.ex.has(String(l.id));
      return `<li class="pu-line">
        <button type="button" class="pu-line-h" data-ib="ex" data-id="${l.id}" aria-expanded="${ex}">
          <span class="pu-line-n"><strong>${this.docEsc(l.code)}</strong> ${this.docEsc(l.material_name || '')} <span class="pu-mu">${this.docEsc(l.material_spec || '')}</span></span>
          <span class="pu-line-q">${this.qtyWithUnit(this.qtyAbs(l.qty), l.material_unit)}</span>
        </button>
        ${ex ? `<div class="pu-line-d">
          <div class="pu-mu">${this.hasField(l, 'price') ? `${this.t('in_price')} ${this.fmtMoney(l.price)} · ${this.t('in_total_amount')} ${this.fmtMoney(l.amount)}` : ''}${l.contract_no ? `${this.hasField(l, 'price') ? ' · ' : ''}${this.t('in_contract')} ${this.docEsc(l.contract_no)}` : ''}</div>
          ${l.remarks ? `<div>${this.t('pu_remarks')}：${this.docEsc(l.remarks)}</div>` : ''}
        </div>` : ''}
      </li>`;
    }).join('') + '</ul>';
    html += this.docLinesToggleHtml('inbound', f.length);
    box.innerHTML = html;
  },

  ibDetailLinesTable(lines) {
    const vp = lines.length > 0 && this.hasField(lines[0], 'price');
    const d = this._ibDetail || {};
    const tid = 'inbound_detail_lines';
    const cols = [
      ['code', this.t('mat_code'), r => this.docEsc(r.code)],
      ['material_category', this.t('mat_category'), r => this.docEsc(r.material_category || '')],
      ['material_name', this.t('mat_name'), r => this.docEsc(r.material_name || '')],
      ['material_spec', this.t('mat_spec'), r => this.docEsc(r.material_spec || '')],
      ['material_brand', this.t('mat_brand'), r => this.docEsc(r.material_brand || '')],
      ['contract_no', this.t('in_contract'), r => this.docEsc(r.contract_no || d.contract_no || '')],
      ['qty', this.docQtyLabel(d.txn_type), r => this.qtyWithUnit(this.qtyAbs(r.qty), r.material_unit), true],
      ['price', this.t('in_price'), r => this.fmtMoney(r.price), true, vp],
      ['amount', this.t('in_total_amount'), r => this.fmtMoney(r.amount), true, vp],
      ['remarks', this.t('in_remarks'), r => this.cellClip(r.remarks)],
    ];
    const shown = cols.filter(c => c[4] !== false);
    const st = this.detailTableState(tid, lines.length);
    const sorted = this.sortData(lines, st.sortKey, st.sortDir);
    // 展开态明细统一分页（与查询中心同一套分页条），超过一页即出分页器
    const pageRows = this.paginate(sorted, st.page, st.pageSize);
    const th = shown.map(c => this.sortTh(c[1], c[0], tid, c[3])).join('');
    const body = pageRows.map(r => '<tr>' + shown.map(c => `<td${c[3] ? ' class="text-right"' : ''}>${c[2](r)}</td>`).join('') + '</tr>').join('');
    const pager = sorted.length > st.pageSize ? `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>` : '';
    return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body || this.emptyRow(shown.length, this.t('pu_no_data'), { pad: 24 })}</tbody></table></div>${pager}`;
  },

  ibLogLabel(a) {
    const m = {
      create: this.t('ibd_log_create'), edit: this.t('ibd_log_edit'), update: this.t('ibd_log_edit'),
      confirm: this.t('ibd_log_confirm'), post: this.t('ibd_log_confirm'), save: this.t('ibd_log_edit'),
      cancel: this.t('ibd_log_cancel'), void: this.t('ibd_log_cancel'), delete: this.t('ibd_log_delete'),
      add_line: this.t('ibd_log_edit'), update_line: this.t('ibd_log_edit'), delete_line: this.t('ibd_log_edit'),
      'correction-draft': this.t('ibd_log_corr_draft'), 'confirm-correction': this.t('ibd_log_corr_confirm'),
      'over-receipt': this.t('ibd_log_over'),
    };
    return m[a] || this.auditActionLabel(a);
  },

  ibLogsPanel(logs) {
    if (!logs.length) return `<div class="pu-empty">${this.t('pu_log_empty')}</div>`;
    return `<ol class="pu-log">` + logs.map(l => {
      const detail = this.logDetailText(l);
      return `<li>
      <div>
        <strong>${this.docEsc(this.ibLogLabel(l.action))}</strong>
        <span class="pu-log-meta">· ${this.docEsc(l.name || l.username || l.operator || l.created_by || '')} · ${this.fmtDateTime(l.created_at)}</span>
        ${detail ? `<div class="u-meta-wrap">${this.docEsc(detail)}</div>` : ''}
      </div>
    </li>`;
    }).join('') + '</ol>';
  },

  // ========== 事件委托 ==========
  ibBindEvents() {
    if (this._ibBound) return;
    this._ibBound = true;

    document.addEventListener('click', e => {
      if (this.currentPage !== 'inbound') return;
      // 勾选列与复选框不触发「打开详情」
      if (e.target.closest('input[type="checkbox"], .pu-batch-col')) return;
      const el = e.target.closest('[data-ib]');
      if (el) { e.preventDefault(); this.ibAction(el.dataset.ib, el.dataset.id, el); return; }
      const row = e.target.closest('#ib-root tr[data-ra]');
      if (row && !String(window.getSelection())) this.ibAction('open', row.dataset.id, row);
    });

    // 批量勾选：表头全选当前页，行内复选框切换单条
    document.addEventListener('change', e => {
      if (this.currentPage !== 'inbound') return;
      if (e.target.closest('[data-ib-all]')) { this.ibPickAll(e.target.checked); return; }
      const one = e.target.closest('[data-ib-pick]');
      if (one) this.ibPickToggle(one.dataset.ibPick, one.checked);
    });

    // 点击列表空白/页面背景才收起详情栏；筛选、分页、页头、KPI、页签不打断「开一张单对照下一张」
    document.addEventListener('click', e => {
      const s = this.ibState();
      if (!s.sel) return;
      const insp = document.getElementById('ib-insp');
      if (!insp || insp.hidden) return;
      if (e.target.closest('#ib-insp, #ib-root tr[data-ra], [data-ib], .pu-pager, #modal-overlay, .pu-ov, .toast')) return;
      if (!this.inspDismissOnOutsideClick(e)) return;
      this.ibCloseInspector();
    }, true);

    document.addEventListener('input', e => {
      if (this.currentPage !== 'inbound') return;
      const s = this.ibState();
      if (e.target.id === 'ib_f_kw') {
        s.f.kw = e.target.value;
        clearTimeout(this._ibFilterTimer);
        this._ibFilterTimer = setTimeout(() => { this.getTableState('inbound').page = 1; this.ibRefreshList(); }, 250);
      } else if (e.target.id === 'ib_lqi') {
        s.lq = e.target.value;
        // 组词过程中不重绘：重绘会重建输入框，导致中文输入法组词被打断
        if (e.isComposing || this._ibLqComposing) return;
        this.ibRenderLinesBody(); this.focusEnd('ib_lqi');
      } else if (e.target.id === 'ib_mat_kw') {
        this._ibMatKw = e.target.value;
        this.ibRefreshMatOptions();
      }
      // P3-1 明细行 edit 分发
      else if (e.target.matches && e.target.matches('#ib-edit-lines [data-edit-field]')) {
        const field = e.target.dataset.editField;
        const idx = Number(e.target.dataset.idx);
        if (field === 'qty') this.ibEditQtyInput(idx, e.target);
        else this.ibEditSet(idx, field, e.target.value);
      }
      // P3-1 草稿表单供应商输入
      else if (e.target.id === 'ib_f_supplier') { this.ibSupplierChanged(e.target); }
      // P3-1 预填行数量输入
      else if (e.target.matches && e.target.matches('#ib-preload [data-ib-preq]')) {
        this.ibPreQtyInput(Number(e.target.dataset.ibPreq), e.target);
      }
    });

    document.addEventListener('compositionstart', e => {
      if (e.target.id === 'ib_lqi') this._ibLqComposing = true;
    });
    document.addEventListener('compositionend', e => {
      if (e.target.id !== 'ib_lqi') return;
      this._ibLqComposing = false;
      if (this.currentPage !== 'inbound') return;
      this.ibState().lq = e.target.value;
      this.ibRenderLinesBody(); this.focusEnd('ib_lqi');
    });

    document.addEventListener('change', e => {
      if (this.currentPage !== 'inbound') return;
      const s = this.ibState();
      const st = this.getTableState('inbound');
      if (e.target.id === 'ib_f_from') { s.f.from = e.target.value; st.page = 1; this.ibRefreshList(); }
      else if (e.target.id === 'ib_f_to') { s.f.to = e.target.value; st.page = 1; this.ibRefreshList(); }
      // 类型下拉：只更新状态与列表，不重建筛选区（重建会让下拉失焦、页面闪一下）
      else if (e.target.id === 'ib_f_type') { s.type = e.target.value; s.kpi = ''; st.page = 1; this.ibRefreshList(); }
      else if (e.target.id === 'ib-psz') { st.pageSize = this.normalizePageSize(e.target.value); st.page = 1; this.ibRefreshList(); }
      else if (e.target.id === 'ib_mat_cat') { this._ibMatCat = e.target.value; this.ibRefreshMatOptions(); }
      // P3-1 明细行 edit change 分发（select onchange 走 change 事件）
      else if (e.target.matches && e.target.matches('#ib-edit-lines [data-edit-field]')) {
        const field = e.target.dataset.editField;
        const idx = Number(e.target.dataset.idx);
        if (field === 'pick') this.ibPickOrderLine(idx, e.target.value);
        else this.ibEditSet(idx, field, e.target.value);
      }
      // P3-1 草稿/编辑表单下拉 change
      else if (e.target.id === 'ib_f_origin_doc') { this.ibOnReturnOriginChange(); }
      else if (e.target.id === 'ib_f_source') { this.ibOnSourceChange(); }
      else if (e.target.id === 'ib_e_source') { this.ibOnEditSourceChange(e.target); }
    });

    // P3-1 数量格粘贴事件（原 qtyInputCell onPaste 已移除）
    document.addEventListener('paste', e => {
      const t = e.target;
      if (!t || !t.matches) return;
      if (t.matches('#ib-edit-lines [data-edit-field="qty"]')
          || t.matches('#ib-preload [data-ib-preq]')) this.qtyPaste(e);
    });

    document.addEventListener('keydown', e => {
      if (this.currentPage !== 'inbound') return;
      // 数量格回车 = 这一行填完了：焦点回到物料搜索框，接着扫下一行条码/名称
      if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('ib-edit-qty')) {
        const kw = document.getElementById('ib_mat_kw') || document.getElementById('ib_ol_kw');
        if (kw) { e.preventDefault(); kw.focus(); try { kw.select(); } catch (_) {} return; }
      }
      if (e.key === 'Escape') {
        if (document.getElementById('modal-overlay')) { this.closeModal(); return; }
        const ov = document.querySelector('.pu-ov');
        if (ov) { ov.remove(); return; }
        if (this.ibState().sel) this.ibCloseInspector();
      }
    });

    // 视口尺寸变化时重算分页条是否需要吸附
    window.addEventListener('resize', () => {
      if (this.currentPage === 'inbound') this.pinPager('ib-pager');
    });
  },

  ibAction(name, id, el) {
    const s = this.ibState();
    switch (name) {
      case 'open': return this.ibOpen(id);
      case 'icl': return this.ibCloseInspector();
      case 'wide': s.wide = !s.wide; this.ibRenderInspector(); return;
      case 'dt': s.dt = id; this.ibRenderInspector(); return;
      case 'kpi': s.kpi = s.kpi === id ? '' : id; this.getTableState('inbound').page = 1; this.ibRefreshList(); return;
      case 'clr': s.f = { kw: '', from: '', to: '' }; s.kpi = ''; s.type = ''; this.getTableState('inbound').page = 1; this.ibRenderFilters(); this.ibRefreshList(); return;
      case 'dense': s.dense = !s.dense; document.getElementById('ib-root').classList.toggle('ib-dense', s.dense); if (el) el.setAttribute('aria-pressed', String(s.dense)); return;
      case 'pg': this.getTableState('inbound').page += Number(id); this.ibRefreshList(); return;
      case 'ex': { const k = String(id); if (s.ex.has(k)) s.ex.delete(k); else s.ex.add(k); this.ibRenderLinesBody(); return; }
      case 'new': return this.ibNewDocPicker();
      case 'e-doc': return this.editInboundDoc(s.sel);
      case 'confirm': return this.confirmInboundDoc();
      case 'correct': return this.startInboundCorrection(s.sel);
      case 'del': return this.deleteInboundDoc(s.sel);
      case 'print': return this.ibPrintDoc();
      case 'export': return this.ibExportDoc();
      case 'batch-clear': this._ibPick = new Set(); return this.ibRenderList();
      case 'batch-confirm': return this.ibBatchConfirm();
      case 'batch-export': return this.ibBatchExport();
      case 'batch-print': return this.ibBatchPrint();
      case 'to-return': {
        const t = this._ibDetailCache[s.sel]?.d?.txn_type;
        return this.newInboundDoc(t === '零星入库' ? '零星退货' : '采购退货', s.sel);
      }
    }
  },

  // ========== 单据打印 / 导出（组装通用 doc，细节由 02-ui-kit 统一处理） ==========
  // detail 可选：批量打印时直接传入已拉取的详情，避免依赖当前选中单据的缓存
  ibDocModel(detail) {
    const s = this.ibState();
    const rec = detail ? { d: detail } : this._ibDetailCache[s.sel];
    if (!rec || !rec.d) return null;
    const d = rec.d;
    const lines = d.lines || [];
    // 导出/打印：金额列以明细是否带 price/amount 为准（无权限时服务端已删键）
    const vp = lines.length > 0 && this.hasField(lines[0], 'price');
    const showAmount = lines.length > 0 && this.hasField(lines[0], 'amount');
    const cols = [
      { label: this.t('mat_code'), key: 'code' },
      { label: this.t('mat_category'), key: 'material_category' },
      { label: this.t('mat_name'), key: 'material_name' },
      { label: this.t('mat_spec'), key: 'material_spec' },
      { label: this.t('mat_brand'), key: 'material_brand' },
      { label: this.t('in_contract'), value: r => r.contract_no || d.contract_no || '' },
      { label: this.docQtyLabel(d.txn_type), align: 'right', value: r => this.qtyUnitText(this.qtyAbs(r.qty), r.material_unit) },
    ];
    if (vp) {
      cols.push({ label: this.t('in_price'), align: 'right', value: r => this.fmtMoney(r.price) });
      cols.push({ label: this.t('in_total_amount'), align: 'right', value: r => this.fmtMoney(r.amount) });
    }
    cols.push({ label: this.t('in_remarks'), value: r => r.remarks || '' });

    const sum = k => lines.reduce((a, l) => a + Number(l[k] || 0), 0);
    const meta = [
      [this.t('ibd_type'), this.ibTypeLabel(d.txn_type)],
      [this.t('ibd_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at)],
      [this.t(d.txn_type === '零星退货' ? 'ibd_source_unit' : 'ibd_supplier'), (d.txn_type === '零星退货' ? d.source_unit : d.supplier) || ''],
      [this.t('ibd_handler'), d.handler || ''],
      [this.t('in_po_no'), d.po_no || ''],
      [this.t('in_contract'), d.contract_no || ''],
      [this.t('ibd_status'), this.ibdStatusLabel(d.status)],
      [this.t('ibd_lines'), String(lines.length)],
      [this.docQtyLabel(d.txn_type), this.fmtQty(Math.abs(sum('qty')))],
    ];
    if (showAmount) meta.push([this.t('in_total_amount'), this.fmtMoney(sum('amount'))]);
    meta.push([this.t('ibd_remarks'), d.remarks || '']);

    return {
      title: d.doc_no,
      subtitle: this.ibTypeLabel(d.txn_type),
      meta, columns: cols, rows: lines,
      filename: `${d.doc_no}_${this.today().replace(/-/g, '')}.csv`,
    };
  },

  ibdStatusLabel(status) {
    const m = {
      draft: 'ibd_status_draft', posted: 'ibd_status_posted',
      voided: 'ibd_status_voided',
    };
    return (m[status] && this.t(m[status])) || status || '';
  },

  ibPrintDoc() {
    const doc = this.ibDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDoc(doc);
  },

  ibExportDoc() {
    const doc = this.ibDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.exportDocCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  // ========== 批量操作 ==========
  // 只看草稿：已过账/已作废单据不可再次确认，选中它们不报错、直接跳过
  async ibBatchConfirm() {
    const rows = this.ibPickRows().filter(r => r.status === 'draft');
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    this.confirmDialog(this.t('pu_batch_confirm_title'), this.t('pu_batch_confirm_msg', { n: rows.length }), async () => {
      let ok = 0;
      const errors = [];
      for (const r of rows) {
        try {
          await this.api('/api/inbound-docs/' + encodeURIComponent(r.doc_no) + '/confirm', 'POST', {});
          ok++;
        } catch (e) { errors.push({ no: r.doc_no, msg: e.message }); }
      }
      this.toast(this.t('pu_batch_done', { ok, fail: errors.length }), errors.length ? 'warning' : 'success');
      this._ibPick = new Set();
      await this.ibRefreshList();
      if (errors.length) {
        this.showModal(`<h3>${this.t('pu_batch_confirm_title')}</h3>`, this.batchFailHtml(errors),
          this.t('close'), () => this.closeModal(), null, errors.length > 6);
      }
    }, null, 'primary');
  },

  // 导出所选：单据清单（不含明细），用于对账与交接
  ibBatchExport() {
    const rows = this.ibPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const vp = this.hasField(rows[0], 'total_amount');
    const head = [this.t('ibd_no'), this.t('ibd_date'), this.t('ibd_type'), this.t('ibd_supplier'),
      this.t('ibd_lines'), this.t('ibd_qty'), vp ? this.t('ibd_amount') : '', this.t('ibd_handler'), this.t('ibd_status'), this.t('ibd_remarks')]
      .filter(Boolean);
    const statusText = {
      draft: this.t('ibd_status_draft'), posted: this.t('ibd_status_posted'), voided: this.t('ibd_status_voided'),
    };
    const out = [head.map(h => this.csvCell(h)).join(',')];
    rows.forEach(r => {
      const cells = [r.doc_no, this.fmtDocDate(r.date, r.created_at, r.confirmed_at), this.ibTypeLabel(r.txn_type),
        r.supplier || '', r.line_count || 0, this.qtyAbs(r.total_qty)];
      if (vp) cells.push(r.total_amount == null ? '' : r.total_amount);
      cells.push(r.handler || '', statusText[r.status] || r.status || '', r.remarks || '');
      out.push(cells.map(v => this.csvCell(v)).join(','));
    });
    const name = 'inbound-batch-' + this.today() + '.csv';
    this.downloadCsv(name, out.join('\r\n'));
    this.toast(this.t('doc_export_done', { name }));
  },

  // 打印所选：逐单拉详情后合并成一次打印任务，每单各占一页
  async ibBatchPrint() {
    const rows = this.ibPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const docs = [];
    for (const r of rows) {
      try {
        const d = await this.api('/api/inbound-docs/' + encodeURIComponent(r.doc_no));
        const m = this.ibDocModel(d);
        if (m) docs.push(m);
      } catch (_) { /* 单张拉取失败不影响其余单据 */ }
    }
    if (!docs.length) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDocs(docs);
  },

  // ========== 入库单据编辑页面（独立页面，非模态窗口） ==========

  async editInboundDoc(docNo, preloadLines) {
    // 并发守卫：本函数有多处 await 且写模块态，快速切单/连点时旧请求不得覆盖新视图
    const seq = (this._ibEditSeq = (this._ibEditSeq || 0) + 1);
    const alive = () => this._ibEditSeq === seq && this._ibDocNo === docNo;
    this._ibDocNo = docNo;
    // 物料筛选条状态：切换单据时重置
    if (this._ibEditFilterDoc !== docNo) { this._ibMatCat = ''; this._ibMatKw = ''; this._ibEditFilterDoc = docNo; }

    const [detail, suppliers] = await Promise.all([
      this.api('/api/inbound-docs/' + encodeURIComponent(docNo)),
      this.api('/api/suppliers/options').catch(() => [])
    ]);
    if (!alive()) return;
    // 数据加载按原顺序逐阶段写回模块态，每个 await 后的 alive() 守卫都在加载方法内保留
    if (!await this.ibLoadEditDetail(detail, suppliers, docNo, preloadLines, alive)) return;

    const typeLabel = this.ibTypeLabel(detail.txn_type);
    const isReturn = detail.txn_type === '采购退货' || detail.txn_type === '零星退货';
    const isCorr = !!String(detail.corrects_doc_no || '').trim();
    const backNo = isCorr ? detail.corrects_doc_no : docNo;
    if (!alive()) return;

    this.setMain(this.pageWrap(this.icon('edit', 'icon--title') + ' ' + this.docEsc(isCorr ? detail.corrects_doc_no : detail.doc_no),
      `${this.t(isCorr ? 'ibd_corr_title' : (isReturn ? 'ibd_edit_title_return' : 'ibd_edit_title'))} · ${typeLabel}`, '',
      `<div id="ib-edit-root" class="data-page">
        <div class="pu-edit-bar">
          <span class="action-link" data-doc="${this.docEsc(backNo)}" data-act="backToInboundDetail">← ${this.t('ibd_back_detail')}</span>
          ${this.ibdStatusBadge(detail.status)}
        </div>
        <div class="pu-card">
          <div class="pu-card-title"><span>01</span><div>${this.t('pu_section_header')}</div></div>
          <div id="ib-edit-form"></div>
        </div>
        <div class="pu-card">
          <div class="pu-card-title"><span>02</span><div>${isReturn ? this.t('ibd_section_lines_return') : (isCorr ? this.t('ibd_corr_section_lines') : this.t('ibd_section_lines'))}<small id="ib-edit-line-count"></small></div></div>
          <div id="ib-edit-lines"></div>
        </div>
        <div class="pu-edit-actions" id="ib-edit-buttons"></div>
      </div>`));

    this.renderInboundEdit();
    // 编辑页根容器 click 委托（闭包守卫：同一 DOM 节点只绑一次）
    const editRoot = document.getElementById('ib-edit-root');
    if (editRoot) editRoot.addEventListener('click', this._ibEditRootActHandler || (this._ibEditRootActHandler = (e) => {
      const a = e.target.closest('[data-act]');
      if (!a) return;
      e.stopPropagation();
      e.preventDefault();
      switch (a.dataset.act) {
        case 'backToInboundDetail': App.backToInboundDetail(a.dataset.doc); break;
        case 'showInboundBatchPicker': App.showInboundBatchPicker(); break;
        case 'saveInboundDraft': App.saveInboundDraft(); break;
        case 'confirmCorrectionDoc': App.confirmCorrectionDoc(); break;
        case 'addInboundEditRow': App.addInboundEditRow(); break;
        case 'confirmInboundDocFromEdit': App.confirmInboundDocFromEdit(); break;
        case 'removeInboundEditRow': App.removeInboundEditRow(Number(a.dataset.row)); break;
        case 'loadInboundCorrectionPending': App.loadInboundCorrectionPending(); break;
      }
    }));
  },

  // 编辑页数据加载：写回 _ibDetail / _ibSupplierList 等模块态，调用方据此渲染。
  // 并发守卫来自调用方传入的 alive：加载途中被切单时返回 false，调用方必须放弃渲染。
  async ibLoadEditDetail(detail, suppliers, docNo, preloadLines, alive) {
    this._ibDetail = detail;
    this._ibSupplierList = suppliers || [];

    // 更正草稿：加载原单当前明细，用于展示「当前数量」
    this._ibCorrection = null;
    if (detail.status === 'draft' && String(detail.corrects_doc_no || '')) {
      let info = null;
      try {
        info = await this.api('/api/inbound-docs/' + encodeURIComponent(detail.corrects_doc_no) + '/correction-info');
      } catch (e) { info = null; }
      if (!alive()) return false;
      const srcLines = (info && info.lines) || [];
      const current = Object.fromEntries(srcLines.map(l => [String(l.line_key || this.ibCorrKey(l)), Number(l.qty) || 0]));
      // 原单单价基线：仅在有价格查看权（接口未删 price）时建立，用于「只改价」的无改动判定
      const currentPrice = {};
      srcLines.forEach(l => {
        const p = Number(l.price);
        if (l.price !== undefined && Number.isFinite(p)) currentPrice[String(l.line_key || this.ibCorrKey(l))] = p;
      });
      this._ibCorrection = {
        originalDocNo: detail.corrects_doc_no,
        originalDate: (info && info.original_date) || '',
        originalRemarks: (info && info.doc && info.doc.remarks) || '',
        current,
        currentPrice
      };
    }

    const corrCurrent = this._ibCorrection ? this._ibCorrection.current : null;
    this._ibEditLines = (detail.lines || []).map(l => {
      const mapped = {
        id: l.id,
        code: l.code,
        material_name: l.material_name,
        material_spec: l.material_spec,
        material_brand: l.material_brand,
        material_unit: l.material_unit,
        qty: Math.abs(Number(l.qty)),
        price: this.hasField(l, 'price') ? Math.abs(Number(l.price)) : '',
        remarks: l.remarks || '',
        contract_no: l.contract_no || '',
        po_no: l.po_no || '',
        origin_line_id: Number(l.origin_line_id) || 0,
        order_line_id: Number(l.order_line_id) || 0,
        source_doc_no: l.source_doc_no || ''
      };
      mapped._locked = !!corrCurrent && corrCurrent[this.ibCorrKey(mapped)] !== undefined;
      return mapped;
    });
    // 从采购单/合同「收货」进入时，自动载入未到货明细（数量留空待人工填写）
    if (this._ibEditLines.length === 0 && Array.isArray(preloadLines) && preloadLines.length > 0) {
      this._ibEditLines = preloadLines.map(l => ({ ...l }));
    }

    // 采购退货三档：关联档锁定来源行与单价，并载入实时可退量（排除本单据）
    this._ibReturnTier = String(detail.return_tier || '').trim();
    const isMiscReturnDetail = detail.txn_type === '零星退货';
    this._ibReturnLinked = (detail.txn_type === '采购退货' || isMiscReturnDetail)
      && ['inbound', 'po', 'contract'].includes(this._ibReturnTier);
    this._ibNoOrigin = detail.txn_type === '采购退货' && this._ibReturnTier === 'none';
    this._ibReturnSourceMap = null;
    if (this._ibReturnLinked) {
      // 可退量口径必须与后端「确认更正」一致：更正草稿确认后被更正原单会作废，
      // 因此计算剩余可退时要排除原单占用（而非排除草稿自身，草稿本就不占用）。
      // 普通退货单仍排除自身，避免可选来源把自己算进去。
      const isCorrDraft = detail.status === 'draft' && !!String(detail.corrects_doc_no || '').trim();
      const exclDoc = isCorrDraft ? String(detail.corrects_doc_no).trim() : docNo;
      let srcUrl = '';
      if (this._ibReturnTier === 'inbound') {
        srcUrl = (isMiscReturnDetail ? '/api/returns/misc/origin-lines' : '/api/returns/purchase/origin-lines')
          + '?docNo=' + encodeURIComponent(detail.origin_doc_no || '')
          + '&excludeDocNo=' + encodeURIComponent(exclDoc);
      } else {
        srcUrl = '/api/returns/purchase/scope-lines?scope=' + encodeURIComponent(this._ibReturnTier)
          + '&refNo=' + encodeURIComponent(detail.return_ref_no || '')
          + '&excludeDocNo=' + encodeURIComponent(exclDoc);
      }
      try {
        const sources = await this.api(srcUrl);
        if (!alive()) return false;
        this._ibReturnSourceMap = Object.fromEntries((sources || []).map(s => [String(s.id), s]));
      } catch (e) { if (!alive()) return false; this._ibReturnSourceMap = null; }
      this._ibEditLines.forEach(l => {
        const src = this._ibReturnSourceMap && l.origin_line_id
          ? this._ibReturnSourceMap[String(l.origin_line_id)] : null;
        if (src) {
          l.max_qty = Number(src.available) || 0;
          l.available = l.max_qty;
          l.source_doc_no = src.doc_no || l.source_doc_no || '';
        } else if (l.max_qty === undefined) {
          l.max_qty = 0;
        }
      });
    }

    // 采购入库（含更正草稿）：加载单头来源与该来源的全量采购行（未到货展示、物料范围、超收校验共用）
    // 更正草稿来源继承原单单头（只读、不换来源），因此不加载候选清单，只按继承的来源取采购行
    this._ibSource = null;
    this._ibSourceLines = [];
    this._ibSourceList = [];
    if (detail.txn_type === '采购入库') {
      const poNo = String(detail.po_no || '').trim();
      const ctNo = String(detail.contract_no || '').trim();
      const isCorrDoc = !!String(detail.corrects_doc_no || '').trim();
      this._ibSource = poNo ? { kind: 'po', no: poNo } : (ctNo ? { kind: 'contract', no: ctNo } : null);
      if (!isCorrDoc) {
        this._ibSourceList = await this.api('/api/purchase/inbound-sources').catch(() => []);
        if (!alive()) return false;
      }
      if (this._ibSource) {
        const qs = this._ibSource.kind === 'po' ? 'poNo=' : 'contractNo=';
        // 更正草稿：原单确认后会被作废，取基准时要把原单自身的已过账量还回去
        const exDocNo = isCorrDoc && String(detail.status) === 'draft' ? String(detail.corrects_doc_no || '').trim() : '';
        const ex = exDocNo ? '&excludeDocNo=' + encodeURIComponent(exDocNo) : '';
        this._ibSourceLines = await this.api('/api/purchase/inbound-scope-lines?' + qs + encodeURIComponent(this._ibSource.no) + ex).catch(() => []);
        if (!alive()) return false;
      }
    }

    // 加载物料和库存数据（可用库存列只在零星入库/采购退货无原单档使用）
    const materials = await this.api('/api/materials');
    if (!alive()) return false;
    this._materialsCache = materials;
    let stockMap = {};
    if (detail.txn_type !== '采购入库') {
      try {
        const stock = await this.api('/api/stock-summary');
        if (!alive()) return false;
        stockMap = Object.fromEntries(stock.map(s => [s.code, s.on_hand]));
      } catch (e) { if (!alive()) return false; }
    }
    this._inboundStockMap = stockMap;
    return true;
  },

  renderInboundEdit() {
    // 记下离开列表时的页码，返回列表时还原（避免刚改的单不在视野里）
    this.markListReturn('inbound');
    const d = this._ibDetail;
    if (!d) return;
    const isDraft = d.status === 'draft';
    const typeLabel = this.ibTypeLabel(d.txn_type);
    const isOther = d.txn_type === '零星入库';
    const isMiscReturn = d.txn_type === '零星退货';
    const isReturn = d.txn_type === '采购退货' || isMiscReturn;
    const tier = this._ibReturnTier || '';
    const linked = !!this._ibReturnLinked;
    const supOptions = this.ibSupplierOptionsHtml(this._ibSupplierList);

    // 01 单据信息（草稿态可编辑；过账后仅提示不可改）
    const formEl = document.getElementById('ib-edit-form');
    if (formEl) {
      if (this._ibCorrection) {
        const corr = this._ibCorrection;
        formEl.innerHTML = `<div class="form-grid u-max-none">
          <div class="form-group"><label>${this.t('ibd_no')}</label><input id="ib_e_no" value="${this.docEsc(d.doc_no)}" readonly></div>
          <div class="form-group"><label>${this.t('ibd_date')}</label><input id="ib_e_date" type="date" value="${this.fmtDate(corr.originalDate || d.date)}" readonly></div>
          <div class="form-group"><label>${this.t('ibd_type')}</label><input id="ib_e_type" value="${this.docEsc(typeLabel)}" readonly></div>
          <div class="form-group"><label>${this.t('ibd_corr_from')}</label><input value="${this.docEsc(corr.originalDocNo)}" readonly></div>
          <div class="form-group"><label>${(isOther || isMiscReturn) ? this.t('ibd_source_unit') : this.t('ibd_supplier')}</label><input value="${this.docEsc((isMiscReturn ? d.source_unit : d.supplier) || '')}" readonly></div>
          <div class="form-group"><label>${this.t('ibd_handler')}</label><input value="${this.docEsc(d.handler || '')}" readonly${this.roPlaceholder()}></div>
          <div class="form-group"><label>${this.t('in_po_no')}</label><input value="${this.docEsc(d.po_no || '')}" readonly${this.roPlaceholder()}></div>
          <div class="form-group"><label>${this.t('in_contract')}</label><input value="${this.docEsc(d.contract_no || '')}" readonly${this.roPlaceholder()}></div>
          <div class="form-group u-full"><label>${this.t('ibd_remarks')}</label><textarea id="ib_e_remarks" rows="2">${this.docEsc(d.remarks || '')}</textarea></div>
          <div class="form-group u-full"><div class="ui-note ui-note--info u-m-0">${this.t('ibd_corr_prefill_hint')}</div></div>
        </div>`;
      } else if (isDraft) {
        // 字段排布与采购编辑页一致：单据号(只读) → 日期 → 类型(只读) → 供应商/来源单位 → 经手人 → [采购单号 → 合同号] → 备注(整行)
        const supLabel = (isOther || isMiscReturn) ? this.t('ibd_source_unit') : this.t('ibd_supplier') + ' *';
        const supPlaceholder = (isOther || isMiscReturn) ? this.t('ibd_source_unit_ph') : '';
        let poFields = '';
        if (isOther) {
          poFields = '';
        } else if (isReturn) {
          // 采购退货只认原入库单（只读展示，来源在新建时选定）
          const originNo = tier === 'inbound' ? (d.origin_doc_no || '') : (d.return_ref_no || '');
          poFields = `<div class="form-group u-full"><label>${this.t('ret_origin_inbound_doc')}</label><input value="${this.docEsc(originNo)}" readonly></div>`;
        } else {
          const curVal = this._ibSource ? `${this._ibSource.kind}:${this._ibSource.no}` : '';
          poFields = `
            <div class="form-group"><label>${this.t('ibd_source')} *</label><select id="ib_e_source"><option value="">${this.t('ibd_src_pick')}</option>${this.ibSourceOptionsHtml(curVal)}</select></div>
            <div class="form-group"><label>${this.t('ibd_source_refs')}</label><input id="ib_e_source_refs" value="${this.docEsc(this.ibSourceRefsText())}" readonly${this.roPlaceholder()}></div>`;
        }
        const lockHint = linked
          ? `<div class="form-group u-full"><div class="ui-note ui-note--info u-m-0">${this.t('ret_line_origin_locked')}</div></div>` : '';
        formEl.innerHTML = `<div class="form-grid u-max-none">
          <div class="form-group"><label>${this.t('ibd_no')}</label><input id="ib_e_no" value="${this.docEsc(d.doc_no)}" readonly></div>
          <div class="form-group"><label>${this.t('ibd_date')} *</label><input id="ib_e_date" type="date" value="${this.fmtDate(d.date)}"></div>
          <div class="form-group"><label>${isReturn ? this.t('ibd_doc_type') : this.t('ibd_type')}</label><input id="ib_e_type" value="${this.docEsc(typeLabel)}" readonly></div>
          <div class="form-group"><label>${supLabel}</label><input id="ib_e_supplier" list="ib_e_sup_list" autocomplete="off" placeholder="${supPlaceholder}" value="${this.docEsc((isMiscReturn ? d.source_unit : d.supplier) || '')}"${isMiscReturn ? ' readonly' : ''}><datalist id="ib_e_sup_list">${supOptions}</datalist><div class="form-error"></div></div>
          <div class="form-group"><label>${this.t('ibd_handler')}</label><input id="ib_e_handler" value="${this.docEsc(d.handler || '')}"></div>${poFields}${lockHint}
          <div class="form-group u-full"><label>${this.t('ibd_remarks')}</label><textarea id="ib_e_remarks" rows="2">${this.docEsc(d.remarks || '')}</textarea></div>
        </div>`;
      } else {
        formEl.innerHTML = `<div class="ui-note ui-note--info">${this.t('ibd_posted_hint')}</div>`;
      }
    }

    // 底部操作行（对齐采购编辑页：添加明细 → 保存草稿 → 确认）
    const btnBox = document.getElementById('ib-edit-buttons');
    if (btnBox) {
      // 批量添加只给「零星入库」草稿（含更正草稿）：采购入库的物料必须从来源采购行选、关联退货档来源行锁定，均不适用
      const batchBtn = (!linked && d.txn_type === '零星入库')
        ? `<button class="btn btn-outline" data-act="showInboundBatchPicker">${this.t('obd_batch_add')}</button>` : '';
      if (this._ibCorrection) {
        btnBox.innerHTML = `<button class="btn btn-outline" data-act="addInboundEditRow">+ ${this.t('ibd_add_line')}</button>
           ${batchBtn}
           <button class="btn btn-outline" data-act="saveInboundDraft">${this.t('ibd_corr_save')}</button>
           <button class="btn btn-primary" data-act="confirmCorrectionDoc">${this.t('ibd_corr_confirm')}</button>`;
      } else {
        const editPermMod = isReturn ? 'returns' : 'inbound';
        btnBox.innerHTML = isDraft
          ? `${(linked || (this._ibEditLines || []).length) ? '' : `<button class="btn btn-outline" data-act="addInboundEditRow">+ ${this.t('ibd_add_line')}</button>`}
             ${batchBtn}
             ${this.can(editPermMod, 'manage') ? `<button class="btn btn-outline" data-act="saveInboundDraft">${this.t('ibd_save_draft')}</button>` : ''}
             ${this.can(editPermMod, 'post') ? `<button class="btn btn-primary" data-act="confirmInboundDocFromEdit">${this.t(isReturn ? 'ibd_confirm_return' : 'ibd_confirm')}</button>` : ''}`
          : '';
      }
    }

    this.renderInboundEditTable();
  },

  // 添加空行
  addInboundEditRow() {
    if (this._ibReturnLinked) return; // 关联档的来源行已锁定，不允许新增
    const d = this._ibDetail;
    const corr = this._ibCorrection;
    // 采购入库的明细只能从单头来源的采购行里选（更正草稿的来源继承原单）
    if (d && d.txn_type === '采购入库') {
      if (!this._ibSource && !corr) { this.toast(this.t('ibd_source_required_first'), 'error'); return; }
      if (this._ibSource) {
        const pending = (this._ibSourceLines || []).filter(x => Number(x.unreceived_qty) > 0);
        if (!pending.length) { this.toast(this.t('ibd_no_unreceived_lines'), 'error'); return; }
      }
    }
    if (!this._ibEditLines) this._ibEditLines = [];
    this._ibEditLines.push({
      code: '', qty: '', price: '', remarks: '',
      po_no: (this._ibSource && this._ibSource.kind === 'po') ? this._ibSource.no : '',
      contract_no: (this._ibSource && this._ibSource.kind === 'contract') ? this._ibSource.no : '',
      order_line_id: 0, _locked: false
    });
    this.renderInboundEditTable();
  },

  // 明细行参照列口径：可用量 / 更正未到货 / 关联可退量共用一次 filled 计算。
  // 这里只做展示派生值，不写回 _ibEditLines；提交体与服务端成本计算均不依赖这些值。
  ibEditRowRefs(l, ctx) {
    const { lines, isDraft, linked, isCorr, isPurchaseIn, isPurchaseInCol, corr, d } = ctx;
    const linkedMax = linked ? (l.max_qty === undefined ? (l.available || 0) : l.max_qty) : null;
    // 同一采购行拆多行时，本单已填数量只汇总一次（普通/更正两条分支共用）
    let filled = null;
    let available;
    let availTitle = '';
    if (isPurchaseInCol) {
      const oid = Number(l.order_line_id) || 0;
      const src = oid ? (this._ibSourceLines || []).find(x => Number(x.id) === oid) : null;
      if (src) {
        const base = Number(src.unreceived_qty) || 0;
        filled = isDraft ? lines.reduce((s, x) =>
          s + (Number(x.order_line_id) === oid ? Math.abs(Number(x.qty) || 0) : 0), 0) : 0;
        available = base - filled;
        availTitle = isDraft
          ? `${this.t('ibd_unreceived')} ${this.fmtQty(base)}（${this.t('ibd_not_this_doc')}）· ${this.t('ibd_filled_this_doc')} ${this.fmtQty(filled)}`
          : `${this.t('ibd_unreceived')} ${this.fmtQty(base)}`;
      } else {
        available = null;
      }
    } else {
      // 退货关联档（linked）参照列一律显示「剩余可退」：表头由 linked 优先决定，
      // 取值也必须以 linked 优先，否则「退货更正单」会误取原单数量（corr.current）当可退量。
      // 纯入库更正单 linked=false，仍走 corr.current（当前有效数量），口径不变。
      available = linked
        ? linkedMax
        : (isCorr
          ? (corr.current[this.ibCorrKey(l)] !== undefined ? corr.current[this.ibCorrKey(l)] : 0)
          : this._inboundStockMap[l.code]);
    }
    const availCls = available === undefined || available === null ? 'num-zero'
      : (available < 0 ? 'num-neg' : (available === 0 ? 'num-warn' : ''));
    let corrUnrec = null;
    let corrUnrecTitle = '';
    if (isCorr && isPurchaseIn) {
      const oid = Number(l.order_line_id) || 0;
      const srcLine = oid ? (this._ibSourceLines || []).find(x => Number(x.id) === oid) : null;
      if (srcLine) {
        const base = Number(srcLine.unreceived_qty) || 0;
        if (filled === null) {
          filled = isDraft ? lines.reduce((s, x) =>
            s + (Number(x.order_line_id) === oid ? Math.abs(Number(x.qty) || 0) : 0), 0) : 0;
        }
        corrUnrec = base - filled;
        corrUnrecTitle = this.t('ibd_corr_unreceived_title', {
          base: this.fmtQty(base), filled: this.fmtQty(filled), remaining: this.fmtQty(corrUnrec)
        });
      }
    }
    const corrUnrecColor = corrUnrec === null ? 'var(--text-muted)'
      : (corrUnrec < 0 ? 'var(--danger)' : (corrUnrec === 0 ? 'var(--warning)' : 'var(--success)'));
    const corrUnrecCell = (isCorr && isPurchaseIn)
      ? `<td class="pu-edit-amt" style="font-size:12px;color:${corrUnrecColor}"${corrUnrecTitle ? ` title="${this.docEsc(corrUnrecTitle)}"` : ''}>${corrUnrec === null ? '-' : this.fmtQty(corrUnrec)}</td>`
      : '';
    const contract = isCorr
      ? [l.po_no || d.po_no || '', l.contract_no || d.contract_no || ''].filter(Boolean).join(' · ')
      : (linked ? (l.source_doc_no || '') : (l.contract_no || d.contract_no || ''));
    return {
      linkedMax, availText: available === undefined || available === null ? '-' : this.fmtQty(available),
      availCls, availTitle, corrUnrecCell, contract,
      amt: (Number(l.qty) || 0) * (Number(l.price) || 0),
    };
  },

  // 明细行 HTML：过账态只读、草稿态可编辑，两种分支都走同一份参照列结果
  ibEditRowHtml(l, i, ctx, r) {
    const { d, isDraft, isCorr, isPurchaseIn, linked, vp } = ctx;
    // 「当前有效数量」说明只属于纯更正单；退货关联档（含退货更正）参照列是「剩余可退」，不套用该 tooltip
    const corrRefTip = isCorr && !linked;
    if (!isDraft) {
      const qty = Number(l.qty) || 0;
      return `<tr>
            <td>${this.ibLineLabel(l)}</td>
            <td${qty < 0 ? ' class="num-neg"' : ''}>${this.fmtQty(qty)}${l.material_unit ? ' ' + this.docEsc(l.material_unit) : ''}</td>
            ${vp ? `<td>${this.fmtMoney(l.price)}</td><td class="pu-edit-amt">${this.fmtMoney(r.amt)}</td>` : ''}
            <td class="u-fs-xs">${this.docEsc(r.contract)}</td>
            <td>${this.docEsc(l.remarks || '')}</td>
            ${r.corrUnrecCell}
            <td class="pu-edit-amt${r.availCls ? ' ' + r.availCls : ''}"${corrRefTip ? ` title="${this.docEsc(this.t('ibd_corr_current_qty_title'))}"` : ''}>${r.availText}</td>
            <td></td>
          </tr>`;
    }
    const lockMat = linked || (isCorr && !!l._locked)
      || (isPurchaseIn && (Number(l.order_line_id) > 0 || (!this._ibSource && !isCorr)));
    let matCell;
    if (lockMat) {
      const outOfScope = isPurchaseIn && !!l._outOfScope;
      matCell = `<div class="u-fs-sm">${this.ibLineLabel(l)}` +
        `${outOfScope ? `<small class="ib-out-scope"> ${this.t('ibd_line_out_of_scope')}</small>` : ''}</div>`;
    } else if (isPurchaseIn && (!isCorr || this._ibSource)) {
      matCell = `<select data-idx="${i}" data-edit-field="pick">${this.ibOrderLineOpts(l)}</select>`;
    } else {
      matCell = `<select class="ib-line-mat" data-idx="${i}" data-edit-field="code">${this.ibMatOpts(l.code)}</select>`;
    }
    const corrPriceEditable = isCorr && d.txn_type === '零星入库';
    const lockPrice = !this.canEditPrice() || linked || (isCorr && !corrPriceEditable);
    const priceCell = lockPrice
      ? `<td>${this.fmtMoney(l.price)}</td>`
      : `<td class="u-min-w-110">${this.priceInputCell({ cls: 'ib-edit-price', step: '0.01', min: '0', value: this.fmtPrice2(l.price), attrs: { 'data-idx': i, 'data-edit-field': 'price' } })}</td>`;
    const qtyMaxVal = linked ? r.linkedMax : null;
    const qtyMin = isCorr ? 0 : 0.01;
    const qtyVal = l.qty === null || l.qty === undefined ? '' : l.qty;
    return `<tr>
          <td class="u-min-w-220">${matCell}${this.lineErrorTip('ib', i)}</td>
          <td class="u-min-w-110">${this.qtyInputCell({ idx: i, cls: 'ib-edit-qty', step: '0.01', min: qtyMin, max: qtyMaxVal, value: qtyVal, unit: l.material_unit, attrs: { 'data-edit-field': 'qty' } })}</td>
          ${vp ? `${priceCell}
          <td class="pu-edit-amt" data-line-amount="${i}">${this.fmtMoney(r.amt)}</td>` : ''}
          <td style="min-width:120px" class="u-fs-xs">${this.docEsc(r.contract)}</td>
          <td class="u-min-w-140">${this.remarksInputCell(i, l.remarks, { 'data-edit-field': 'remarks' })}</td>
          ${r.corrUnrecCell}
          <td class="pu-edit-amt u-fs-xs${r.availCls ? ' ' + r.availCls : ''}"${(r.availTitle || corrRefTip) ? ` title="${this.docEsc(corrRefTip ? this.t('ibd_corr_current_qty_title') : r.availTitle)}"` : ''}>${r.availText}</td>
          <td class="text-center">${this.removeRowBtn('removeInboundEditRow', i)}</td>
        </tr>`;
  },

  // 只重渲染 02 明细区（物料筛选条 + 明细表 + 汇总），不重建 01 表单与底部按钮
  renderInboundEditTable() {
    this.msClose();
    const d = this._ibDetail;
    if (!d) return;
    const isDraft = d.status === 'draft';
    const linked = !!this._ibReturnLinked;
    const corr = this._ibCorrection;
    const isCorr = !!corr;
    const isPurchaseIn = d.txn_type === '采购入库';           // 物料只能从来源采购行里选（含更正草稿新增行）
    const isPurchaseInCol = isPurchaseIn && !isCorr;          // 「未到货」参照列只用于普通采购入库（更正列仍是当前有效数量）
    const lines = this._ibEditLines || [];
    // 单价列：能看（price:view）或能填（price:edit）都展示；能否编辑由 canEditPrice 单独控制
    const vp = this.canViewPrice() || this.canEditPrice();
    const mats = this._materialsCache || [];
    const colCount = 7 + (vp ? 2 : 0) + ((isCorr && isPurchaseIn) ? 1 : 0);
    const ctx = { d, lines, isDraft, linked, isCorr, isPurchaseIn, isPurchaseInCol, corr, vp };

    // 参照列：普通采购入库「未到货」；更正采购入库「未到货」+「当前有效数量」两列并存；
    // 关联档「可退量」；其他类型「可用库存」
    // 参照列描述数组：[{key, head}]，供表头渲染与行数校验共用，避免各分支各写一份列集合
    const refCols = (linked
      ? [['remaining', `<th class="text-right">${this.t('ret_remaining_qty')}</th>`]]
      : isCorr
        ? [
          ...(isPurchaseIn ? [['unreceived', `<th class="text-right" title="${this.docEsc(this.t('ibd_corr_unreceived_col_title'))}">${this.t('ibd_unreceived')}</th>`]] : []),
          ['current', `<th class="text-right" title="${this.docEsc(this.t('ibd_corr_current_qty_title'))}">${this.t('ibd_corr_current_qty')}</th>`],
        ]
        : [['available', `<th class="text-right">${isPurchaseIn ? this.t('ibd_unreceived') : this.t('out_available')}</th>`]]
    ).map(c => c[1]).join('');

    // 列序对齐采购编辑页：物料 / 数量 / 单价 / 行金额 / 合同号 / 备注 / 只读参照列 / 删除
    const headHtml = `<tr>
      <th>${this.t('pu_material')}</th>
      <th class="text-right">${isCorr ? this.t('ibd_corr_target_qty') : this.docQtyLabel(d.txn_type)}</th>
      ${vp ? `<th class="text-right">${this.t('in_price')}</th><th class="text-right">${this.t('pu_line_amount')}</th>` : ''}
      <th>${linked ? this.t('ret_source_doc') : this.t('in_contract')}</th>
      <th>${this.t('in_remarks')}</th>
      ${refCols}
      <th class="text-center"></th>
    </tr>`;

    let tbody = '';
    if (lines.length === 0) {
      tbody = this.emptyRow(colCount, `
        ${this.t('pu_no_lines')}
        ${isCorr ? `<div class="u-warning-mt-2">${this.t('ibd_corr_void_only_hint')}</div>` : ''}
        ${isDraft && !linked ? `<div class="u-mt-10"><button class="btn btn-primary btn-sm" data-act="addInboundEditRow">+ ${this.t('ibd_add_line')}</button></div>` : ''}
      `, { pad: 24 });
    } else {
      tbody = lines.map((l, i) =>
        this.ibEditRowHtml(l, i, ctx, this.ibEditRowRefs(l, ctx))).join('');
    }

    const totalQty = lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const totalAmount = lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.price) || 0), 0);
    const sumHtml = `<div class="pu-edit-sum">
      <span>${this.t('pu_line_count')}: <b id="ib_es_lines">${lines.length}</b></span>
      <span>${this.docQtyLabel(d.txn_type)}: <b id="ib_es_qty">${this.fmtQty(totalQty)}</b></span>
      ${vp ? `<span>${this.t('in_total_amount')}: <b id="ib_es_amt">${this.fmtMoney(totalAmount)}</b></span>` : ''}
    </div>`;

    const box = document.getElementById('ib-edit-lines');
    if (box) {
      let filterHtml = '';
      // 采购入库：候选限定在单头来源的未到货采购行内；点选即按采购行加入明细。
      // 采购退货关联档的物料来自原入库单，不能越出可退范围，不渲染筛选条。
      if (isDraft && !linked) {
        if (isPurchaseIn) {
          const pending = (this._ibSourceLines || []).filter(x => Number(x.unreceived_qty) > 0);
          filterHtml = `<div class="pu-matfilter">
            <span class="pu-msearch-host"><input id="ib_ol_kw" type="search" value="" placeholder="${this.t('pu_mat_filter_ph')}" aria-label="${this.t('pu_mat_filter_ph')}" ${App.msInputAttrs('ibOlKwInput','ibOlMsOpen')}></span>
            <span class="pu-mu" id="ib_ol_cnt">${pending.length}</span>
            ${isCorr ? `<button type="button" class="btn btn-outline btn-sm" data-act="loadInboundCorrectionPending">${this.t('ibd_corr_load_pending')}</button>` : ''}
          </div>`;
        } else {
          const catOpts = this.matCategoryOptions(mats, this._ibMatCat);
          filterHtml = this.matFilterBar({
            catId: 'ib_mat_cat', kwId: 'ib_mat_kw', cntId: 'ib_mat_cnt',
            catOpts, kwValue: this._ibMatKw,
            kwInputFn: 'ibMatKwInput', kwOpenFn: 'ibMsOpen',
            cntText: `${this.ibMatFiltered().length} / ${mats.length}`,
            extra: isCorr ? `<button type="button" class="btn btn-outline btn-sm" data-act="loadInboundCorrectionPending">${this.t('ibd_corr_load_pending')}</button>` : '',
          });
        }
      }
      box.innerHTML = filterHtml + `<div id="ib-over-hint" class="ui-note ui-note--warning u-hidden"></div>`
        + `<div class="table-wrap"><table class="pu-edit-lines"><thead>${headHtml}</thead><tbody>${tbody}</tbody></table></div>` + sumHtml;
    }
    this.ibMarkOverReceipt();
    const cnt = document.getElementById('ib-edit-line-count');
    if (cnt) cnt.textContent = lines.length ? ' · ' + lines.length : '';
  },

  // 明细行物料文案：优先取物料主数据，回退到单据行自带信息
  ibLineLabel(l) {
    const m = (this._materialsCache || []).find(x => x.code === l.code) || {};
    return this.puMatLabel({
      code: l.code || '',
      name: m.name || l.material_name || '',
      spec: m.spec || l.material_spec || '',
      brand: m.brand || l.material_brand || '',
    });
  },

  // 物料下拉：筛选后的候选 + 保留当前已选（即使被筛掉也保留）
  ibMatOpts(sel) {
    const mats = this._materialsCache || [];
    const list = this.ibMatFiltered();
    if (sel && !list.some(m => m.code === sel)) {
      const cm = mats.find(m => m.code === sel);
      if (cm) list.unshift(cm);
    }
    return `<option value="">${this.t('please_select')}</option>` + list.map(m =>
      `<option value="${this.docEsc(m.code)}"${m.code === sel ? ' selected' : ''}>${this.puMatLabel(m)}</option>`).join('');
  },

  // 采购明细行下拉：只列该来源下还有未到货的采购行（当前行即使已到齐也保留）
  // 选中即确定 order_line_id、单价与未到货，来源由此定死
  ibOrderLineOpts(l) {
    const oid = Number(l.order_line_id) || 0;
    const list = (this._ibSourceLines || []).filter(x => Number(x.unreceived_qty) > 0 || Number(x.id) === oid);
    // 存量行没有 order_line_id 时，按物料编码唯一匹配回显，避免下拉空白
    const fallbackId = oid || (() => {
      const same = (this._ibSourceLines || []).filter(x => String(x.code) === String(l.code || ''));
      return same.length === 1 ? Number(same[0].id) : 0;
    })();
    // 单价未下发（无价格权限）时下拉与选中行都不带单价，保存时由服务端按订单行推导
    const label = x => `${x.po_no || ''} · ${x.material_name || x.code}` +
      `${x.material_spec ? ' ' + x.material_spec : ''}${this.hasField(x, 'order_price') ? ' · ' + this.fmtMoney(x.order_price) : ''} · ${this.t('ibd_unreceived')} ${this.fmtQty(x.unreceived_qty)}`;
    return `<option value="">${this.t('ibd_order_line_pick')}</option>` + list.map(x =>
      `<option value="${x.id}"${Number(x.id) === fallbackId ? ' selected' : ''}>${this.docEsc(label(x))}</option>`).join('');
  },

  ibPickOrderLine(idx, val) {
    const l = (this._ibEditLines || [])[idx];
    const oid = Number(val) || 0;
    if (!l || !oid) return;
    const src = (this._ibSourceLines || []).find(x => Number(x.id) === oid);
    if (!src) return;
    l.order_line_id = oid;
    l.code = src.code;
    l.po_no = src.po_no || '';
    l.contract_no = src.contract_no_eff || '';
    l.material_name = src.material_name || '';
    l.material_spec = src.material_spec || '';
    l.material_brand = src.material_brand || '';
    l.material_unit = src.material_unit || '';
    if (this.hasField(src, 'order_price')) l.price = Number(src.order_price) || 0;
    l._outOfScope = false;
    this.renderInboundEditTable();
  },

  // 超收明细：同一采购行在本单拆多行时按行合计判断，不是逐行各自比对
  ibOverReceiptDetails() {
    const d = this._ibDetail;
    // 更正草稿同样参与超收判断：基准来自按 excludeDocNo 取出的来源采购行（已把原单过账量还回）
    if (!d || d.txn_type !== '采购入库' || !this._ibSource) return [];
    const lines = this._ibEditLines || [];
    const groups = new Map();
    lines.forEach((l, i) => {
      if (Number(l.origin_line_id) > 0) return;
      const oid = Number(l.order_line_id) || 0;
      const code = String(l.code || '').trim();
      if (!code) return;
      let base;
      if (oid > 0) {
        const src = (this._ibSourceLines || []).find(x => Number(x.id) === oid);
        if (!src) return;
        base = Number(src.unreceived_qty) || 0;
      } else {
        const same = (this._ibSourceLines || []).filter(x => x.code === code);
        if (!same.length) return;
        base = same.reduce((s, x) => s + (Number(x.unreceived_qty) || 0), 0);
      }
      const key = oid > 0 ? 'OL:' + oid : 'MC:' + code;
      if (!groups.has(key)) groups.set(key, { line_no: i + 1, code, order_line_id: oid, unreceived: base, requested: 0 });
      groups.get(key).requested += Math.abs(Number(l.qty) || 0);
    });
    return [...groups.values()]
      .filter(g => g.requested > g.unreceived + 1e-6)
      .map(g => ({ ...g, over: Math.round((g.requested - g.unreceived) * 100) / 100 }));
  },

  // 输入时即时提示超收（软拦截：允许继续填，提交时二次确认），并给具体数字
  ibMarkOverReceipt() {
    const hint = document.getElementById('ib-over-hint');
    if (!hint) return;
    const overs = this.ibOverReceiptDetails();
    const overOids = new Set(overs.filter(o => o.order_line_id > 0).map(o => o.order_line_id));
    document.querySelectorAll('#ib-edit-lines tbody tr').forEach((tr, i) => {
      const l = (this._ibEditLines || [])[i];
      const input = tr.querySelector('input[type="number"]');
      if (!input) return;
      input.classList.toggle('ib-qty-over', !!(l && overOids.has(Number(l.order_line_id))));
    });
    if (!overs.length) { hint.style.display = 'none'; hint.innerHTML = ''; return; }
    hint.style.display = '';
    hint.innerHTML = overs.map(o => this.t('ibd_over_receipt_line', {
      n: o.line_no, code: this.docEsc(o.code),
      unreceived: this.fmtQty(o.unreceived),
      requested: this.fmtQty(o.requested),
      over: this.fmtQty(o.over),
    })).join('<br>') + `<div class="ib-over-hint-tip">${this.t('ibd_over_receipt_soft_tip')}</div>`;
  },

  // ========== 添加明细：物料即时搜索 ==========
  // 零星入库用全量物料；采购入库用所选来源的未到货采购行（见 ibOlMsOpen）
  ibMatKwInput(el) {
    this._ibMatKw = (el && el.value) || '';
    this.ibRefreshMatOptions();
    if (!this._ms || this._ms.input !== el) this.ibMsOpen(el);
    else this.msInput(el);
  },

  ibMsOpen(el) {
    if (this._msSuppressFocus) return;
    this.msOpen(el, {
      mode: 'materials',
      category: () => this._ibMatCat || '',
      stockOf: code => (this._inboundStockMap || {})[code],
      isAdded: m => (this._ibEditLines || []).some(l => l.code === m.code),
      onPick: m => this.ibAddFromSearch(m),
    });
  },

  ibAddFromSearch(m) {
    if (!this._ibEditLines) this._ibEditLines = [];
    this._ibMatKw = '';
    const price = this.hasField(m, 'opening_price') ? (m.opening_price || '') : '';
    this._ibEditLines.push({ code: m.code, qty: '', price, remarks: '', order_line_id: 0, _locked: false });
    this.renderInboundEditTable();
    // 选中物料后焦点直接落到新行数量：录一单多行时手不用离开键盘
    this.ibFocusQty(this._ibEditLines.length - 1);
  },

  // 把焦点送到指定明细行的数量输入（并全选，便于直接键入）
  ibFocusQty(idx) {
    const el = document.querySelector(`#ib-edit-lines .ib-edit-qty[data-idx="${idx}"]`);
    if (!el) return;
    el.focus();
    try { el.select(); } catch (_) { /* 忽略 */ }
  },

  // ========== 批量添加物料弹层（仅零星入库草稿/更正草稿；采购入库与关联退货档不启用） ==========
  // 与出库 showOutboundBatchPicker 同款交互：候选全量物料、可筛选/仅看有库存、勾选后数量留空待填
  showInboundBatchPicker() {
    const d = this._ibDetail;
    if (!d || d.status !== 'draft' || this._ibReturnLinked || d.txn_type !== '零星入库') return;
    if (!(this._materialsCache || []).length) { this.toast(this.t('selectMaterial'), 'error'); return; }
    this.openMaterialBatchPicker({
      ns: 'ib', withStock: true, cbClass: 'ib-batch-cb',
      stockOf: code => this.ibBatchStockOf(code),
      onConfirm: picked => this.ibBatchAddPicked(picked),
    });
  },

  // 可用库存：缺行按 0 处理，负库存允许勾选（与出库批量口径一致）
  ibBatchStockOf(code) {
    const v = (this._inboundStockMap || {})[code];
    return v === undefined || v === null ? 0 : Number(v);
  },

  // 加入明细：数量留空待填、单价带出期初价（与 ibAddFromSearch 一致）；已在明细中的物料不静默合并，提示并定位到已有行
  ibBatchAddPicked(picked) {
    if (!this._ibEditLines) this._ibEditLines = [];
    const existing = new Map();
    this._ibEditLines.forEach((l, i) => { if (l.code && !existing.has(l.code)) existing.set(l.code, i); });
    let added = 0, dup = 0, dupIdx = -1;
    picked.forEach(m => {
      if (existing.has(m.code)) { dup++; dupIdx = existing.get(m.code); return; }
      const price = this.hasField(m, 'opening_price') ? (m.opening_price || '') : '';
      this._ibEditLines.push({
        code: m.code, qty: '', price, remarks: '',
        order_line_id: 0, _locked: false
      });
      existing.set(m.code, this._ibEditLines.length - 1);
      added++;
    });
    this.renderInboundEditTable();
    if (dup) this.toast(this.t('obd_batch_dup', { n: dup }), 'error');
    if (added) this.toast(this.t('obd_batch_added', { n: added }));
    if (dupIdx >= 0) this.ibFocusQty(dupIdx);
    else if (added) this.ibFocusQty(this._ibEditLines.length - 1);
  },

  ibOlKwInput(el) {
    if (!this._ms || this._ms.input !== el) this.ibOlMsOpen(el);
    else this.msInput(el);
  },

  ibOlMsOpen(el) {
    if (this._msSuppressFocus) return;
    this.msOpen(el, {
      mode: 'lines',
      rows: () => (this._ibSourceLines || []).filter(x => Number(x.unreceived_qty) > 0),
      sourceReady: () => !!this._ibSource,
      stockOf: code => (this._inboundStockMap || {})[code],
      isAdded: src => (this._ibEditLines || []).some(l => Number(l.order_line_id) === Number(src.id)),
      onPick: src => this.ibAddOrderLineFromSearch(src),
    });
  },

  // 点选采购行：字段与 ibPickOrderLine 完全一致，保证超收按 OL:<id> 分组校验
  ibAddOrderLineFromSearch(src) {
    if (!this._ibEditLines) this._ibEditLines = [];
    this._ibEditLines.push({
      code: src.code,
      qty: '',
      price: this.hasField(src, 'order_price') ? (Number(src.order_price) || 0) : '',
      remarks: '',
      po_no: src.po_no || '',
      contract_no: src.contract_no_eff || '',
      order_line_id: Number(src.id) || 0,
      material_name: src.material_name || '',
      material_spec: src.material_spec || '',
      material_brand: src.material_brand || '',
      material_unit: src.material_unit || '',
      _outOfScope: false,
      _locked: false,
    });
    this.renderInboundEditTable();
  },

  // 物料筛选：类别（精确）+ 编码/名称/规格/品牌（多关键字模糊）
  ibMatFiltered() {
    const mats = this._materialsCache || [];
    const cat = this._ibMatCat || '';
    return mats.filter(m => {
      if (cat && m.category !== cat) return false;
      return this.matchKeywords([m.code, m.name, m.spec, m.brand], this._ibMatKw);
    });
  },

  // 筛选变化时就地刷新各行的物料下拉（不重建整张表，避免输入焦点丢失）
  ibRefreshMatOptions() {
    const mats = this._materialsCache || [];
    const list = this.ibMatFiltered();
    const cnt = document.getElementById('ib_mat_cnt');
    if (cnt) cnt.textContent = `${list.length} / ${mats.length}`;
    document.querySelectorAll('#ib-edit-lines select.ib-line-mat').forEach(sel => {
      const cur = sel.value;
      const opts = list.slice();
      if (cur && !opts.some(m => m.code === cur)) {
        const cm = mats.find(m => m.code === cur);
        if (cm) opts.unshift(cm);
      }
      sel.innerHTML = `<option value="">${this.t('please_select')}</option>` + opts.map(m =>
        `<option value="${this.docEsc(m.code)}"${m.code === cur ? ' selected' : ''}>${this.puMatLabel(m)}</option>`).join('');
    });
  },

  // 数量输入：去掉负号（含粘贴）后写回明细
  ibEditQtyInput(idx, el) {
    const clean = this.qtyInput(el);
    this.ibEditSet(idx, 'qty', clean);
    const tip = document.querySelector(`#ib-edit-lines [data-ib-tip="${idx}"]`);
    if (tip) { tip.classList.remove('show'); tip.textContent = ''; }
    if (el) el.classList.remove('error');
  },

  // 明细行字段变更（草稿态）：物料/数量/单价/备注
  ibEditSet(idx, field, val) {
    const l = (this._ibEditLines || [])[idx];
    if (!l) return;
    if (field === 'code') {
      const m = (this._materialsCache || []).find(x => x.code === val);
      l.code = val || '';
      l.material_name = m ? m.name : '';
      l.material_spec = m ? m.spec : '';
      l.material_brand = m ? m.brand : '';
      l.material_unit = m ? m.unit : '';
      if (m && this.hasField(m, 'opening_price') && (l.price === '' || l.price === null || l.price === undefined)) l.price = m.opening_price || '';
      // 可用库存、单位随物料变化 → 重渲染明细区
      this.renderInboundEditTable();
      return;
    }
    if (field === 'qty' || field === 'price') l[field] = parseFloat(val) || 0;
    else l[field] = String(val == null ? '' : val);
    if (field === 'qty' || field === 'price') {
      const cell = document.querySelector(`#ib-edit-lines [data-line-amount="${idx}"]`);
      if (cell) cell.textContent = this.fmtMoney((Number(l.qty) || 0) * (Number(l.price) || 0));
      this.refreshInboundEditTotals();
      this.ibMarkOverReceipt();
    }
  },

  // 数量/单价输入时仅更新金额和汇总，不重绘表格，避免输入焦点丢失
  refreshInboundEditTotals() {
    const lines = this._ibEditLines || [];
    const totalQty = lines.reduce((sum, line) => sum + (Number(line.qty) || 0), 0);
    const totalAmount = lines.reduce((sum, line) => sum + (Number(line.qty) || 0) * (Number(line.price) || 0), 0);
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('ib_es_lines', String(lines.length));
    set('ib_es_qty', this.fmtQty(totalQty));
    // 汇总金额块只在有价格权限时渲染，用 DOM 是否存在判断，避免再走角色分支
    if (document.getElementById('ib_es_amt')) set('ib_es_amt', this.fmtMoney(totalAmount));
  },

  // 移除明细行（只删当前行，不影响其他物料）
  removeInboundEditRow(idx) {
    if (!this._ibEditLines) return;
    // 已填数量/单价/备注的一行被误删没有后悔药；改成「移除 + 7 秒撤销」
    this.removeListRowUndoable(this._ibEditLines, idx, () => this.renderInboundEditTable());
  },

  // 明细行校验：数量必须为正数、单价不能为负；0/非法值显式报错，不再静默丢行
  // 更正草稿例外：数量为目标值，允许 0（表示该行删除），同单内行身份不得重复
  // 编辑页单价列是否可提交：只有「零星入库」更正是可改价的更正；其余更正单价只读，一律不提交
  ibEditPriceVisible() {
    // 提交 price 只由「填写价格」权限决定；看得到但填不了（view-only）时不提交，服务端自行推导
    const d = this._ibDetail || {};
    const isCorr = !!String(d.corrects_doc_no || '').trim();
    if (isCorr && d.txn_type !== '零星入库') return false;
    return this.canEditPrice();
  },

  // 行内校验：红框 + 行首提示，不再只弹 toast
  ibClearLineErrors() { this.clearLineErrors('#ib-edit-lines', '.ib-edit-qty'); },

  ibShowLineError(idx, msg) {
    this.showLineError('#ib-edit-lines', '.ib-edit-qty', 'data-ib-tip', idx, msg, true);
  },

  ibValidateEditLines() {
    const lines = this._ibEditLines || [];
    const linked = !!this._ibReturnLinked;
    const corr = this._ibCorrection;
    const priceVisible = this.ibEditPriceVisible();
    const seenKeys = new Map();
    this.ibClearLineErrors();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      // 完全空行（点了添加但未填任何内容）允许忽略
      if (!l.code && !l.qty && !l.price && !l.remarks) continue;
      if (!l.code) return { ok: false, idx: i, message: this.t('line_material_required', { n: i + 1 }) };
      if (corr) {
        const n = Number(l.qty);
        if (l.qty === '' || l.qty === null || l.qty === undefined || !Number.isFinite(n) || n < 0) {
          return { ok: false, idx: i, message: this.t('qty_line_invalid', { n: i + 1 }) };
        }
        if (n === 0) continue; // 目标 0 = 删除该行，不参与重复校验
        const key = this.ibCorrKey(l);
        if (seenKeys.has(key)) {
          return { ok: false, idx: i, message: this.t('ibd_corr_duplicate_line', { n: i + 1, prev: seenKeys.get(key) + 1, code: l.code }) };
        }
        seenKeys.set(key, i);
        continue;
      }
      // 数量留空或为 0：该行本次不入库/不退货，真正跳过（与「不会生成流水」文案一致）
      if (l.qty === '' || l.qty === null || l.qty === undefined || Number(l.qty) === 0) continue;
      if (!this.qtyIsValid(l.qty)) return { ok: false, idx: i, message: this.t('qty_line_invalid', { n: i + 1 }) };
      // 无价格权限时单价列不渲染，不做单价校验（保存时由服务端推导）
      if (priceVisible && !this.priceIsValid(l.price)) return { ok: false, idx: i, message: this.t('price_line_invalid', { n: i + 1 }) };
      if (linked) {
        const max = l.max_qty === undefined ? (l.available || 0) : l.max_qty;
        if (Number(l.qty) > Number(max) + 1e-4) {
          return { ok: false, idx: i, message: this.t('ret_qty_over_available', { n: i + 1, max: this.fmtQty(max) }) };
        }
      }
    }
    if (corr && seenKeys.size === 0) {
      return { ok: true }; // 一行不剩 = 整单作废，不生成新单
    }
    return { ok: true };
  },

  // 关联档只提交填写了数量的来源行；更正只提交目标 > 0 的行；其他类型提交所有有效物料行
  ibSelectedEditLines() {
    const lines = this._ibEditLines || [];
    if (this._ibCorrection) return lines.filter(l => l.code && Number(l.qty) > 0);
    if (this._ibReturnLinked) return lines.filter(l => l.code && Number(l.qty) > 0);
    return lines.filter(l => l.code);
  },

  // 确认过账用：0 数量行不生成流水
  ibConfirmSelectedLines() {
    const lines = this.ibSelectedEditLines();
    if (this._ibCorrection || this._ibReturnLinked) return lines;
    return lines.filter(l => Number(l.qty) > 0);
  },

  // ========== 保存草稿 ==========
  // 明细行提交体：带上行级合同号/采购单号（按采购单或合同载入的行可能各不相同），
  // 保留采购退货三档的 origin_line_id，供后端追溯原入库行成本。
  ibLinesPayload(lines) {
    const priceVisible = this.ibEditPriceVisible();
    return (lines || []).map(l => {
      const o = { code: l.code, qty: parseFloat(l.qty) || 0, remarks: l.remarks || '' };
      // 无价格权限：不提交 price，服务端按退货原行/订单价/原行价/期初价推导
      if (priceVisible) o.price = parseFloat(l.price) || 0;
      if (l.contract_no) o.contract_no = l.contract_no;
      if (l.po_no) o.po_no = l.po_no;
      if (l.origin_line_id) o.origin_line_id = Number(l.origin_line_id);
      // 采购入库：显式带上在「采购明细行」下拉里选中的行，后端据此校验归属与超收
      if (l.order_line_id) o.order_line_id = Number(l.order_line_id);
      return o;
    });
  },

  // ========== 入库更正（2026-11 第七批：作废重开） ==========
  // 行身份键（与后端 correctionLineKey 完全一致）
  ibCorrKey(l) {
    const rid = Number(l.origin_line_id) || 0;
    if (rid > 0) return 'RL:' + rid;
    const oid = Number(l.order_line_id) || 0;
    if (oid > 0) return 'OL:' + oid;
    const po = String(l.po_no || '').trim();
    const code = String(l.code || '').trim();
    const ct = String(l.contract_no || '').trim();
    if (po) return 'PC:' + po + '|' + code + '|' + ct;
    return 'MC:' + code;
  },

  // 详情页「更正」按钮：创建/复用更正草稿并进入更正编辑页
  async startInboundCorrection(docNo) {
    if (!docNo) return;
    try {
      const r = await this.api('/api/inbound-docs/' + encodeURIComponent(docNo) + '/correction', 'POST', {});
      await this.editInboundDoc(r.doc_no);
    } catch (e) {
      if (e.code === 'CORRECTION_DRAFT_EXISTS') {
        try {
          const info = await this.api('/api/inbound-docs/' + encodeURIComponent(docNo) + '/correction-info');
          const draftNo = (info && info.correction && info.correction.draft_doc_no) || '';
          if (draftNo) {
            this.toast(this.t('ibd_corr_draft_exists', { doc: draftNo }), 'info');
            return this.editInboundDoc(draftNo);
          }
        } catch (_) { /* 忽略，走下方统一报错 */ }
      }
      this.toast(e.message, 'error');
    }
  },

  // 更正页「载入未到货」：按「原单已过账」口径临时排除原单已过账数量
  async loadInboundCorrectionPending() {
    const d = this._ibDetail;
    if (!d) return;
    const origDocNo = (this._ibCorrection && this._ibCorrection.originalDocNo) || '';
    try {
      let rows = [];
      if (d.po_no) {
        rows = await this.api('/api/purchase/lines/by-po/' + encodeURIComponent(d.po_no)
          + '?excludeInboundDoc=' + encodeURIComponent(origDocNo));
      } else if (d.contract_no) {
        rows = await this.api('/api/purchase/lines/by-contract/' + encodeURIComponent(d.contract_no)
          + '?excludeInboundDoc=' + encodeURIComponent(origDocNo));
      } else {
        this.toast(this.t('ibd_corr_no_po'), 'error');
        return;
      }
      const existing = new Set((this._ibEditLines || []).map(l => this.ibCorrKey(l)));
      let added = 0;
      (rows || []).forEach(r => {
        const line = {
          code: r.code, material_name: r.material_name, material_spec: r.material_spec,
          material_brand: r.material_brand, material_unit: r.material_unit,
          qty: Number(r.unreceived_qty) || 0,
          price: Number(r.order_price) || 0,
          po_no: r.po_no || d.po_no || '',
          contract_no: r.contract_no_eff || r.contract_no || '',
          order_line_id: Number(r.id) || 0,
          _locked: true, remarks: ''
        };
        const key = this.ibCorrKey(line);
        if (existing.has(key)) return; // 已在更正明细中的采购行不重复载入
        existing.add(key);
        this._ibEditLines.push(line);
        added += 1;
      });
      this.renderInboundEditTable();
      this.toast(this.t('ibd_corr_load_ok', { n: added }), added ? 'success' : 'info');
    } catch (e) {
      this.toast(e.message, 'error');
    }
  },

  // 确认更正：保存目标数量 → 原单作废、退货单改指向、新单过账（后端单事务）
  // 任何冲突（已退量超过新数量 / 作废使库存转负）一律拒绝，无强制放行入口
  async confirmCorrectionDoc() {
    const docNo = this._ibDocNo;
    if (!docNo || !this._ibCorrection) return;
    // 与「保存草稿」共用同一套无改动判定：行数/每行数量/单头备注与原单完全一致时不允许确认
    if (this.ibCorrectionUnchanged()) {
      this.toast(this.t('corr_no_change'), 'error');
      return;
    }
    const check = this.ibValidateEditLines();
    if (!check.ok) { this.ibShowLineError(check.idx, check.message); return; }

    const lines = this.ibSelectedEditLines();
    this.ibOverConfirm(force => this.ibDoConfirmCorrection(docNo, lines, force));
  },

  // 更正单确认：超收软拦截——本地先给二次确认，服务端未带放行标记时回 400，再确认后带标记重试
  async ibDoConfirmCorrection(docNo, lines, force) {
    const voidOnly = lines.length === 0;
    // 采购退货/零星退货的业务归属是「退货与退库」：权限与后续跳转都按退货模块处理
    const txnType = (this._ibDetail && this._ibDetail.txn_type) || '';
    const isReturnDoc = txnType === '采购退货' || txnType === '零星退货';
    const permMod = isReturnDoc ? 'returns' : 'inbound';
    if (voidOnly && !this.can(permMod, 'void')) {
      this.toast(this.t('void_no_perm'), 'error');
      return;
    }
    const retTab = txnType === '零星退货' ? '零星退货' : '采购退货';
    const body = {
      remarks: (document.getElementById('ib_e_remarks') || {}).value || '',
      lines: this.ibLinesPayload(lines)
    };
    if (force) body.over_receipt_confirm = true;
    const self = this;
    const hint = voidOnly ? this.t('ibd_corr_void_only_hint') : this.t('ibd_corr_confirm_hint');
    this.confirmDialog(this.t('ibd_corr_confirm'), hint, async () => {
      try {
        await self.api('/api/inbound-docs/' + encodeURIComponent(docNo) + '/lines', 'PUT', body);
        const r = await self.api('/api/inbound-docs/' + encodeURIComponent(docNo) + '/confirm-correction', 'POST',
          force ? { over_receipt_confirm: true } : {});
        self._ibCorrection = null;
        self.clearFormDirty();
        if (r.mode === 'void-only') {
          self.toast(self.t('ibd_corr_void_only_done', { no: r.voided_doc_no }), 'success');
          if (isReturnDoc) {
            self.retState().tab = retTab;
            await self.openReturnDoc(r.voided_doc_no);
          } else {
            await self.openInboundDoc(r.voided_doc_no);
          }
        } else {
          self.toast(self.t('ibd_corr_confirmed', { no: r.doc_no }), 'success');
          if (isReturnDoc) {
            self.retState().tab = retTab;
            await self.openReturnDoc(r.doc_no);
          } else {
            await self.openInboundDoc(r.doc_no);
          }
        }
      } catch (e) {
        if (e.code === 'OVER_RECEIPT') {
          self.ibShowOverReceiptError(e, () => self.ibDoConfirmCorrection(docNo, lines, true));
        } else if (e.code === 'RETURN_EXCEEDS_CORRECTED_QTY') {
          self.handleCorrectionReturnConflict(e);
        } else if (e.code === 'INSUFFICIENT_STOCK') {
          const details = (e.details || []).map(x =>
            `${self.docEsc(x.code)}：${self.t('out_available')} ${self.fmtQty(x.available)}，${self.t('ibd_corr_after')} ${self.fmtQty(x.after)}`
          ).join('\n');
          const msg = `${self.docEsc(e.message)}${details ? '\n' + details : ''}\n\n${self.t('ibd_corr_fix_outbound')}`;
          self.confirmDialog(self.t('out_stock_short'), msg.replace(/\n/g, '<br>'), () => {}, null, 'primary');
        } else {
          self.toast(e.message, 'error');
        }
      }
    }, null, 'primary');
  },

  // 退货量冲突：列出具体退货单，确认后跳转到退货模块对应单据
  handleCorrectionReturnConflict(err) {
    const details = (err.details || []).map(c => {
      const docs = (c.return_docs || []).map(d => this.docEsc(d)).join('、');
      return `${this.docEsc(c.code)}：${this.t('ibd_corr_returned_qty')} ${this.fmtQty(c.returned_qty)}，` +
        `${this.t('ibd_corr_target_qty')} ${this.fmtQty(c.new_qty)}` +
        (docs ? `（${this.t('ibd_corr_return_docs')} ${docs}）` : '');
    }).join('\n');
    const firstDoc = (((err.details || [])[0] || {}).return_docs || [])[0] || '';
    const self = this;
    const msg = `${this.docEsc(err.message)}\n\n${details}` +
      (firstDoc ? `\n\n${this.t('ibd_corr_goto_return_hint')}` : '');
    this.confirmDialog(this.t('ibd_corr_return_conflict'), msg.replace(/\n/g, '<br>'),
      firstDoc ? () => self.gotoReturnDoc(firstDoc) : null, null, 'primary');
  },

  // 跳转到退货模块并定位退货单
  gotoReturnDoc(docNo) {
    const s = this.retState();
    s.tab = String(docNo || '').startsWith('RTS-') ? '零星退货' : '采购退货';
    s.kpi = '';
    s.kw = docNo;
    s.sel = docNo;
    return this.gotoPage('returns');
  },


  // 单头来源：采购入库取当前单选来源，其余类型沿用原单头
  ibSourceHeader() {
    const d = this._ibDetail || {};
    if (d.txn_type === '采购入库' && !this._ibCorrection) {
      return {
        po_no: this._ibSource && this._ibSource.kind === 'po' ? this._ibSource.no : '',
        contract_no: this._ibSource && this._ibSource.kind === 'contract' ? this._ibSource.no : ''
      };
    }
    return { po_no: d.po_no || '', contract_no: d.contract_no || '' };
  },

  // 超收二次确认：列出超收行，确认后仍按超收入库（带显式放行标记）
  ibOverConfirm(onDecided) {
    const overs = this.ibOverReceiptDetails();
    if (!overs.length) return onDecided(false);
    const text = overs.map(o => this.t('ibd_over_receipt_line', {
      n: o.line_no, code: this.docEsc(o.code),
      unreceived: this.fmtQty(o.unreceived),
      requested: this.fmtQty(o.requested),
      over: this.fmtQty(o.over)
    })).join('<br>');
    this.confirmDialog(this.t('ibd_over_receipt_title'),
      `${text}<br><br><b>${this.t('ibd_over_receipt_confirm_hint')}</b>`,
      () => onDecided(true), null, 'primary');
  },

  ibShowOverReceiptError(e, retry) {
    const details = (e.details || []).map(o => this.t('ibd_over_receipt_line', {
      n: o.line_no, code: this.docEsc(o.code),
      unreceived: this.fmtQty(o.unreceived),
      requested: this.fmtQty(o.requested),
      over: this.fmtQty(o.over)
    })).join('<br>');
    this.confirmDialog(this.t('ibd_over_receipt_title'),
      `${details || this.docEsc(e.message)}<br><br><b>${this.t('ibd_over_receipt_confirm_hint')}</b>`,
      () => retry(), null, 'primary');
  },

  async saveInboundDraft() {
    const docNo = this._ibDocNo;
    // 更正单：行数/数量与原单完全一致、且单头未改动时不允许保存
    if (this.ibCorrectionUnchanged()) {
      this.toast(this.t('corr_no_change'), 'error');
      return;
    }

    const check = this.ibValidateEditLines();
    if (!check.ok) {
      this.ibShowLineError(check.idx, check.message);
      return;
    }
    const lines = this.ibSelectedEditLines();
    this.ibOverConfirm(force => this.ibDoSaveDraft(docNo, lines, force));
  },

  // 编辑页提交的载荷（保存草稿与确认过账共用）：单头 + 明细 + 超收放行标记
  // 草稿允许暂时没有明细；只有确认过账时才强制要求至少一行有效物料。
  ibEditPayload(lines, force) {
    const h = this.ibSourceHeader();
    const isMiscReturn = this._ibDetail?.txn_type === '零星退货';
    const body = {
      lines: this.ibLinesPayload(lines),
      date: document.getElementById('ib_e_date')?.value,
      supplier: isMiscReturn ? '' : document.getElementById('ib_e_supplier')?.value,
      handler: document.getElementById('ib_e_handler')?.value,
      po_no: h.po_no,
      contract_no: h.contract_no,
      remarks: document.getElementById('ib_e_remarks')?.value
    };
    if (force) body.over_receipt_confirm = true;
    if (this._ibNoOrigin) {
      body.return_reason = document.getElementById('ib_e_return_reason')?.value?.trim() || '';
    }
    return body;
  },

  async ibDoSaveDraft(docNo, lines, force) {
    const body = this.ibEditPayload(lines, force);

    try {
      await this.api('/api/inbound-docs/' + encodeURIComponent(docNo) + '/lines', 'PUT', body);
      this.toast(this.t('ibd_draft_saved'));
      // 刷新详情
      await this.editInboundDoc(docNo);
    } catch (e) {
      if (e.code === 'OVER_RECEIPT') {
        this.ibShowOverReceiptError(e, () => this.ibDoSaveDraft(docNo, lines, true));
        return;
      }
      this.toast(e.message, 'error');
    }
  },

  // ========== 确认入库入口（编辑页：校验 → 超收确认 → 共用过账） ==========
  confirmInboundDocFromEdit() {
    const docNo = this._ibDocNo;
    const d = this._ibDetail;
    const isReturn = d?.txn_type === '采购退货' || d?.txn_type === '零星退货';
    if (!this.can(isReturn ? 'returns' : 'inbound', 'post')) { this.toast(this.t('no_perm_msg'), 'error'); return; }

    const check = this.ibValidateEditLines();
    if (!check.ok) {
      this.ibShowLineError(check.idx, check.message);
      return;
    }
    const lines = this.ibConfirmSelectedLines();

    if (lines.length === 0) {
      this.toast(this.t('ibd_no_qty_lines'), 'error');
      return;
    }

    // 采购入库/采购退货在确认过账时必须有供应商；草稿态允许暂空
    if (['采购入库', '采购退货'].includes(d?.txn_type)) {
      const supEl = document.getElementById('ib_e_supplier');
      if (!supEl || !supEl.value.trim()) {
        if (supEl) this.setFieldError('ib_e_supplier', this.t('ibd_supplier_required'));
        // 只出现内联红字太弱：滚动过去高亮 + toast，避免"点了没反应"
        this.flagFieldError('ib_e_supplier', this.t('ibd_supplier_required'));
        return;
      }
    }
    // 采购入库确认前必须有来源；两头空的存量草稿在此拦下
    if (d?.txn_type === '采购入库' && !this._ibCorrection && !this._ibSource) {
      this.toast(this.t('ibd_source_required_confirm'), 'error');
      return;
    }

    this.ibOverConfirm(force => this.ibShowConfirmDialog({
      docNo, lines, isReturn, isMiscReturn: d?.txn_type === '零星退货', saveFirst: true, force
    }));
  },

  // 确认弹窗：编辑页与详情页共用（差异只在「是否先保存明细」）
  ibShowConfirmDialog({ docNo, lines, isReturn, isMiscReturn, saveFirst, force }) {
    const qty = lines.reduce((s, l) => s + Math.abs(Number(l.qty) || 0), 0);
    const tip = `${this.t(isReturn ? 'ibd_confirm_return_hint' : 'ibd_confirm_hint')}\n\n${this.t('ibd_line_count', { n: lines.length })} | ${this.t(isReturn ? 'ret_qty_return' : 'in_total_qty')}: ${qty}`;
    this.confirmDialog(this.t(isReturn ? 'ibd_confirm_return' : 'ibd_confirm'), tip,
      () => this.ibDoConfirm({ docNo, lines, isReturn, isMiscReturn, saveFirst, force }), null, 'primary');
  },

  // 具体过账：saveFirst=true 时先 PUT 明细再确认；force=true 表示已获超收放行（PUT/POST 都要带上）
  async ibDoConfirm({ docNo, lines, isReturn, isMiscReturn, saveFirst, force }) {
    const url = '/api/inbound-docs/' + encodeURIComponent(docNo);
    try {
      // 编辑页需要先把当前明细落库，再确认过账（详情页的明细已经在库里）
      if (saveFirst) await this.api(url + '/lines', 'PUT', this.ibEditPayload(lines, force));
      const r = await this.api(url + '/confirm', 'POST', force ? { over_receipt_confirm: true } : {});
      this.toast(this.t(isReturn ? 'ibd_confirm_return_ok' : 'ibd_confirm_ok', { n: r.line_count }));
      // 单据已过账落库：清除编辑页脏标记，避免随后打开详情时误弹未保存提示
      this.clearFormDirty();
      if (isReturn) {
        this.retState().tab = isMiscReturn ? '零星退货' : '采购退货';
        await this.openReturnDoc(docNo);
      } else {
        await this.openInboundDoc(docNo);
      }
    } catch (e) {
      if (e.code === 'OVER_RECEIPT') {
        this.ibShowOverReceiptError(e, () => this.ibDoConfirm({ docNo, lines, isReturn, isMiscReturn, saveFirst, force: true }));
      } else if (e.code === 'INSUFFICIENT_STOCK') {
        this.handleInboundDocStockError(e, docNo);
      } else {
        this.toast(e.message, 'error');
      }
    }
  },

  // 确认入库（从详情页面，草稿已有明细行）
  confirmInboundDoc() {
    const docNo = this._ibDocNo;
    const d = this._ibDetail;
    const isReturn = d?.txn_type === '采购退货' || d?.txn_type === '零星退货';
    if (!this.can(isReturn ? 'returns' : 'inbound', 'post')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    const lines = d?.lines || [];

    if (lines.length === 0) {
      this.toast(this.t('pu_no_lines'), 'error');
      return;
    }

    // 采购入库/采购退货在确认过账时必须有供应商
    if (['采购入库', '采购退货'].includes(d?.txn_type) && !String(d?.supplier || '').trim()) {
      this.flagFieldError('ib_d_supplier', this.t('ibd_supplier_required'));
      return;
    }

    this.ibShowConfirmDialog({ docNo, lines, isReturn, isMiscReturn: d?.txn_type === '零星退货', saveFirst: false, force: false });
  },

  // 采购退货库存不足：负库存硬拦，直接提示错误，不提供强制放行
  handleInboundDocStockError(err) {
    const details = (err.details || []).map(d => this.t('ibd_stock_short_line', { code: d.code, req: d.requested, avail: d.available })).join('\n');
    this.toast(`${this.t('out_stock_short')}: ${details}`, 'error');
  },

  // ========== 删除入库单据 ==========
  // 删除草稿：对齐采购模块（二次确认 + 7 秒内可撤销）
  deleteInboundDoc(docNo) {
    const rec = this._ibDetailCache[docNo];
    const d = (this._ibDetail && this._ibDetail.doc_no === docNo) ? this._ibDetail : (rec && rec.d) || null;
    const lineCount = d ? (d.lines || []).length : null;
    const title = this.t('delete_doc_title', { type: '入库单', no: this.docEsc(docNo) });
    const detailText = lineCount === null ? this.t('ibd_delete_confirm')
      : this.t('delete_detail_count', { n: lineCount });

    const doDelete = async () => {
      let snap = d;
      if (!snap) { try { snap = await this.api('/api/inbound-docs/' + encodeURIComponent(docNo)); } catch (_) { snap = null; } }
      await this.api('/api/inbound-docs/' + encodeURIComponent(docNo), 'DELETE');
      const s = this.ibState();
      if (s.sel === docNo) { s.sel = null; s.wide = false; }
      delete this._ibDetailCache[docNo];
      this._ibDetail = null; this._ibDocNo = null;
      await this.gotoPage('inbound');
      // 撤销：按快照重建同号草稿单
      return async () => {
        if (snap) {
          await this.api('/api/inbound-docs', 'POST', {
            doc_no: snap.doc_no, date: snap.date, txn_type: snap.txn_type,
            supplier: snap.supplier, handler: snap.handler,
            po_no: snap.po_no, contract_no: snap.contract_no, remarks: snap.remarks,
            return_tier: snap.return_tier || '', origin_doc_no: snap.origin_doc_no || '',
            return_ref_no: snap.return_ref_no || '', return_reason: snap.return_reason || '',
            lines: (snap.lines || []).map(l => {
              const o = {
                code: l.code, qty: l.qty,
                po_no: l.po_no || '', contract_no: l.contract_no || '', remarks: l.remarks || '',
                origin_line_id: l.origin_line_id || 0, order_line_id: l.order_line_id || 0,
              };
              if (this.canEditPrice()) o.price = l.price;
              return o;
            }),
          });
        }
        await this.gotoPage('inbound');
      };
    };
    this.puConfirmDelete(title, detailText, doDelete, this.t('deleted'));
  },

  // ========== 导航 ==========
  async backToInboundList() {
    const newForm = !!document.getElementById('ib_f_txn_type');
    const type = newForm ? document.getElementById('ib_f_txn_type').value : (this._ibDetail?.txn_type || '');
    await this.ibDropEmptyDraftOnLeave();
    if (type === '采购退货' || type === '零星退货') {
      this.retState().tab = type;
      this.retState().sel = '';
      return this.gotoPage('returns');
    }
    this.gotoPage('inbound');
  },

  async backToInboundDetail(docNo) {
    const d = this._ibDetail;
    const isReturn = d && (d.txn_type === '采购退货' || d.txn_type === '零星退货');
    const isMiscReturn = d && d.txn_type === '零星退货';
    const dropped = await this.ibDropEmptyDraftOnLeave();
    if (dropped) {
      // 占位空草稿已删除，详情不存在，回到列表
      if (isReturn) {
        this.retState().tab = isMiscReturn ? '零星退货' : '采购退货';
        this.retState().sel = '';
        return this.gotoPage('returns');
      }
      return this.gotoPage('inbound');
    }
    if (isReturn) {
      this.retState().tab = isMiscReturn ? '零星退货' : '采购退货';
      return this.openReturnDoc(docNo);
    }
    this.openInboundDoc(docNo);
  },

  // ========== 语言切换：保持当前新建/编辑页与已填内容（由 01-core 调度） ==========
  captureInboundView() {
    if (document.getElementById('ib-edit-root')) {
      return { kind: 'edit', docNo: this._ibDocNo, lines: JSON.parse(JSON.stringify(this._ibEditLines || [])) };
    }
    if (!document.getElementById('ib-new-root')) return null;
    return {
      kind: 'new',
      type: document.getElementById('ib_f_txn_type')?.value || '采购入库',
      originDocNo: document.getElementById('ib_f_origin_doc')?.value || '',
      tier: this._ibReturnTier,
      source: this._ibSource ? { ...this._ibSource } : null,
      sourceLines: JSON.parse(JSON.stringify(this._ibSourceLines || [])),
      preload: JSON.parse(JSON.stringify(this._ibPreloadLines || [])),
    };
  },

  async restoreInboundView(v) {
    if (v.kind === 'edit') {
      await this.editInboundDoc(v.docNo);
      // editInboundDoc 会以服务端数据重建，覆盖回切换前的行内编辑内容
      this._ibEditLines = v.lines;
      this.renderInboundEditTable();
      return;
    }
    await this.newInboundDoc(v.type);
    if (v.tier !== undefined) this._ibReturnTier = v.tier;
    if (v.originDocNo) {
      const sel = document.getElementById('ib_f_origin_doc');
      if (sel) sel.value = v.originDocNo;
      await this.ibLoadReturnSources();
      this._ibPreloadLines = v.preload;
    }
    if (v.source) {
      this._ibSource = v.source;
      this._ibSourceLines = v.sourceLines;
      this._ibPreloadLines = v.preload;
      const srcSel = document.getElementById('ib_f_source');
      if (srcSel) srcSel.value = `${v.source.kind}:${v.source.no}`;
      this.ibRenderPreload((v.sourceLines || []).filter(l => Number(l.unreceived_qty) > 0));
    }
  },

});
