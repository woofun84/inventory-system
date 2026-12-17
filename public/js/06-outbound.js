/**
 * 出库管理 —— 单据列表 / 详情 / 独立编辑页面
 *
 * 设计说明（对齐入库页 2026-11-03）：
 *  - 列表展示出库单据（单号/日期/类型/去向/行数/数量/状态），点击进入详情页
 *  - 详情页参考入库详情页设计：单据基本信息 + 全部物料明细 + 创建/审核信息 + 操作日志
 *  - 新建/编辑用独立编辑页面（非模态窗口），支持存草稿、草稿继续编辑
 *  - 确认出库（过账）后生成库存流水，已过账单据不可直接修改，只能通过「更正重开」调整
 *  - 草稿可作废/删除；同一张单据可添加多条不同物料；删明细只删当前行
 *  - 选择物料弹出物料选择窗口
 *  - 视图：list / detail / new / edit
 */
Object.assign(App, {

  // ========== 状态（对齐入库 ibState） ==========
  obState() {
    if (!this._ob) this._ob = {};
    const s = this._ob;
    if (s.sel === undefined) s.sel = null;    // 右侧详情栏当前单据号
    if (!s.dt) s.dt = 'lines';                // 详情子页签：lines | related | logs
    if (s.wide === undefined) s.wide = false;
    if (s.dense === undefined) s.dense = false;
    if (s.kpi === undefined) s.kpi = '';
    if (!s.f) s.f = { kw: '', from: '', to: '' };
    if (!s.lq) s.lq = '';
    if (!s.ex) s.ex = new Set();
    if (!this._obDetailCache) this._obDetailCache = {};
    if (!this._obList) this._obList = [];
    return s;
  },

  // ========== 页面骨架（对齐入库：页签 + 条件区 + KPI + 列表/详情栏） ==========
  async renderOutbound() {
    const s = this.obState();
    this._obView = 'list';
    this.setMain(this.pageWrap(this.icon('outbound', 'icon--title') + ' ' + this.t('obd_title'), this.t('obd_desc'), '', this.obSkeleton()));
    const pb = document.querySelector('.page-body');
    if (pb) pb.classList.add('pu-page-body');
    this.obBindEvents();
    this.obRenderFilters();
    this.obRenderHeadActions();
    const root = document.getElementById('ob-root');
    if (root) root.classList.toggle('ob-dense', !!s.dense);
    await this.loadOutboundList();
    // 跨模块跳转（查询中心「在原模块打开」等）：先按单据真实状态把行定位到列表
    const reveal = this._obRevealDoc;
    if (reveal) {
      this._obRevealDoc = null;
      await this.obRevealDoc(reveal);
    }
    // 进入页面时若有选中的单据，强制重取详情，避免复用上次的快照
    if (s.sel) await this.obOpen(s.sel); else this.obRenderInspector();
    if (reveal) this.docRowFlash('ob-scroll', 'tr[data-ra="outbound"][data-id="' + CSS.escape(String(reveal)) + '"]');
  },

  obSkeleton() {
    return `<div id="ob-root" class="data-page">
      <div class="data-toolbar">
        <div class="pu-toolbar">
          <div id="ob-filters" class="pu-filter-inner"></div>
          <div id="ob-head-actions" class="pu-head-actions"></div>
        </div>
      </div>
      <div id="ob-kpis" class="pu-kpis" role="group" aria-label="${this.t('obd_status')}"></div>
      <div id="ob-batch" class="pu-batch" hidden></div>
      <div class="pu-split" id="ob-split">
        <section class="pu-list">
          <div class="data-scroll" id="ob-scroll"></div>
          <div class="pu-pager" id="ob-pager"></div>
        </section>
        <aside class="pu-insp" id="ob-insp" hidden aria-label="${this.t('obd_view_detail')}"></aside>
      </div>
    </div>`;
  },

  // 本页不再有「视图页签」：出库列表接口已 excludeType=领料退库，
  // 所以原「正常出库」页签与「全部」完全等价；作废单由状态分段承担（2026-12-08 同入库）。

  obRenderHeadActions() {
    const box = document.getElementById('ob-head-actions');
    if (!box) return;
    box.innerHTML = this.can('outbound', 'manage')
      ? `<button type="button" class="btn btn-primary" data-ob="new">+ ${this.t('obd_add')}</button>` : '';
  },

  obRenderFilters() {
    const box = document.getElementById('ob-filters');
    if (!box) return;
    const s = this.obState();
    const ph = this.t('obd_filter_hint');
    box.innerHTML = `<div class="pu-search" role="search">
        ${this.icon('search')}
        <input id="ob_f_kw" type="search" value="${this.docEsc(s.f.kw)}" placeholder="${ph}" aria-label="${ph}">
      </div>
      ${this.dateRangeHtml({ fromId: 'ob_f_from', toId: 'ob_f_to', fromVal: s.f.from, toVal: s.f.to, label: this.t('pu_date') })}
      <span class="pu-filter-actions">
        <button type="button" class="btn btn-outline btn-sm" data-ob="clr">${this.t('pu_clear_filter')}</button>
        <button type="button" class="btn btn-outline btn-sm" aria-pressed="${!!s.dense}" data-ob="dense">${this.t('pu_dense')}</button>
      </span>`;
    this.remountColumnPicker('ob');
  },

  // 列表查询串：筛选 / 排序 / 分页全部下推后端
  obListQuery() {
    const s = this.obState();
    const st = this.getTableState('outbound');
    const p = new URLSearchParams();
    p.set('page', String(st.page));
    p.set('pageSize', String(st.pageSize));
    // 领料退库已迁入「退货与退库」模块，出库列表默认排除，避免重复展示
    p.set('excludeType', '领料退库');
    p.set('includeHistory', '1');
    if (s.f.kw) p.set('keyword', s.f.kw);
    if (s.f.from) p.set('dateFrom', s.f.from);
    if (s.f.to) p.set('dateTo', s.f.to);
    if (s.kpi) p.set('status', s.kpi);
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    return p.toString();
  },

  async obFetchList() {
    const st = this.getTableState('outbound');
    const seq = (this._obListSeq || 0) + 1;
    this._obListSeq = seq;
    let res;
    try {
      res = await this.api('/api/outbound-docs?' + this.obListQuery());
    } catch (e) {
      if (seq !== this._obListSeq) return;
      this._obList = [];
      this._obListMeta = { total: 0, summary: null, kpiCounts: null };
      const scroll = document.getElementById('ob-scroll');
      if (scroll) scroll.innerHTML = `<div class="pu-empty">${this.docEsc(this.listErrText(e))}</div>`;
      const pg = document.getElementById('ob-pager'); if (pg) pg.innerHTML = '';
      const kp = document.getElementById('ob-kpis'); if (kp) kp.innerHTML = '';
      return;
    }
    if (seq !== this._obListSeq) return;
    const total = Number(res.total || 0);
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    if (st.page > pages) { st.page = pages; return this.obFetchList(); }
    this._obList = res.rows || [];
    // 列表换页/换筛选后清空勾选：避免「看不见的选中」被批量操作误伤
    this._obPick = new Set();
    this._obListMeta = { total, summary: res.summary || null, kpiCounts: res.kpiCounts || null };
  },

  async obRefreshList() {
    await this.obFetchList();
    this.obRenderList();
  },

  async loadOutboundList() {
    this._obAllDocs = null; // 候选 / 跨模块定位用的全量缓存随列表刷新失效
    await this.obFetchList();
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['outbound'] = () => this.obRefreshList();
    this.obRenderList();
    this.markFresh('outbound');
  },

  // ========== 列表渲染（KPI 卡片 + 条件吸附分页） ==========
  obKpiDefs() {
    return [
      ['', this.t('all'), r => true],
      ['draft', this.t('obd_status_draft'), r => r.status === 'draft'],
      ['posted', this.t('obd_status_posted'), r => r.status === 'posted'],
      ['voided', this.t('ibd_status_voided'), r => r.status === 'voided'],
    ];
  },

  obHasFilter() {
    const s = this.obState();
    return !!(s.f.kw || s.f.from || s.f.to || s.kpi);
  },

  // 状态口径（不含关键字/日期/状态卡片），KPI 计数与列表共用。
  // 作废单常显（旧「作废记录」页签是为绕开隐藏逻辑而存在），行由 .ib-voided-row 弱化。
  obScopeRows() {
    return this._obList || [];
  },

  // 不传 rows 时后端已按筛选条件返回当前页，直接交给表格；
  // 传 rows（候选 / 跨模块定位用的全量快照）时按旧口径本地过滤，用于判断是否需要清筛选。
  obVisibleRows(rows) {
    if (rows == null) return this._obList || [];
    const s = this.obState();
    let out = rows;
    if (s.f.kw) out = this.filterByKeywords(out, s.f.kw, ['doc_no', 'date', 'txn_type', 'destination', 'receiver', 'handler', 'remarks', 'corrects_doc_no', 'corrected_by_doc_no']);
    out = this.filterByDateRange(out, 'date', s.f.from, s.f.to);
    const def = this.obKpiDefs().find(d => d[0] === s.kpi);
    return def ? out.filter(def[2]) : out;
  },

  obRenderList() {
    this.renderList({
      ns: 'ob', tableId: 'outbound',
      state: () => this.obState(),
      kpiDefs: () => this.obKpiDefs(),
      kpiRows: () => this.obScopeRows(),
      visibleRows: () => this.obVisibleRows(),
      hasFilter: () => this.obHasFilter(),
      listTable: rows => this.obListTable(rows),
      renderPager: rows => this.obRenderPager(rows),
      serverPaged: true,
      kpiCounts: () => (this._obListMeta && this._obListMeta.kpiCounts) || null,
      columnKey: 'outbound',
      columnCols: rows => this.obListCols(rows),
    });
    this.obRenderBatch();
  },

  // ========== 批量选择 ==========
  obPicks() { if (!this._obPick) this._obPick = new Set(); return this._obPick; },
  obPickRows() { const p = this.obPicks(); return (this._obList || []).filter(r => p.has(r.doc_no)); },
  obPickToggle(no, on) {
    const p = this.obPicks();
    if (on) p.add(no); else p.delete(no);
    this.obRenderBatch();
  },
  obPickAll(on) {
    const p = this.obPicks();
    (this._obList || []).forEach(r => { if (on) p.add(r.doc_no); else p.delete(r.doc_no); });
    this.obRenderList();
  },
  obRenderBatch() {
    this.batchRender('ob', this.obPicks().size, [
      { act: 'batch-confirm', label: this.t('pu_batch_confirm'), cls: 'btn-primary' },
      { act: 'batch-export', label: this.t('pu_batch_export') },
      { act: 'batch-print', label: this.t('pu_batch_print') },
    ]);
  },

  obListCols(pageData) {
    // 金额列：以接口是否下发 total_amount 为准
    const vp = pageData.length > 0 ? this.hasField(pageData[0], 'total_amount') : this.canViewPrice();
    return [
      ['doc_no', this.t('obd_no'), r => this.docNoCellHtml(r, 'data-ob="open"')],
      ['date', this.t('obd_date'), r => this.fmtDocDate(r.date, r.created_at, r.confirmed_at)],
      ['txn_type', this.t('obd_type'), r => this.obTypeBadge(r.txn_type)
        + (r.no_origin ? ` <span class="badge badge-muted">${this.t('ret_no_origin_badge')}</span>` : ''), 'center'],
      ['destination', this.t('obd_destination'), r => this.docEsc(r.destination || '')],
      ['line_count', this.t('obd_lines'), r => r.line_count || 0, true],
      ['total_qty', this.t('obd_qty'), r => this.fmtQty(this.qtyAbs(r.total_qty)), true],
      ['total_amount', this.t('obd_amount'), r => this.fmtMoney(r.total_amount), true, vp],
      ['handler', this.t('obd_handler'), r => this.docEsc(r.handler || '')],
      ['status', this.t('obd_status'), r => this.obdStatusBadge(r.status), 'center'],
      ['remarks', this.t('obd_remarks'), r => this.cellClip(r.remarks)],
    ];
  },

  obListTable(pageData) {
    const sel = this.obState().sel;
    const tid = 'outbound';
    const shown = this.visibleCols('outbound', this.obListCols(pageData));
    const picks = this.obPicks();
    const allOn = pageData.length > 0 && pageData.every(r => picks.has(r.doc_no));
    const pickCol = `<th class="pu-batch-col"><input type="checkbox" data-ob-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''}></th>`;
    const th = pickCol + shown.map(c => this.sortTh(c[1], c[0], tid, c[3])).join('');
    const body = pageData.map(r => {
      const on = sel === r.doc_no;
      const voided = r.status === 'voided';
      const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-ob-pick="${this.docEsc(r.doc_no)}" aria-label="${this.t('pu_batch_col')}"${picks.has(r.doc_no) ? ' checked' : ''}></td>`;
      return `<tr class="pu-row${on ? ' sel' : ''}${voided ? ' ob-voided-row' : ''}" data-ra="outbound" data-id="${this.docEsc(r.doc_no)}" tabindex="0">` +
        pickTd + shown.map(c => `<td class="${this.colAlignClass(c[3])}">${c[2](r)}</td>`).join('') + '</tr>';
    }).join('');
    return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
  },

  obTypeBadge(t) {
    const key = t === '领料退库' ? 'out_return' : 'out_normal';
    return `<span class="badge ${this.docTypeBadgeClass(t === '领料退库' ? '领料退库' : '正常出库')}">${this.t(key)}</span>`;
  },

  obTypeLabel(t) {
    if (t === '领料退库') return this.t('out_return');
    if (t === '正常出库') return this.t('out_normal');
    return t || '-';
  },

  obRenderPager() {
    const box = document.getElementById('ob-pager');
    if (!box) return;
    // 计数与金额由后端按「当前筛选全集」汇总；前端只有当前页，不能再拿页内行去求和
    const meta = this._obListMeta || {};
    const total = Number(meta.total || 0);
    const sum = meta.summary || {};
    let tot = `${this.t('pu_sum_orders', { n: sum.docs != null ? sum.docs : total })}`
      + ` · ${this.t('obd_status_draft')} ${sum.draft || 0}`
      + ` · ${this.t('obd_status_posted')} ${sum.posted || 0}`;
    if (sum.amount != null) tot += ` · ${this.t('obd_amount')} ${this.fmtMoney(sum.amount)}`;
    box.innerHTML = this.puPagerHtml('outbound', total, tot, { ns: 'ob', hideEmpty: true });
  },

  // ========== 事件委托 ==========
  obBindEvents() {
    if (this._obBound) return;
    this._obBound = true;

    document.addEventListener('click', e => {
      if (this.currentPage !== 'outbound') return;
      // 勾选列与复选框不触发「打开详情」
      if (e.target.closest('input[type="checkbox"], .pu-batch-col')) return;
      const el = e.target.closest('[data-ob]');
      if (el) { e.preventDefault(); this.obAction(el.dataset.ob, el.dataset.id, el); return; }
      const row = e.target.closest('#ob-root tr[data-ra]');
      if (row && !String(window.getSelection())) this.obAction('open', row.dataset.id, row);
    });

    // 点击列表空白/页面背景才收起详情栏；筛选、分页、页头、KPI、页签不打断「开一张单对照下一张」
    document.addEventListener('click', e => {
      const s = this.obState();
      if (!s.sel) return;
      const insp = document.getElementById('ob-insp');
      if (!insp || insp.hidden) return;
      if (e.target.closest('#ob-insp, #ob-root tr[data-ra], [data-ob], .pu-pager, #modal-overlay, .pu-ov, .toast')) return;
      if (!this.inspDismissOnOutsideClick(e)) return;
      this.obCloseInspector();
    }, true);

    document.addEventListener('input', e => {
      if (this.currentPage !== 'outbound') return;
      const s = this.obState();
      if (e.target.id === 'ob_f_kw') {
        s.f.kw = e.target.value;
        clearTimeout(this._obFilterTimer);
        this._obFilterTimer = setTimeout(() => { this.getTableState('outbound').page = 1; this.obRefreshList(); }, 250);
      } else if (e.target.id === 'ob_lqi') {
        s.lq = e.target.value;
        // 组词过程中不重绘：重绘会重建输入框，打断中文输入法
        if (e.isComposing || this._obLqComposing) return;
        this.obRenderLinesPanel(); this.focusEnd('ob_lqi');
      }
      // P3-1 明细行 edit input 分发
      else if (e.target.matches && e.target.matches('#ob-edit-lines [data-edit-field]')) {
        const field = e.target.dataset.editField;
        const idx = Number(e.target.dataset.idx);
        if (field === 'qty') this.onOutEditQtyInput(idx, e.target);
        else this.obEditSet(idx, field, e.target.value);
      }
      // P3-1 去向/收货人选「自动带入」后用户手动输入 → 标记 manual
      else if (e.target.matches && e.target.matches('[data-ob-auto]')) { e.target.dataset.auto = '0'; }
      // P3-1 预填行数量输入
      else if (e.target.matches && e.target.matches('#ob-preload [data-ob-preq]')) {
        this.obPreQtyInput(Number(e.target.dataset.obPreq), e.target);
      }
    });

    document.addEventListener('compositionstart', e => {
      if (e.target.id === 'ob_lqi') this._obLqComposing = true;
    });
    document.addEventListener('compositionend', e => {
      if (e.target.id !== 'ob_lqi') return;
      this._obLqComposing = false;
      if (this.currentPage !== 'outbound') return;
      this.obState().lq = e.target.value;
      this.obRenderLinesPanel(); this.focusEnd('ob_lqi');
    });

    document.addEventListener('change', e => {
      if (this.currentPage !== 'outbound') return;
      if (e.target.closest('[data-ob-all]')) { this.obPickAll(e.target.checked); return; }
      const one = e.target.closest('[data-ob-pick]');
      if (one) { this.obPickToggle(one.dataset.obPick, one.checked); return; }
      const s = this.obState();
      const st = this.getTableState('outbound');
      if (e.target.id === 'ob_f_from') { s.f.from = e.target.value; st.page = 1; this.obRefreshList(); }
      else if (e.target.id === 'ob_f_to') { s.f.to = e.target.value; st.page = 1; this.obRefreshList(); }
      // P3-1 明细行 edit change 分发（select onchange 走 change 事件）
      else if (e.target.matches && e.target.matches('#ob-edit-lines [data-edit-field]')) {
        const field = e.target.dataset.editField;
        const idx = Number(e.target.dataset.idx);
        if (field === 'pick') this.obPickMaterial(idx, e.target.value);
        else this.obEditSet(idx, field, e.target.value);
      }
      // P3-1 草稿/编辑原单下拉 change
      else if (e.target.id === 'ob_f_origin_doc') { this.obLoadOriginPreview(); }
      else if (e.target.id === 'ob_e_origin_doc') { this.onOutboundOriginChange(); }
    });

    // P3-1 数量格粘贴事件（原 qtyInputCell onPaste 已移除）
    document.addEventListener('paste', e => {
      const t = e.target;
      if (!t || !t.matches) return;
      if (t.matches('#ob-edit-lines [data-edit-field="qty"]')
          || t.matches('#ob-preload [data-ob-preq]')) this.qtyPaste(e);
    });

    document.addEventListener('keydown', e => {
      if (this.currentPage !== 'outbound') return;
      // 数量格回车 = 这一行填完了：焦点回到物料搜索框，继续下一行
      if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('ob-edit-qty')) {
        const kw = document.getElementById('ob_mat_kw');
        if (kw) { e.preventDefault(); kw.focus(); try { kw.select(); } catch (_) {} return; }
      }
      if (e.key === 'Escape') {
        if (document.getElementById('modal-overlay')) { this.closeModal(); return; }
        const ov = document.querySelector('.pu-ov');
        if (ov) { ov.remove(); return; }
        if (this.obState().sel) this.obCloseInspector();
      }
    });

    window.addEventListener('resize', () => {
      if (this.currentPage === 'outbound') this.pinPager('ob-pager');
    });
  },

  async obCloseInspector() {
    const s = this.obState();
    const prev = s.sel;
    s.sel = null; s.wide = false;
    if (this.isStale('outbound')) {
      // 详情栏开着期间发生过写操作：关闭前补拉一次列表，避免回到旧数据
      await this.loadOutboundList();
    } else {
      this.obRenderList();
    }
    this.obRenderInspector();
    if (prev) {
      const el = document.querySelector(`#ob-scroll [data-ob="open"][data-id="${CSS.escape(String(prev))}"]`);
      if (el) el.focus();
    }
  },

  obAction(name, id, el) {
    const s = this.obState();
    const st = this.getTableState('outbound');
    switch (name) {
      case 'open': return this.obOpen(id);
      case 'icl': return this.obCloseInspector();
      case 'wide': s.wide = !s.wide; this.obRenderInspector(); return;
      case 'dt': s.dt = id; this.obRenderInspector(); return;
      case 'kpi': s.kpi = s.kpi === id ? '' : id; st.page = 1; this.obRefreshList(); return;
      case 'clr': s.f = { kw: '', from: '', to: '' }; s.kpi = ''; st.page = 1; this.obRenderFilters(); this.obRefreshList(); return;
      case 'dense': s.dense = !s.dense; document.getElementById('ob-root').classList.toggle('ob-dense', s.dense); if (el) el.setAttribute('aria-pressed', String(s.dense)); return;
      case 'pg': st.page += Number(id); this.obRefreshList(); return;
      case 'ex': { const k = String(id); if (s.ex.has(k)) s.ex.delete(k); else s.ex.add(k); this.obRenderLinesPanel(); return; }
      case 'new': return this.newOutboundDoc();
      case 'edit': return this.editOutboundDoc(s.sel);
      case 'confirm': return this.confirmOutboundDoc();
      case 'print': return this.obPrintDoc();
      case 'export': return this.obExportDoc();
      case 'batch-clear': this._obPick = new Set(); return this.obRenderList();
      case 'batch-confirm': return this.obBatchConfirm();
      case 'batch-export': return this.obBatchExport();
      case 'batch-print': return this.obBatchPrint();
      case 'correct': return this.startOutboundCorrection(s.sel);
      case 'del': return this.deleteOutboundDoc(s.sel);
      case 'to-return': return this.newOutboundDoc('领料退库', s.sel);
    }
  },

  // 状态徽标
  obdStatusBadge(status) {
    return this.docStatusBadge('obd', status);
  },

  // 出库编辑页统一壳：新建 / 编辑 / 更正三态共用（对齐入库、采购编辑页）
  // o: { icon, title, desc, backHtml, badge, formHtml, showLines, linesTitleKey, extraHtml, actions }
  obEditShell(o) {
    this.setMain(this.pageWrap(this.icon(o.icon, 'icon--title') + ' ' + o.title, o.desc || '', '',
      `<div class="data-page" id="outbound-content">
        <div class="pu-edit-bar">
          ${o.backHtml || ''}
          ${o.badge || ''}
        </div>
        <div class="pu-card">
          <div class="pu-card-title"><span>01</span><div>${this.t('pu_section_header')}</div></div>
          <div id="ob-edit-form">${o.formHtml || ''}</div>
        </div>
        ${o.showLines ? `<div class="pu-card">
          <div class="pu-card-title"><span>02</span><div>${this.t(o.linesTitleKey || 'obd_tab_lines')}<small id="ob-edit-line-count"></small></div></div>
          <div id="ob-edit-lines"></div>
        </div>` : ''}
        ${o.extraHtml || ''}
        <div class="pu-edit-actions" id="ob-edit-buttons">${o.actions || ''}</div>
      </div>`));
  },

  // 去向候选：destinations 词库 + 最近出库单实际值（去重）
  obDestCandidates(extra) {
    const set = new Set();
    (this.params?.destinations || []).forEach(d => {
      const v = String(d.name || '').trim();
      if (v) set.add(v);
    });
    (this._obAllDocs || []).forEach(d => {
      const v = String(d.destination || '').trim();
      if (v) set.add(v);
    });
    (extra || []).forEach(v => {
      const s = String(v || '').trim();
      if (s) set.add(s);
    });
    return [...set].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  },

  // 去向输入：可留空、可自由输入，历史文本原样回显
  obDestInputHtml(id, value) {
    const opts = this.obDestCandidates([value])
      .map(v => `<option value="${this.docEsc(v)}"></option>`).join('');
    return `<input id="${id}" list="ob-dest-list" value="${this.docEsc(value || '')}" autocomplete="off" data-ob-auto="1" placeholder="${this.t('obd_destination_ph')}"><datalist id="ob-dest-list">${opts}</datalist>`;
  },

  // 去向候选需要最近出库单：不传 pageSize 拉全量裸数组，与主列表的当前页缓存分开存放
  // （主列表改后端分页后只剩一页，不能再拿它当候选全集）
  async obEnsureDestDocs() {
    if (this._obAllDocs) return this._obAllDocs;
    try { this._obAllDocs = await this.api('/api/outbound-docs?includeHistory=1'); }
    catch (e) { this._obAllDocs = []; }
    return this._obAllDocs;
  },

  // ========== 新建出库单据：独立页面 ==========
  // presetType: 传入「领料退库」时由「退货与退库」模块复用本页创建领料退库单
  // originDocNo: 由原单选择器/出库详情带入的原出库单，进入页面即带出可退明细
  // noOrigin: 无原单退库（不选原出库单，手工添加物料明细；去向/领用人/退库原因必填）
  async newOutboundDoc(presetType, originDocNo, noOrigin) {
    // 新建页不是退库编辑态：显式重置，避免沿用上一张退库单编辑页的标记
    this._obIsReturn = false;
    this._obNoOrigin = false;
    const preset = presetType === '领料退库' ? '领料退库' : '';
    // 领料退库只看 returns.create，正常出库看 outbound.create
    if (!this.can(preset === '领料退库' ? 'returns' : 'outbound', 'manage')) {
      this.toast(this.t('no_perm_msg'), 'error');
      return;
    }
    this._obNoOrigin = !!preset && !!noOrigin;
    const now = new Date();
    const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    let docNo = '';
    try {
      const next = await this.api('/api/outbound-docs/next-no?date=' + date + '&txnType=' + encodeURIComponent(preset || '正常出库'));
      docNo = next.doc_no || '';
    } catch (e) { /* 单号预览失败不阻断创建 */ }
    await this.obEnsureDestDocs();

    // 领料退库已迁出到独立模块，出库页不再提供该类型；仅当外部显式预设时才出现
    const typeOptions = preset
      ? `<option value="领料退库">${this.t('out_return')}</option>`
      : `<option value="正常出库">${this.t('out_normal')}</option>`;
    const pageTitle = this._obNoOrigin ? this.t('ret_no_origin_new') : (preset ? this.t('ret_new_stock') : this.t('obd_add'));

    // 2C：领料退库可关联原出库单（只列已过账的正常出库单）；无原单退库不显示该字段
    let originOptions = '';
    this._obOriginCandidates = [];
    if (preset && !this._obNoOrigin) {
      try {
        const docs = await this.api('/api/outbound-docs?txnType=' + encodeURIComponent('正常出库'));
        this._obOriginCandidates = (docs || []).filter(d => d.status === 'posted');
        originOptions = this._obOriginCandidates
          .map(d => `<option value="${this.docEsc(d.doc_no)}"${d.doc_no === (originDocNo || '') ? ' selected' : ''}>${this.docEsc(d.doc_no)} · ${this.docEsc(d.date)} · ${this.docEsc(d.destination || '')}</option>`).join('');
      } catch (e) { /* 原单列表拉取失败不阻断创建 */ }
    }
    const originField = (preset && !this._obNoOrigin) ? `
              <div class="form-group u-full"><label>${this.t('ret_origin_doc')}</label>
                <select id="ob_f_origin_doc"><option value="">${this.t('ret_origin_none')}</option>${originOptions}</select>
                <small class="u-muted-sm">${this.t('ret_origin_hint')}</small>
              </div>` : '';
    const reasonField = this._obNoOrigin ? `
              <div class="form-group u-full"><label>${this.t('ret_return_reason')} *</label>
                <input id="ob_f_return_reason" value="" placeholder="${this.t('ret_return_reason_ph')}">
                <small class="u-muted-sm">${this.t('ret_no_origin_hint')}</small>
              </div>` : '';
    const reqMark = this._obNoOrigin ? ' *' : '';

    this._obView = 'new';
    const formHtml = `<div class="form-grid u-max-none">
            <div class="form-group"><label>${this.t('obd_no')}</label><input id="ob_f_no" value="${docNo}" readonly placeholder="${this.t('obd_no_after_save')}"></div>
            <div class="form-group"><label>${this.t('obd_date')} *</label><input id="ob_f_date" type="date" value="${date}"></div>
            <div class="form-group"><label>${this.t('obd_type')} *</label><select id="ob_f_txn_type">${typeOptions}</select></div>
            ${originField}
            <div class="form-group"><label>${this.t('obd_destination')}${reqMark}</label>${this.obDestInputHtml('ob_f_destination', '')}</div>
            <div class="form-group"><label>${this.t('obd_receiver')}${reqMark}</label><input id="ob_f_receiver" value="" data-ob-auto="1"></div>
            <div class="form-group"><label>${this.t('obd_handler')}</label><input id="ob_f_handler" value="${this.user?.name || this.user?.username || ''}"></div>
            ${reasonField}
            <div class="form-group u-full"><label>${this.t('obd_remarks')}</label><textarea id="ob_f_remarks" rows="2"></textarea></div>
          </div>`;
    this.obEditShell({
      icon: 'plus',
      title: pageTitle,
      desc: this._obNoOrigin ? this.t('ret_no_origin_hint') : this.t('obd_create_hint'),
      backHtml: `<span class="action-link" data-act="backToOutboundList">← ${this.t('obd_back_list')}</span>`,
      badge: this.obdStatusBadge('draft'),
      formHtml,
      extraHtml: '<div id="ob-preload"></div>',
      actions: `<button type="button" class="btn btn-outline" data-act="backToOutboundList">${this.t('cancel')}</button>
          <button type="button" class="btn btn-primary" data-act="createOutboundDoc">${this.t('pu_create_and_add')}</button>`
    });
    if (preset && originDocNo && !this._obNoOrigin) this.obLoadOriginPreview();
    // 根容器 click 委托（新建/编辑页共用 outbound-content）
    const root = document.getElementById('outbound-content');
    if (root) root.addEventListener('click', this._obRootActHandler || (this._obRootActHandler = (e) => {
      const a = e.target.closest('[data-act]');
      if (!a) return;
      e.stopPropagation();
      e.preventDefault();
      switch (a.dataset.act) {
        case 'backToOutboundList': App.backToOutboundList(); break;
        case 'createOutboundDoc': App.createOutboundDoc(); break;
        case 'backToOutboundDetail': App.backToOutboundDetail(a.dataset.doc); break;
        case 'addOutboundEditRow': App.addOutboundEditRow(); break;
        case 'showOutboundBatchPicker': App.showOutboundBatchPicker(); break;
        case 'saveOutboundDraft': App.saveOutboundDraft(); break;
        case 'confirmOutboundCorrection': App.confirmOutboundCorrection(); break;
        case 'fillOutboundOriginLines': App.fillOutboundOriginLines(); break;
        case 'confirmOutboundDocFromEdit': App.confirmOutboundDocFromEdit(); break;
        case 'removeOutboundEditRow': App.removeOutboundEditRow(Number(a.dataset.row)); break;
      }
    }));
  },

  // 退库建单/切原单：去向、领用人自动带出（不覆盖用户手改过的值）
  // dataset.auto='1' 自动带出值；'0' 用户手改过，任何情况下都不再覆盖
  obApplyOriginHeader(src) {
    if (!src) return;
    const isEdit = this._obView === 'edit';
    if (!document.getElementById(isEdit ? 'ob_e_origin_doc' : 'ob_f_origin_doc')) return;
    const fill = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      const auto = el.dataset.auto;
      if (auto === '0') return;
      if (auto !== '1' && String(el.value || '').trim() !== '') return;
      const v = String(val || '');
      el.value = v;
      if (v.trim()) el.dataset.auto = '1'; else delete el.dataset.auto;
    };
    fill(isEdit ? 'ob_e_destination' : 'ob_f_destination', src.destination);
    fill(isEdit ? 'ob_e_receiver' : 'ob_f_receiver', src.receiver);
  },

  // 原出库单可退明细预览（退库新建页，可填退库数量）
  async obLoadOriginPreview() {
    const box = document.getElementById('ob-preload');
    if (!box) return;
    this._obPreloadLines = null;
    const docNo = document.getElementById('ob_f_origin_doc')?.value || '';
    if (!docNo) { box.innerHTML = ''; return; }
    let res = {};
    try { res = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/returnable'); }
    catch (e) { box.innerHTML = `<div class="info-banner">${this.docEsc(e.message)}</div>`; return; }
    this.obApplyOriginHeader(res);
    const usable = (res.lines || []).filter(r => Number(r.remaining) > 0);
    if (!usable.length) { box.innerHTML = `<div class="info-banner">${this.t('ret_no_returnable')}</div>`; return; }
    this._obPreloadLines = usable.map(r => ({
      code: r.code, qty: '', origin_line_id: r.id, max_qty: Number(r.remaining) || 0,
      cost_price: r.cost_price, material_name: r.material_name, material_spec: r.material_spec, material_brand: r.material_brand, remarks: ''
    }));
    const vp = usable.length > 0 && this.hasField(usable[0], 'cost_price');
    const trs = usable.map((r, i) => `<tr>
      <td>${this.docEsc(r.code)}</td><td>${this.docEsc(r.material_category || '')}</td><td>${this.docEsc(r.material_name || '')}</td>
      <td>${this.docEsc(r.material_spec || '')}</td><td>${this.docEsc(r.material_brand || '')}</td>
      <td class="text-right">${this.fmtQty(r.qty)}</td><td class="text-right">${this.fmtQty(r.returned_qty)}</td>
      <td class="text-right"><b>${this.fmtQty(r.remaining)}</b></td>
      <td class="u-min-w-110"><input type="number" step="0.01" min="0.01" max="${r.remaining}" id="ob_pre_qty_${i}" data-ob-preq="${i}"></td>
      ${vp ? `<td class="text-right">${this.fmtMoney(r.cost_price)}</td>` : ''}</tr>`).join('');
    box.innerHTML = `<div class="pu-card">
      <div class="pu-card-title"><span>02</span><div>${this.t('ret_lines_stock')}<small>${this.t('ret_source_preview_hint', { n: usable.length })}</small></div></div>
      <div class="table-wrap u-scroll-280"><table><thead><tr>
        <th>${this.t('mat_code')}</th><th>${this.t('mat_category')}</th><th>${this.t('mat_name')}</th><th>${this.t('mat_spec')}</th><th>${this.t('mat_brand')}</th>
        <th class="text-right">${this.t('ret_source_orig_qty')}</th><th class="text-right">${this.t('ret_source_returned_qty')}</th>
        <th class="text-right">${this.t('ret_remaining_qty')}</th><th class="text-right">${this.t('ret_qty')}</th>
        ${vp ? `<th class="text-right">${this.t('out_cost_price')}</th>` : ''}
      </tr></thead><tbody>${trs}</tbody></table></div></div>`;
  },

  obPreQtyInput(idx, el) {
    const l = (this._obPreloadLines || [])[idx];
    if (l) l.qty = this.qtyInput(el);
  },

  // 新建页是否有实质内容：任一明细行，或单头关键字段（领用单位/领用人/来源/备注）任一非空
  obNewPageHasContent() {
    const rows = this._obPreloadLines || [];
    if (rows.some(l => String(l.code || '').trim())) return true;
    if (document.querySelectorAll('#ob-preload tbody tr').length > 0) return true;
    const dest = (document.getElementById('ob_f_destination')?.value || '').trim();
    const receiver = (document.getElementById('ob_f_receiver')?.value || '').trim();
    const remarks = (document.getElementById('ob_f_remarks')?.value || '').trim();
    const origin = (document.getElementById('ob_f_origin_doc')?.value || '').trim();
    const reason = (document.getElementById('ob_f_return_reason')?.value || '').trim();
    return !!(dest || receiver || remarks || origin || reason);
  },

  // 无原单退库单头必填校验：返回第一条缺失字段的提示 key；不适用时返回空串
  // isNew=true 读新建页 ob_f_*，否则读编辑页 ob_e_*
  obNoOriginHeaderMissing(isNew) {
    if (!this._obNoOrigin) return '';
    const p = isNew ? 'ob_f_' : 'ob_e_';
    const get = k => String(document.getElementById(p + k)?.value || '').trim();
    if (!get('destination')) return 'ret_no_origin_dest_required';
    if (!get('receiver')) return 'ret_no_origin_receiver_required';
    if (!get('return_reason')) return 'ret_no_origin_reason_required';
    return '';
  },

  // 必填提示 key → 对应输入框 id（新建页 / 编辑页前缀不同）
  obNoOriginFieldOf(key, isNew) {
    const p = isNew ? 'ob_f_' : 'ob_e_';
    if (key === 'ret_no_origin_dest_required') return p + 'destination';
    if (key === 'ret_no_origin_receiver_required') return p + 'receiver';
    return p + 'return_reason';
  },

  // 空草稿时定位到第一个可填写的单头字段（领用去向 → 领用人 → 经手人 → 备注）
  obFirstEmptyHeaderField(prefix) {
    const ids = [prefix + 'destination', prefix + 'receiver', prefix + 'handler', prefix + 'remarks'];
    return ids.find(id => {
      const el = document.getElementById(id);
      return el && !String(el.value || '').trim();
    }) || ids[0];
  },

  // 退货明细数量：定位到第一行数量输入框；没有可填行时闪烁整块明细区
  obFailPreloadQty(msg) {
    const first = document.querySelector('#ob-preload input[id^="ob_pre_qty_"]');
    if (first) this.failField(first.id, msg);
    else this.flagBlock('ob-preload', msg);
  },

  // 离开编辑页前处理占位空草稿：零明细且单头无关键字段时自动删除
  async obDropEmptyDraftOnLeave() {
    const d = this._obDetail;
    const docNo = this._obDocNo;
    if (!d || !docNo || d.status !== 'draft') return false;
    if ((this._obEditLines || []).length > 0) return false;
    const dest = (document.getElementById('ob_e_destination')?.value || '').trim();
    const receiver = (document.getElementById('ob_e_receiver')?.value || '').trim();
    const remarks = (document.getElementById('ob_e_remarks')?.value || '').trim();
    const origin = (document.getElementById('ob_e_origin_doc')?.value || '').trim()
      || String(d.origin_doc_no || '').trim();
    const reason = (document.getElementById('ob_e_return_reason')?.value || '').trim()
      || String(d.return_reason || '').trim();
    if (dest || receiver || remarks || origin || reason) return false;
    try {
      await this.api('/api/outbound-docs/' + encodeURIComponent(docNo), 'DELETE');
      this.toast(this.t('empty_draft_not_saved'));
    } catch (e) {
      return false; // 删除失败不阻断返回
    }
    this._obDocNo = '';
    this._obDetail = null;
    this._obEditLines = [];
    return true;
  },

  async createOutboundDoc() {
    // 空草稿不落地：没有任何明细行，且单头关键字段全空时不建单。
    // 提示要落到具体输入框，否则用户不知道该填哪里。
    if (!this.obNewPageHasContent()) {
      this.failField(this.obFirstEmptyHeaderField('ob_f_'), this.t('empty_draft_not_saved'));
      return;
    }
    // 无原单退库：三项必填逐个拦（前端即时提示，后端另有硬校验）
    const missing = this.obNoOriginHeaderMissing(true);
    if (missing) {
      this.failField(this.obNoOriginFieldOf(missing, true), this.t(missing));
      return;
    }
    if (!this.validateForm({ ob_f_date: [{ rule: 'required' }] })) return;
    const body = {
      doc_no: document.getElementById('ob_f_no')?.value || '',
      date: document.getElementById('ob_f_date')?.value,
      txn_type: document.getElementById('ob_f_txn_type')?.value,
      destination: document.getElementById('ob_f_destination')?.value,
      receiver: document.getElementById('ob_f_receiver')?.value.trim(),
      handler: document.getElementById('ob_f_handler')?.value.trim(),
      remarks: document.getElementById('ob_f_remarks')?.value.trim(),
      return_reason: document.getElementById('ob_f_return_reason')?.value.trim(),
      origin_doc_no: document.getElementById('ob_f_origin_doc')?.value || ''
    };
    const originSel = document.getElementById('ob_f_origin_doc');
    if (originSel) {
      body.origin_doc_no = originSel.value || '';
      if (!body.origin_doc_no) { this.failField('ob_f_origin_doc', this.t('ret_origin_required')); return; }
      const chosen = (this._obPreloadLines || []).filter(l => parseFloat(l.qty) > 0);
      if (!chosen.length) { this.obFailPreloadQty(this.t('ret_qty_required')); return; }
      for (const l of chosen) {
        if (parseFloat(l.qty) > Number(l.max_qty || 0) + 1e-9) {
          const i = (this._obPreloadLines || []).indexOf(l);
          this.failField('ob_pre_qty_' + i, this.t('ret_qty_over_available', { n: 1, max: this.fmtQty(l.max_qty) }));
          return;
        }
      }
      body.lines = chosen.map(l => ({ code: l.code, qty: parseFloat(l.qty), origin_line_id: l.origin_line_id, remarks: l.remarks || '' }));
    }
    try {
      const r = await this.api('/api/outbound-docs', 'POST', body);
      this.toast(this.t('obd_created'));
      await this.editOutboundDoc(r.doc_no);
    } catch (e) { this.toast(e.message, 'error'); }
  },

  // 出库/入库共用样式已收敛到 public/css/pages.css，不再运行时注入

  // ========== 出库单据详情（右侧栏，原地展开） ==========
  // 对外入口保持不变，入库/采购跨模块互链仍调用这个函数
  async openOutboundDoc(docNo) {
    if (!docNo) return;
    const s = this.obState();
    s.sel = docNo;
    if (this.currentPage !== 'outbound' || !document.getElementById('ob-root')) {
      // 由 renderOutbound 统一重取列表、定位并展开该单详情
      this._obRevealDoc = docNo;
      return this.gotoPage('outbound');
    }
    // 跨模块跳转/确认更正后，列表状态可能已变化，先刷新数据再展开详情栏
    await this.loadOutboundList();
    await this.obRevealDoc(docNo);
    await this.obOpen(docNo);
    this.docRowFlash('ob-scroll', 'tr[data-ra="outbound"][data-id="' + CSS.escape(String(docNo)) + '"]');
  },

  // 按单据真实状态把行定位到列表：必要时清掉挡住该行的筛选 → 翻到该行所在页
  async obRevealDoc(docNo) {
    const all = await this.obEnsureDestDocs();
    const row = all.find(r => r.doc_no === docNo);
    if (!row) return false;
    const s = this.obState();
    if (!this.obVisibleRows(all).some(r => r.doc_no === docNo)) {
      s.f = { kw: '', from: '', to: '' };
      s.kpi = '';
      this.obRenderFilters();
    }
    const st = this.getTableState('outbound');
    st.page = 1;
    const rows = this.sortData(this.obVisibleRows(all), st.sortKey, st.sortDir);
    const idx = rows.findIndex(r => r.doc_no === docNo);
    if (idx >= 0) st.page = Math.floor(idx / st.pageSize) + 1;
    await this.obRefreshList();
    return true;
  },

  async obOpen(docNo) {
    const s = this.obState();
    if (s.sel !== docNo) {
      s.dt = 'lines'; s.lq = ''; s.ex = new Set();
    }
    s.sel = docNo;
    this._obDocNo = docNo;
    this._obDetail = null;
    this._obDetailCache[docNo] = { loading: true };
    this.obRenderList();
    this.obRenderInspector();
    try {
      const d = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo));
      this._obDetailCache[docNo] = { d };
      this._obDetail = d;
    } catch (e) {
      this._obDetailCache[docNo] = { error: e.message };
    }
    if (this.obState().sel !== docNo) return;
    this.obRenderInspector();
  },

  obRenderInspector() {
    const s = this.obState();
    const box = document.getElementById('ob-insp');
    const split = document.getElementById('ob-split');
    if (!box || !split) return;
    if (!s.sel) {
      box.hidden = true; box.innerHTML = '';
      split.classList.remove('open', 'wide');
      return;
    }
    box.hidden = false;
    split.classList.add('open');
    split.classList.toggle('wide', s.wide);
    const rec = this._obDetailCache[s.sel];
    if (!rec || rec.loading) { box.innerHTML = `${this.skeleton('detail')}`; return; }
    if (rec.error) { box.innerHTML = `<div class="pu-empty">${this.docEsc(rec.error)}</div>`; return; }
    const d = rec.d;
    this._obDetail = d;
    const lines = d.lines || [];
    const related = Array.isArray(d.related_returns) ? d.related_returns : [];
    const logs = Array.isArray(d.logs) ? d.logs : [];
    if (!['lines', 'related', 'logs'].includes(s.dt)) s.dt = 'lines';

    const metaRows = [
      [this.t('obd_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at)],
      [this.t(d.txn_type === '领料退库' ? 'out_return_destination' : 'obd_destination'), d.destination],
      [this.t(d.txn_type === '领料退库' ? 'out_return_receiver' : 'obd_receiver'), d.receiver],
      [this.t('obd_handler'), d.handler],
      [this.t('obd_created_by'), d.created_by],
      [this.t('obd_created_at'), this.fmtDateTime(d.created_at)],
    ];
    if (d.confirmed_by) metaRows.push([this.t('obd_confirmed_by'), d.confirmed_by]);
    if (d.confirmed_at) metaRows.push([this.t('obd_confirmed_at'), this.fmtDateTime(d.confirmed_at)]);
    // 无原单退库：退库原因随单头展示，便于追溯
    if (d.txn_type === '领料退库' && String(d.return_reason || '').trim()) {
      metaRows.push([this.t('ret_return_reason'), d.return_reason]);
    }
    if (d.status === 'voided') {
      metaRows.push([this.t('ibd_voided_at'), this.fmtDateTime(d.voided_at)]);
      metaRows.push([this.t('ibd_voided_by'), d.voided_by]);
    }
    metaRows.push([this.t('obd_remarks'), d.remarks]);

    const tabs = [
      ['lines', this.t('obd_tab_lines'), lines.length],
      ['related', this.t('obd_tab_related_returns'), related.length],
      ['logs', this.t('pu_tab_logs'), logs.length],
    ];

    const originBar = (d.txn_type === '领料退库')
      ? (String(d.origin_doc_no || '').trim()
        ? `<div class="ob-link-bar">${this.t('ret_origin_doc')}${this.t('colon')}<button type="button" class="pu-lk" data-ob="open" data-id="${this.docEsc(d.origin_doc_no)}">${this.docEsc(d.origin_doc_no)}</button></div>`
        : `<div class="ob-link-bar"><span class="badge badge-muted">${this.t('ret_no_origin_badge')}</span> ${this.t('ret_no_origin_tab_empty')}</div>`)
      : '';

    box.classList.remove('ob-voided-panel');
    // —— 详情卡结构：docInspShell（ui-kit 公共骨架）——
    box.innerHTML = this.docInspShell({
      bodyPrefix: `<button type="button" class="btn btn-outline btn-sm pu-mback" data-ob="icl">← ${this.t('pu_back_list')}</button> ${this.crossLinkBackBtn('outbound', d.doc_no)}`,
      headTypeLabel: this.obTypeLabel(d.txn_type),
      headDocNo: this.docEsc(d.doc_no),
      revisionBadgeHtml: this.docRevisionBadge(d.doc_no),
      statusBadgeHtml: this.obdStatusBadge(d.status),
      navHtml: this.docNavHtml(),
      wideOn: s.wide,
      toggleWideAttr: 'data-ob="wide"',
      closeAttr: 'data-ob="icl"',
      metaRows: metaRows,
      bannerHtml: originBar + this.obCorrectionBarHtml(d),
      tabs: tabs,
      activeTab: s.dt,
      tabDataPrefix: 'ob',
      tabAction: 'dt',
      panelId: 'ob-dpanel',
      footHtml: this.obRenderFoot(d, lines),
    });
    this.obRenderDetailPanel();
    this.pinPager('ob-pager');
  },

  obCorrectionBarHtml(d) {
    const c = d.correction || {};
    // 作废提示走公共形态（与入库/退货/查询中心一致），不再混在更正条里
    const voided = d.status === 'voided'
      ? this.docVoidBannerHtml(d, String(d.corrected_by_doc_no || '')
        ? `<button type="button" class="pu-lk" data-ob="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button>`
        : '')
      : '';
    const parts = [];
    if (d.status !== 'voided' && String(d.corrected_by_doc_no || '')) {
      parts.push(`<span>${this.t('ibd_corr_to')} <button type="button" class="pu-lk" data-ob="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button></span>`);
    }
    if (String(d.corrects_doc_no || '')) {
      parts.push(`<span>${this.icon('edit')} ${this.t('ibd_corr_from')} <button type="button" class="pu-lk" data-ob="open" data-id="${this.docEsc(d.corrects_doc_no)}">${this.docEsc(d.corrects_doc_no)}</button></span>`);
    }
    if (c && c.has_draft && String(c.draft_doc_no || '') && (this.can(this.obPermModule(d), 'correct') || this.can(this.obPermModule(d), 'void'))) {
      parts.push(`<span>${this.t('ibd_corr_draft_link')} <button type="button" class="pu-lk" data-ob="open" data-id="${this.docEsc(c.draft_doc_no)}">${this.docEsc(c.draft_doc_no)}</button></span>`);
    }
    return voided + (parts.length ? `<div class="ui-note ui-note--info">${parts.join('<i>·</i>')}</div>` : '');
  },

  // 退库类单据的权限归属 returns 模块，其余归 outbound
  obPermModule(d) {
    return d && d.txn_type === '领料退库' ? 'returns' : 'outbound';
  },

  // 详情栏底部按钮组（原工具栏按钮，逻辑不变，只换容器）
  obRenderFoot(d, lines) {
    const isDraft = d.status === 'draft';
    const isCorrDraft = isDraft && !!String(d.corrects_doc_no || '');
    const permMod = this.obPermModule(d);
    // 更正草稿：correct 或 void 都可继续编辑（void-only 用户删空明细后零行确认作废）
    const canCorrDraft = this.can(permMod, 'correct') || this.can(permMod, 'void');
    const canEditDoc = isCorrDraft ? canCorrDraft : this.can(permMod, 'manage');
    const canPost = this.can(permMod, 'post');
    const canCorrect = canCorrDraft;
    const hasLines = lines.length > 0;
    let foot = '';
    if (isDraft && canEditDoc) {
      foot += `<button type="button" class="btn btn-outline" data-ob="edit">${hasLines ? this.t('obd_edit') : this.t('obd_add_line')}</button>`;
    }
    // 过账是独立动作：只有 post 权限才出现确认入口
    if (isDraft && !isCorrDraft && hasLines && canPost) {
      foot += `<button type="button" class="btn btn-primary" data-ob="confirm">${this.t(d.txn_type === '领料退库' ? 'obd_confirm_return' : 'obd_confirm')}</button>`;
    }
    // 只读输出（打印/导出）：属于查看权限，不挂编辑/删除权
    foot += `<button type="button" class="btn btn-outline" data-ob="print">${this.t('doc_print')}</button>`;
    foot += `<button type="button" class="btn btn-outline" data-ob="export">${this.t('doc_export')}</button>`;
    // 退库按钮（仅原单已过账时显示；退库单自身不重复出现）
    if (d.txn_type !== '领料退库' && d.status === 'posted' && this.can('returns', 'manage')) {
      foot += `<button type="button" class="btn btn-outline" data-ob="to-return">${this.t('ret_from_outbound')}</button>`;
    }
    // 更正入口：已过账、未被更正过（作废单不可再更正）
    if (d.correction && d.correction.eligible && canCorrect) {
      foot += `<button type="button" class="btn btn-outline" data-ob="correct">${this.t('ibd_corr')}</button>`;
    }
    if (isDraft && this.can(permMod, 'delete')) {
      foot += `<button type="button" class="btn btn-danger" data-ob="del">${hasLines ? this.t('obd_delete_draft') : this.t('obd_delete_empty')}</button>`;
    }
    return foot;
  },

  // ========== 单据打印 / 导出（组装通用 doc，细节由 02-ui-kit 统一处理） ==========
  // detail 可选：批量打印时直接传入已拉取的详情
  obDocModel(detail) {
    const s = this.obState();
    const rec = detail ? { d: detail } : this._obDetailCache[s.sel];
    if (!rec || !rec.d) return null;
    const d = rec.d;
    const lines = d.lines || [];
    const isReturn = d.txn_type === '领料退库';
    // 无价格权限时服务端已删除 cost_price/cost_amount，金额列随字段是否存在决定
    const vp = lines.length > 0 && this.hasField(lines[0], 'cost_price');
    const va = lines.length > 0 && this.hasField(lines[0], 'cost_amount');
    const cols = [
      { label: this.t('mat_code'), key: 'code' },
      { label: this.t('mat_category'), key: 'material_category' },
      { label: this.t('mat_name'), key: 'material_name' },
      { label: this.t('mat_spec'), key: 'material_spec' },
      { label: this.t('mat_brand'), key: 'material_brand' },
      { label: this.docQtyLabel(d.txn_type), align: 'right', value: r => this.qtyWithUnit(this.qtyAbs(r.qty), r.material_unit) },
    ];
    if (vp) cols.push({ label: this.t('out_cost_price'), align: 'right', value: r => this.fmtMoney(r.cost_price) });
    if (va) cols.push({ label: this.t('out_cost_amount'), align: 'right', value: r => this.fmtMoney(r.cost_amount) });
    cols.push({ label: this.t(isReturn ? 'out_return_receiver' : 'out_receiver'), value: r => r.receiver || '' });
    cols.push({ label: this.t('out_remarks'), value: r => r.remarks || '' });

    const sum = k => lines.reduce((a, l) => a + Number(l[k] || 0), 0);
    const meta = [
      [this.t('obd_type'), this.obTypeLabel(d.txn_type)],
      [this.t('obd_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at) || ''],
      [this.t(isReturn ? 'out_return_destination' : 'obd_destination'), d.destination || ''],
      [this.t(isReturn ? 'out_return_receiver' : 'obd_receiver'), d.receiver || ''],
      [this.t('obd_handler'), d.handler || ''],
      [this.t('obd_status'), this.obdStatusBadge(d.status).replace(/<[^>]+>/g, '')],
      [this.t('obd_lines'), String(lines.length)],
      [this.docQtyLabel(d.txn_type), this.fmtQty(Math.abs(sum('qty')))],
    ];
    if (isReturn && String(d.origin_doc_no || '').trim()) meta.push([this.t('ret_origin_doc'), d.origin_doc_no]);
    if (isReturn && String(d.return_reason || '').trim()) meta.push([this.t('ret_return_reason'), d.return_reason]);
    if (va) meta.push([this.t('out_cost_amount'), this.fmtMoney(sum('cost_amount'))]);
    meta.push([this.t('obd_remarks'), d.remarks || '']);

    return {
      title: d.doc_no,
      subtitle: this.obTypeLabel(d.txn_type),
      meta, columns: cols, rows: lines,
      filename: `${d.doc_no}_${this.today().replace(/-/g, '')}.csv`,
    };
  },

  obPrintDoc() {
    const doc = this.obDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDoc(doc);
  },

  obExportDoc() {
    const doc = this.obDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.exportDocCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  // ========== 批量操作 ==========
  async obBatchConfirm() {
    const rows = this.obPickRows().filter(r => r.status === 'draft');
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    this.confirmDialog(this.t('pu_batch_confirm_title'), this.t('pu_batch_confirm_msg', { n: rows.length }), async () => {
      let ok = 0;
      const errors = [];
      for (const r of rows) {
        try {
          await this.api('/api/outbound-docs/' + encodeURIComponent(r.doc_no) + '/confirm', 'POST', {});
          ok++;
        } catch (e) { errors.push({ no: r.doc_no, msg: e.message }); }
      }
      this.toast(this.t('pu_batch_done', { ok, fail: errors.length }), errors.length ? 'warning' : 'success');
      this._obPick = new Set();
      await this.obRefreshList();
      if (errors.length) {
        this.showModal(`<h3>${this.t('pu_batch_confirm_title')}</h3>`, this.batchFailHtml(errors),
          this.t('close'), () => this.closeModal(), null, errors.length > 6);
      }
    }, null, 'primary');
  },

  // 导出所选：单据清单（不含明细）
  obBatchExport() {
    const rows = this.obPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const vp = this.hasField(rows[0], 'total_amount');
    const head = [this.t('obd_no'), this.t('obd_date'), this.t('obd_type'), this.t('obd_destination'),
      this.t('obd_lines'), this.t('obd_qty'), vp ? this.t('obd_amount') : '', this.t('obd_handler'), this.t('obd_status'), this.t('obd_remarks')]
      .filter(Boolean);
    const statusText = {
      draft: this.t('obd_status_draft'), posted: this.t('obd_status_posted'), voided: this.t('ibd_status_voided'),
    };
    const out = [head.map(h => this.csvCell(h)).join(',')];
    rows.forEach(r => {
      const cells = [r.doc_no, this.fmtDocDate(r.date, r.created_at, r.confirmed_at), this.obTypeLabel(r.txn_type),
        r.destination || '', r.line_count || 0, this.qtyAbs(r.total_qty)];
      if (vp) cells.push(r.total_amount == null ? '' : r.total_amount);
      cells.push(r.handler || '', statusText[r.status] || r.status || '', r.remarks || '');
      out.push(cells.map(v => this.csvCell(v)).join(','));
    });
    const name = 'outbound-batch-' + this.today() + '.csv';
    this.downloadCsv(name, out.join('\r\n'));
    this.toast(this.t('doc_export_done', { name }));
  },

  // 打印所选：逐单拉详情后合并成一次打印任务，每单各占一页
  async obBatchPrint() {
    const rows = this.obPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const docs = [];
    for (const r of rows) {
      try {
        const d = await this.api('/api/outbound-docs/' + encodeURIComponent(r.doc_no));
        const m = this.obDocModel(d);
        if (m) docs.push(m);
      } catch (_) { /* 单张失败不影响其余单据 */ }
    }
    if (!docs.length) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDocs(docs);
  },

  // 详情子页签内容：明细 / 关联退库单 / 操作日志（日志永远最后）
  obRenderDetailPanel() {
    const s = this.obState();
    const box = document.getElementById('ob-dpanel');
    if (!box) return;
    const rec = this._obDetailCache[s.sel];
    if (!rec || !rec.d) { box.innerHTML = ''; return; }
    const d = rec.d;
    if (s.dt === 'related') return this.obRenderRelatedReturns(d);
    if (s.dt === 'logs') { box.innerHTML = this.obLogsPanel(d.logs || []); return; }
    return this.obRenderLinesPanel();
  },

  // 明细：窄栏用手风琴，宽屏用可排序表格
  obRenderLinesPanel() {
    const s = this.obState();
    const box = document.getElementById('ob-dpanel');
    if (!box) return;
    const rec = this._obDetailCache[s.sel];
    if (!rec || !rec.d) return;
    const d = rec.d;
    const lines = d.lines || [];
    this.docLinesBind('outbound', () => { const s = this.obState(); s.dt = 'lines'; s.wide = true; this.obRenderInspector(); });

    if (s.wide) {
      this._tableRenderers['outbound_detail_lines'] = () => this.obRenderLinesPanel();
      box.innerHTML = `<div id="ob-lines-body">${this.obDetailLinesTable(lines)}</div>`;
      return;
    }

    if (!lines.length) {
      box.innerHTML = d.status === 'draft'
        ? `<div class="ib-empty-draft"><b>${this.t('obd_empty_draft_title')}</b><div class="u-muted-sm ib-empty-draft-desc">${this.t('obd_empty_draft_desc')}</div>${this.can(this.obPermModule(d), 'manage') ? `<button type="button" class="btn btn-primary btn-sm" data-ob="edit">${this.t('obd_empty_draft_add')}</button>` : ''}</div>`
        : `<div class="pu-empty">${this.t('pu_no_lines')}</div>`;
      return;
    }

    const f = s.lq
      ? lines.filter(l => this.matchKeywords([l.code, l.material_name, l.material_spec, l.material_brand, l.receiver, l.remarks], s.lq))
      : lines;
    const shown = this.docLinesShown('outbound', f.length);
    let html = `<div class="pu-lqtoolbar">
      <input id="ob_lqi" type="search" value="${this.docEsc(s.lq)}" placeholder="${this.t('pu_inline_search_ph')}" aria-label="${this.t('pu_inline_search_ph')}">
    </div>
    <p class="pu-cnt">${this.t('pu_shown_count', { shown, total: f.length })}</p>`;
    if (!f.length) { box.innerHTML = html + `<div class="pu-empty">${this.t('pu_no_lines')}</div>`; return; }
    html += `<ul class="pu-lines">` + f.slice(0, shown).map(l => {
      const ex = s.ex.has(String(l.id));
      return `<li class="pu-line">
        <button type="button" class="pu-line-h" data-ob="ex" data-id="${l.id}" aria-expanded="${ex}">
          <span class="pu-line-n"><strong>${this.docEsc(l.code)}</strong> ${this.docEsc(l.material_name || '')} <span class="pu-mu">${this.docEsc(l.material_spec || '')}${l.material_brand ? ` · ${this.docEsc(l.material_brand)}` : ''}</span></span>
          <span class="pu-line-q">${this.qtyWithUnit(this.qtyAbs(l.qty), l.material_unit)}</span>
        </button>
        ${ex ? `<div class="pu-line-d">
          <div class="pu-mu">${this.hasField(l, 'cost_price') ? `${this.t('out_cost_price')} ${this.fmtMoney(l.cost_price)} · ${this.t('out_cost_amount')} ${this.fmtMoney(l.cost_amount)}` : ''}${l.cost_basis ? `${this.hasField(l, 'cost_price') ? ' · ' : ''}${this.t('cost_basis_label')} ${this.costBasisBadge(l.cost_basis)}` : ''}${l.receiver ? `${(this.hasField(l, 'cost_price') || l.cost_basis) ? ' · ' : ''}${this.t('out_receiver')} ${this.docEsc(l.receiver)}` : ''}</div>
          ${l.remarks ? `<div>${this.t('out_remarks')}${this.t('colon')}${this.docEsc(l.remarks)}</div>` : ''}
        </div>` : ''}
      </li>`;
    }).join('') + '</ul>';
    html += this.docLinesToggleHtml('outbound', f.length);
    box.innerHTML = html;
  },

  obDetailLinesTable(lines) {
    const vp = lines.length > 0 && this.hasField(lines[0], 'cost_price');
    const isReturn = ((this._obDetail || {}).txn_type) === '领料退库';
    const tid = 'outbound_detail_lines';
    const cols = [
      ['code', this.t('mat_code'), r => this.docEsc(r.code)],
      ['material_category', this.t('mat_category'), r => this.docEsc(r.material_category || '')],
      ['material_name', this.t('mat_name'), r => this.docEsc(r.material_name || '')],
      ['material_spec', this.t('mat_spec'), r => this.docEsc(r.material_spec || '')],
      ['material_brand', this.t('mat_brand'), r => this.docEsc(r.material_brand || '')],
      ['qty', this.docQtyLabel((this._obDetail || {}).txn_type), r => this.qtyWithUnit(this.qtyAbs(r.qty), r.material_unit), true],
      ['cost_basis', this.t('cost_basis_label'), r => this.costBasisBadge(r.cost_basis)],
      ['cost_price', this.t('out_cost_price'), r => this.fmtMoney(r.cost_price), true, vp],
      ['cost_amount', this.t('out_cost_amount'), r => this.fmtMoney(r.cost_amount), true, vp],
      ['receiver', this.t(isReturn ? 'out_return_receiver' : 'out_receiver'), r => this.docEsc(r.receiver || '')],
      ['remarks', this.t('out_remarks'), r => this.cellClip(r.remarks)],
    ];
    const shown = cols.filter(c => c[4] !== false);
    const st = this.detailTableState(tid, lines.length);
    const sorted = this.sortData(lines, st.sortKey, st.sortDir);
    const pageRows = this.paginate(sorted, st.page, st.pageSize);
    const th = shown.map(c => this.sortTh(c[1], c[0], tid, c[3])).join('');
    const body = pageRows.map(r => '<tr>' + shown.map(c => `<td${c[3] ? ' class="text-right"' : ''}>${c[2](r)}</td>`).join('') + '</tr>').join('');
    const pager = `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>`;
    return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body || this.emptyRow(shown.length, this.t('pu_no_lines'), { pad: 24 })}</tbody></table></div>${pager}`;
  },

  obRenderRelatedReturns(d) {
    const box = document.getElementById('ob-dpanel');
    if (!box) return;
    const rows = Array.isArray(d.related_returns) ? d.related_returns : [];
    if (!rows.length) {
      const key = d.txn_type === '领料退库' ? 'obd_no_related_returns_self' : 'obd_no_related_returns';
      box.innerHTML = `<div class="pu-empty">${this.t(key)}</div>`;
      return;
    }
    box.innerHTML = `<div class="rel-list">${rows.map(r => this.relatedDocItemHtml({
      target: 'returns',
      doc: r,
      fromKind: 'outbound',
      fromDoc: d.doc_no,
      typeLabel: r.txn_type === '领料退库' ? this.t('out_return') : this.t('out_normal'),
      statusBadge: this.obdStatusBadge(r.status),
      qty: r.total_qty,
      amount: r.total_amount,
    })).join('')}</div>`;
  },

  // 日志动作标签：与入库/采购同一套 i18n 口径（不再硬编码中文）
  obLogLabel(a) {
    const m = {
      create: this.t('audit_act_create'),
      edit: this.t('audit_act_update'), update: this.t('audit_act_update'), save: this.t('audit_act_update'),
      add_line: this.t('audit_act_update'), update_line: this.t('audit_act_update'), delete_line: this.t('audit_act_update'),
      confirm: this.t('audit_act_confirm'), post: this.t('audit_act_confirm'),
      void: this.t('audit_act_cancel'), cancel: this.t('audit_act_cancel'),
      'correction-draft': this.t('ibd_log_corr_draft'), 'confirm-correction': this.t('ibd_log_corr_confirm'),
      'over-receipt': this.t('ibd_log_over'),
      delete: this.t('audit_act_delete')
    };
    return m[a] || this.auditActionLabel(a);
  },

  // 操作日志：与入库/采购统一渲染（ol.pu-log；动作 · 操作人 · 时间 + 详情 + 空态）
  obLogsPanel(logs) {
    const list = Array.isArray(logs) ? logs : [];
    if (!list.length) return `<div class="pu-empty">${this.t('pu_log_empty')}</div>`;
    const esc = this.docEsc.bind(this);
    return `<ol class="pu-log">` + list.map(l => {
      const detail = this.logDetailText(l);
      return `<li>
      <div>
        <strong>${esc(this.obLogLabel(l.action))}</strong>
        <span class="pu-log-meta">· ${esc(l.name || l.username || l.operator || l.created_by || '')} · ${esc(this.fmtDateTime(l.created_at))}</span>
        ${detail ? `<div class="u-meta-wrap">${esc(detail)}</div>` : ''}
      </div>
    </li>`;
    }).join('') + '</ol>';
  },

  // ========== 出库单据编辑页面（独立页面，非模态窗口） ==========

  async editOutboundDoc(docNo) {
    this._obView = 'edit';
    this._obDocNo = docNo;
    // 物料筛选条按单据重置（与入库一致），避免跨单残留筛选条件
    if (this._obEditFilterDoc !== docNo) { this._obMatCat = ''; this._obMatKw = ''; this._obEditFilterDoc = docNo; }

    const detail = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo));
    this._obDetail = detail;
    // 2C：领料退库需要维护原出库单与可退行
    this._obIsReturn = detail.txn_type === '领料退库';
    this._obOriginDocNo = this._obIsReturn ? (detail.origin_doc_no || '') : '';
    // 无原单退库：退库单未关联原出库单（单头三项必填，物料全仓自由选择）
    this._obNoOrigin = this._obIsReturn && !String(detail.origin_doc_no || '').trim();
    this._obReturnableMap = {};
    // 更正草稿：载入原单数量，用于逐行对比与锁定
    this._obCorrection = null;
    if (detail.status === 'draft' && String(detail.corrects_doc_no || '').trim()) {
      try {
        const info = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/correction-info');
        const origLines = info.lines || [];
        // 额外取原单表头与原单数量，用于「无改动」判断（草稿可能已保存过若干次）
        let origDoc = null;
        try { origDoc = await this.api('/api/outbound-docs/' + encodeURIComponent(detail.corrects_doc_no)); } catch (e) { origDoc = null; }
        const trueOrigLines = ((origDoc && origDoc.lines) || []).map(l => Object.assign({}, l, { qty: Math.abs(Number(l.qty)) }));
        this._obCorrection = {
          original_doc_no: detail.corrects_doc_no,
          lines: origLines,
          originByKey: new Map(origLines.map((l, i) => [this.obOutboundLineKeys(origLines)[i], l])),
          originalHeader: origDoc,
          origQtyByKey: new Map(this.obOutboundLineKeys(trueOrigLines).map((k, i) => [k, Number(trueOrigLines[i].qty) || 0]))
        };
      } catch (e) {
        this._obCorrection = { original_doc_no: detail.corrects_doc_no, lines: [], originByKey: new Map() };
      }
    }
    this._obEditLines = (detail.lines || []).map(l => ({
      id: l.id,
      code: l.code,
      material_name: l.material_name,
      material_spec: l.material_spec,
      material_brand: l.material_brand,
      material_unit: l.material_unit,
      qty: Math.abs(Number(l.qty)),
      cost_price: Number(l.cost_price) || 0,
      remarks: l.remarks || '',
      origin_line_id: Number(l.origin_line_id) || 0,
      max_qty: null,
      _locked: false
    }));
    if (this._obCorrection) {
      const keys = this.obOutboundLineKeys(this._obEditLines);
      this._obEditLines.forEach((l, i) => { l._locked = this._obCorrection.originByKey.has(keys[i]); });
    }

    // 加载物料和库存数据（on_hand 用于可用库存列，avg_price 仅作参考单价，不写回成本）
    const materials = await this.api('/api/materials');
    this._materialsCache = materials;
    let stockMap = {};
    let avgMap = {};
    let stockRows = [];
    try {
      stockRows = await this.api('/api/stock-summary');
      stockMap = Object.fromEntries(stockRows.map(s => [s.code, s.on_hand]));
      avgMap = Object.fromEntries(stockRows.map(s => [s.code, Number(s.avg_price) || 0]));
    } catch (e) {}
    this._outboundStockMap = stockMap;
    this._outboundAvgMap = avgMap;
    // 参考单价的可见性以 stock-summary 是否下发 avg_price 为准（新页面没有单据明细可判断）
    this._obPriceVisibleByStock = stockRows.length > 0 ? this.hasField(stockRows[0], 'avg_price') : null;
    await this.obEnsureDestDocs();

    // 2C：退库单加载原出库单候选与可退量上限
    if (this._obIsReturn) {
      await this.loadOutboundOriginCandidates();
      await this.loadReturnableMap();
      this.applyReturnableMax();
    }

    const isCorr = !!this._obCorrection;
    const backNo = isCorr ? this._obCorrection.original_doc_no : docNo;
    this.obEditShell({
      icon: 'edit',
      title: this.docEsc(isCorr ? this._obCorrection.original_doc_no : detail.doc_no),
      desc: `${this.t(isCorr ? 'ibd_corr_title' : (this._obIsReturn ? 'obd_edit_title_return' : 'obd_edit_title'))} · ${this.obTypeLabel(detail.txn_type)}`,
      backHtml: `<span class="action-link" data-doc="${this.docEsc(backNo)}" data-act="backToOutboundDetail">← ${this.t('obd_back_detail')}</span>`,
      badge: this.obdStatusBadge(detail.status),
      showLines: true,
      linesTitleKey: isCorr ? 'ibd_corr_section_lines' : (this._obIsReturn ? 'obd_section_lines_return' : 'obd_tab_lines')
    });
    this.renderOutboundEdit();
    // 根容器 click 委托（与新建页同根容器，每次重绘需要重新绑定）
    const root = document.getElementById('outbound-content');
    if (root) root.addEventListener('click', this._obRootActHandler || (this._obRootActHandler = (e) => {
      const a = e.target.closest('[data-act]');
      if (!a) return;
      e.stopPropagation();
      e.preventDefault();
      switch (a.dataset.act) {
        case 'backToOutboundList': App.backToOutboundList(); break;
        case 'createOutboundDoc': App.createOutboundDoc(); break;
        case 'backToOutboundDetail': App.backToOutboundDetail(a.dataset.doc); break;
        case 'addOutboundEditRow': App.addOutboundEditRow(); break;
        case 'showOutboundBatchPicker': App.showOutboundBatchPicker(); break;
        case 'saveOutboundDraft': App.saveOutboundDraft(); break;
        case 'confirmOutboundCorrection': App.confirmOutboundCorrection(); break;
        case 'fillOutboundOriginLines': App.fillOutboundOriginLines(); break;
        case 'confirmOutboundDocFromEdit': App.confirmOutboundDocFromEdit(); break;
        case 'removeOutboundEditRow': App.removeOutboundEditRow(Number(a.dataset.row)); break;
      }
    }));
  },

  // ========== 2C：领料退库的原出库单关联 ==========
  async loadOutboundOriginCandidates() {
    if (this._obOriginCandidates && this._obOriginCandidates.length) return;
    try {
      const docs = await this.api('/api/outbound-docs?txnType=' + encodeURIComponent('正常出库'));
      this._obOriginCandidates = (docs || []).filter(d => d.status === 'posted');
    } catch (e) { this._obOriginCandidates = []; }
  },

  // 可退明细：口径必须与后端「确认更正」一致——更正草稿确认后原退库单会作废，
  // 因此排除被更正原单的占用（普通退库单仍排除自身，草稿本就不占用）。
  async loadReturnableMap() {
    this._obReturnableMap = {};
    this._obReturnableHeader = null;
    if (!this._obOriginDocNo) return;
    const d = this._obDetail || {};
    const isCorrDraft = d.status === 'draft' && !!String(d.corrects_doc_no || '').trim();
    const exclDoc = isCorrDraft ? String(d.corrects_doc_no).trim() : (this._obDocNo || '');
    try {
      const r = await this.api('/api/outbound-docs/' + encodeURIComponent(this._obOriginDocNo)
        + '/returnable?excludeDocNo=' + encodeURIComponent(exclDoc));
      (r.lines || []).forEach(l => { this._obReturnableMap[String(l.id)] = l; });
      this._obReturnableHeader = r;
    } catch (e) { this._obReturnableMap = {}; }
  },

  applyReturnableMax() {
    (this._obEditLines || []).forEach(l => {
      const r = this._obReturnableMap[String(l.origin_line_id)];
      if (r) l.max_qty = r.remaining;
    });
  },

  // 一键带出原单剩余可退明细（覆盖当前明细行）
  async fillOutboundOriginLines() {
    if (!this._obOriginDocNo) { this.toast(this.t('ret_origin_required'), 'error'); return; }
    await this.loadReturnableMap();
    const rows = Object.values(this._obReturnableMap).filter(r => r.remaining > 0);
    if (rows.length === 0) { this.toast(this.t('ret_origin_no_remaining'), 'error'); return; }
    this._obEditLines = rows.map(r => ({
      code: r.code,
      material_name: r.material_name,
      material_spec: r.material_spec,
      material_brand: r.material_brand,
      material_unit: r.material_unit,
      qty: r.remaining,
      cost_price: r.cost_price,
      remarks: '',
      origin_line_id: r.id,
      max_qty: r.remaining
    }));
    this.renderOutboundEditTable();
  },

  async onOutboundOriginChange() {
    this._obOriginDocNo = document.getElementById('ob_e_origin_doc')?.value || '';
    this._obEditLines = [];
    this._obReturnableHeader = null;
    await this.fillOutboundOriginLines();
    this.obApplyOriginHeader(this._obReturnableHeader);
  },

  renderOutboundEdit() {
    // 记下离开列表时的页码，返回列表时还原（避免刚改的单不在视野里）
    this.markListReturn('outbound');
    const d = this._obDetail;
    if (!d) return;
    const isDraft = d.status === 'draft';

    // 表单字段（草稿态可编辑）
    const formEl = document.getElementById('ob-edit-form');
    if (formEl) {
      if (isDraft) {
        const originSelect = (this._obIsReturn && !this._obCorrection && !this._obNoOrigin) ? `<div class="form-group u-full">
            <label>${this.t('ret_origin_doc')}</label>
            <select id="ob_e_origin_doc">
              <option value="">${this.t('ret_origin_none')}</option>
              ${(this._obOriginCandidates || []).map(o => `<option value="${this.docEsc(o.doc_no)}" ${o.doc_no === this._obOriginDocNo ? 'selected' : ''}>${this.docEsc(o.doc_no)} · ${this.docEsc(o.date)} · ${this.docEsc(o.destination || '')}</option>`).join('')}
            </select>
            <small class="u-muted-sm">${this.t('ret_origin_hint')}</small>
          </div>` : '';
        const reasonField = (this._obIsReturn && this._obNoOrigin) ? `<div class="form-group u-full">
            <label>${this.t('ret_return_reason')} *</label>
            <input id="ob_e_return_reason" value="${this.docEsc(d.return_reason || '')}" placeholder="${this.t('ret_return_reason_ph')}">
          </div>` : '';
        const reqMark = this._obNoOrigin ? ' *' : '';
        const corrField = this._obCorrection ? `<div class="form-group"><label>${this.t('ibd_corr_from')}</label><input value="${this.docEsc(this._obCorrection.original_doc_no)}" readonly></div>` : '';
        const corrHint = this._obCorrection ? `<div class="form-group u-full"><div class="ui-note ui-note--info u-m-0">${this.t('ibd_corr_confirm_hint')}</div></div>` : '';
        formEl.innerHTML = `<div class="form-grid u-max-none">
          <div class="form-group"><label>${this.t('obd_no')}</label><input value="${this.docEsc(d.doc_no)}" readonly></div>
          <div class="form-group"><label>${this.t('obd_date')} *</label><input id="ob_e_date" type="date" value="${this.fmtDate(d.date)}"></div>
          <div class="form-group"><label>${this.t('obd_type')}</label><input value="${this.obTypeLabel(d.txn_type)}" readonly></div>
          ${corrField}
          <div class="form-group"><label>${this.t('obd_destination')}${reqMark}</label>${this.obDestInputHtml('ob_e_destination', d.destination || '')}</div>
          <div class="form-group"><label>${this.t('obd_receiver')}${reqMark}</label><input id="ob_e_receiver" value="${this.docEsc(d.receiver || '')}" data-ob-auto="1"></div>
          <div class="form-group"><label>${this.t('obd_handler')}</label><input id="ob_e_handler" value="${this.docEsc(d.handler || '')}"></div>
          ${originSelect}
          ${reasonField}
          <div class="form-group u-full"><label>${this.t('obd_remarks')}</label><textarea id="ob_e_remarks" rows="2">${this.docEsc(d.remarks || '')}</textarea></div>
          ${corrHint}
        </div>`;
      } else {
        formEl.innerHTML = `<div class="ui-note ui-note--info u-m-0">${this.t('obd_posted_hint')}</div>`;
      }
    }

    // 按钮组
    const btnBox = document.getElementById('ob-edit-buttons');
    if (btnBox) {
      let btns = '';
      if (isDraft) {
        if (this._obCorrection) {
          if (!(this._obEditLines || []).length) btns += `<button type="button" class="btn btn-outline" data-act="addOutboundEditRow">+ ${this.t('obd_add_line')}</button>`;
          btns += `<button type="button" class="btn btn-outline" data-act="showOutboundBatchPicker">${this.t('obd_batch_add')}</button>`;
          btns += `<button type="button" class="btn btn-outline" data-act="saveOutboundDraft">${this.t('ibd_corr_save')}</button>`;
          btns += `<button type="button" class="btn btn-primary" data-act="confirmOutboundCorrection">${this.t('ibd_corr_confirm')}</button>`;
        } else {
          if (this._obIsReturn && !this._obNoOrigin) {
            btns += `<button type="button" class="btn btn-outline" data-act="fillOutboundOriginLines">${this.t('ret_fill_origin')}</button>`;
          } else {
            // 有明细时只留上方物料搜索框（选中即加行），避免「加空行」与「搜物料加行」两个入口并存
            if (!(this._obEditLines || []).length) btns += `<button type="button" class="btn btn-outline" data-act="addOutboundEditRow">+ ${this.t('obd_add_line')}</button>`;
            btns += `<button type="button" class="btn btn-outline" data-act="showOutboundBatchPicker">${this.t('obd_batch_add')}</button>`;
          }
          btns += `<button type="button" class="btn btn-outline" data-act="saveOutboundDraft">${this.t('obd_save_draft')}</button>`;
          const editPermMod = this._obIsReturn ? 'returns' : 'outbound';
          if (this.can(editPermMod, 'post')) btns += `<button type="button" class="btn btn-primary" data-act="confirmOutboundDocFromEdit">${this.t(this._obIsReturn ? 'obd_confirm_return' : 'obd_confirm')}</button>`;
        }
      }
      btnBox.innerHTML = btns;
    }

    this.renderOutboundEditTable();
  },

  // 只重渲染表格部分（避免重建工具栏打断 IME）
  renderOutboundEditTable() {
    this.msClose();
    const d = this._obDetail;
    if (!d) return;
    const isDraft = d.status === 'draft';
    const lines = this._obEditLines || [];
    // 参考单价列：_obPriceVisibleByStock 在 loadOutboundEdit 里由 stock-summary 的 avg_price 字段赋值；
    // 无库存数据时为 null，退回角色判断
    const vp = (this._obPriceVisibleByStock === null || this._obPriceVisibleByStock === undefined)
      ? this.canViewPrice() : this._obPriceVisibleByStock;
    const corrKeys = this._obCorrection ? this.obOutboundLineKeys(lines) : [];
    // 退库更正的参照列与采购退货对齐，显示「剩余可退」；普通更正仍显示原单数量
    const corrReturn = !!(this._obCorrection && this._obIsReturn && !this._obNoOrigin);
    const availLabel = corrReturn ? this.t('ret_origin_remaining')
      : this._obCorrection ? this.t('ibd_corr_orig_qty')
      : (this._obIsReturn && !this._obNoOrigin ? this.t('ret_origin_remaining') : this.t('out_available'));
    const refLabel = isDraft ? this.t('obd_ref_price') : this.t('out_cost_price');
    const refAmtLabel = isDraft ? this.t('obd_ref_amount') : this.t('pu_line_amount');

    const headers = [
      this.t('pu_material'),
      this.t(this._obIsReturn ? 'ret_qty_stock' : 'out_qty'), availLabel,
      ...(vp ? [refLabel, refAmtLabel] : []),
      this.t('out_remarks'), ''
    ];
    const numCols = 2 + (vp ? 2 : 0);
    let thHtml = headers.map((h, i) => `<th${i >= 1 && i < 1 + numCols ? ' class="text-right"' : ''}>${h}</th>`).join('');

    let tbody = '';
    if (lines.length === 0) {
      tbody = this.emptyRow(headers.length, `
        ${this.t('pu_no_lines')}
        ${this._obCorrection ? `<div class="u-warning-mt-2">${this.t('ibd_corr_void_only_hint')}</div>` : ''}
        <div class="u-mt-10">${isDraft ? `<button type="button" class="btn btn-outline btn-sm" data-act="addOutboundEditRow">+ ${this.t('obd_add_line')}</button>` : ''}</div>
      `, { pad: 24 });
    } else {
      tbody = lines.map((l, i) => {
        const isLinked = !!(this._obIsReturn && l.origin_line_id);
        const locked = !!(this._obCorrection && this._obCorrection.originByKey.has(corrKeys[i]));
        const origLine = locked ? this._obCorrection.originByKey.get(corrKeys[i]) : null;
        // 退库行显示的原单剩余可退量；普通出库显示当前库存
        const remain = l.max_qty === null || l.max_qty === undefined ? undefined : l.max_qty;
        const available = this._outboundStockMap ? this._outboundStockMap[l.code] : undefined;
        const availText = corrReturn ? (remain === undefined ? '-' : remain)
          : locked ? (origLine ? origLine.qty : '-')
          : isLinked ? (remain === undefined ? '-' : remain)
          : (available === undefined || available === null ? '-' : available);
        const availCls = (isLinked || corrReturn)
          ? (remain === 0 ? 'num-warn' : '')
          : (available === undefined || available === null ? 'num-zero'
            : (available < 0 ? 'num-neg' : (available === 0 ? 'num-warn' : '')));
        // 参考单价：过账单取实际成本；草稿按来源（原出库行 / 原单行 / 当前加权平均）估算，不参与保存
        const refPrice = this.obRefPrice(l, locked, origLine);
        const refText = l.code ? this.fmtMoney(refPrice) : '-';
        const refAmountText = l.code ? this.fmtMoney((Number(l.qty) || 0) * refPrice) : '-';

        if (isDraft) {
          // 已关联原出库行的退库明细不允许换料，避免绕过可退量校验；更正草稿的预填行同样锁定物料
          const codeCell = (isLinked || locked)
            ? `<span class="ib-doc-no">${this.ibLineLabel(l)}</span>`
            : `<select class="ob-line-mat" data-idx="${i}" data-edit-field="pick">${this.obMatOpts(l.code)}</select>`;
          const maxVal = isLinked && remain !== undefined ? remain : null;
          // 更正草稿允许填 0（= 作废该行）；普通单据仍要求大于 0
          const minVal = corrReturn ? 0 : 0.01;
          const qtyInput = this.qtyInputCell({ idx: i, cls: 'ob-edit-qty', step: '0.01', min: minVal, max: maxVal, value: l.qty || '', unit: l.material_unit, attrs: { 'data-edit-field': 'qty' } });
          const remarksInput = this.remarksInputCell(i, l.remarks, { 'data-edit-field': 'remarks' });
          const delBtn = this.removeRowBtn('removeOutboundEditRow', i);
          return `<tr>
            <td class="u-min-w-220">${codeCell}</td>
            <td class="u-min-w-110">${qtyInput}${this.lineErrorTip('ob-qty', i)}</td>
            <td class="pu-edit-amt${availCls ? ' ' + availCls : ''} u-fs-xs">${availText}</td>
            ${vp ? `<td class="pu-edit-amt u-muted" title="${this.t('obd_ref_hint')}">${refText}</td><td class="pu-edit-amt u-muted" data-line-amount="${i}">${refAmountText}</td>` : ''}
            <td class="u-min-w-140">${remarksInput}</td>
            <td class="text-center">${delBtn}</td>
          </tr>`;
        } else {
          const qty = l.qty || 0;
          const qtyCls = qty < 0 ? 'num-neg' : '';
          return `<tr>
            <td>${this.ibLineLabel(l)}</td>
            <td class="text-right${qtyCls ? ' ' + qtyCls : ''}">${this.fmtQty(qty)}${l.material_unit ? ' ' + this.docEsc(l.material_unit) : ''}</td>
            <td class="pu-edit-amt${availCls ? ' ' + availCls : ''} u-fs-xs">${availText}</td>
            ${vp ? `<td class="pu-edit-amt">${refText}</td><td class="pu-edit-amt">${refAmountText}</td>` : ''}
            <td>${this.docEsc(l.remarks || '')}</td>
            <td></td>
          </tr>`;
        }
      }).join('');
    }

    // 汇总（与入库/采购一致：pu-edit-sum 内按项展示）；参考金额按行参考单价估算
    const totalQty = lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const totalAmount = lines.reduce((s, l, i) => s + (Number(l.qty) || 0) * this.obRefPriceAt(i), 0);
    const sumHtml = `<div class="pu-edit-sum">
      <span>${this.t('pu_line_count')}: <b id="ob_es_lines">${lines.length}</b></span>
      <span>${this.t('out_total_qty')}: <b id="ob_es_qty">${totalQty}</b></span>
      ${vp ? `<span>${this.t('out_total_amount')}: <b id="ob_es_amt">${this.fmtMoney(totalAmount)}</b></span>` : ''}
    </div>` + (isDraft && vp ? `<div class="ob-ref-hint">${this.t('obd_ref_hint')}</div>` : '');

    // 物料筛选条（普通出库 / 无原单退库 / 更正新增行）：约束行内物料下拉；关联原单的退库不启用
    let filterHtml = '';
    if (isDraft && (!this._obIsReturn || this._obNoOrigin)) {
      const mats = this._materialsCache || [];
      const catOpts = this.matCategoryOptions(mats, this._obMatCat);
      filterHtml = this.matFilterBar({
        catId: 'ob_mat_cat', kwId: 'ob_mat_kw', cntId: 'ob_mat_cnt',
        catOpts, kwValue: this._obMatKw,
        kwInputFn: 'obMatKwInput', kwOpenFn: 'obMsOpen',
        cntText: `${this.obMatFiltered().length} / ${mats.length}`,
        catOnChange: 'App.obSetMatCat(this.value)',
      });
    }

    const box = document.getElementById('ob-edit-lines');
    if (box) box.innerHTML = filterHtml + `<div class="table-wrap"><table class="pu-edit-lines"><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>` + sumHtml;
    const cnt = document.getElementById('ob-edit-line-count');
    if (cnt) cnt.textContent = lines.length ? ' · ' + lines.length : '';
    this.obRefreshQtyHints();
  },

  // 参考单价：草稿态按来源估算；已过账单据显示实际成本
  obRefPrice(l, locked, origLine) {
    if (this._obDetail?.status !== 'draft') return Number(l.cost_price) || 0;
    if (locked && origLine) return Number(origLine.cost_price) || 0;
    if (this._obIsReturn && l.origin_line_id) {
      const r = (this._obReturnableMap || {})[String(l.origin_line_id)];
      const p = r && r.cost_price !== undefined && r.cost_price !== null ? r.cost_price : l.cost_price;
      return Number(p) || 0;
    }
    const avg = (this._outboundAvgMap || {})[l.code];
    return avg === undefined || avg === null ? 0 : Number(avg) || 0;
  },

  obRefPriceAt(idx) {
    const l = (this._obEditLines || [])[idx];
    if (!l) return 0;
    let locked = false, origLine = null;
    if (this._obCorrection) {
      const key = this.obOutboundLineKeys(this._obEditLines)[idx];
      origLine = this._obCorrection.originByKey.get(key) || null;
      locked = !!origLine;
    }
    return this.obRefPrice(l, locked, origLine);
  },

  // 行内物料下拉候选（受顶部类别 + 关键字筛选约束，保留当前已选）
  obMatFiltered() {
    const mats = this._materialsCache || [];
    const cat = this._obMatCat || '';
    return mats.filter(m => {
      if (cat && m.category !== cat) return false;
      return this.matchKeywords([m.code, m.name, m.spec, m.brand], this._obMatKw);
    });
  },

  obMatOpts(sel) {
    const mats = this._materialsCache || [];
    const list = this.obMatFiltered();
    if (sel && !list.some(m => m.code === sel)) {
      const cm = mats.find(m => m.code === sel);
      if (cm) list.unshift(cm);
    }
    return `<option value="">${this.t('please_select')}</option>` + list.map(m =>
      `<option value="${this.docEsc(m.code)}"${m.code === sel ? ' selected' : ''}>${this.puMatLabel(m)}</option>`).join('');
  },

  obSetMatCat(val) { this._obMatCat = val || ''; this.obRefreshMatOptions(); },

  // 输入：既刷新行内下拉候选（原有行为），又触发即时搜索面板
  obMatKwInput(el) {
    this._obMatKw = (el && el.value) || '';
    this.obRefreshMatOptions();
    if (!this._ms || this._ms.input !== el) this.obMsOpen(el);
    else this.msInput(el);
  },

  obMsOpen(el) {
    if (this._msSuppressFocus) return;
    this.msOpen(el, {
      mode: 'materials',
      category: () => this._obMatCat || '',
      stockOf: code => (this._outboundStockMap || {})[code],
      isAdded: m => (this._obEditLines || []).some(l => l.code === m.code),
      onPick: m => this.obAddFromSearch(m),
    });
  },

  // 点选候选项：直接加入一行明细（不做来源限制，与行内下拉同口径）
  obAddFromSearch(m) {
    if (!this._obEditLines) this._obEditLines = [];
    this._obMatKw = '';
    this._obEditLines.push({ code: m.code, qty: '', cost_price: 0, remarks: '' });
    this.renderOutboundEditTable();
    // 选中物料后焦点直接落到新行数量，录多行时不用手离键盘
    this.obFocusQty(this._obEditLines.length - 1);
  },

  obFocusQty(idx) {
    const el = document.querySelector(`#ob-edit-lines .ob-edit-qty[data-idx="${idx}"]`);
    if (!el) return;
    el.focus();
    try { el.select(); } catch (_) { /* 忽略 */ }
  },

  // 筛选变化时就地刷新各行物料下拉（不重建整张表，避免输入焦点丢失）
  obRefreshMatOptions() {
    const mats = this._materialsCache || [];
    const list = this.obMatFiltered();
    const cnt = document.getElementById('ob_mat_cnt');
    if (cnt) cnt.textContent = `${list.length} / ${mats.length}`;
    document.querySelectorAll('#ob-edit-lines select.ob-line-mat').forEach(sel => {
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

  // 行内选择物料（全仓库范围，不做来源行限制；仅关联原单的退库行锁定）
  obPickMaterial(idx, code) {
    const l = (this._obEditLines || [])[idx];
    if (!l || (this._obIsReturn && !this._obNoOrigin) || l._locked) return;
    const m = (this._materialsCache || []).find(x => x.code === code);
    l.code = m ? m.code : '';
    l.material_name = m ? m.name : '';
    l.material_spec = m ? m.spec : '';
    l.material_brand = m ? m.brand : '';
    l.material_unit = m ? m.unit : '';
    l.cost_price = 0; // 参考单价动态展示，不写回成本
    this.renderOutboundEditTable();
  },

  // 明细行字段变更（P3-1：remarks 原内联赋值收敛到此）
  obEditSet(idx, field, val) {
    const l = (this._obEditLines || [])[idx];
    if (!l) return;
    if (field === 'remarks') l.remarks = String(val == null ? '' : val);
  },

  // 添加空行
  addOutboundEditRow() {
    if (!this._obEditLines) this._obEditLines = [];
    this._obEditLines.push({ code: '', qty: '', cost_price: 0, remarks: '' });
    this.renderOutboundEditTable();
  },

  // 数量输入：去掉负号（含粘贴）后写回缓存
  onOutEditQtyInput(idx, el) {
    const clean = this.qtyInput(el);
    this.onOutEditQtyChange(idx, clean);
  },

  // 数量变化时更新缓存（出库成本由后端过账时计算，前端不录入）
  onOutEditQtyChange(idx, val) {
    if (this._obEditLines && this._obEditLines[idx]) {
      this._obEditLines[idx].qty = parseFloat(val) || 0;
      // 同步本行参考金额（灰字只读），与汇总同口径
      const amtCell = document.querySelector(`#ob-edit-lines [data-line-amount="${idx}"]`);
      if (amtCell) {
        const l = this._obEditLines[idx];
        amtCell.textContent = l.code ? this.fmtMoney((Number(l.qty) || 0) * this.obRefPriceAt(idx)) : '-';
      }
      this.refreshOutboundEditTotals();
      this.obRefreshQtyHints();
    }
  },

  // 行内库存提示：按编码汇总本单数量，超量行红框 + 行内文案
  obRefreshQtyHints() {
    if (this._obIsReturn || !this._obEditLines) return;
    const stock = this._outboundStockMap || {};
    const sums = {};
    this._obEditLines.forEach(l => { if (l.code) sums[l.code] = (sums[l.code] || 0) + (Number(l.qty) || 0); });
    this._obEditLines.forEach((l, i) => {
      const el = document.querySelector(`#ob-edit-lines .ob-edit-qty[data-idx="${i}"]`);
      const tip = document.querySelector(`#ob-edit-lines [data-ob-qty-tip="${i}"]`);
      const avail = l.code && stock[l.code] !== undefined && stock[l.code] !== null ? Number(stock[l.code]) : null;
      const over = avail !== null && sums[l.code] > avail + 1e-6;
      if (el) el.classList.toggle('error', over);
      if (tip) {
        tip.textContent = over ? this.t('obd_qty_over_stock', { n: avail }) : '';
        tip.classList.toggle('show', over);
      }
    });
  },

  refreshOutboundEditTotals() {
    const lines = this._obEditLines || [];
    const totalQty = lines.reduce((sum, line) => sum + (Number(line.qty) || 0), 0);
    // 汇总金额与表格内的参考金额同口径（草稿为估算，不写回成本）
    const totalAmount = lines.reduce((sum, line, i) => sum + (Number(line.qty) || 0) * this.obRefPriceAt(i), 0);
    const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setText('ob_es_lines', lines.length);
    setText('ob_es_qty', this.fmtQty(totalQty));
    // 汇总金额块只在有价格权限时渲染，用 DOM 是否存在判断
    if (document.getElementById('ob_es_amt')) setText('ob_es_amt', this.fmtMoney(totalAmount));
    const cnt = document.getElementById('ob-edit-line-count');
    if (cnt) cnt.textContent = lines.length ? ' · ' + lines.length : '';
  },

  // 移除明细行（只删当前行，不影响其他物料）
  removeOutboundEditRow(idx) {
    if (!this._obEditLines) return;
    // 已填数量/备注的一行被误删没有后悔药；改成「移除 + 7 秒撤销」
    this.removeListRowUndoable(this._obEditLines, idx, () => this.renderOutboundEditTable());
  },

  // ========== 批量添加物料弹层（普通出库 / 无原单退库 / 更正新增行；关联原单的退库不启用） ==========
  showOutboundBatchPicker() {
    if (this._obIsReturn && !this._obNoOrigin) return;
    if (!(this._materialsCache || []).length) { this.toast(this.t('selectMaterial'), 'error'); return; }
    this.openMaterialBatchPicker({
      ns: 'ob', withStock: true, cbClass: 'ob-batch-cb',
      stockOf: code => this.obStockOf(code),
      onConfirm: picked => this.obBatchAddPicked(picked),
    });
  },

  // 可用库存：缺行按 0 处理，负库存允许勾选（保留后端软放行）
  obStockOf(code) {
    const v = (this._outboundStockMap || {})[code];
    return v === undefined || v === null ? 0 : Number(v);
  },

  // 加入明细：数量留空待填；已在明细中的物料不静默合并，提示并定位到已有行
  obBatchAddPicked(picked) {
    if (!this._obEditLines) this._obEditLines = [];
    const existing = new Map();
    this._obEditLines.forEach((l, i) => { if (l.code && !existing.has(l.code)) existing.set(l.code, i); });
    let added = 0, dup = 0, dupIdx = -1;
    picked.forEach(m => {
      if (existing.has(m.code)) { dup++; dupIdx = existing.get(m.code); return; }
      this._obEditLines.push({
        code: m.code, material_name: m.name, material_spec: m.spec,
        material_brand: m.brand, material_unit: m.unit,
        qty: '', cost_price: 0, remarks: ''
      });
      existing.set(m.code, this._obEditLines.length - 1);
      added++;
    });
    this.renderOutboundEditTable();
    if (dup) this.toast(this.t('obd_batch_dup', { n: dup }), 'error');
    if (added) this.toast(this.t('obd_batch_added', { n: added }));
    if (dupIdx >= 0) {
      const input = document.querySelector(`#ob-edit-lines .ob-edit-qty[data-idx="${dupIdx}"]`);
      if (input) { input.scrollIntoView({ block: 'center' }); input.focus(); }
    }
  },

  // 退库更正是否允许数量为 0（0 = 作废该行）；与参照列/提交口径共用
  obCorrAllowZero() {
    return !!(this._obCorrection && this._obIsReturn && !this._obNoOrigin);
  },

  // 构造提交明细：退库更正时剔除数量为 0 的行（= 作废该行）；全 0 时提交空数组，
  // 后端 confirm-correction 走既有的 void-only 作废流程（含权限/下游/库存校验），不写 0 数量流水。
  obSubmitLines() {
    const all = (this._obEditLines || []).filter(l => l.code);
    if (!this.obCorrAllowZero()) return all;
    return all.filter(l => Number(l.qty) > 0);
  },

  // 明细行校验：数量必须为正数；退库更正允许 0（作废该行）；非法值显式报错
  obValidateEditLines() {
    const lines = this._obEditLines || [];
    const allowZero = this.obCorrAllowZero();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.code && !l.qty && !l.remarks) continue;
      if (!l.code) return { ok: false, message: this.t('line_material_required', { n: i + 1 }) };
      const qtyOk = allowZero
        ? (/^\d+(\.\d+)?$/.test(String(l.qty).trim()) && Number(l.qty) >= 0)
        : this.qtyIsValid(l.qty);
      if (!qtyOk) return { ok: false, message: this.t(allowZero ? 'qty_line_nonneg_invalid' : 'qty_line_invalid', { n: i + 1 }) };
      // 2C：关联原出库行的退库数量不能超过剩余可退量
      if (this._obIsReturn && l.origin_line_id && l.max_qty !== null && l.max_qty !== undefined
        && Number(l.qty) > Number(l.max_qty) + 1e-4) {
        return { ok: false, message: this.t('ret_qty_over_origin', { n: i + 1, max: l.max_qty }) };
      }
    }
    return { ok: true };
  },

  // 更正草稿：行数/数量与原单完全一致且单头（日期/去向/领用人/备注）未改动
  obCorrectionUnchanged() {
    const corr = this._obCorrection;
    if (!corr || !corr.origQtyByKey) return false;
    const lines = (this._obEditLines || []).filter(l => l.code && Math.abs(Number(l.qty)) > 0);
    if (lines.length !== corr.origQtyByKey.size) return false;
    const keys = this.obOutboundLineKeys(lines);
    for (let i = 0; i < lines.length; i++) {
      const q = corr.origQtyByKey.get(keys[i]);
      if (q === undefined) return false;
      if (Math.abs(Math.abs(Number(lines[i].qty)) - q) > 1e-9) return false;
    }
    const orig = corr.originalHeader || {};
    const sameExceptRemarks = ['date', 'destination', 'receiver', 'handler'].every(f => {
      const now = String(document.getElementById('ob_e_' + f)?.value || '').trim();
      return now === String(orig[f] || '').trim();
    });
    if (!sameExceptRemarks) return false;
    // 无原单退库：退库原因属于单头可改字段，改了原因也算有改动
    if (this._obNoOrigin) {
      const reasonNow = String(document.getElementById('ob_e_return_reason')?.value || '').trim();
      if (reasonNow !== String(orig.return_reason || '').trim()) return false;
    }
    // 基线：原单备注，或创建更正草稿时自动写入的「更正自 XXX」标记
    const remarksNow = String(document.getElementById('ob_e_remarks')?.value || '').trim();
    const baseline = new Set([String(orig.remarks || '').trim()]);
    if (String(corr.original_doc_no || '').trim()) baseline.add('更正自 ' + String(corr.original_doc_no).trim());
    return baseline.has(remarksNow);
  },

  // ========== 保存草稿 ==========
  async saveOutboundDraft() {
    const docNo = this._obDocNo;

    // 无原单退库：单头三项必填（前端即时提示）
    const missing = this.obNoOriginHeaderMissing(false);
    if (missing) {
      this.failField(this.obNoOriginFieldOf(missing, false), this.t(missing));
      return;
    }

    // 更正单：与原单完全一致且单头未改动时不允许保存
    if (this.obCorrectionUnchanged()) {
      this.toast(this.t('corr_no_change'), 'error');
      return;
    }

    const check = this.obValidateEditLines();
    if (!check.ok) {
      this.toast(check.message, 'error');
      return;
    }
    const lines = this.obSubmitLines();

    const body = {
      lines: lines.map(l => ({
        code: l.code,
        qty: parseFloat(l.qty) || 0,
        remarks: l.remarks || '',
        origin_line_id: l.origin_line_id || 0
      })),
      origin_doc_no: this._obIsReturn ? this._obOriginDocNo : undefined,
      return_reason: this._obNoOrigin ? (document.getElementById('ob_e_return_reason')?.value || '') : undefined,
      date: document.getElementById('ob_e_date')?.value,
      destination: document.getElementById('ob_e_destination')?.value,
      receiver: document.getElementById('ob_e_receiver')?.value,
      handler: document.getElementById('ob_e_handler')?.value,
      remarks: document.getElementById('ob_e_remarks')?.value
    };

    try {
      await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/lines', 'PUT', body);
      this.toast(this.t('obd_draft_saved'));
      await this.editOutboundDoc(docNo);
    } catch (e) {
      this.toast(e.message, 'error');
    }
  },

  // ===== 出库确认：库存预校验 + 成本重算差异 =====
  // 确认前重新拉库存：避免编辑期间库存变化导致“点了确认才报错”
  async obConfirmStockData() {
    let stockMap = this._outboundStockMap || {};
    let avgMap = this._outboundAvgMap || {};
    try {
      const rows = await this.api('/api/stock-summary');
      stockMap = Object.fromEntries(rows.map(s => [s.code, s.on_hand]));
      avgMap = Object.fromEntries(rows.map(s => [s.code, Number(s.avg_price) || 0]));
      this._outboundStockMap = stockMap;
      this._outboundAvgMap = avgMap;
      if (this._obPriceVisibleByStock === null || this._obPriceVisibleByStock === undefined) {
        this._obPriceVisibleByStock = rows.length > 0 ? this.hasField(rows[0], 'avg_price') : null;
      }
      return { stockMap, avgMap, ok: true };
    } catch (e) {
      // 预校验失败不能当成「均价为 0」：服务端仍会硬拦负库存与无成本依据，
      // 但这里必须显式告知，否则确认弹窗会把缺失的均价算成 0，每次都误报成本差异。
      this.toast(this.t('ob_confirm_precheck_failed'), 'error');
      return { stockMap, avgMap, ok: false };
    }
  },

  obConfirmPriceVisible() {
    return (this._obPriceVisibleByStock === null || this._obPriceVisibleByStock === undefined)
      ? this.canViewPrice() : this._obPriceVisibleByStock;
  },

  // 逐行库存与成本汇总：普通出库按最新结存均价重算；退库按原行成本
  obBuildConfirmSummary(lines, stockMap, avgMap, displayedAmount, isReturn) {
    const needStock = !isReturn;
    const sums = {};
    (lines || []).forEach(l => { if (l.code) sums[l.code] = (sums[l.code] || 0) + (Number(l.qty) || 0); });
    const shortages = [];
    if (needStock) {
      Object.keys(sums).forEach(code => {
        const avail = stockMap && stockMap[code] !== undefined && stockMap[code] !== null ? Number(stockMap[code]) : null;
        if (avail !== null && sums[code] > avail + 1e-6) shortages.push({ code, need: sums[code], avail });
      });
    }
    const shortCodes = new Set(shortages.map(s => s.code));
    const rows = (lines || []).filter(l => l.code).map(l => {
      const avail = needStock && stockMap && stockMap[l.code] !== undefined && stockMap[l.code] !== null
        ? Number(stockMap[l.code]) : null;
      return { code: l.code, name: l.name || '', qty: Number(l.qty) || 0, avail, over: shortCodes.has(l.code) };
    });
    let recalc = 0;
    (lines || []).forEach(l => {
      if (!l.code) return;
      const qty = Number(l.qty) || 0;
      let price = 0;
      if (isReturn) {
        price = Number(l.cost_price) || 0;
        if (!price && l.origin_line_id && this._obReturnableMap && this._obReturnableMap[String(l.origin_line_id)]) {
          price = Number(this._obReturnableMap[String(l.origin_line_id)].cost_price) || 0;
        }
        if (!price && avgMap && avgMap[l.code] !== undefined) price = Number(avgMap[l.code]) || 0;
      } else {
        price = avgMap && avgMap[l.code] !== undefined ? Number(avgMap[l.code]) || 0 : 0;
      }
      recalc += qty * price;
    });
    const displayed = Number(displayedAmount) || 0;
    return { rows, shortages, recalc, displayed, diff: recalc - displayed, needStock, isReturn };
  },

  obConfirmCostHtml(sum) {
    const t = (k, vars) => this.t(k, vars);
    return `<div class="ob-confirm-cost">`
      + `<div><span>${t('ob_confirm_recalc')}</span><b>${this.fmtMoney(sum.recalc)}</b></div>`
      + `<div><span>${t('ob_confirm_current')}</span><b>${this.fmtMoney(sum.displayed)}</b></div>`
      + `<div class="${Math.abs(sum.diff) >= 0.005 ? 'ob-confirm-diff' : ''}"><span>${t('ob_confirm_diff')}</span><b>${sum.diff > 0 ? '+' : ''}${this.fmtMoney(sum.diff)}</b></div>`
      + `</div>`;
  },

  obConfirmHtml(sum) {
    const t = (k, vars) => this.t(k, vars);
    const qtyTotal = sum.rows.reduce((s, r) => s + r.qty, 0);
    let html = `<div class="ob-confirm-meta">${t(sum.isReturn ? 'obd_confirm_return_hint' : 'obd_confirm_hint')}</div>`
      + `<div class="ob-confirm-meta">${t('obd_line_count', { n: sum.rows.length })} · ${t(sum.isReturn ? 'ret_qty_stock' : 'out_total_qty')}: ${this.fmtQty(qtyTotal)}</div>`;
    if (sum.needStock) {
      html += `<table class="ob-confirm-lines"><thead><tr><th>${t('pu_material')}</th><th class="text-right">${t(sum.isReturn ? 'ret_qty_stock' : 'out_qty')}</th><th class="text-right">${t('ob_confirm_avail')}</th></tr></thead><tbody>`
        + sum.rows.map(r => `<tr class="${r.over ? 'ob-confirm-short' : ''}"><td>${this.docEsc(r.code)}${r.name ? ' · ' + this.docEsc(r.name) : ''}</td><td class="text-right">${this.fmtQty(r.qty)}</td><td class="text-right">${r.avail === null ? '-' : this.fmtQty(r.avail)}</td></tr>`).join('')
        + `</tbody></table>`;
      if (sum.shortages.length) html += `<div class="ob-confirm-warn">${t('ob_confirm_stock_short')}</div>`;
    }
    if (sum.precheckOk !== false && this.obConfirmPriceVisible()) html += this.obConfirmCostHtml(sum);
    return html;
  },

  // 差异非 0 时二次确认；库存不足时确认按钮禁用
  obShowConfirm(sum, doPost) {
    const blocked = sum.shortages.length > 0;
    // 预校验未取到数据时跳过成本差异判断：缺失的均价会被当成 0，否则每次确认都会误报差异
    const vp = sum.precheckOk !== false && this.obConfirmPriceVisible();
    this.confirmDialog(this.t(sum.isReturn ? 'obd_confirm_return' : 'obd_confirm'), this.obConfirmHtml(sum), () => {
      if (blocked) return;
      if (vp && Math.abs(sum.diff) >= 0.005) {
        this.confirmDialog(this.t('ob_confirm_diff_again'),
          `${this.t('ob_confirm_diff_tip')}${this.obConfirmCostHtml(sum)}`,
          () => doPost(), null, 'primary');
      } else {
        doPost();
      }
    }, null, 'primary', { okDisabled: blocked, okTitle: blocked ? this.t('ob_confirm_stock_short') : '' });
  },

  // ========== 确认出库（从编辑页面） ==========
  async confirmOutboundDocFromEdit() {
    const docNo = this._obDocNo;
    const isReturn = !!this._obIsReturn;
    if (!this.can(isReturn ? 'returns' : 'outbound', 'post')) { this.toast(this.t('no_perm_msg'), 'error'); return; }

    // 无原单退库：单头三项必填（过账前前端即时提示，后端硬校验兜底）
    const missing = this.obNoOriginHeaderMissing(false);
    if (missing) {
      this.failField(this.obNoOriginFieldOf(missing, false), this.t(missing));
      return;
    }

    const check = this.obValidateEditLines();
    if (!check.ok) {
      this.toast(check.message, 'error');
      return;
    }
    const lines = (this._obEditLines || []).filter(l => l.code);

    if (lines.length === 0) {
      this.flagBlock('ob-edit-lines', this.t('pu_no_lines'));
      return;
    }

    // 当前页面展示的参考金额（刷新库存前取，用于和重算结果比较）
    const displayed = (this._obEditLines || []).reduce(
      (s, l, i) => s + (l.code ? (Number(l.qty) || 0) * this.obRefPriceAt(i) : 0), 0);
    const fresh = await this.obConfirmStockData();
    this.renderOutboundEditTable();
    const sum = this.obBuildConfirmSummary(lines, fresh.stockMap, fresh.avgMap, displayed, isReturn);
    sum.precheckOk = fresh.ok;

    const body = {
      lines: lines.map(l => ({
        code: l.code,
        qty: parseFloat(l.qty) || 0,
        remarks: l.remarks || '',
        origin_line_id: l.origin_line_id || 0
      })),
      origin_doc_no: this._obIsReturn ? this._obOriginDocNo : undefined,
      return_reason: this._obNoOrigin ? (document.getElementById('ob_e_return_reason')?.value || '') : undefined,
      date: document.getElementById('ob_e_date')?.value,
      destination: document.getElementById('ob_e_destination')?.value,
      receiver: document.getElementById('ob_e_receiver')?.value,
      handler: document.getElementById('ob_e_handler')?.value,
      remarks: document.getElementById('ob_e_remarks')?.value
    };

    this.obShowConfirm(sum, async () => {
      try {
        await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/lines', 'PUT', body);
        try {
          const r = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/confirm', 'POST', {});
          this.toast(this.t(isReturn ? 'obd_confirm_return_ok' : 'obd_confirm_ok', { n: r.line_count }));
          // 单据已过账落库：清除编辑页脏标记，避免随后打开详情时误弹未保存提示
          this.clearFormDirty();
          // 领料退库是从退货模块发起的，确认后回到退货模块自己的单据，不要跳到出库管理
          if (isReturn) this.openReturnDoc(docNo); else await this.openOutboundDoc(docNo);
        } catch (e) {
          if (e.code === 'INSUFFICIENT_STOCK') {
            this.handleOutboundDocStockError(e, docNo);
          } else if (e.code === 'NO_COST_BASIS') {
            // 该物料从未有过正库存：0 成本入账需管理员显式确认
            const codes = (e.details || []).map(d => d.code).join(this.lang === 'en' ? ', ' : '、');
            this.confirmDialog(this.t('cost_basis_none'),
              `${this.t('cost_basis_none_tip')}\n\n${codes}`,
              async () => {
                try {
                  const r2 = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/confirm', 'POST', { accept_no_basis: true });
                  this.toast(this.t(isReturn ? 'obd_confirm_return_ok' : 'obd_confirm_ok', { n: r2.line_count }));
                  this.clearFormDirty();
                  if (isReturn) this.openReturnDoc(docNo); else await this.openOutboundDoc(docNo);
                } catch (e2) {
                  this.toast(e2.code === 'NO_BASIS_FORBIDDEN' ? this.t('cost_basis_none_forbidden') : e2.message, 'error');
                }
              }, null, 'primary');
          } else {
            this.toast(e.message, 'error');
          }
        }
      } catch (e) {
        this.toast(e.message, 'error');
      }
    });
  },

  // ========== 更正重开（出库 / 退库） ==========
  // 行身份：关联原出库行的退库用 RL:origin_line_id，其余按 MC:code#序号
  obOutboundLineKeys(lines) {
    const seen = {};
    return (lines || []).map(l => {
      const rid = Number(l.origin_line_id) || 0;
      if (rid > 0) return 'RL:' + rid;
      const code = String(l.code || '');
      seen[code] = (seen[code] || 0) + 1;
      return 'MC:' + code + '#' + seen[code];
    });
  },

  // 详情页「更正」：生成/复用预填草稿并进入编辑页
  async startOutboundCorrection(docNo) {
    try {
      const info = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/correction-info');
      const corr = (info && info.correction) || {};
      if (!corr.eligible) {
        this.toast(this.t('ibd_corr_not_eligible'), 'error');
        return;
      }
      const r = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/correction', 'POST', {});
      await this.editOutboundDoc(r.doc_no);
    } catch (e) {
      this.toast(e.message, 'error');
    }
  },

  // 编辑页「确认更正」：有行 → 作废原单 + 新单过账；无行 → 只作废原单
  confirmOutboundCorrection() {
    const docNo = this._obDocNo;
    // 无原单退库更正：单头三项必填（原因随更正继承，可改）
    const missing = this.obNoOriginHeaderMissing(false);
    if (missing) { this.toast(this.t(missing), 'error'); return; }
    // 与「保存草稿」共用同一套无改动判定：行数/每行数量/单头可改字段与原单完全一致时不允许确认
    if (this.obCorrectionUnchanged()) {
      this.toast(this.t('corr_no_change'), 'error');
      return;
    }
    const check = this.obValidateEditLines();
    if (!check.ok) { this.toast(check.message, 'error'); return; }
    const lines = this.obSubmitLines();
    const voidOnly = lines.length === 0;
    // 领料退库的业务归属是「退货与退库」：权限与后续跳转都按退货模块处理
    const isReturnDoc = ((this._obDetail && this._obDetail.txn_type) || '') === '领料退库';
    const permMod = isReturnDoc ? 'returns' : 'outbound';
    if (voidOnly && !this.can(permMod, 'void')) {
      this.toast(this.t('void_no_perm'), 'error');
      return;
    }
    const body = {
      lines: lines.map(l => ({
        code: l.code,
        qty: parseFloat(l.qty) || 0,
        remarks: l.remarks || '',
        origin_line_id: l.origin_line_id || 0
      })),
      origin_doc_no: this._obIsReturn ? this._obOriginDocNo : undefined,
      return_reason: this._obNoOrigin ? (document.getElementById('ob_e_return_reason')?.value || '') : undefined,
      date: document.getElementById('ob_e_date')?.value,
      destination: document.getElementById('ob_e_destination')?.value,
      receiver: document.getElementById('ob_e_receiver')?.value,
      handler: document.getElementById('ob_e_handler')?.value,
      remarks: document.getElementById('ob_e_remarks')?.value
    };
    const self = this;
    const hadZeroedLines = voidOnly && (this._obEditLines || []).some(l => l.code);
    const hint = voidOnly
      ? this.t(hadZeroedLines ? 'obd_corr_all_zero_hint' : 'ibd_corr_void_only_hint')
      : this.t('ibd_corr_confirm_hint');
    this.confirmDialog(this.t('ibd_corr_confirm'), hint, async () => {
      try {
        await self.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/lines', 'PUT', body);
        try {
          const r = await self.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/confirm-correction', 'POST', {});
          self._obCorrection = null;
          self.clearFormDirty();
          if (r.mode === 'void-only') {
            self.toast(self.t('ibd_corr_void_only_done', { no: r.voided_doc_no }), 'success');
            if (isReturnDoc) {
              self.retState().tab = '领料退库';
              await self.openReturnDoc(r.voided_doc_no);
            } else {
              await self.openOutboundDoc(r.voided_doc_no);
            }
          } else {
            self.toast(self.t('ibd_corr_confirmed', { no: r.doc_no }), 'success');
            if (isReturnDoc) {
              self.retState().tab = '领料退库';
              await self.openReturnDoc(r.doc_no);
            } else {
              await self.openOutboundDoc(r.doc_no);
            }
          }
        } catch (e) {
          if (e.code === 'INSUFFICIENT_STOCK') {
            const details = (e.details || []).map(d => this.t('obd_stock_detail', { code: d.code, requested: d.requested, available: d.available })).join('\n');
            self.toast(this.t('obd_stock_short_detail', { detail: details }), 'error');
          } else {
            self.toast(e.message, 'error');
          }
        }
      } catch (e) {
        self.toast(e.message, 'error');
      }
    }, null, 'primary');
  },

  // 确认出库（从详情页面，草稿已有明细行）
  async confirmOutboundDoc() {
    const docNo = this._obDocNo;
    const d = this._obDetail;
    const isReturn = d?.txn_type === '领料退库';
    if (!this.can(isReturn ? 'returns' : 'outbound', 'post')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    const lines = d?.lines || [];

    // 无原单退库：单头三项必填（详情页直接过账同样拦截）
    if (isReturn && d && !String(d.origin_doc_no || '').trim()) {
      if (!String(d.destination || '').trim()) { this.toast(this.t('ret_no_origin_dest_required'), 'error'); return; }
      if (!String(d.receiver || '').trim()) { this.toast(this.t('ret_no_origin_receiver_required'), 'error'); return; }
      if (!String(d.return_reason || '').trim()) { this.toast(this.t('ret_no_origin_reason_required'), 'error'); return; }
    }

    if (lines.length === 0) {
      this.flagBlock('ob-edit-lines', this.t('pu_no_lines'));
      return;
    }

    const stored = lines.reduce((s, l) => s + (Number(l.cost_amount) || 0), 0);
    const fresh = await this.obConfirmStockData();
    const refAmount = lines.reduce((s, l) => {
      const qty = Number(l.qty) || 0;
      const price = isReturn ? (Number(l.cost_price) || 0) : (fresh.avgMap[l.code] || 0);
      return s + qty * price;
    }, 0);
    const sum = this.obBuildConfirmSummary(lines, fresh.stockMap, fresh.avgMap, stored > 0 ? stored : refAmount, isReturn);
    sum.precheckOk = fresh.ok;

    this.obShowConfirm(sum, async () => {
      try {
        const r = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo) + '/confirm', 'POST', {});
        this.toast(this.t(isReturn ? 'obd_confirm_return_ok' : 'obd_confirm_ok', { n: r.line_count }));
        this.clearFormDirty();
        if (isReturn) this.openReturnDoc(docNo); else await this.openOutboundDoc(docNo);
      } catch (e) {
        if (e.code === 'INSUFFICIENT_STOCK') {
          this.handleOutboundDocStockError(e, docNo);
        } else {
          this.toast(e.message, 'error');
        }
      }
    });
  },

  // 出库库存不足：负库存硬拦，直接提示错误，不提供强制放行
  handleOutboundDocStockError(err) {
    const details = (err.details || []).map(d => this.t('obd_stock_detail', { code: d.code, requested: d.requested, available: d.available })).join('\n');
    this.toast(this.t('obd_stock_short_detail', { detail: details }), 'error');
  },

  // ========== 删除出库单据（带 7 秒 toast 撤销） ==========
  deleteOutboundDoc(docNo) {
    const rec = this._obDetailCache && this._obDetailCache[docNo];
    let d = this._obDetail && this._obDetail.doc_no === docNo ? this._obDetail : null;
    d = d || (rec && rec.d) || null;
    const lineCount = d ? (d.lines || []).length : null;
    const title = this.t('delete_doc_title', { type: '出库单', no: this.docEsc(docNo) });
    const detailText = lineCount === null ? this.t('obd_delete_confirm')
      : this.t('delete_detail_count', { n: lineCount });

    const doDelete = async () => {
      let snap = d;
      if (!snap) { try { snap = await this.api('/api/outbound-docs/' + encodeURIComponent(docNo)); } catch (_) { snap = null; } }
      await this.api('/api/outbound-docs/' + encodeURIComponent(docNo), 'DELETE');
      const s = this.obState();
      if (s.sel === docNo) { s.sel = null; s.wide = false; }
      if (this._obDetailCache) delete this._obDetailCache[docNo];
      this._obDetail = null; this._obDocNo = null;
      await this.gotoPage('outbound');
      // 撤销：按快照重建同号草稿单
      return async () => {
        if (snap) {
          await this.api('/api/outbound-docs', 'POST', {
            doc_no: snap.doc_no, date: snap.date, txn_type: snap.txn_type,
            destination: snap.destination || '', receiver: snap.receiver || '',
            handler: snap.handler || '', remarks: snap.remarks || '',
            return_reason: snap.return_reason || '', origin_doc_no: snap.origin_doc_no || '',
            lines: (snap.lines || []).map(l => ({
              code: l.code, qty: l.qty,
              origin_line_id: l.origin_line_id || 0, remarks: l.remarks || '',
            })),
          });
        }
        await this.gotoPage('outbound');
      };
    };
    this.puConfirmDelete(title, detailText, doDelete, this.t('deleted'));
  },

  // ========== 导航 ==========
  async backToOutboundList() {
    const newForm = !!document.getElementById('ob_f_txn_type');
    const type = newForm ? document.getElementById('ob_f_txn_type').value : (this._obDetail?.txn_type || '');
    await this.obDropEmptyDraftOnLeave();
    if (type === '领料退库') {
      this.retState().tab = '领料退库';
      this.retState().sel = '';
      return this.gotoPage('returns');
    }
    this._obView = 'list';
    const s = this.obState();
    s.sel = null; s.wide = false;
    this.gotoPage('outbound');
  },

  async backToOutboundDetail(docNo) {
    const d = this._obDetail;
    const isReturn = d && d.txn_type === '领料退库';
    const dropped = await this.obDropEmptyDraftOnLeave();
    if (dropped) {
      if (isReturn) {
        this.retState().tab = '领料退库';
        this.retState().sel = '';
        return this.gotoPage('returns');
      }
      this._obView = 'list';
      return this.gotoPage('outbound');
    }
    if (isReturn) {
      this.retState().tab = '领料退库';
      return this.openReturnDoc(docNo);
    }
    this.openOutboundDoc(docNo);
  },

  // ========== 语言切换：保持当前新建/编辑页与已填内容（由 01-core 调度） ==========
  captureOutboundView() {
    if (!document.getElementById('outbound-content')) return null;
    if (this._obView === 'edit') {
      return { kind: 'edit', docNo: this._obDocNo, lines: JSON.parse(JSON.stringify(this._obEditLines || [])) };
    }
    if (!document.getElementById('ob_f_txn_type')) return null;
    return {
      kind: 'new',
      type: document.getElementById('ob_f_txn_type').value || '',
      originDocNo: document.getElementById('ob_f_origin_doc')?.value || '',
      noOrigin: !!this._obNoOrigin,
      preload: JSON.parse(JSON.stringify(this._obPreloadLines || [])),
    };
  },

  async restoreOutboundView(v) {
    if (v.kind === 'edit') {
      await this.editOutboundDoc(v.docNo);
      // editOutboundDoc 会以服务端数据重建，覆盖回切换前的行内编辑内容
      this._obEditLines = v.lines;
      this.renderOutboundEditTable();
      return;
    }
    await this.newOutboundDoc(v.type, v.originDocNo, v.noOrigin);
    if (v.originDocNo) {
      const sel = document.getElementById('ob_f_origin_doc');
      if (sel) sel.value = v.originDocNo;
      await this.obLoadOriginPreview();   // 重建可退明细，再覆盖回已填数量
      this._obPreloadLines = v.preload;
    }
  },

});
