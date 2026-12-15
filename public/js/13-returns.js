/**
 * 退货与退库模块
 *
 * 只做聚合展示：采购退货（入库账本）、领料退库（出库账本）。
 * 写入复用现有 inbound/outbound 接口与页面，不复制业务逻辑。
 *
 * 交互与视觉以「入库模块」（05-inbound.js）为唯一标准：
 *  - 页签（全部 / 采购退货 / 领料退库 / 作废记录）+ 条件区 + 状态 KPI + 列表
 *  - 点行在右侧 .pu-insp 面板原地展开（.pu-split.open），不再整页跳转
 *  - 详情面板：类型小标题 + 单号 + 状态徽标 + 两列字段 + 子页签（明细 / 操作日志）
 *    + 底部固定操作条（编辑/确认 → 打印 → 导出 → 更正 → 删除）
 *  - 分页条与入库一致（共 N 单 · 草稿 · 已过账 · 金额 | 页码 | 每页 | 上一页/下一页）
 */
Object.assign(App, {
  _retState: null,
  _retList: null,
  _retData: null,
  // 类型下拉里的特殊值：不是业务 sub_type，只映射到 s.noOrigin=true 且 s.type=''。
  RET_NO_ORIGIN_TYPE: '__no_origin__',

  retState() {
    if (!this._retState) {
      this._retState = {
        type: '', kpi: '', kw: '', from: '', to: '', sel: '', noOrigin: false,
        dt: 'lines', wide: false, dense: false,
        lq: '', ex: new Set(),
      };
    }
    return this._retState;
  },

  // 业务类型下拉（原「视图页签」降级而来）：作废不再是类型，由状态分段承担
  retTypeDefs() {
    return [
      ['', this.t('ibd_type_all')],
      ['采购退货', this.t('ret_tab_purchase')],
      ['零星退货', this.t('ret_tab_misc')],
      ['领料退库', this.t('ret_tab_stock')],
    ];
  },

  retKpiDefs() {
    return [
      ['', this.t('ret_tab_all'), r => true],
      ['draft', this.t('ibd_status_draft'), r => r.status === 'draft'],
      ['posted', this.t('ibd_status_posted'), r => r.status === 'posted'],
      ['voided', this.t('ibd_status_voided'), r => r.status === 'voided'],
    ];
  },

  async renderReturns() {
    const s = this.retState();
    this._retData = null;
    this._retOriginRows = null;
    this.setMain(this.pageWrap(this.icon('returns', 'icon--title') + ' ' + this.t('ret_title'), this.t('ret_desc'), '',
      `<div id="ret-root" class="data-page">
        <div class="data-toolbar">
          <div class="pu-toolbar">
            <div id="ret-filters" class="pu-filter-inner"></div>
            <div id="ret-head-actions" class="pu-head-actions"></div>
          </div>
        </div>
        <div id="ret-kpis" class="pu-kpis" role="group" aria-label="${this.t('ret_status')}"></div>
        <div id="ret-batch" class="pu-batch" hidden></div>
        <div class="pu-split" id="ret-split">
          <section class="pu-list">
            <div class="data-scroll" id="ret-scroll"></div>
            <div class="pu-pager" id="ret-pager"></div>
          </section>
          <aside class="pu-insp" id="ret-insp" hidden aria-label="${this.t('ret_detail')}"></aside>
        </div>
      </div>`));
    const pb = document.querySelector('.page-body');
    if (pb) pb.classList.add('pu-page-body');

    const root = document.getElementById('ret-root');
    if (root) root.classList.toggle('ret-dense', !!s.dense);

    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['returns'] = () => this.retRenderList();

    this.retRenderFilters();
    this.retRenderHeadActions();
    this.retBindEvents();
    await this.retLoadList();

    if (this._retPendingDoc) {
      const no = this._retPendingDoc;
      this._retPendingDoc = null;
      // 跨模块跳转：按单据真实状态切页签、清掉挡住该行的筛选并翻到该行
      await this.retRevealDoc(no);
      await this.retSelectDoc(no);
      this.docRowFlash('ret-scroll', 'tr[data-ra="returns"][data-id="' + CSS.escape(String(no)) + '"]');
    } else if (s.sel) {
      await this.retSelectDoc(s.sel, true);
    } else {
      this.retRenderInspector();
    }
  },

  // 退库页样式已收敛到 public/css/pages.css，不再运行时注入

  retRenderFilters() {
    const box = document.getElementById('ret-filters');
    if (!box) return;
    const s = this.retState();
    const ph = this.t('ret_filter_ph');
    // 「仅看无原单」并入类型下拉最后一项，与具体退货类型互斥；
    // 后端仍收 noOrigin=1，不把它当成一种 sub_type。
    const currentType = s.noOrigin ? this.RET_NO_ORIGIN_TYPE : s.type;
    const typeOpts = [...this.retTypeDefs(), [this.RET_NO_ORIGIN_TYPE, this.t('ret_filter_no_origin')]]
      .map(([k, label]) =>
        `<option value="${this.docEsc(k)}"${currentType === k ? ' selected' : ''}>${this.docEsc(label)}</option>`
      ).join('');
    box.innerHTML = `<div class="pu-search" role="search">
        ${this.icon('search')}
        <input id="ret_f_kw" type="search" value="${this.docEsc(s.kw)}" placeholder="${ph}" aria-label="${ph}">
      </div>
      ${this.dateRangeHtml({ fromId: 'ret_f_from', toId: 'ret_f_to', fromVal: s.from, toVal: s.to, label: this.t('pu_date') })}
      <span class="pu-filter-actions">
        <button type="button" class="btn btn-outline btn-sm" data-ret="clr">${this.t('pu_clear_filter')}</button>
        <button type="button" class="btn btn-outline btn-sm" aria-pressed="${!!s.dense}" data-ret="dense">${this.t('pu_dense')}</button>
      </span>
      <select id="ret_f_type" class="pu-select" aria-label="${this.t('ret_type')}">${typeOpts}</select>`;
    this.remountColumnPicker('ret');
  },

  retRenderHeadActions() {
    const box = document.getElementById('ret-head-actions');
    if (!box) return;
    if (!this.can('returns', 'manage')) { box.innerHTML = ''; return; }
    // 退货与退库统一归 returns.manage，不再要求入库/出库权限
    box.innerHTML = `<button type="button" class="btn btn-primary" data-ret="new">+ ${this.t('ret_btn_new_doc')}</button>`;
  },

  // 原单候选（带可退量过滤）；同一次页面渲染内缓存，避免置灰检查与点击重复请求
  retOriginRows(kind) {
    if (!this._retOriginRows) this._retOriginRows = {};
    if (!this._retOriginRows[kind]) {
      const p = kind === 'purchase' ? this.retPickPurchaseOrigins()
        : (kind === 'misc' ? this.retPickMiscOrigins() : this.retPickStockOrigins());
      this._retOriginRows[kind] = p.catch(e => { delete this._retOriginRows[kind]; throw e; });
    }
    return this._retOriginRows[kind];
  },

  // 新建类型选择：四类各带说明；无可用原单的类型直接置灰并给出原因（复用原单缓存）
  async retNewDocPicker() {
    // 四类新建入口统一看 returns.create
    const types = [
      { kind: 'purchase', name: this.t('ret_new_type_purchase'), desc: this.t('ret_new_type_purchase_desc') },
      { kind: 'misc', name: this.t('ret_new_type_misc'), desc: this.t('ret_new_type_misc_desc') },
      { kind: 'stock', name: this.t('ret_new_type_stock'), desc: this.t('ret_new_type_stock_desc') },
      { kind: 'no_origin', name: this.t('ret_new_type_no_origin'), desc: this.t('ret_no_origin_hint'), always: true },
    ];
    if (!types.length) return;
    await Promise.all(types.filter(x => !x.always).map(async x => {
      try { x.rows = await this.retOriginRows(x.kind); } catch (e) { x.rows = null; }
    }));
    const reason = this.t('ret_pick_empty');
    const rows = types.map((x, i) => {
      const ok = x.always || !!(x.rows && x.rows.length);
      const hint = ok ? x.desc : `${x.desc} — ${reason}`;
      return `<tr data-ret-new-row="${x.kind}"${ok ? '' : ' class="u-muted-disabled"'}>
          <td class="u-w-36"><input type="radio" name="ret_new_type" id="ret_new_${i}" value="${x.kind}"${ok ? '' : ' disabled'}></td>
          <td><label for="ret_new_${i}" style="cursor:${ok ? 'pointer' : 'not-allowed'}"><b>${x.name}</b>
            <div class="u-muted-xs-mt-1">${hint}</div></label></td></tr>`;
    }).join('');
    const opened = this.showModal(this.t('ret_new_doc_title'),
      `<div class="table-wrap" id="ret-new-picker"><table><tbody>${rows}</tbody></table></div>`,
      this.t('ret_new_doc_next'), () => {
        const sel = document.querySelector('input[name="ret_new_type"]:checked');
        if (!sel) { this.flagBlock('ret-new-picker', this.t('ret_new_type_required')); return; }
        this.closeModal();
        this.retStartNew(sel.value);
      });
    if (opened === false) return;
    const overlay = document.getElementById('modal-overlay');
    if (!overlay) return;
    // 整行点击 = 选中该类型（无原单的类型保持禁用）
    overlay.querySelectorAll('[data-ret-new-row]').forEach(tr => {
      tr.addEventListener('click', e => {
        if (e.target.tagName === 'INPUT') return;
        const r = tr.querySelector('input[type="radio"]');
        if (r && !r.disabled) { r.checked = true; r.focus(); }
      });
    });
    // 键盘：上下切换类型，回车确认，Esc 关闭（弹层内焦点丢失时也生效）
    if (!this._retNewKeyBound) {
      this._retNewKeyBound = true;
      document.addEventListener('keydown', e => {
        if (!document.getElementById('ret-new-picker')) return;
        if (e.key === 'Escape') { e.preventDefault(); this.closeModal(); return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const list = [...document.querySelectorAll('#ret-new-picker input[name="ret_new_type"]:not(:disabled)')];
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
        if (e.key === 'Enter' && e.target && e.target.name === 'ret_new_type') {
          e.preventDefault();
          const btn = document.getElementById('modal-confirm-btn');
          if (btn) btn.click();
        }
      });
    }
    const first = overlay.querySelector('input[name="ret_new_type"]:not(:disabled)');
    if (first) first.focus();
  },

  // 类型确定后走原有流程：三类先选原单，无原单直接进表单
  retStartNew(kind) {
    if (kind === 'no_origin') { this.newOutboundDoc('领料退库', null, true); return; }
    return this.retPickOrigin(kind);
  },

  // ========== 新建前置：先选原单 ==========
  // kind=purchase：列可退采购入库单；kind=misc：列可退零星入库单；kind=stock：列可退出库单
  // 三类共用本弹窗；候选为客户端全量筛选（可退单量级有限），关键字/日期口径与模块列表一致
  async retPickOrigin(kind) {
    const isPurchase = kind === 'purchase';
    const isMisc = kind === 'misc';
    let rows = [];
    try {
      rows = await this.retOriginRows(kind);
    } catch (e) { this.toast(e.message, 'error'); return; }
    if (!rows.length) { this.toast(this.t('ret_pick_empty'), 'error'); return; }
    const title = isPurchase ? this.t('ret_pick_origin_title_purchase')
      : (isMisc ? this.t('ret_pick_origin_title_misc') : this.t('ret_pick_origin_title_stock'));
    const partyLabel = isMisc ? this.t('ret_source_unit')
      : (isPurchase ? this.t('ibd_supplier') : this.t('ret_col_origin_party'));
    // 领料退库才领用人字段：搜索匹配领用人，表格在部门下方补一行领用人
    const isStock = kind === 'stock';
    this._retPick = { kind, rows, partyLabel, sel: '', isStock };
    const ph = this.t(isStock ? 'ret_pick_filter_ph_stock' : 'ret_pick_filter_ph');
    const body = `<div class="pu-toolbar" style="padding:0 0 10px">
        <div class="pu-search" role="search">
          ${this.icon('search')}
          <input id="ret_pick_kw" type="search" placeholder="${this.docEsc(ph)}" aria-label="${this.docEsc(ph)}">
        </div>
        ${this.dateRangeHtml({ fromId: 'ret_pick_from', toId: 'ret_pick_to', label: this.t('pu_date') })}
        <button type="button" class="btn btn-outline btn-sm" data-ret="pick-reset">${this.t('pu_clear_filter')}</button>
      </div>
      <div id="ret-pick-table"></div>
      <div class="u-muted-sm u-mt-10">${this.t('ret_pick_origin_hint')}</div>`;
    this.showModal(title, body, this.t('ret_pick_enter'), () => {
      const sel = document.querySelector('input[name="ret_pick"]:checked');
      if (!sel) { this.flagBlock('ret-pick-table', this.t('ret_pick_required')); return; }
      this.closeModal();
      if (isPurchase) this.newInboundDoc('采购退货', sel.value);
      else if (isMisc) this.newInboundDoc('零星退货', sel.value);
      else this.newOutboundDoc('领料退库', sel.value);
    }, null, true, { fit: true });
    this.retPickRender();
    // 键盘：Esc 关闭；radio 上回车进入表单（上下由原生 radio 组处理）
    if (!this._retPickKeyBound) {
      this._retPickKeyBound = true;
      document.addEventListener('keydown', e => {
        if (!document.getElementById('ret-pick-table')) return;
        if (e.key === 'Escape') { e.preventDefault(); this.closeModal(); return; }
        if (e.key === 'Enter' && e.target && e.target.type === 'radio') {
          e.preventDefault();
          const btn = document.getElementById('modal-confirm-btn');
          if (btn) btn.click();
        }
      });
    }
  },

  // 候选筛选：输入 200ms 防抖；日期变更即时；口径复用列表页 filterByKeywords / filterByDateRange
  retPickFilter(immediate) {
    clearTimeout(this._retPickTimer);
    if (immediate) { this.retPickRender(); return; }
    this._retPickTimer = setTimeout(() => this.retPickRender(), 200);
  },

  retPickReset() {
    const kw = document.getElementById('ret_pick_kw');
    const from = document.getElementById('ret_pick_from');
    const to = document.getElementById('ret_pick_to');
    if (kw) kw.value = '';
    if (from) from.value = '';
    if (to) to.value = '';
    if (this._retPick) this._retPick.sel = '';
    clearTimeout(this._retPickTimer);
    this.retPickRender();
    if (kw) kw.focus();
  },

  // 当前选中项（重渲染后保持；被筛掉则一并清空）
  retPickMark(docNo) {
    if (!this._retPick) return;
    this._retPick.sel = docNo;
    document.querySelectorAll('input[name="ret_pick"]').forEach(r => { r.checked = r.value === docNo; });
  },

  retPickRender() {
    const st = this._retPick;
    const box = document.getElementById('ret-pick-table');
    if (!st || !box) return;
    const kw = (document.getElementById('ret_pick_kw')?.value || '').trim();
    const from = document.getElementById('ret_pick_from')?.value || '';
    const to = document.getElementById('ret_pick_to')?.value || '';
    let rows = st.rows;
    // 领料退库：单号 / 领用部门 / 领用人 一起匹配；其余两类按单号 / 供应商（对方单位）
    if (kw) rows = this.filterByKeywords(rows, kw, st.isStock ? ['doc_no', 'party', 'receiver'] : ['doc_no', 'party']);
    rows = this.filterByDateRange(rows, 'date', from, to);
    if (st.sel && !rows.some(r => r.doc_no === st.sel)) st.sel = '';
    if (!rows.length) {
      box.innerHTML = `<div class="pu-empty">${this.docEsc(this.t('ret_pick_no_match'))}</div>`;
      return;
    }
    const partyCell = r => this.docEsc(r.party || '-')
      + (st.isStock && r.receiver ? `<br><span class="pu-mu">${this.docEsc(r.receiver)}</span>` : '');
    // 三类各配一套 px 固定列宽（选择框 / 单号 / 日期 / 对方单位 / 数量），不用百分比，
    // 避免无宽度的中间列吃掉剩余宽度；桌面端表格跟随正文宽（竖向滚动条占位时整表缩几像素），
    // 窄屏恢复 px 总宽，由 .table-wrap 横向滚动（滚动条只在溢出时出现）
    const colW = st.kind === 'stock'
      ? [48, 190, 120, 250, 150]   // 领用部门（次行领用人）
      : [48, 190, 120, 250, 150];  // 采购退货=供应商，零星退货=来源单位
    const totalW = colW.reduce((a, b) => a + b, 0);
    const cols = colW.map(w => `<col style="width:${w}px">`).join('');
    box.innerHTML = `<div class="table-wrap u-scroll-420"><table data-ret-pick style="width:${totalW}px;table-layout:fixed">
        <colgroup>${cols}</colgroup>
        <thead><tr>
        <th></th><th>${this.t('ret_col_doc_no')}</th><th>${this.t('ret_col_date')}</th>
        <th>${st.partyLabel}</th><th class="text-right">${this.t('ret_col_origin_total')}</th></tr></thead><tbody>
        ${rows.map((r, i) => `<tr class="u-pointer" data-ret="pick-mark" data-id="${this.docEsc(r.doc_no)}">
          <td><input type="radio" name="ret_pick" id="ret_pick_${i}" value="${this.docEsc(r.doc_no)}"${st.sel === r.doc_no ? ' checked' : ''} data-ret-pick-mark="${this.docEsc(r.doc_no)}"></td>
          <td><b>${this.docEsc(r.doc_no)}</b></td><td>${this.docEsc(this.fmtDocDate(r.date, r.created_at, r.confirmed_at) || '')}</td>
          <td class="ret-pick-party">${partyCell(r)}</td><td class="text-right"><b>${this.fmtQty(r.total)}</b></td></tr>`).join('')}
        </tbody></table></div>`;
    // 弹窗宽度 = 表格总宽 + 正文内边距（.modal-fit 读取 --pick-w），窄屏由 CSS 的 92vw 上限接管
    const modalEl = document.querySelector('#modal-overlay .modal');
    if (modalEl) modalEl.style.setProperty('--pick-w', totalW + 'px');
  },

  async retPickPurchaseOrigins() {
    const origins = await this.api('/api/returns/purchase/origins') || [];
    const rows = await Promise.all((origins || []).map(async o => {
      let lines = [];
      try { lines = await this.api('/api/returns/purchase/origin-lines?docNo=' + encodeURIComponent(o.doc_no)); } catch { lines = []; }
      const total = (lines || []).reduce((sum, l) => sum + Math.max(0, Number(l.available) || 0), 0);
      return total > 0 ? { doc_no: o.doc_no, date: o.date || '', party: o.supplier || '', total } : null;
    }));
    return rows.filter(Boolean);
  },

  async retPickMiscOrigins() {
    const origins = await this.api('/api/returns/misc/origins') || [];
    const rows = await Promise.all((origins || []).map(async o => {
      let lines = [];
      try { lines = await this.api('/api/returns/misc/origin-lines?docNo=' + encodeURIComponent(o.doc_no)); } catch { lines = []; }
      const total = (lines || []).reduce((sum, l) => sum + Math.max(0, Number(l.available) || 0), 0);
      return total > 0 ? { doc_no: o.doc_no, date: o.date || '', party: o.source_unit || '', total } : null;
    }));
    return rows.filter(Boolean);
  },

  async retPickStockOrigins() {
    const res = await this.api('/api/outbound-docs?txnType=' + encodeURIComponent('正常出库') + '&pageSize=200');
    const docs = (res.items && res.items.length ? res.items : res) || [];
    const rows = await Promise.all(docs.filter(x => x.status === 'posted').map(async d => {
      let ret = {};
      try { ret = await this.api('/api/outbound-docs/' + encodeURIComponent(d.doc_no) + '/returnable'); } catch { ret = {}; }
      const total = (ret.lines || []).reduce((sum, l) => sum + Math.max(0, Number(l.remaining) || 0), 0);
      return total > 0 ? { doc_no: d.doc_no, date: d.date || '', party: d.destination || '', receiver: d.receiver || '', total } : null;
    }));
    return rows.filter(Boolean);
  },

  // 跨模块定位才按需拉全量裸数组（主列表现在只有当前页）
  async retEnsureAllDocs() {
    if (this._retAllDocs) return this._retAllDocs;
    try { this._retAllDocs = await this.api('/api/returns/docs?includeHistory=1'); }
    catch (e) { this._retAllDocs = []; }
    return this._retAllDocs;
  },

  // 跨模块跳转定位：按单据真实类型对齐下拉，
  // 当前筛选若把该单挡在外面则清掉，并翻到该行所在页
  async retRevealDoc(docNo) {
    const all = await this.retEnsureAllDocs();
    const row = all.find(r => r.doc_no === docNo);
    if (!row) return false;
    const s = this.retState();
    const want = row.sub_type || '';
    s.type = this.retTypeDefs().some(d => d[0] === want) ? want : '';
    if (!this.retVisibleRows(all).some(r => r.doc_no === docNo)) {
      s.kw = ''; s.from = ''; s.to = ''; s.kpi = ''; s.noOrigin = false;
      this.retRenderFilters();
    }
    const st = this.getTableState('returns');
    st.page = 1;
    const rows = this.sortData(this.retVisibleRows(all), st.sortKey, st.sortDir);
    const idx = rows.findIndex(r => r.doc_no === docNo);
    if (idx >= 0) st.page = Math.floor(idx / st.pageSize) + 1;
    this.retRenderHeadActions();
    await this.retLoadList();
    return true;
  },

  // 类型下拉变更（原 retSwitchTab 的去页签版）：切换类型时收起详情并回到第 1 页
  retSetType(type) {
    const s = this.retState();
    const noOrigin = type === this.RET_NO_ORIGIN_TYPE;
    s.noOrigin = noOrigin;
    s.type = noOrigin ? '' : type;
    s.sel = '';
    const st = this.getTableState('returns');
    st.page = 1;
    // 筛选变化必须重新向后端取数（列表已改为后端分页）
    this.retCloseInspector().then(() => this.retLoadList());
    this.retRenderHeadActions();
  },

  retToggleDense(el) {
    const s = this.retState();
    s.dense = !s.dense;
    const root = document.getElementById('ret-root');
    if (root) root.classList.toggle('ret-dense', s.dense);
    if (el) el.setAttribute('aria-pressed', String(s.dense));
  },

  retApplyFilter() {
    const s = this.retState();
    s.kw = (document.getElementById('ret_f_kw')?.value || '').trim();
    s.from = document.getElementById('ret_f_from')?.value || '';
    s.to = document.getElementById('ret_f_to')?.value || '';
    // 「仅看无原单」已并入类型下拉：关键字/日期变化时以当前下拉值为准，避免把 noOrigin 重置掉。
    const typeSel = document.getElementById('ret_f_type');
    if (typeSel) {
      const noOrigin = typeSel.value === this.RET_NO_ORIGIN_TYPE;
      s.noOrigin = noOrigin;
      s.type = noOrigin ? '' : typeSel.value;
    }
    s.sel = '';
    this.getTableState('returns').page = 1;
    this.retCloseInspector().then(() => this.retLoadList());
  },

  retClearFilter() {
    const s = this.retState();
    s.kw = ''; s.from = ''; s.to = ''; s.kpi = ''; s.sel = ''; s.noOrigin = false; s.type = '';
    this.getTableState('returns').page = 1;
    this.retRenderFilters();
    this.retCloseInspector().then(() => this.retLoadList());
  },

  retSetKpi(kpi) {
    const s = this.retState();
    s.kpi = s.kpi === kpi ? '' : kpi;
    s.sel = '';
    this.getTableState('returns').page = 1;
    this.retCloseInspector().then(() => this.retLoadList());
  },

  // 列表查询串：筛选 / 排序 / 分页全部下推后端
  retListQuery() {
    const s = this.retState();
    const st = this.getTableState('returns');
    const p = new URLSearchParams();
    p.set('page', String(st.page));
    p.set('pageSize', String(st.pageSize));
    p.set('includeHistory', '1');
    if (s.type) p.set('type', s.type);
    if (s.kw) p.set('keyword', s.kw);
    if (s.from) p.set('dateFrom', s.from);
    if (s.to) p.set('dateTo', s.to);
    if (s.kpi) p.set('status', s.kpi);
    if (s.noOrigin) p.set('noOrigin', '1');
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    return p.toString();
  },

  async retFetchList() {
    const st = this.getTableState('returns');
    const seq = (this._retListSeq || 0) + 1;
    this._retListSeq = seq;
    let res;
    try {
      res = await this.api('/api/returns/docs?' + this.retListQuery());
    } catch (e) {
      if (seq !== this._retListSeq) return;
      this._retList = [];
      this._retMeta = { total: 0, summary: null, kpiCounts: null };
      this.toast(e.message || this.t('ret_load_failed'), 'error');
      return;
    }
    if (seq !== this._retListSeq) return;
    const total = Number(res.total || 0);
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    if (st.page > pages) { st.page = pages; return this.retFetchList(); }
    this._retList = res.rows || [];
    this._retMeta = { total, summary: res.summary || null, kpiCounts: res.kpiCounts || null };
    // 列表换页/换筛选后清空勾选：避免「看不见的选中」被批量操作误伤
    this.batchPicksClear('ret');
  },

  async retLoadList() {
    this._retAllDocs = null; // 跨模块定位用的全量缓存随列表刷新失效
    await this.retFetchList();
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['returns'] = () => this.retLoadList();
    this.retRenderList();
    this.markFresh('returns');
  },

  // 类型口径：作废单常显（旧的「作废记录」页签是为绕开隐藏逻辑而存在），
  // 作废行由 #ret-root .ret-voided-row 弱化，常显不会误读
  retRowsByType() {
    const s = this.retState();
    const rows = this._retList || [];
    return s.type ? rows.filter(r => r.sub_type === s.type) : rows;
  },

  // 不传 rows 时后端已按筛选条件返回当前页；传 rows（跨模块定位的全量快照）时按旧口径本地过滤
  retVisibleRows(rows) {
    if (rows == null) return this._retList || [];
    const s = this.retState();
    let out = s.type ? rows.filter(r => r.sub_type === s.type) : rows;
    if (s.kw) out = this.filterByKeywords(out, s.kw, ['doc_no', 'sub_type', 'party', 'ref_no', 'handler', 'remarks', 'corrected_by_doc_no']);
    out = this.filterByDateRange(out, 'date', s.from, s.to);
    if (s.noOrigin) out = out.filter(r => r.no_origin);
    if (s.kpi) out = out.filter(r => r.status === s.kpi);
    return out;
  },

  retHasFilter() {
    const s = this.retState();
    return !!(s.kw || s.from || s.to || s.kpi || s.type || s.noOrigin);
  },

  retStatusBadge(status) {
    if (!['draft', 'posted', 'voided'].includes(status)) return `<span class="badge badge-muted">${this.docEsc(status || '-')}</span>`;
    return this.docStatusBadge('ret', status);
  },

  // 明细页签文案按子类型区分：采购退货/领料退库各有专属叫法
  retLinesLabel(doc) {
    const st = (doc && doc.sub_type) || '';
    if (st === '采购退货') return this.t('ret_lines_purchase');
    if (st === '零星退货') return this.t('ret_lines_misc');
    if (st === '领料退库') return this.t('ret_lines_stock');
    return this.t('pu_tab_detail_lines');
  },

  retTypeLabel(doc) {
    const st = (doc && doc.sub_type) || '';
    if (st === '采购退货') return this.t('ret_tab_purchase');
    if (st === '零星退货') return this.t('ret_tab_misc');
    if (st === '领料退库') return this.t('ret_tab_stock');
    return st || '-';
  },

  // 数量列名按子类型取名：采购/零星退货 → 退货数量，领料退库 → 退库数量
  retQtyLabel(doc) {
    const st = (doc && doc.sub_type) || '';
    if (st === '采购退货' || st === '零星退货') return this.t('ret_qty_return');
    if (st === '领料退库') return this.t('ret_qty_stock');
    return this.t('ret_qty_all');
  },

  retSubTypeBadge(subType) {
    if (subType === '零星退货') {
      return `<span class="badge ${this.docTypeBadgeClass('零星退货')}">${this.t('ret_tab_misc')}</span>`;
    }
    const isPurchase = subType === '采购退货';
    const cls = this.docTypeBadgeClass(isPurchase ? '采购退货' : '领料退库');
    return `<span class="badge ${cls}">${this.t(isPurchase ? 'ret_tab_purchase' : 'ret_tab_stock')}</span>`;
  },

  retRenderList() {
    const s = this.retState();
    const kp = document.getElementById('ret-kpis');
    if (kp) {
      const counts = (this._retMeta && this._retMeta.kpiCounts) || null;
      kp.innerHTML = this.retKpiDefs().map(([k, label, fn]) => {
        const n = counts && counts[k] != null ? counts[k] : (this.retRowsByType().filter(fn).length);
        return `<button type="button" class="pu-kpi" aria-pressed="${s.kpi === k}" data-ret="kpi" data-id="${this.docEsc(k)}"><small>${label}</small><strong>${n}</strong></button>`;
      }).join('');
    }

    // 后端已按筛选条件返回当前页，不再本地排序/切片
    const rows = this.retVisibleRows();
    const scroll = document.getElementById('ret-scroll');
    if (scroll) {
      scroll.innerHTML = rows.length
        ? this.retListTable(rows)
        : `<div class="pu-empty">${this.t('pu_no_result')}<br><span class="pu-mu">${this.retHasFilter() ? this.t('pu_no_result_hint') : this.t('ret_empty')}</span></div>`;
    }
    this.mountColumnPicker('ret', 'returns', this.retListCols(rows));
    this.retRenderPager(rows);
    this.retRenderBatch();
    this.pinPager('ret-pager');
  },

  retListCols(pageData) {
    // 金额列：以接口是否下发 total_amount 为准
    const vp = pageData.length > 0 ? this.hasField(pageData[0], 'total_amount') : this.canViewPrice();
    const s = this.retState();
    return [
      ['doc_no', this.t('ret_no'), r => this.docNoCellHtml(r, 'data-ret="open"')],
      ['date', this.t('ret_date'), r => this.fmtDocDate(r.date, r.created_at, r.confirmed_at)],
      ['sub_type', this.t('ret_subtype'), r => this.retSubTypeBadge(r.sub_type)
        + (r.no_origin ? ` <span class="badge badge-muted">${this.t('ret_no_origin_badge')}</span>` : ''), 'center'],
      ['party', s.type === '零星退货' ? this.t('ret_source_unit') : this.t('ret_party'), r => this.docEsc(r.party || '-')],
      ['line_count', this.t('ret_lines'), r => r.line_count || 0, true],
      ['total_qty', this.retQtyLabel({ sub_type: s.type || '' }), r => this.fmtQty(this.qtyAbs(r.total_qty)), true],
      ['total_amount', this.t('ret_amount'), r => this.fmtMoney(r.total_amount), true, vp],
      ['status', this.t('ret_status'), r => this.retStatusBadge(r.status), 'center'],
      ['remarks', this.t('ibd_remarks'), r => this.cellClip(r.remarks)],
    ];
  },

  retListTable(pageData) {
    const s = this.retState();
    const tid = 'returns';
    const cols = this.retListCols(pageData);
    const shown = this.visibleCols('returns', cols);
    const picks = this.retPicks();
    const allOn = pageData.length > 0 && pageData.every(r => picks.has(r.doc_no));
    const pickCol = `<th class="pu-batch-col"><input type="checkbox" data-ret-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''} data-ret-pick-all="1"></th>`;
    const th = pickCol + shown.map(c => this.sortTh(c[1], c[0], tid, c[3])).join('');
    const body = pageData.map(r => {
      const on = s.sel === r.doc_no;
      const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-ret-pick="${this.docEsc(r.doc_no)}" aria-label="${this.t('pu_batch_col')}"${picks.has(r.doc_no) ? ' checked' : ''} data-ret-pick-toggle="${this.docEsc(r.doc_no)}"></td>`;
      return `<tr class="pu-row${on ? ' sel' : ''}${r.status === 'voided' ? ' ret-voided-row' : ''}" data-ra="returns" data-id="${this.docEsc(r.doc_no)}" tabindex="0" data-ret="open">` +
        pickTd + shown.map(c => `<td class="${this.colAlignClass(c[3])}">${c[2](r)}</td>`).join('') + '</tr>';
    }).join('');
    return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
  },

  // ========== 批量选择 ==========
  retPicks() { return this.batchPicks('ret'); },
  retPickRows() {
    const p = this.retPicks();
    return (this._retList || []).filter(r => p.has(r.doc_no));
  },
  retPickToggle(no, on) {
    const p = this.retPicks();
    if (on) p.add(no); else p.delete(no);
    this.retRenderBatch();
  },
  retPickAll(on) {
    const p = this.retPicks();
    (this._retList || []).forEach(r => { if (on) p.add(r.doc_no); else p.delete(r.doc_no); });
    this.retRenderList();
  },
  retRenderBatch() {
    const actions = [];
    if (this.can('returns', 'post')) {
      actions.push({ act: 'batch-confirm', label: this.t('pu_batch_confirm'), cls: 'btn-primary' });
    }
    actions.push({ act: 'batch-export', label: this.t('pu_batch_export') });
    actions.push({ act: 'batch-print', label: this.t('pu_batch_print') });
    this.batchRender('ret', this.retPicks().size, actions);
  },

  // 批量确认只处理草稿退货单，按各行 ledger 路由到入库/出库接口
  async retBatchConfirm() {
    const rows = this.retPickRows().filter(r => r.status === 'draft' && r.can_confirm);
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    this.confirmDialog(this.t('pu_batch_confirm_title'), this.t('pu_batch_confirm_msg', { n: rows.length }), async () => {
      let ok = 0;
      const errors = [];
      for (const r of rows) {
        const base = r.ledger === 'outbound' ? '/api/outbound-docs/' : '/api/inbound-docs/';
        try {
          await this.api(base + encodeURIComponent(r.doc_no) + '/confirm', 'POST', {});
          ok++;
        } catch (e) { errors.push({ no: r.doc_no, msg: e.message }); }
      }
      this.toast(this.t('pu_batch_done', { ok, fail: errors.length }), errors.length ? 'warning' : 'success');
      this.batchPicksClear('ret');
      await this.retLoadList();
      if (errors.length) {
        this.showModal(`<h3>${this.t('pu_batch_confirm_title')}</h3>`, this.batchFailHtml(errors),
          this.t('close'), () => this.closeModal(), null, errors.length > 6);
      }
    }, null, 'primary');
  },

  // 导出所选：单据清单（不含明细）
  retBatchExport() {
    const rows = this.retPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const vp = this.hasField(rows[0], 'total_amount');
    const head = [this.t('ret_no'), this.t('ret_date'), this.t('ret_subtype'), this.t('ret_party'),
      this.t('ret_lines'), this.t('ret_qty_all'), vp ? this.t('ret_amount') : '', this.t('ret_status'), this.t('ibd_remarks')]
      .filter(Boolean);
    const statusText = s => this.retStatusBadge(s).replace(/<[^>]+>/g, '');
    const out = [head.map(h => this.csvCell(h)).join(',')];
    rows.forEach(r => {
      const cells = [r.doc_no, this.fmtDocDate(r.date, r.created_at, r.confirmed_at), this.retTypeLabel(r),
        r.party || '', r.line_count || 0, this.qtyAbs(r.total_qty)];
      if (vp) cells.push(r.total_amount == null ? '' : r.total_amount);
      cells.push(statusText(r.status), r.remarks || '');
      out.push(cells.map(v => this.csvCell(v)).join(','));
    });
    const name = 'returns-batch-' + this.today() + '.csv';
    this.downloadCsv(name, out.join('\r\n'));
    this.toast(this.t('doc_export_done', { name }));
  },

  // 打印所选：逐单拉详情后合并成一次打印任务，每单各占一页
  async retBatchPrint() {
    const rows = this.retPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const docs = [];
    for (const r of rows) {
      try {
        const d = await this.api('/api/returns/docs/' + encodeURIComponent(r.doc_no));
        const m = this.retDocModel(d);
        if (m) docs.push(m);
      } catch (_) { /* 单张拉取失败不影响其余单据 */ }
    }
    if (!docs.length) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDocs(docs);
  },

  // 主委托：处理 data-ret 触发的所有业务动作（批量/分页除外，由 retBatchAction 接管）
  retAction(name, id, ledger, el) {
    const s = this.retState();
    switch (name) {
      case 'open': return this.retSelectDoc(id);
      case 'icl': return this.retBackToList();
      case 'wide': s.wide = !s.wide; return this.retRenderInspector();
      case 'dt': s.dt = id; return this.retRenderInspector();
      case 'kpi': s.kpi = s.kpi === id ? '' : id; s.sel = ''; this.getTableState('returns').page = 1; return this.retCloseInspector().then(() => this.retLoadList());
      case 'clr': return this.retClearFilter();
      case 'dense': { s.dense = !s.dense; const root = document.getElementById('ret-root'); if (root) root.classList.toggle('ret-dense', s.dense); if (el) el.setAttribute('aria-pressed', String(s.dense)); return; }
      case 'ex': { const k = String(id); if (s.ex.has(k)) s.ex.delete(k); else s.ex.add(k); return this.retRenderLinesBody(); }
      case 'new': return this.retNewDocPicker();
      case 'pick-reset': return this.retPickReset();
      case 'pick-mark': return this.retPickMark(id);
      case 'edit-in': return this.editInboundDoc(id);
      case 'edit-out': return this.editOutboundDoc(id);
      case 'confirm': return this.retConfirm(id, ledger);
      case 'correct': return this.retStartCorrection(id, ledger);
      case 'del': return this.retDelete(id, ledger);
      case 'print': return this.retPrintDoc();
      case 'export': return this.retExportDoc();
    }
  },

  retBatchAction(name, el) {
    switch (name) {
      case 'pg': return this.retPage(Number(el && el.dataset.id) || 0);
      case 'batch-confirm': return this.retBatchConfirm();
      case 'batch-export': return this.retBatchExport();
      case 'batch-print': return this.retBatchPrint();
      case 'batch-clear': this.batchPicksClear('ret'); return this.retRenderList();
    }
  },

  // 分页条与入库模块完全一致：汇总 → 页码 → 每页 → 上一页/下一页
  retRenderPager() {
    const box = document.getElementById('ret-pager');
    if (!box) return;
    // 计数与金额由后端按当前筛选全集汇总；前端只有当前页
    const meta = this._retMeta || {};
    const total = Number(meta.total || 0);
    const sum = meta.summary || {};
    let tot = `${this.t('pu_sum_orders', { n: sum.docs != null ? sum.docs : total })}`
      + ` · ${this.t('ibd_status_draft')} ${sum.draft || 0}`
      + ` · ${this.t('ibd_status_posted')} ${sum.posted || 0}`
      + ` · ${this.t('ibd_status_voided')} ${sum.voided || 0}`;
    if (sum.amount != null) tot += ` · ${this.t('ret_amount')} ${this.fmtMoney(sum.amount)}`;
    box.innerHTML = this.puPagerHtml('returns', total, tot, { ns: 'ret', selId: 'ret-psz', hideEmpty: true });
    // pageSize 切换已由 02-ui-kit.js 全局 change 委托（data-pager-psz → App.onPageSize）统一处理，
    // 这里不再额外绑 onchange，避免与全局双触发
  },

  retPage(delta) {
    const st = this.getTableState('returns');
    st.page += Number(delta);
    this.retLoadList();
  },

  retSetPageSize(v) {
    const st = this.getTableState('returns');
    st.pageSize = this.normalizePageSize(v);
    st.page = 1;
    this.retLoadList();
  },

  // 与采购/入库/出库一致：点详情卡以外的区域自动收起；Esc 先关弹层再收详情
  retBindEvents() {
    if (this._retDocFxBound) return;
    this._retDocFxBound = true;

    // 主委托：所有 data-ret 动作 + 列表行点击 + modal 内 data-ret
    document.addEventListener('click', e => {
      if (this.currentPage !== 'returns') return;
      // 勾选列与复选框不触发其他动作
      if (e.target.closest('input[type="checkbox"], .pu-batch-col')) return;
      const act = e.target.closest('[data-ret]');
      if (act) {
        e.preventDefault();
        const name = act.dataset.ret;
        if (name.startsWith('batch-') || name === 'pg') {
          return this.retBatchAction(name, act);
        }
        return this.retAction(name, act.dataset.id, act.dataset.ledger, act);
      }
      // 列表行点击（data-ra="returns"）= 打开详情
      const row = e.target.closest('#ret-root tr[data-ra]');
      if (row && !String(window.getSelection())) {
        e.preventDefault();
        return this.retAction('open', row.dataset.id, null, row);
      }
    });

    // 弹窗内原单候选行点击：整行选中该类型
    document.addEventListener('click', e => {
      if (this.currentPage !== 'returns') return;
      const mark = e.target.closest('#ret-pick-table [data-ret="pick-mark"]');
      if (mark) {
        const radio = mark.querySelector('input[type="radio"]');
        if (radio && !radio.disabled) {
          radio.checked = true;
          radio.focus();
        }
        return;
      }
    });

    document.addEventListener('click', e => {
      if (this.currentPage !== 'returns') return;
      const s = this.retState();
      if (!s.sel) return;
      const insp = document.getElementById('ret-insp');
      if (!insp || insp.hidden) return;
      // 卡内（表格/页签/按钮/弹层）、列表行（切行）、弹窗与日期弹层都不算点外
      if (e.target.closest('#ret-insp, #ret-head-actions, #ret-root tr[data-ra], [data-ret], .pu-pager, #modal-overlay, #confirm-overlay, .pu-ov, .toast')) return;
      this.retBackToList();
    }, true);
    document.addEventListener('keydown', e => {
      if (this.currentPage !== 'returns' || e.key !== 'Escape') return;
      if (document.getElementById('modal-overlay')) { e.preventDefault(); this.closeModal(); return; }
      if (document.getElementById('confirm-overlay')) return;
      const ov = document.querySelector('.pu-ov');
      if (ov) { ov.remove(); return; }
      if (this.retState().sel) { e.preventDefault(); this.retBackToList(); }
    });

    // P3-1 ret_lqi 搜索输入（原 oninput + oncompositionend 已移除）
    document.addEventListener('compositionstart', e => {
      if (e.target.id === 'ret_lqi') this._retLqComposing = true;
    });
    document.addEventListener('compositionend', e => {
      if (e.target.id !== 'ret_lqi') return;
      this._retLqComposing = false;
      if (this.currentPage !== 'returns') return;
      this.retLineSearch(e.target.value);
    });
    document.addEventListener('input', e => {
      if (this.currentPage !== 'returns') return;
      if (e.target.id !== 'ret_lqi') return;
      if (e.isComposing || this._retLqComposing) return;
      this.retLineSearch(e.target.value);
    });

    // P3-1 pick modal + 筛选委托
    document.addEventListener('input', e => {
      if (this.currentPage !== 'returns') return;
      if (e.target.id === 'ret_pick_kw') this.retPickFilter();
    });
    document.addEventListener('keydown', e => {
      if (this.currentPage !== 'returns') return;
      if (e.key !== 'Enter') return;
      if (e.target.id === 'ret_f_kw') { e.preventDefault(); this.retApplyFilter(); }
    });
    document.addEventListener('change', e => {
      if (this.currentPage !== 'returns') return;
      const id = e.target.id;
      if (id === 'ret_f_type') { this.retSetType(e.target.value); return; }
      if (id === 'ret_f_from' || id === 'ret_f_to') { this.retApplyFilter(); return; }
      if (id === 'ret_pick_from' || id === 'ret_pick_to') { this.retPickFilter(true); return; }
      if (e.target.matches('[data-ret-pick-all]')) { this.retPickAll(e.target.checked); return; }
      if (e.target.matches('[data-ret-pick-toggle]')) { this.retPickToggle(e.target.dataset.retPickToggle, e.target.checked); return; }
      if (e.target.matches('[data-ret-pick-mark]')) { this.retPickMark(e.target.dataset.retPickMark); return; }
    });
  },

  // ========== 右侧详情面板（结构对齐入库 pu-insp） ==========
  // 返回 true 表示因数据已变化而补拉了列表
  async retCloseInspector() {
    const insp = document.getElementById('ret-insp');
    const split = document.getElementById('ret-split');
    const s = this.retState();
    s.sel = ''; s.wide = false;
    if (insp) { insp.hidden = true; insp.innerHTML = ''; }
    if (split) split.classList.remove('open', 'wide');
    if (this.isStale('returns')) { await this.retLoadList(); return true; }
    return false;
  },

  // 兼容旧入口：从采购单详情等直接打开退货单
  openReturnDoc(docNo) {
    if (!this.can('returns', 'view')) {
      this.toast(this.t('no_perm_msg'), 'error');
      return;
    }
    this._retPendingDoc = docNo;
    return this.gotoPage('returns');
  },

  async retSelectDoc(docNo, silent) {
    const s = this.retState();
    if (s.sel !== docNo) { s.dt = 'lines'; s.lq = ''; s.ex = new Set(); }
    s.sel = docNo;
    this._retLoading = true;
    this._retErr = '';
    this.retRenderList();
    this.retRenderInspector();
    try {
      this._retData = await this.api('/api/returns/docs/' + encodeURIComponent(docNo));
    } catch (e) {
      this._retData = null;
      this._retErr = e.message || this.t('ret_load_failed');
      if (!silent) this.toast(this._retErr, 'error');
    }
    this._retLoading = false;
    if (this.retState().sel !== docNo) return;
    this.retRenderInspector();
  },

  retRenderInspector() {
    const s = this.retState();
    const box = document.getElementById('ret-insp');
    const split = document.getElementById('ret-split');
    if (!box || !split) return;
    if (!s.sel) {
      box.hidden = true; box.innerHTML = '';
      split.classList.remove('open', 'wide');
      return;
    }
    box.hidden = false;
    split.classList.add('open');
    split.classList.toggle('wide', s.wide);
    if (this._retLoading) { box.innerHTML = `${this.skeleton('detail')}`; return; }
    if (this._retErr) { box.innerHTML = `<div class="pu-empty">${this.docEsc(this._retErr)}</div>`; return; }
    const d = this._retData;
    if (!d) { box.innerHTML = `${this.skeleton('detail')}`; return; }

    const lines = d.lines || [];
    const logs = d.logs || [];
    if (!['lines', 'logs', 'origin'].includes(s.dt)) s.dt = 'lines';

    const typeLabel = this.retTypeLabel(d);
    const sum = d.summary || {};
    const vp = this.hasField(sum, 'total_amount');
    // 字段空值交给 docInspShell 的 ro() 处理（null/undefined → roText 「–」）
    const meta = [
      [this.t('ret_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at)],
      [this.t(d.sub_type === '零星退货' ? 'ret_source_unit' : 'ret_party'), d.party],
      [this.t('ret_handler'), d.handler],
      [this.t('ret_ref'), d.ref_no],
      [this.t('ret_lines'), String(lines.length)],
      [this.retQtyLabel(d), this.fmtQty(Math.abs(Number(sum.total_qty || 0)))],
    ];
    if (vp) meta.push([this.t('ret_amount'), this.fmtMoney(sum.total_amount)]);
    if (d.ledger === 'outbound' && String(d.return_reason || '').trim()) {
      meta.push([this.t('ret_return_reason'), d.return_reason]);
    }
    meta.push([this.t('ibd_remarks'), d.remarks]);

    const tabs = [
      ['lines', this.retLinesLabel(d), lines.length],
      ['origin', this.t(d.ledger === 'inbound' ? 'retd_tab_origin_inbound' : 'retd_tab_origin_outbound'), d.origin_doc ? 1 : 0],
      ['logs', this.t('pu_tab_logs'), logs.length],
    ];

    const voidLink = d.corrected_by_doc_no
      ? `<button type="button" class="pu-lk" data-ret="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button>`
      : '';
    const bannerHtml = [
      d.status === 'voided' ? this.docVoidBannerHtml(d, voidLink) : '',
      d.status !== 'voided' && d.corrected_by_doc_no ? `<div class="ui-note ui-note--info">${this.t('ibd_corr_to')} <button type="button" class="pu-lk" data-ret="open" data-id="${this.docEsc(d.corrected_by_doc_no)}">${this.docEsc(d.corrected_by_doc_no)}</button></div>` : '',
      d.corrects_doc_no ? `<div class="ui-note ui-note--info">${this.icon('edit')} ${this.t('ibd_corr_from')} <button type="button" class="pu-lk" data-ret="open" data-id="${this.docEsc(d.corrects_doc_no)}">${this.docEsc(d.corrects_doc_no)}</button></div>` : '',
    ].filter(Boolean).join('');

    // 底部操作条：业务操作 → 打印/导出 → 修改 → 删除
    const isDraft = d.status === 'draft';
    const isCorrDraft = isDraft && !!String(d.corrects_doc_no || '');
    const canEdit = isCorrDraft
      ? (this.can('returns', 'correct') || this.can('returns', 'void'))
      : this.can('returns', 'manage');
    const canPost = this.can('returns', 'post');
    const canDelete = this.can('returns', 'delete');
    let foot = '';
    if (isDraft && canEdit) {
      const editAct = d.ledger === 'inbound' ? 'edit-in' : 'edit-out';
      if (d.can_edit) foot += `<button type="button" class="btn btn-outline" data-ret="${editAct}" data-id="${this.docEsc(d.doc_no)}">${lines.length ? this.t('ret_edit') : '+ ' + this.t('ibd_add_line')}</button>`;
    }
    if (isDraft && !isCorrDraft && d.can_confirm && canPost) foot += `<button type="button" class="btn btn-primary" data-ret="confirm" data-id="${this.docEsc(d.doc_no)}" data-ledger="${this.docEsc(d.ledger)}">${this.t('ret_confirm')}</button>`;
    foot += `<button type="button" class="btn btn-outline" data-ret="print">${this.t('doc_print')}</button>`;
    foot += `<button type="button" class="btn btn-outline" data-ret="export">${this.t('doc_export')}</button>`;
    if (d.can_correct && (this.can('returns', 'correct') || this.can('returns', 'void'))) {
      foot += `<button type="button" class="btn btn-outline" data-ret="correct" data-id="${this.docEsc(d.doc_no)}" data-ledger="${this.docEsc(d.ledger)}">${this.t('ibd_corr')}</button>`;
    }
    if (isDraft && canDelete) {
      foot += `<button type="button" class="btn btn-danger" data-ret="del" data-id="${this.docEsc(d.doc_no)}" data-ledger="${this.docEsc(d.ledger)}">${this.t('ret_delete')}</button>`;
    }

    // —— 详情卡结构：docInspShell（ui-kit 公共骨架）——
    box.innerHTML = this.docInspShell({
      bodyPrefix: `<button type="button" class="btn btn-outline btn-sm pu-mback" data-ret="icl">← ${this.t('pu_back_list')}</button> ${this.crossLinkBackBtn('returns', d.doc_no)}`,
      headTypeLabel: typeLabel + (d.no_origin ? ` · ${this.t('ret_no_origin_badge')}` : ''),
      headDocNo: this.docEsc(d.doc_no),
      revisionBadgeHtml: this.docRevisionBadge(d.doc_no),
      statusBadgeHtml: this.retStatusBadge(d.status),
      navHtml: this.docNavHtml(),
      wideOn: s.wide,
      toggleWideAttr: 'data-ret="wide"',
      closeAttr: 'data-ret="icl"',
      metaRows: meta,
      bannerHtml: bannerHtml,
      tabs: tabs,
      activeTab: s.dt,
      tabDataPrefix: 'ret',
      tabAction: 'dt',
      panelId: 'ret-dpanel',
      footHtml: foot,
    });
    this.retRenderDetailPanel();
    this.pinPager('ret-pager');
  },

  retToggleWide() {
    const s = this.retState();
    s.wide = !s.wide;
    this.retRenderInspector();
  },

  retBackToList() {
    // 返回列表需重新取数：详情期间可能已改过单据
    this.retCloseInspector().then(() => this.retLoadList());
  },

  retSetDt(k) {
    const s = this.retState();
    s.dt = k;
    this.retRenderInspector();
  },

  retRenderDetailPanel() {
    const s = this.retState();
    const box = document.getElementById('ret-dpanel');
    if (!box) return;
    const d = this._retData;
    if (!d) { box.innerHTML = ''; return; }
    if (s.dt === 'lines') return this.retRenderLinesBody();
    if (s.dt === 'origin') return this.retRenderOriginDoc(d);
    box.innerHTML = this.ibLogsPanel(d.logs || []);
  },

  // 关联原单：采购退货 → 原入库单；领料退库 → 原出库单
  retRenderOriginDoc(d) {
    const box = document.getElementById('ret-dpanel');
    if (!box) return;
    const o = d.origin_doc;
    if (!o) {
      box.innerHTML = `<div class="pu-empty">${this.t(d.no_origin ? 'ret_no_origin_tab_empty' : 'ret_no_origin')}</div>`;
      return;
    }
    const target = d.ledger === 'inbound' ? 'inbound' : 'outbound';
    box.innerHTML = `<div class="rel-list">${this.relatedDocItemHtml({
      target,
      doc: o,
      fromKind: 'returns',
      fromDoc: d.doc_no,
      typeLabel: d.ledger === 'inbound'
        ? this.ibTypeLabel(o.txn_type)
        : (o.txn_type === '领料退库' ? this.t('out_return') : this.t('out_normal')),
      statusBadge: this.retStatusBadge(o.status),
      qty: o.total_qty,
      amount: o.total_amount,
    })}</div>`;
  },

  // --- 明细：与入库一致的手风琴（宽屏时切换为整表） ---
  retRenderLinesBody() {
    const s = this.retState();
    const box = document.getElementById('ret-dpanel');
    const d = this._retData;
    if (!box || !d) return;
    const lines = d.lines || [];
    this.docLinesBind('returns', () => { const s = this.retState(); s.dt = 'lines'; s.wide = true; this.retRenderInspector(); });
    const vp = lines.length > 0 && this.hasField(lines[0], d.ledger === 'inbound' ? 'price' : 'cost_price');
    if (s.wide) {
      const tid = 'returns_detail_lines';
      this._tableRenderers = this._tableRenderers || {};
      this._tableRenderers[tid] = () => this.retRenderLinesBody();
      const returnOut = d.ledger !== 'inbound';
      const cols = [
        { key: 'code', label: this.t('mat_code'), render: l => this.docEsc(l.code) },
        { key: 'material_category', label: this.t('mat_category'), render: l => this.docEsc(l.material_category || '') },
        { key: 'material_name', label: this.t('mat_name'), render: l => this.docEsc(l.material_name || '') },
        { key: 'material_spec', label: this.t('mat_spec'), render: l => this.docEsc(l.material_spec || '') },
        { key: 'material_brand', label: this.t('mat_brand'), render: l => this.docEsc(l.material_brand || '') },
        { key: 'qty', label: this.retQtyLabel(d), align: 'right', render: l => this.qtyWithUnit(Math.abs(Number(l.qty || 0)), l.material_unit) },
      ];
      if (vp) cols.push(
        { key: returnOut ? 'cost_price' : 'price', label: this.t('ledger_price'), align: 'right', render: l => this.fmtMoney(returnOut ? l.cost_price : l.price) },
        { key: returnOut ? 'cost_amount' : 'amount', label: this.t('ledger_amount'), align: 'right', render: l => this.fmtMoney(returnOut ? l.cost_amount : l.amount) }
      );
      cols.push({ key: 'remarks', label: this.t('ibd_remarks'), render: l => this.docEsc(l.remarks || '') });
      // 与入库/出库/采购/盘点一致：展开态明细表可排序、超一页出分页条
      const st = this.detailTableState(tid, lines.length);
      const sorted = this.sortData(lines, st.sortKey, st.sortDir);
      const pageRows = this.paginate(sorted, st.page, st.pageSize);
      const th = cols.map(c => this.sortTh(c.label, c.key, tid, c.align)).join('');
      const body = pageRows.map(l => '<tr>' + cols.map(c => `<td class="${this.colAlignClass(c.align)}">${c.render(l)}</td>`).join('') + '</tr>').join('');
      const pager = sorted.length > st.pageSize ? `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>` : '';
      box.innerHTML = `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${body || this.emptyRow(cols.length, this.t('pu_no_lines'), { pad: 24 })}</tbody></table></div>${pager}`;
      return;
    }
    const f = lines.filter(l => {
      if (s.lq && !this.matchKeywords([l.code, l.material_name, l.material_spec, l.material_brand, l.remarks], s.lq)) return false;
      return true;
    });
    const shown = this.docLinesShown('returns', f.length);

    let html = `<div class="pu-lqtoolbar">
      <input id="ret_lqi" type="search" value="${this.docEsc(s.lq)}" placeholder="${this.t('pu_inline_search_ph')}" aria-label="${this.t('pu_inline_search_ph')}">
    </div>`;
    if (!lines.length) {
      html += d && d.status === 'draft'
        ? `<div class="ib-empty-draft"><b>${this.t('ret_empty_draft_title')}</b><div class="u-muted-sm ib-empty-draft-desc">${this.t('ret_empty_draft_desc')}</div>${this.can('returns', 'manage') ? `<button class="btn btn-primary btn-sm" data-ret="${d.ledger === 'inbound' ? 'edit-in' : 'edit-out'}" data-id="${this.docEsc(d.doc_no)}">${this.t('ret_empty_draft_add')}</button>` : ''}</div>`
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
      const price = d.ledger === 'inbound' ? l.price : l.cost_price;
      const amount = d.ledger === 'inbound' ? l.amount : l.cost_amount;
      return `<li class="pu-line">
        <button type="button" class="pu-line-h" aria-expanded="${ex}" data-ret="ex" data-id="${this.docEsc(String(l.id))}">
          <span class="pu-line-n"><strong>${this.docEsc(l.code)}</strong> ${this.docEsc(l.material_name || '')} <span class="pu-mu">${this.docEsc(l.material_spec || '')}${l.material_brand ? ` · ${this.docEsc(l.material_brand)}` : ''}</span></span>
          <span class="pu-line-q">${this.qtyWithUnit(Math.abs(Number(l.qty || 0)), l.material_unit)}</span>
        </button>
        ${ex ? `<div class="pu-line-d">
          ${vp ? `<div class="pu-mu">${this.t('ledger_price')} ${this.fmtMoney(price)} · ${this.t('ledger_amount')} ${this.fmtMoney(amount)}</div>` : ''}
          ${l.remarks ? `<div>${this.t('pu_remarks')}：${this.docEsc(l.remarks)}</div>` : ''}
        </div>` : ''}
      </li>`;
    }).join('') + '</ul>';
    html += this.docLinesToggleHtml('returns', f.length);
    box.innerHTML = html;
  },

  retLineSearch(v) {
    this.retState().lq = v;
    this.retRenderLinesBody();
    this.focusEnd('ret_lqi');
  },

  retToggleEx(id) {
    const s = this.retState();
    const k = String(id);
    if (s.ex.has(k)) s.ex.delete(k); else s.ex.add(k);
    this.retRenderLinesBody();
  },

  retDocModel(detail) {
    const d = detail || this._retData;
    if (!d) return null;
    // 导出金额列以汇总是否下发 total_amount 为准
    const vp = this.hasField(d.summary || {}, 'total_amount');
    const sum = d.summary || {};
    const cols = [
      { label: this.t('mat_code'), key: 'code' },
      { label: this.t('mat_category'), key: 'material_category' },
      { label: this.t('mat_name'), key: 'material_name' },
      { label: this.t('mat_spec'), key: 'material_spec' },
      { label: this.t('mat_brand'), key: 'material_brand' },
      { label: this.retQtyLabel(d), align: 'right', value: r => this.qtyUnitText(Math.abs(Number(r.qty || 0)), r.material_unit) },
    ];
    if (vp) {
      cols.push({ label: this.t('ledger_price'), align: 'right', value: r => this.fmtMoney(d.ledger === 'inbound' ? r.price : r.cost_price) });
      cols.push({ label: this.t('ledger_amount'), align: 'right', value: r => this.fmtMoney(d.ledger === 'inbound' ? r.amount : r.cost_amount) });
    }
    cols.push({ label: this.t('ibd_remarks'), value: r => r.remarks || '' });

    const meta = [
      [this.t('ret_subtype'), this.retTypeLabel(d)],
      [this.t('ret_date'), this.fmtDocDate(d.date, d.created_at, d.confirmed_at)],
      [this.t(d.sub_type === '零星退货' ? 'ret_source_unit' : 'ret_party'), d.party || ''],
      [this.t('ret_handler'), d.handler || ''],
      [this.t('ret_ref'), d.ref_no || ''],
      [this.t('ret_status'), this.retStatusBadge(d.status).replace(/<[^>]+>/g, '')],
      [this.t('ret_lines'), String((d.lines || []).length)],
      [this.retQtyLabel(d), this.fmtQty(Math.abs(Number(sum.total_qty || 0)))],
    ];
    meta.push([this.t('ibd_remarks'), d.remarks || '']);

    return {
      title: d.doc_no,
      subtitle: this.retTypeLabel(d),
      meta, columns: cols, rows: d.lines || [],
      filename: `${d.doc_no}_${this.today().replace(/-/g, '')}.csv`,
    };
  },

  retPrintDoc() {
    const doc = this.retDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.printDoc(doc);
  },

  retExportDoc() {
    const doc = this.retDocModel();
    if (!doc) { this.toast(this.t('requestFailed'), 'error'); return; }
    this.exportDocCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  async retConfirm(docNo, ledger) {
    if (!this.can('returns', 'post')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    this.confirmDialog(this.t('ret_confirm'), this.t('ret_confirm_ask'), async () => {
      const url = ledger === 'inbound' ? '/api/inbound-docs/' : '/api/outbound-docs/';
      try {
        await this.api(url + encodeURIComponent(docNo) + '/confirm', 'POST');
        this.toast(this.t('ret_confirmed'));
        this.clearFormDirty();
        await this.retLoadList();
        await this.retSelectDoc(docNo, true);
      } catch (e) {
        this.toast(e.message || this.t('ret_confirm_failed'), 'error');
      }
    }, null, 'primary');
  },

  async retDelete(docNo, ledger) {
    if (!this.can('returns', 'delete')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    const base = ledger === 'inbound' ? '/api/inbound-docs/' : '/api/outbound-docs/';
    const title = this.t('delete_doc_title', { type: '退货单', no: this.docEsc(docNo) });

    // 先拿行数（构造弹窗时需要），doDelete 里再拿一次快照
    let lineCount = null;
    try { const r = await this.api(base + encodeURIComponent(docNo)); lineCount = (r && r.lines) ? r.lines.length : 0; } catch (_) {}
    const detailText = (lineCount != null) ? this.t('delete_detail_count', { n: lineCount }) : this.t('delete_no_detail');

    const doDelete = async () => {
      let snap = null;
      try { snap = await this.api(base + encodeURIComponent(docNo)); } catch (_) { snap = null; }
      await this.api(base + encodeURIComponent(docNo), 'DELETE');
      await this.retLoadList();
      await this.retCloseInspector();
      // 撤销重建：按账本路由到对应 API
      return async () => {
        if (!snap) { await this.retLoadList(); return; }
        if (ledger === 'inbound') {
          await this.api('/api/inbound-docs', 'POST', {
            doc_no: snap.doc_no, date: snap.date, txn_type: snap.txn_type,
            supplier: snap.supplier || '', handler: snap.handler || '',
            po_no: snap.po_no || '', contract_no: snap.contract_no || '', remarks: snap.remarks || '',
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
        } else {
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
        await this.retLoadList();
      };
    };
    this.puConfirmDelete(title, detailText, doDelete, this.t('deleted'));
  },

  // 更正入口：按账本路由到入库/出库更正流程
  retStartCorrection(docNo, ledger) {
    return ledger === 'inbound' ? this.startInboundCorrection(docNo) : this.startOutboundCorrection(docNo);
  },
});
