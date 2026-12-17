/**
 * 库存视图 —— 查询中心（四个板块：库存查询 / 单据查询 / 领用人查询 / 库存分析）
 * 物料详情是「库存查询」右侧的页签卡片（基本信息 / 库存流水），展开为原地放大，不是独立页面。
 * 四个板块共用 query 权限；页签右侧的全局搜索跨库存 / 单据 / 领用人，结果就地展开（不浮层）。
 */
// 流水业务类型展示口径：列表徽标与打印共用，避免两处映射漂移
const FLOW_BIZ_LABELS = {
  '采购入库': ['↑', 'in_purchase'],
  '零星入库': ['↑', 'in_other'],
  '采购退货': ['↓', 'in_return'],
  '零星退货': ['↓', 'in_misc_return'],
  '正常出库': ['↓', 'out_normal'],
  '领料退库': ['↑', 'out_return'],
  '盘盈': ['+', 'ledger_adj_gain'],
  '盘亏': ['−', 'ledger_adj_loss'],
  '其它': ['', 'ledger_adj_other'],
  '期初结存': ['', 'ledger_opening_flow'],
};

Object.assign(App, {
  // ========== 查询中心：四个板块骨架 ==========
  qBoards() {
    return [
      ['stock', 'q_tab_stock', 'grid'],
      ['docs', 'q_tab_docs', 'list'],
      ['receivers', 'q_tab_receivers', 'users'],
      ['analysis', 'q_tab_analysis', 'chart'],
    ];
  },

  async renderQuery() {
    // 路由导航：固定落到默认「库存查询」；非导航重渲染（切语言/主题）保留当前板块
    const board = this.qNav ? 'stock' : (this.qBoard || 'stock');
    this.qNav = false;
    // 深链带物料编码：进入该物料的展开态详情卡（列表仍在，不整页替换）；语言/主题切换不打断
    if (this.qPendingCode !== undefined) {
      const code = this.qPendingCode || '';
      this.qPendingCode = undefined;
      if (code) this._qCardPending = { code, expanded: true };
    }
    this.qBoard = board;
    this.setMain(this.pageWrap(this.icon('search', 'icon--title') + ' ' + this.t('q_title'), this.t('q_desc'), '', `<div id="q-root" class="data-page">
      <div class="data-toolbar q-global-bar">
        <nav id="q-tabs" class="pu-viewtabs" role="tablist" aria-label="${this.t('q_title')}"></nav>
        <div class="q-gsearch"><div class="pu-search">
          ${this.icon('search')}
          <span class="q-gsearch-scope">${this.t('q_search_scope')}</span>
          <input id="q_global" autocomplete="off" placeholder="${this.t('q_search_ph')}" aria-label="${this.t('q_search_ph')}" data-q-focus="qSearchFocus" data-q-blur="qSearchBlur" data-q-input="qSearchInput" data-q-keydown="qSearchKey">
          <button type="button" class="q-gsearch-clear" id="q_global_clear" title="${this.t('pu_clear_filter')}" aria-label="${this.t('pu_clear_filter')}" data-q-act="qClearGlobalSearch">${this.icon('close')}</button>
        </div>
        <!-- 候选结果做浮层：挂在此容器内，position:absolute 相对 .q-gsearch 定位，不占文档流 -->
        <div id="q-search-panel" class="q-search-panel" hidden></div>
        </div>
      </div>
      <div id="q-panel"></div>
    </div>`));
    document.querySelector('.page-body')?.classList.add('pu-page-body');
    this.qRenderTabs();
    // ===== 事件委托（query-center 统一入口：把分散的 inline onclick/onchange/... 换成 data-q-act 属性） =====
    this.qDelegInit();
    // 与入库/出库详情一致：document 捕获阶段监听，点击卡片以外区域逐层收起（三个板块共用，只绑定一次）
    if (!this._qOutBound) {
      this._qOutBound = true;
      document.addEventListener('click', e => this.qCardOutsideClick(e), true);
      // 全局搜索浮层：点搜索框与浮层以外区域即收起（浮层不占文档流，需监听 document）
      document.addEventListener('click', e => {
        if (this.currentPage !== 'query') return;
        if (e.target.closest('.q-gsearch')) return;
        this.qSearchPanelClose();
      }, true);
      // 批量条按钮：勾选单据后导出/打印所选
      document.addEventListener('click', e => {
        if (this.currentPage !== 'query') return;
        const qs = e.target.closest('[data-qstock]');
        if (qs) { e.preventDefault(); this.qStockBatchAction(qs.dataset.qstock); return; }
        const qr = e.target.closest('[data-qrcv]');
        if (qr) { e.preventDefault(); this.qRcvBatchAction(qr.dataset.qrcv); return; }
        const act = e.target.closest('[data-q]');
        if (!act) return;
        e.preventDefault();
        this.qBatchAction(act.dataset.q);
      });
    }
    this.qSwitchBoard(board);
    // 与入库/出库/采购/盘点一致：窗口尺寸变化后重新判断分页条是否需要吸底
    if (!this._qResizeBound) {
      this._qResizeBound = true;
      window.addEventListener('resize', () => {
        if (this.currentPage !== 'query') return;
        ['q_stock_pager', 'q_docs_pager', 'q_rcv_pager'].forEach(id => this.pinPager(id));
        // 固定定位的候选浮层随窗口尺寸变化重新测量定位
        const panel = document.getElementById('q-search-panel');
        if (panel && !panel.hidden) this.qSearchPosition();
      });
    }
  },

  qRenderTabs() {
    const nav = document.getElementById('q-tabs');
    if (!nav) return;
    const active = this.qBoard || 'stock';
    nav.innerHTML = this.qBoards().map(b => `<button type="button" class="pu-viewtab" role="tab" data-board="${b[0]}" aria-selected="${b[0] === active}" data-q-act="qSwitchBoard" data-q-p1="${b[0]}"><span class="icon">${this.icon(b[2])}</span>${this.t(b[1])}</button>`).join('');
  },

  // ===== query-center 事件委托（单入口：#q-root 下所有 handler 走 data-q-act 分发） =====
  // 为什么：07-stock.js 曾有 67 处 inline onclick/onchange/...，重复绑定 CSP 风险 + 每行渲染都要拼字符串
  // 统一换成 data-q-act="methodName" + 静态参数 data-q-p1/p2/p3；delegate 再根据 handler 签名补齐 checked/value/dataset/event/element
  //
  // ⚠️ SPA 页面切换时 #q-root 会被销毁重建——闭包缓存 root 引用 + _qDelegBound 守卫
  //    会导致新 root 节点没有监听器。守卫改为检查 root 是否是"同一个 DOM 节点"，
  //    每次 showQueryCenter 重建 root 后自动重新绑定。
  qDelegInit() {
    const root = document.getElementById('q-root');
    if (!root) return;
    // 同一个 root 节点已绑过就跳；DOM 被销毁重建后 root !== _qDelegRoot，重新绑
    if (this._qDelegBound && this._qDelegRoot === root) return;
    // 同一页面内（root 未变）重复调用时不要累积绑定：先清旧绑（_qDelegBound 但 root 相同已在上一行 return）
    // 切页后旧 root 被销毁会自动解绑，新 root 直接绑即可
    this._qDelegBound = true;
    this._qDelegRoot = root;
    const bind = (kind) => root.addEventListener(kind, (ev) => this._qDelegDispatch(kind, ev), false);
    bind('click'); bind('change'); bind('input'); bind('keydown'); bind('focus'); bind('blur');
  },

  // 各 handler 签名不同：delegate 根据 act 名称路由，保证原签名不动
  _qDelegDispatch(kind, ev) {
    const actAttr = 'q' + kind.charAt(0).toUpperCase() + kind.slice(1); // e.g. 'qFocus', 'qChange'
    // 向上遍历：只把「我们自己的委托属性」作为事件边界。
    // ⚠️ 不能用 startsWith('q') —— 会误吞旧委托 data-q / data-qstock / data-qrcv（document 层监听，不是 #q-root 层）
    //    那些旧属性继续由 document 捕获处理（批量条的 data-q / data-qstock / data-qrcv 按钮）
    const EVENT_ATTRS = ['qClick','qChange','qInput','qFocus','qBlur','qKeydown'];
    let el = ev.target;
    while (el && el !== document) {
      if (el.dataset.qAct) break;
      if (EVENT_ATTRS.some(a => el.dataset[a] != null)) break;
      el = el.parentElement;
    }
    if (!el) return;
    // 按事件类型优先取专用属性（data-q-focus / data-q-input / ...），回退到通用 data-q-act
    const act = el.dataset[actAttr] || el.dataset.qAct;
    if (!act) {
      // 元素是事件边界（有 data-q-act 或 data-q-click/change/input/...）但没有当前事件类型的 handler
      // → 阻止冒泡：防止 checkbox click 触发到父 tr 的 row click handler
      ev.stopPropagation();
      return;
    }
    // HTML 属性名是 data-q-p1/p2/p3，dataset 驼峰化后是 qP1/qP2/qP3（不是 p1/p2/p3）
    const p = ['qP1','qP2','qP3'].map(k => el.dataset[k]).filter(v => v != null);
    const fn = this[act];
    if (typeof fn !== 'function') return;

    // —— 签名分类分发 ——
    // 1. checked 来自 el.checked（批次全选 / 单行勾选）
    if (act === 'qStockPickToggle') {
      const code = el.dataset.qstockPick || p[0] || '';
      fn.call(this, code, !!el.checked);
      return;
    }
    if (act === 'qStockPickAll' || act === 'qPickAll' || act === 'qRcvPickAll') {
      fn.call(this, !!el.checked);
      return;
    }
    if (act === 'qPickToggle') {
      const no = el.dataset.qPick || p[0] || '';
      fn.call(this, no, !!el.checked);
      return;
    }
    if (act === 'qRcvPickToggle') {
      const rc = el.dataset.qrcvPick || p[0] || '';
      fn.call(this, rc, !!el.checked);
      return;
    }

    // 2. value 来自 el.value（筛选 select / number input / inline search input）
    if (act === 'qAnStDays' || act === 'qAnStCustom' || act === 'qAnAbcRange' || act === 'qAnAbcClass' || act === 'qAnTurnRange' || act === 'qDocLinesQuery') {
      fn.call(this, el.value);
      return;
    }

    // 3. event 对象本身（keydown 里要读 key）
    if (act === 'qSearchKey') {
      fn.call(this, ev);
      return;
    }

    // 4. 元素本身（qSearchGo 需要 .dataset.kind/key/source；qAccToggle 是按钮 .parentNode.querySelector('.pu-line-d')）
    if (act === 'qSearchGo' || act === 'qAccToggle') {
      fn.call(this, el);
      return;
    }

    // 5. 单据打开带 source 对象（两个静态 data 属性 → 组装成 {source:...}）
    if (act === 'qCardDocOpen') {
      const no = p[0] || el.dataset.docno || '';
      const src = p[1] || el.dataset.src || el.dataset.source || '';
      fn.call(this, no, src ? { source: src } : {});
      return;
    }
    if (act === 'qDocsCardOpen') {
      fn.call(this, p[0] || '', p[1] || el.dataset.source || '');
      return;
    }

    // 6. 默认：位置参数（qSwitchBoard('stock'), qAlertOpen(code), qInsViewAll('stock','flow'), ...）
    fn.call(this, ...p);
  },

  // 按需渲染：切换板块才装配该板块内容，避免首次加载把四个板块一起拉起来
  qSwitchBoard(key) {
    if (!this.qBoards().some(b => b[0] === key)) key = 'stock';
    this.qBoard = key;
    // 切换板块：清掉三个板块的主卡/单据卡状态，避免上一板块的卡片残留
    this._qCard = null;
    this._qCardData = null;
    this._qCardRows = [];
    this._qDocsCard = null;
    this._qDocsCardData = null;
    this._qDocsCardRows = [];
    this._qRcvCard = null;
    this._qRcvCardData = null;
    this._qDocData = null;
    this._qDocSrc = '';
    // 切换板块时丢弃上一板块的勾选（目前只有单据查询有批量条）
    this.batchPicksClear('q');
    // 离开库存查询时 hash 不再保留 ?code=
    if (key !== 'stock') {
      this._qCardPending = null;
      if (location.hash.indexOf('?code=') >= 0) history.replaceState(null, '', '#query');
    }
    document.querySelectorAll('#q-tabs .pu-viewtab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.board === key)));
    const panel = document.getElementById('q-panel');
    if (!panel) return;
    if (key === 'docs') { this.qBoardDocs(panel); return; }
    if (key === 'receivers') { this.qBoardReceivers(panel); return; }
    if (key === 'analysis') { this.qBoardAnalysis(panel); return; }
    this.qBoardStock(panel);
  },

  // ========== 板块 1：库存查询（列表 + 右侧物料详情卡） ==========

  qBoardStock(panel) {
    panel.innerHTML = `<div id="q-stock">
      <div class="pu-toolbar">
        <div class="pu-filter-inner">
          <div class="pu-search">${this.icon('search')}<input id="q_keyword" placeholder="${this.t('quick_filter_ph')}" data-q-input="qStockFilter"></div>
          <div class="pu-daterange"><label class="u-nowrap">${this.t('stock_category')}</label><select id="q_category" data-q-change="qStockFilter" class="u-select-transparent pu-select-w132"><option value="">${this.t('stock_all')}</option>${this.params.categories.map(c => `<option value="${this.docEsc(c.name)}">${this.docEsc(c.name)}</option>`).join('')}</select></div>
          <div class="pu-daterange"><label class="u-nowrap">${this.t('stock_status')}</label><select id="q_status" data-q-change="qStockFilter" class="u-select-transparent pu-select-w96"><option value="">${this.t('stock_all')}</option><option value="正常">${this.t('st_normal')}</option><option value="补货">${this.t('st_restock')}</option><option value="缺货">${this.t('st_out')}</option></select></div>
          <span class="pu-filter-actions">
            <button type="button" class="btn btn-outline btn-sm" data-q-act="qStockReset" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
          </span>
        </div>
        <div class="pu-head-actions">
          ${this.qScopeControlHtml('stock')}
          <button class="btn btn-outline" data-q-act="qStockExport">${this.t('doc_export')}</button>
          <button class="btn btn-outline" data-q-act="qStockPrint">${this.t('doc_print')}</button>
        </div>
      </div>
      <div class="pu-kpis" id="q_stock_kpis"></div>
      <div id="qstock-batch" class="pu-batch" hidden></div>
      <div class="pu-split q-ins-split" id="q_stock_split">
        <section class="pu-list u-min-w-0">
          <div class="data-scroll" id="q_stock_scroll"></div>
          <div class="pu-pager" id="q_stock_pager"></div>
        </section>
        <aside class="pu-insp q-ins-insp q-ins-main" id="q_stock_insp" hidden aria-label="${this.t('q_card_info')}"></aside>
        <aside class="pu-insp q-ins-insp q-ins-doc" id="q_doc_insp" hidden aria-label="${this.t('q_doc_head')}"></aside>
      </div>
    </div>`;
    this._tableRenderers = this._tableRenderers || {};
    // 翻页/排序/每页条数都重新向服务端取数（onSort/onPage/onPageSize 通过此回调触发）
    this._tableRenderers['stock'] = () => this.qLoadStock();
    // 库存分析预警行：切到库存查询后按编码过滤并打开详情卡
    if (this._qAlertCode) {
      const code = this._qAlertCode;
      this._qAlertCode = null;
      this._qCardPending = { code, expanded: false };
      const kw = document.getElementById('q_keyword');
      if (kw) kw.value = code;
    }
    // 库存汇总每次进入板块都强制重取，避免命中会话级旧快照；进入板块回到第一页
    this.getTableState('stock').page = 1;
    this.qLoadStock();
  },

  // 筛选变化时回到第一页并重新向服务端取数（防抖，避免连续输入打满请求）
  qStockFilter() {
    this.getTableState('stock').page = 1;
    clearTimeout(this._stockTimer);
    this._stockTimer = setTimeout(() => this.qLoadStock(), 220);
  },

  // 重置库存查询筛选
  qStockReset() {
    ['q_keyword', 'q_category', 'q_status'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    this.qStockFilter();
  },

  // 库存请求参数：筛选/排序/分页全部下推服务端；paged=false 时打印/导出取全量裸数组
  qStockParams(paged) {
    const st = this.getTableState('stock');
    const p = new URLSearchParams();
    if (paged) {
      p.set('page', String(st.page));
      p.set('pageSize', String(st.pageSize));
      if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    }
    const kw = (document.getElementById('q_keyword')?.value || '').trim();
    const cat = document.getElementById('q_category')?.value || '';
    const stat = document.getElementById('q_status')?.value || '';
    if (kw) p.set('keyword', kw);
    if (cat) p.set('category', cat);
    if (stat) p.set('status', stat);
    return p;
  },

  async qLoadStock() {
    const scroll = document.getElementById('q_stock_scroll');
    if (scroll) scroll.innerHTML = `${this.emptyState(this.t('q_loading'))}`;
    const seq = (this._stockSeq || 0) + 1;
    this._stockSeq = seq;
    try {
      const d = await this.api('/api/stock-summary?' + this.qStockParams(true).toString());
      if (seq !== this._stockSeq) return;
      this._stockData = d.rows || [];
      this._stockTotal = d.total == null ? this._stockData.length : Number(d.total);
      this._stockSummary = d.summary || null;
      this._stockVp = d.price_visible != null ? !!d.price_visible
        : (this._stockData.length ? ('stock_value' in this._stockData[0]) : false);
      if (this._stockData.length) this._qPriceOn = this._stockVp;
      // 翻页/换筛选后清空勾选：避免「看不见的选中」被批量打印误伤
      this.batchPicksClear('qstock');
      this.qStockTable();
    } catch (e) {
      if (seq !== this._stockSeq) return;
      if (scroll) scroll.innerHTML = this.emptyState(this.docEsc(e.message));
    }
  },

  // 打印/导出用：当前筛选的全量行（不带 pageSize，服务端仍返回裸数组）
  async qStockAllRows() {
    const d = await this.api('/api/stock-summary?' + this.qStockParams(false).toString());
    return Array.isArray(d) ? d : (d.rows || []);
  },

  // 列表渲染用的当前页数据：服务端已筛选/排序，前端不再本地过滤与切片
  qStockRows() {
    const data = this._stockData || [];
    const sum = this._stockSummary || {};
    return {
      st: this.getTableState('stock'),
      sorted: data,
      vp: !!this._stockVp,
      totalValue: Number(sum.total_value || 0),
      alerts: Number(sum.alerts || 0),
      total: this._stockTotal == null ? data.length : this._stockTotal,
      keywords: (document.getElementById('q_keyword')?.value || '').trim(),
      category: document.getElementById('q_category')?.value || '',
      status: document.getElementById('q_status')?.value || '',
    };
  },

  // 列表导出/打印共用：筛选条件 + 导出行数
  qExportMeta(pairs, total) {
    const meta = (pairs || []).filter(p => p && p[1] !== '' && p[1] != null);
    if (!meta.length) meta.push([this.t('q_export_filters'), this.t('stock_all')]);
    meta.push([this.t('q_export_rows'), String(total)]);
    return meta;
  },

  // 报表范围控件：全部 / 当前页 / 自定义条目区间。库存查询与单据查询共用，打印/导出同口径。
  qScopeControlHtml(prefix) {
    const sid = `q_${prefix}_scope`, box = `q_${prefix}_custom`;
    const fid = `q_${prefix}_from`, tid = `q_${prefix}_to`;
    // 数字框统一走 pages.css .q-scope-num（查询中心工具栏工具类）
    const ipt = 'class="q-scope-num"';
    return `<label class="u-label-inline-gap6" for="${sid}">${this.t('q_print_scope')}</label>
      <select class="u-select-transparent pu-select-w78" id="${sid}" data-q-change="qScopeToggle" data-q-p1="${prefix}">
        <option value="all">${this.t('stock_all')}</option>
        <option value="page">${this.t('q_scope_page')}</option>
        <option value="custom">${this.t('q_scope_custom')}</option>
      </select>
      <span id="${box}" style="display:none" class="u-nowrap q-scope-box">
        <input type="number" min="1" step="1" id="${fid}" aria-label="${this.t('q_scope_from')}" ${ipt}>
        <span>–</span>
        <input type="number" min="1" step="1" id="${tid}" aria-label="${this.t('q_scope_to')}" ${ipt}>
        ${this.t('q_scope_items')}
      </span>`;
  },

  qScopeToggle(prefix) {
    const box = document.getElementById(`q_${prefix}_custom`);
    const mode = document.getElementById(`q_${prefix}_scope`)?.value || 'all';
    if (box) box.style.display = mode === 'custom' ? 'inline-flex' : 'none';
  },

  // 按范围裁剪行；pageRows 是当前屏幕页（已经取回），自定义区间按全量结果的下标切
  qResolveScope(prefix, board, allRows, pageRows) {
    const rows = allRows || [];
    const total = rows.length;
    const mode = document.getElementById(`q_${prefix}_scope`)?.value || 'all';
    if (mode === 'page') {
      const n = (pageRows || []).length;
      return { rows: (pageRows || []).slice(), label: this.t('q_scope_label_page', { p: this.getTableState(board).page, n }) };
    }
    if (mode === 'custom') {
      const from = parseInt(document.getElementById(`q_${prefix}_from`)?.value, 10);
      const to = parseInt(document.getElementById(`q_${prefix}_to`)?.value, 10);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from || from > total) {
        throw new Error(this.t('q_scope_invalid', { n: total }));
      }
      const end = Math.min(to, total);
      return { rows: rows.slice(from - 1, end), label: this.t('q_scope_label_custom', { from, to: end, n: total }) };
    }
    return { rows, label: this.t('q_scope_label_all', { n: total }) };
  },

  // 浏览器打印需要把全部行写进打印文档，超阈值直接拦截并给出替代路径
  qScopeGuard(doc) {
    const max = 2000;
    if (doc && doc.rows.length > max) {
      this.toast(this.t('q_scope_too_many', { n: doc.rows.length, max }), 'error');
      return false;
    }
    return !!doc;
  },

  // 导出 CSV 前补导出时间（打印页头已有打印时间，不重复）
  qListCsv(doc) {
    const ts = this.fmtDateTime(new Date().toISOString());
    const d = Object.assign({}, doc, { meta: (doc.meta || []).concat([[this.t('q_export_time'), ts]]) });
    this.exportDocCsv(d);
  },

  async qStockDoc() {
    const all = await this.qStockAllRows();
    const vp = all.length ? ('stock_value' in all[0]) : !!this._stockVp;
    const { keywords, category, status } = this.qStockRows();
    const scope = this.qResolveScope('stock', 'stock', all, this._stockData || []);
    const rows = scope.rows;
    const meta = this.qExportMeta([
      [this.t('q_print_scope'), scope.label],
      [this.t('q_keyword'), keywords],
      [this.t('stock_category'), category],
      [this.t('stock_status'), this.qStockStatusText(status)]
    ], rows.length);
    const cols = [
      { key: 'code', label: this.t('mat_code') },
      { key: 'name', label: this.t('mat_name') },
      { key: 'spec', label: this.t('mat_spec') },
      { key: 'category', label: this.t('mat_category') },
      { key: 'brand', label: this.t('mat_brand') },
      { key: 'unit', label: this.t('mat_unit') },
      { key: 'on_hand', label: this.t('stock_on_hand'), align: 'right' },
      { key: 'min_stock', label: this.t('stock_min'), align: 'right' },
      { key: 'stock_status', label: this.t('mat_status'), value: r => this.qStockStatusText(r.stock_status) }
    ];
    if (vp) cols.push({ key: 'stock_value', label: this.t('stock_value'), align: 'right', value: r => this.fmtMoney(r.stock_value) });
    return {
      title: this.t('q_tab_stock'),
      meta,
      columns: cols,
      rows,
      filename: `${this.t('q_tab_stock')}_${this.today().replace(/-/g, '')}.csv`
    };
  },

  qStockStatusText(s) {
    if (!s) return '';
    const map = { '正常': 'st_normal', '补货': 'st_restock', '缺货': 'st_out' };
    return this.t(map[s] || s);
  },

  async qStockExport() {
    let doc;
    try { doc = await this.qStockDoc(); } catch (e) { this.toast(e.message, 'error'); return; }
    this.qListCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  async qStockPrint() {
    let doc;
    try { doc = await this.qStockDoc(); } catch (e) { this.toast(e.message, 'error'); return; }
    if (this.qScopeGuard(doc)) this.printDoc(doc);
  },

  // ========== 库存查询：批量勾选（打印/导出所选物料的台账明细） ==========
  qStockPicks() { return this.batchPicks('qstock'); },
  qStockPickRows() {
    const p = this.qStockPicks();
    return (this._stockData || []).filter(m => p.has(String(m.code)));
  },
  qStockPickToggle(code, on) {
    const p = this.qStockPicks();
    if (on) p.add(String(code)); else p.delete(String(code));
    this.qStockTable();
  },
  qStockPickAll(on) {
    const p = this.qStockPicks();
    (this._stockData || []).forEach(m => { if (on) p.add(String(m.code)); else p.delete(String(m.code)); });
    this.qStockTable();
  },
  qStockBatchRender() {
    this.batchRender('qstock', this.qStockPicks().size, [
      { act: 'batch-export', label: this.t('pu_batch_export') },
      { act: 'batch-print', label: this.t('pu_batch_print') },
    ]);
  },
  // 勾选物料逐张拉台账流水，组成「一物料一份」的打印文档（与详情卡打印同列口径）
  async qStockBatchDocs() {
    const rows = this.qStockPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return []; }
    const docs = [];
    for (const m of rows) {
      let d = null;
      try { d = await this.api('/api/ledger/' + encodeURIComponent(m.code) + '?page=1&pageSize=5000'); }
      catch (e) { this.toast(`${m.code}: ${e.message}`, 'error'); continue; }
      const vp = !!(d && d.vp);
      const cols = [
        { key: 'date', label: this.t('q_col_time'), value: r => this.ledgerDateCell(r) },
        { key: 'doc_no', label: this.t('ledger_doc') },
        { key: 'business_type', label: this.t('q_col_biz'), value: r => this.qFlowBizText(r) },
        { key: 'qty', label: this.t('q_qty'), align: 'right', value: r => this.qFlowQtyText(r) },
      ];
      if (vp) cols.push(
        { key: 'price', label: this.t('q_col_price'), align: 'right', value: r => r.price ? this.fmtMoney(r.price) : '' },
        { key: 'amount', label: this.t('ledger_amount'), align: 'right', value: r => r.amount ? this.fmtMoney(r.amount) : '' }
      );
      cols.push(
        { key: 'balance', label: this.t('q_col_balance'), align: 'right', value: r => r.balance == null ? '' : r.balance },
        { key: 'status', label: this.t('ledger_status'), align: 'center', value: r => r.voided ? this.t('ledger_voided') : this.t('ledger_active') },
        { key: 'party', label: this.t('ledger_party'), value: r => r.party || '' },
        { key: 'handler', label: this.t('in_handler'), value: r => r.handler || '' }
      );
      docs.push({
        title: this.t('q_tab_flow'),
        subtitle: [m.name || '', m.code, m.spec || ''].filter(Boolean).join(' · '),
        meta: [
          [this.t('mat_code'), m.code],
          [this.t('mat_name'), m.name || ''],
          [this.t('mat_spec'), m.spec || ''],
          [this.t('mat_unit'), m.unit || ''],
          [this.t('stock_on_hand'), m.on_hand == null ? '' : m.on_hand],
          [this.t('q_export_rows'), String((d && d.rows ? d.rows : []).length)],
        ],
        columns: cols,
        rows: (d && d.rows) || [],
        landscape: cols.length > 8,
        filename: `${this.t('q_tab_flow')}_${m.code}_${this.today().replace(/-/g, '')}.csv`,
      });
    }
    return docs;
  },
  async qStockBatchAction(name) {
    if (name === 'batch-clear') {
      this.batchPicksClear('qstock');
      this.qStockTable();
      return;
    }
    const docs = await this.qStockBatchDocs();
    if (!docs.length) return;
    if (name === 'batch-export') {
      // 多物料合并成一张 CSV：首列补物料标识，避免多次下载被浏览器拦截
      const rows = [];
      docs.forEach(doc => (doc.rows || []).forEach(r => rows.push(Object.assign({}, r, { __mat: doc.subtitle }))));
      const doc = {
        title: this.t('q_tab_flow'),
        meta: [[this.t('q_print_scope'), this.t('pu_batch_selected', { n: docs.length })]],
        columns: [{ key: '__mat', label: this.t('q_batch_material') }].concat(docs[0].columns),
        rows,
        filename: `${this.t('q_tab_flow')}_${this.today().replace(/-/g, '')}.csv`,
      };
      this.qListCsv(doc);
      this.toast(this.t('doc_export_done', { name: doc.filename }));
    } else if (name === 'batch-print') {
      this.printDocs(docs);
    }
  },

  qStockTable() {
    const data = this._stockData;
    if (!data) {
      // 数据未就绪时给出明确占位，避免翻页/切页时静默无响应
      const scroll = document.getElementById('q_stock_scroll');
      if (scroll && !scroll.innerHTML.trim()) {
        scroll.innerHTML = `${this.emptyState(this.t('q_loading'))}`;
      }
      return;
    }
    const tid = 'stock';
    const { sorted, vp, totalValue, alerts, total } = this.qStockRows();
    const pageData = sorted;
    // 勾选：按物料编码记住所选行，翻页/换筛选/切板块时清空（避免看不见的选中被误打印）
    const picks = this.qStockPicks();
    const allOn = pageData.length > 0 && pageData.every(m => picks.has(String(m.code)));
    const pickTh = `<th class="pu-batch-col"><input type="checkbox" data-qstock-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''} data-q-change="qStockPickAll"></th>`;
    const headers = [
      ['code', this.t('mat_code')], ['name', this.t('mat_name')], ['spec', this.t('mat_spec')],
      ['category', this.t('mat_category')], ['brand', this.t('mat_brand')], ['unit', this.t('mat_unit')],
      ['on_hand', this.t('stock_on_hand'), true], ['min_stock', this.t('stock_min'), true],
      ['stock_status', this.t('mat_status'), 'center']
    ];
    let thHtml = headers.map(h => {
      const th = this.sortTh(h[1], h[0], tid, h[2]);
      if (h[0] === 'on_hand') return th.replace('class="', 'class="q-live-col ');
      if (h[0] === 'brand') return th.replace('class="', 'class="q-static-col ');
      return th;
    }).join('');
    thHtml = pickTh + thHtml;
    const colCount = headers.length + 1;
    let tbody = '';
    if (pageData.length === 0) { tbody = this.emptyRow(colCount); }
    else {
      const esc = this.docEsc.bind(this);
      tbody = pageData.map(m => {
        const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-qstock-pick="${this.docEsc(m.code)}" aria-label="${this.t('pu_batch_col')}"${picks.has(String(m.code)) ? ' checked' : ''} data-q-change="qStockPickToggle"></td>`;
        return `<tr class="pu-row" data-key="${this.docEsc(m.code)}" data-q-act="qCardOpen" data-q-p1="${this.docEsc(m.code)}">${pickTd}<td class="cell-code">${this.docEsc(m.code)}</td><td class="q-ell" title="${esc(m.name)}">${this.docEsc(m.name)}</td><td class="q-ell" title="${esc(m.spec)}">${this.docEsc(m.spec || '')}</td><td>${this.docEsc(m.category)}</td><td class="q-ell q-static-col" title="${esc(m.brand)}">${this.docEsc(m.brand || '')}</td><td>${this.docEsc(m.unit)}</td><td class="text-right q-live-col"><strong>${this.docEsc(m.on_hand)}</strong></td><td class="text-right">${this.docEsc(m.min_stock)}</td><td class="text-center">${this.statusBadge(m.stock_status)}</td></tr>`;
      }).join('');
    }
    const kpis = [[this.t('stock_types'), total], ...(vp ? [[this.t('stock_total_value'), this.fmtMoney(totalValue)]] : []), [this.t('stock_alerts'), alerts]];
    document.getElementById('q_stock_kpis').innerHTML = kpis.map(k => `<div class="pu-kpi"><small>${k[0]}</small><strong>${k[1]}</strong></div>`).join('');
    // 列宽用像素固定并给表格一个最小宽度：窄屏由 #q_stock_scroll 横向滚动，
    // 不再用百分比列把「编码/名称/规格」压扁串列
    const colW = [34, 96, 220, 160, 96, 104, 56, 80, 80, 84];
    const minW = colW.reduce((s, w) => s + w, 0);
    document.getElementById('q_stock_scroll').innerHTML = `<div class="table-wrap"><table style="table-layout:fixed;min-width:${minW}px"><colgroup>${colW.map(w => `<col style="width:${w}px">`).join('')}</colgroup><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    document.getElementById('q_stock_pager').innerHTML = this.puPagerHtml(tid, total);
    this.pinPager('q_stock_pager');
    this.qStockBatchRender();
    this.qInsRemark('stock');
    // 从库存分析预警清单 / 深链进入：列表渲染完再打开详情卡，保证行能高亮
    if (this._qCardPending) {
      const p = this._qCardPending;
      this._qCardPending = null;
      this.qCardOpen(p.code, { expanded: !!p.expanded });
    }
  },

  // 库存分析预警清单 → 库存查询：切板块、按编码过滤并打开右侧详情卡
  qAlertOpen(code) {
    if (!code) return;
    this._qAlertCode = code;
    this.qSwitchBoard('stock');
  },

  // ========== 查询中心：全局搜索（跨库存 / 单据 / 领用人，结果就地分组展示） ==========
  // 只做「入口 + 落点」：查询走 /api/query/search 单次聚合，结果行只带跳转所需的键，
  // 点击后复用各板块原有的筛选与开卡逻辑，不另造一套详情。
  qSearchLimit() { return 5; },

  qSearchFocus() {
    const el = document.getElementById('q_global');
    if (!el || el.value.trim()) return;
    this.qSearchPanelRender({ hint: true });
  },

  // 失焦时收起空态提示；延迟到 click 之后，避免点结果时面板先消失
  qSearchBlur() {
    clearTimeout(this._qSearchBlurTimer);
    this._qSearchBlurTimer = setTimeout(() => {
      const el = document.getElementById('q_global');
      if (!el || !el.value.trim()) this.qSearchPanelClose();
    }, 180);
  },

  qSearchInput() {
    const el = document.getElementById('q_global');
    const kw = (el && el.value || '').trim();
    const clear = document.getElementById('q_global_clear');
    if (clear) clear.classList.toggle('on', !!kw);
    clearTimeout(this._qSearchTimer);
    this._qSearchSeq = (this._qSearchSeq || 0) + 1; // 作废在途请求，避免旧结果覆盖新输入
    if (!kw) { this.qSearchPanelRender({ hint: true }); return; }
    this.qSearchPanelRender({ loading: true });
    this._qSearchTimer = setTimeout(() => this.qSearchRun(kw), 260);
  },

  qClearGlobalSearch() {
    const el = document.getElementById('q_global');
    if (!el) return;
    el.value = '';
    const clear = document.getElementById('q_global_clear');
    if (clear) clear.classList.remove('on');
    clearTimeout(this._qSearchTimer);
    this.qSearchPanelClose();
    el.focus();
  },

  qSearchKey(e) {
    if (e.key === 'Escape') {
      e.target.value = '';
      const clear = document.getElementById('q_global_clear');
      if (clear) clear.classList.remove('on');
      clearTimeout(this._qSearchTimer);
      this._qSearchSeq = (this._qSearchSeq || 0) + 1;
      this.qSearchPanelClose();
      return;
    }
    if (e.key !== 'Enter') return;
    clearTimeout(this._qSearchTimer);
    const kw = (e.target.value || '').trim();
    if (kw) this.qSearchRun(kw);
  },

  async qSearchRun(kw) {
    const panel = document.getElementById('q-search-panel');
    if (!panel || !kw) return;
    this._qSearchSeq = (this._qSearchSeq || 0) + 1;
    const seq = this._qSearchSeq;
    this.qSearchPanelRender({ loading: true });
    try {
      const d = await this.api('/api/query/search?q=' + encodeURIComponent(kw) + '&limit=' + this.qSearchLimit());
      if (seq !== this._qSearchSeq) return;
      this.qSearchPanelRender({ data: d });
    } catch (e) {
      if (seq !== this._qSearchSeq) return;
      const box = document.getElementById('q-search-panel');
      if (box) {
        box.hidden = false;
        box.innerHTML = `<div class="q-search-state">${this.docEsc(e.message)}</div>`;
        this.qSearchPosition();
      }
    }
  },

  qSearchPanelClose() {
    const panel = document.getElementById('q-search-panel');
    if (panel) { panel.hidden = true; panel.innerHTML = ''; }
  },

  qSearchPanelRender(o) {
    o = o || {};
    const panel = document.getElementById('q-search-panel');
    if (!panel) return;
    panel.hidden = false;
    if (o.hint) { panel.innerHTML = `<div class="q-search-state">${this.t('q_search_hint')}</div>`; this.qSearchPosition(); return; }
    if (o.loading) { panel.innerHTML = `<div class="q-search-state">${this.t('q_loading')}</div>`; this.qSearchPosition(); return; }
    const d = o.data || {};
    const g = d.groups || {};
    const mats = g.materials || { total: 0, rows: [] };
    const docs = g.docs || { total: 0, rows: [] };
    const rcvs = g.receivers || { total: 0, rows: [] };
    if (!mats.total && !docs.total && !rcvs.total) {
      panel.innerHTML = `<div class="q-search-state">${this.t('q_search_none')}</div>`;
      this.qSearchPosition();
      return;
    }
    const esc = this.docEsc.bind(this);
    const head = (label, group) => `<div class="q-search-ghead">${label}<span class="q-search-count">${this.t('q_search_total', { n: group.total })}${group.total > group.rows.length ? ' · ' + this.t('q_search_top', { n: group.rows.length }) : ''}</span></div>`;
    const item = (kind, key, source, main, meta) => `<div class="q-search-item" data-kind="${kind}" data-key="${esc(key)}"${source ? ` data-source="${esc(source)}"` : ''} data-q-act="qSearchGo"><span class="q-search-main">${main}</span><span class="q-search-meta">${meta}</span></div>`;
    let html = '';
    if (mats.total) {
      html += `<div class="q-search-group">${head(this.t('q_search_group_mat'), mats)}`
        + mats.rows.map(r => item('material', r.code, '',
          `<span class="q-search-code">${esc(r.code)}</span><span class="q-search-sub">${esc(r.name)}${r.spec || r.brand ? ' · ' + [r.spec, r.brand].filter(Boolean).map(esc).join(' · ') : ''}</span>`,
          `${r.on_hand}${r.unit ? ' ' + esc(r.unit) : ''}`)).join('')
        + '</div>';
    }
    if (docs.total) {
      html += `<div class="q-search-group">${head(this.t('q_search_group_doc'), docs)}`
        + docs.rows.map(r => item('doc', r.doc_no, r.source,
          `<span class="q-search-code">${esc(r.doc_no)}</span>${this.qDocTypeBadge(r.doc_type)}<span class="q-search-sub">${esc(r.date)}${r.party ? ' · ' + esc(r.party) : ''}</span>`,
          `${this.qDocStatusLabel(r.status)}${r.amount != null ? ' · ' + this.fmtMoney(r.amount) : ''}`)).join('')
        + '</div>';
    }
    if (rcvs.total) {
      html += `<div class="q-search-group">${head(this.t('q_search_group_rcv'), rcvs)}`
        + rcvs.rows.map(r => item('receiver', r.receiver, '',
          `<span class="q-search-code">${esc(r.receiver)}</span>`,
          `${r.doc_count} ${this.t('q_rcv_docs')}${r.last_date ? ' · ' + esc(r.last_date) : ''}`)).join('')
        + '</div>';
    }
    panel.innerHTML = html;
    this.qSearchPosition();
  },

  // 候选浮层定位：与入库明细物料候选框（msPosition）同一套视觉，但左边界钉在搜索框左侧，
  // 不往左扩展覆盖侧边栏、右侧也不顶到屏幕边。宽度按内容自然撑开（离屏探针量自然宽），
  // 上限为「搜索框左边到视口右边 - 边距」，内容再长也只在面板内滚动/省略。
  qSearchPosition() {
    const panel = document.getElementById('q-search-panel');
    const input = document.getElementById('q_global');
    if (!panel || !input || panel.hidden) return;
    const r = input.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const margin = 8;
    // 左边界钉在搜索框左侧（搜索框本身就在数据区内，不会压到侧边栏）
    const left = Math.max(margin, Math.round(r.left));
    // 最大宽度只算「搜索框左边 → 视口右边」，右侧始终留 margin，不撑满屏幕
    const maxW = Math.max(160, vw - left - margin);
    // 离屏探针：max-content 量内容自然宽度；.q-search-probe 下各段不收缩、不省略
    const probe = panel.cloneNode(true);
    probe.classList.add('q-search-probe');
    probe.removeAttribute('hidden');
    document.body.appendChild(probe);
    const chromeDelta = (panel.offsetWidth - panel.clientWidth) - (probe.offsetWidth - probe.clientWidth);
    const natural = Math.ceil(probe.getBoundingClientRect().width) + Math.max(0, chromeDelta);
    probe.remove();
    // 至少与搜索框同宽；按内容自然撑开；封顶到可用宽度，绝不超过视口右边
    const width = Math.min(Math.max(natural, Math.ceil(r.width)), maxW);
    panel.style.width = width + 'px';
    panel.style.left = left + 'px';
    const maxH = Math.min(460, Math.max(160, vh * 0.6));
    panel.style.maxHeight = maxH + 'px';
    let top = r.bottom + 4;
    const h = panel.offsetHeight || 0;
    if (h > vh - r.bottom - 8 && r.top - 8 > vh - r.bottom - 8) top = Math.max(8, r.top - 4 - h);
    panel.style.top = Math.round(top) + 'px';
    panel.style.maxHeight = Math.min(maxH, Math.max(120, vh - top - 8)) + 'px';
  },

  // 点结果：落到对应板块 → 列表按该对象过滤 → 打开详情卡（不跳页、不重建搜索框）
  qSearchGo(el) {
    if (!el) return;
    const kind = el.dataset.kind;
    const key = el.dataset.key;
    const source = el.dataset.source || '';
    if (!key) return;
    this.qSearchPanelClose();
    const input = document.getElementById('q_global');
    if (input) input.blur();
    if (kind === 'material') { this.qAlertOpen(key); return; }
    if (kind === 'doc') { this._qDocsFocus = { docNo: key, source }; this.qSwitchBoard('docs'); return; }
    this._qRcvFocus = key;
    this.qSwitchBoard('receivers');
  },

  // ========== 查询中心共用：右侧详情卡骨架（库存 / 单据 / 领用人三板块共用一套） ==========
  // 每个板块的 .pu-split 都带 q-ins-split，卡片 aside 带 q-ins-insp（主卡 q-ins-main / 单据卡 q-ins-doc）；
  // open/wide/has-doc/doc-wide 与逐级点外关闭都在这一层实现，板块只提供「卡片渲染内容」。
  // 布局样式在 pages.css 的「查询中心样式包」段，静态加载，不再注入 <style>。

  // 板块 → split / 主卡 / 列表容器：三板块共用这一张映射
  qInsIds(board) {
    const map = {
      stock: { split: 'q_stock_split', main: 'q_stock_insp', scroll: 'q_stock_scroll' },
      docs: { split: 'q_docs_split', main: 'q_docs_insp', scroll: 'q_docs_scroll' },
      receivers: { split: 'q_rcv_split', main: 'q_rcv_insp', scroll: 'q_rcv_scroll' },
    };
    return map[board] || map.stock;
  },

  qInsStateKey(board) {
    return { stock: '_qCard', docs: '_qDocsCard', receivers: '_qRcvCard' }[board] || '_qCard';
  },

  // 状态对象：每个板块一份（同一时刻只挂载一张主卡）
  qInsState(board) { return this[this.qInsStateKey(board)] || null; },
  qInsSetState(board, st) { this[this.qInsStateKey(board)] = st; },

  qInsBoard() {
    return (this.qBoard === 'docs' || this.qBoard === 'receivers') ? this.qBoard : 'stock';
  },

  // 移动端详情卡首行左侧的「返回列表」：与业务模块同一位置、同一文案（桌面端 CSS 隐藏）
  // —— 委托改造：调用方传 { act, p1?, p2? } 对象，delegate 走 data-q-act + data-q-p1/p2
  qMbackHtml(opts) {
    const o = opts || {};
    const attrs = [`data-q-act="${o.act || ''}"`];
    if (o.p1 != null) attrs.push(`data-q-p1="${o.p1}"`);
    if (o.p2 != null) attrs.push(`data-q-p2="${o.p2}"`);
    return `<button type="button" class="btn btn-outline btn-sm pu-mback" ${attrs.join(' ')}>← ${this.t('pu_back_list')}</button>`;
  },

  // 查询中心卡片外壳 —— 有意分叉不复用 ui-kit.docInspShell：
  //   查询中心卡片含返回按钮 / 嵌套单据结构，且 head/meta/tabs 骨架与业务详情卡参数形状不同，
  //   强行抽公共层会让参数对象变成超集、反而增加调用负担。保持分叉，注释标明。
  // o: {kicker, title, badge, meta, note, tabs, active, expanded, headExtra, actions}
  qInsShell(board, o) {
    const tabs = (o.tabs || []).map(t => `<button type="button" class="pu-dtab" role="tab" aria-selected="${o.active === t.k}" data-q-act="qInsTab" data-q-p1="${board}" data-q-p2="${t.k}">${t.label}${t.n != null ? ` ${t.n}` : ''}</button>`).join('');
    const acts = o.actions === false ? '' : `<button type="button" class="btn btn-outline btn-sm" aria-pressed="${!!o.expanded}" title="${this.t(o.expanded ? 'pu_collapse' : 'pu_expand')}" data-q-act="qInsExpand" data-q-p1="${board}">${this.icon(o.expanded ? 'restore' : 'maximize', 'icon--tool')}</button>
          <button type="button" class="btn btn-outline btn-sm" title="${this.t('close')}" aria-label="${this.t('close')}" data-q-act="qInsClose" data-q-p1="${board}">${this.icon('close', 'icon--tool')}</button>`;
    return `<div class="pu-insp-head">
        <div>
          ${o.kicker ? `<small>${o.kicker}</small>` : ''}
          <h2>${o.title}</h2>
          ${o.badge ? `<span class="pu-badge">${o.badge}</span>` : ''}
        </div>
        <div>${o.headExtra || ''}${acts}</div>
      </div>
      ${o.meta ? `<dl class="pu-insp-meta">${o.meta}</dl>` : ''}
      ${o.note || ''}
      ${tabs ? `<div class="pu-dtabs" role="tablist">${tabs}</div>` : ''}`;
  },

  qInsTab(board, tab) {
    const st = this.qInsState(board);
    if (!st || st.tab === tab) return;
    st.tab = tab;
    this.qInsResetPage(board);
    this.qInsRender(board);
  },

  // 页签切换 / 查看全部：对应表格回到第 1 页
  qInsResetPage(board) {
    const tids = board === 'docs' ? ['qdocs_lines']
      : (board === 'receivers' ? ['qrcv_docs', 'qrcv_mats'] : ['qcard']);
    tids.forEach(t => { this.getTableState(t).page = 1; });
  },

  // 页签底部「查看全部」= 就地展开并定位到该页签（列表 DOM 不动）
  qInsViewAll(board, tab) {
    const st = this.qInsState(board);
    if (!st) return;
    st.tab = tab;
    st.expanded = true;
    this.qInsResetPage(board);
    document.getElementById(this.qInsIds(board).split)?.classList.add('wide');
    this.qInsRender(board);
  },

  // 展开 / 收起：卡片原地放大，列表 DOM 不重建（筛选、页码、滚动位置不丢）
  qInsExpand(board) {
    const st = this.qInsState(board);
    if (!st) return;
    st.expanded = !st.expanded;
    const split = document.getElementById(this.qInsIds(board).split);
    if (split) {
      split.classList.toggle('wide', st.expanded);
      if (!st.expanded) this.qCardDocClose();
    }
    this.qInsRender(board);
  },

  // 打开主卡：只切布局类 + 行高亮，列表 DOM 不动
  qInsOpenDom(board, st) {
    const ids = this.qInsIds(board);
    const main = document.getElementById(ids.main);
    const split = document.getElementById(ids.split);
    if (!main || !split) return false;
    this.qInsSetState(board, st);
    main.hidden = false;
    split.classList.add('open');
    split.classList.toggle('wide', !!st.expanded);
    split.classList.remove('has-doc', 'doc-wide');
    this.qInsDocClear();
    this.qInsMark(board, st.key);
    return true;
  },

  // 关闭主卡：三板块统一入口（清状态 / 行高亮 / hash 深链）
  qInsClose(board) {
    const ids = this.qInsIds(board);
    const main = document.getElementById(ids.main);
    const split = document.getElementById(ids.split);
    if (main) { main.hidden = true; main.innerHTML = ''; }
    this.qInsDocClear();
    if (split) split.classList.remove('open', 'wide', 'has-doc', 'doc-wide');
    this.qInsMark(board, null);
    this.qInsSetState(board, null);
    if (board === 'stock') {
      this._qCardData = null;
      this._qCardRows = [];
      history.replaceState(null, '', '#query');
    } else if (board === 'docs') {
      this._qDocsCardData = null;
      this._qDocsCardRows = [];
    } else {
      this._qRcvCardData = null;
    }
  },

  // 列表行高亮（三板块统一用 .sel，行上带 data-key）
  qInsMark(board, key) {
    const root = document.getElementById(this.qInsIds(board).scroll);
    if (!root) return;
    root.querySelectorAll('tbody tr').forEach(tr => {
      tr.classList.remove('sel', 'on');
      if (key != null && tr.dataset.key === String(key)) tr.classList.add('sel');
    });
  },

  // 列表重建（排序/翻页/筛选/每页条数）后，按当前仍打开的主卡恢复高亮。
  // 卡行不在当前结果集时不强行补行，也不关卡片，只是没有高亮。
  qInsRemark(board) {
    const st = this.qInsState(board);
    this.qInsMark(board, st ? st.key : null);
  },

  qInsDocClear() {
    const box = document.getElementById('q_doc_insp');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    this._qDocData = null;
    this._qDocSrc = '';
  },

  // 主卡渲染分发：库存 / 单据 / 领用人各自的卡片内容
  qInsRender(board) {
    if (board === 'stock') return this.qCardRender();
    if (board === 'docs') return this.qDocsCardRender();
    return this.qRcvCardRender();
  },

  // ===== 单据小卡（has-doc / doc-wide）：三个板块共用 =====
  qCardDocOpen(no, row) {
    const board = this.qInsBoard();
    const st = this.qInsState(board);
    if (!st || !no) return;
    st.docNo = no;
    st.docExpanded = false;
    st.docData = null;
    st.docSrc = this.qCardDocSrc(no, row || {});
    st.expanded = true;
    const split = document.getElementById(this.qInsIds(board).split);
    if (split) { split.classList.add('open', 'wide', 'has-doc'); split.classList.remove('doc-wide'); }
    // 展开态的明细表分页状态：每次开新单回到第 1 页
    this.getTableState('qdoc_lines').page = 1;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['qdoc_lines'] = () => this.qCardDocRender();
    this.qInsRender(board);
    const box = document.getElementById('q_doc_insp');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = this.qCardDocHtml(board, null, st.docSrc);
    this._qDocSeq = (this._qDocSeq || 0) + 1;
    const seq = this._qDocSeq;
    const src = st.docSrc;
    (async () => {
      let d = null;
      try { d = await this.qDocFetch(src, no); } catch (_) { d = null; }
      const cur = this.qInsState(board);
      if (seq !== this._qDocSeq || !cur || cur.docNo !== no) return;
      cur.docData = d;
      this.qCardDocRender();
    })();
  },

  qCardDocRender() {
    const board = this.qInsBoard();
    const st = this.qInsState(board);
    const box = document.getElementById('q_doc_insp');
    if (!st || !box || !st.docNo) return;
    const split = document.getElementById(this.qInsIds(board).split);
    if (split) {
      split.classList.add('wide');
      split.classList.toggle('doc-wide', !!st.docExpanded);
      split.classList.toggle('has-doc', !st.docExpanded);
    }
    box.innerHTML = this.qCardDocHtml(board, st.docData, st.docSrc);
  },

  // 单据卡复用同一个只读详情渲染（单据查询 / 领用人 / 物料卡右侧单据卡共用）
  // 外壳与主卡完全同构：小类章 → 单号+修订徽标 → 状态徽标，meta 常驻，明细走统一双形态
  qCardDocHtml(board, d, src) {
    const st = this.qInsState(board);
    const expanded = !!(st && st.docExpanded);
    const esc = this.docEsc.bind(this);
    const no = (d && (src === 'stocktake' ? d.stocktake_no : d.doc_no)) || (st && st.docNo) || '';
    const kind = d ? this.qDocKindOf(src, d) : src;
    const headExtra = `<button type="button" class="btn btn-outline btn-sm" aria-pressed="${expanded}" title="${this.t(expanded ? 'pu_collapse' : 'pu_expand')}" data-q-act="qCardDocExpand">${this.icon(expanded ? 'restore' : 'maximize', 'icon--tool')}</button>`
      + `<button type="button" class="btn btn-outline btn-sm" title="${this.t('close')}" aria-label="${this.t('close')}" data-q-act="qCardDocClose">${this.icon('close', 'icon--tool')}</button>`;
    if (!d) {
      return '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qCardDocClose' }) + this.qInsShell(board, {
        kicker: this.t('q_doc_head'), title: esc(no || '–'), actions: false, headExtra,
      }) + `<div class="pu-dpanel">${this.emptyState(this.t('q_no_data'))}</div></div>`;
    }
    return '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qCardDocClose' }) + this.qInsShell(board, {
      kicker: esc(this.qDocTypeLabel(this.qDocTypeOf(src, d))),
      title: esc(no) + ' ' + this.docRevisionBadge(no),
      badge: this.qDocStatusBadge(this.qDocStatusOf(src, d)),
      meta: this.qDocMetaHtml(src, d),
      note: this.qDocStatusOf(src, d) === 'voided' ? this.docVoidBannerHtml(d) : '',
      actions: false,
      headExtra,
    }) + `<div class="pu-dpanel">${this.qDocLinesBodyHtml(src, d, expanded)}</div></div>`
      + (expanded ? `<div class="pu-insp-foot" role="toolbar" aria-label="${this.t('doc_actions_bar')}"><button class="btn btn-primary" data-q-act="qOpenModuleDoc" data-q-p1="${kind}" data-q-p2="${esc(no)}">${this.t('q_open_module')}</button></div>` : '');
  },

  // 单据小卡正文：meta 已在头部常驻，这里只放明细（+ 展开后的关联）
  qDocLinesBodyHtml(source, d, expanded) {
    const lines = d.lines || [];
    const isSt = source === 'stocktake';
    return `<div class="u-block-title-sm">${this.t('q_doc_lines')}</div>`
      + (expanded
        ? this.qDocLinesTableHtml(source, d, 'qdoc_lines')
        : this.qDocLinesAccHtml(lines.slice(0, 5), source, d)
          + (lines.length > 5 ? `<div class="u-mt-1_5 u-fs-11 u-muted">${this.t('q_flow_more').replace('{n}', lines.length - 5)}</div>` : ''))
      + (expanded ? this.qRelatedHtml(d, { title: true }) : '')
      + (isSt && d.summary ? `<div class="u-muted-xs-mt-10">${this.t('st_gain')}: ${d.summary.gain_qty} · ${this.t('st_loss')}: ${d.summary.loss_qty}</div>` : '');
  },

  qCardDocExpand() {
    const board = this.qInsBoard();
    const st = this.qInsState(board);
    if (!st || !st.docNo) return;
    st.docExpanded = !st.docExpanded;
    this.qCardDocRender();
  },

  // 关闭单据卡回到板块主卡（主卡保持展开态）
  qCardDocClose() {
    const board = this.qInsBoard();
    const st = this.qInsState(board);
    const box = document.getElementById('q_doc_insp');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    const split = document.getElementById(this.qInsIds(board).split);
    if (split) split.classList.remove('has-doc', 'doc-wide');
    if (st) { st.docNo = ''; st.docExpanded = false; st.docData = null; st.docSrc = ''; }
    this._qDocData = null;
    this._qDocSrc = '';
  },

  // 点外部空白：逐级关闭 —— 单据展开 → 单据小卡 → 板块主卡 → 列表
  qCardOutsideClick(e) {
    if (this.currentPage !== 'query') return;
    const board = this.qInsBoard();
    const st = this.qInsState(board);
    if (!st) return;
    const ids = this.qInsIds(board);
    const main = document.getElementById(ids.main);
    if (!main || main.hidden) return;
    // 列表自身的工具栏（筛选）/ 表头（排序）/ 分页属于列表内操作，不按「点外」关闭卡片；
    // 页头与 KPI、页签同理（与入库/出库/采购/盘点的详情栏一致）
    const allow = `#q_doc_insp, #${ids.main}, #${ids.scroll} tbody tr, #${ids.scroll}, .pu-toolbar, #${ids.scroll.replace('_scroll', '_pager')}, #q-gsearch, #q-search-panel, #q_global, #modal-overlay, .pu-ov, .toast, .page-header-row, .pu-kpis, .pu-viewtabs`;
    if (e.target.closest(allow)) return;
    if (st.docExpanded) { this.qCardDocExpand(); return; }
    if (st.docNo) { this.qCardDocClose(); return; }
    this.qInsClose(board);
  },

  // ========== 物料详情卡：基本信息 / 库存流水，两页签 + 原地展开 ==========
  // 进卡只取最近 5 条摘要与汇总；展开态的筛选、排序、分页全部走服务端，不再全量拉取
  async qCardOpen(code, opts) {
    if (!code) return;
    opts = opts || {};
    const insp = document.getElementById('q_stock_insp');
    if (!insp) return;
    const same = this._qCard && this._qCard.key === code && !insp.hidden;
    if (same && !opts.expanded) return;
    const st = {
      key: code,
      tab: (same && this._qCard.tab) || 'info',
      expanded: !!(opts.expanded || (same && this._qCard.expanded)),
      docNo: '', docExpanded: false,
    };
    this._qCardData = null;
    this._qCardRows = [];
    this._qCardTotal = 0;
    this._qCardFlowSeq = (this._qCardFlowSeq || 0) + 1;
    if (!this.qInsOpenDom('stock', st)) return;
    this.qCardRender();
    history.replaceState(null, '', '#query?code=' + encodeURIComponent(code));
    this._qCardSeq = (this._qCardSeq || 0) + 1;
    const seq = this._qCardSeq;
    try {
      const d = await this.api('/api/ledger/' + encodeURIComponent(code) + '?page=1&pageSize=5');
      if (seq !== this._qCardSeq || !this._qCard || this._qCard.key !== code) return;
      this._qCardData = d;
      this._qCardRows = d.rows || [];
      this._qCardTotal = d.total == null ? this._qCardRows.length : d.total;
      this.qCardRender();
    } catch (e) {
      if (seq !== this._qCardSeq) return;
      const box = document.getElementById('q_stock_insp');
      if (box) box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'stock' }) + this.qInsShell('stock', {
        kicker: this.t('q_card_info'),
        title: this.docEsc(code),
        actions: false,
        headExtra: `<button type="button" class="btn btn-outline btn-sm" title="${this.t('close')}" aria-label="${this.t('close')}" data-q-act="qInsClose" data-q-p1="stock">${this.icon('close', 'icon--tool')}</button>`,
      }) + `<div class="pu-dpanel">${this.emptyState(this.docEsc(e.message))}</div></div>`;
    }
  },

  qCardRender() {
    const box = document.getElementById('q_stock_insp');
    const st = this._qCard;
    if (!box || !st) return;
    const d = this._qCardData;
    const m = (d && d.material) || {};
    const row = (this._stockData || []).find(x => x.code === st.key) || {};
    // 深链/跨板块进入时目标行不在当前页，回退到台账响应里带出的物料状态
    const status = row.stock_status || m.stock_status || m.status || '';
    // 操作按钮走全站统一的详情卡底栏：打印（次要）在左、编辑物料（主操作）在右；无编辑权限时仍保留打印
    const foot = `<div class="pu-insp-foot" role="toolbar" aria-label="${this.t('doc_actions_bar')}">
      <button type="button" class="btn btn-outline" data-q-act="qCardFlowExport">${this.t('doc_export')}</button>
      <button type="button" class="btn btn-outline" data-q-act="qCardFlowPrint">${this.t('doc_print')}</button>
      ${this.can('materials', 'create') ? `<button type="button" class="btn btn-primary" data-q-act="qEditMaterial">${this.t('q_edit_material')}</button>` : ''}
    </div>`;
    box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'stock' }) + this.qInsShell('stock', {
      kicker: this.t('q_card_info'),
      title: this.docEsc(m.name || st.key),
      badge: status ? this.statusBadge(status) : '',
      tabs: [
        { k: 'info', label: this.t('q_tab_info') },
        { k: 'flow', label: this.t('q_tab_flow'), n: this._qCardTotal || 0 },
      ],
      active: st.tab,
      expanded: st.expanded,
    }) + (d
      ? `<div class="pu-dpanel" id="q_card_panel">${this.qCardPanelHtml()}</div>`
      : `<div class="pu-dpanel">${this.emptyState(this.t('q_loading'))}</div>`) + '</div>' + foot;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['qcard'] = () => this.qCardFlowRender();
    if (d && st.tab === 'flow' && st.expanded) this.qCardFlowRender();
  },

  qCardPanelHtml() {
    return this._qCard.tab === 'flow' ? this.qCardFlowPanel() : this.qCardInfoPanel();
  },

  qCardInfoPanel() {
    const d = this._qCardData || {};
    const m = d.material || {};
    const row = (this._stockData || []).find(x => x.code === (this._qCard && this._qCard.key)) || {};
    const esc = this.docEsc.bind(this);
    const status = row.stock_status || m.stock_status || m.status || '';
    // 无价格权限时服务端不下发 close_amount / close_avg
    const vp = 'closing_amount' in d;
    const meta = [
      [this.t('mat_code'), esc(m.code || (this._qCard && this._qCard.key))],
      [this.t('mat_name'), esc(m.name || '')],
      [this.t('mat_spec'), esc(m.spec || '')],
      [this.t('mat_category'), esc(m.category || '')],
      [this.t('mat_brand'), esc(m.brand || '')],
      [this.t('mat_unit'), esc(m.unit || '')],
      [this.t('ledger_status'), status ? this.statusBadge(status) : '–', 'q-card-status'],
    ];
    const stats = [
      [this.t('stock_on_hand'), d.closing_qty == null ? '–' : d.closing_qty],
      [this.t('stock_min'), (row.min_stock == null ? m.min_stock : row.min_stock) ?? '–'],
      ...(vp ? [
        [this.t('ledger_balance_avg'), this.fmtMoney(d.closing_avg)],
        [this.t('stock_value'), this.fmtMoney(d.closing_amount)],
      ] : []),
    ];
    const io = this.qCardMonth();
    const imgUrl = this.materialImageUrl(m);
    // 列表不出图；详情卡在基本信息之后整行展示参考图片，无图则不渲染该行
    const imageRow = imgUrl
      ? `<div class="ref-image q-card-image">
          <span class="ref-image-label">${this.t('mat_image')}</span>
          <button type="button" class="ref-image-frame" title="${this.t('mat_image_enlarge')}" data-act="openImageLightbox">
            <img src="${imgUrl}" alt="${esc(m.name)}">
            <span class="ref-image-hint">${this.t('mat_image_hover')}</span>
          </button>
        </div>`
      : '';
    return `<dl class="pu-insp-meta q-card-meta">${meta.map(x => `<div${x[2] ? ` class="${x[2]}"` : ''}><dt>${x[0]}</dt><dd>${x[1]}</dd></div>`).join('')}</dl>${imageRow}
      <dl class="pu-insp-meta q-card-meta q-card-stock">${stats.map(k => `<div><dt>${k[0]}</dt><dd class="q-num">${k[1]}</dd></div>`).join('')}</dl>
      <div class="q-card-month">${this.t('q_month_in_qty')} <strong class="num-pos">+${io.in}</strong> · ${this.t('q_month_out_qty')} <strong class="num-warn">−${io.out}</strong></div>`;
  },

  // 从实时库存详情卡跳物料档案编辑：先切页再打开弹窗（editMaterial 自行拉取最新数据）
  async qEditMaterial() {
    const code = this._qCard && this._qCard.key;
    if (!code) return;
    await this.gotoPage('materials');
    return this.editMaterial(code);
  },

  qCardFlowPanel() {
    const st = this._qCard;
    if (!st.expanded) {
      // 收起态与业务模块明细同形态：手风琴行（一行 = 时间 + 单号 + 数量），点开看业务类型与结存
      const rows = (this._qCardRows || []).slice(0, 5);
      const items = rows.map(r => ({
        title: `<strong>${this.ledgerDateCell(r)}</strong> <span class="pu-mu">${this.docEsc(r.doc_no || '–')}</span>`,
        qty: this.qFlowQtyText(r),
        detail: `<div>${this.t('q_col_biz')} ${this.ledgerTypeBadge(r)}</div>`
          + `<div>${this.t('q_col_balance')} <strong>${r.balance == null ? '–' : r.balance}</strong></div>`
          + `<div>${this.t('ledger_status')} ${r.voided ? this.t('ledger_voided') : this.t('ledger_active')}</div>`,
      }));
      return (items.length ? this.qAccListHtml(items) : `<div class="pu-empty">${this.t('q_no_data')}</div>`)
        + (this._qCardTotal > 5 ? `<button type="button" class="btn btn-outline btn-sm pu-more" data-q-act="qInsViewAll" data-q-p1="stock" data-q-p2="flow">${this.t('q_view_all_count', { n: this._qCardTotal })}</button>` : '');
    }
    const biz = [['', 'stock_all'], ['采购入库', 'in_purchase'], ['零星入库', 'in_other'], ['采购退货', 'in_return'], ['零星退货', 'in_misc_return'], ['正常出库', 'out_normal'], ['领料退库', 'out_return'], ['盘盈', 'ledger_adj_gain'], ['盘亏', 'ledger_adj_loss'], ['其它', 'ledger_adj_other'], ['期初结存', 'ledger_opening_flow']]
      .map(o => `<option value="${o[0]}">${this.t(o[1])}</option>`).join('');
    return `<div class="pu-toolbar u-mb-10 pu-toolbar--flush">
        <div class="pu-filter-inner">
          ${this.dateRangeHtml({ fromId: 'q_c_start', toId: 'q_c_end', onChange: 'App.qCardFlowReload()', label: this.t('ledger_date') })}
          <div class="pu-daterange"><label class="u-nowrap">${this.t('ledger_type')}</label><select class="u-plain-control" id="q_c_type" data-q-change="qCardFlowReload">${biz}</select></div>
          <div class="pu-daterange"><label class="u-nowrap">${this.t('q_direction')}</label><select id="q_c_dir" data-q-change="qCardFlowReload" class="u-select-transparent pu-select-w80"><option value="">${this.t('stock_all')}</option><option value="in">${this.t('q_dir_in')}</option><option value="out">${this.t('q_dir_out')}</option><option value="adj">${this.t('q_dir_adj')}</option></select></div>
          <label class="u-label-inline-gap6"><input type="checkbox" id="q_c_voided" class="u-check-inline" data-q-change="qCardFlowReload"> ${this.t('ledger_show_voided')}</label>
        </div>
      </div>
      <div class="data-scroll" id="q_card_flow_scroll"></div>
      <div class="pu-pager" id="q_card_flow_pager"></div>`;
  },

  qCardMonth() {
    // 本月入/出数量由服务端按同一份 getFlowTotalsMap 口径算好（期初不计入、仅有效流水）
    const d = this._qCardData || {};
    return { in: d.month_in || 0, out: d.month_out || 0 };
  },

  // ========== 查询中心共用：单据徽标 / 跨板块跳转 ==========
  // 流水表样式（列宽截断、行交互、收缩策略）在 pages.css 的「查询中心样式包」段。

  qDocStatusLabel(st) {
    const map = { draft: 'q_status_draft', posted: 'q_status_posted', voided: 'q_status_voided', confirmed: 'q_status_posted' };
    return this.t(map[st] || 'q_status_posted');
  },

  qDocStatusBadge(st) {
    return this.badgeHtml(this.docStatusMeta(st).cls, this.qDocStatusLabel(st));
  },

  qDocTypeLabel(type) {
    const map = { '采购入库': 'in_purchase', '零星入库': 'in_other', '采购退货': 'in_return', '零星退货': 'in_misc_return', '正常出库': 'out_normal', '领料退库': 'out_return', '盘点单': 'q_doc_stocktake' };
    return map[type] ? this.t(map[type]) : this.docEsc(type || '');
  },

  qDocTypeBadge(type) {
    return `<span class="badge ${this.docTypeBadgeClass(type)}">${this.qDocTypeLabel(type)}</span>`;
  },

  // 单号前缀 → 单据来源（入库 GRN / 出库 GIN / 盘点 ST）
  qDocSourceOf(no) {
    const s = String(no || '');
    if (s.startsWith('ST-')) return 'stocktake';
    if (s.startsWith('GIN-')) return 'outbound';
    if (s.startsWith('RTS-')) return 'returns';
    return 'inbound';
  },

  // 在原模块打开该单据：入库 / 出库 / 退货退库 / 盘点
  // 各模块入口自行通过 gotoPage 同步 hash 并渲染，这里不再直接改 currentPage
  qOpenModuleDoc(kind, no) {
    if (!no) return;
    if (kind === 'stocktake') return this.openStocktake(no);
    return this.crossDocJump(kind, no);
  },

  // ========== 物料流水钻取视图（库存查询板块内） ==========

  // 数量展示口径：入库 +、出库 −、调整按带符号调整量；无数量显示空
  qFlowQtyText(r) {
    // 调整行：服务端 direction='adj'（新）或仅带 adj_type（旧响应）都按带符号调整量展示
    if (r.direction === 'adj' || r.adj_type) {
      const a = Number(r.adj_qty) || 0;
      return a > 0 ? '+' + a : (a < 0 ? '−' + Math.abs(a) : '');
    }
    if (r.direction === 'in') return r.in_qty ? '+' + r.in_qty : '';
    if (r.direction === 'out') return r.out_qty ? '−' + r.out_qty : '';
    return '';
  },

  // 单据金额：入库取明细 amount 之和，出库取 cost_amount 之和
  qDocAmount(d) {
    const lines = d && d.lines ? d.lines : [];
    return lines.reduce((s, l) => s + Number(l.amount || l.cost_amount || 0), 0);
  },

  // 关联单据 / 来源单据（直接复用各模块详情接口返回的 related_returns 与 origin_doc_no）
  // 行形态统一走全站唯一的 relatedDocItemHtml（与入库/出库/采购/退货的关联页签同构），
  // 点击在同页开单据小卡，不跳页；opts.title=true 时补块标题（无页签的嵌套卡用）
  qRelatedHtml(detail, opts) {
    if (!detail) return '';
    const esc = this.docEsc.bind(this);
    const srcOf = x => {
      if (x && (x.txn_type === '采购退货' || x.txn_type === '零星退货' || x.txn_type === '领料退库')) return 'returns';
      return this.qDocSourceOf(x && x.doc_no);
    };
    const items = [];
    if (detail.origin_doc_no) items.push({
      doc: { doc_no: detail.origin_doc_no, status: '' },
      typeLabel: this.t('q_source_doc'),
      statusBadge: '',
      src: this.qDocSourceOf(detail.origin_doc_no),
    });
    (detail.related_returns || []).forEach(x => items.push({
      doc: x,
      typeLabel: x.txn_type ? this.qDocTypeLabel(x.txn_type) : this.t('q_related_docs'),
      statusBadge: x.status ? this.qDocStatusBadge(x.status) : '',
      qty: x.total_qty,
      amount: x.total_amount,
      src: srcOf(x),
    }));
    const title = opts && opts.title ? `<div class="u-block-title-sm">${this.t('q_related_docs')}</div>` : '';
    if (!items.length) return `${title}<div class="u-muted-sm">${this.t('q_no_related')}</div>`;
    return title + `<div class="rel-list">${items.map(x => this.relatedDocItemHtml({
      doc: x.doc,
      typeLabel: x.typeLabel,
      statusBadge: x.statusBadge,
      qty: x.qty,
      amount: x.amount,
      onClick: `App.qCardDocOpen('${esc(x.doc.doc_no)}',{source:'${x.src}'})`,
    })).join('')}</div>`;
  },

  // ========== 明细双形态：收起 = 手风琴行；展开 = 完整表格 ==========
  // 手风琴行与业务模块同一条 CSS（.pu-line-h / .pu-line-d），差异只在数据来源。
  qAccListHtml(items) {
    return `<ul class="pu-lines">${items.map(it => `<li class="pu-line">
        <button type="button" class="pu-line-h" aria-expanded="false" data-q-act="qAccToggle">
          <span class="pu-line-n">${it.title}</span>
          <span class="pu-line-q">${it.qty || ''}</span>
        </button>
        <div class="pu-line-d" hidden>${it.detail || ''}</div>
      </li>`).join('')}</ul>`;
  },

  qAccToggle(btn) {
    const d = btn.parentNode.querySelector('.pu-line-d');
    const ex = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!ex));
    if (d) d.hidden = ex;
  },

  // 单据是否带价格列：无价格权限时服务端已删键，只能按详情自身字段判断
  qDocHasPrice(source, d) {
    if (source === 'stocktake' || !d) return false;
    const lines = d.lines || [];
    return (d.summary && 'total_amount' in d.summary) || (lines.length > 0 && ('price' in lines[0] || 'cost_price' in lines[0]));
  },

  // 单据明细（收起态）：一行「编码 名称 规格 + 数量」，点开看类别/品牌/金额/备注
  qDocLinesAccHtml(list, source, d) {
    const esc = this.docEsc.bind(this);
    const isSt = source === 'stocktake';
    const vp = this.qDocHasPrice(source, d);
    if (!list.length) return `<div class="pu-empty">${this.t('q_no_data')}</div>`;
    const items = list.map(l => {
      const hasCount = l.count_qty !== null && l.count_qty !== undefined;
      const title = `<strong>${esc(l.code)}</strong> ${esc(l.material_name || '')} <span class="pu-mu">${esc(l.material_spec || '')}</span>`;
      if (isSt) {
        const diff = hasCount ? (Number(l.diff_qty) || 0) : null;
        const diffCls = diff == null ? '' : (diff > 0 ? 'num-pos' : (diff < 0 ? 'num-neg' : ''));
        return {
          title,
          qty: hasCount ? this.qtyWithUnit(l.count_qty, l.material_unit) : '–',
          detail: `<div>${this.t('mat_category')} ${esc(l.material_category || '–')} · ${this.t('mat_brand')} ${esc(l.material_brand || '–')}</div>`
            + `<div>${this.t('st_book_qty')} ${this.qtyWithUnit(Number(l.book_qty) || 0, l.material_unit)} · ${this.t('st_count_qty')} ${hasCount ? this.qtyWithUnit(l.count_qty, l.material_unit) : '–'}</div>`
            + `<div>${this.t('st_diff_qty')} <span class="${diffCls} u-semibold">${diff == null ? '–' : (diff > 0 ? '+' : '') + this.fmtQty(diff)}</span></div>`,
        };
      }
      const price = source === 'returns' && d.ledger !== 'inbound' ? l.cost_price : l.price;
      const amount = source === 'returns' && d.ledger !== 'inbound' ? l.cost_amount : l.amount;
      return {
        title,
        qty: this.qtyWithUnit(this.qtyAbs(l.qty), l.material_unit),
        detail: `<div>${this.t('mat_category')} ${esc(l.material_category || '–')} · ${this.t('mat_brand')} ${esc(l.material_brand || '–')}</div>`
          + (vp ? `<div>${this.t('ledger_price')} ${this.fmtMoney(price || 0)} · ${this.t('ledger_amount')} ${this.fmtMoney(amount || 0)}</div>` : '')
          + (l.remarks ? `<div>${this.t('pu_remarks')}：${esc(l.remarks)}</div>` : ''),
      };
    });
    return this.qAccListHtml(items);
  },

  // 单据明细（展开态）：与业务模块同一套可排序表头 + 分页
  qDocLinesTableHtml(source, d, tid) {
    const esc = this.docEsc.bind(this);
    const isSt = source === 'stocktake';
    const vp = this.qDocHasPrice(source, d);
    const lines = (d && d.lines) || [];
    const st = this.detailTableState(tid, lines.length);
    const sorted = this.sortData(lines, st.sortKey, st.sortDir);
    const pageRows = this.paginate(sorted, st.page, st.pageSize);
    const cols = [
      { key: 'code', label: this.t('mat_code'), render: l => esc(l.code) },
      { key: 'material_category', label: this.t('mat_category'), clip: l => esc(l.material_category || ''), render: l => esc(l.material_category || '') },
      { key: 'material_name', label: this.t('mat_name'), clip: l => esc(l.material_name || ''), render: l => esc(l.material_name || '') },
      { key: 'material_spec', label: this.t('mat_spec'), clip: l => esc(l.material_spec || ''), render: l => esc(l.material_spec || '') },
      { key: 'material_brand', label: this.t('mat_brand'), clip: l => esc(l.material_brand || ''), render: l => esc(l.material_brand || '') },
    ];
    if (isSt) {
      cols.push(
        { key: 'book_qty', label: this.t('st_book_qty'), align: 'right', render: l => this.qtyWithUnit(Number(l.book_qty) || 0, l.material_unit) },
        { key: 'count_qty', label: this.t('st_count_qty'), align: 'right', render: l => (l.count_qty == null ? '–' : this.qtyWithUnit(l.count_qty, l.material_unit)) },
        {
          key: 'diff_qty', label: this.t('st_diff_qty'), align: 'right', render: l => {
            if (l.count_qty == null) return '–';
            const diff = Number(l.diff_qty) || 0;
            return `<span class="${diff > 0 ? 'num-pos' : (diff < 0 ? 'num-neg' : '')}">${diff > 0 ? '+' : ''}${this.fmtQty(diff)}</span>`;
          },
        }
      );
    } else {
      const returnOut = source === 'returns' && d.ledger !== 'inbound';
      cols.push({ key: 'qty', label: this.docQtyLabel(this.qDocTypeOf(source, d)), align: 'right', render: l => this.qtyWithUnit(this.qtyAbs(l.qty), l.material_unit) });
      if (vp) cols.push(
        { key: returnOut ? 'cost_price' : 'price', label: this.t('ledger_price'), align: 'right', render: l => this.fmtMoney((returnOut ? l.cost_price : l.price) || 0) },
        { key: returnOut ? 'cost_amount' : 'amount', label: this.t('ledger_amount'), align: 'right', render: l => this.fmtMoney((returnOut ? l.cost_amount : l.amount) || 0) }
      );
    }
    const head = cols.map(c => this.sortTh(c.label, c.key, tid, c.align)).join('');
    const body = pageRows.map(l => '<tr>' + cols.map(c => `<td class="${this.colAlignClass(c.align)}"${c.clip ? ` title="${c.clip(l)}"` : ''}>${c.clip ? `<span class="q-h-clip q-h-w-name">${c.render(l)}</span>` : c.render(l)}</td>`).join('') + '</tr>').join('');
    const pager = `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>`;
    return `<div class="table-wrap"><table class="q-flow"><thead><tr>${head}</tr></thead><tbody>${body || this.emptyRow(cols.length, this.t('q_no_data'), { cls: 'text-center' })}</tbody></table></div>${pager}`;
  },

  // ========== 库存流水（展开态）：筛选 + 完整明细 + 分页 ==========
  qCardFlowReload() {
    this.getTableState('qcard').page = 1;
    this.qCardFlowRender();
  },

  // 展开态筛选参数：列表与打印共用一套，避免打印口径与屏幕不一致
  qCardFlowParams(page, pageSize) {
    const st = this.getTableState('qcard');
    const p = new URLSearchParams();
    p.set('page', String(page));
    p.set('pageSize', String(pageSize));
    const from = document.getElementById('q_c_start')?.value || '';
    const to = document.getElementById('q_c_end')?.value || '';
    const btype = document.getElementById('q_c_type')?.value || '';
    const dir = document.getElementById('q_c_dir')?.value || '';
    const withVoid = !!document.getElementById('q_c_voided')?.checked;
    if (from) p.set('startDate', from);
    if (to) p.set('endDate', to);
    if (btype) p.set('bizType', btype);
    if (dir) p.set('direction', dir);
    p.set('includeVoided', withVoid ? '1' : '0');
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    return p;
  },

  // 打印用：服务端上限 500/页，按页取完当前筛选的全部流水（与当前页无关）
  async qCardFlowAllRows() {
    const code = this._qCard && this._qCard.key;
    if (!code) return null;
    const url = '/api/ledger/' + encodeURIComponent(code) + '?';
    const p = this.qCardFlowParams(1, 500);
    const first = await this.api(url + p.toString());
    const rows = (first.rows || []).slice();
    const total = Number(first.total || rows.length);
    const pages = Math.ceil(total / 500);
    for (let page = 2; page <= pages && rows.length < total; page++) {
      p.set('page', String(page));
      const d = await this.api(url + p.toString());
      const batch = d.rows || [];
      if (!batch.length) break;
      rows.push(...batch);
    }
    // 保留首次响应里的结存 / 本月入出等汇总字段，报表基本信息要用
    return { ...first, rows, total, material: first.material || {}, vp: 'closing_amount' in first };
  },

  // 单个物料流水报表（打印 / 导出共用）：基本信息 + 当前筛选的全量流水
  async qCardFlowDoc() {
    const code = this._qCard && this._qCard.key;
    if (!code) return;
    let d;
    try { d = await this.qCardFlowAllRows(); } catch (e) { this.toast(e.message); return; }
    if (!d) return;
    const m = d.material || {};
    const srow = (this._stockData || []).find(x => x.code === code) || {};
    const vp = !!d.vp;
    const val = id => (document.getElementById(id)?.value || '').trim();
    const optText = id => {
      const el = document.getElementById(id);
      return el && el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : '';
    };
    const withVoid = !!document.getElementById('q_c_voided')?.checked;
    // 与「基本信息」页签同口径：档案字段 + 当前结存 + 本月入/出（金额字段按价格权限取舍）
    const info = [
      [this.t('mat_code'), code],
      [this.t('mat_name'), m.name || ''],
      [this.t('mat_spec'), m.spec || ''],
      [this.t('mat_category'), m.category || ''],
      [this.t('mat_brand'), m.brand || ''],
      [this.t('mat_unit'), m.unit || ''],
      [this.t('ledger_status'), srow.stock_status || m.stock_status || m.status || ''],
      [this.t('stock_on_hand'), d.closing_qty == null ? '' : d.closing_qty],
      [this.t('stock_min'), (srow.min_stock == null ? m.min_stock : srow.min_stock) ?? ''],
      ...(vp ? [
        [this.t('ledger_balance_avg'), this.fmtMoney(d.closing_avg)],
        [this.t('stock_value'), this.fmtMoney(d.closing_amount)],
      ] : []),
      [this.t('q_month_in_qty'), d.month_in || 0],
      [this.t('q_month_out_qty'), d.month_out || 0],
    ];
    const filters = [
      [this.t('ledger_start'), val('q_c_start')],
      [this.t('ledger_end'), val('q_c_end')],
      [this.t('ledger_type'), val('q_c_type') ? optText('q_c_type') : ''],
      [this.t('q_direction'), val('q_c_dir') ? optText('q_c_dir') : ''],
      [this.t('q_flow_status'), withVoid ? `${this.t('ledger_active')}+${this.t('ledger_voided')}` : this.t('ledger_active')]
    ];
    const meta = this.qExportMeta(info.concat(filters), d.rows.length);
    const cols = [
      { key: 'date', label: this.t('q_col_time'), value: r => this.ledgerDateCell(r) },
      { key: 'doc_no', label: this.t('ledger_doc') },
      { key: 'business_type', label: this.t('q_col_biz'), value: r => this.qFlowBizText(r) },
      { key: 'qty', label: this.t('q_qty'), align: 'right', value: r => this.qFlowQtyText(r) },
    ];
    if (d.vp) cols.push(
      { key: 'price', label: this.t('q_col_price'), align: 'right', value: r => r.price ? this.fmtMoney(r.price) : '' },
      { key: 'amount', label: this.t('ledger_amount'), align: 'right', value: r => r.amount ? this.fmtMoney(r.amount) : '' }
    );
    cols.push({ key: 'balance', label: this.t('q_col_balance'), align: 'right', value: r => r.balance == null ? '' : r.balance });
    if (d.vp) cols.push(
      { key: 'balance_amount', label: this.t('q_col_bal_amt'), align: 'right', value: r => this.fmtMoney(r.balance_amount) },
      { key: 'balance_avg', label: this.t('q_col_bal_avg'), align: 'right', value: r => this.fmtMoney(r.balance_avg) }
    );
    cols.push(
      { key: 'status', label: this.t('ledger_status'), align: 'center', value: r => r.voided ? this.t('ledger_voided') : this.t('ledger_active') },
      { key: 'party', label: this.t('ledger_party'), value: r => r.party || '' },
      { key: 'handler', label: this.t('in_handler'), value: r => r.handler || '' },
      { key: 'remarks', label: this.t('in_remarks'), value: r => r.remarks || '' }
    );
    return {
      title: this.t('q_tab_flow'),
      subtitle: [m.name || '', code, m.spec || ''].filter(Boolean).join(' · '),
      meta,
      columns: cols,
      rows: d.rows,
      landscape: cols.length > 10,
      filename: `${this.t('q_tab_flow')}_${code}_${this.today().replace(/-/g, '')}.csv`,
    };
  },

  async qCardFlowPrint() {
    const doc = await this.qCardFlowDoc();
    if (this.qScopeGuard(doc)) this.printDoc(doc);
  },

  async qCardFlowExport() {
    const doc = await this.qCardFlowDoc();
    if (!doc) return;
    this.qListCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  // 无 HTML 的业务类型文案，供打印（printDoc 会自行转义）使用
  qFlowBizText(r) {
    const cfg = FLOW_BIZ_LABELS[r.business_type || ''];
    return cfg ? this.t(cfg[1]) : (r.business_type || '');
  },

  // 展开态：筛选 / 排序 / 分页全部下推服务端，每次交互只发一次台账请求
  async qCardFlowRender() {
    const d = this._qCardData;
    const scroll = document.getElementById('q_card_flow_scroll');
    const pager = document.getElementById('q_card_flow_pager');
    if (!d || !scroll || !this._qCard) return;
    const tid = 'qcard';
    const st = this.getTableState(tid);
    // 无价格权限时台账行不带 price / amount / balance_amount / balance_avg
    const vp = 'closing_amount' in d;
    const esc = this.docEsc.bind(this);

    // 列：方向已由业务类型徽标表达，不再单列（14 列 / 无价格权限 10 列）
    const cols = [
      { key: 'date', label: this.t('q_col_time'), w: 112 },
      { key: 'doc_no', label: this.t('ledger_doc'), w: 146, clip: 'q-h-w-doc' },
      { key: 'business_type', label: this.t('q_col_biz'), align: 'center', w: 84 },
      { key: 'qty', label: this.t('q_qty'), align: 'right', w: 48 },
    ];
    if (vp) cols.push(
      { key: 'price', label: this.t('q_col_price'), align: 'right', w: 66 },
      { key: 'amount', label: this.t('ledger_amount'), align: 'right', w: 76 }
    );
    cols.push({ key: 'balance', label: this.t('q_col_balance'), align: 'right', w: 86 });
    if (vp) cols.push(
      { key: 'balance_amount', label: this.t('q_col_bal_amt'), align: 'right', w: 90 },
      { key: 'balance_avg', label: this.t('q_col_bal_avg'), align: 'right', w: 60 }
    );
    cols.push(
      { key: 'cost_basis', label: this.t('q_col_basis'), align: 'center', w: 92 },
      { key: 'status', label: this.t('ledger_status'), align: 'center', w: 56 },
      { key: 'party', label: this.t('ledger_party'), w: 124, clip: 'q-h-w-party' },
      { key: 'handler', label: this.t('in_handler'), w: 80, clip: 'q-h-w-handler' },
      { key: 'remarks', label: this.t('in_remarks'), clip: 'q-h-w-remarks', w: 124 }
    );
    // 无价格权限时，省下的金额列宽度分给单号 > 对方 > 结存，不让备注吃掉
    if (!vp) {
      const add = { doc_no: 96, party: 100, balance: 96 };
      cols.forEach(c => { if (add[c.key]) c.w += add[c.key]; });
    }
    const minW = cols.reduce((s, c) => s + (c.w || 0), 0);
    // 对方 / 经手人 / 备注是跨表回查拼装的展示值，SQL 层无对应列可排，表头不做排序
    const noSort = { qty: 1, status: 1, party: 1, handler: 1, remarks: 1 };
    const head = cols.map(c => {
      const th = noSort[c.key]
        ? `<th class="${this.colAlignClass(c.align)}">${c.label}</th>`
        : this.sortTh(c.label, c.key, tid, c.align);
      return c.tight ? th.replace('<th ', '<th data-tight="1" ') : th;
    }).join('');

    const p = this.qCardFlowParams(st.page, st.pageSize);

    const code = this._qCard.key;
    this._qCardFlowSeq = (this._qCardFlowSeq || 0) + 1;
    const seq = this._qCardFlowSeq;
    if (!scroll.innerHTML) scroll.innerHTML = `${this.emptyState(this.t('q_loading'))}`;
    let res;
    try {
      res = await this.api('/api/ledger/' + encodeURIComponent(code) + '?' + p.toString());
    } catch (e) {
      if (seq === this._qCardFlowSeq) scroll.innerHTML = `${this.emptyState(esc(e.message))}`;
      return;
    }
    if (seq !== this._qCardFlowSeq || !this._qCard || this._qCard.key !== code) return;
    const pageData = res.rows || [];

    let tbody = '';
    if (!pageData.length) tbody = this.emptyRow(cols.length);
    else {
      tbody = pageData.map(r => {
        const cells = [
          `<td>${this.ledgerDateCell(r)}</td>`,
          `<td title="${esc(r.doc_no)}">${r.doc_no ? `<button type="button" class="pu-lk" data-q-act="qCardDocOpen" data-q-p1="${esc(r.doc_no)}" data-q-p2="${this.qCardDocSrc(r.doc_no, r)}"><span class="q-h-clip q-h-w-doc">${esc(r.doc_no)} ${this.docRevisionBadge(r.doc_no)}</span></button>` : '–'}</td>`,
          `<td class="text-center">${this.ledgerTypeBadge(r)}</td>`,
          `<td class="text-right">${this.qFlowQtyText(r)}</td>`,
        ];
        if (vp) cells.push(
          `<td class="text-right">${r.price ? this.fmtMoney(r.price) : ''}</td>`,
          `<td class="text-right">${r.amount ? this.fmtMoney(r.amount) : ''}</td>`
        );
        cells.push(`<td class="text-right"><strong>${r.balance == null ? '' : r.balance}</strong></td>`);
        if (vp) cells.push(
          `<td class="text-right">${this.fmtMoney(r.balance_amount)}</td>`,
          `<td class="text-right">${this.fmtMoney(r.balance_avg)}</td>`
        );
        cells.push(
          `<td class="text-center">${this.costBasisBadge(r.cost_basis)}</td>`,
          `<td class="text-center">${r.voided ? `<span class="badge badge-muted">${this.t('ledger_voided')}</span>` : this.t('ledger_active')}</td>`,
          `<td title="${esc(r.party)}"><span class="q-h-clip q-h-w-party">${esc(r.party)}</span></td>`,
          `<td title="${esc(r.handler)}"><span class="q-h-clip q-h-w-handler">${esc(r.handler)}</span></td>`,
          `<td title="${esc(r.remarks)}"><span class="q-h-clip q-h-w-remarks">${esc(r.remarks)}</span></td>`
        );
        return `<tr class="q-row${r.voided ? ' is-voided' : ''}">${cells.join('')}</tr>`;
      }).join('');
    }
    const colgroup = `<colgroup>${cols.map(c => c.w ? `<col style="width:${c.w}px">` : '<col>').join('')}</colgroup>`;
    scroll.innerHTML = `<div class="table-wrap"><table style="min-width:${minW}px">${colgroup}<thead><tr>${head}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    pager.innerHTML = this.puPagerHtml(tid, res.total == null ? pageData.length : res.total);
  },

  // 退货/退库单据单独走 returns；单据查询行自带 source；领用人只产生出库单；其余按单号前缀定位模块
  qCardDocSrc(no, row) {
    // 零星退货单在查询接口里 source 仍是 inbound，按独立前缀优先路由到退货模块
    if (String(no || '').startsWith('RTS-')) return 'returns';
    if (row && row.source) return row.source;
    let bt = (row && row.business_type) || '';
    if (!bt && this.qBoard === 'stock') {
      const r = (this._qCardRows || []).find(x => x.doc_no === no);
      bt = (r && r.business_type) || '';
    }
    if (bt === '采购退货' || bt === '零星退货' || bt === '领料退库') return 'returns';
    if (this.qBoard === 'receivers') return 'outbound';
    return this.qDocSourceOf(no);
  },

  // ========== 板块 3：单据查询 ==========
  qBoardDocs(panel) {
    const types = [['', 'stock_all'], ['采购入库', 'in_purchase'], ['零星入库', 'in_other'], ['采购退货', 'in_return'], ['零星退货', 'in_misc_return'], ['正常出库', 'out_normal'], ['领料退库', 'out_return'], ['盘点单', 'q_doc_stocktake']]
      .map(o => `<option value="${o[0]}">${this.t(o[1])}</option>`).join('');
    panel.innerHTML = `<div id="q-docs">
      <div class="pu-toolbar">
        <div class="pu-filter-inner">
          <div class="pu-search">${this.icon('search')}<input id="q_d_keyword" autocomplete="off" placeholder="${this.t('q_doc_search_ph')}" aria-label="${this.t('q_doc_search_ph')}" data-q-input="qDocsReload"></div>
          <div class="pu-daterange"><label class="u-nowrap">${this.t('q_doc_type')}</label><select class="u-plain-control" id="q_d_type" data-q-change="qDocsReload">${types}</select></div>
          <div class="pu-daterange"><label class="u-nowrap">${this.t('q_doc_status')}</label><select id="q_d_status" data-q-change="qDocsReload" class="u-select-transparent pu-select-w84"><option value="">${this.t('stock_all')}</option><option value="draft">${this.t('q_status_draft')}</option><option value="posted">${this.t('q_status_posted')}</option><option value="voided">${this.t('q_status_voided')}</option></select></div>
          ${this.dateRangeHtml({ fromId: 'q_d_start', toId: 'q_d_end', onChange: 'App.qDocsReload()', label: this.t('ledger_date') })}
          <span class="pu-filter-actions">
            <button type="button" class="btn btn-outline btn-sm" data-q-act="qDocsReset" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
          </span>
        </div>
        <div class="pu-head-actions">
          ${this.qScopeControlHtml('docs')}
          <button class="btn btn-outline" data-q-act="qDocsExport">${this.t('doc_export')}</button>
          <button class="btn btn-outline" data-q-act="qDocsPrint">${this.t('doc_print')}</button>
        </div>
      </div>
      <div id="q-batch" class="pu-batch" hidden></div>
      <div class="pu-split q-ins-split" id="q_docs_split">
        <section class="pu-list u-min-w-0">
          <div class="pu-kpis" id="q_docs_kpis"></div>
          <div class="data-scroll" id="q_docs_scroll"></div>
          <div class="pu-pager" id="q_docs_pager"></div>
        </section>
        <aside class="pu-insp q-ins-insp q-ins-main" id="q_docs_insp" hidden aria-label="${this.t('q_doc_head')}"></aside>
        <aside class="pu-insp q-ins-insp q-ins-doc" id="q_doc_insp" hidden aria-label="${this.t('q_doc_head')}"></aside>
      </div>
    </div>`;
    this.getTableState('docs').page = 1;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['docs'] = () => this.qDocsTable();
    this._tableRenderers['qdocs_lines'] = () => this.qDocsCardRender();
    // 全局搜索点单据结果：先把单号写进关键字框过滤列表，再打开该单详情卡
    const focus = this._qDocsFocus;
    this._qDocsFocus = null;
    const kwEl = document.getElementById('q_d_keyword');
    if (focus && kwEl) kwEl.value = focus.docNo;
    this.qDocsTable();
    if (focus) this.qDocsCardOpen(focus.docNo, focus.source);
  },

  // 单据查询当前筛选 + 排序参数（分页参数由 includePage 控制；导出/打印用不带分页的全量）
  qDocsParams(st, includePage) {
    const p = new URLSearchParams();
    if (includePage !== false) {
      p.set('page', st.page);
      p.set('pageSize', st.pageSize);
    }
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    [['docType', 'q_d_type'], ['status', 'q_d_status'], ['startDate', 'q_d_start'], ['endDate', 'q_d_end'], ['keyword', 'q_d_keyword']]
      .forEach(([k, id]) => { const v = (document.getElementById(id)?.value || '').trim(); if (v) p.set(k, v); });
    return p;
  },

  // 打印/导出取数：当前页直接用屏幕数据；自定义条目区间只拉覆盖它的后端页（上限 200/页）
  async qDocsScopeRows() {
    const st = this.getTableState('docs');
    const mode = document.getElementById('q_docs_scope')?.value || 'all';
    if (mode === 'page') {
      const rows = (this._qDocsPageRows || []).slice();
      return {
        rows,
        total: Number(this._qDocsTotal || rows.length),
        vp: !!this._qDocsPageVp,
        label: this.t('q_scope_label_page', { p: st.page, n: rows.length }),
      };
    }
    const p = this.qDocsParams(st, false);
    p.set('page', '1');
    p.set('pageSize', '200');
    const first = await this.api('/api/query/docs?' + p.toString());
    const total = Number(first.total || 0);
    let from = 1, to = total;
    if (mode === 'custom') {
      from = parseInt(document.getElementById('q_docs_from')?.value, 10);
      to = parseInt(document.getElementById('q_docs_to')?.value, 10);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from || from > total) {
        throw new Error(this.t('q_scope_invalid', { n: total }));
      }
      to = Math.min(to, total);
    }
    const firstPage = mode === 'custom' ? Math.floor((from - 1) / 200) + 1 : 1;
    const lastPage = mode === 'custom' ? Math.floor((to - 1) / 200) + 1 : Math.ceil(total / 200);
    let rows = [];
    for (let page = firstPage; page <= lastPage; page++) {
      p.set('page', String(page));
      const d = page === 1 ? first : await this.api('/api/query/docs?' + p.toString());
      const batch = d.rows || [];
      if (!batch.length) break;
      rows = rows.concat(batch);
    }
    const offset = mode === 'custom' ? from - 1 - (firstPage - 1) * 200 : 0;
    const end = mode === 'custom' ? offset + (to - from + 1) : rows.length;
    rows = rows.slice(offset, end);
    const label = mode === 'custom'
      ? this.t('q_scope_label_custom', { from, to, n: total })
      : this.t('q_scope_label_all', { n: total });
    return { rows, total, vp: 'amount' in (first.totals || {}), label };
  },

  qDocsDoc(opts) {
    const o = opts || {};
    const rows = o.rows || this._qDocsExportRows || [];
    const vp = o.vp === undefined ? !!this._qDocsExportVp : !!o.vp;
    const scopeLabel = o.scopeLabel || this._qDocsScopeLabel || '';
    const optText = id => {
      const el = document.getElementById(id);
      return el && el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : '';
    };
    const val = id => (document.getElementById(id)?.value || '').trim();
    const meta = this.qExportMeta([
      [this.t('q_print_scope'), scopeLabel],
      [this.t('q_doc_type'), val('q_d_type') ? optText('q_d_type') : ''],
      [this.t('q_doc_status'), val('q_d_status') ? optText('q_d_status') : ''],
      [this.t('ledger_start'), val('q_d_start')],
      [this.t('ledger_end'), val('q_d_end')],
      [this.t('q_doc_search'), val('q_d_keyword')]
    ], rows.length);
    const cols = [
      { key: 'doc_no', label: this.t('ledger_doc') },
      { key: 'doc_type', label: this.t('q_doc_type'), value: r => this.qDocTypeLabel(r.doc_type) },
      { key: 'date', label: this.t('ledger_date'), value: r => this.fmtDocDate(r.date, r.created_at, r.confirmed_at) },
      { key: 'party', label: this.t('q_doc_party') }
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right', value: r => this.fmtMoney(r.amount) });
    cols.push(
      { key: 'status', label: this.t('ledger_status'), value: r => this.qDocStatusLabel(r.status) },
      { key: 'handler', label: this.t('in_handler') }
    );
    return {
      title: this.t('q_tab_docs'),
      meta,
      columns: cols,
      rows,
      filename: `${this.t('q_tab_docs')}_${this.today().replace(/-/g, '')}.csv`
    };
  },

  async qDocsExport() {
    try { await this.qDocsPrepare(); } catch (e) { this.toast(e.message, 'error'); return; }
    const doc = this.qDocsDoc();
    this.qListCsv(doc);
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  async qDocsPrint() {
    try { await this.qDocsPrepare(); } catch (e) { this.toast(e.message, 'error'); return; }
    const doc = this.qDocsDoc();
    if (this.qScopeGuard(doc)) this.printDoc(doc);
  },

  qDocsPrepare() {
    return this.qDocsScopeRows().then(d => {
      this._qDocsExportRows = d.rows;
      this._qDocsExportVp = d.vp;
      this._qDocsScopeLabel = d.label;
    });
  },

  qDocsReload() {
    clearTimeout(this._qDocsTimer);
    this._qDocsTimer = setTimeout(() => {
      this.getTableState('docs').page = 1;
      this.qDocsTable();
    }, 260);
  },

  // 重置单据查询筛选
  qDocsReset() {
    ['q_d_keyword', 'q_d_type', 'q_d_status', 'q_d_start', 'q_d_end'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    this.qDocsReload();
  },

  async qDocsTable() {
    if (!document.getElementById('q_docs_scroll')) return;
    const tid = 'docs';
    const st = this.getTableState(tid);
    const p = this.qDocsParams(st);
    // 换页/换筛选后清空勾选：避免「看不见的选中」被批量操作误伤
    this.batchPicksClear('q');
    this._qDocsSeq = (this._qDocsSeq || 0) + 1;
    const seq = this._qDocsSeq;
    try {
      const d = await this.api('/api/query/docs?' + p.toString());
      if (seq !== this._qDocsSeq) return;
      this.qDocsRender(d);
    } catch (e) {
      const el = document.getElementById('q_docs_scroll');
      if (el) el.innerHTML = `${this.emptyState(this.docEsc(e.message))}`;
    }
  },

  qDocsRender(d) {
    const tid = 'docs';
    // 无价格权限时 totals 里没有 amount；单据卡复用同一判定
    const vp = 'amount' in (d.totals || {});
    this._qPriceOn = vp;
    // 当前页数据缓存给「当前页」范围复用，避免打印/导出再发一次请求
    this._qDocsData = d;
    this._qDocsPageRows = d.rows || [];
    this._qDocsPageVp = vp;
    this._qDocsTotal = d.total;
    const esc = this.docEsc.bind(this);
    const cols = [
      { key: 'doc_no', label: this.t('ledger_doc'), clip: 'q-h-w-doc' },
      { key: 'doc_type', label: this.t('q_doc_type'), align: 'center', tight: true },
      { key: 'date', label: this.t('ledger_date') },
      { key: 'party', label: this.t('q_doc_party'), clip: 'q-h-w-doc' },
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right' });
    cols.push(
      { key: 'status', label: this.t('ledger_status'), align: 'center', tight: true },
      { key: 'handler', label: this.t('in_handler'), clip: 'q-h-w-handler' }
    );
    const picks = this.qPicks();
    const allOn = d.rows.length > 0 && d.rows.every(r => picks.has(r.doc_no));
    const pickCol = `<th class="pu-batch-col"><input type="checkbox" data-q-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''} data-q-change="qPickAll"></th>`;
    const head = pickCol + cols.map(c => {
      const th = this.sortTh(c.label, c.key, tid, c.align);
      return c.tight ? th.replace('<th ', '<th data-tight="1" ') : th;
    }).join('');

    let tbody = '';
    if (!d.rows.length) tbody = this.emptyRow(cols.length + 1);
    else {
      tbody = d.rows.map(r => {
        const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-q-pick="${esc(r.doc_no)}" aria-label="${this.t('pu_batch_col')}"${picks.has(r.doc_no) ? ' checked' : ''} data-q-change="qPickToggle"></td>`;
        const cells = [
          `<td title="${esc(r.doc_no)}"><button type="button" class="pu-lk${r.status === 'voided' ? ' is-voided' : ''}"><span class="q-h-clip q-h-w-doc">${esc(r.doc_no)}</span></button></td>`,
          `<td class="text-center">${this.qDocTypeBadge(r.doc_type)}</td>`,
          `<td>${this.fmtDocDate(r.date, r.created_at, r.confirmed_at)}</td>`,
          `<td title="${esc(r.party)}"><span class="q-h-clip q-h-w-doc">${esc(r.party)}</span></td>`,
        ];
        if (vp) cells.push(`<td class="text-right">${r.amount == null ? '–' : this.fmtMoney(r.amount)}</td>`);
        cells.push(
          `<td class="text-center">${this.qDocStatusBadge(r.status)}</td>`,
          `<td title="${esc(r.handler)}"><span class="q-h-clip q-h-w-handler">${esc(r.handler)}</span></td>`
        );
        return `<tr class="q-row${r.status === 'voided' ? ' is-voided' : ''}" data-key="${esc(r.doc_no)}" data-q-act="qDocsCardOpen" data-q-p1="${esc(r.doc_no)}" data-q-p2="${r.source}">${pickTd}${cells.join('')}</tr>`;
      }).join('');
    }
    const t = d.totals || {};
    const kpis = [[this.t('q_doc_count'), d.total]];
    if (vp) kpis.push([this.t('q_doc_amount'), t.amount == null ? '–' : this.fmtMoney(t.amount)]);
    document.getElementById('q_docs_kpis').innerHTML = kpis.map(k => `<div class="pu-kpi"><small>${k[0]}</small><strong>${k[1]}</strong></div>`).join('');
    document.getElementById('q_docs_scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    document.getElementById('q_docs_pager').innerHTML = this.puPagerHtml(tid, d.total);
    this.pinPager('q_docs_pager');
    this.qDocsBatchRender();
    this.qInsRemark('docs');
  },

  // ========== 单据查询：批量勾选（导出 / 打印所选） ==========
  qPicks() { return this.batchPicks('q'); },
  qPickRows() {
    const p = this.qPicks();
    return (this._qDocsPageRows || []).filter(r => p.has(r.doc_no));
  },
  qPickToggle(no, on) {
    const p = this.qPicks();
    if (on) p.add(no); else p.delete(no);
    this.qDocsBatchRender();
  },
  qPickAll(on) {
    const p = this.qPicks();
    (this._qDocsPageRows || []).forEach(r => { if (on) p.add(r.doc_no); else p.delete(r.doc_no); });
    if (this._qDocsData) this.qDocsRender(this._qDocsData);
  },
  qDocsBatchRender() {
    this.batchRender('q', this.qPicks().size, [
      { act: 'batch-export', label: this.t('pu_batch_export') },
      { act: 'batch-print', label: this.t('pu_batch_print') },
    ]);
  },
  qBatchAction(name) {
    if (name === 'batch-clear') {
      this.batchPicksClear('q');
      if (this._qDocsData) this.qDocsRender(this._qDocsData);
      return;
    }
    const rows = this.qPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return; }
    const doc = this.qDocsDoc({
      rows,
      vp: rows.some(r => 'amount' in r),
      scopeLabel: this.t('pu_batch_selected', { n: rows.length }),
    });
    if (name === 'batch-export') {
      this.qListCsv(doc);
      this.toast(this.t('doc_export_done', { name: doc.filename }));
    } else if (name === 'batch-print') {
      this.printDoc(doc);
    }
  },

  // 各模块只读详情接口：单据卡 / 单据查询卡 / 关联单据共用同一入口
  qDocFetch(source, no) {
    if (source === 'stocktake') return this.api('/api/stocktakes/' + encodeURIComponent(no));
    if (source === 'returns') return this.api('/api/returns/docs/' + encodeURIComponent(no));
    if (source === 'outbound') return this.api('/api/outbound-docs/' + encodeURIComponent(no));
    return this.api('/api/inbound-docs/' + encodeURIComponent(no));
  },

  qDocTypeOf(source, d) {
    if (!d) return '';
    if (source === 'stocktake') return '盘点单';
    if (source === 'returns') return d.sub_type || '';
    return d.txn_type || '';
  },

  qDocStatusOf(source, d) {
    if (!d) return '';
    if (source === 'stocktake') return d.status === 'confirmed' ? 'posted' : d.status;
    return d.status;
  },

  qDocKindOf(source, d) {
    const type = this.qDocTypeOf(source, d);
    if (type === '采购退货' || type === '零星退货' || type === '领料退库') return 'returns';
    return source === 'stocktake' ? 'stocktake' : source;
  },

  // 单据查询：点行开卡（不跳页），页签 = 基本信息 / 单据明细 / 关联单据
  async qDocsCardOpen(no, source) {
    if (!no) return;
    const insp = document.getElementById('q_docs_insp');
    if (!insp) return;
    if (this._qDocsCard && this._qDocsCard.key === no && !insp.hidden) return;
    const st = {
      key: no,
      source: this.qDocSourceOf(no) === 'returns' ? 'returns' : (source || this.qDocSourceOf(no)),
      tab: 'lines',
      expanded: false,
      docNo: '', docExpanded: false,
    };
    this._qDocsCardData = null;
    this._qDocsCardRows = [];
    this.getTableState('qdocs_lines').page = 1;
    if (!this.qInsOpenDom('docs', st)) return;
    this.qDocsCardRender();
    this._qDocsCardSeq = (this._qDocsCardSeq || 0) + 1;
    const seq = this._qDocsCardSeq;
    let d = null;
    try { d = await this.qDocFetch(st.source, no); } catch (_) { d = null; }
    if (seq !== this._qDocsCardSeq || !this._qDocsCard || this._qDocsCard.key !== no) return;
    this._qDocsCardData = d;
    this._qDocsCardRows = (d && d.lines) || [];
    this.qDocsCardRender();
  },

  qDocsCardRender() {
    const box = document.getElementById('q_docs_insp');
    const st = this._qDocsCard;
    if (!box || !st) return;
    const d = this._qDocsCardData;
    const sc = st.source;
    // 页签与业务模块详情对齐：明细 → 关联单据 → 操作日志（基本信息不再是页签，meta 常驻头部）
    if (!['lines', 'related', 'logs'].includes(st.tab)) st.tab = 'lines';
    const lines = (d && d.lines) || [];
    const logs = (d && d.logs) || [];
    const head = this.qInsShell('docs', {
      kicker: d ? this.docEsc(this.qDocTypeLabel(this.qDocTypeOf(sc, d))) : '',
      title: this.docEsc(st.key) + ' ' + this.docRevisionBadge(st.key),
      badge: d ? this.qDocStatusBadge(this.qDocStatusOf(sc, d)) : '',
      meta: d ? this.qDocMetaHtml(sc, d) : '',
      note: d && this.qDocStatusOf(sc, d) === 'voided' ? this.docVoidBannerHtml(d) : '',
      tabs: [
        { k: 'lines', label: this.t('q_tab_lines'), n: lines.length },
        { k: 'related', label: this.t('q_related_docs') },
        { k: 'logs', label: this.t('pu_tab_logs'), n: logs.length },
      ],
      active: st.tab,
      expanded: st.expanded,
      headExtra: this.docNavHtml(),
    });
    if (!d) {
      box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'docs' }) + head + `<div class="pu-dpanel">${this.emptyState(this.t('q_loading'))}</div></div>`;
      return;
    }
    // 窄卡 = 搜索 + 计数 + 手风琴摘要 5 行 + 查看全部（与业务模块明细页签同形态）；
    // 展开 = 完整可排序表格 + 分页
    let body;
    if (st.tab === 'lines') {
      if (st.expanded) {
        body = this.qDocLinesTableHtml(sc, d, 'qdocs_lines');
      } else {
        const kw = st.lq || '';
        const f = kw ? lines.filter(l => this.matchKeywords([l.code, l.material_name, l.material_spec, l.material_brand, l.remarks], kw)) : lines;
        body = `<div class="pu-lqtoolbar">
            <input id="q_docs_lqi" type="search" value="${this.docEsc(kw)}" placeholder="${this.t('pu_inline_search_ph')}" aria-label="${this.t('pu_inline_search_ph')}" data-q-input="qDocLinesQuery">
          </div>`
          + (lines.length ? `<p class="pu-cnt">${this.t('pu_shown_count', { shown: Math.min(5, f.length), total: f.length })}</p>` : '')
          + (f.length
            ? this.qDocLinesAccHtml(f.slice(0, 5), sc, d) + (f.length > 5 ? `<button type="button" class="btn btn-outline btn-sm pu-more" data-q-act="qInsViewAll" data-q-p1="docs" data-q-p2="lines">${this.t('q_view_all_count', { n: f.length })}</button>` : '')
            : `<div class="pu-empty">${this.t('pu_no_lines')}</div>`);
      }
    } else if (st.tab === 'related') {
      body = this.qRelatedHtml(d)
        + (sc === 'stocktake' && d.summary ? `<div class="u-muted-xs-mt-10">${this.t('st_gain')}: ${d.summary.gain_qty} · ${this.t('st_loss')}: ${d.summary.loss_qty}</div>` : '');
    } else {
      body = this.qDocLogsHtml(sc, d);
    }
    box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'docs' }) + head
      + `<div class="pu-dpanel">${body}</div></div>`
      + `<div class="pu-insp-foot" role="toolbar" aria-label="${this.t('doc_actions_bar')}"><button class="btn btn-primary" data-q-act="qOpenModuleDoc" data-q-p1="${this.qDocKindOf(sc, d)}" data-q-p2="${this.docEsc(st.key)}">${this.t('q_open_module')}</button></div>`;
  },

  // 单据明细页签的行内搜索：只重渲染页签正文并回焦，和入库/出库明细搜索一致
  qDocLinesQuery(v) {
    const st = this._qDocsCard;
    if (!st) return;
    st.lq = v || '';
    this.qDocsCardRender();
    this.focusEnd('q_docs_lqi');
  },

  // 单据常驻字段（类型/状态在头部，meta 只放字段，与业务模块详情同口径）
  qDocMetaRows(source, d) {
    const esc = this.docEsc.bind(this);
    const isSt = source === 'stocktake';
    const isRet = source === 'returns';
    const party = isSt ? '' : (isRet ? (d.party || '') : (d.supplier || [d.destination, d.receiver].filter(Boolean).join(' / ')));
    const vp = this.qDocHasPrice(source, d);
    const amount = isRet && d.summary && d.summary.total_amount != null ? d.summary.total_amount : this.qDocAmount(d);
    const rows = [
      [this.t('ledger_date'), esc(this.fmtDocDate(d.date, d.created_at, d.confirmed_at) || '–')],
      [this.t('q_doc_party'), esc(party || '–')],
      [this.t('in_handler'), esc(d.handler || '–')],
    ];
    if (vp && !isSt) rows.push([this.t('ledger_amount'), this.fmtMoney(amount)]);
    if (d.remarks) rows.push([this.t('in_remarks'), esc(d.remarks)]);
    return rows;
  },

  qDocMetaHtml(source, d) {
    return this.qDocMetaRows(source, d).map(x => `<div><dt>${x[0]}</dt><dd>${x[1]}</dd></div>`).join('');
  },

  // 操作日志：各模块详情接口已返回 logs，按单据来源复用该模块的日志渲染（动作标签口径一致）
  qDocLogsHtml(source, d) {
    const logs = (d && d.logs) || [];
    if (source === 'stocktake') return this.stLogsPanel(logs);
    if (source === 'outbound' || (source === 'returns' && d.ledger === 'outbound')) return this.obLogsPanel(logs);
    return this.ibLogsPanel(logs);
  },

  // ========== 板块 5：领用人查询 ==========
  qBoardReceivers(panel) {
    panel.innerHTML = `<div id="q-rcv">
      <div class="pu-toolbar">
        <div class="pu-filter-inner">
          <div class="pu-search u-search-flex">
            ${this.icon('search')}
            <input id="q_r_kw" autocomplete="off" placeholder="${this.t('q_rcv_search_ph')}" data-q-input="qReceiversFilter">
          </div>
          ${this.dateRangeHtml({ fromId: 'q_r_start', toId: 'q_r_end', onChange: 'App.qReceiversFilter()', label: this.t('ledger_date') })}
          <span class="pu-filter-actions">
            <button type="button" class="btn btn-outline btn-sm" data-q-act="qReceiversReset" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
          </span>
        </div>
        <div class="pu-head-actions">
          <button class="btn btn-outline" data-q-act="qReceiversExport">${this.t('doc_export')}</button>
          <button class="btn btn-outline" data-q-act="qReceiversPrint">${this.t('doc_print')}</button>
        </div>
      </div>
      <div class="u-tip-box u-mb-10">${this.t('q_rcv_rule')}</div>
      <div id="qrcv-batch" class="pu-batch" hidden></div>
      <div class="pu-split q-ins-split" id="q_rcv_split">
        <section class="pu-list u-min-w-0">
          <div class="data-scroll" id="q_rcv_scroll"></div>
          <div class="pu-pager" id="q_rcv_pager"></div>
        </section>
        <aside class="pu-insp q-ins-insp q-ins-main" id="q_rcv_insp" hidden aria-label="${this.t('q_rcv_docs_title')}"></aside>
        <aside class="pu-insp q-ins-insp q-ins-doc" id="q_doc_insp" hidden aria-label="${this.t('q_doc_head')}"></aside>
      </div>
    </div>`;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['receivers'] = () => this.qReceiversLoad();
    this._tableRenderers['qrcv_docs'] = () => this.qRcvCardRender();
    this._tableRenderers['qrcv_mats'] = () => this.qRcvCardRender();
    // 全局搜索点领用人结果：先按姓名过滤列表，再打开其详情卡
    const focus = this._qRcvFocus;
    this._qRcvFocus = null;
    const kwEl = document.getElementById('q_r_kw');
    if (focus && kwEl) kwEl.value = focus;
    this.qReceiversLoad();
    if (focus) this.qReceiverDetail(focus);
  },

  qReceiversFilter() {
    clearTimeout(this._qRcvTimer);
    this._qRcvTimer = setTimeout(() => {
      this.getTableState('receivers').page = 1;
      this.qReceiversLoad();
    }, 260);
  },

  // 重置领用人查询筛选
  qReceiversReset() {
    ['q_r_kw', 'q_r_start', 'q_r_end'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    this.qReceiversFilter();
  },

  async qReceiversLoad() {
    const scroll = document.getElementById('q_rcv_scroll');
    if (scroll) scroll.innerHTML = `${this.emptyState(this.t('q_loading'))}`;
    const tid = 'receivers';
    const st = this.getTableState(tid);
    const p = new URLSearchParams();
    const kw = (document.getElementById('q_r_kw')?.value || '').trim();
    const from = document.getElementById('q_r_start')?.value || '';
    const to = document.getElementById('q_r_end')?.value || '';
    p.set('page', String(st.page));
    p.set('pageSize', String(st.pageSize));
    if (st.sortKey) { p.set('sortKey', st.sortKey); p.set('sortDir', st.sortDir); }
    if (kw) p.set('keyword', kw);
    if (from) p.set('startDate', from);
    if (to) p.set('endDate', to);
    this._qRcvSeq = (this._qRcvSeq || 0) + 1;
    const seq = this._qRcvSeq;
    try {
      const d = await this.api('/api/query/receivers?' + p.toString());
      if (seq !== this._qRcvSeq) return;
      this._qRcvData = d.rows || [];
      this._qRcvTotal = Number(d.total || this._qRcvData.length);
      this.batchPicksClear('qrcv');
      this.qReceiversTable();
    } catch (e) {
      if (scroll) scroll.innerHTML = `${this.emptyState(this.docEsc(e.message))}`;
    }
  },

  // 领用人当前筛选 + 排序的全量行（列表与导出共用）
  qReceiversRows() {
    const data = this._qRcvData || [];
    const st = this.getTableState('receivers');
    const vp = data.length ? ('amount' in data[0]) : false;
    if (data.length) this._qPriceOn = vp;
    return { st, vp, sorted: this.sortData(data, st.sortKey, st.sortDir) };
  },

  qReceiversDoc(allRows) {
    const { vp } = this.qReceiversRows();
    const sorted = allRows ? this.sortData(allRows, this.getTableState('receivers').sortKey, this.getTableState('receivers').sortDir)
                           : this.sortData(this._qRcvData || [], this.getTableState('receivers').sortKey, this.getTableState('receivers').sortDir);
    const val = id => (document.getElementById(id)?.value || '').trim();
    const meta = this.qExportMeta([
      [this.t('q_keyword'), val('q_r_kw')],
      [this.t('ledger_start'), val('q_r_start')],
      [this.t('ledger_end'), val('q_r_end')]
    ], sorted.length);
    const cols = [
      { key: 'receiver', label: this.t('out_receiver') },
      { key: 'doc_count', label: this.t('q_rcv_docs'), align: 'right' },
      { key: 'material_kinds', label: this.t('q_rcv_kinds'), align: 'right' },
      { key: 'out_qty', label: this.t('q_rcv_out_qty'), align: 'right' },
      { key: 'returned_qty', label: this.t('q_rcv_returned'), align: 'right' },
      { key: 'net_qty', label: this.t('q_rcv_net'), align: 'right' }
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('q_rcv_amount'), align: 'right', value: r => this.fmtMoney(r.amount || 0) });
    cols.push({ key: 'last_date', label: this.t('q_rcv_last'), value: r => this.fmtDate(r.last_date) });
    return {
      title: this.t('q_tab_receivers'),
      meta,
      columns: cols,
      rows: sorted,
      filename: `${this.t('q_tab_receivers')}_${this.today().replace(/-/g, '')}.csv`
    };
  },

  async qReceiversFetchAll() {
    const p = new URLSearchParams();
    const kw = (document.getElementById('q_r_kw')?.value || '').trim();
    const from = document.getElementById('q_r_start')?.value || '';
    const to = document.getElementById('q_r_end')?.value || '';
    p.set('page', '1');
    p.set('pageSize', '0'); // 后端 paging() 把 0 解释为 MAX_PAGE_SIZE(10000)
    if (kw) p.set('keyword', kw);
    if (from) p.set('startDate', from);
    if (to) p.set('endDate', to);
    const d = await this.api('/api/query/receivers?' + p.toString());
    const rows = d.rows || [];
    // 截断检测：后端 MAX_PAGE_SIZE=10000，如果返回条数等于它说明被截断了
    const MAX = 10000;
    if (rows.length >= MAX) {
      this.toast(`⚠ 已导出前 ${MAX} 条，数据可能被截断，请缩小筛选范围`, 'warn');
    }
    return rows;
  },

  async qReceiversExport() {
    try {
      const all = await this.qReceiversFetchAll();
      const doc = this.qReceiversDoc(all);
      this.qListCsv(doc);
      this.toast(this.t('doc_export_done', { name: doc.filename }));
    } catch (e) {
      this.toast(this.docEsc(e.message), 'error');
    }
  },

  async qReceiversPrint() {
    try {
      const all = await this.qReceiversFetchAll();
      this.printDoc(this.qReceiversDoc(all));
    } catch (e) {
      this.toast(this.docEsc(e.message), 'error');
    }
  },

  // ========== 领用人查询：批量勾选（打印/导出所选领用人的单据明细） ==========
  qRcvPicks() { return this.batchPicks('qrcv'); },
  qRcvPickRows() {
    const p = this.qRcvPicks();
    return (this._qRcvData || []).filter(r => p.has(String(r.receiver)));
  },
  qRcvPickToggle(name, on) {
    const p = this.qRcvPicks();
    if (on) p.add(String(name)); else p.delete(String(name));
    this.qReceiversTable();
  },
  qRcvPickAll(on) {
    const p = this.qRcvPicks();
    const { st, sorted } = this.qReceiversRows();
    this.paginate(sorted, st.page, st.pageSize).forEach(r => {
      if (on) p.add(String(r.receiver)); else p.delete(String(r.receiver));
    });
    this.qReceiversTable();
  },
  qRcvBatchRender() {
    this.batchRender('qrcv', this.qRcvPicks().size, [
      { act: 'batch-export', label: this.t('pu_batch_export') },
      { act: 'batch-print', label: this.t('pu_batch_print') },
    ]);
  },
  // 勾选领用人逐人拉详情，组成「一人一份」的打印文档（领用单据明细 + 汇总）
  async qRcvBatchDocs() {
    const rows = this.qRcvPickRows();
    if (!rows.length) { this.toast(this.t('pu_batch_none'), 'warning'); return []; }
    const docs = [];
    for (const r of rows) {
      let d = null;
      try { d = await this.api('/api/query/receivers/' + encodeURIComponent(r.receiver)); }
      catch (e) { this.toast(`${r.receiver}: ${e.message}`, 'error'); continue; }
      const sum = (d && d.summary) || {};
      const vp = 'amount' in sum;
      const cols = [
        { key: 'doc_no', label: this.t('ledger_doc') },
        { key: 'kind', label: this.t('q_col_biz'), value: x => x.kind === 'return' ? this.t('out_return') : this.t('out_normal') },
        { key: 'date', label: this.t('ledger_date'), value: x => this.fmtDocDate(x.date, x.created_at, x.confirmed_at) },
        { key: 'qty', label: this.t('q_qty'), align: 'right' },
      ];
      if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right', value: x => this.fmtMoney(x.amount || 0) });
      cols.push({ key: 'status', label: this.t('ledger_status'), align: 'center', value: x => x.voided ? this.t('ledger_voided') : this.t('ledger_active') });
      docs.push({
        title: this.t('q_rcv_docs_title'),
        subtitle: r.receiver,
        meta: [
          [this.t('out_receiver'), r.receiver],
          [this.t('q_rcv_docs'), sum.doc_count == null ? r.doc_count : sum.doc_count],
          [this.t('q_rcv_kinds'), r.material_kinds == null ? '' : r.material_kinds],
          [this.t('q_rcv_out_qty'), sum.qty == null ? r.out_qty : sum.qty],
          [this.t('q_rcv_returned'), sum.returned_qty == null ? r.returned_qty : sum.returned_qty],
          [this.t('q_rcv_net'), sum.net_qty == null ? r.net_qty : sum.net_qty],
          ...(vp ? [[this.t('q_rcv_amount'), this.fmtMoney(sum.amount || r.amount || 0)]] : []),
        ],
        columns: cols,
        rows: (d && d.rows) || [],
        filename: `${this.t('q_rcv_docs_title')}_${r.receiver}_${this.today().replace(/-/g, '')}.csv`,
      });
    }
    return docs;
  },
  async qRcvBatchAction(name) {
    if (name === 'batch-clear') {
      this.batchPicksClear('qrcv');
      this.qReceiversTable();
      return;
    }
    const docs = await this.qRcvBatchDocs();
    if (!docs.length) return;
    if (name === 'batch-export') {
      const rows = [];
      docs.forEach(doc => (doc.rows || []).forEach(x => rows.push(Object.assign({}, x, { __rcv: doc.subtitle }))));
      const csv = {
        title: this.t('q_rcv_docs_title'),
        meta: [[this.t('q_print_scope'), this.t('pu_batch_selected', { n: docs.length })]],
        columns: [{ key: '__rcv', label: this.t('q_batch_receiver') }].concat(docs[0].columns),
        rows,
        filename: `${this.t('q_rcv_docs_title')}_${this.today().replace(/-/g, '')}.csv`,
      };
      this.qListCsv(csv);
      this.toast(this.t('doc_export_done', { name: csv.filename }));
    } else if (name === 'batch-print') {
      this.printDocs(docs);
    }
  },

  qReceiversTable() {
    const data = this._qRcvData;
    if (!data || !document.getElementById('q_rcv_scroll')) return;
    const tid = 'receivers';
    const st = this.getTableState(tid);
    const vp = data.length ? ('amount' in data[0]) : false;
    if (data.length) this._qPriceOn = vp;
    const esc = this.docEsc.bind(this);
    // 后端已排序 + 分页，直接渲染当前页
    const pageData = data;
    const picks = this.qRcvPicks();
    const allOn = pageData.length > 0 && pageData.every(r => picks.has(String(r.receiver)));
    const pickTh = `<th class="pu-batch-col"><input type="checkbox" data-qrcv-all aria-label="${this.t('pu_batch_col')}"${allOn ? ' checked' : ''} data-q-change="qRcvPickAll"></th>`;

    const cols = [
      { key: 'receiver', label: this.t('out_receiver') },
      { key: 'doc_count', label: this.t('q_rcv_docs'), align: 'right' },
      { key: 'material_kinds', label: this.t('q_rcv_kinds'), align: 'right' },
      { key: 'out_qty', label: this.t('q_rcv_out_qty'), align: 'right' },
      { key: 'returned_qty', label: this.t('q_rcv_returned'), align: 'right' },
      { key: 'net_qty', label: this.t('q_rcv_net'), align: 'right' },
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('q_rcv_amount'), align: 'right' });
    cols.push({ key: 'last_date', label: this.t('q_rcv_last') });
    const head = pickTh + cols.map(c => this.sortTh(c.label, c.key, tid, c.align)).join('');

    let tbody = '';
    if (!pageData.length) tbody = this.emptyRow(cols.length + 1);
    else {
      tbody = pageData.map(r => {
        const pickTd = `<td class="pu-batch-col"><input type="checkbox" data-qrcv-pick="${esc(r.receiver)}" aria-label="${this.t('pu_batch_col')}"${picks.has(String(r.receiver)) ? ' checked' : ''} data-q-change="qRcvPickToggle"></td>`;
        const cells = [
          `<td title="${esc(r.receiver)}"><span class="q-h-clip q-h-w-party">${esc(r.receiver)}</span></td>`,
          `<td class="text-right">${r.doc_count}</td>`,
          `<td class="text-right">${r.material_kinds}</td>`,
          `<td class="text-right">${r.out_qty}</td>`,
          `<td class="text-right">${r.returned_qty == null ? '' : r.returned_qty}</td>`,
          `<td class="text-right"><strong>${r.net_qty}</strong></td>`,
        ];
        if (vp) cells.push(`<td class="text-right">${this.fmtMoney(r.amount || 0)}</td>`);
        cells.push(`<td>${esc(r.last_date)}</td>`);
        return `<tr class="q-row" data-key="${esc(r.receiver)}" data-q-act="qReceiverDetail" data-q-p1="${esc(r.receiver)}">${pickTd}${cells.join('')}</tr>`;
      }).join('');
    }
    document.getElementById('q_rcv_scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    document.getElementById('q_rcv_pager').innerHTML = this.puPagerHtml(tid, this._qRcvTotal || data.length);
    this.pinPager('q_rcv_pager');
    this.qRcvBatchRender();
    this.qInsRemark('receivers');
  },

  // 领用人：点行开卡（不跳页），页签 = 领用单据 / 物料构成（基本信息固定在头部 meta）
  async qReceiverDetail(name) {
    if (!name) return;
    const insp = document.getElementById('q_rcv_insp');
    if (!insp) return;
    if (this._qRcvCard && this._qRcvCard.key === name && !insp.hidden) return;
    const st = { key: name, tab: 'docs', expanded: false, docNo: '', docExpanded: false };
    this._qRcvCardData = null;
    if (!this.qInsOpenDom('receivers', st)) return;
    this.qRcvCardRender();
    this._qRcvCardSeq = (this._qRcvCardSeq || 0) + 1;
    const seq = this._qRcvCardSeq;
    let d = null;
    try { d = await this.api('/api/query/receivers/' + encodeURIComponent(name)); } catch (_) { d = null; }
    if (seq !== this._qRcvCardSeq || !this._qRcvCard || this._qRcvCard.key !== name) return;
    this._qRcvCardData = d;
    this.qRcvCardRender();
  },

  qRcvCardRender() {
    const box = document.getElementById('q_rcv_insp');
    const st = this._qRcvCard;
    if (!box || !st) return;
    const d = this._qRcvCardData;
    const docs = (d && d.rows) || [];
    const mats = (d && d.materials) || [];
    if (st.tab !== 'docs' && st.tab !== 'mats') st.tab = 'docs';
    const head = this.qInsShell('receivers', {
      kicker: this.t('out_receiver'),
      title: this.docEsc(st.key),
      meta: d ? this.qRcvMetaHtml(d.summary || {}) : '',
      note: d ? `<div class="u-muted-sm">${this.t('q_rcv_rule')}</div>` : '',
      tabs: [
        { k: 'docs', label: this.t('q_rcv_docs_title'), n: docs.length },
        { k: 'mats', label: this.t('q_tab_materials'), n: mats.length },
      ],
      active: st.tab,
      expanded: st.expanded,
    });
    if (!d) {
      box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'receivers' }) + head + `<div class="pu-dpanel">${this.emptyState(this.t('q_loading'))}</div></div>`;
      return;
    }
    // 同上：展开态保留页签，只把当前页签切成完整表格（+分页），不纵向堆叠
    const limit = st.expanded ? 0 : 5;
    const body = st.tab === 'mats' ? this.qRcvMatsHtml(mats, limit) : this.qRcvDocsHtml(docs, limit);
    // 底栏与其余详情卡同高：导出/打印只作用于当前领用人（复用批量「一人一份」的数据构造）
    box.innerHTML = '<div class="pu-insp-body">' + this.qMbackHtml({ act: 'qInsClose', p1: 'receivers' }) + head + `<div class="pu-dpanel">${body}</div></div>`
      + `<div class="pu-insp-foot" role="toolbar" aria-label="${this.t('doc_actions_bar')}">
        <button type="button" class="btn btn-outline" data-q-act="qRcvCardExport">${this.t('doc_export')}</button>
        <button type="button" class="btn btn-outline" data-q-act="qRcvCardPrint">${this.t('doc_print')}</button>
      </div>`;
  },

  // 当前领用人的「一人一份」单据载荷：字段口径与批量导出/打印完全一致
  qRcvCardDoc() {
    const st = this._qRcvCard;
    const d = this._qRcvCardData;
    if (!st || !d) return null;
    const sum = d.summary || {};
    const vp = 'amount' in sum;
    const row = (this._qRcvData || []).find(x => x.receiver === st.key) || {};
    const cols = [
      { key: 'doc_no', label: this.t('ledger_doc') },
      { key: 'kind', label: this.t('q_col_biz'), value: x => x.kind === 'return' ? this.t('out_return') : this.t('out_normal') },
      { key: 'date', label: this.t('ledger_date'), value: x => this.fmtDocDate(x.date, x.created_at, x.confirmed_at) },
      { key: 'qty', label: this.t('q_qty'), align: 'right' },
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right', value: x => this.fmtMoney(x.amount || 0) });
    cols.push({ key: 'status', label: this.t('ledger_status'), align: 'center', value: x => x.voided ? this.t('ledger_voided') : this.t('ledger_active') });
    return {
      title: this.t('q_rcv_docs_title'),
      subtitle: st.key,
      meta: [
        [this.t('out_receiver'), st.key],
        [this.t('q_rcv_docs'), sum.doc_count == null ? row.doc_count : sum.doc_count],
        [this.t('q_rcv_kinds'), row.material_kinds == null ? '' : row.material_kinds],
        [this.t('q_rcv_out_qty'), sum.qty == null ? row.out_qty : sum.qty],
        [this.t('q_rcv_returned'), sum.returned_qty == null ? row.returned_qty : sum.returned_qty],
        [this.t('q_rcv_net'), sum.net_qty == null ? row.net_qty : sum.net_qty],
        ...(vp ? [[this.t('q_rcv_amount'), this.fmtMoney(sum.amount || row.amount || 0)]] : []),
      ],
      columns: cols,
      rows: d.rows || [],
      filename: `${this.t('q_rcv_docs_title')}_${st.key}_${this.today().replace(/-/g, '')}.csv`,
    };
  },

  qRcvCardExport() {
    const doc = this.qRcvCardDoc();
    if (!doc) return;
    this.qListCsv({ title: doc.title, meta: doc.meta, columns: doc.columns, rows: doc.rows, filename: doc.filename });
    this.toast(this.t('doc_export_done', { name: doc.filename }));
  },

  qRcvCardPrint() {
    const doc = this.qRcvCardDoc();
    if (!doc) return;
    this.printDocs([doc]);
  },

  qRcvMetaHtml(s) {
    // 无价格权限时 summary 里没有 amount
    const vp = 'amount' in s;
    const st = this._qRcvCard || {};
    const row = (this._qRcvData || []).find(x => x.receiver === st.key) || {};
    const esc = this.docEsc.bind(this);
    const meta = [
      [this.t('q_rcv_docs'), s.doc_count || 0],
      [this.t('q_rcv_kinds'), row.material_kinds == null ? '–' : row.material_kinds],
      [this.t('q_rcv_out_qty'), s.qty || 0],
      ...(vp ? [[this.t('q_rcv_amount'), this.fmtMoney(s.amount || 0)]] : []),
      [this.t('q_rcv_last'), esc(row.last_date || '–')],
      [this.t('q_rcv_returned'), s.returned_qty || 0],
      [this.t('q_rcv_net'), `<strong>${s.net_qty || 0}</strong>`],
    ];
    return meta.map(x => `<div><dt>${x[0]}</dt><dd>${x[1]}</dd></div>`).join('');
  },

  qRcvDocsHtml(rows, limit) {
    // 详情汇总里没有 amount 即无价格权限（rows 可能为空，统一看 summary）
    const vp = 'amount' in (((this._qRcvCardData || {}).summary) || {});
    const esc = this.docEsc.bind(this);
    const tid = 'qrcv_docs';
    const more = limit && rows.length > limit
      ? `<button type="button" class="btn btn-outline btn-sm pu-more" data-q-act="qInsViewAll" data-q-p1="receivers" data-q-p2="docs">${this.t('q_view_all_count', { n: rows.length })}</button>` : '';
    // 收起态：手风琴行（单号 + 日期 + 数量），点开看业务类型/金额/状态
    if (limit) {
      const items = rows.slice(0, limit).map(x => ({
        title: `<strong>${esc(x.doc_no)}</strong> <span class="pu-mu">${esc(this.fmtDocDate(x.date, x.created_at, x.confirmed_at) || '')}</span>`,
        qty: `${x.qty}`,
        detail: `<div>${this.t('q_col_biz')} ${x.kind === 'return' ? this.t('out_return') : this.t('out_normal')}</div>`
          + (vp ? `<div>${this.t('ledger_amount')} ${this.fmtMoney(x.amount || 0)}</div>` : '')
          + `<div>${this.t('ledger_status')} ${this.qDocStatusBadge(x.status)}</div>`,
      }));
      return (items.length ? this.qAccListHtml(items) : `<div class="pu-empty">${this.t('q_no_data')}</div>`) + more;
    }
    const ps = this.detailTableState(tid, rows.length);
    const sorted = this.sortData(rows, ps.sortKey, ps.sortDir);
    const shown = this.paginate(sorted, ps.page, ps.pageSize);
    const cols = [
      { key: 'doc_no', label: this.t('ledger_doc'), render: x => `<button class="pu-lk${x.status === 'voided' ? ' is-voided' : ''}" data-q-act="qCardDocOpen" data-q-p1="${esc(x.doc_no)}" data-q-p2="outbound">${esc(x.doc_no)}</button>` },
      { key: 'kind', label: this.t('q_col_biz'), align: 'center', render: x => (x.kind === 'return' ? `<span class="badge badge-warning">${this.t('out_return')}</span>` : `<span class="badge badge-muted">${this.t('out_normal')}</span>`) },
      { key: 'date', label: this.t('ledger_date'), render: x => esc(this.fmtDocDate(x.date, x.created_at, x.confirmed_at)) },
      { key: 'qty', label: this.t('q_qty'), align: 'right', render: x => x.qty },
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right', render: x => this.fmtMoney(x.amount || 0) });
    cols.push({ key: 'status', label: this.t('ledger_status'), align: 'center', render: x => this.qDocStatusBadge(x.status) });
    const head = cols.map(c => this.sortTh(c.label, c.key, tid, c.align)).join('');
    const body = shown.map(x => `<tr${x.status === 'voided' ? ' class="is-voided"' : ''}>` + cols.map(c => `<td class="${this.colAlignClass(c.align)}">${c.render(x)}</td>`).join('') + '</tr>').join('');
    const pager = `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>`;
    return `<div class="table-wrap"><table class="q-flow"><thead><tr>${head}</tr></thead><tbody>${body || this.emptyRow(cols.length, this.t('q_no_data'), { cls: 'text-center' })}</tbody></table></div>${pager}`;
  },

  qRcvMatsHtml(mats, limit) {
    const vp = 'amount' in (((this._qRcvCardData || {}).summary) || {});
    const esc = this.docEsc.bind(this);
    const tid = 'qrcv_mats';
    const more = limit && mats.length > limit
      ? `<button type="button" class="btn btn-outline btn-sm pu-more" data-q-act="qInsViewAll" data-q-p1="receivers" data-q-p2="mats">${this.t('q_view_all_count', { n: mats.length })}</button>` : '';
    // 收起态：与单据明细同一手风琴形态（编码 + 名称 + 规格 / 数量）
    if (limit) {
      const items = mats.slice(0, limit).map(m => ({
        title: `<strong>${esc(m.code)}</strong> ${esc(m.name || '')} <span class="pu-mu">${esc(m.spec || '')}</span>`,
        qty: `${m.qty}`,
        detail: `<div>${this.t('mat_category')} ${esc(m.category || '–')} · ${this.t('mat_brand')} ${esc(m.brand || '–')}</div>`
          + (vp ? `<div>${this.t('ledger_amount')} ${this.fmtMoney(m.amount || 0)}</div>` : ''),
      }));
      return (items.length ? this.qAccListHtml(items) : `<div class="pu-empty">${this.t('q_no_data')}</div>`) + more;
    }
    const ps = this.detailTableState(tid, mats.length);
    const sorted = this.sortData(mats, ps.sortKey, ps.sortDir);
    const shown = this.paginate(sorted, ps.page, ps.pageSize);
    const cols = [
      { key: 'code', label: this.t('mat_code'), render: m => esc(m.code) },
      { key: 'category', label: this.t('mat_category'), clip: m => esc(m.category || ''), render: m => esc(m.category || '') },
      { key: 'name', label: this.t('mat_name'), clip: m => esc(m.name), render: m => esc(m.name) },
      { key: 'spec', label: this.t('mat_spec'), clip: m => esc(m.spec || ''), render: m => esc(m.spec || '') },
      { key: 'brand', label: this.t('mat_brand'), clip: m => esc(m.brand || ''), render: m => esc(m.brand || '') },
      { key: 'qty', label: this.t('q_qty'), align: 'right', render: m => m.qty },
    ];
    if (vp) cols.push({ key: 'amount', label: this.t('ledger_amount'), align: 'right', render: m => this.fmtMoney(m.amount || 0) });
    const head = cols.map(c => this.sortTh(c.label, c.key, tid, c.align)).join('');
    const body = shown.map(m => '<tr>' + cols.map(c => `<td class="${this.colAlignClass(c.align)}"${c.clip ? ` title="${c.clip(m)}"` : ''}>${c.clip ? `<span class="q-h-clip q-h-w-name">${c.render(m)}</span>` : c.render(m)}</td>`).join('') + '</tr>').join('');
    const pager = `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, sorted.length)}</div>`;
    return `<div class="table-wrap"><table class="q-flow"><thead><tr>${head}</tr></thead><tbody>${body || this.emptyRow(cols.length, this.t('q_no_data'), { cls: 'text-center' })}</tbody></table></div>${pager}`;
  },

  // ========== 板块 6：库存分析 ==========
  // 子页签：概览（原有低库存/类别/趋势）/ 呆滞 / ABC / 周转率；不新增顶级页签
  qAnTabs() {
    return [
      ['overview', 'q_an_tab_overview'],
      ['stagnant', 'q_an_tab_stagnant'],
      ['abc', 'q_an_tab_abc'],
      ['turnover', 'q_an_tab_turnover'],
    ];
  },

  async qBoardAnalysis(panel) {
    if (!this._qAnTab) this._qAnTab = 'overview';
    panel.innerHTML = `<div id="q-analysis">
      <nav class="pu-viewtabs q-an-subtabs" id="q_an_tabs" role="tablist">
        ${this.qAnTabs().map(([k, label]) => `<button type="button" class="pu-viewtab" role="tab" data-an="${k}" aria-selected="${this._qAnTab === k}" data-q-act="qAnSwitch" data-q-p1="${k}">${this.t(label)}</button>`).join('')}
      </nav>
      <div id="q_an_body"></div>
    </div>`;
    return this.qAnRenderBody();
  },

  qAnSwitch(key) {
    if (!this.qAnTabs().some(t => t[0] === key)) return;
    this._qAnTab = key;
    document.querySelectorAll('#q_an_tabs .pu-viewtab').forEach(b => {
      b.setAttribute('aria-selected', String(b.dataset.an === key));
    });
    return this.qAnRenderBody();
  },

  qAnRenderBody() {
    const body = document.getElementById('q_an_body');
    if (!body) return;
    if (this._qAnTab === 'stagnant') return this.qAnStagnant(body);
    if (this._qAnTab === 'abc') return this.qAnAbc(body);
    if (this._qAnTab === 'turnover') return this.qAnTurnover(body);
    return this.qAnOverview(body);
  },

  // ---------- 概览 ----------
  async qAnOverview(panel) {
    panel.innerHTML = `<div id="q_an_overview">
      <div class="pu-kpis" id="q_an_kpis"></div>
      <div class="q-an-grid">
        <div class="q-an-card"><h3>${this.t('q_an_category')}</h3><div id="q_an_cat"></div></div>
        <div class="q-an-card"><h3>${this.t('q_an_trend')}</h3><div id="q_an_trend"></div></div>
      </div>
      <div class="q-an-card u-mb-3">
        <h3>${this.t('q_an_alerts')}</h3>
        <div id="q_an_alert_box"></div>
      </div>
    </div>`;
    const esc = this.docEsc.bind(this);
    let dash = null; let stock = [];
    try {
      const out = await Promise.all([this.api('/api/dashboard'), this.api('/api/stock-summary').catch(() => [])]);
      dash = out[0]; stock = out[1] || [];
    } catch (e) {
      document.getElementById('q_an_kpis').innerHTML = `${this.emptyState(esc(e.message))}`;
      return;
    }
    if (!document.getElementById('q_an_kpis')) return;
    // 无价格权限时 dashboard 不下发 total_value / category_values / 趋势金额
    const vp = 'total_value' in dash;
    const onHand = stock.reduce((s, m) => s + Number(m.on_hand || 0), 0);
    const lowList = stock.filter(m => m.stock_status && m.stock_status !== '正常'
      && !(Number(m.on_hand) === 0 && Number(m.min_stock) === 0));
    // 4 个指标卡：库存金额/总量、物料种类、低库存、本月出入库金额（无价格权限时改用笔数）
    const kpis = [];
    kpis.push(vp
      ? [this.t('stock_total_value'), this.fmtMoney(dash.total_value || 0)]
      : [this.t('stock_on_hand'), onHand]);
    kpis.push([this.t('stock_types'), dash.total_items || 0]);
    kpis.push([this.t('q_an_low'), lowList.length]);
    kpis.push(vp
      ? [this.t('q_an_month_io'), `${this.fmtMoney(dash.month_in_amount || 0)} / ${this.fmtMoney(dash.month_out_amount || 0)}`]
      : [this.t('dash_month_txn'), dash.month_txn_count || 0]);
    document.getElementById('q_an_kpis').innerHTML = kpis.map(k => `<div class="pu-kpi"><small>${k[0]}</small><strong>${k[1]}</strong></div>`).join('');

    // 类别分布 / 近 6 个月趋势均为金额口径：无价格权限时整块隐藏，不留空卡
    const grid = document.getElementById('q_an_cat')?.closest('.q-an-grid');
    if (!vp) {
      if (grid) grid.style.display = 'none';
    } else {
      const cats = dash.category_values || {};
      const list = Object.keys(cats).map(k => [k, Number(cats[k] || 0)]).sort((a, b) => b[1] - a[1]);
      const max = list.length ? list[0][1] : 0;
      document.getElementById('q_an_cat').innerHTML = list.length ? list.map(([n, v]) => `<div class="q-an-row">
        <span title="${esc(n)}" class="u-ellipsis">${esc(n)}</span>
        <span class="q-an-bar"><i style="width:${max ? Math.max(2, v / max * 100) : 0}%;background:var(--primary)"></i></span>
        <span class="text-right">${this.fmtMoney(v)}</span></div>`).join('') : `${this.emptyState(this.t('q_no_data'))}`;

      // 近 6 个月趋势：复用 months_trend
      const trend = dash.months_trend || [];
      const tmax = Math.max(1, ...trend.map(m => Math.max(Number(m.in_amount || 0), Number(m.out_amount || 0))));
      document.getElementById('q_an_trend').innerHTML = trend.length ? trend.map(m => `<div class="q-an-row">
        <span>${esc(m.label || '')}</span>
        <span class="u-flex-col-gap3">
          <span class="q-an-bar"><i style="width:${Number(m.in_amount || 0) / tmax * 100}%;background:var(--flow-in)"></i></span>
          <span class="q-an-bar"><i style="width:${Number(m.out_amount || 0) / tmax * 100}%;background:var(--flow-out)"></i></span>
        </span>
        <span class="text-right u-fs-11">${this.fmtMoney(m.in_amount || 0) + ' / ' + this.fmtMoney(m.out_amount || 0)}</span>
      </div>`).join('') : `${this.emptyState(this.t('q_no_data'))}`;
    }

    // 预警清单：低于安全库存（补货/缺货）
    const alertRows = lowList.slice().sort((a, b) => (a.on_hand - a.min_stock) - (b.on_hand - b.min_stock));
    document.getElementById('q_an_alert_box').innerHTML = alertRows.length
      ? `<div class="table-wrap"><table><thead><tr><th>${this.t('mat_code')}</th><th>${this.t('mat_name')}</th><th class="text-right">${this.t('q_qty')}</th><th class="text-right">${this.t('stock_min')}</th><th class="text-right">${this.t('q_an_gap')}</th><th class="text-center">${this.t('stock_status')}</th></tr></thead><tbody>${alertRows.map(m => `<tr class="q-row" data-q-act="qAlertOpen" data-q-p1="${esc(m.code)}">
        <td>${esc(m.code)}</td>
        <td title="${esc(m.name + (m.spec ? ' · ' + m.spec : ''))}"><span class="q-h-clip q-h-w-name">${esc(m.name)}${m.spec ? ' · ' + esc(m.spec) : ''}</span></td>
        <td class="text-right">${m.on_hand}</td>
        <td class="text-right">${m.min_stock}</td>
        <td class="text-right${(m.on_hand - m.min_stock) < 0 ? ' num-neg' : ''}">${(m.on_hand - m.min_stock).toFixed(2)}</td>
        <td class="text-center">${this.statusBadge(m.stock_status)}</td>
      </tr>`).join('')}</tbody></table></div>`
      : `${this.emptyState(this.t('q_an_no_alert'))}`;
  },


  // ---------- 呆滞分析 ----------
  qAnRangeOptions(cur) {
    return [['month', 'q_an_range_month'], ['3m', 'q_an_range_3m'], ['6m', 'q_an_range_6m'], ['12m', 'q_an_range_12m']]
      .map(([v, k]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${this.t(k)}</option>`).join('');
  },

  qAnDaysOptions(cur) {
    const fixed = [30, 60, 90, 180];
    const isFixed = fixed.includes(Number(cur));
    return fixed.map(n => `<option value="${n}"${isFixed && Number(cur) === n ? ' selected' : ''}>${n} ${this.t('q_an_days_unit')}</option>`).join('')
      + `<option value="custom"${isFixed ? '' : ' selected'}>${this.t('q_an_days_custom')}</option>`;
  },

  // 呆滞分段：阈值以上按 90/180/365 切档；阈值本身作为最低档下界
  qAnBucket(days, threshold) {
    if (days == null) return { label: this.t('q_an_never_out'), cls: 'badge-muted' };
    const cuts = [90, 180, 365].filter(n => n > threshold);
    let lo = threshold, hi = null;
    for (const c of cuts) { if (days < c) { hi = c; break; } lo = c; }
    const label = hi == null ? this.t('q_an_bucket_gt', { n: lo }) : this.t('q_an_bucket', { a: lo, b: hi });
    const cls = hi == null ? 'badge-danger' : (hi <= 180 ? 'badge-muted' : (hi <= 365 ? 'badge-warning' : 'badge-danger'));
    return { label, cls };
  },

  async qAnStagnant(body) {
    const st = this._qAnSt = this._qAnSt || { days: 90, data: null };
    const isFixed = [30, 60, 90, 180].includes(Number(st.days));
    body.innerHTML = `
      <div class="pu-toolbar"><div class="pu-filter-inner">
        <label for="q_an_days">${this.t('q_an_st_days')}</label>
        <select id="q_an_days" data-q-change="qAnStDays">${this.qAnDaysOptions(st.days)}</select>
        <input id="q_an_days_custom" type="number" min="1" max="3650" value="${isFixed ? '' : Number(st.days)}" placeholder="${this.t('q_an_days')}" class="pu-select-w90"${isFixed ? ' style="display:none"' : ''} data-q-change="qAnStCustom">
        <span class="pu-sep"></span>
        <span class="q-an-note u-m-0">${this.t('q_an_rule_stagnant')}</span>
      </div></div>
      <div class="pu-kpis" id="q_an_st_kpis"></div>
      <div id="q_an_st_table"></div>`;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['q_an_st'] = () => this.qAnLoadStagnant();
    await this.qAnLoadStagnant();
  },

  qAnStDays(v) {
    const inp = document.getElementById('q_an_days_custom');
    if (v === 'custom') {
      if (inp) { inp.style.display = ''; inp.focus(); }
      return;
    }
    this._qAnSt.days = Number(v);
    this.getTableState('q_an_st').page = 1;
    if (inp) inp.style.display = 'none';
    this.qAnLoadStagnant();
  },

  qAnStCustom(v) {
    const n = Math.max(1, Math.min(3650, parseInt(v, 10) || 90));
    this._qAnSt.days = n;
    this.getTableState('q_an_st').page = 1;
    this.qAnLoadStagnant();
  },

  async qAnLoadStagnant() {
    const st = this._qAnSt;
    const kpi = document.getElementById('q_an_st_kpis');
    const box = document.getElementById('q_an_st_table');
    if (!kpi || !box) return;
    const tst = this.getTableState('q_an_st');
    kpi.innerHTML = `<div class="pu-kpi"><small>${this.t('q_an_loading')}</small><strong>…</strong></div>`;
    box.innerHTML = '';
    let data;
    try {
      const p = new URLSearchParams();
      p.set('days', String(st.days));
      p.set('page', String(tst.page));
      p.set('pageSize', String(tst.pageSize));
      if (tst.sortKey) { p.set('sortKey', tst.sortKey); p.set('sortDir', tst.sortDir); }
      data = await this.api('/api/analysis/stagnant?' + p.toString());
    } catch (e) {
      if (this._qAnTab === 'stagnant') box.innerHTML = `${this.emptyState(this.docEsc(e.message))}`;
      return;
    }
    if (this._qAnTab !== 'stagnant') return;
    st.data = data;
    st.total = Number(data.total || 0);
    this.qAnStKpis();
    this.qAnStTable();
  },

  qAnStKpis() {
    const d = this._qAnSt && this._qAnSt.data;
    const box = document.getElementById('q_an_st_kpis');
    if (!box || !d) return;
    // 无价格权限时 summary 只返回 count
    const vp = 'stock_value' in (d.summary || {});
    const kpis = [[this.t('q_an_st_count'), d.summary.count]];
    if (vp) {
      kpis.push([this.t('q_an_st_amount'), this.fmtMoney(d.summary.stock_value)]);
      kpis.push([this.t('q_an_st_share'), Number(d.summary.share || 0).toFixed(2) + '%']);
    } else {
      kpis.push([this.t('q_an_st_qty'), d.rows.reduce((s, r) => s + Number(r.on_hand || 0), 0)]);
    }
    kpis.push([this.t('q_an_asof'), d.as_of]);
    box.innerHTML = kpis.map(([k, v]) => `<div class="pu-kpi"><small>${k}</small><strong>${v}</strong></div>`).join('');
  },

  qAnStTable() {
    const st = this._qAnSt;
    const box = document.getElementById('q_an_st_table');
    if (!box || !st || !st.data) return;
    const tid = 'q_an_st';
    const ps = this.getTableState(tid);
    if (!ps.sortKey) { ps.sortKey = 'days_idle'; ps.sortDir = 'desc'; }
    const vp = 'stock_value' in (st.data.summary || {});
    const esc = this.docEsc.bind(this);
    // 后端已排序 + 分页，直接用当前页 rows
    const shown = st.data.rows || [];
    const cols = vp ? 8 : 6;
    const body = shown.length ? shown.map(r => {
      const b = this.qAnBucket(r.days_idle, st.data.days);
      return `<tr class="q-row" data-q-act="qAlertOpen" data-q-p1="${esc(r.code)}">
        <td>${esc(r.code)}</td>
        <td title="${esc(r.name + (r.spec ? ' · ' + r.spec : ''))}"><span class="q-h-clip q-h-w-name">${esc(r.name)}${r.spec ? ' · ' + esc(r.spec) : ''}</span></td>
        <td class="text-right">${r.on_hand}</td>
        ${vp ? `<td class="text-right">${this.fmtMoney(r.stock_value)}</td><td class="text-right">${this.fmtMoney(r.avg_cost)}</td>` : ''}
        <td>${r.last_out_date ? esc(r.last_out_date) : `<span class="badge badge-muted">${this.t('q_an_never_out')}</span>`}</td>
        <td class="text-right">${r.days_idle == null ? '–' : r.days_idle}</td>
        <td class="text-center"><span class="badge ${b.cls}">${esc(b.label)}</span></td>
      </tr>`;
    }).join('') : `${this.emptyRow(cols, this.t('q_no_data'), { cls: 'text-center' })}`;
    box.innerHTML = `<div class="table-wrap"><table><thead><tr>
        ${this.sortTh(this.t('mat_code'), 'code', tid)}
        ${this.sortTh(this.t('mat_name_spec'), 'name', tid)}
        ${this.sortTh(this.t('q_an_stock_qty'), 'on_hand', tid, true)}
        ${vp ? this.sortTh(this.t('q_an_stock_amount'), 'stock_value', tid, true) + this.sortTh(this.t('q_an_avg_cost'), 'avg_cost', tid, true) : ''}
        ${this.sortTh(this.t('q_an_col_last_out'), 'last_out_date', tid)}
        ${this.sortTh(this.t('q_an_col_days'), 'days_idle', tid, true)}
        <th class="text-center">${this.t('q_an_col_bucket')}</th>
      </tr></thead><tbody>${body}</tbody></table></div>
      ${this.puPagerHtml(tid, st.total || shown.length)}`;
  },

  // ---------- ABC 分类 ----------
  qAnClassBadge(k) {
    const map = { A: 'badge-success', B: 'badge-info', C: 'badge-warning', N: 'badge-muted' };
    return `<span class="badge ${map[k] || 'badge-muted'}">${k === 'N' ? this.t('q_an_no_out') : k}</span>`;
  },

  async qAnAbc(body) {
    const st = this._qAnAbc = this._qAnAbc || { range: '3m', cls: '', data: null };
    body.innerHTML = `
      <div class="pu-toolbar"><div class="pu-filter-inner">
        <label for="q_an_abc_range">${this.t('q_an_range')}</label>
        <select id="q_an_abc_range" data-q-change="qAnAbcRange">${this.qAnRangeOptions(st.range)}</select>
        <label for="q_an_abc_cls">${this.t('q_an_class')}</label>
        <select id="q_an_abc_cls" data-q-change="qAnAbcClass">
          <option value="">${this.t('q_an_class_all')}</option>
          ${['A', 'B', 'C', 'N'].map(c => `<option value="${c}"${st.cls === c ? ' selected' : ''}>${this.t('q_an_class_' + c.toLowerCase())}</option>`).join('')}
        </select>
        <span class="pu-sep"></span>
        <span class="q-an-note u-m-0">${this.t('q_an_rule_abc')}</span>
      </div></div>
      <div class="q-an-class" id="q_an_abc_cards"></div>
      <div id="q_an_abc_table"></div>`;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['q_an_abc'] = () => this.qAnAbcTable();
    await this.qAnLoadAbc();
  },

  qAnAbcRange(v) {
    this._qAnAbc.range = v;
    this.qAnLoadAbc();
  },

  qAnAbcClass(v) {
    this._qAnAbc.cls = v || '';
    const sel = document.getElementById('q_an_abc_cls');
    if (sel) sel.value = this._qAnAbc.cls;
    this.getTableState('q_an_abc').page = 1;
    this.qAnAbcCards();
    this.qAnAbcTable();
  },

  async qAnLoadAbc() {
    const st = this._qAnAbc;
    const box = document.getElementById('q_an_abc_table');
    if (!box) return;
    this.getTableState('q_an_abc').page = 1;
    box.innerHTML = `${this.emptyState(this.t('q_an_loading'))}`;
    let data;
    try {
      data = await this.api('/api/analysis/abc?range=' + encodeURIComponent(st.range));
    } catch (e) {
      if (this._qAnTab === 'abc') box.innerHTML = `${this.emptyState(this.docEsc(e.message))}`;
      return;
    }
    if (this._qAnTab !== 'abc') return;
    // ABC 分级按金额份额切分，没有价格查看权限时服务端不返回该视图，这里给出明确提示
    if (data.price_required) {
      const cards = document.getElementById('q_an_abc_cards');
      if (cards) cards.innerHTML = '';
      box.innerHTML = `${this.emptyState(this.t('q_an_price_required'))}`;
      return;
    }
    st.data = data;
    this.qAnAbcCards();
    this.qAnAbcTable();
  },

  qAnAbcCards() {
    const d = this._qAnAbc && this._qAnAbc.data;
    const box = document.getElementById('q_an_abc_cards');
    if (!box || !d) return;
    // 无价格权限时 rows/summary 不含金额与占比
    const vp = 'total_amount' in d;
    box.innerHTML = ['A', 'B', 'C', 'N'].map(k => {
      const s = d.summary[k];
      const amountRows = vp ? `
          <dt>${this.t('q_an_out_amount')}</dt><dd>${this.fmtMoney(s.out_amount)}</dd>
          <dt>${this.t('q_an_share')}</dt><dd>${Number(s.share || 0).toFixed(2)}%</dd>
          <dt>${this.t('q_an_stock_amount')}</dt><dd>${this.fmtMoney(s.stock_value)}</dd>` : '';
      return `<button type="button" aria-pressed="${this._qAnAbc.cls === k}" data-q-act="qAnAbcClass" data-q-p1="${k}">
        <h4>${this.qAnClassBadge(k)} ${this.t('q_an_class_' + k.toLowerCase())}</h4>
        <dl>
          <dt>${this.t('q_an_items')}</dt><dd>${s.count}</dd>${amountRows}
        </dl></button>`;
    }).join('');
  },

  qAnAbcTable() {
    const st = this._qAnAbc;
    const box = document.getElementById('q_an_abc_table');
    if (!box || !st || !st.data) return;
    const tid = 'q_an_abc';
    const ps = this.getTableState(tid);
    // 无价格权限时没有 out_amount / share / cum_share / stock_value
    const vp = 'total_amount' in st.data;
    const esc = this.docEsc.bind(this);
    let rows = st.data.rows;
    if (st.cls) rows = rows.filter(r => r.abc === st.cls);
    const sorted = this.sortData(rows, ps.sortKey, ps.sortDir);
    const shown = this.paginate(sorted, ps.page, ps.pageSize);
    const cols = vp ? 7 : 4;
    const body = shown.length ? shown.map(r => `<tr class="q-row" data-q-act="qAlertOpen" data-q-p1="${esc(r.code)}">
        <td>${esc(r.code)}</td>
        <td title="${esc(r.name + (r.spec ? ' · ' + r.spec : ''))}"><span class="q-h-clip q-h-w-name">${esc(r.name)}${r.spec ? ' · ' + esc(r.spec) : ''}</span></td>
        ${vp ? `<td class="text-right">${this.fmtMoney(r.out_amount)}</td>` : ''}
        ${vp ? `<td class="text-right">${(Number(r.share || 0) * 100).toFixed(2)}%</td>` : ''}
        ${vp ? `<td class="text-right">${(Number(r.cum_share || 0) * 100).toFixed(2)}%</td>` : ''}
        <td class="text-center">${this.qAnClassBadge(r.abc)}</td>
        <td class="text-right">${r.on_hand}</td>
        ${vp ? `<td class="text-right">${this.fmtMoney(r.stock_value)}</td>` : ''}
      </tr>`).join('') : `${this.emptyRow(cols, this.t('q_no_data'), { cls: 'text-center' })}`;
    box.innerHTML = `<div class="table-wrap"><table><thead><tr>
        ${this.sortTh(this.t('mat_code'), 'code', tid)}
        ${this.sortTh(this.t('mat_name_spec'), 'name', tid)}
        ${vp ? this.sortTh(this.t('q_an_out_amount'), 'out_amount', tid, true) : ''}
        ${vp ? this.sortTh(this.t('q_an_share'), 'share', tid, true) : ''}
        ${vp ? this.sortTh(this.t('q_an_cum_share'), 'cum_share', tid, true) : ''}
        <th class="text-center">${this.t('q_an_class')}</th>
        ${this.sortTh(this.t('q_an_stock_qty'), 'on_hand', tid, true)}
        ${vp ? this.sortTh(this.t('q_an_stock_amount'), 'stock_value', tid, true) : ''}
      </tr></thead><tbody>${body}</tbody></table></div>
      ${rows.length ? `<div class="pu-pager u-mt-2">${this.puPagerHtml(tid, rows.length)}</div>` : ''}`;
  },

  // ---------- 库存周转率 ----------
  async qAnTurnover(body) {
    const st = this._qAnTurn = this._qAnTurn || { range: '3m', data: null };
    body.innerHTML = `
      <div class="pu-toolbar"><div class="pu-filter-inner">
        <label for="q_an_turn_range">${this.t('q_an_range')}</label>
        <select id="q_an_turn_range" data-q-change="qAnTurnRange">${this.qAnRangeOptions(st.range)}</select>
        <span class="pu-sep"></span>
        <span class="q-an-note u-m-0">${this.t('q_an_rule_turnover')}</span>
      </div></div>
      <div class="pu-kpis" id="q_an_turn_kpis"></div>
      <div id="q_an_turn_note"></div>
      <div class="q-an-grid">
        <div class="q-an-card"><h3>${this.t('q_an_by_category')}</h3><div id="q_an_turn_cat"></div></div>
        <div class="q-an-card"><h3>${this.t('q_an_slowest')}</h3><div id="q_an_turn_slow"></div></div>
      </div>`;
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['q_an_slow'] = () => this.qAnTurnSlowTable();
    await this.qAnLoadTurnover();
  },

  qAnTurnRange(v) {
    this._qAnTurn.range = v;
    this.qAnLoadTurnover();
  },

  async qAnLoadTurnover() {
    const st = this._qAnTurn;
    const kpi = document.getElementById('q_an_turn_kpis');
    const box = document.getElementById('q_an_turn_cat');
    if (!kpi || !box) return;
    kpi.innerHTML = `<div class="pu-kpi"><small>${this.t('q_an_loading')}</small><strong>…</strong></div>`;
    box.innerHTML = '';
    const slow = document.getElementById('q_an_turn_slow');
    if (slow) slow.innerHTML = '';
    let data;
    try {
      data = await this.api('/api/analysis/turnover?range=' + encodeURIComponent(st.range));
    } catch (e) {
      if (this._qAnTab === 'turnover') box.innerHTML = `${this.emptyState(this.docEsc(e.message))}`;
      return;
    }
    if (this._qAnTab !== 'turnover') return;
    st.data = data;
    this.qAnTurnKpis();
    this.qAnTurnCat();
    this.qAnTurnSlowTable();
  },

  qAnTurnKpis() {
    const d = this._qAnTurn && this._qAnTurn.data;
    const box = document.getElementById('q_an_turn_kpis');
    if (!box || !d) return;
    // 无价格权限时没有 out_cost / avg_stock（周转率、周转天数保留）
    const vp = 'out_cost' in d;
    const kpis = [
      [this.t('q_an_turns'), d.turns == null ? '–' : d.turns.toFixed(2)],
      [this.t('q_an_turn_days'), d.turn_days == null ? '–' : d.turn_days.toFixed(1)],
    ];
    if (vp) {
      kpis.push([this.t('q_an_out_cost'), this.fmtMoney(d.out_cost)]);
      kpis.push([this.t('q_an_avg_stock'), d.no_avg ? '–' : this.fmtMoney(d.avg_stock)]);
    }
    box.innerHTML = kpis.map(([k, v]) => `<div class="pu-kpi"><small>${k}</small><strong>${v}</strong></div>`).join('');
    const note = document.getElementById('q_an_turn_note');
    if (note) {
      note.innerHTML = d.no_avg
        ? `<div class="q-an-note">${this.t('q_an_denom_zero')}</div>`
        : `<div class="q-an-note">${this.t('q_an_window_note', { start: d.start_date, end: d.end_date, days: d.days })}</div>`;
    }
  },

  qAnTurnCat() {
    const d = this._qAnTurn && this._qAnTurn.data;
    const box = document.getElementById('q_an_turn_cat');
    if (!box || !d) return;
    const vp = 'out_cost' in d;
    const esc = this.docEsc.bind(this);
    const rows = d.categories || [];
    const body = rows.length ? rows.map(c => `<tr>
        <td>${esc(c.category || this.t('q_an_uncategorized'))}</td>
        ${vp ? `<td class="text-right">${this.fmtMoney(c.out_cost)}</td><td class="text-right">${this.fmtMoney(c.avg_stock)}</td>` : ''}
        <td class="text-right">${c.turns == null ? '–' : c.turns.toFixed(2)}</td>
        <td class="text-right">${c.turn_days == null ? '–' : c.turn_days.toFixed(1)}</td>
      </tr>`).join('') : `${this.emptyRow(vp ? 5 : 3, this.t('q_no_data'), { cls: 'text-center' })}`;
    box.innerHTML = `<div class="table-wrap q-an-scroll"><table><thead><tr>
        <th>${this.t('mat_category')}</th>
        ${vp ? `<th class="text-right">${this.t('q_an_out_cost')}</th><th class="text-right">${this.t('q_an_avg_stock')}</th>` : ''}
        <th class="text-right">${this.t('q_an_turns')}</th>
        <th class="text-right">${this.t('q_an_turn_days')}</th>
      </tr></thead><tbody>${body}</tbody></table></div>`;
  },

  qAnTurnSlowTable() {
    const d = this._qAnTurn && this._qAnTurn.data;
    const box = document.getElementById('q_an_turn_slow');
    if (!box || !d) return;
    const tid = 'q_an_slow';
    const ps = this.getTableState(tid);
    if (!ps.sortKey) { ps.sortKey = 'turns'; ps.sortDir = 'asc'; }
    const vp = 'out_cost' in d;
    const esc = this.docEsc.bind(this);
    const rows = this.sortData(d.slowest || [], ps.sortKey, ps.sortDir);
    const cols = vp ? 6 : 4;
    const body = rows.length ? rows.map(r => `<tr class="q-row" data-q-act="qAlertOpen" data-q-p1="${esc(r.code)}">
        <td>${esc(r.code)}</td>
        <td title="${esc(r.name + (r.spec ? ' · ' + r.spec : ''))}"><span class="q-h-clip q-h-w-name">${esc(r.name)}${r.spec ? ' · ' + esc(r.spec) : ''}</span></td>
        <td class="text-right">${r.on_hand}</td>
        ${vp ? `<td class="text-right">${this.fmtMoney(r.avg_stock)}</td><td class="text-right">${this.fmtMoney(r.out_cost)}</td>` : ''}
        <td class="text-right">${r.turns == null ? '–' : r.turns.toFixed(2)}</td>
      </tr>`).join('') : `${this.emptyRow(cols, this.t('q_no_data'), { cls: 'text-center' })}`;
    box.innerHTML = `<div class="table-wrap q-an-scroll"><table><thead><tr>
        ${this.sortTh(this.t('mat_code'), 'code', tid)}
        ${this.sortTh(this.t('mat_name_spec'), 'name', tid)}
        ${this.sortTh(this.t('q_an_stock_qty'), 'on_hand', tid, true)}
        ${vp ? this.sortTh(this.t('q_an_avg_stock'), 'avg_stock', tid, true) + this.sortTh(this.t('q_an_out_cost'), 'out_cost', tid, true) : ''}
        ${this.sortTh(this.t('q_an_turns'), 'turns', tid, true)}
      </tr></thead><tbody>${body}</tbody></table></div>`;
  },

  ledgerTypeBadge(r) {
    const bt = r.business_type || '';
    const cfg = FLOW_BIZ_LABELS[bt];
    // 空值与未知业务类型统一显示占位，不回退粗方向
    if (!cfg) return '<span class="badge badge-muted">-</span>';
    const arrow = cfg[0] ? `<span class="q-flow-arrow">${cfg[0]}</span>` : '';
    const noOrigin = (bt === '领料退库' && !Number(r.return_line_id || 0))
      ? ` <span class="badge badge-danger u-fs-10">${this.t('ledger_no_origin')}</span>` : '';
    return `<span class="badge ${this.docTypeBadgeClass(bt)}">${arrow}${this.t(cfg[1])}</span>${noOrigin}`;
  },

  // 台账日期列：业务日期为主，过账时分作次行（同一天多笔可区分先后）
  ledgerDateCell(r) {
    if (!r.date) return '';
    // 业务日期只有日历日粒度 → 时间部分取真实过账时刻，统一成分秒前的一行格式
    return this.fmtDocDate(r.date, r.posting_time);
  },

});
