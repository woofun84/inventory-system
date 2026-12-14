/**
 * 基础资料 —— 供应商档案、参数设置
 * 说明：原「采购订单 / 订单明细」已整合为「采购管理」模块（见 10-purchase.js），
 *       本文件仅保留供应商档案与参数设置两块基础资料功能。
 */
Object.assign(App, {
  // ========== 供应商档案 ==========
  async renderSuppliers() {
    const addBtn = this.can('suppliers','create') ? `<button class="btn btn-primary" data-act="editSupplier">+ ${this.t('sup_add')}</button>` : '';
    const toolbar = this.renderTableToolbar('sup_filter', 'App.onSuppliersFilter()', addBtn);
    this.setMain(this.pageWrap(this.icon('truck', 'icon--title') + ' ' + this.t('sup_title'), this.t('sup_desc'), '', `<div id="suppliers-content" class="data-page"><div class="data-toolbar">${toolbar}</div><div class="data-scroll" id="suppliers-scroll"></div><div class="pu-pager" id="suppliers-pager"></div></div>`));
    try {
      this._suppliersData = await this.api('/api/suppliers');
      this._tableRenderers = this._tableRenderers || {};
      this._tableRenderers['suppliers'] = () => this.renderSuppliersTable();
      this.renderSuppliersTable();
    } catch (e) { document.getElementById('suppliers-scroll').innerHTML = this.emptyState(this.docEsc(e.message)); }
  },

  renderSuppliersTable() {
    const data = this._suppliersData;
    if (!data) return;
    const tid = 'suppliers';
    const st = this.getTableState(tid);
    const keywords = document.getElementById('sup_filter')?.value || '';
    const filterFields = ['name','contact','phone','remarks'];
    const filtered = this.filterByKeywords(data, keywords, filterFields);
    const sorted = this.sortData(filtered, st.sortKey, st.sortDir);
    const pageData = this.paginate(sorted, st.page, st.pageSize);
    const headers = [
      ['name', this.t('sup_name')], ['contact', this.t('sup_contact')],
      ['phone', this.t('sup_phone')], ['remarks', this.t('sup_remarks')]
    ];
    let thHtml = `<th class="text-center">${this.t('sup_seq')}</th>`;
    thHtml += headers.map(h => this.sortTh(h[1], h[0], tid)).join('');
    thHtml += `<th class="text-center"></th>`;
    const colCount = headers.length + 2;
    let tbody = '';
    if (pageData.length === 0) {
      tbody = this.emptyRow(colCount, null, this.can('suppliers', 'create')
        ? { actionLabel: this.t('sup_add'), action: 'App.editSupplier()' }
        : {});
    }
    else {
      const startIdx = (st.page - 1) * st.pageSize;
      tbody = pageData.map((s, i) => {
        const disabled = s.status === 'disabled';
        const nameCell = `<strong>${this.docEsc(s.name)}</strong>${disabled ? ` <span class="badge badge-muted">${this.t('sup_status_disabled')}</span>` : ''}`;
        const acts = [
          this.can('suppliers', 'edit') ? `<span class="action-link" data-act="editSupplier" data-id="${s.id}">${this.t('edit')}</span>` : '',
          disabled
            ? (this.can('suppliers', 'edit') ? `<span class="action-link" data-act="enableSupplier" data-id="${s.id}">${this.t('sup_enable')}</span>` : '')
            : (this.can('suppliers', 'delete') ? `<span class="action-link danger" data-act="deleteSupplier" data-id="${s.id}">${this.t('sup_disable')}</span>` : ''),
        ].join('');
        return `<tr><td class="text-center">${startIdx + i + 1}</td><td>${nameCell}</td><td>${this.docEsc(s.contact || '')}</td><td>${this.docEsc(s.phone || '')}</td><td>${this.cellClip(s.remarks)}</td><td class="text-center">${acts}</td></tr>`;
      }).join('');
    }
    document.getElementById('suppliers-scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    document.getElementById('suppliers-pager').innerHTML = this.renderPager(tid, sorted.length);
    App.bindActDelegation(document.getElementById('suppliers-content'));
  },

  async editSupplier(id) {
    let s = { name: '', contact: '', phone: '', remarks: '' };
    if (id) { const data = await this.api('/api/suppliers'); s = data.find(d => d.id === id) || s; }
    this.showModal(`<h3>${id ? this.t('sup_edit') : this.t('sup_add')}</h3>`, `<div class="form-grid"><div class="form-group u-span-2"><label>${this.t('sup_name')} *</label><input id="s_name" value="${this.docEsc(s.name)}"><div class="form-error" id="s_name_error"></div></div><div class="form-group"><label>${this.t('sup_contact')}</label><input id="s_contact" value="${this.docEsc(s.contact || '')}"></div><div class="form-group"><label>${this.t('sup_phone')}</label><input id="s_phone" value="${this.docEsc(s.phone || '')}"></div><div class="form-group u-span-2"><label>${this.t('sup_remarks')}</label><input id="s_remarks" value="${this.docEsc(s.remarks || '')}"></div></div>`, id ? this.t('save') : this.t('add'), async () => {
      if (!this.validateForm({ s_name: [{rule:'required'}] })) return;
      const body = { name: document.getElementById('s_name').value.trim(), contact: document.getElementById('s_contact').value.trim(), phone: document.getElementById('s_phone').value.trim(), remarks: document.getElementById('s_remarks').value.trim() };
      try { await this.api('/api/suppliers' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', body); this.closeModal(); this.toast(id ? this.t('updated') : this.t('added')); this.renderSuppliers(); } catch (e) { this.toast(e.message, 'error'); }
    });
  },

  async deleteSupplier(id) { this.confirmDialog(this.t('cf_delete_supplier'), '', async () => { try { await this.api('/api/suppliers/' + id, 'DELETE'); this.toast(this.t('sup_status_disabled')); this.renderSuppliers(); } catch (e) { this.toast(e.message, 'error'); } }); },

  async enableSupplier(id) {
    try {
      await this.api('/api/suppliers/' + id + '/enable', 'POST', {});
      this.toast(this.t('sup_enable'));
      this.renderSuppliers();
    } catch (e) { this.toast(e.message, 'error'); }
  },

  onSuppliersFilter() {
    const st = this.getTableState('suppliers');
    st.page = 1;
    this.renderSuppliersTable();
  },

  // ========== 参数设置 ==========
  // 页面样式：与入库 / 出库 / 采购保持同一套 pu-card 卡片规范
  // 设置页样式已收敛到 public/css/pages.css，不再运行时注入

  async renderSettings() {
    this.setMain(this.pageWrap(this.icon('settings', 'icon--title') + ' ' + this.t('set_title'), this.t('set_desc'), '', `<div id="settings-content" class="set-page"><p class="set-loading">${this.t('loading')}</p></div>`));
    try {
      const data = await this.api('/api/params');
      // 自动备份状态单独取：读失败时只让该卡片降级，不影响整页
      let autoState = null;
      if (this.user && this.user.role === 'admin') {
        try { autoState = await this.api('/api/settings/backup/auto'); } catch (e) { autoState = null; }
      }
      const sections = [
        { key: 'categories', title: this.t('set_categories'), fields: ['name', 'prefix'], headers: [this.t('set_cat_name'), this.t('set_cat_prefix')] },
        { key: 'units', title: this.t('set_units'), fields: ['name'], headers: [this.t('set_unit_name')] },
        { key: 'destinations', title: this.t('set_destinations'), fields: ['name'], headers: [this.t('set_dest_name')] }
      ];
      if (data.destinationsEmpty) {
        sections[2].hint = this.t('set_dest_unset_hint');
        sections[2].count = 0;
      }
      let html = '<div class="set-grid">';
      sections.forEach((s, i) => { html += this.renderParamCard(i + 1, s, data[s.key] || []); });
      html += '</div>';
      // 单据编号规则（前缀 + 序号位数，带实时预览）
      if (data.docNoRules) html += this.renderDocNoRules(data.docNoRules);
      if (this.user && this.user.role === 'admin') {
        html += this.renderBackupPanel();
        html += this.renderAutoBackupPanel(autoState);
        html += this.renderCostVariancePanel();
        html += this.renderDangerPanel();
      } else {
        html += `<div class="pu-card"><div class="pu-card-title"><span>!</span><div>${this.t('set_backup_title')}</div></div>
          <p class="set-note u-m-0">${this.t('set_admin_only')}</p></div>`;
      }
      // 登录保护（失败锁定阈值与阶梯）：settings:security，默认只给管理员，
      // 后端不下发 loginLock 时这里自然不渲染（主管等业务角色看不到这张卡）。
      // 放在最后，与卡片编号 09 一致（05-08 是管理员专属的运维卡片）。
      if (data.loginLock && this.can('settings', 'security')) html += this.renderLoginLock(data.loginLock);
      document.getElementById('settings-content').innerHTML = html;
      if (data.docNoRules) this.previewDocNo();
      App.bindActDelegation(document.getElementById('settings-content'));
    } catch (e) { document.getElementById('settings-content').innerHTML = this.emptyState(this.docEsc(e.message)); }
  },

  // 单个基础参数字典卡片
  renderParamCard(n, s, items) {
    const canCreate = this.can('settings', 'create'), canDelete = this.can('settings', 'delete');
    const thHtml = s.headers.map(h => '<th>' + h + '</th>').join('') + '<th class="text-center"></th>';
    const rowsHtml = items.length
      ? items.map(item => {
        const cells = s.fields.map(f => '<td>' + this.docEsc(item[f] || '') + '</td>').join('');
        const del = item.builtin
          ? '<td class="text-center"></td>'
          : canDelete ? `<td class="text-center"><span class="action-link danger" data-act="deleteParam" data-type="${this.docEsc(s.key)}" data-pid="${item.id}">${this.t('delete')}</span></td>` : '<td></td>';
        return '<tr>' + cells + del + '</tr>';
      }).join('')
      : this.emptyRow(s.headers.length + 1, this.t('pu_no_data'), { cls: 'set-empty' });
    let addRow = '';
    if (canCreate) {
      const inputs = s.fields.map((f, idx) =>
        '<div class="form-group"><label>' + s.headers[idx] + '</label><input id="add_' + s.key + '_' + f + '" placeholder="' + s.headers[idx] + '"></div>').join('');
      addRow = `<div class="set-add">${inputs}<button class="btn btn-primary btn-sm" data-act="addParam" data-type="${this.docEsc(s.key)}">+ ${this.t('add')}</button></div>`;
    }
    return `<div class="pu-card">
      <div class="pu-card-title"><span>${String(n).padStart(2, '0')}</span><div>${s.title}<small>${s.count != null ? s.count : items.length}</small></div></div>
      ${s.hint ? `<p class="set-note u-mb-2">${s.hint}</p>` : ''}
      <div class="table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
      ${addRow}</div>`;
  },

  // 数据备份与恢复（仅管理员可见，后端仍强制校验）
  renderBackupPanel() {
    return `<div class="pu-card">
      <div class="pu-card-title"><span>05</span><div>${this.t('set_backup_title')}<small>${this.t('set_backup_desc')}</small></div></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_backup_download')}</b><p>${this.t('set_backup_download_desc')}</p></div>
        <button class="btn btn-primary" id="set_backup_btn" data-act="downloadBackup">${this.t('set_backup_btn')}</button>
      </div>
      <div class="set-sep"></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_restore_title')}</b><p>${this.t('set_restore_desc')}</p></div>
        <div class="set-op-actions">
          <input type="file" id="set_restore_file" accept=".zip,.db" class="set-file">
          <button class="btn btn-danger-outline" data-act="confirmRestore">${this.t('set_restore_btn')}</button>
        </div>
      </div>
    </div>`;
  },

  // 自动覆盖式备份（仅管理员）：按日/周/小时定时执行，每次覆盖同一份文件
  autoTimeText(ms) {
    const n = Number(ms);
    if (!n) return '-';
    const d = new Date(n);
    const p = x => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  },

  autoSizeText(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  },

  renderAutoBackupPanel(st) {
    // 读取失败时降级为「未启用 + 默认值」，仍可保存设置
    const s = st || { enabled: false, mode: 'daily', hour: 2, minute: 0, weekday: 1 };
    const pad2 = n => String(n).padStart(2, '0');
    const modeOpts = [['hourly', 'set_auto_hourly'], ['daily', 'set_auto_daily'], ['weekly', 'set_auto_weekly']]
      .map(([v, k]) => `<option value="${v}"${s.mode === v ? ' selected' : ''}>${this.t(k)}</option>`).join('');
    const wdOpts = [0, 1, 2, 3, 4, 5, 6]
      .map(i => `<option value="${i}"${Number(s.weekday) === i ? ' selected' : ''}>${this.t('set_auto_wd_' + i)}</option>`).join('');
    const timeStyle = s.mode === 'hourly' ? 'display:none' : '';
    const wdStyle = s.mode === 'weekly' ? '' : 'display:none';

    const lines = [];
    lines.push(`${this.t('set_auto_status')}${this.t(s.enabled ? 'set_auto_status_on' : 'set_auto_status_off')}`);
    lines.push(s.lastRunAt ? this.t('set_auto_last', { time: this.autoTimeText(s.lastRunAt) }) : this.t('set_auto_never'));
    if (s.enabled && s.nextRunAt) lines.push(this.t('set_auto_next', { time: this.autoTimeText(s.nextRunAt) }));
    // t() 直接把 vars 原文拼进文案，而 lines 会进 innerHTML：先转义后端返回的文件名/错误信息
    lines.push(s.exists ? this.t('set_auto_file', { file: this.docEsc(s.file), size: this.docEsc(this.autoSizeText(s.size)) }) : this.t('set_auto_missing'));
    if (s.lastError) lines.push(this.t('set_auto_error', { msg: this.docEsc(s.lastError) }));

    return `<div class="pu-card" data-auto-enabled="${s.enabled ? 1 : 0}">
      <div class="pu-card-title"><span>06</span><div>${this.t('set_auto_title')}<small>${this.t('set_auto_desc')}</small></div></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_auto_freq')}</b><p>${this.t('set_auto_note')}</p></div>
        <div class="set-op-actions">
          <div class="form-group u-min-w-140"><label>${this.t('set_auto_freq')}</label>
            <select id="set_auto_mode">${modeOpts}</select></div>
          <div class="form-group" id="set_auto_time_wrap" style="min-width:120px;${timeStyle}"><label>${this.t('set_auto_time')}</label>
            <input id="set_auto_time" type="time" value="${pad2(s.hour)}:${pad2(s.minute)}"></div>
          <div class="form-group" id="set_auto_wd_wrap" style="min-width:120px;${wdStyle}"><label>${this.t('set_auto_weekday')}</label>
            <select id="set_auto_wd">${wdOpts}</select></div>
        </div>
      </div>
      <div class="set-sep"></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_auto_latest')}</b><p>${lines.join('<br>')}</p></div>
        <div class="set-op-actions">
          <button class="btn btn-outline btn-sm" data-act="toggleAutoBackup">${this.t(s.enabled ? 'set_auto_disable' : 'set_auto_enable')}</button>
          <button class="btn btn-primary btn-sm" data-act="saveAutoBackup">${this.t('set_auto_save')}</button>
          <button class="btn btn-outline btn-sm" data-act="runAutoBackupNow">${this.t('set_auto_run_now')}</button>
        </div>
      </div>
    </div>`;
  },

  onAutoBackupModeChange() {
    const mode = (document.getElementById('set_auto_mode') || {}).value;
    const tWrap = document.getElementById('set_auto_time_wrap');
    const wWrap = document.getElementById('set_auto_wd_wrap');
    if (tWrap) tWrap.style.display = mode === 'hourly' ? 'none' : '';
    if (wWrap) wWrap.style.display = mode === 'weekly' ? '' : 'none';
  },

  // 读取卡片上的表单值（时刻输入为 HH:MM）
  autoBackupForm() {
    const mode = (document.getElementById('set_auto_mode') || {}).value || 'daily';
    const time = (document.getElementById('set_auto_time') || {}).value || '02:00';
    const [h, m] = time.split(':').map(n => parseInt(n, 10));
    const wd = parseInt((document.getElementById('set_auto_wd') || {}).value, 10);
    return {
      mode,
      hour: Number.isInteger(h) ? h : 2,
      minute: Number.isInteger(m) ? m : 0,
      weekday: Number.isInteger(wd) ? wd : 1,
    };
  },

  async saveAutoBackup() {
    try {
      const body = this.autoBackupForm();
      const card = document.querySelector('[data-auto-enabled]');
      if (card) body.enabled = card.dataset.autoEnabled === '1';
      await this.api('/api/settings/backup/auto', 'PUT', body);
      this.toast(this.t('set_auto_saved'));
      this.renderSettings();
    } catch (e) { this.toast(e.message, 'error'); }
  },

  async toggleAutoBackup() {
    const card = document.querySelector('[data-auto-enabled]');
    const enabled = !(card && card.dataset.autoEnabled === '1');
    try {
      const body = { ...this.autoBackupForm(), enabled };
      await this.api('/api/settings/backup/auto', 'PUT', body);
      this.toast(this.t(enabled ? 'set_auto_enabled_toast' : 'set_auto_disabled_toast'));
      this.renderSettings();
    } catch (e) { this.toast(e.message, 'error'); }
  },

  async runAutoBackupNow(btn) {
    // 统一走 App.setButtonLoading：spinner + disabled + aria-busy，异常时也必定还原
    this.setButtonLoading(btn || this._actionButton, true);
    try {
      const r = await this.api('/api/settings/backup/auto/run', 'POST', {});
      this.toast(this.t('set_auto_done', { file: r.file || '' }));
      this.renderSettings();
    } catch (e) {
      this.toast(e.message, 'error');
    } finally {
      this.setButtonLoading(btn || this._actionButton, false);
    }
  },

  // 成本差异结转（仅管理员；只改差异状态，不动库存）
  renderCostVariancePanel() {
    return `<div class="pu-card">
      <div class="pu-card-title"><span>07</span><div>${this.t('set_cv_title')}<small>${this.t('set_cv_desc')}</small></div></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_cv_op')}</b><p>${this.t('set_cv_op_desc')}</p></div>
        <button class="btn btn-primary" data-act="confirmSettleVariance">${this.t('set_cv_btn')}</button>
      </div>
    </div>`;
  },

  // 数据清理（危险区）
  renderDangerPanel() {
    return `<div class="pu-card set-danger-card">
      <div class="pu-card-title"><span>08</span><div>${this.t('set_clear_title')}<small>${this.t('set_clear_desc')}</small></div></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_clear_business')}</b><p>${this.t('set_clear_business_desc')}</p></div>
        <button class="btn btn-danger-outline" data-act="confirmClear" data-mode="business">${this.t('set_clear_business_btn')}</button>
      </div>
      <div class="set-sep"></div>
      <div class="set-op">
        <div class="set-op-main"><b>${this.t('set_reset_all')}</b><p>${this.t('set_reset_all_desc')}</p></div>
        <button class="btn btn-danger-outline" data-act="confirmClear" data-mode="reset">${this.t('set_reset_all_btn')}</button>
      </div>
    </div>`;
  },

  // 单据编号规则区块
  renderDocNoRules(rules) {
    const canEdit = this.can('settings', 'edit');
    const labels = {
      grn: this.t('in_purchase'), ret: this.t('in_return'), rts: this.t('in_misc_return'),
      gin: this.t('out_normal'), git: this.t('out_return'),
      st: this.t('st_title'),
      po: this.t('pu_tab_orders')
    };
    const dis = canEdit ? '' : 'disabled';
    const dateStyles = rules.dateStyles || ['full', 'month'];
    const curStyle = rules.dateStyle || 'full';
    const styleLabels = { full: this.t('set_docno_date_full'), month: this.t('set_docno_date_month') };
    const styleOptions = dateStyles.map(s =>
      `<option value="${s}" ${s === curStyle ? 'selected' : ''}>${this.docEsc(styleLabels[s] || s)}</option>`).join('');
    const inputs = this.docNoTypeKeys().map(k => {
      const v = (rules.prefixes && rules.prefixes[k]) || '';
      return `<div class="form-group u-min-w-140"><label>${labels[k] || k}</label>` +
        `<input id="docno_${k}" value="${this.docEsc(v)}" maxlength="8" ${dis}></div>`;
    }).join('');
    const actions = canEdit
      ? `<button class="btn btn-primary btn-sm" data-act="saveDocNoRules">${this.t('set_docno_save')}</button>`
      : '';
    const today = this.today();
    return `<div class="pu-card">
      <div class="pu-card-title"><span>04</span><div>${this.t('set_docno_title')}</div>${actions ? `<div class="set-docno-save">${actions}</div>` : ''}</div>
      <p class="u-muted u-mb-10">${this.t('set_docno_desc')}</p>
      <div class="u-flex-wrap-end" style="gap:12px">${inputs}
        <div class="form-group u-min-w-110"><label>${this.t('set_docno_pad')}</label>
          <input id="docno_pad" type="number" min="1" max="8" value="${rules.pad}" ${dis}></div>
        <div class="form-group u-min-w-140"><label>${this.t('set_docno_date_style')}</label>
          <select id="docno_date_style" ${dis}>${styleOptions}</select></div>
      </div>
      <p class="u-muted" style="margin:10px 0 6px">${this.t('set_docno_hint')}</p>
      <div class="u-muted u-mb-1_5">${this.t('set_docno_preview')}</div>
      <div id="docno_preview" data-date="${today}" class="u-flex-wrap-center" style="gap:8px"></div>
    </div>`;
  },

  docNoTypeKeys() { return ['grn', 'ret', 'rts', 'gin', 'git', 'st', 'po']; },

  // 登录保护：连续失败阈值 + 各档锁定时长（分钟）+ 计数自然重置时长
  renderLoginLock(p) {
    // 可写判断与后端同源：settings:security（不是 settings:edit），避免主管看到能点但必 403 的保存按钮
    const canEdit = this.can('settings', 'security');
    const dis = canEdit ? '' : 'disabled';
    const actions = canEdit
      ? `<button class="btn btn-primary btn-sm" data-act="saveLoginLock">${this.t('set_lock_save')}</button>`
      : '';
    const steps = (p.ladderMinutes || []).map((m, i) =>
      `<div class="form-group u-min-w-110"><label data-lock-step="${i}">${this.t('set_lock_step').replace('{n}', p.threshold + i)}</label>` +
      `<input id="lock_step_${i}" type="number" min="1" max="1440" value="${m}" ${dis}></div>`).join('');
    return `<div class="pu-card">
      <div class="pu-card-title"><span>09</span><div>${this.t('set_lock_title')}<small>${this.t('set_lock_desc')}</small></div>${actions ? `<div class="set-docno-save">${actions}</div>` : ''}</div>
      <p class="u-muted u-mb-10">${this.t('set_lock_hint')}</p>
      <div class="u-flex-wrap-end" style="gap:12px">
        <div class="form-group u-min-w-140"><label>${this.t('set_lock_threshold')}</label>
          <input id="lock_threshold" type="number" min="1" max="10" value="${p.threshold}" ${dis}></div>
        <div class="form-group u-min-w-140"><label>${this.t('set_lock_reset')}</label>
          <input id="lock_reset" type="number" min="1" max="720" value="${p.resetHours}" ${dis}></div>
      </div>
      <div class="u-flex-wrap-end" style="gap:12px">${steps}</div>
      <label style="display:flex;align-items:center;gap:8px;margin-top:12px">
        <input id="lock_enabled" type="checkbox" ${p.enabled ? 'checked' : ''} ${dis}>
        <span>${this.t('set_lock_enabled')}</span>
      </label>
    </div>`;
  },

  // 阈值变化时同步各档标签的「第 N 次」，避免显示与实际档位对不上
  syncLockStepLabels() {
    const el = document.getElementById('lock_threshold');
    const th = parseInt((el && el.value) || '', 10);
    if (!(th >= 1)) return;
    document.querySelectorAll('[data-lock-step]').forEach(node => {
      node.textContent = this.t('set_lock_step').replace('{n}', th + Number(node.dataset.lockStep));
    });
  },

  async saveLoginLock() {
    const th = parseInt((document.getElementById('lock_threshold') || {}).value, 10);
    const reset = parseInt((document.getElementById('lock_reset') || {}).value, 10);
    const enabled = !!(document.getElementById('lock_enabled') || {}).checked;
    const ladder = [];
    for (let i = 0; document.getElementById('lock_step_' + i); i++) {
      ladder.push(parseInt(document.getElementById('lock_step_' + i).value, 10));
    }
    if (!(th >= 1 && th <= 10)) { this.toast(this.t('set_lock_threshold_bad'), 'error'); return; }
    if (!ladder.length || ladder.some(n => !(n >= 1 && n <= 1440))) { this.toast(this.t('set_lock_ladder_bad'), 'error'); return; }
    if (!(reset >= 1 && reset <= 720)) { this.toast(this.t('set_lock_reset_bad'), 'error'); return; }
    try {
      await this.api('/api/params/login-lock', 'PUT', { enabled, threshold: th, ladder, resetHours: reset });
      this.toast(this.t('set_lock_saved'));
      this.renderSettings();
    } catch (e) { this.toast(e.message, 'error'); }
  },

  // 实时预览：取「当天真实下一号」（同前缀同日最大号 +1），规则改动时防抖刷新
  previewDocNo() {
    const box = document.getElementById('docno_preview');
    if (!box) return;
    if (this._docNoPrevTimer) clearTimeout(this._docNoPrevTimer);
    this._docNoPrevTimer = setTimeout(() => this.fetchDocNoPreview(), 200);
  },

  async fetchDocNoPreview() {
    const box = document.getElementById('docno_preview');
    if (!box) return;
    const date = String(box.dataset.date || '').replace(/-/g, '');
    const padEl = document.getElementById('docno_pad');
    let pad = parseInt(padEl && padEl.value, 10);
    if (!pad || pad < 1) pad = 1; if (pad > 8) pad = 8;
    const prefixes = {};
    this.docNoTypeKeys().forEach(k => {
      const el = document.getElementById('docno_' + k);
      prefixes[k] = String((el && el.value) || '').trim().toUpperCase();
    });
    const styleEl = document.getElementById('docno_date_style');
    const dateStyle = String((styleEl && styleEl.value) || 'full');

    let previews = {};
    try {
      const r = await this.api('/api/params/docno/preview', 'POST', { prefixes, pad, date, dateStyle });
      previews = r.previews || {};
    } catch (_) { /* 预览失败只影响预览，不阻塞设置页 */ }

    const target = document.getElementById('docno_preview');
    if (!target) return;
    const seg = dateStyle === 'month' ? date.slice(0, 6) : date;
    target.innerHTML = this.docNoTypeKeys().map(k => {
      const text = previews[k] || `${prefixes[k] || '?'}-${seg}-${'?'.repeat(pad)}`;
      return `<span class="u-mono-chip">${this.docEsc(text)}</span>`;
    }).join('');
  },

  async saveDocNoRules() {
    const prefixes = {};
    this.docNoTypeKeys().forEach(k => {
      const el = document.getElementById('docno_' + k);
      prefixes[k] = String((el && el.value) || '').trim().toUpperCase();
    });
    const pad = parseInt(document.getElementById('docno_pad')?.value, 10);
    const styleEl = document.getElementById('docno_date_style');
    const dateStyle = String((styleEl && styleEl.value) || 'full');
    try {
      await this.api('/api/params/doc-no-rules', 'PUT', { prefixes, pad, dateStyle });
      this.toast(this.t('set_docno_saved'));
      this.renderSettings();
    } catch (e) { this.toast(e.message, 'error'); }
  },

  // ========== 备份 / 恢复 / 清库（管理员） ==========

  // 下载一致性快照（带鉴权头，用 fetch 取 blob 再触发下载）
  async downloadBackup(btn) {
    btn = btn || document.getElementById('set_backup_btn') || this._actionButton;
    this.setButtonLoading(btn, true);
    try {
      const res = await fetch('/api/settings/backup/download', { headers: { Authorization: 'Bearer ' + this.token } });
      if (res.status === 401) { await this.handleUnauthorized(res); return; }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((this.lang === 'en' && err.error_en) ? err.error_en : (err.error || this.t('requestFailed')));
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename="?([^";]+)"?/i.exec(cd);
      const name = m ? m[1] : 'inventory-backup.zip';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      this.toast(this.t('set_backup_done', { name }));
    } catch (e) {
      this.toast(e.message, 'error');
    } finally {
      this.setButtonLoading(btn, false);
    }
  },

  // 二次确认弹窗：必须手动输入固定短语，输错不执行
  // opts.password=true 时追加当前账号密码输入（全库重置等不可逆操作用）
  phraseConfirm(opts) {
    const pwdField = opts.password
      ? `<div class="form-group"><label>${this.t('set_pwd_confirm_label')}</label>
           <input id="set_pwd_confirm" type="password" autocomplete="current-password">
           <div class="form-error" id="set_pwd_confirm_error"></div></div>`
      : '';
    const body = `<p class="set-note">${opts.msg}</p>
      <div class="form-group"><label>${this.t('set_phrase_hint', { phrase: opts.phrase })}</label>
        <input id="set_phrase_input" autocomplete="off">
        <div class="form-error" id="set_phrase_input_error"></div>
      </div>${pwdField}`;
    this.showModal(`<h3>${opts.title}</h3>`, body, opts.btn, () => {
      const el = document.getElementById('set_phrase_input');
      const v = String((el && el.value) || '').trim();
      if (v !== opts.phrase) { this.setFieldError('set_phrase_input', this.t('set_phrase_mismatch')); return; }
      let password;
      if (opts.password) {
        const p = document.getElementById('set_pwd_confirm');
        password = String((p && p.value) || '');
        if (!password) { this.setFieldError('set_pwd_confirm', this.t('field_required')); return; }
      }
      this.closeModal();
      opts.onOk(password);
    });
  },

  confirmRestore() {
    const el = document.getElementById('set_restore_file');
    const file = el && el.files && el.files[0];
    if (!file) { this.toast(this.t('set_restore_no_file'), 'error'); return; }
    if (!/\.(zip|db)$/i.test(file.name || '')) { this.toast(this.t('set_restore_bad_type'), 'error'); return; }
    this.phraseConfirm({
      title: this.t('set_restore_confirm_title'),
      msg: this.t('set_restore_confirm_msg'),
      phrase: '恢复',
      btn: this.t('set_restore_btn'),
      onOk: () => this.doRestore(file),
    });
  },

  async doRestore(file) {
    try {
      const res = await fetch('/api/settings/backup/restore?confirm=' + encodeURIComponent('恢复'), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      if (res.status === 401) { await this.handleUnauthorized(res); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((this.lang === 'en' && data.error_en) ? data.error_en : (data.error || this.t('requestFailed')));
      // 旧 .db 备份不含图片：恢复后图片为空，界面必须明确提示，不能让人误以为图片丢了
      const okKey = data.legacy ? 'set_restore_ok_legacy' : 'set_restore_ok';
      this.showModal(`<h3>${this.t('set_restore_ok_title')}</h3>`,
        `<p class="set-note u-m-0">${this.t(okKey, { name: data.backupFile || '', images: data.images || 0 })}</p>`,
        this.t('close'), () => { this.closeModal(); location.reload(); });
    } catch (e) { this.toast(e.message, 'error'); }
  },

  confirmClear(mode) {
    const isReset = mode === 'reset';
    this.phraseConfirm({
      title: this.t(isReset ? 'set_reset_confirm_title' : 'set_clear_confirm_title'),
      msg: this.t(isReset ? 'set_reset_confirm_msg' : 'set_clear_confirm_msg'),
      phrase: isReset ? '全部清空' : '清空',
      btn: this.t(isReset ? 'set_reset_all_btn' : 'set_clear_business_btn'),
      password: isReset,
      onOk: (password) => this.doClear(mode, password),
    });
  },

  async doClear(mode, password) {
    const isReset = mode === 'reset';
    try {
      const body = { confirm: isReset ? '全部清空' : '清空' };
      if (isReset) body.password = password;
      const data = await this.api('/api/settings/data/' + (isReset ? 'reset' : 'clear-business'), 'POST', body);
      if (isReset) {
        // 当前登录用户已不存在：登录页展示默认账号后强制登出。
        // 存 sessionStorage 而非 localStorage：提示只对当前会话的登录页有意义，
        // 避免明文密码在用户迟迟不回登录页时长期滞留浏览器存储
        sessionStorage.setItem('login_notice', JSON.stringify({ username: data.username, password: data.password }));
        this.showModal(`<h3>${this.t('set_reset_done_title')}</h3>`,
          `<p class="set-note">${this.t('set_reset_done_msg', { username: this.docEsc(data.username), password: this.docEsc(data.password) })}</p>
           <p class="set-note u-m-0">${this.t('set_backup_file', { name: this.docEsc(data.backupFile || '') })}</p>`,
          this.t('close'), () => { this.closeModal(); this.logout(); });
        this.toast(this.t('set_reset_ok'));
        setTimeout(() => this.logout(), 5000);
        return;
      }
      this.showModal(`<h3>${this.t('set_clear_ok')}</h3>`,
        `<p class="set-note u-m-0">${this.t('set_backup_file', { name: this.docEsc(data.backupFile || '') })}</p>`,
        this.t('close'), () => { this.closeModal(); this.renderSettings(); });
    } catch (e) { this.toast(e.message, 'error'); }
  },

  // 成本差异结转：先取未结转账面金额，二次确认后执行
  async confirmSettleVariance() {
    let s;
    try { s = await this.api('/api/cost-variance'); }
    catch (e) { this.toast(e.message, 'error'); return; }
    if (!s || !s.count) { this.toast(this.t('set_cv_nothing')); return; }
    this.confirmDialog(this.t('set_cv_confirm_title'),
      this.t('set_cv_confirm_msg', { n: s.count, amount: this.fmtMoney(s.total) }),
      () => this.doSettleVariance(), null, 'primary');
  },

  async doSettleVariance() {
    try {
      const r = await this.api('/api/settings/cost-variance/settle', 'POST', {});
      this.showModal(`<h3>${this.t('set_cv_done_title')}</h3>`,
        `<p class="set-note u-m-0">${this.t('set_cv_done_msg', {
          n: r.settled_count,
          amount: this.fmtMoney(r.settled_total),
          batch: r.batch_no || '-',
        })}</p>`,
        this.t('close'), () => { this.closeModal(); this.renderSettings(); });
    } catch (e) { this.toast(e.message, 'error'); }
  },

  async addParam(type) {
    const fields = type === 'categories' ? ['name', 'prefix'] : ['name']; const body = {};
    fields.forEach(f => body[f] = document.getElementById(`add_${type}_${f}`).value.trim());
    if (!body.name) { this.toast(this.t('fillRequired'), 'error'); const el = document.getElementById(`add_${type}_name`); if (el) { el.classList.add('error'); el.focus(); } return; }
    try { await this.api(`/api/params/${type}`, 'POST', body); this.toast(this.t('added')); this.renderSettings(); } catch (e) { this.toast(e.message, 'error'); }
  },

  async deleteParam(type, id) { this.confirmDialog(this.t('cf_delete_param'), '', async () => { try { await this.api(`/api/params/${type}/${id}`, 'DELETE'); this.toast(this.t('deleted')); this.renderSettings(); } catch (e) { this.toast(e.message, 'error'); } }); },

  // 各 render 函数末尾调用，给根容器挂上 data-act 事件委托；重复 render 不会重复绑定
  bindActDelegation(root) {
    if (!root || root.dataset.actDelegated) return;
    root.dataset.actDelegated = '1';
    root.addEventListener('click', e => {
      const el = e.target.closest('[data-act]');
      if (!el) return;
      e.stopPropagation();  // 阻止冒泡到 document 全局兜底，避免双触发
      const act = el.dataset.act;
      const id = el.dataset.id != null ? Number(el.dataset.id) : null;
      switch (act) {
        // 供应商（08）
        case 'editSupplier': App.editSupplier(id); break;
        case 'enableSupplier': App.enableSupplier(id); break;
        case 'deleteSupplier': App.deleteSupplier(id); break;
        // 用户（09）
        case 'editUser': App.editUser(id); break;
        case 'unlockUser': App.unlockUser(id); break;
        // 参数设置（08）
        case 'deleteParam': App.deleteParam(el.dataset.type, Number(el.dataset.pid)); break;
        case 'addParam': App.addParam(el.dataset.type); break;
        // 备份（08）
        case 'downloadBackup': App.downloadBackup(el); break;
        case 'confirmRestore': App.confirmRestore(); break;
        // 自动备份（08）
        case 'toggleAutoBackup': App.toggleAutoBackup(); break;
        case 'saveAutoBackup': App.saveAutoBackup(); break;
        case 'runAutoBackupNow': App.runAutoBackupNow(el); break;
        // CV / 清库（08）
        case 'confirmSettleVariance': App.confirmSettleVariance(); break;
        case 'confirmClear': App.confirmClear(el.dataset.mode); break;
        // 设置保存（08）
        case 'saveDocNoRules': App.saveDocNoRules(); break;
        case 'saveLoginLock': App.saveLoginLock(); break;
        // Dashboard（03）
        case 'showCostVariance': App.showCostVariance(); break;
      }
    });
  },

});

// ========== P3-1: 基础资料/设置内联事件迁移 — 全局委托 ==========
// supplier modal / settings 各卡片的 oninput/onchange 已从模板移除，统一委托到此。
document.addEventListener('input', e => {
  const t = e.target;
  const id = t.id;
  if (id === 'lock_threshold') { App.syncLockStepLabels(); return; }
  if (id === 'docno_pad' || (id && id.startsWith('docno_'))) { App.previewDocNo(); return; }
  if (id === 's_name' || id === 'set_pwd_confirm' || id === 'set_phrase_input') { App.clearFieldError(id); return; }
});

document.addEventListener('change', e => {
  const id = e.target.id;
  if (id === 'set_auto_mode') { App.onAutoBackupModeChange(); return; }
  if (id === 'docno_date_style') { App.previewDocNo(); return; }
});
