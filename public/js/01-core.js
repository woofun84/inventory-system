/**
 * 应用主体 —— 状态、生命周期、主题语言、路由、API 封装、权限判定
 * 说明：App 是全局单例，各业务模块通过 Object.assign(App, {...}) 挂载方法，
 *      因此本文件必须最先加载。
 */

// 登录态只存在会话级存储：关闭浏览器/标签页即失效，刷新页面仍保持。
// 存储可能被人为污染：解析失败时清空脏值并回落 null，避免整页白屏。
function readStoredUser() {
  try { return JSON.parse(sessionStorage.getItem('user') || 'null'); }
  catch (_) { sessionStorage.removeItem('user'); return null; }
}

const App = {
  currentPage: 'dashboard',
  params: null,
  user: readStoredUser(),
  token: sessionStorage.getItem('token') || '',
  lang: localStorage.getItem('lang') || 'zh',
  theme: localStorage.getItem('theme') || 'light',
  charts: [],

  // 合法页面键：无法识别的 hash（含已下线旧地址）统一落到查询中心默认板块
  pageKeys: ['dashboard', 'materials', 'inbound', 'outbound', 'returns', 'query',
    'stocktake', 'purchase', 'suppliers', 'settings', 'users', 'audit', 'projects'],

  // 取文案；可传 vars 做 {name} 占位符插值，如 t('st_line_count', {n: 5})
  t(key, vars) {
    let s = (I18N[this.lang] && I18N[this.lang][key]) || (I18N.zh[key]) || key;
    if (vars) {
      Object.keys(vars).forEach(k => {
        s = s.split('{' + k + '}').join(vars[k]);
      });
    }
    return s;
  },

  // 统一图标：全项目只通过此入口取 SVG，避免各处混用 emoji
  icon(name, cls) { return window.appIcon ? window.appIcon(name, cls) : ''; },

  // 聚焦输入框并把光标移到末尾（各业务模块统一调用，避免重复实现）
  focusEnd(id) {
    const el = document.getElementById(id);
    if (el) { el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch (_) {} }
  },

  // 角色标签：字典缺失时回落原始值，避免界面出现 role_xxx 这类原始 key
  // 回落值来自数据（role 字段），插入 innerHTML 前必须转义
  roleLabel(role) {
    const k = 'role_' + String(role || '');
    const v = this.t(k);
    return v === k ? this.docEsc(String(role || '')) : v;
  },

  // 物料参考图地址：库内存相对路径 materials/<id>.<ext>，加更新时间做缓存失效
  // 多租户：按项目 code 路由 /uploads/{projectCode}/materials/<id>.<ext>
  currentProjectCode() {
    try {
      const p = JSON.parse(sessionStorage.getItem('project') || 'null');
      return (p && p.code) || '';
    } catch (e) { return ''; }
  },
  materialImageUrl(m) {
    if (!m || !m.image_path) return '';
    const rel = String(m.image_path).split('/').map(encodeURIComponent).join('/');
    const code = this.currentProjectCode();
    const prefix = code ? '/uploads/' + encodeURIComponent(code) + '/' : '/uploads/';
    return prefix + rel + '?v=' + encodeURIComponent(m.image_updated_at || '');
  },

  // 图片放大预览：点击遮罩 / 关闭按钮 / Esc 退出
  openImageLightbox(src) {
    if (!src) return;
    const old = document.getElementById('image-lightbox');
    if (old) { if (old._cleanup) old._cleanup(); else old.remove(); }
    const ov = document.createElement('div');
    ov.id = 'image-lightbox';
    ov.className = 'image-lightbox';
    ov.innerHTML = `<img src="${this.docEsc(src)}" alt=""><button type="button" class="image-lightbox-close" aria-label="${this.t('mat_image_lightbox_close')}">&times;</button>`;
    // 统一关闭入口：遮罩/按钮/Esc 都走这里，确保 keydown 监听一并解绑，避免每次打开累积监听
    const cleanup = () => { document.removeEventListener('keydown', onKey); ov.remove(); };
    ov._cleanup = cleanup;
    const onKey = e => { if (e.key === 'Escape') cleanup(); };
    ov.addEventListener('click', e => {
      if (e.target === ov || (e.target.closest && e.target.closest('.image-lightbox-close'))) cleanup();
    });
    document.body.appendChild(ov);
    document.addEventListener('keydown', onKey);
  },

  // 日志详情渲染（全项目唯一入口）：优先结构化 detail_json（{key, params}），
  // 其次把历史/中间件写入的 JSON 摘要 detail 转成可读文本，最后才回退纯文本。
  // 字段名走 auditFieldLabel、值走 auditPlainValue / auditEnumLabel，中英同一套映射，
  // 界面不会露出原始 key、原始英文枚举或未格式化的 JSON。
  logDetailText(l) {
    const raw = l && l.detail_json;
    if (raw) {
      try {
        const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (o && typeof o.key === 'string' && o.key) {
          const sep = this.lang === 'zh' ? '、' : ', ';
          const params = {};
          Object.keys(o.params || {}).forEach(k => {
            const v = (o.params || {})[k];
            params[k] = Array.isArray(v)
              ? v.map(x => {
                if (x && typeof x.key === 'string') {
                  const s = this.t(x.key, x.params || {});
                  return s === x.key ? '' : s; // 缺词条时宁可不展示，也不露 key
                }
                return this.auditPlainValue(x);
              }).filter(Boolean).join(sep)
              : v;
          });
          // 登录失败原因：结构化码 → 中英文案（避免界面露出 not-found 等原始值）
          if ((o.key === 'audit_detail_login_failed' || o.key === 'audit_detail_login_locked') && params.reason) {
            const reasonKey = {
              'not-found': 'audit_reason_not_found',
              'bad-password': 'audit_reason_bad_password',
              'disabled': 'audit_reason_disabled',
              'locked': 'audit_reason_locked',
              'ip': 'audit_reason_ip',
            }[params.reason];
            if (reasonKey) params.reason = this.t(reasonKey);
          }
          const out = this.t(o.key, params);
          return out === o.key ? '' : out;
        }
      } catch (_) { /* 解析失败 → 回退 detail */ }
    }
    const text = String((l && l.detail) || '').trim();
    if (!text) return '';
    // detail 为 JSON 摘要（中间件 summarize 的产物）：转成同一套字段名 / 枚举映射的可读文本
    if (text[0] === '{' || text[0] === '[') {
      try {
        const o = JSON.parse(text);
        if (o == null || typeof o !== 'object') return String(o);
        const sep = this.lang === 'zh' ? '、' : ', ';
        if (Array.isArray(o)) return o.map(x => this.auditPlainValue(x)).filter(Boolean).join(sep);
        return this.auditFieldsText(o);
      } catch (_) { /* 非合法 JSON → 原样文本 */ }
    }
    return text;
  },

  // 旧版本把登录态写进了持久化本地存储，升级后统一清理，避免关浏览器仍保持登录
  clearLegacyAuth() {
    try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch (_) { /* 存储不可用时忽略 */ }
  },

  // 记录当前点击的触发按钮，供统一 Loading 包装器使用。
  // 用捕获阶段保证它早于行内 onclick（App.xxx()）执行；微任务结束后清空，避免异步回调误用。
  trackActionButton() {
    document.addEventListener('click', e => {
      const t = e.target;
      this._actionButton = t && t.closest ? t.closest('button,[role="button"],.action-link') : null;
      queueMicrotask(() => { this._actionButton = null; });
    }, true);
  },

  // 统一给提交/确认类方法套 Loading：disabled + spinner + aria-busy，异常或完成后必定还原。
  // 已在弹窗确认流程中的按钮（dataset.loading=1）跳过，避免与 showModal 自己的 Loading 互相覆盖。
  wrapActionLoading(names) {
    (names || []).forEach(name => {
      const fn = this[name];
      if (typeof fn !== 'function' || fn.__actionLoadingWrapped) return;
      const wrapped = function (...args) {
        const btn = App._actionButton;
        if (!btn || btn.dataset.loading === '1') return fn.apply(this, args);
        App.setButtonLoading(btn, true);
        let r;
        try {
          r = fn.apply(this, args);
        } catch (e) {
          App.setButtonLoading(btn, false);
          throw e;
        }
        if (r && typeof r.then === 'function') {
          return r.then(
            v => { App.setButtonLoading(btn, false); return v; },
            e => { App.setButtonLoading(btn, false); throw e; }
          );
        }
        App.setButtonLoading(btn, false);
        return r;
      };
      wrapped.__actionLoadingWrapped = true;
      this[name] = wrapped;
    });
  },

  // 业务提交/确认入口清单：新增异步提交方法时在这里登记即可，无需逐个改模板。
  initActionLoading() {
    this.wrapActionLoading([
      // 物料
      'submitMaterialBatch', 'submitMaterialImport', 'deleteMaterial',
      // 入库
      'createInboundDoc', 'loadInboundCorrectionPending', 'ibDoConfirmCorrection',
      'ibDoSaveDraft', 'ibDoConfirm', 'confirmInboundDoc', 'deleteInboundDoc',
      // 出库
      'createOutboundDoc', 'fillOutboundOriginLines', 'saveOutboundDraft',
      'obConfirmStockData', 'confirmOutboundDocFromEdit', 'confirmOutboundCorrection',
      'confirmOutboundDoc', 'deleteOutboundDoc',
      // 供应商 / 系统设置 / 用户
      'deleteSupplier', 'enableSupplier', 'saveAutoBackup', 'toggleAutoBackup',
      'runAutoBackupNow', 'downloadBackup', 'saveDocNoRules', 'doRestore', 'doClear',
      'confirmSettleVariance', 'doSettleVariance', 'addParam', 'deleteParam', 'deleteUser',
      // 采购
      'puCreateOrder', 'puSaveOrderDraft', 'puConfirmOrder', 'puConfirmOrderDirect',
      'puReceive', 'deletePurchaseOrder', 'deletePurchaseLine', 'deleteContract',
      // 盘点
      'stBulkZero', 'createStocktake', 'saveStocktakeCounts', 'stConfirmFromEdit',
      'doStocktakeAddLines', 'removeStocktakeLine', 'confirmStocktake', 'stConfirmWithDiffs',
      'stCorrectFromConfirm', 'stApplyCorrect', 'doConfirmStocktake', 'deleteStocktake',
      // 退货
      'retConfirm', 'retDelete'
    ]);
  },

  // 前端运行异常采样上报（仅错误类型+消息，10% 采样，不收请求体/令牌）
  initClientErrorReport() {
    const send = (type, message) => {
      try {
        if (Math.random() > 0.1) return;
        const body = JSON.stringify({ type: String(type || 'error').slice(0, 40), message: String(message || '').slice(0, 300) });
        if (navigator.sendBeacon) {
          navigator.sendBeacon('/api/client-errors', new Blob([body], { type: 'application/json' }));
        } else {
          fetch('/api/client-errors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
        }
      } catch (_) { /* 上报永远不能影响业务 */ }
    };
    window.addEventListener('error', e => send('window.error', e && e.message));
    window.addEventListener('unhandledrejection', e => send('unhandledrejection', e && e.reason && (e.reason.message || e.reason)));
  },

  async init() {
    this.clearLegacyAuth();
    this.initClientErrorReport();
    // 未登录 → 跳转登录页
    if (!this.token) { location.href = '/login.html'; return; }
    document.documentElement.setAttribute('data-theme', this.theme);
    // 英文界面：词典按需加载，加载失败回落中文，保证任何网络状况都能进入系统
    if (this.lang === 'en') {
      try { await this.loadI18n('en'); } catch (e) { this.lang = 'zh'; }
    }
    try {
      // 校验 token 有效性
      const me = await this.api('/api/auth/me');
      this.user = me;
      if (me.project) sessionStorage.setItem('project', JSON.stringify(me.project));
      if (!this.user.project) {
        try { this.user.project = JSON.parse(sessionStorage.getItem('project') || 'null'); }
        catch (_) { this.user.project = null; }
      }
      sessionStorage.setItem('user', JSON.stringify(me));
    } catch (e) {
      // 已被其它终端挤下线：由 handleKicked 弹出提示，不再静默跳转；
      // 新开页面时没有"当前页面"可保留，统一渲染同一张提示页，避免文案与其它模块不一致
      if (this.conn && this.conn.kicked) {
        this.renderKickedPage();
        return;
      }
      this.gotoLogin('expired');
      return;
    }
    // 启动界面空闲锁屏（5 分钟无操作返回登录页，属前端界面保护；
    // 与服务端 SESSION_IDLE_HOURS 会话过期是两层独立机制，见 README）
    this.startIdleTimer();
    // 统一按钮 Loading：捕获点击来源 → 包装业务提交方法（02-ui-kit.js 的 setButtonLoading）
    this.trackActionButton();
    this.initActionLoading();
    // 启动连接监视与登录会话心跳（14-connection.js）
    if (this.startConnectionWatch) this.startConnectionWatch();
    await this.loadParams();
    // 长表单脏状态与未保存提醒（含刷新/关闭浏览器）
    this.initDirtyTracking();
    // 数字输入的通用手感（聚焦全选、滚轮不改值）
    this.initInputHabits();
    // 全局快捷键（/ 聚焦当前页搜索框，所有页面一致）
    this.initGlobalShortcuts();
    // 列表行 ↑↓ / Enter 键盘导航（四个单据列表统一）
    this.initRowNav();
    // 详情栏 ‹/› 上一条下一条（与行导航的 ↑↓ 互补）
    this.initDocNav();
    // 输入即清除字段错误态（不必给每个输入框单独挂 oninput）
    this.initFieldErrorClear();
    // 列表列显隐菜单（四个单据列表统一）
    this.initColumnPicker();
    this._lastHash = location.hash;
    // hashchange 与草稿恢复必须在 force 分支之前注册：
    // 强制改密用户改密成功后，前进/后退才能正常触发路由重渲染、草稿才能恢复
    window.addEventListener('hashchange', async () => {
      const from = this._lastHash || (location.pathname + location.search);
      const to = location.hash;
      if (this.hasUnsavedChanges()) {
        const ok = await this.confirmDiscardChanges();
        if (!ok) { history.replaceState(null, '', from); return; }
      }
      this._lastHash = to;
      this.router();
    });
    this.restoreSessionDraft();
    // 强制改密：渲染基础布局并弹改密弹窗（router 的 must_change_pwd 拦截负责兜底后续导航）
    if (this.user && this.user.must_change_pwd) {
      this.setMain(this.pageWrap(this.icon('box', 'icon--title') + ' ' + this.t('appName'), '', '', '<div class="u-kicked-msg" id="force-pwd-hint">' + this.t('change_password') + '</div>'));
      this.showChangePwdModal(true);
      return;
    }
    this.router();
    this.initTableScrollHints();
    document.addEventListener('keydown', e => this.onClickableKeydown(e));
    this.initDrawerOverlayClick();
    this.initGlobalClickDelegate();
  },

  // 小屏（≤1024px）详情抽屉：点击遮罩关闭详情。
  // 遮罩层（.pu-split::before）只在 1024px media query 里存在，桌面端不存在遮罩、不应触发关闭。
  // 用白名单排除列表内操作（表格行、筛选工具栏、分页等），这些点击可能是「打开详情」而非「关闭抽屉」。
  initDrawerOverlayClick() {
    const mql = window.matchMedia('(max-width: 1024px)');
    document.addEventListener('click', (e) => {
      if (!mql.matches) return;
      const split = e.target.closest('.pu-split.open');
      if (!split) return;
      const insp = split.querySelector(':scope > .pu-insp:not([hidden])');
      if (!insp) return;
      // 白名单：列表内的操作不触发关闭（点击表格行是打开新详情、不是关闭遮罩）
      const allow = '.pu-row, tbody tr, .pu-toolbar, .pu-kpi, .pu-pager, .pu-pager *, th, .cell-code, .q-row, .table-wrap, .pu-list, .pu-head-actions, .pu-filter-actions, .pu-daterange, .pu-search, .pu-col-menu';
      if (e.target.closest(allow)) return;
      if (insp.contains(e.target)) return; // 点在抽屉内部 → 不关闭
      split.classList.remove('open', 'wide', 'has-doc', 'doc-wide');
      split.querySelectorAll(':scope > .pu-insp').forEach(el => { el.hidden = true; el.innerHTML = ''; });
    });
  },

  // 全局点击委托：统一接管 01-core.js / 02-ui-kit.js 模板层里的 onclick，
  // 改为 data-act + data-xxx 参数的形式，避免 inline event handler 字符串。
  // 已存在的 onkeydown / oninput / onchange 不动，仅覆盖 click。
  initGlobalClickDelegate() {
    // App.init 理论上只执行一次；仍加身份 guard，避免热调试/重复初始化时同一点击被分发多份
    if (this._globalClickBound) return;
    this._globalClickBound = true;
    document.addEventListener('click', (e) => {
      const t = e.target;

      // 1) sortTh 表头排序：data-sort-table + data-sort-key
      const sortTh = t.closest('.sort-th[data-sort-table]');
      if (sortTh) { App.onSort(sortTh.dataset.sortTable, sortTh.dataset.sortKey); return; }

      // 2) 分页按钮（默认分支）：data-pg-target（绝对页）+ data-pg-table
      const pgDef = t.closest('[data-pg-target][data-pg-table]');
      if (pgDef) { App.onPage(pgDef.dataset.pgTable, Number(pgDef.dataset.pgTarget)); return; }

      // 2b) 分页按钮（pgClick 分支，目前无模块使用但保留）：data-pg-click + data-pg-delta
      const pgClick = t.closest('[data-pg-click][data-pg-delta]');
      if (pgClick) { const fn = pgClick.dataset.pgClick; if (typeof App[fn] === 'function') App[fn](Number(pgClick.dataset.pgDelta)); return; }

      // 3) 批量物料选择器翻页：data-mat-batch (ns) + data-dir (-1/1)
      const matBatchPg = t.closest('[data-mat-batch][data-dir]');
      if (matBatchPg) { App.matBatchPage(matBatchPg.dataset.matBatch, Number(matBatchPg.dataset.dir)); return; }

      // 4) 清除筛选：data-clear-filter
      const clearFilter = t.closest('[data-clear-filter]');
      if (clearFilter) { App.clearTableFilter(clearFilter.dataset.clearFilter); return; }

      // 5) 查看全部明细：data-view-all
      const viewAll = t.closest('[data-view-all]');
      if (viewAll) { App.docLinesViewAll(viewAll.dataset.viewAll); return; }

      // 6) docInspShell tabOnClick 委托：从 data-tab-onclick-prefix 解析函数名
      const tabOnset = t.closest('[data-tab-onset="true"][data-tab-key]');
      if (tabOnset) {
        const prefix = tabOnset.dataset.tabOnclickPrefix || '';
        const m = prefix.match(/App\.(\w+)\($/);
        if (m && typeof App[m[1]] === 'function') App[m[1]](tabOnset.dataset.tabKey);
        return;
      }

      // 7) rowActions 行编辑/删除：data-edit-cmd / data-del-cmd（eval 命令串，CSP 环境已废弃保留仅作空态兜底）
      const editCmd = t.closest('[data-edit-cmd]');
      if (editCmd) { try { (0, eval)(editCmd.dataset.editCmd); } catch (_) {} return; }
      const delCmd = t.closest('[data-del-cmd]');
      if (delCmd) { try { (0, eval)(delCmd.dataset.delCmd); } catch (_) {} return; }

      // 8) emptyState/emptyRow 空态按钮：data-empty-action
      const emptyAction = t.closest('[data-empty-action]');
      if (emptyAction) { try { (0, eval)(emptyAction.dataset.emptyAction); } catch (_) {} return; }

      // 9) 通用 data-act：全项目唯一的业务动作分发入口。
      //    各模块不要再在 document/root 上注册第二份通用 [data-act] 分发：
      //    同一事件会被执行两次，侧栏 gotoPage 还可能被无参数再调一次而落到 #query。
      const actEl = t.closest('[data-act]');
      if (actEl) {
        const act = actEl.dataset.act;
        const ds = actEl.dataset;
        switch (act) {
          // —— 全局顶栏/侧栏/底部浮层（document 根元素，没有模块 root 委托覆盖）——
          case 'toggleLang':
          case 'toggleTheme':
          case 'openSidebar':
          case 'closeSidebar':
          case 'logout':
          case 'crossLinkBack':
            App[act](); return;
          case 'gotoLogin':
            App.gotoLogin(ds.gotoLoginReason || ''); return;
          case 'gotoPage':
            App.gotoPage(ds.gotoPage || ''); return;
          case 'showChangePwdModal':
            App.showChangePwdModal(ds.pwdForce === 'true'); return;
          // —— 跨模块共享按钮（relatedDocItemHtml 的 rel-no 跳转，渲染在各模块详情栏 panel）——
          case 'relDocJump':
            try { (0, eval)(ds.jumpCmd); } catch (_) {} return;
          // —— 看板图片放大按钮（07-stock.js 模块委托也覆盖了，但 actEl.querySelector('img') 取 src 是纯逻辑，全局处理更可靠）——
          case 'openImageLightbox': {
            const img = actEl.querySelector && actEl.querySelector('img');
            App.openImageLightbox(img ? img.src : '');
            return;
          }
          // —— 其余所有 data-act：按 dataset 分发参数 ——
          // 历史：这里曾直接传 actEl(DOM 元素) 给 App[act](act)，
          // 导致业务模块的 removeStocktakeLine(Number) / switchStNewScope(String) 等
          // 收到 DOM element 而非正确 id/scope，拼进 URL 或覆盖 scope 变量。
          // 改法：按 dataset.id/doc/row/scope/days 取正确类型值传参，
          // 无参数的调用 App[fn]()（deleteMaterial/editUser/confirmClearAuditLogs 等）。
          // 这样即使与模块委托双重触发（stopPropagation 对同 target 已注册监听器无效），
          // 两次调用的参数也完全一致，不会互相覆盖。
          default: {
            // data-fn：动态指定实际处理函数（如盘点已选物料行的 removeRow）
            const fnName = ds.fn;
            const dynFn = fnName && typeof App[fnName] === 'function' ? App[fnName] : null;
            if (typeof App[act] !== 'function' && !dynFn) return;
            const fn = dynFn || App[act];
            if (dynFn) { fn.call(App, Number(ds.row)); return; }
            // 依赖被点击元素的 handler（按钮 loading、展开行等）：显式传 actEl
            if (act === 'downloadBackup' || act === 'runAutoBackupNow' || act === 'stAdjToggle') {
              fn.call(App, actEl); return;
            }
            if ('id' in ds) fn.call(App, Number(ds.id));
            else if ('doc' in ds) fn.call(App, ds.doc);
            else if ('row' in ds) fn.call(App, Number(ds.row));
            else if ('scope' in ds) fn.call(App, ds.scope);
            else if ('days' in ds) fn.call(App, Number(ds.days));
            else if ('code' in ds) fn.call(App, ds.code);  // 物料/供应商等按 code 主键编辑的行内按钮
            else if ('module' in ds) fn.call(App, ds.module);
            else if ('keyword' in ds) fn.call(App, ds.keyword);
            else if ('extra' in ds) fn.call(App, ds.extra);
            else if ('val' in ds) fn.call(App, ds.val);  // matComboPick 物料自动补全
            else if ('type' in ds) fn.call(App, ds.type, 'pid' in ds ? Number(ds.pid) : undefined);  // addParam(type) / deleteParam(type, pid)
            else if ('mode' in ds) fn.call(App, ds.mode);  // confirmClear
            else fn.call(App);
            return;
          }
        }
      }
    });
  },

  // 界面空闲锁屏：5 分钟无操作返回登录页（前端界面保护）。
  // 注意：这与服务端 SESSION_IDLE_HOURS（默认 12 小时）的会话过期是两层独立机制：
  // 前者防本机无人值守被他人操作，后者防关闭浏览器后旧令牌长期有效。二者不冲突。
  _idleTimeout: 5 * 60 * 1000, // 5 分钟界面空闲
  _idleTimer: null,
  startIdleTimer() {
    this.resetIdleTimer();
    ['mousemove','keydown','click','scroll','touchstart'].forEach(evt => {
      document.addEventListener(evt, () => this.resetIdleTimer(), { passive: true });
    });
  },
  resetIdleTimer() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    if (this.conn && this.conn.kicked) return; // 已被挤下线：由被挤提示接管，不再触发空闲退出
    this._idleTimer = setTimeout(() => {
      this.saveSessionDraft();
      this.gotoLogin('expired');
    }, this._idleTimeout);
  },

  // ========== 数字输入的通用手感 ==========
  // 1) 聚焦即全选：改数量/单价时直接键入覆盖，不必先双击或 Ctrl+A；
  // 2) 滚轮不静默改值：光标停在数字框上时滚轮会加减数值（浏览器默认行为），
  //    录单时滚一下页面就可能把 12 改成 10，且保存前难以察觉 —— 滚动时先失焦。
  initInputHabits() {
    if (this._inputHabitsReady) return;
    this._inputHabitsReady = true;
    document.addEventListener('focusin', e => {
      const el = e.target;
      if (!el || el.tagName !== 'INPUT' || el.type !== 'number' || el.readOnly || el.disabled) return;
      // 延后一帧：鼠标点击时浏览器会在 mouseup 后按点击位置落光标，立即 select 会被它清掉
      setTimeout(() => {
        if (document.activeElement !== el) return;
        try { el.select(); } catch (_) { /* 个别输入类型不支持 select，忽略 */ }
      }, 0);
    });
    document.addEventListener('wheel', e => {
      const el = e.target;
      if (el && el.tagName === 'INPUT' && el.type === 'number' && el === document.activeElement) el.blur();
    }, { passive: true });
  },

  // ========== 全局快捷键：/ 聚焦当前页搜索框 ==========
  // 不做按页注册：快捷键的价值在于「不用先想这页能不能用」，统一成一条 —— 找当前页可见的搜索框。
  initGlobalShortcuts() {
    if (this._globalKeysReady) return;
    this._globalKeysReady = true;
    document.addEventListener('keydown', e => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      // 弹窗/确认框打开时不抢焦点，避免把输入打进背后的搜索框
      if (this._overlayOpen()) return;
      const box = this.findPageSearchInput();
      if (!box) return;
      e.preventDefault();
      box.focus();
      try { box.select(); } catch (_) { /* 部分输入类型不支持 select，忽略 */ }
    });

    // Ctrl/⌘+K：命令面板（跨模块跳转 + 快捷动作）
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (String(e.key).toLowerCase() !== 'k') return;
      e.preventDefault();
      if (document.getElementById('cmdk')) this.closeCommandPalette();
      else this.openCommandPalette();
    });

    this.initScanGun();
  },

  // ========== 命令面板 ==========
  cmdkItems() {
    const items = [];
    this.navDefs().forEach(sec => sec.items.forEach(it => {
      if (this.can(it.key, 'view')) items.push({ label: it.label, hint: sec.section, type: 'page', key: it.key });
    }));
    const visible = sel => { const el = document.querySelector(sel); return el && el.offsetParent !== null; };
    const goClick = (page, sel) => () => {
      this.gotoPage(page).then(() => { const b = document.querySelector(sel); if (b) b.click(); });
    };
    if (visible('[data-ib="new"]')) items.push({ label: this.t('cmdk_new_inbound'), hint: this.t('cmdk_actions'), type: 'action', run: goClick('inbound', '[data-ib="new"]') });
    if (visible('[data-ob="new"]')) items.push({ label: this.t('cmdk_new_outbound'), hint: this.t('cmdk_actions'), type: 'action', run: goClick('outbound', '[data-ob="new"]') });
    // 不在入库/出库页时，仍可一步跳到对应页面并进入新建
    if (!visible('[data-ib="new"]') && this.can('inbound', 'manage')) items.push({ label: this.t('cmdk_new_inbound'), hint: this.t('cmdk_actions'), type: 'action', run: goClick('inbound', '[data-ib="new"]') });
    if (!visible('[data-ob="new"]') && this.can('outbound', 'manage')) items.push({ label: this.t('cmdk_new_outbound'), hint: this.t('cmdk_actions'), type: 'action', run: goClick('outbound', '[data-ob="new"]') });
    return items;
  },

  openCommandPalette() {
    if (document.getElementById('cmdk') || this._overlayOpen()) return;
    this._cmdkItems = this.cmdkItems();
    this._cmdkIdx = 0;
    const ov = document.createElement('div');
    ov.className = 'cmdk';
    ov.id = 'cmdk';
    ov.innerHTML = `<div class="cmdk-box" role="dialog" aria-label="${this.docEsc(this.t('cmdk_pages'))}">
        <input id="cmdk-input" class="cmdk-input" type="text" autocomplete="off" spellcheck="false"
          role="combobox" aria-expanded="true" aria-controls="cmdk-list"
          placeholder="${this.docEsc(this.t('cmdk_ph'))}" aria-label="${this.docEsc(this.t('cmdk_ph'))}">
        <div class="cmdk-list" id="cmdk-list" role="listbox"></div>
        <div class="cmdk-foot">${this.docEsc(this.t('cmdk_nav'))}</div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click', e => { if (e.target === ov) this.closeCommandPalette(); });
    const input = document.getElementById('cmdk-input');
    input.addEventListener('input', () => { this._cmdkIdx = 0; this.renderCommandPalette(input.value); });
    input.addEventListener('keydown', e => {
      const list = this._cmdkShown || [];
      if (e.key === 'Escape') { e.preventDefault(); this.closeCommandPalette(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); this._cmdkIdx = Math.min(this._cmdkIdx + 1, list.length - 1); this.renderCommandPalette(input.value, true); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this._cmdkIdx = Math.max(this._cmdkIdx - 1, 0); this.renderCommandPalette(input.value, true); }
      else if (e.key === 'Enter') { e.preventDefault(); this.runCmdkItem(list[this._cmdkIdx]); }
    });
    input.focus();
    this.renderCommandPalette('');
  },

  renderCommandPalette(q, keepIdx) {
    const kw = String(q || '').trim().toLowerCase();
    const shown = this._cmdkItems.filter(it => !kw || it.label.toLowerCase().includes(kw) || String(it.hint).toLowerCase().includes(kw));
    this._cmdkShown = shown;
    if (!keepIdx && this._cmdkIdx >= shown.length) this._cmdkIdx = 0;
    const list = document.getElementById('cmdk-list');
    if (!list) return;
    list.innerHTML = shown.length
      ? shown.map((it, i) => `<div class="cmdk-item${i === this._cmdkIdx ? ' on' : ''}" role="option" aria-selected="${i === this._cmdkIdx}" data-i="${i}">
          <span class="cmdk-label">${this.docEsc(it.label)}</span><span class="cmdk-hint">${this.docEsc(it.hint || '')}</span></div>`).join('')
      : `<div class="cmdk-empty">${this.docEsc(this.t('cmdk_empty'))}</div>`;
    const on = list.querySelector('.cmdk-item.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  },

  runCmdkItem(it) {
    if (!it) return;
    this.closeCommandPalette();
    if (it.type === 'page') this.gotoPage(it.key);
    else if (typeof it.run === 'function') it.run();
  },

  closeCommandPalette() {
    const ov = document.getElementById('cmdk');
    if (ov) ov.remove();
  },

  // ========== 扫码枪直录 ==========
  // 扫码枪以键盘方式输入并以回车结束，字符间隔极短（<60ms）。
  // 这里只在焦点不在输入框时接管，避免与人工输入冲突；识别后直达查询中心的物料详情。
  initScanGun() {
    if (this._scanReady) return;
    this._scanReady = true;
    let buf = '';
    let first = 0;
    let last = 0;
    document.addEventListener('keydown', e => {
      const t = e.target;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) { buf = ''; return; }
      if (e.ctrlKey || e.metaKey || e.altKey) { buf = ''; return; }
      const now = Date.now();
      if (e.key === 'Enter') {
        const code = buf.trim();
        const fast = code.length >= 3 && now - first < 1500 && !this._overlayOpen();
        buf = ''; first = 0;
        if (fast) { e.preventDefault(); this.gotoPage('query?code=' + encodeURIComponent(code)); }
        return;
      }
      if (e.key && e.key.length === 1) {
        if (!buf || now - last > 120) { buf = ''; first = now; }
        buf += e.key;
        last = now;
      }
    });
  },

  _overlayOpen() {
    const sel = '#modal-overlay, #confirm-overlay, .modal-overlay, .confirm-overlay';
    return Array.from(document.querySelectorAll(sel)).some(el => !el.hidden && el.offsetParent !== null);
  },

  // 当前页的主搜索框：列表页统一是 .pu-search，录单页是行内物料搜索 .pu-msearch-host
  findPageSearchInput() {
    const pick = sel => Array.from(document.querySelectorAll(sel))
      .find(el => el.offsetParent !== null && !el.disabled && !el.readOnly);
    return pick('.page-body .pu-search input')
      || pick('.page-body .pu-msearch-host input')
      || pick('#q-search-panel input');
  },

  // ========== 详情栏「点外部收起」的统一判定 ==========
  // 旧行为是「点卡片以外任意处都收起」，导致开着单去筛下一张对照时，每点一次筛选/翻页/页头
  // 都要重新找行、重新点开。桌面端改为只认「列表空白 / 页面背景」这一种收起意图；
  // 窄屏（≤1024，详情栏会压住列表）保持原来的一键返回，符合触屏习惯。
  inspDismissOnOutsideClick(e) {
    // 覆盖式详情栏（≤1599，见 pages.css 的抽屉断点）点外部即收起；并排（≥1600）只认列表空白
    if (window.innerWidth <= 1599) return true;
    const t = e.target;
    if (!t || t.nodeType !== 1) return false;
    // 控件、表头（排序）、行（换单）都不是收起意图
    if (t.closest('button, a, input, select, textarea, label, summary, [role="button"], th, thead, tr[data-ra]')) return false;
    // 页面自身的操作区：筛选、分页、KPI、页签、页头、侧栏、弹窗、浮层
    if (t.closest('.pu-toolbar, .pu-pager, .pu-kpis, .pu-viewtabs, .page-header-row, .sidebar, .pu-search, .pu-daterange, .pu-head-actions, .modal-overlay, .confirm-overlay, .pu-ov, .toast')) return false;
    return !!t.closest('.pu-list, .data-scroll, .page-body');
  },

  // ========== 从编辑页返回列表：还原离开时的页码 ==========
  // 在第 3 页打开一张单去改，保存后回到列表却停在第 1 页，刚改的单不在视野里，
  // 也没有高亮，用户会怀疑「到底保存了没有」。离开列表进编辑页时记下页码，返回时一次性还原。
  markListReturn(pageKey) {
    const st = this.tableStates && this.tableStates[pageKey];
    if (st && st.page > 1) this._listReturn = { page: pageKey, index: st.page };
  },

  consumeListReturn(pageKey) {
    const r = this._listReturn;
    this._listReturn = null;
    return (r && r.page === pageKey) ? (r.index || 0) : 0;
  },

  // ========== 明细行删除：可撤销 ==========
  // 填了数量/单价/备注的一行，点「删除」立刻消失且不可恢复；这里复用单据删除的 toast action，
  // 给 7 秒「撤销」按原索引插回（连续删多行时只保留最后一次的撤销入口，与单据删除一致）。
  removeListRowUndoable(list, idx, rerender) {
    if (!Array.isArray(list) || idx < 0 || idx >= list.length) return;
    const [row] = list.splice(idx, 1);
    rerender();
    this.toast(this.t('row_removed'), 'info', {
      actionLabel: this.t('undo'),
      onAction: () => {
        list.splice(Math.min(idx, list.length), 0, row);
        rerender();
      },
    });
  },

  // ========== 列表行键盘导航 ==========
  // 以前只有采购能 ↑↓ 在行间移动。行本身可聚焦（tabindex=0），这里统一接管：
  // ↑↓ 在同一个表体里换行并滚到可见，Enter 等同点行，Esc 把焦点交回页面。
  initRowNav() {
    if (this._rowNavReady) return;
    this._rowNavReady = true;
    document.addEventListener('keydown', e => {
      const row = e.target && e.target.closest ? e.target.closest('tr[data-ra]') : null;
      if (!row) return;
      // 焦点在行内控件上时不劫持，交给控件自己处理
      if (e.target !== row && e.target !== row.ownerDocument.body) return;
      if (e.key === 'Enter') { e.preventDefault(); row.click(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const body = row.parentElement;
      if (!body) return;
      const rows = Array.from(body.querySelectorAll(':scope > tr[data-ra]'));
      const i = rows.indexOf(row);
      const next = rows[i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (!next) return;
      e.preventDefault();
      next.focus();
      if (next.scrollIntoView) next.scrollIntoView({ block: 'nearest' });
    });
  },

  // ========== 登录后落地页：记忆上次停留的页面 ==========
  // 存 localStorage 而不是 session：仓管每天第一件事通常是接着昨天的活干。
  // 只记「页面键」，不记筛选/页码，避免把上次的临时筛选带进来。
  lastPageOrDefault() {
    try {
      const saved = localStorage.getItem('wms_last_page');
      if (saved && this.pageKeys.includes(saved)) return saved;
    } catch (_) { /* 隐私模式禁用 localStorage 时忽略 */ }
    return 'dashboard';
  },

  rememberPage(page) {
    if (!page || !this.pageKeys.includes(page)) return;
    try { localStorage.setItem('wms_last_page', page); } catch (_) { /* 忽略 */ }
  },

  logout() {
    // 通知服务端撤销本会话（失败不影响本地清理），避免令牌在服务端继续有效
    if (this.revokeSession) this.revokeSession();
    sessionStorage.removeItem('token');
    sessionStorage.removeItem('user');
    this.clearLegacyAuth();
    location.href = '/login.html';
  },

  // ========== 会话过期：保留页面与表单草稿 ==========
  _sessionDraftKey: 'wms_session_draft',
  saveSessionDraft() {
    try {
      const fields = [];
      document.querySelectorAll('input[id], select[id], textarea[id]').forEach(el => {
        const type = String(el.type || '').toLowerCase();
        if (type === 'password' || type === 'file' || type === 'hidden') return;
        if (el.disabled) return;
        if (type === 'checkbox' || type === 'radio') {
          if (el.checked) fields.push({ id: el.id, checked: true });
          return;
        }
        fields.push({ id: el.id, value: el.value });
      });
      if (!fields.length && !location.hash) return;
      sessionStorage.setItem(this._sessionDraftKey, JSON.stringify({ hash: location.hash, fields, at: Date.now() }));
    } catch (e) { /* 草稿保存失败不阻塞跳转 */ }
  },

  // 登录回跳后恢复草稿：先填已存在的字段，短时观察 DOM 以便用户重开同一表单时补填
  restoreSessionDraft() {
    let d = null;
    try { d = JSON.parse(sessionStorage.getItem(this._sessionDraftKey) || 'null'); } catch (e) { d = null; }
    if (!d || !Array.isArray(d.fields) || !d.fields.length) { sessionStorage.removeItem(this._sessionDraftKey); return; }
    if (Date.now() - (d.at || 0) > 24 * 60 * 60 * 1000) { sessionStorage.removeItem(this._sessionDraftKey); return; }
    const pending = new Set(d.fields.map(f => f.id));
    let restored = 0;
    const apply = () => {
      d.fields.forEach(f => {
        if (!pending.has(f.id)) return;
        const el = document.getElementById(f.id);
        if (!el) return;
        if (f.checked) {
          if (el.type !== 'checkbox' && el.type !== 'radio') return;
          el.checked = true;
        } else {
          el.value = f.value;
          el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }
        pending.delete(f.id);
        restored++;
      });
    };
    apply();
    if (restored) this.toast(this.t('draft_restored'), 'success');
    const observer = new MutationObserver(() => {
      const before = restored;
      apply();
      if (restored > before && before === 0) this.toast(this.t('draft_restored'), 'success');
      if (!pending.size) finish();
    });
    const timer = setTimeout(finish, 2 * 60 * 1000);
    function finish() {
      try { observer.disconnect(); } catch (e) { /* 已断开 */ }
      clearTimeout(timer);
      sessionStorage.removeItem('wms_session_draft');
    }
    if (!pending.size) finish();
    else observer.observe(document.body, { childList: true, subtree: true });
  },

  // 权限检查：can(模块, 操作)
  can(module, action) {
    if (!this.user) return false;
    // 权限一律以服务端 /api/auth/me 下发的授权表为准（admin 的授权表由服务端恒定下发全量）。
    // 不再用本地缓存的 role 兜底，避免本地数据被篡改时出现「界面有入口、接口仍 403」的误导。
    if (!this.user.grants) return false;
    const g = this.user.grants[module];
    return Array.isArray(g) && g.includes(action);
  },
  // 价格查看权限：price:view（admin 的授权表天然包含全部模块）
  canViewPrice() {
    return this.can('price', 'view');
  },
  // 价格编辑权限：price:edit，控制期初单价、入库单价、采购单价等写入面
  canEditPrice() {
    return this.can('price', 'edit');
  },
  // 响应里是否带某个字段（无价格权限时服务端直接删键，前端据此决定列/块是否渲染）
  hasField(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  },
  // 列表场景：以首行是否带该字段为准（服务端对同一接口的字段集是一致的）
  priceVisible(rows, key) {
    return Array.isArray(rows) ? rows.length > 0 && this.hasField(rows[0], key) : this.hasField(rows, key);
  },

  showChangePwdModal(force) {
    const body = `<div class="form-grid form-grid--center-narrow">
      <div class="form-group u-full">
        <label>${this.t('old_password')} *</label>
        <input id="cp_old" type="password">
        <div class="form-error" id="cp_old_error"></div>
      </div>
      <div class="form-group u-full">
        <label>${this.t('new_password')} * <span class="u-muted-xxs">(${this.t('pwd_min_len')})</span></label>
        <input id="cp_new" type="password">
        <div class="form-error" id="cp_new_error"></div>
      </div>
      <div class="form-group u-full">
        <label>${this.t('confirm_password')} *</label>
        <input id="cp_confirm" type="password">
        <div class="form-error" id="cp_confirm_error"></div>
      </div>
    </div>`;
    this.showModal(`<h3>${this.t('change_password')}</h3>`, body, this.t('save'), async () => {
      if (!this.validateForm({
        cp_old: [{ rule: 'required' }],
        cp_new: [{ rule: 'required' }, { rule: 'minlen', param: 6 }],
        cp_confirm: [{ rule: 'required' }],
      })) return;
      const np = document.getElementById('cp_new').value;
      const cp = document.getElementById('cp_confirm').value;
      if (np !== cp) { this.setFieldError('cp_confirm', this.t('pwd_not_match')); return; }
      try {
        const res = await this.api('/api/auth/change-password', 'POST', {
          oldPassword: document.getElementById('cp_old').value,
          newPassword: np,
        });
        // 服务端改密后轮换了会话 sid，必须用新 token 替换本地旧 token，否则当前会话也会失效
        if (res && res.token) { this.token = res.token; sessionStorage.setItem('token', res.token); }
        this.closeModal();
        this.user.must_change_pwd = false;
        sessionStorage.setItem('user', JSON.stringify(this.user));
        this.toast(this.t('pwd_changed'));
        // hashchange 监听已在 init() 中全局注册，这里不能再注册，否则每次改密都会叠加一个
        if (force) { await this.loadParams(); this.router(); }
      } catch (e) { this.toast(e.message, 'error'); }
    }, null, null, force ? { force: true } : null);
  },

  // 主题只影响配色：就地换 data-theme 并刷新图表配色，不重渲染页面，
  // 避免打断正在填写的单据、已选中的详情和滚动位置。
  toggleTheme() {
    this.theme = this.theme === 'light' ? 'dark' : 'light';
    localStorage.setItem('theme', this.theme);
    document.documentElement.setAttribute('data-theme', this.theme);
    this.syncHeaderTools();
    this.repaintChartsTheme();
  },

  // 英文词典（js/00-i18n-en.js）按需加载：中文用户首屏不再下载整份英文文案。
  // 首屏即英文时由 init() 预加载；运行中切到英文时由 toggleLang() 等待完成再重渲染。
  loadI18n(lang) {
    if (lang !== 'en' || (window.I18N && window.I18N.en)) return Promise.resolve();
    if (this._i18nLoading) return this._i18nLoading;
    this._i18nLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/js/00-i18n-en.js';
      s.onload = () => { this._i18nLoading = null; resolve(); };
      s.onerror = () => { this._i18nLoading = null; reject(new Error('i18n load failed')); };
      document.head.appendChild(s);
    });
    return this._i18nLoading;
  },

  // Chart.js 按需加载：首屏不同步加载，第一次渲染看板时再注入脚本。
  ensureChart() {
    if (typeof window.Chart === 'function') return Promise.resolve(window.Chart);
    if (this._chartLoading) return this._chartLoading;
    this._chartLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/chart.umd.min.js';
      s.onload = () => {
        this._chartLoading = null;
        if (typeof window.Chart === 'function') resolve(window.Chart);
        else reject(new Error('Chart.js loaded but window.Chart missing'));
      };
      s.onerror = () => { this._chartLoading = null; reject(new Error('Chart.js load failed')); };
      document.head.appendChild(s);
    });
    return this._chartLoading;
  },

  // 语言必须重渲染文案，但先记录当前视图（页面/单据/已填内容/滚动位置），渲染后原样恢复
  async toggleLang() {
    const next = this.lang === 'zh' ? 'en' : 'zh';
    if (next === 'en') {
      try { await this.loadI18n('en'); }
      catch (e) { this.toast(this.t('requestFailed'), 'error'); return; }
    }
    this.lang = next;
    localStorage.setItem('lang', this.lang);
    const snap = this.captureViewState();
    this.destroyCharts();
    await this.render();
    await this.restoreViewState(snap);
    this.syncHeaderTools();
  },

  // 工具条按钮文案随语言/主题就地更新（重渲染时由 renderToolbar 重新生成）
  syncHeaderTools() {
    const langBtn = document.getElementById('hdr-lang-btn');
    if (langBtn) { langBtn.textContent = this.lang === 'zh' ? 'EN' : '中文'; langBtn.title = this.t('hdr_lang_tip'); }
    const themeBtn = document.getElementById('hdr-theme-btn');
    if (themeBtn) {
      themeBtn.innerHTML = this.icon(this.theme === 'light' ? 'moon' : 'sun', 'icon--tool');
      themeBtn.title = this.t('hdr_theme_tip');
    }
  },

  // 图表字体/网格色在创建时从 CSS 变量读取，换主题后就地改色，不销毁重建
  repaintChartsTheme() {
    const text = this.chartTextColor(), grid = this.chartGridColor();
    (this.charts || []).forEach(c => {
      if (!c || !c.options || !c.canvas || !document.body.contains(c.canvas)) return;
      Object.values(c.options.scales || {}).forEach(sc => {
        if (sc.grid) sc.grid.color = grid;
        if (sc.ticks) sc.ticks.color = text;
        if (sc.angleLines) sc.angleLines.color = grid;
        if (sc.pointLabels) sc.pointLabels.color = text;
      });
      const legend = c.options.plugins && c.options.plugins.legend;
      if (legend && legend.labels) legend.labels.color = text;
      try { c.update('none'); } catch (e) { /* 图表已销毁时忽略 */ }
    });
  },

  // ========== 语言切换的视图保持 ==========
  // 记录：当前页、子视图（各模块的新建/编辑页）、表单已填值、滚动位置
  captureViewState() {
    const hook = this.viewHook(this.currentPage);
    return {
      page: this.currentPage,
      view: hook ? hook.capture.call(this) : null,
      forms: this.collectFormValues(),
      scroll: this.collectScrollPositions(),
    };
  },

  async restoreViewState(snap) {
    if (!snap || snap.page !== this.currentPage) return;
    const hook = this.viewHook(snap.page);
    if (hook && snap.view) await hook.restore.call(this, snap.view);
    this.applyFormValues(snap.forms);
    this.applyScrollPositions(snap.scroll);
  },

  // 有独立新建/编辑页的模块登记恢复钩子；列表页无需钩子（筛选/选中都在模块状态里）
  viewHook(page) {
    const map = {
      inbound: ['captureInboundView', 'restoreInboundView'],
      outbound: ['captureOutboundView', 'restoreOutboundView'],
      stocktake: ['captureStocktakeView', 'restoreStocktakeView'],
      purchase: ['capturePurchaseView', 'restorePurchaseView'],
    };
    const m = map[page];
    return m ? { capture: this[m[0]], restore: this[m[1]] } : null;
  },

  collectFormValues() {
    const map = {};
    document.querySelectorAll('.page-body input[id], .page-body select[id], .page-body textarea[id]').forEach(el => {
      if (el.type === 'file') return;
      map[el.id] = (el.type === 'checkbox' || el.type === 'radio') ? { checked: !!el.checked } : { value: el.value };
    });
    return map;
  },

  applyFormValues(map) {
    Object.entries(map || {}).forEach(([id, v]) => {
      const el = document.getElementById(id);
      if (!el) return;
      if ('checked' in v) el.checked = v.checked;
      else if (el.value !== v.value) el.value = v.value;
    });
  },

  collectScrollPositions() {
    const out = { page: 0, boxes: {} };
    const pb = document.querySelector('.page-body');
    if (pb) out.page = pb.scrollTop;
    document.querySelectorAll('.page-body .data-scroll[id], .page-body .table-wrap[id]').forEach(el => {
      out.boxes[el.id] = { top: el.scrollTop, left: el.scrollLeft };
    });
    return out;
  },

  applyScrollPositions(pos) {
    if (!pos) return;
    const put = () => {
      const pb = document.querySelector('.page-body');
      if (pb) pb.scrollTop = pos.page || 0;
      Object.entries(pos.boxes || {}).forEach(([id, p]) => {
        const el = document.getElementById(id);
        if (el) { el.scrollTop = p.top; el.scrollLeft = p.left; }
      });
    };
    put();
    // 恢复时列表可能还在异步渲染，下一帧再对齐一次
    requestAnimationFrame(put);
  },

  destroyCharts() {
    this.charts.forEach(c => { try { c.destroy(); } catch(e){} });
    this.charts = [];
  },

  renderToolbar() {
    return `<div class="toolbar">
      <button type="button" id="hdr-lang-btn" class="tool-btn tool-btn-sm" data-act="toggleLang" title="${this.t('hdr_lang_tip')}">${this.lang === 'zh' ? 'EN' : '中文'}</button>
      <button type="button" id="hdr-theme-btn" class="tool-btn" data-act="toggleTheme" title="${this.t('hdr_theme_tip')}" aria-label="${this.t('hdr_theme_tip')}">${this.icon(this.theme === 'light' ? 'moon' : 'sun', 'icon--tool')}</button>
    </div>`;
  },

  // 被挤下线后的统一页面：不再请求任何业务接口，只保留重新登录入口
  renderKickedPage() {
    this.closeSidebar();
    this.setMain(this.pageWrap(this.icon('user', 'icon--title') + ' ' + this.t('kicked_title'),
      this.t('kicked_desc'), '',
      `<div class="data-page">
        <div class="pu-empty">${this.docEsc(this.t('kicked_msg'))}</div>
        <div class="u-mt-2"><button type="button" class="btn btn-primary" data-act="gotoLogin" data-goto-login-reason="kicked">${this.t('kicked_relogin')}</button></div>
      </div>`));
  },

  async loadParams() {
    try {
      this.params = await this.api('/api/params');
    } catch (e) {
      console.error('Failed to load params', e);
      this.params = { categories: [], units: [], destinations: [] };
    }
  },

  router() {
    // 强制改密未完成前锁定路由：防止弹窗被非常规手段关闭后仍能点侧栏进入各业务页
    if (this.user && this.user.must_change_pwd) {
      this.showChangePwdModal(true);
      return;
    }
    // 被挤下线后所有页面导航统一落到同一张提示页：各模块不再各自取数，
    // 避免出现「有的提示会话失效、有的显示暂无数据空列表」的差异
    if (this.conn && this.conn.kicked) {
      this.renderKickedPage();
      return;
    }
    // 地址栏没带 hash 时回到上次停留的页面（仓管每天第一件事通常是入库列表，不是看板）；
    // 首次使用或该页已无权限时回落看板，后面的权限拦截仍会兜住
    const raw = location.hash.slice(1) || this.lastPageOrDefault();
    const qIdx = raw.indexOf('?');
    let hash = (qIdx >= 0 ? raw.slice(0, qIdx) : raw) || 'dashboard';
    // hash 只带单层页面键，?code= 作为物料流水深链参数，不参与权限判断
    const code = new URLSearchParams(qIdx >= 0 ? raw.slice(qIdx + 1) : '').get('code') || '';
    // 旧地址（#ledger / #stockSummary）及其它无法识别的页面键不再单独映射，
    // 统一落到查询中心默认板块，避免落到看板并弹「无权限」
    if (!this.pageKeys.includes(hash)) {
      hash = 'query';
      history.replaceState(null, '', '#query');
    }
    if (hash === 'query') { this.qPendingCode = code; this.qNav = true; }
    this.currentPage = hash;
    // 权限拦截：无 view 权限的页面不允许访问（含 dashboard 本身）
    // projects 是平台管理页，不在业务权限表内，以 is_platform_admin 为准
    const allowed = hash === 'projects' ? !!this.user.is_platform_admin : this.can(hash, 'view');
    if (!allowed) {
      // 回退到第一个有 view 权限的页面；都没有则保持当前页，不渲染无权内容
      const fallback = this.pageKeys.find(k => k === 'projects' ? this.user.is_platform_admin : this.can(k, 'view'));
      if (fallback && fallback !== hash) {
        this.currentPage = fallback;
        history.replaceState(null, '', '#' + fallback);
      }
      this.toast(this.t('no_perm_msg'), 'error');
    }
    this._lastHash = '#' + this.currentPage;
    this.onPageEnter(this.currentPage);
    return this.render();
  },

  render() {
    document.title = this.t('doc_title');
    // 被挤下线后任何重渲染都走统一提示页，避免模块各自取数后显示不同状态
    if (this.conn && this.conn.kicked) { this.renderKickedPage(); return; }
    const pages = {
      dashboard: () => this.renderDashboard(), materials: () => this.renderMaterials(),
      inbound: () => this.renderInbound(), outbound: () => this.renderOutbound(), returns: () => this.renderReturns(),
      query: () => this.renderQuery(),
      stocktake: () => this.renderStocktake(),
      purchase: () => this.renderPurchase(), suppliers: () => this.renderSuppliers(),
      settings: () => this.renderSettings(),
      users: () => this.renderUsers(), audit: () => this.renderAuditLogs(),
      projects: () => this.renderProjects(),
    };
    return (pages[this.currentPage] || pages.dashboard).call(this);
  },

  // ========== 页面切换：统一的“进入即失效”与可重入导航 ==========
  // 页面进入钩子：重置分页，并只清掉该页的详情/汇总缓存；筛选、页签等用户状态保持不变。
  // 各模块不再各自实现一份，新增页面只需在 switch 中登记缓存键。
  onPageEnter(page) {
    const st = this.tableStates && this.tableStates[page];
    if (st) {
      // 从编辑页返回时还原离开的页码（一次性），其余情况仍回到第 1 页
      const back = this.consumeListReturn(page);
      st.page = back > 0 ? back : 1;
    }
    switch (page) {
      case 'inbound': this._ibDetailCache = {}; break;
      case 'outbound': this._obDetailCache = {}; break;
      case 'purchase': this._puDetail = {}; break;
      case 'stocktake': this._stCache = {}; break;
      case 'returns': this._retData = null; break;
      case 'query':
        this._stockData = null;
        this._qCardData = null; this._qCardRows = [];
        this._qDocsCardData = null; this._qDocsCardRows = [];
        this._qRcvCardData = null;
        break;
    }
    this.rememberPage(page);
  },

  // 写操作成功后：按接口前缀精确失效受影响的缓存/页面，并把页面标脏，
  // 由详情栏关闭时按需补拉列表（不做全局轮询，也不整页刷新）。
  invalidateAfterWrite(url) {
    const path = String(url || '').split('?')[0];
    // 库存汇总是唯一跨页共享的汇总缓存，任何写操作后都失效
    this._stockData = null;
    this._stale = this._stale || {};
    const rules = [
      [/^\/api\/inbound-docs/, ['inbound', 'returns', 'query']],
      [/^\/api\/outbound-docs/, ['outbound', 'returns', 'query']],
      [/^\/api\/returns/, ['returns', 'query']],
      [/^\/api\/stocktakes/, ['stocktake', 'query']],
      [/^\/api\/purchase/, ['purchase', 'inbound', 'query']],
      [/^\/api\/materials/, ['materials', 'query']],
      [/^\/api\/suppliers/, ['suppliers', 'purchase']],
      [/^\/api\/params/, ['materials', 'query', 'purchase']],
      [/^\/api\/users/, ['users']],
    ];
    const pages = new Set();
    rules.forEach(([re, keys]) => { if (re.test(path)) keys.forEach(k => pages.add(k)); });
    pages.forEach(k => { this._stale[k] = true; });
    // 只清详情类快照；列表留在内存里供“关闭详情栏”时的过渡渲染，真正取数由标记驱动
    if (pages.has('inbound')) this._ibDetailCache = {};
    if (pages.has('outbound')) this._obDetailCache = {};
    if (pages.has('purchase')) this._puDetail = {};
    if (pages.has('stocktake')) this._stCache = {};
    if (pages.has('returns')) this._retData = null;
    if (path.indexOf('/api/params') === 0) this.loadParams();
  },

  // 列表重新取数后调用，清除该页的脏标记
  markFresh(page) {
    if (this._stale) this._stale[page] = false;
  },

  isStale(page) {
    return !!(this._stale && this._stale[page]);
  },

  // 统一页面跳转：同步 currentPage 与地址栏 hash 后渲染；
  // hash 未变化（点当前菜单）时也强制重渲染+重新取数，不再依赖浏览器派发 hashchange。
  async gotoPage(name, opts = {}) {
    const { replace = false, render = true } = opts;
    // 防御无参数/非法页面名：历史上重复事件委托曾以 gotoPage() 空调用把 hash 写成
    // #undefined，随后被 router 当作旧地址统一改写成 #query。直接忽略非法导航。
    const pageKey = String(name == null ? '' : name).split('?')[0];
    if (!this.pageKeys.includes(pageKey)) return false;
    // render:false 属于模块内部跳转（随后会立即渲染目标页），不做离开确认
    if (render && !(await this.confirmDiscardChanges())) return false;
    this.closeSidebar();
    const target = '#' + name;
    const hashChanged = location.hash !== target;
    if (hashChanged) {
      if (replace) history.replaceState(null, '', target);
      else history.pushState(null, '', target);
    }
    this._lastHash = target;
    this.currentPage = name;
    if (!render) return;
    if (hashChanged) return this.router();
    return this.reloadPage();
  },

  // 当前页原地重进：走同一套页面进入钩子与渲染，等价于“重新点一次菜单”
  async reloadPage() {
    this.onPageEnter(this.currentPage);
    return this.render();
  },

  // 导航结构：侧栏与命令面板共用一份，避免两处菜单各自维护
  navDefs() {
    return [
      { section: this.t('nav_sec_overview'), items: [{ key: 'dashboard', icon: 'home', label: this.t('nav_home') }]},
      { section: this.t('nav_sec_business'), items: [
        { key: 'inbound', icon: 'inbound', label: this.t('nav_inbound') }, { key: 'outbound', icon: 'outbound', label: this.t('nav_outbound') },
        { key: 'purchase', icon: 'cart', label: this.t('nav_purchase') },
        { key: 'returns', icon: 'returns', label: this.t('nav_returns') },
        { key: 'stocktake', icon: 'clipboard', label: this.t('nav_stocktake') },
      ]},
      { section: this.t('nav_sec_analytics'), items: [
        { key: 'query', icon: 'search', label: this.t('nav_query') },
      ]},
      { section: this.t('nav_sec_master'), items: [
        { key: 'materials', icon: 'tag', label: this.t('nav_materials') },
        { key: 'suppliers', icon: 'truck', label: this.t('nav_suppliers') },
      ]},
      { section: this.t('nav_sec_system'), items: [
        { key: 'users', icon: 'user', label: this.t('nav_users') },
        { key: 'projects', icon: 'grid', label: this.t('nav_projects'), adminOnly: true },
        { key: 'settings', icon: 'settings', label: this.t('nav_settings') },
        { key: 'audit', icon: 'audit', label: this.t('nav_audit') },
      ]}
    ];
  },

  renderSidebar() {
    const nav = this.navDefs();
    let html = `<div class="sidebar"><div class="sidebar-header"><div class="sidebar-brand"><span class="sidebar-brand-logo">${this.icon('brand', 'icon--logo')}</span><span class="sidebar-brand-text"><span class="sidebar-brand-name">${this.t('appName')}</span><span class="sidebar-brand-sub">${this.t('nav_header_sub')}</span></span></div></div><div class="sidebar-nav">`;
    nav.forEach(s => {
      // 按权限过滤：adminOnly 项用平台管理员标记，其余用业务授权表
      const visibleItems = s.items.filter(item =>
        item.adminOnly ? (this.user && this.user.is_platform_admin) : this.can(item.key, 'view'));
      if (visibleItems.length === 0) return;
      html += `<div class="nav-section-label">${s.section}</div>`;
      visibleItems.forEach(item => {
        const active = this.currentPage === item.key;
        html += `<button type="button" class="nav-item ${active ? 'active' : ''}" ${active ? 'aria-current="page"' : ''} data-act="gotoPage" data-goto-page="${this.docEsc(String(item.key))}"><span class="nav-icon">${this.icon(item.icon, 'icon--nav')}</span><span>${item.label}</span></button>`;
      });
    });
    html += '</div>';
    // 底部用户信息栏
    if (this.user) {
      const roleLabel = this.roleLabel(this.user.role);
      const displayName = this.docEsc(this.user.name || this.user.username || '');
      const initial = this.docEsc(String(this.user.name || this.user.username || '?').trim().charAt(0).toUpperCase() || '?');
      html += `<div class="sidebar-user">
        <span class="sidebar-avatar" aria-hidden="true">${initial}</span>
        <div class="sidebar-user-info">
          <span class="sidebar-user-name">${displayName}</span>
          <span class="sidebar-user-role">${roleLabel}</span>
          ${this.user.project && this.user.project.name ? `<span class="sidebar-user-role" title="${this.docEsc(this.user.project.name)}">${this.docEsc(this.t('current_project'))}：${this.docEsc(this.user.project.name)}</span>` : ''}
        </div>
        <button type="button" class="tool-btn tool-btn-sm" data-act="showChangePwdModal" data-pwd-force="false" title="${this.t('change_password')}" aria-label="${this.t('change_password')}">${this.icon('key', 'icon--tool')}</button>
        <button type="button" class="tool-btn tool-btn-sm" data-act="logout" title="${this.t('hdr_logout_tip')}" aria-label="${this.t('hdr_logout_tip')}">${this.icon('logout', 'icon--tool')}</button>
      </div>`;
    }
    html += '</div>';
    return html;
  },

  // 窄屏抽屉侧边栏开合
  openSidebar() { document.body.classList.add('nav-open'); },
  closeSidebar() { document.body.classList.remove('nav-open'); },

  setMain(html) {
    // 页面整体重渲染意味着旧表单已销毁，脏状态随之清空
    this._pagePristine = null;
    // 页面整体重渲染时收起即时搜索浮层，避免固定定位面板残留到新页面
    if (this.msClose) this.msClose();
    document.getElementById('app').innerHTML = `<div class="layout">${this.renderSidebar()}<div class="sidebar-overlay" data-act="closeSidebar"></div><div class="main">${html}</div></div>`;
    this.scheduleTableScrollHints();
  },

  // 窄屏表格横向滚动提示：数据异步渲染 / 切页签 / 翻页后重新检测
  initTableScrollHints() {
    if (this._tblHintReady) return;
    this._tblHintReady = true;
    const app = document.getElementById('app') || document.body;
    new MutationObserver(() => this.scheduleTableScrollHints())
      .observe(app, { childList: true, subtree: true });
    window.addEventListener('resize', () => this.scheduleTableScrollHints());
    // 捕获阶段监听：.data-scroll 的 scroll 不冒泡，也能触发提示状态刷新
    document.addEventListener('scroll', () => this.scheduleTableScrollHints(), true);
  },
  scheduleTableScrollHints() {
    if (this._tblHintTimer) return;
    this._tblHintTimer = setTimeout(() => {
      this._tblHintTimer = null;
      this.refreshTableScrollHints();
      this.enhanceClickables();
      this.enhanceFilterBars();
    }, 100);
  },

  // 窄屏筛选折叠：保留搜索框常驻，其余条件收进可展开面板（纯前端增强，不改业务筛选逻辑）
  enhanceFilterBars() {
    document.querySelectorAll('.pu-filter-inner:not([data-filter-enhanced])').forEach(box => {
      box.setAttribute('data-filter-enhanced', '1');
      const toolbar = box.closest('.pu-toolbar') || box.parentElement;
      if (!toolbar) return;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'filter-toggle btn btn-outline btn-sm';
      toggle.setAttribute('aria-expanded', 'false');
      // 角标：抽屉收起时看不出「有筛选在生效」，用一个小圆点提示里面有条件
      toggle.innerHTML = `<span>${this.t('filter_toggle')}</span><span class="filter-toggle__dot" hidden aria-hidden="true"></span>`;
      toggle.addEventListener('click', () => {
        const open = toolbar.classList.toggle('filters-open');
        toggle.setAttribute('aria-expanded', String(open));
      });
      toolbar.insertBefore(toggle, box);
      const sync = () => this.syncFilterBadge(box, toggle);
      box.addEventListener('change', sync);
      box.addEventListener('input', sync);
      // 「重置筛选」与切页签会整体重渲染筛选区（不触发事件），用观察者兜住
      new MutationObserver(sync).observe(box, { childList: true, subtree: true });
      sync();
    });
  },

  // 统计筛选区里「搜索框以外」的有效条件，只服务于窄屏抽屉按钮的角标
  syncFilterBadge(box, toggle) {
    const btn = toggle || (box.closest('.pu-toolbar') || {}).querySelector?.('.filter-toggle');
    const dot = btn && btn.querySelector('.filter-toggle__dot');
    if (!dot) return;
    let n = 0;
    box.querySelectorAll('input, select').forEach(el => {
      if (el.type === 'hidden') return;
      if (el.closest('.pu-search')) return;              // 搜索框常驻可见，不算被藏起来的条件
      if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) n++; return; }
      if (String(el.value || '').trim() !== '') n++;
    });
    dot.hidden = n === 0;
    btn.setAttribute('data-filter-count', String(n));
  },

  // 把历史上用 span/div 实现的“可点击项”补齐为键盘可达：
  // 只读属性 + 统一 Enter/Space 委托，避免逐个模块改模板时漏掉动态渲染的列表。
  enhanceClickables() {
    document.querySelectorAll(
      '.action-link:not([role]), .q-search-item:not([role]), .metric-card[onclick]:not([role]), .metric-card[data-act]:not([role])'
    ).forEach(el => {
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
    });
  },

  // Enter / Space 触发带 onclick 或 data-act 的自定义“按钮”；不干扰输入框与已有键盘处理的表格行
  onClickableKeydown(e) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    const el = e.target;
    if (!el || !el.matches || !el.matches('[role="button"][onclick], [role="button"][data-act]')) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    e.preventDefault();
    el.click();
  },
  refreshTableScrollHints() {
    // 与侧栏抽屉同档（≤1024）：此宽度起表格必然超出可视区，提示必须同步出现
    const narrow = window.innerWidth <= 1024;
    // 宽屏下没有任何表格需要标记：跳过全量 DOM 查询与类名写入，
    // 只在从窄屏切回宽屏时清一次旧标记，避免大表格渲染时的无效开销。
    if (!narrow && !this._tblHintNarrow) return;
    this._tblHintNarrow = narrow;
    const hint = narrow ? this.t('table_hscroll_hint') : '';
    const mark = el => {
      const on = narrow && el.offsetParent !== null && el.scrollWidth > el.clientWidth + 2;
      el.classList.toggle('q-hscroll', on);
      if (on) el.setAttribute('data-hint', hint);
      else el.removeAttribute('data-hint');
    };
    document.querySelectorAll('.data-scroll').forEach(mark);
    // 不在 .data-scroll 内的独立表格（详情栏、编辑页等）同样可能被裁切，提示逻辑保持一致
    document.querySelectorAll('.table-wrap').forEach(el => {
      if (!el.closest('.data-scroll')) mark(el);
    });
  },

  pageWrap(title, desc, headerRight, bodyHtml) {
    const tools = this.renderToolbar();
    const right = (headerRight || '') + tools;
    return `<div class="page-header-row"><div class="page-heading"><button type="button" class="nav-toggle" data-act="openSidebar" aria-label="${this.t('nav_menu')}" title="${this.t('nav_menu')}">${this.icon('menu', 'icon--tool')}</button><div class="page-heading-text"><div class="page-title">${title}</div>${desc ? `<div class="page-desc">${desc}</div>` : ''}</div></div><div>${right}</div></div><div class="page-body">${bodyHtml}</div>`;
  },

  async api(url, method = 'GET', body = null) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (this.token) opts.headers['Authorization'] = 'Bearer ' + this.token;
    if (body) opts.body = JSON.stringify(body);
    let res;
    try {
      res = await fetch(url, opts);
    } catch (err) {
      // 请求没有拿到任何响应：服务器不可达（进程停止 / 断网），交给连接监视器显示横幅
      if (this.connMarkOffline) this.connMarkOffline();
      throw new Error(this.t('net_offline_err'));
    }
    if (this.connMarkOnline) this.connMarkOnline();
    if (res.status === 401) return this.handleUnauthorized(res);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: this.t('requestFailed') }));
      // 英文界面优先展示服务端 error_en；没有时回落中文 error
      const msg = (this.lang === 'en' && err.error_en) ? err.error_en : (err.error || this.t('requestFailed'));
      const e = new Error(msg);
      e.code = err.code;          // 业务错误码，如 INSUFFICIENT_STOCK
      e.error_en = err.error_en;  // 英文文案，英文界面优先展示
      e.details = err.details;    // 结构化明细，供前端展示
      e.status = res.status;
      throw e;
    }
    const data = await res.json();
    if (String(method).toUpperCase() !== 'GET') this.invalidateAfterWrite(url);
    return data;
  },

  // 401 分流：被其它终端挤下线 → 明确提示；其余（过期/无效令牌）→ 回登录页
  async handleUnauthorized(res) {
    const d = await res.json().catch(() => ({}));
    const msg = (this.lang === 'en' && d.error_en) ? d.error_en : (d.error || this.t('session_expired'));
    if (d.code === 'SESSION_KICKED' && this.handleKicked) {
      this.handleKicked();
      const e = new Error(msg);
      e.code = 'SESSION_KICKED';
      e.status = 401;
      throw e;
    }
    this.saveSessionDraft();
    this.gotoLogin('expired');
    const err = new Error(msg);
    err.code = d.code;
    err.status = 401;
    throw err;
  },

  // 列表请求失败的统一文案：被挤下线后所有模块显示同一句，
  // 避免有的模块显示接口错误、有的模块把失败当成空列表
  listErrText(e) {
    if (this.conn && this.conn.kicked) return this.t('kicked_msg');
    return String((e && e.message) || '');
  },

  // 统一 Toast：支持可选的行动按钮（如删除撤销），所有提示只进入 #toast-stack，
  // 避免出现游离于 body 末尾、被页面滚动容器裁切的“幽灵提示”。
  toast(msg, type = 'success', opts = {}) {
    const o = opts || {};
    let stack = document.getElementById('toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'toast-stack'; stack.id = 'toast-stack';
      document.body.appendChild(stack);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
    const text = document.createElement('span');
    text.textContent = msg;
    el.appendChild(text);
    let timer = null, exitTimer = null;
    const dismiss = () => {
      if (exitTimer) return;
      clearTimeout(timer);
      el.classList.add('toast-leaving');
      exitTimer = setTimeout(() => {
        el.remove();
        if (stack && !stack.children.length) stack.remove();
      }, 180);
    };
    if (o.actionLabel && typeof o.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = o.actionLabel;
      btn.addEventListener('click', async () => {
        dismiss();
        try { await o.onAction(); } catch (e) { this.toast(e.message, 'error'); }
      });
      el.appendChild(btn);
    }
    // 错误信息常带单号、可用量与处置建议，5 秒也可能读不完；给一个手动关闭，
    // 不用等它自己消失（不抢焦点，避免打断正在进行的输入）。
    if (type === 'error' || o.dismissible) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'toast-close';
      x.tabIndex = -1;
      x.setAttribute('aria-label', this.t('close'));
      x.textContent = '×';
      x.addEventListener('click', dismiss);
      el.appendChild(x);
    }
    stack.appendChild(el);
    // 同文案去重：连点同一个按钮时不再堆一列相同提示，只保留最新一条并重新计时
    Array.from(stack.children).forEach(c => {
      if (c !== el && c.dataset.toastMsg === msg && !c.classList.contains('toast-leaving')) c.remove();
    });
    el.dataset.toastMsg = msg;
    // 错误信息常带数字与处置建议，2.5s 读不完；成功提示保持短促不打扰
    const ttl = Number(o.duration) > 0 ? Number(o.duration)
      : (o.actionLabel ? 7000 : (type === 'error' ? 5000 : 2500));
    timer = setTimeout(dismiss, ttl);
    return el;
  },

  confirmDialog(title, msg, onConfirm, onCancel, intent = 'danger', opts = {}) {
    // 单例：已有确认弹窗时忽略重复触发（连点 / 回车二次提交），避免叠层后按钮全部失效
    if (document.getElementById('confirm-overlay')) return;
    const opener = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay'; overlay.id = 'confirm-overlay';
    const isPrimary = intent === 'primary';
    const okCls = isPrimary ? 'btn-primary' : 'btn-danger';
    const icon = this.icon(isPrimary ? 'info' : 'alert');
    const iconCls = isPrimary ? 'confirm-icon confirm-icon--info' : 'confirm-icon confirm-icon--warn';
    const bodyHtml = opts && opts.bodyHtml ? opts.bodyHtml : '';
    overlay.innerHTML = `<div class="confirm-box" role="dialog" aria-modal="true" aria-labelledby="cf-title"><div class="${iconCls}">${icon}</div><div class="confirm-title" id="cf-title">${title}</div><div class="confirm-msg">${msg}${bodyHtml}</div><div class="confirm-actions"><button type="button" class="btn btn-outline" id="cf-cancel">${this.t('cancel')}</button><button type="button" class="btn ${okCls}" id="cf-ok">${this.t('confirm')}</button></div></div>`;
    document.body.appendChild(overlay);
    if (opts && opts.okDisabled) {
      const okBtn = document.getElementById('cf-ok');
      if (okBtn) { okBtn.disabled = true; okBtn.title = opts.okTitle || ''; }
    }
    let done = false;
    const restoreFocus = () => {
      if (opener && document.body.contains(opener) && typeof opener.focus === 'function') opener.focus();
    };
    const close = () => {
      if (done) return;
      done = true;
      overlay.remove();
      restoreFocus();
      if (onCancel) onCancel();
    };
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    overlay.addEventListener('keydown', e => this.onDialogKeydown(e, overlay, true, close));
    const cancelBtn = document.getElementById('cf-cancel');
    cancelBtn.onclick = close;
    document.getElementById('cf-ok').onclick = () => {
      if (done) return;
      done = true;
      const ok = document.getElementById('cf-ok');
      if (ok) ok.disabled = true;
      // ⚠️ overlay 必须在 onConfirm 之后移除：回调需要从 overlay 内的 input 读取用户输入值
      // （如 audit 确认短语输入框 / 截止日期选择器），overlay 提前 remove 会导致 getElementById 返回 null。
      onConfirm();
      overlay.remove();
      restoreFocus();
    };
    // 破坏性确认默认落在「取消」（回车不会误删）；普通确认（intent=primary）落在「确认」，
    // 否则「切换来源」这类无害操作每次都要先 Tab 一次
    if (isPrimary) document.getElementById('cf-ok').focus();
    else cancelBtn.focus();
    // bodyHtml/自定义输入控件：已在 DOM 里，允许调用方在 destructive 场景下把焦点抢到 input 上
    if (opts && typeof opts.onOpened === 'function') opts.onOpened(overlay);
  },

  // ===== 徽标单一事实源 =====
  // 单据状态 → 徽标类：草稿/作废/取消/关闭 一律灰；已过账 绿；更正/部分/调整 青；
  // 未到货/补货 橙；缺货 红。各模块只能从这里取类名，不得自建映射。
  docStatusMeta(status) {
    const map = {
      draft: 'badge-muted',
      voided: 'badge-muted',
      cancelled: 'badge-muted',
      closed: 'badge-muted',
      posted: 'badge-success',
      confirmed: 'badge-success',
      revised: 'badge-info',
      partial: 'badge-info',
      adjusted: 'badge-info',
      not_arrived: 'badge-warning',
      restock: 'badge-warning',
      out_of_stock: 'badge-danger',
    };
    return { cls: map[status] || 'badge-muted' };
  },

  // ===== 作废提示条单一事实源 =====
  // 入库 / 出库 / 退货详情抽屉共用：统一底色、左侧竖条、文字色、圆角与间距。
  // linkHtml 为「更正为 xxx」的跳转按钮（各模块各自的事件绑定），无则不渲染。
  docVoidBannerHtml(d, linkHtml) {
    const time = this.fmtDateTime(d && d.voided_at) || '–';
    const by = (d && d.voided_by) || '–';
    let html = `<span>${this.docEsc(this.t('doc_void_banner', { time, by }))}</span>`;
    if (linkHtml) html += `<span>${this.t('ibd_corr_to')} ${linkHtml}</span>`;
    return `<div class="ui-note ui-note--danger" role="status">${html}</div>`;
  },

  // 详情卡顶部「← 返回 <来源单号>」：跨单据跳转（如从退货单回到采购单）时出现。
  // 统一收归 01-core.js 后入库/出库/退货/查询中心四个模块共用，避免各模块复制一份。
  crossLinkBackBtn(kind, docNo) {
    const b = this._linkBack;
    if (!b || b.toKind !== kind || b.toDoc !== docNo) return '';
    return `<button type="button" class="btn btn-outline btn-sm pu-mback" data-act="crossLinkBack">← ${this.t('doc_back_to_source', { doc: this.docEsc(b.fromDoc) })}</button>`;
  },
  // crossLinkBackBtn 的点击处理：清除跳转记忆 → 回跳到来源单据详情。
  crossLinkBack() {
    const b = this._linkBack;
    if (!b) return;
    this._linkBack = null;
    if (b.fromKind === 'inbound') return this.openInboundDoc(b.fromDoc);
    if (b.fromKind === 'outbound') return this.openOutboundDoc(b.fromDoc);
    return this.openReturnDoc(b.fromDoc);
  },

  // 业务类型 → 徽标类：同一业务类型在全项目必须同色。
  // 语义约定：success/warning/danger 专用于「状态」（已过账/未到货/缺货），
  // 业务类型只用「信息蓝（流入）」与「中性灰（流出/盘点）」区分方向，避免把正常业务误读成告警。
  docTypeBadgeClass(type) {
    const map = {
      '采购入库': 'badge-info',
      '零星入库': 'badge-info',
      '采购退货': 'badge-muted',
      '零星退货': 'badge-muted',
      '正常出库': 'badge-muted',
      '领料退库': 'badge-info',
      '盘点单': 'badge-muted',
      '盘盈': 'badge-info',
      '盘亏': 'badge-muted',
    };
    return map[type] || 'badge-muted';
  },

  statusBadge(status) {
    const map = { '正常': this.t('st_normal'), '补货': this.t('st_restock'), '缺货': this.t('st_out'), '停用': this.t('mat_stopped'), '已到货': this.t('st_arrived'), '未到货': this.t('st_not_arrived'), '部分到货': this.t('st_partial'), '无明细': this.t('st_no_detail'), '已关闭': this.t('po_status_closed'), '已取消': this.t('po_status_cancelled') };
    const clsMap = { '正常': 'success', '补货': 'warning', '缺货': 'danger', '停用': 'muted', '已到货': 'success', '未到货': 'warning', '部分到货': 'info', '无明细': 'muted', '已关闭': 'muted', '已取消': 'muted' };
    return this.badgeHtml(`badge-${clsMap[status] || 'muted'}`, map[status] || this.docEsc(status));
  },

};

// 显式挂到 window，便于控制台调试与外部脚本访问
// （顶层 const 本身就在全局词法环境可见，onclick="App.xxx()" 无需此行）
window.App = App;


// ========== P3-1: 修改密码表单内联事件迁移 — 全局委托 ==========
document.addEventListener('input', e => {
  const id = e.target.id;
  if (id === 'cp_old' || id === 'cp_new' || id === 'cp_confirm') { App.clearFieldError(id); }
});
