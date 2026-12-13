/**
 * 仪表盘 —— 指标卡与 Chart.js 图表
 * 注意：主题切换时需 destroyCharts() 后重建，图表颜色动态取值
 */
Object.assign(App, {
  // 成本差异原因：字典缺失时回落原始值，不暴露 cv_reason_xxx 这类 key
  cvReasonLabel(reason) {
    const k = 'cv_reason_' + String(reason || ''), v = this.t(k);
    return v === k ? String(reason || '') : v;
  },

  // ========== 仪表盘 ==========
  async renderDashboard() {
    this.setMain(this.pageWrap(this.icon('home', 'icon--title') + ' ' + this.t('dash_title'), this.t('dash_desc'), '', `<div id="dashboard-content">${this.skeleton('metrics')}${this.skeleton('charts')}</div>`));
    try {
      const data = await this.api('/api/dashboard');
      // 无价格权限时服务端不返回金额字段，据此决定金额卡片/图表/列是否渲染
      const vp = 'total_value' in data;
      let html = '';
      const cv = data.cost_variance || { total: 0, count: 0, ratio: 0.05, exceeded: false };
      const cvSub = cv.count
        ? this.t('dash_cost_variance_count', { n: cv.count })
        : this.t('dash_cost_variance_none');
      // 主指标 4/5 张（规模 / 金额 / 预警 / 本月入库笔数 / 本月出库笔数）：一屏一行读完
      const mini = (label, value, sub, icon, cls, extra = '') =>
        `<div class="dash-mini ${cls || ''}" ${extra}><div class="dash-mini-label">${this.icon(icon, 'icon--metric')} ${label}</div><div class="dash-mini-value">${value}</div><div class="dash-mini-sub">${sub}</div></div>`;
      html += `<div class="metric-grid ${vp ? 'metric-grid--five' : 'metric-grid--quad'}">
        <div class="metric-card"><div class="metric-label">${this.icon('tag', 'icon--metric')} ${this.t('dash_total_items')}</div><div class="metric-value">${data.total_items}</div><div class="metric-sub">${this.t('dash_items_sub')}</div></div>
        ${vp ? `<div class="metric-card metric-success"><div class="metric-label">${this.icon('wallet', 'icon--metric')} ${this.t('dash_total_value')}</div><div class="metric-value">${this.fmtMoney(data.total_value)}</div><div class="metric-sub">${this.t('dash_value_sub')}</div></div>` : ''}
        <div class="metric-card metric-warning"><div class="metric-label">${this.icon('alert', 'icon--metric')} ${this.t('dash_alerts')}</div><div class="metric-value">${data.alert_count}</div><div class="metric-sub">${this.t('dash_alerts_sub')}</div></div>
        <div class="metric-card metric-info"><div class="metric-label">${this.icon('inbound', 'icon--metric')} ${this.t('dash_month_in_count')}</div><div class="metric-value">${data.month_in_count || 0}</div><div class="metric-sub">${this.t('dash_txn_in_sub')}</div></div>
        <div class="metric-card metric-warning"><div class="metric-label">${this.icon('outbound', 'icon--metric')} ${this.t('dash_month_out_count')}</div><div class="metric-value">${data.month_out_count || 0}</div><div class="metric-sub">${this.t('dash_txn_out_sub')}</div></div>
      </div>`;
      // 次要指标条只保留「钱」的三项，笔数与预警已上移到主卡，不再重复
      const miniItems = [
        ...(vp ? [
          mini(this.t('dash_cost_variance'), this.fmtMoney(cv.total), cvSub + (cv.exceeded ? ' · ' + this.t('dash_cost_variance_alert', { pct: Math.round(cv.ratio * 1000) / 10 }) : ''), 'chart', (cv.exceeded ? 'dash-mini-warn' : '') + ' u-pointer', `data-act="showCostVariance" title="${this.t('dash_cost_variance_desc')}" role="button" tabindex="0"`),
          mini(this.t('dash_month_in'), this.fmtMoney(data.month_in_amount), this.t('dash_month_in_sub'), 'inbound', 'dash-mini-info'),
          mini(this.t('dash_month_out'), this.fmtMoney(data.month_out_amount), this.t('dash_month_out_sub'), 'outbound', 'dash-mini-warn2'),
        ] : []),
      ];
      html += `<div class="dash-mini-strip"><div class="dash-mini-strip-title">${this.t('dash_kpi_secondary')}</div><div class="dash-mini-grid">${miniItems.join('')}</div></div>`;
      html += this.renderMonthBreakdown(data, vp);
      if (vp) html += `<div class="chart-grid"><div class="card"><div class="card-title">${this.t('dash_trend')}</div><div class="chart-container"><canvas id="trendChart"></canvas></div></div><div class="card"><div class="card-title">${this.t('dash_category')}</div><div class="chart-container"><canvas id="categoryChart"></canvas></div></div></div>`;
      if (vp) html += `<div class="card"><div class="card-title">${this.t('dash_top5')}</div><div class="chart-container"><canvas id="topChart"></canvas></div></div>`;
      if (data.alerts.length > 0) {
        html += `<div class="card"><div class="card-title">${this.icon('alert')} ${this.t('dash_alert_list')} — ${data.alert_count} ${this.t('stock_items')}</div><div class="table-wrap"><table><thead><tr><th>${this.t('mat_code')}</th><th>${this.t('mat_category')}</th><th>${this.t('mat_name')}</th><th>${this.t('mat_spec')}</th><th class="text-right">${this.t('stock_on_hand')}</th><th class="text-right">${this.t('stock_min')}</th><th>${this.t('mat_status')}</th></tr></thead><tbody>${data.alerts.map(a => `<tr class="dash-link-row" data-dash="mat" data-code="${this.docEsc(a.code)}" tabindex="0" title="${this.docEsc(this.t('dash_alert_goto'))}"><td><span class="dash-row-link">${this.docEsc(a.code)}</span></td><td>${this.docEsc(a.category || '')}</td><td>${this.docEsc(a.name)}</td><td>${this.docEsc(a.spec || '')}</td><td class="text-right">${this.docEsc(a.on_hand)}</td><td class="text-right">${this.docEsc(a.min_stock)}</td><td>${this.statusBadge(a.stock_status)}</td></tr>`).join('')}</tbody></table></div></div>`;
      }
      if (data.overdue_orders.length > 0) {
        html += `<div class="card"><div class="card-title">${this.icon('cart')} ${this.t('dash_overdue')} (${data.overdue_orders.length})</div><div class="table-wrap"><table><thead><tr><th>${this.t('po_no')}</th><th>${this.t('po_supplier')}</th><th>${this.t('po_expected')}</th><th class="text-center">${this.t('po_overdue')}</th><th>${this.t('po_delivery')}</th>${vp ? `<th class="text-right">${this.t('po_amount')}</th>` : ''}</tr></thead><tbody>${data.overdue_orders.map(o => `<tr class="dash-link-row" data-dash="po" data-code="${this.docEsc(o.po_no)}" tabindex="0" title="${this.docEsc(this.t('dash_po_goto'))}"><td><span class="dash-row-link">${this.docEsc(o.po_no)}</span></td><td>${this.docEsc(o.supplier)}</td><td>${this.fmtDate(o.expected_date)}</td><td class="text-center"><span class="badge badge-danger">${this.docEsc(o.overdue_days)}</span></td><td>${this.statusBadge(o.delivery_status)}</td>${vp ? `<td class="text-right">${this.fmtMoney(o.order_amount)}</td>` : ''}</tr>`).join('')}</tbody></table></div></div>`;
      }
      const dc = document.getElementById('dashboard-content');
      dc.innerHTML = html;
      this.bindDashRows(dc);
      if (!dc.dataset.actDelegated) {
        dc.dataset.actDelegated = '1';
        dc.addEventListener('click', e => {
          const el = e.target.closest('[data-act]');
          if (!el) return;
          if (el.dataset.act === 'showCostVariance') App.showCostVariance();
        });
      }
      // 图表是增强层：即使脚本或画布异常，也不能让指标卡与风险清单一起消失
      await this.safeRenderCharts(data, vp);
    } catch (e) {
      document.getElementById('dashboard-content').innerHTML = this.emptyState(this.docEsc(e.message), { icon: this.icon('alert') });
    }
  },

  // 看板风险行 → 业务明细：事件委托，data-code 由 docEsc 转义，避免内联拼接引号风险
  bindDashRows(root) {
    if (!root || this._dashRowsBound === root) return;
    root.addEventListener('click', e => {
      const tr = e.target.closest && e.target.closest('tr.dash-link-row');
      if (tr) this.dashGoto(tr.dataset.dash, tr.dataset.code);
    });
    root.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest && e.target.closest('tr.dash-link-row');
      if (!tr) return;
      e.preventDefault();
      this.dashGoto(tr.dataset.dash, tr.dataset.code);
    });
    this._dashRowsBound = root;
  },

  dashGoto(kind, code) {
    if (!code) return;
    if (kind === 'mat') {
      // 复用查询中心既有的 ?code= 深链：router 会写入 qPendingCode，查询中心进入后自动按编码定位
      this.gotoPage('query?code=' + encodeURIComponent(code));
    } else if (kind === 'po') {
      // 采购单：设置筛选词并定位到 orders 页签，随后打开该单详情
      const s = this.puState();
      s.tab = 'orders';
      s.f.kw = code;
      s.f.from = ''; s.f.to = ''; s.kpi = '';
      this._puRevealPo = code;
      this.gotoPage('purchase');
    }
  },

  // 本月业务构成：样式与入库/出库/采购保持同一套 pu-card 卡片规范
  renderMonthBreakdown(data, vp) {
    const rows = data.month_breakdown || [];
    const total = data.month_breakdown_total || { doc_count: 0, qty: 0, amount: 0 };
    const dirs = {
      purchase_in: [this.docTypeBadgeClass('采购入库'), 'dash_dir_in'],
      misc_in: [this.docTypeBadgeClass('零星入库'), 'dash_dir_in'],
      purchase_return: [this.docTypeBadgeClass('采购退货'), 'dash_dir_return'],
      misc_return: [this.docTypeBadgeClass('零星退货'), 'dash_dir_return'],
      normal_out: [this.docTypeBadgeClass('正常出库'), 'dash_dir_out'],
      return_with: [this.docTypeBadgeClass('领料退库'), 'dash_dir_return_in'],
      return_without: [this.docTypeBadgeClass('领料退库'), 'dash_dir_return_in'],
    };
    let body;
    if (!total.doc_count) {
      body = this.emptyState(this.t('dash_comp_empty'), { icon: this.icon('check'), pad: 24 });
    } else {
      const amountTh = vp ? `<th class="text-right">${this.t('dash_comp_amount')}</th>` : '';
      body = `<div class="table-wrap"><table><thead><tr>
        <th>${this.t('dash_comp_type')}</th><th class="text-right">${this.t('dash_comp_txns')}</th>
        <th class="text-right">${this.t('dash_comp_qty')}</th>${amountTh}
      </tr></thead><tbody>${rows.map(r => {
        const [cls, dirKey] = dirs[r.key] || ['badge-info', 'dash_dir_in'];
        return `<tr><td><span class="comp-type"><span class="badge ${cls}">${this.t(dirKey)}</span>${this.t('dash_comp_' + r.key)}</span></td>
          <td class="text-right">${r.doc_count}</td><td class="text-right">${this.fmtQty(r.qty)}</td>${vp ? `<td class="text-right">${this.fmtMoney(r.amount)}</td>` : ''}</tr>`;
      }).join('')}
        <tr class="comp-total-row"><td>${this.t('dash_comp_total')}</td><td class="text-right">${total.doc_count}</td>
          <td class="text-right">${this.fmtQty(total.qty)}</td>${vp ? `<td class="text-right">${this.fmtMoney(total.amount)}</td>` : ''}</tr>
      </tbody></table></div>`;
    }
    return `<div class="pu-card"><div class="pu-card-title"><span>${this.icon('chart')}</span>${this.t('dash_comp_title')}<small>${this.t('dash_comp_desc')}</small></div>${body}</div>`;
  },

  // 累计成本差异明细：点开看板卡片后弹出「构成」——每条都能追到来源单据与明细行
  async showCostVariance() {
    try {
      const d = await this.api('/api/cost-variance');
      let body;
      if (!d.rows.length) {
        body = this.emptyState(this.t('cv_empty'), { icon: this.icon('check'), pad: 24 });
      } else {
        // 业务类型存的是中文，英文界面按现有字典翻译
        const BIZ_KEY = {
          '采购入库': 'dash_comp_purchase_in', '零星入库': 'dash_comp_misc_in',
          '采购退货': 'dash_comp_purchase_return', '零星退货': 'dash_comp_misc_return', '正常出库': 'dash_comp_normal_out',
          '领料退库': 'dash_dir_return_in',
        };
        // 无价格权限时服务端已删掉 unit_cost/avg_cost/amount 与 total，按字段存在性决定是否渲染价格列
        const vp = this.priceVisible(d.rows, 'unit_cost');
        const rows = d.rows.map(r => `<tr>
          <td>${this.fmtDate(r.business_date)}</td>
          <td>${this.docEsc(r.source_doc_id || '-')}${r.source_line_id ? `<br><span class="u-muted-xxs">${this.t('cv_line')} #${r.source_line_id}</span>` : ''}</td>
          <td>${BIZ_KEY[r.business_type] ? this.t(BIZ_KEY[r.business_type]) : this.docEsc(r.business_type || '-')}</td>
          <td>${this.docEsc(r.code)}${r.material_name ? `<br><span class="u-muted-xxs">${this.docEsc(r.material_name)}</span>` : ''}</td>
          <td class="text-right">${this.fmtQty(r.qty)}</td>
          ${vp ? `<td class="text-right">${this.fmtQty(r.unit_cost)}</td>
          <td class="text-right">${this.fmtQty(r.avg_cost)}</td>
          <td class="text-right"><b>${this.fmtMoney(r.amount)}</b></td>` : ''}
          <td><span class="badge badge-warning">${this.docEsc(this.cvReasonLabel(r.reason))}</span></td>
        </tr>`).join('');
        body = `<p class="u-muted-sm u-mb-10">${this.t('cv_notice')}</p>
          <div class="table-wrap"><table><thead><tr>
            <th>${this.t('cv_date')}</th><th>${this.t('cv_doc')}</th><th>${this.t('cv_biz')}</th><th>${this.t('cv_code')}</th>
            <th class="text-right">${this.t('cv_qty')}</th>${vp ? `<th class="text-right">${this.t('cv_unit_cost')}</th>
            <th class="text-right">${this.t('cv_avg_cost')}</th><th class="text-right">${this.t('cv_amount')}</th>` : ''}<th>${this.t('cv_reason')}</th>
          </tr></thead><tbody>${rows}</tbody>
          ${vp ? `<tfoot><tr><td colspan="7" class="text-right"><b>${this.t('cv_total')}</b></td>
            <td class="text-right"><b>${this.fmtMoney(d.total)}</b></td><td></td></tr></tfoot>` : ''}</table></div>`;
      }
      this.showModal(`<h3>≠ ${this.t('cv_title')}</h3>`, body, this.t('close'), () => this.closeModal(), null, true);
    } catch (e) { this.toast(e.message, 'error'); }
  },

  renderCharts(data, vp) {
    // 每次重建看板前先销毁旧实例：canvas 已被 innerHTML 替换，但 Chart 及其 resize 监听会残留
    this.destroyCharts();
    if (vp) {
      this.renderTrendChart(data.months_trend);
      this.renderCategoryChart(data.category_values);
      this.renderTopChart(data.top_items);
    }
  },

  async safeRenderCharts(data, vp) {
    const created = (this.charts || []).length;
    try {
      await this.ensureChart();
      this.renderCharts(data, vp);
    } catch (e) {
      // 回收本次已创建的图表实例，避免半初始化实例泄漏
      (this.charts || []).slice(created).forEach(c => { try { c.destroy(); } catch (_) { /* 已销毁 */ } });
      this.charts.length = created;
      document.querySelectorAll('#dashboard-content .chart-container').forEach(box => {
        box.innerHTML = `<div class="chart-fallback">${this.icon('chart', 'icon--tool')}<span>${this.docEsc(this.t('dash_chart_unavailable'))}</span></div>`;
      });
    }
  },

  renderTrendChart(data) {
    const ctx = document.getElementById('trendChart'); if (!ctx) return;
    const tc = this.chartTextColor(), gc = this.chartGridColor();
    const inColor = this.cssVar('--flow-in', '#16a34a'), outColor = this.cssVar('--flow-out', '#f59e0b');
    this.charts.push(new Chart(ctx, { type: 'bar', data: { labels: data.map(d => d.label), datasets: [
      { label: this.t('dash_in_amount'), data: data.map(d => d.in_amount), backgroundColor: inColor, borderRadius: 4 },
      { label: this.t('dash_out_cost'), data: data.map(d => d.out_amount), backgroundColor: outColor, borderRadius: 4 }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { font: { size: 11 }, color: tc } } }, scales: { y: { beginAtZero: true, ticks: { font: { size: 10 }, color: tc }, grid: { color: gc } }, x: { ticks: { font: { size: 10 }, color: tc }, grid: { color: gc } } } } }));
  },

  renderCategoryChart(data) {
    const ctx = document.getElementById('categoryChart'); if (!ctx) return;
    const tc = this.chartTextColor();
    const labels = Object.keys(data), values = Object.values(data);
    const colors = Array.from({ length: 10 }, (_, i) => this.cssVar('--chart-' + (i + 1), '#3b82f6'));
    this.charts.push(new Chart(ctx, { type: 'doughnut', data: { labels, datasets: [{ data: values, backgroundColor: colors }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right', labels: { font: { size: 11 }, color: tc } } } } }));
  },

  renderTopChart(data) {
    const ctx = document.getElementById('topChart'); if (!ctx) return;
    const tc = this.chartTextColor(), gc = this.chartGridColor();
    this.charts.push(new Chart(ctx, { type: 'bar', data: { labels: data.map(d => d.name), datasets: [{ label: this.t('dash_stock_value'), data: data.map(d => d.value), backgroundColor: this.cssVar('--chart-1', '#3b82f6'), borderRadius: 4 }] }, options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true, ticks: { font: { size: 10 }, color: tc }, grid: { color: gc } }, y: { ticks: { font: { size: 11 }, color: tc }, grid: { color: gc } } } } }));
  },

});
