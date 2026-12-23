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
      return `<tr><td class="cell-code">${this.docEsc(u.username)}${u.must_change_pwd ? ' <span class="badge badge-warning">' + this.icon('alert') + '</span>' : ''}</td><td>${this.docEsc(u.name || '')}</td><td class="text-center">${platAdminCell}</td><td>${this.roleLabel(u.role)}</td><td>${projCell}</td><td class="text-center">${this.badgeHtml(u.status === 'active' ? 'badge-success' : 'badge-muted', this.t(u.status === 'active' ? 'status_active' : 'status_disabled'))}</td><td class="text-center">${lockCell}</td><td>${this.fmtDateTime(u.last_login) || '-'}</td><td>${this.fmtDateTime(u.created_at)}</td><td class="text-center">${unlock}${this.rowActions('users', 'editUser', 'id', u.control_id, 'deleteUser', 'id', u.control_id)}</td></tr>`;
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
      <div class="form-group"><label>${this.t('user_role')} *</label><select id="u_role">${roleOpts}</select>${roleHint}</div>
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
    const p = n => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes());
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
    const addBtn = `<button type="button" class="btn btn-primary" data-act="editProject">+ ${this.t('proj_add')}</button>`;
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
      tbody = this.emptyRow(headers.length + 1, null, { actionLabel: this.t('proj_add'), action: 'App.editProject()' });
    } else {
      tbody = filtered.map(p => {
        const stBadge = this.badgeHtml(p.status === 'active' ? 'badge-success' : (p.status === 'archived' ? 'badge-muted' : 'badge-warning'), this.t(p.status === 'active' ? 'status_active' : (p.status === 'archived' ? 'proj_archived' : 'status_disabled')));
        const toggle = p.status === 'archived' ? '' : `<span class="action-link" data-act="toggleProject" data-id="${p.id}">${this.t(p.status === 'active' ? 'proj_disable' : 'proj_enable')}</span>`;
        return `<tr><td class="cell-code">${this.docEsc(p.project_code)}</td><td>${this.docEsc(p.project_name)}</td><td class="text-center">${stBadge}</td><td>${this.fmtDateTime(p.created_at)}</td><td class="text-center">${toggle}</td></tr>`;
      }).join('');
    }
    document.getElementById('projects-scroll').innerHTML = `<div class="table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${tbody}</tbody></table></div>`;
  },

  onProjectsFilter() { this.renderProjectsTable(); },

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
});
