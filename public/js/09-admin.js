/**
 * 管理页 —— 供应商档案、参数设置、用户管理
 */
Object.assign(App, {
  // ========== 用户管理 ==========
  async renderUsers() {
    const addBtn = this.can('users','create') ? `<button type="button" class="btn btn-primary" data-act="editUser">+ ${this.t('user_add')}</button>` : '';
    const toolbar = this.renderTableToolbar('user_filter', 'App.onUsersFilter()', addBtn);
    this.setMain(this.pageWrap(this.icon('user', 'icon--title') + ' ' + this.t('user_title'), this.t('user_desc'), '', `<div id="users-content" class="data-page"><div class="data-toolbar">${toolbar}</div><div class="data-scroll" id="users-scroll"></div><div class="pu-pager" id="users-pager"></div></div>`));
    try {
      this._usersData = await this.api('/api/users');
      this._tableRenderers = this._tableRenderers || {};
      this._tableRenderers['users'] = () => this.renderUsersTable();
      this.getTableState('users');
      this.renderUsersTable();
    } catch (e) { document.getElementById('users-scroll').innerHTML = this.emptyState(this.docEsc(e.message)); }
  },

  renderUsersTable() {
    const data = this._usersData || [];
    const tid = 'users';
    const st = this.getTableState(tid);
    const kw = (document.getElementById('user_filter') || {}).value || '';
    let filtered = data;
    if (kw.trim()) filtered = this.filterByKeywords(data, kw, ['username','name','role']);
    const sorted = this.sortData(filtered, st.sortKey, st.sortDir);
    const pageData = this.paginate(sorted, st.page, st.pageSize);
    const headers = [
      ['username', this.t('user_username')], ['name', this.t('user_name')],
      ['is_platform_admin', this.t('user_platform_admin'), 'center'],
      ['role', this.t('user_role')],
      ['projects', this.t('user_projects')],
      ['status', this.t('user_status'), 'center'], ['lock_remain', this.t('user_login_state'), 'center'],
      ['last_login', this.t('user_last_login')], ['created_at', this.t('ledger_date')]
    ];
    let thHtml = headers.map(h => this.sortTh(h[1], h[0], tid, h[2])).join('');
    thHtml += `<th class="text-center"></th>`;
    let tbody = '';
    if (pageData.length === 0) {
      tbody = this.emptyRow(headers.length + 1, null, this.can('users', 'create')
        ? { actionLabel: this.t('user_add'), action: 'App.editUser()' }
        : {});
    }
    else { tbody = pageData.map(u => {
      // 登录状态：锁定中显示「锁定至 HH:mm」，方便管理员判断要不要立刻解锁
      const lockCell = u.lock_remain > 0
        ? this.badgeHtml('badge-warning', this.t('user_locked_until').replace('{time}', this.lockUntilText(u.lock_remain)))
        : `<span class="u-muted">${this.t('user_normal')}</span>`;
      // 所属项目：显示项目名称徽章，无项目时提示（无法登录任何项目）
      const projCell = (u.projects && u.projects.length)
        ? u.projects.map(p => this.badgeHtml('badge-info', this.docEsc(p.project_name))).join(' ')
        : `<span class="u-muted">${this.t('user_no_project')}</span>`;
      // 平台管理员标记：全局身份，来自中央库 control_users.is_platform_admin
      const platAdminCell = u.is_platform_admin
        ? this.badgeHtml('badge-success', this.t('user_platform_admin'))
        : `<span class="u-muted">-</span>`;
      // 行内 id 一律用 control_id（中央库 users.id），编辑/解锁/删除都按全局用户定位
      const unlock = (u.lock_remain > 0 && this.can('users', 'edit'))
        ? `<span class="action-link" data-act="unlockUser" data-id="${u.control_id}">${this.t('user_unlock')}</span>` : '';
      // 列表角色列：优先显示当前项目业务角色，没有（项目内无业务身份）时回落中央库 role
      const rowRole = u.business_role || u.role;
      // 删除按钮显示条件：不是当前登录自己、且不是最后一个启用平台管理员（后端已硬拦，前端同步隐藏避免误导）
      const isSelf = Number(u.control_id) === Number(this.user.control_id);
      const canDeleteRow = !isSelf && !u.is_last_platform_admin;
      const actions = canDeleteRow
        ? this.rowActions('users', 'editUser', 'id', u.control_id, 'deleteUser', 'id', u.control_id)
        : this.rowActions('users', 'editUser', 'id', u.control_id);
      return `<tr><td class="cell-code">${this.docEsc(u.username)}${u.must_change_pwd ? ' <span class="badge badge-warning">' + this.icon('alert') + '</span>' : ''}</td><td>${this.docEsc(u.name || '')}</td><td class="text-center">${platAdminCell}</td><td>${this.roleLabel(rowRole)}</td><td>${projCell}</td><td class="text-center">${this.badgeHtml(u.status === 'active' ? 'badge-success' : 'badge-muted', this.t(u.status === 'active' ? 'status_active' : 'status_disabled'))}</td><td class="text-center">${lockCell}</td><td>${this.fmtDateTime(u.last_login) || '-'}</td><td>${this.fmtDateTime(u.created_at)}</td><td class="text-center">${unlock}${actions}</td></tr>`;
    }).join(''); }
    document.getElementById('users-scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>`;
    document.getElementById('users-pager').innerHTML = this.renderPager(tid, sorted.length);
  },

  onUsersFilter() {
    const st = this.getTableState('users'); st.page = 1;
    this.renderUsersTable();
  },

  async editUser(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    if (!this.can('users', 'edit')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    // 全局用户：从列表缓存里按 control_id 取（列表里的 id 就是中央库 control_users.id）
    let u = { control_id: 0, username: '', name: '', role: 'operator', business_role: 'operator', status: 'active', grants: null, projects: [] };
    if (id) { u = (this._usersData || []).find(d => d.control_id === id) || u; }
    let catalog;
    try { catalog = await this.loadPermCatalog(); } catch (e) { this.toast(e.message, 'error'); return; }
    // 权限矩阵回显：优先用当前项目业务身份 grants（后端返回的 business_role / grants），
    // 没有（新项目无业务身份）时回落到角色默认值
    const effRole = u.business_role || u.role || 'operator';
    const grants = u.grants || catalog.roles[effRole] || {};
    const roleOpts = ['admin','manager','operator','viewer'].map(r => `<option value="${r}" ${r === effRole ? 'selected' : ''}>${this.roleLabel(r)}</option>`).join('');
    const statusOpts = [['active', this.t('status_active')], ['disabled', this.t('status_disabled')]].map(s => `<option value="${s[0]}" ${s[0] === u.status ? 'selected' : ''}>${s[1]}</option>`).join('');
    // 加载项目列表（平台管理员分配项目用）
    // 项目归属多选：新建/编辑都要显示——新建时若不分配项目，用户将无法登录任何项目（NO_PROJECT_ACCESS）
    let projectCheckboxes = '';
    let userProjects = [];
    if (id) {
      try {
        const [projects, assigned] = await Promise.all([
          this.api('/api/projects'),
          this.api('/api/users/' + id + '/projects').catch(() => ({ projects: [] }))
        ]);
        userProjects = (assigned.projects || []).map(p => p.id);
        projectCheckboxes = projects.map(p => `
          <label style="display:inline-flex;align-items:center;gap:6px;margin-right:16px;font-size:13px;cursor:pointer;">
            <input type="checkbox" name="u_project" value="${p.id}" ${userProjects.includes(p.id) ? 'checked' : ''}>
            ${this.docEsc(p.project_name)}
          </label>`).join('');
      } catch (e) { /* 非平台管理员无权限，忽略 */ }
    } else {
      // 新建用户：拉项目列表，默认勾选当前所在项目（避免新用户无项目归属登录被拒）
      try {
        const projects = await this.api('/api/projects');
        const currentPid = (this.user && this.user.project && this.user.project.id) || null;
        userProjects = currentPid ? [currentPid] : [];
        projectCheckboxes = projects.map(p => `
          <label style="display:inline-flex;align-items:center;gap:6px;margin-right:16px;font-size:13px;cursor:pointer;">
            <input type="checkbox" name="u_project" value="${p.id}" ${userProjects.includes(p.id) ? 'checked' : ''}>
            ${this.docEsc(p.project_name)}
          </label>`).join('');
      } catch (e) { /* 非平台管理员无权限，忽略 */ }
    }
    // 项目关系区：仅平台管理员可见（全局账号身份与项目归属是平台级管理）
    const projectField = projectCheckboxes ? `<div class="form-group u-full"><label>${this.t('user_projects')}</label><div>${projectCheckboxes}</div></div>` : '';
    // 角色选择器旁提示：该角色权限作用于「当前项目」（项目内业务身份）
    const currentProjectName = (this.user && this.user.project && this.user.project.name) || '';
    const roleHint = currentProjectName ? `<div class="u-fs-11 u-muted">${this.t('user_role_scope_hint').replace('{project}', this.docEsc(currentProjectName))}</div>` : '';
    this.showModal(`<h3>${id ? this.t('user_edit') : this.t('user_add')}</h3>`, `<div class="form-grid form-grid--mid">
      <div class="form-group"><label>${this.t('user_username')} *</label><input id="u_username" value="${this.docEsc(u.username)}" ${id ? 'readonly' : ''} autocapitalize="none" autocorrect="off" spellcheck="false"><div class="form-error" id="u_username_error"></div></div>
      <div class="form-group"><label>${this.t('user_name')}</label><input id="u_name" value="${this.docEsc(u.name || '')}"></div>
      <div class="form-group"><label>${this.t('user_role')} *</label><select id="u_role" data-role-select>${roleOpts}</select>${roleHint}</div>
      <div class="form-group"><label>${this.t('user_status')}</label><select id="u_status">${statusOpts}</select></div>
      ${projectField}
      <div class="form-group u-full"><label>${this.t('user_password')} ${id ? `<span class="u-muted-xxs">(${this.t('user_password_hint')})</span>` : '*'}</label><input id="u_password" type="password" ${id ? 'placeholder="' + this.t('user_password_hint') + '"' : ''}><div class="form-error" id="u_password_error"></div></div>
      ${this.renderPermMatrix(catalog, grants, effRole === 'admin')}
    </div>`, this.t('save'), async () => {
      const body = {
        name: document.getElementById('u_name').value.trim(),
        role: document.getElementById('u_role').value,
        status: document.getElementById('u_status').value,
      };
      // 前端拦截把自己降级/停用：与后端 users.js 保护最后平台管理员一致
      if (id && Number(id) === Number(this.user.control_id || this.user.id)) {
        if (body.role !== 'admin' || body.status === 'disabled') {
          this.toast(this.t('user_self_demote_blocked'), 'error');
          return;
        }
      }
      if (!id) body.permissions = this.collectUserPerms();
      else if (body.role !== 'admin') body.permissions = this.collectUserPerms();
      const pwd = document.getElementById('u_password').value;
      if (!id) {
        if (!document.getElementById('u_username').value.trim()) { this.setFieldError('u_username', this.t('field_required')); return; }
        body.username = document.getElementById('u_username').value.trim();
        if (!pwd) { this.setFieldError('u_password', this.t('field_required')); return; }
        body.password = pwd;
        if (!this.validateForm({ u_username: [{rule:'required'}], u_password: [{rule:'required'},{rule:'minlen',param:6}] })) return;
        // 新建用户时把勾选的项目一并提交，后端在创建后立即初始化业务身份
        const checked = Array.from(document.querySelectorAll('input[name="u_project"]:checked')).map(c => Number(c.value));
        if (!checked.length) { this.toast(this.t('user_project_required'), 'error'); return; }
        body.project_ids = checked; body.default_project_id = checked[0];
      } else {
        if (pwd) { body.password = pwd; if (pwd.length < 6) { this.setFieldError('u_password', this.t('pwd_min_len')); return; } }
      }
      try {
        await this.api('/api/users' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', body);
        // 项目分配（平台管理员功能）：新建用户已在 body.project_ids 提交，
        // 编辑用户才需要单独调分配接口覆盖式更新
        if (id && projectCheckboxes) {
          const checked = Array.from(document.querySelectorAll('input[name="u_project"]:checked')).map(c => Number(c.value));
          await this.api('/api/users/' + id + '/projects', 'PUT', { project_ids: checked, default_project_id: checked[0] });
        }
        this.closeModal();
        this.toast(id ? this.t('updated') : this.t('added'));
        this.renderUsers();
      } catch (e) { this.toast(e.message, 'error'); }
    });
    // 弹窗插入后绑定角色选择联动：切角色时权限矩阵按新角色默认值重置
    const roleSelect = document.getElementById('u_role');
    if (roleSelect) roleSelect.addEventListener('change', () => this.onUserRoleChange(roleSelect.value));
  },

  async loadPermCatalog() {
    if (!this._permCatalog) this._permCatalog = await this.api('/api/permissions/catalog');
    return this._permCatalog;
  },

  renderPermMatrix(catalog, grants, adminLocked) {
    const rows = catalog.modules.map(m => {
      const acts = grants[m.key] || [];
      const boxes = m.actions.map(a => {
        // 优先取「模块_动作」专属文案（退货/盘点等模块的动作语义与通用文案不同）
        const modKey = 'perm_' + m.key + '_' + a;
        const modLabel = this.t(modKey);
        const label = modLabel !== modKey
          ? modLabel
          : (m.key === 'price' && a === 'edit') ? this.t('perm_price_edit') : this.t('perm_' + a);
        return `<label class="u-label-inline perm-act"><input type="checkbox" data-perm="${m.key}" value="${a}" ${acts.includes(a) ? 'checked' : ''} ${adminLocked ? 'disabled' : ''}>${label}</label>`;
      }).join('');
      return `<div class="perm-row"><span class="perm-row-name">${this.t('nav_' + (m.key === 'dashboard' ? 'home' : m.key))}</span><span class="perm-acts">${boxes}</span></div>`;
    }).join('');
    return `<div class="form-group u-full"><label>${this.t('perm_title')}</label><div id="u_perm_matrix" class="perm-matrix">${rows}</div><div class="u-fs-11 u-mt-1 perm-hint">${this.t(adminLocked ? 'perm_admin_hint' : 'perm_hint')}</div></div>`;
  },

  onUserRoleChange(role) {
    if (!this._permCatalog) return;
    const defaults = this._permCatalog.roles[role] || {};
    const locked = role === 'admin';
    document.querySelectorAll('#u_perm_matrix input[type=checkbox]').forEach(cb => {
      cb.checked = (defaults[cb.dataset.perm] || []).includes(cb.value);
      cb.disabled = locked;
    });
  },

  collectUserPerms() {
    const out = {};
    document.querySelectorAll('#u_perm_matrix input[type=checkbox]:checked').forEach(cb => {
      (out[cb.dataset.perm] = out[cb.dataset.perm] || []).push(cb.value);
    });
    return out;
  },

  // 剩余秒数 → 「HH:mm」，只用于展示「锁定至」；跨天不特殊处理，仍显示时刻
  lockUntilText(sec) {
    const d = new Date(Date.now() + Math.max(0, Number(sec) || 0) * 1000);
    return this.pad2(d.getHours()) + ':' + this.pad2(d.getMinutes());
  },

  unlockUser(id) {
    if (!this.can('users', 'edit')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    const u = (this._usersData || []).find(d => d.control_id === id);
    // 用户名来自库里的用户输入，必须转义后再拼进 confirmDialog 的 innerHTML
    this.confirmDialog(this.t('user_unlock'), this.t('cf_unlock_user_msg').replace('{name}', this.docEsc((u && u.username) || '')), async () => {
      try {
        await this.api('/api/users/' + id + '/unlock', 'POST');
        this.toast(this.t('user_unlocked'));
        this.renderUsers();
      } catch (e) { this.toast(e.message, 'error'); }
    });
  },

  deleteUser(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    if (!this.can('users', 'delete')) { this.toast(this.t('no_perm_msg'), 'error'); return; }
    if (Number(id) === Number(this.user.control_id || this.user.id)) { this.toast(this.t('user_self_delete_blocked'), 'error'); return; }
    this.confirmDialog(this.t('cf_delete_user'), this.t('cf_delete_user_msg'), async () => {
      try { await this.api('/api/users/' + id, 'DELETE'); this.toast(this.t('deleted')); this.renderUsers(); }
      catch (e) { this.toast(e.message, 'error'); }
    });
  },

  // ========== 项目管理（多租户，仅平台管理员可见） ==========
  async renderProjects() {
    const addBtn = `<button type="button" class="btn btn-outline" data-act="showProjectHistory">${this.t('proj_history')}</button> <button type="button" class="btn btn-outline" data-act="showPlatformLog">${this.t('plat_log')}</button> <button type="button" class="btn btn-primary" data-act="editProject">+ ${this.t('proj_add')}</button>`;
    const toolbar = this.renderTableToolbar('proj_filter', 'App.onProjectsFilter()', addBtn);
    this.setMain(this.pageWrap(this.icon('settings', 'icon--title') + ' ' + this.t('proj_title'), this.t('proj_desc'), '', `<div id="projects-content" class="data-page"><div class="data-toolbar">${toolbar}</div><div class="data-scroll" id="projects-scroll"></div></div>`));
    try {
      this._projectsData = await this.api('/api/projects');
      this.renderProjectsTable();
    } catch (e) { document.getElementById('projects-scroll').innerHTML = this.emptyState(this.docEsc(e.message)); }
  },

  renderProjectsTable() {
    const data = this._projectsData || [];
    const kw = (document.getElementById('proj_filter') || {}).value || '';
    let filtered = data;
    if (kw.trim()) filtered = this.filterByKeywords(data, kw, ['project_code','project_name']);
    const headers = [
      ['project_code', this.t('proj_code')], ['project_name', this.t('proj_name')],
      ['status', this.t('user_status'), 'center'], ['created_at', this.t('ledger_date')]
    ];
    const thHtml = headers.map(h => this.sortTh(h[1], h[0], 'projects', h[2])).join('') + `<th class="text-center"></th>`;
    let tbody;
    if (filtered.length === 0) {
      // 空状态行只显示「暂无数据」：顶部工具栏已有「+ 新建项目」按钮，空行内再放一个是冗余入口
      tbody = this.emptyRow(headers.length + 1, null, {});
    } else {
      tbody = filtered.map(p => {
        const stBadge = this.badgeHtml(p.status === 'active' ? 'badge-success' : (p.status === 'archived' ? 'badge-muted' : 'badge-warning'), this.t(p.status === 'active' ? 'status_active' : (p.status === 'archived' ? 'proj_archived' : 'status_disabled')));
        const toggle = p.status === 'archived' ? '' : `<span class="action-link" data-act="toggleProject" data-id="${p.id}">${this.t(p.status === 'active' ? 'proj_disable' : 'proj_enable')}</span>`;
        // 彻底删除：仅停用/归档项目可删（active 不允许直接删）；最后一个项目不允许删（删了系统锁死）
        const isLast = (this._projectsData || []).length <= 1;
        const del = !isLast && (p.status === 'disabled' || p.status === 'archived')
          ? ` <span class="action-link danger" data-act="deleteProject" data-id="${p.id}">${this.t('proj_delete')}</span>`
          : '';
        return `<tr><td class="cell-code">${this.docEsc(p.project_code)}</td><td>${this.docEsc(p.project_name)}</td><td class="text-center">${stBadge}</td><td>${this.fmtDateTime(p.created_at)}</td><td class="text-center">${toggle}${del}</td></tr>`;
      }).join('');
    }
    document.getElementById('projects-scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>`;
  },

  onProjectsFilter() { this.renderProjectsTable(); },

  async showProjectHistory() {
    // 工具栏：返回按钮 + 项目筛选 + 关键字搜索 + 分页
    const projects = this._projectsData || [];
    const projOpts = [`<option value="">${this.t('proj_all')}</option>`]
      .concat(projects.map(p => `<option value="${p.id}">${this.docEsc(p.project_name)}</option>`)).join('');
    const toolbar = `<div class="u-flex-wrap-center u-flex-wrap-center--gap">
      <button type="button" class="btn btn-outline" data-act="gotoPage" data-goto-page="projects">${this.t('nav_projects')}</button>
      <select id="ph_project" class="u-select-transparent" style="height:var(--control-h)">${projOpts}</select>
      <div class="form-group" style="flex:1;max-width:320px;margin:0;margin-right:auto">
        <input id="ph_keyword" type="text" placeholder="${this.t('quick_filter_ph')}" style="width:100%">
      </div>
      <button type="button" class="btn btn-outline btn-sm" data-act="clearProjectHistoryFilter" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
    </div>`;
    this.setMain(this.pageWrap(this.icon('settings', 'icon--title') + ' ' + this.t('proj_history'), '', '',
      `<div class="data-page"><div class="data-toolbar">${toolbar}</div><div class="data-scroll" id="project-history-scroll"></div><div class="pu-pager" id="project-history-pager"></div></div>`));
    // 翻页/每页条数切换都通过 _tableRenderers 回调到加载方法
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['project-history'] = () => this.loadProjectHistory();
    this.getTableState('project-history').page = 1;
    this.loadProjectHistory();
  },

  // 筛选输入/切换时回第一页再重新加载（输入做防抖）
  onProjectHistoryFilter() {
    const st = this.getTableState('project-history');
    st.page = 1;
    clearTimeout(this._phTimer);
    this._phTimer = setTimeout(() => this.loadProjectHistory(), 200);
  },

  clearProjectHistoryFilter() {
    const kw = document.getElementById('ph_keyword');
    const proj = document.getElementById('ph_project');
    if (kw) kw.value = '';
    if (proj) proj.value = '';
    this.onProjectHistoryFilter();
  },

  async loadProjectHistory() {
    const scroll = document.getElementById('project-history-scroll');
    const pager = document.getElementById('project-history-pager');
    const st = this.getTableState('project-history');
    const kw = (document.getElementById('ph_keyword') || {}).value || '';
    const projId = (document.getElementById('ph_project') || {}).value || '';
    const qs = new URLSearchParams();
    if (kw.trim()) qs.set('keyword', kw.trim());
    if (projId) qs.set('project_id', projId);
    qs.set('page', String(st.page));
    qs.set('pageSize', String(st.pageSize));
    try {
      const res = await this.api('/api/project-history?' + qs.toString());
      // 服务端分页返回 { rows, total, page, page_size }；兼容老裸数组
      const rows = res.rows || res;
      const total = res.total != null ? res.total : rows.length;
      this._tableTotals = this._tableTotals || {};
      this._tableTotals['project-history'] = total;
      const body = rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>${this.t('proj_name')}</th><th>${this.t('proj_history_action')}</th><th>${this.t('proj_history_detail')}</th><th>${this.t('ledger_date')}</th></tr></thead><tbody>${rows.map(r =>
          `<tr><td>${this.docEsc(r.project_name || '')}</td><td>${this.docEsc(this.t('proj_history_' + r.action))}</td><td>${this.docEsc(r.description || '')}</td><td>${this.docEsc(this.fmtDateTime(r.created_at))}</td></tr>`
        ).join('')}</tbody></table></div>`
        : this.emptyState(this.t('proj_history_empty'));
      scroll.innerHTML = body;
      if (pager) pager.innerHTML = total > st.pageSize ? this.renderPager('project-history', total) : '';
    } catch (e) {
      scroll.innerHTML = this.emptyState(this.docEsc(e.message));
      if (pager) pager.innerHTML = '';
    }
  },

  // ========== 平台统一日志 ==========
  async showPlatformLog() {
    const catOpts = [
      ['', 'plat_cat_all'], ['project', 'plat_cat_project'], ['platform-user', 'plat_cat_platform_user'],
      ['assignment', 'plat_cat_assignment'], ['auth', 'plat_cat_auth'], ['security', 'plat_cat_security'], ['system', 'plat_cat_system'],
    ].map(([v, k]) => `<option value="${v}">${this.t(k)}</option>`).join('');
    const toolbar = `<div class="u-flex-wrap-center u-flex-wrap-center--gap">
      <button type="button" class="btn btn-outline" data-act="gotoPage" data-goto-page="projects">${this.t('nav_projects')}</button>
      <select id="pl_category" class="u-select-transparent" style="height:var(--control-h)">${catOpts}</select>
      <div class="form-group" style="flex:1;max-width:320px;margin:0;margin-right:auto">
        <input id="pl_keyword" type="text" placeholder="${this.t('quick_filter_ph')}" style="width:100%">
      </div>
      <button type="button" class="btn btn-outline btn-sm" data-act="clearPlatformLogFilter" title="${this.t('pu_clear_filter')}">${this.t('pu_clear_filter')}</button>
      <button type="button" class="btn btn-danger btn-sm" data-act="clearPlatformLog">${this.t('plat_clear')}</button>
    </div>`;
    this.setMain(this.pageWrap(this.icon('settings', 'icon--title') + ' ' + this.t('plat_log'), '', '',
      `<div class="data-page"><div class="data-toolbar">${toolbar}</div><div class="data-scroll" id="platform-log-scroll"></div><div class="pu-pager" id="platform-log-pager"></div></div>`));
    this._tableRenderers = this._tableRenderers || {};
    this._tableRenderers['platform-log'] = () => this.loadPlatformLog();
    this.getTableState('platform-log').page = 1;
    this.loadPlatformLog();
  },

  onPlatformLogFilter() {
    const st = this.getTableState('platform-log');
    st.page = 1;
    clearTimeout(this._plTimer);
    this._plTimer = setTimeout(() => this.loadPlatformLog(), 200);
  },

  clearPlatformLogFilter() {
    const kw = document.getElementById('pl_keyword');
    const cat = document.getElementById('pl_category');
    if (kw) kw.value = '';
    if (cat) cat.value = '';
    this.onPlatformLogFilter();
  },

  // 清空平台日志：二次确认 + 输入确认短语（破坏性操作，后端校验平台管理员 + 双语短语）
  clearPlatformLog() {
    const phrase = this.t('plat_clear_phrase');
    const bodyHtml = `<div class="confirm-input-row">${this.t('plat_clear_phrase_hint', { phrase })}<input id="cf-plat-clear-phrase" class="confirm-input" type="text" autocomplete="off"></div>`;
    this.confirmDialog(
      this.t('plat_clear_confirm_title'),
      this.t('plat_clear_confirm_msg'),
      async () => {
        const v = (document.getElementById('cf-plat-clear-phrase') || {}).value || '';
        if (String(v).trim().toUpperCase() !== phrase) { this.toast(this.t('plat_clear_phrase_bad'), 'error'); return; }
        try {
          const data = await this.api('/api/platform-log', 'DELETE', { confirm: phrase });
          this.getTableState('platform-log').page = 1;
          this.toast(this.t('plat_clear_done', { n: data.deleted || 0 }));
          await this.loadPlatformLog();
        } catch (e) {
          this.toast(e.message, 'error');
        }
      },
      undefined, 'danger',
      { bodyHtml, onOpened: () => {
        const input = document.getElementById('cf-plat-clear-phrase');
        if (input) { input.focus(); input.onkeydown = e => { if (e.key === 'Enter') document.getElementById('cf-ok').click(); }; }
      }}
    );
  },

  // 平台日志分类名映射：category 是中划线格式（platform-user），i18n key 是下划线（plat_cat_platform_user）
  _platformLogCategoryText(category) {
    const map = {
      'project': 'plat_cat_project',
      'platform-user': 'plat_cat_platform_user',
      'assignment': 'plat_cat_assignment',
      'auth': 'plat_cat_auth',
      'security': 'plat_cat_security',
      'system': 'plat_cat_system',
    };
    return this.t(map[category] || 'plat_cat_all');
  },

  // 平台日志说明文案：按 action 的 i18n key + detail_json 参数现拼，切语言时即时切换。
  // 历史数据（无 detail_json 或无对应 key）fallback 到服务端写死的 description。
  _platformLogDescription(r) {
    const descKeyMap = {
      'user-created': 'plat_desc_user_created',
      'user-deleted': 'plat_desc_user_deleted',
      'user-updated': 'plat_desc_user_updated',
      'user-status-changed': 'plat_desc_user_status_changed',
      'user-password-reset': 'plat_desc_user_password_reset',
      'user-password-changed': 'plat_desc_user_password_changed',
      'user-password-change-failed': 'plat_desc_user_password_change_failed',
      'user-role-change': 'plat_desc_user_role_change',
      'user-permission-change': 'plat_desc_user_permission_change',
      'user-login-unlocked': 'plat_desc_user_login_unlocked',
      'user-assigned': 'plat_desc_user_assigned',
      'user-unassigned': 'plat_desc_user_unassigned',
      'login': 'plat_desc_login',
      'login-failed': 'plat_desc_login_failed',
      'created': 'plat_desc_project_created',
      'renamed': 'plat_desc_project_renamed',
      'active': 'plat_desc_project_active',
      'disabled': 'plat_desc_project_disabled',
      'archived': 'plat_desc_project_archived',
      'restored': 'plat_desc_project_restored',
      'platform-log-cleared': 'plat_desc_platform_log_cleared',
    };
    const key = descKeyMap[r.action];
    if (!key) return r.description || '';
    // 解析 detail_json 取参数
    let params = {};
    try {
      if (r.detail_json) params = JSON.parse(r.detail_json) || {};
    } catch (_) { /* ignore */ }
    // 项目名称优先用 detail 里的 project_name（含编码），否则用 target
    let projectLabel = params.project_name || '';
    if (projectLabel && params.project_code) projectLabel = `${projectLabel}（${params.project_code}）`;
    return this.t(key, {
      target: r.target || '',
      project: projectLabel || r.target || '',
      n: params.deleted || '',
      old: params.old || '',
      new: params.new || '',
      changes: params.changes || '',
    });
  },

  // 平台日志状态徽章：对齐系统日志的成功/失败/拒绝
  _platformLogStatusBadge(status) {
    const map = {
      'success': ['plat_status_success', 'badge-ok'],
      'failed': ['plat_status_failed', 'badge-err'],
      'denied': ['plat_status_denied', 'badge-warn'],
    };
    const [key, cls] = map[status] || ['plat_status_success', 'badge-ok'];
    return `<span class="badge ${cls}">${this.t(key)}</span>`;
  },

  // 平台日志详情 modal：与系统日志详情同构，meta 用平台日志自身字段，
  // 结构化 detail_json 复用系统日志的 auditDetailModel + auditFieldsHtml 渲染。
  showPlatformLogDetail(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    const rows = this._platformLogRows || [];
    const r = rows.find(x => String(x.id) === String(id));
    if (!r) return;
    const esc = v => this.docEsc(v == null ? '' : String(v));
    // 平台日志只有 detail_json（没有 detail 纯文本字段），auditDetailModel 已兼容该形态
    const m = this.auditDetailModel(r);
    const statusText = r.status === 'success' ? this.t('plat_status_success')
      : r.status === 'failed' ? this.t('plat_status_failed')
        : r.status === 'denied' ? this.t('plat_status_denied') : (r.status || '—');
    const meta = [
      [this.t('plat_log_actor'), r.actor || '—'],
      [this.t('plat_log_category'), this._platformLogCategoryText(r.category)],
      [this.t('plat_log_action'), this._platformLogActionText(r.action)],
      [this.t('plat_log_target'), r.target || '—'],
      [this.t('plat_log_status'), statusText],
      [this.t('audit_col_ip'), r.ip || '—'],
      [this.t('ledger_date'), this.fmtDateTime(r.created_at, true) || '—'],
    ];
    const metaHtml = `<dl class="audit-kv">${meta.map(([k, v]) =>
      `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
    let content;
    if (m.kind === 'obj') content = this.auditFieldsHtml(m.obj);
    else if (m.kind === 'text-key') content = `<div class="audit-val">${esc(this._platformLogDescription(r) || '—')}</div>`;
    else if (m.kind === 'text') {
      content = `${(m.invalid || m.loose) ? `<p class="audit-note">${esc(this.t('audit_detail_invalid'))}</p>` : ''}<pre class="audit-raw">${esc(m.text)}</pre>`;
    } else content = '<span class="audit-nil">—</span>';
    const body = `<h4 class="audit-sec-title">${esc(this.t('audit_detail_meta'))}</h4>${metaHtml}
      <h4 class="audit-sec-title">${esc(this.t('audit_detail_content'))}</h4>${content}`;
    this.showModal(`<h3>${esc(this.t('audit_detail_title'))}</h3>`, body, this.t('close'), () => this.closeModal());
    const cancelBtn = document.getElementById('modal-cancel-btn');
    if (cancelBtn) cancelBtn.style.display = 'none';
  },

  // 平台日志操作名映射：复用已有 i18n key
  _platformLogActionText(action) {
    const map = {
      'user-assigned': 'proj_history_user_assigned',
      'user-unassigned': 'proj_history_user_unassigned',
      'created': 'proj_history_created', 'renamed': 'proj_history_renamed',
      'active': 'proj_history_active', 'disabled': 'proj_history_disabled',
      'archived': 'proj_history_archived', 'restored': 'proj_history_restored',
      'login': 'proj_history_login',
      'user-created': 'plat_act_user_created', 'user-deleted': 'plat_act_user_deleted',
      'user-updated': 'plat_act_user_updated',
      'user-status-changed': 'plat_act_user_status_changed',
      'user-password-reset': 'plat_act_user_password_reset',
      'user-password-changed': 'plat_act_user_password_changed',
      'user-password-change-failed': 'plat_act_user_password_change_failed',
      'user-role-change': 'plat_act_user_role_change',
      'user-permission-change': 'plat_act_user_permission_change',
      'user-login-unlocked': 'plat_act_user_login_unlocked',
      'login-failed': 'plat_act_login_failed',
      'platform-log-cleared': 'plat_act_cleared',
    };
    return this.t(map[action] || action);
  },

  async loadPlatformLog() {
    const scroll = document.getElementById('platform-log-scroll');
    const pager = document.getElementById('platform-log-pager');
    const st = this.getTableState('platform-log');
    const kw = (document.getElementById('pl_keyword') || {}).value || '';
    const cat = (document.getElementById('pl_category') || {}).value || '';
    const qs = new URLSearchParams();
    if (kw.trim()) qs.set('keyword', kw.trim());
    if (cat) qs.set('category', cat);
    qs.set('page', String(st.page));
    qs.set('pageSize', String(st.pageSize));
    try {
      const res = await this.api('/api/platform-log?' + qs.toString());
      const rows = res.rows || res;
      const total = res.total != null ? res.total : rows.length;
      this._tableTotals = this._tableTotals || {};
      this._tableTotals['platform-log'] = total;
      // 缓存当前页行数据，供说明列点击弹详情 modal 按 id 查找
      this._platformLogRows = rows;
      const body = rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>${this.t('plat_log_actor')}</th><th>${this.t('plat_log_category')}</th><th>${this.t('plat_log_action')}</th><th>${this.t('plat_log_target')}</th><th>${this.t('plat_log_detail')}</th><th>${this.t('plat_log_status')}</th><th>${this.t('ledger_date')}</th></tr></thead><tbody>${rows.map(r => {
          const desc = this._platformLogDescription(r);
          const descCell = desc
            ? `<div class="audit-detail-cell" title="${this.docEsc(desc)}" data-act="showPlatformLogDetail" data-id="${Number(r.id)}">${this.docEsc(desc)}</div>`
            : '<span class="audit-nil">—</span>';
          return `<tr><td>${this.docEsc(r.actor || '')}</td><td>${this.docEsc(this._platformLogCategoryText(r.category))}</td><td>${this.docEsc(this._platformLogActionText(r.action))}</td><td>${this.docEsc(r.target || '')}</td><td>${descCell}</td><td>${this._platformLogStatusBadge(r.status)}</td><td>${this.docEsc(this.fmtDateTime(r.created_at))}</td></tr>`;
        }).join('')}</tbody></table></div>`
        : this.emptyState(this.t('plat_log_empty'));
      scroll.innerHTML = body;
      if (pager) pager.innerHTML = total > st.pageSize ? this.renderPager('platform-log', total) : '';
    } catch (e) {
      scroll.innerHTML = this.emptyState(this.docEsc(e.message));
      if (pager) pager.innerHTML = '';
    }
  },

  async toggleProject(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    const p = (this._projectsData || []).find(d => d.id === id);
    if (!p) return;
    const next = p.status === 'active' ? 'disabled' : 'active';
    this.confirmDialog(this.t('proj_toggle_title'), this.t(next === 'disabled' ? 'proj_disable_msg' : 'proj_enable_msg').replace('{name}', this.docEsc(p.project_name)), async () => {
      try {
        await this.api('/api/projects/' + id + '/status', 'POST', { status: next });
        this.toast(this.t('updated'));
        this.renderProjects();
      } catch (e) { this.toast(e.message, 'error'); }
    });
  },

  // 彻底删除项目（高风险）：弹出输入框要求输入 "DELETE PROJECT {code}" 确认
  deleteProject(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    const p = (this._projectsData || []).find(d => d.id === id);
    if (!p) return;
    const expected = 'DELETE PROJECT ' + p.project_code;
    this.showModal(`<h3><span class="u-danger-xs">${this.t('proj_delete_title')}</span></h3>`, `
      <div class="form-group">
        <div class="u-fs-11 u-warning-mt-2">${this.t('proj_delete_warn').replace('{name}', this.docEsc(p.project_name)).replace('{code}', this.docEsc(p.project_code))}</div>
      </div>
      <div class="form-group">
        <label>${this.t('proj_delete_confirm_label')}</label>
        <input id="pj_del_confirm" placeholder="${this.docEsc(expected)}" autocapitalize="none" autocomplete="off">
        <div class="u-fs-11 u-muted">${this.t('proj_delete_confirm_hint').replace('{expected}', this.docEsc(expected))}</div>
        <div class="form-error" id="pj_del_confirm_error"></div>
      </div>`, this.t('proj_delete_btn'), async () => {
      const confirm = document.getElementById('pj_del_confirm').value.trim();
      if (confirm !== expected) { this.setFieldError('pj_del_confirm', this.t('proj_delete_mismatch')); return false; }
      try {
        await this.api('/api/projects/' + id, 'DELETE', { confirm });
        this.toast(this.t('proj_deleted'));
        this.closeModal();
        this.renderProjects();
      } catch (e) { this.toast(e.message, 'error'); return false; }
    });
  },

  editProject(idOrEl) {
    const id = idOrEl instanceof Element ? Number(idOrEl.dataset.id) : idOrEl;
    const p = id ? (this._projectsData || []).find(d => d.id === id) : null;
    // 项目编码创建后不可改（库路径由编码决定），只允许改名称
    const codeField = p
      ? `<div class="form-group"><label>${this.t('proj_code')}</label><input value="${this.docEsc(p.project_code)}" readonly><div class="u-fs-11 u-muted">${this.t('proj_code_locked')}</div></div>`
      : `<div class="form-group"><label>${this.t('proj_code')} *</label><input id="pj_code" placeholder="如 shop-01" autocapitalize="none" autocorrect="off" spellcheck="false"><div class="u-fs-11 u-muted">${this.t('proj_code_hint')}</div><div class="form-error" id="pj_code_error"></div></div>`;
    this.showModal(`<h3>${id ? this.t('proj_edit') : this.t('proj_add')}</h3>`, `<div class="form-grid form-grid--mid">
      ${codeField}
      <div class="form-group"><label>${this.t('proj_name')} *</label><input id="pj_name" value="${this.docEsc((p && p.project_name) || '')}"><div class="form-error" id="pj_name_error"></div></div>
    </div>`, this.t('save'), async () => {
      const name = document.getElementById('pj_name').value.trim();
      if (!name) { this.setFieldError('pj_name', this.t('field_required')); return; }
      if (id) {
        try { await this.api('/api/projects/' + id, 'PUT', { project_name: name }); this.toast(this.t('updated')); this.closeModal(); this.renderProjects(); }
        catch (e) { this.toast(e.message, 'error'); }
      } else {
        const code = (document.getElementById('pj_code').value || '').trim().toLowerCase();
        if (!code) { this.setFieldError('pj_code', this.t('field_required')); return; }
        if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(code)) { this.setFieldError('pj_code', this.t('proj_code_invalid')); return; }
        try {
          await this.api('/api/projects', 'POST', { project_code: code, project_name: name });
          this.toast(this.t('added')); this.closeModal(); this.renderProjects();
        } catch (e) { this.toast(e.message, 'error'); }
      }
    });
  },

});

// ========== P3-1: 管理员模块内联事件迁移 — 全局委托 ==========
document.addEventListener('input', e => {
  const id = e.target.id;
  if (id === 'u_username' || id === 'u_password') { App.clearFieldError(id); }
});

document.addEventListener('change', e => {
  if (e.target.id === 'u_role') { App.onUserRoleChange(e.target.value); }
  // 项目变更记录页的项目筛选下拉
  if (e.target.id === 'ph_project') { App.onProjectHistoryFilter(); }
});

// 项目变更记录页关键字输入（防抖由 onProjectHistoryFilter 内部处理）
document.addEventListener('input', e => {
  if (e.target.id === 'ph_keyword') { App.onProjectHistoryFilter(); }
  if (e.target.id === 'pl_keyword') { App.onPlatformLogFilter(); }
});

// 平台日志页类别筛选
document.addEventListener('change', e => {
  if (e.target.id === 'pl_category') { App.onPlatformLogFilter(); }
});
