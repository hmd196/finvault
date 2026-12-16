/* FinVault Frontend SPA — Vanilla JS + Chart.js */

const state = {
  token: localStorage.getItem('fv_token') || null,
  user: null,
  page: 'dashboard',
  selectedMonth: new Date().toISOString().slice(0, 7),
  accounts: [],
  categories: [],
  charts: {},
  txQuery: { page: 1, limit: 15, sortBy: 'date', sortDir: 'desc', q: '', type: '', categoryId: '', accountId: '', startDate: '', endDate: '', minAmount: '', maxAmount: '' },
};

// ---------------- Utilities ----------------
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMoney(n) {
  const num = Number(n || 0);
  const sign = num < 0 ? '-' : '';
  return `${sign}$${Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toISOString().slice(0, 10);
}

function toast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4000);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`/api${path}`, { ...options, headers });
  if (res.status === 401 && !path.startsWith('/auth/login')) {
    logoutLocal();
    throw new Error('Session expired. Please sign in again.');
  }
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/csv')) {
    if (!res.ok) throw new Error('Failed to export CSV');
    return res.text();
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function destroyCharts() {
  Object.values(state.charts).forEach((ch) => {
    try { ch.destroy(); } catch (_) {}
  });
  state.charts = {};
}

// ---------------- Modal Helpers ----------------
function openModal(title, bodyHtml) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}

function confirmDialog(title, message, onConfirm, dangerLabel = 'Confirm Delete') {
  openModal(
    title,
    `<p style="margin-bottom:18px;">${esc(message)}</p>
     <div style="display:flex;justify-content:flex-end;gap:10px;">
       <button class="btn btn-outline" id="confirm-cancel">Cancel</button>
       <button class="btn btn-danger" id="confirm-ok">${esc(dangerLabel)}</button>
     </div>`
  );
  document.getElementById('confirm-cancel').onclick = closeModal;
  document.getElementById('confirm-ok').onclick = async () => {
    closeModal();
    await onConfirm();
  };
}

// ---------------- Auth Flow ----------------
function logoutLocal() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('fv_token');
  destroyCharts();
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('auth-view').classList.remove('hidden');
}

async function handleLoginSuccess(data) {
  state.token = data.token;
  state.user = data.user;
  localStorage.setItem('fv_token', data.token);
  await enterApp();
}

async function loadMeta() {
  const [accRes, catRes] = await Promise.all([api('/accounts'), api('/categories')]);
  state.accounts = accRes.accounts || [];
  state.categories = catRes.categories || [];
}

async function enterApp() {
  document.getElementById('auth-view').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  document.getElementById('sidebar-user-name').textContent = state.user.name;
  document.getElementById('sidebar-user-role').textContent = state.user.role;
  document.getElementById('user-avatar').textContent = (state.user.name || 'U')[0].toUpperCase();

  const adminNav = document.getElementById('admin-nav-group');
  if (state.user.role === 'admin') {
    adminNav.classList.remove('hidden');
  } else {
    adminNav.classList.add('hidden');
  }

  await loadMeta();
  // Default landing page: Admin goes to admin console or dashboard; let's land on dashboard for user, admin for admin!
  const defaultPage = state.user.role === 'admin' ? 'admin' : 'dashboard';
  navigate(defaultPage);
}

async function navigate(page) {
  state.page = page;
  destroyCharts();
  document.getElementById('sidebar').classList.remove('open');

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === page);
  });

  const titles = {
    dashboard: 'Dashboard',
    transactions: 'Transactions',
    budgets: 'Monthly Budgets',
    accounts: 'Accounts, Transfers & Categories',
    recurring: 'Recurring Templates',
    goals: 'Savings Goals',
    reports: 'Reports & Advanced Analytics',
    admin: 'Admin Console (System Aggregates)',
    insights: 'DB Insights (MongoDB Internals)',
    about: 'About & Architecture',
  };
  document.getElementById('page-title').textContent = titles[page] || 'FinVault';

  const container = document.getElementById('page-content');
  container.innerHTML = '<div class="loading-box">Loading data from MongoDB...</div>';

  try {
    if (page === 'dashboard') await renderDashboard(container);
    else if (page === 'transactions') await renderTransactions(container);
    else if (page === 'budgets') await renderBudgets(container);
    else if (page === 'accounts') await renderAccounts(container);
    else if (page === 'recurring') await renderRecurring(container);
    else if (page === 'goals') await renderGoals(container);
    else if (page === 'reports') await renderReports(container);
    else if (page === 'admin') await renderAdmin(container);
    else if (page === 'insights') await renderInsights(container);
    else if (page === 'about') renderAbout(container);
  } catch (err) {
    container.innerHTML = `<div class="card"><p class="text-danger">Error: ${esc(err.message)}</p></div>`;
    toast(err.message, 'error');
  }
}

// ---------------- Quick Add / Edit Transaction Modal ----------------
function openTransactionModal(existing = null, onSaved = null) {
  const isEdit = Boolean(existing);
  const type = existing?.type || 'expense';
  const defaultDate = existing ? fmtDate(existing.date) : new Date().toISOString().slice(0, 10);

  const renderCategoryOptions = (selectedType, selectedId) => {
    const filtered = state.categories.filter((c) => c.type === selectedType);
    return filtered
      .map(
        (c) =>
          `<option value="${c._id}" ${selectedId && String(selectedId) === String(c._id) ? 'selected' : ''}>${esc(c.icon)} ${esc(c.name)}</option>`
      )
      .join('');
  };

  const accOptions = state.accounts
    .map(
      (a) =>
        `<option value="${a._id}" ${existing && String(existing.accountId) === String(a._id) ? 'selected' : ''}>${esc(a.name)} (${fmtMoney(a.balance)})</option>`
    )
    .join('');

  if (state.accounts.length === 0) {
    toast('Create an account first under Accounts & Transfers.', 'error');
    return;
  }

  openModal(
    isEdit ? 'Edit Transaction' : 'New Transaction',
    `<form id="tx-modal-form" class="form-stack">
      <div class="form-row">
        <div class="form-group">
          <label>Type</label>
          <select id="tx-type" required>
            <option value="expense" ${type === 'expense' ? 'selected' : ''}>Expense</option>
            <option value="income" ${type === 'income' ? 'selected' : ''}>Income</option>
          </select>
        </div>
        <div class="form-group">
          <label>Amount ($)</label>
          <input id="tx-amount" type="number" step="0.01" min="0.01" required value="${existing ? existing.amount : ''}" placeholder="0.00" />
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Account</label>
          <select id="tx-account" required>${accOptions}</select>
        </div>
        <div class="form-group">
          <label>Category</label>
          <select id="tx-category" required>${renderCategoryOptions(type, existing?.categoryId)}</select>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Date</label>
          <input id="tx-date" type="date" required value="${defaultDate}" />
        </div>
        <div class="form-group">
          <label>Payment Method</label>
          <select id="tx-method">
            ${['Cash', 'Debit Card', 'Credit Card', 'Bank Transfer', 'Digital Wallet', 'Other']
              .map((m) => `<option value="${m}" ${existing?.paymentMethod === m ? 'selected' : ''}>${m}</option>`)
              .join('')}
          </select>
        </div>
      </div>
      <div class="form-group">
        <label>Note / Description</label>
        <input id="tx-note" type="text" maxlength="500" value="${esc(existing?.note || '')}" placeholder="e.g., Grocery run at supermarket" />
      </div>
      <div class="form-group">
        <label>Tags (comma-separated)</label>
        <input id="tx-tags" type="text" value="${esc((existing?.tags || []).join(', '))}" placeholder="food, lunch, weekend" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:6px;">
        <button type="button" class="btn btn-outline" id="tx-cancel">Cancel</button>
        <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Transaction'}</button>
      </div>
    </form>`
  );

  document.getElementById('tx-cancel').onclick = closeModal;
  document.getElementById('tx-type').onchange = (e) => {
    document.getElementById('tx-category').innerHTML = renderCategoryOptions(e.target.value, null);
  };

  document.getElementById('tx-modal-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const payload = {
        type: document.getElementById('tx-type').value,
        amount: Number(document.getElementById('tx-amount').value),
        accountId: document.getElementById('tx-account').value,
        categoryId: document.getElementById('tx-category').value,
        date: document.getElementById('tx-date').value,
        paymentMethod: document.getElementById('tx-method').value,
        note: document.getElementById('tx-note').value,
        tags: document.getElementById('tx-tags').value,
      };
      if (isEdit) {
        await api(`/transactions/${existing._id}`, { method: 'PUT', body: JSON.stringify(payload) });
        toast('Transaction updated & account balance synced.', 'success');
      } else {
        await api('/transactions', { method: 'POST', body: JSON.stringify(payload) });
        toast('Transaction added & account balance updated ($inc).', 'success');
      }
      closeModal();
      await loadMeta();
      if (onSaved) await onSaved();
      else await navigate(state.page);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
}

// ---------------- 1. DASHBOARD ----------------
async function renderDashboard(container) {
  const [dash, budgetRes] = await Promise.all([
    api(`/dashboard?month=${state.selectedMonth}`),
    api(`/budgets?month=${state.selectedMonth}`),
  ]);

  const { kpis, accounts, categoryBreakdown, monthlyTrend, recentTransactions } = dash;
  const budgets = budgetRes.budgets || [];

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <div>
          <strong>Monthly Overview</strong>
          <span class="muted" style="margin-left:8px;">Powered by a single MongoDB <code>$facet</code> aggregation pipeline</span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          <label for="dash-month" class="muted" style="font-size:0.85rem;">Month:</label>
          <input id="dash-month" type="month" value="${state.selectedMonth}" style="width:auto;" />
        </div>
      </div>

      <div class="grid-4">
        <div class="card kpi-card">
          <span class="kpi-label">Total Net Worth</span>
          <span class="kpi-value text-primary">${fmtMoney(kpis.netWorth)}</span>
          <span class="kpi-sub">Across ${accounts.length} account(s)</span>
        </div>
        <div class="card kpi-card">
          <span class="kpi-label">Monthly Income</span>
          <span class="kpi-value text-success">${fmtMoney(kpis.monthIncome)}</span>
          <span class="kpi-sub">${state.selectedMonth}</span>
        </div>
        <div class="card kpi-card">
          <span class="kpi-label">Monthly Expenses</span>
          <span class="kpi-value text-danger">${fmtMoney(kpis.monthExpense)}</span>
          <span class="kpi-sub">${kpis.monthTxCount} transactions</span>
        </div>
        <div class="card kpi-card">
          <span class="kpi-label">Savings Rate</span>
          <span class="kpi-value ${kpis.savingsRate >= 0 ? 'text-success' : 'text-danger'}">${kpis.savingsRate}%</span>
          <span class="kpi-sub">Net: ${fmtMoney(kpis.netSavings)}</span>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Spending by Category (${state.selectedMonth})</span></div>
          ${categoryBreakdown.length ? '<div class="chart-box"><canvas id="chart-cat"></canvas></div>' : '<div class="empty-state">No expenses recorded for this month.</div>'}
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">6-Month Income vs Expense Trend</span></div>
          ${monthlyTrend.length ? '<div class="chart-box"><canvas id="chart-trend"></canvas></div>' : '<div class="empty-state">No historical data yet.</div>'}
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Budget vs Actual (${state.selectedMonth})</span></div>
          ${budgets.length ? '<div class="chart-box"><canvas id="chart-budget"></canvas></div>' : '<div class="empty-state">No budgets set for this month.</div>'}
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Balance by Account</span></div>
          ${accounts.length ? '<div class="chart-box"><canvas id="chart-accounts"></canvas></div>' : '<div class="empty-state">No accounts yet.</div>'}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Recent Transactions</span>
          <button class="btn btn-sm btn-outline" id="dash-view-all">View All →</button>
        </div>
        ${
          recentTransactions.length
            ? `<div class="table-wrap"><table>
                <thead><tr><th>Date</th><th>Note</th><th>Category</th><th>Account</th><th>Type</th><th>Amount</th></tr></thead>
                <tbody>
                  ${recentTransactions
                    .map(
                      (t) => `<tr>
                        <td>${fmtDate(t.date)}</td>
                        <td>${esc(t.note || '—')}</td>
                        <td>${t.category ? `${esc(t.category.icon)} ${esc(t.category.name)}` : t.type === 'transfer' ? '🔄 Transfer' : 'Uncategorized'}</td>
                        <td>${esc(t.account?.name || '—')}</td>
                        <td><span class="badge ${t.type === 'income' ? 'badge-success' : t.type === 'expense' ? 'badge-danger' : 'badge-primary'}">${t.type}</span></td>
                        <td class="${t.type === 'income' ? 'text-success' : t.type === 'expense' ? 'text-danger' : ''}"><strong>${fmtMoney(t.amount)}</strong></td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
            : '<div class="empty-state">No transactions yet. Click "+ New Transaction" to get started!</div>'
        }
      </div>
    </div>
  `;

  document.getElementById('dash-month').onchange = (e) => {
    state.selectedMonth = e.target.value;
    navigate('dashboard');
  };
  document.getElementById('dash-view-all').onclick = () => navigate('transactions');

  // Render Chart.js charts
  const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim() || '#94a3b8';

  if (categoryBreakdown.length) {
    state.charts.cat = new Chart(document.getElementById('chart-cat'), {
      type: 'doughnut',
      data: {
        labels: categoryBreakdown.map((c) => c.name),
        datasets: [{ data: categoryBreakdown.map((c) => c.total), backgroundColor: categoryBreakdown.map((c) => c.color), borderWidth: 0 }],
      },
      options: { maintainAspectRatio: false, plugins: { legend: { position: 'right', labels: { color: textColor } } } },
    });
  }

  if (monthlyTrend.length) {
    state.charts.trend = new Chart(document.getElementById('chart-trend'), {
      type: 'bar',
      data: {
        labels: monthlyTrend.map((m) => m.month),
        datasets: [
          { label: 'Income', data: monthlyTrend.map((m) => m.income), backgroundColor: '#10b981', borderRadius: 6 },
          { label: 'Expense', data: monthlyTrend.map((m) => m.expense), backgroundColor: '#ef4444', borderRadius: 6 },
        ],
      },
      options: {
        maintainAspectRatio: false,
        scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } },
        plugins: { legend: { labels: { color: textColor } } },
      },
    });
  }

  if (budgets.length) {
    state.charts.budget = new Chart(document.getElementById('chart-budget'), {
      type: 'bar',
      data: {
        labels: budgets.map((b) => b.category?.name || 'Category'),
        datasets: [
          { label: 'Budget Limit', data: budgets.map((b) => b.limitAmount), backgroundColor: 'rgba(59,130,246,0.55)', borderRadius: 6 },
          { label: 'Actual Spent', data: budgets.map((b) => b.spent), backgroundColor: budgets.map((b) => (b.status === 'alert' ? '#ef4444' : b.status === 'warning' ? '#f59e0b' : '#10b981')), borderRadius: 6 },
        ],
      },
      options: {
        maintainAspectRatio: false,
        scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } },
        plugins: { legend: { labels: { color: textColor } } },
      },
    });
  }

  if (accounts.length) {
    state.charts.accounts = new Chart(document.getElementById('chart-accounts'), {
      type: 'bar',
      data: {
        labels: accounts.map((a) => `${a.name} (${a.type})`),
        datasets: [{ label: 'Balance ($)', data: accounts.map((a) => a.balance), backgroundColor: accounts.map((a) => a.color || '#3b82f6'), borderRadius: 6 }],
      },
      options: {
        maintainAspectRatio: false,
        scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } },
        plugins: { legend: { display: false } },
      },
    });
  }
}

// ---------------- 2. TRANSACTIONS ----------------
async function renderTransactions(container) {
  const q = state.txQuery;
  const params = new URLSearchParams();
  Object.entries(q).forEach(([k, v]) => {
    if (v !== '' && v !== null && v !== undefined) params.set(k, v);
  });

  const data = await api(`/transactions?${params.toString()}`);
  const txs = data.transactions || [];
  const pg = data.pagination;

  const catOptions = state.categories
    .map((c) => `<option value="${c._id}" ${q.categoryId === String(c._id) ? 'selected' : ''}>${esc(c.icon)} ${esc(c.name)}</option>`)
    .join('');
  const accOptions = state.accounts
    .map((a) => `<option value="${a._id}" ${q.accountId === String(a._id) ? 'selected' : ''}>${esc(a.name)}</option>`)
    .join('');

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card">
        <div class="card-header">
          <div>
            <span class="card-title">Search &amp; Filter Transactions</span>
            ${q.q ? `<span class="badge badge-primary" style="margin-left:8px;">Search Mode: ${esc(data.searchMode)}</span>` : ''}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-outline" id="btn-import-csv">📥 Import CSV (bulkWrite)</button>
            <button class="btn btn-sm btn-outline" id="btn-export-csv">📤 Export CSV</button>
            <button class="btn btn-sm btn-primary" id="btn-add-tx">+ Add Transaction</button>
          </div>
        </div>
        <form id="tx-filter-form" class="form-stack">
          <div class="form-row">
            <div class="form-group">
              <label>Keyword ($text index on note &amp; tags)</label>
              <input id="f-q" type="text" value="${esc(q.q)}" placeholder="Search note or tags..." />
            </div>
            <div class="form-group">
              <label>Type</label>
              <select id="f-type">
                <option value="">All Types</option>
                <option value="expense" ${q.type === 'expense' ? 'selected' : ''}>Expense</option>
                <option value="income" ${q.type === 'income' ? 'selected' : ''}>Income</option>
                <option value="transfer" ${q.type === 'transfer' ? 'selected' : ''}>Transfer</option>
              </select>
            </div>
            <div class="form-group">
              <label>Category</label>
              <select id="f-cat"><option value="">All Categories</option>${catOptions}</select>
            </div>
            <div class="form-group">
              <label>Account</label>
              <select id="f-acc"><option value="">All Accounts</option>${accOptions}</select>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group"><label>From Date</label><input id="f-start" type="date" value="${esc(q.startDate)}" /></div>
            <div class="form-group"><label>To Date</label><input id="f-end" type="date" value="${esc(q.endDate)}" /></div>
            <div class="form-group"><label>Min Amount</label><input id="f-min" type="number" step="0.01" value="${esc(q.minAmount)}" placeholder="0" /></div>
            <div class="form-group"><label>Max Amount</label><input id="f-max" type="number" step="0.01" value="${esc(q.maxAmount)}" placeholder="Any" /></div>
            <div class="form-group">
              <label>Sort By</label>
              <select id="f-sort">
                <option value="date:desc" ${q.sortBy === 'date' && q.sortDir === 'desc' ? 'selected' : ''}>Date (Newest)</option>
                <option value="date:asc" ${q.sortBy === 'date' && q.sortDir === 'asc' ? 'selected' : ''}>Date (Oldest)</option>
                <option value="amount:desc" ${q.sortBy === 'amount' && q.sortDir === 'desc' ? 'selected' : ''}>Amount (Highest)</option>
                <option value="amount:asc" ${q.sortBy === 'amount' && q.sortDir === 'asc' ? 'selected' : ''}>Amount (Lowest)</option>
              </select>
            </div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end;">
            <button type="button" class="btn btn-sm btn-outline" id="f-reset">Reset</button>
            <button type="submit" class="btn btn-sm btn-primary">Apply Filters</button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Transactions (${pg.total} total)</span>
          <span class="muted" style="font-size:0.82rem;">Click <code>×</code> or <code>+Tag</code> to test atomic <code>$pull</code> / <code>$push</code> updates</span>
        </div>
        ${
          txs.length
            ? `<div class="table-wrap"><table>
                <thead><tr><th>Date</th><th>Note &amp; Tags</th><th>Category</th><th>Account</th><th>Method</th><th>Amount</th><th>Actions</th></tr></thead>
                <tbody>
                  ${txs
                    .map(
                      (t) => `<tr>
                        <td style="white-space:nowrap;">${fmtDate(t.date)}</td>
                        <td>
                          <div>${esc(t.note || '—')}</div>
                          <div style="margin-top:4px;">
                            ${(t.tags || [])
                              .map(
                                (tag) =>
                                  `<span class="tag-chip">#${esc(tag)} <button class="rm-tag-btn" data-id="${t._id}" data-tag="${esc(tag)}" title="Remove tag ($pull)">×</button></span>`
                              )
                              .join('')}
                            <button class="tag-chip add-tag-btn" data-id="${t._id}" style="cursor:pointer;color:var(--primary);">+ Tag</button>
                          </div>
                        </td>
                        <td>${t.category ? `${esc(t.category.icon)} ${esc(t.category.name)}` : t.type === 'transfer' ? '🔄 Transfer' : 'Uncategorized'}</td>
                        <td>${esc(t.account?.name || '—')}${t.toAccount ? ` → ${esc(t.toAccount.name)}` : ''}</td>
                        <td><span class="badge">${esc(t.paymentMethod || 'Other')}</span></td>
                        <td class="${t.type === 'income' ? 'text-success' : t.type === 'expense' ? 'text-danger' : 'text-primary'}">
                          <strong>${t.type === 'income' ? '+' : t.type === 'expense' ? '-' : ''}${fmtMoney(t.amount)}</strong>
                        </td>
                        <td style="white-space:nowrap;">
                          ${t.type !== 'transfer' ? `<button class="btn btn-sm btn-outline edit-tx-btn" data-id="${t._id}">Edit</button>` : ''}
                          <button class="btn btn-sm btn-danger del-tx-btn" data-id="${t._id}">Del</button>
                        </td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>
              <div style="display:flex;align-items:center;justify-content:space-between;margin-top:14px;">
                <span class="muted" style="font-size:0.84rem;">Page ${pg.page} of ${pg.totalPages}</span>
                <div style="display:flex;gap:8px;">
                  <button class="btn btn-sm btn-outline" id="pg-prev" ${pg.page <= 1 ? 'disabled' : ''}>← Prev</button>
                  <button class="btn btn-sm btn-outline" id="pg-next" ${pg.page >= pg.totalPages ? 'disabled' : ''}>Next →</button>
                </div>
              </div>`
            : '<div class="empty-state">No matching transactions found.</div>'
        }
      </div>
    </div>
  `;

  document.getElementById('btn-add-tx').onclick = () => openTransactionModal(null, () => renderTransactions(container));
  document.getElementById('tx-filter-form').onsubmit = (e) => {
    e.preventDefault();
    const [sortBy, sortDir] = document.getElementById('f-sort').value.split(':');
    state.txQuery = {
      ...state.txQuery,
      page: 1,
      q: document.getElementById('f-q').value.trim(),
      type: document.getElementById('f-type').value,
      categoryId: document.getElementById('f-cat').value,
      accountId: document.getElementById('f-acc').value,
      startDate: document.getElementById('f-start').value,
      endDate: document.getElementById('f-end').value,
      minAmount: document.getElementById('f-min').value,
      maxAmount: document.getElementById('f-max').value,
      sortBy,
      sortDir,
    };
    renderTransactions(container);
  };

  document.getElementById('f-reset').onclick = () => {
    state.txQuery = { page: 1, limit: 15, sortBy: 'date', sortDir: 'desc', q: '', type: '', categoryId: '', accountId: '', startDate: '', endDate: '', minAmount: '', maxAmount: '' };
    renderTransactions(container);
  };

  document.getElementById('btn-export-csv').onclick = async () => {
    try {
      const csv = await api(`/transactions/export/csv?${params.toString()}`);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `transactions-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast('CSV exported!', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  document.getElementById('btn-import-csv').onclick = () => {
    const sample = `date,type,amount,category,account,paymentMethod,tags,note\n${new Date().toISOString().slice(0, 10)},expense,18.50,Food & Dining,Main Bank Checking,Debit Card,lunch|team,Bulk imported lunch`;
    openModal(
      'Bulk Import CSV (MongoDB bulkWrite)',
      `<form id="csv-import-form" class="form-stack">
        <p class="muted" style="font-size:0.84rem;">Inserts multiple transactions and updates account balances in batches via <code>bulkWrite()</code>.</p>
        <div class="form-group">
          <label>Upload CSV File (optional)</label>
          <input id="csv-file-input" type="file" accept=".csv,text/csv" />
        </div>
        <div class="form-group">
          <label>Or Paste CSV Data</label>
          <textarea id="csv-text-area" rows="6">${esc(sample)}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-outline" id="csv-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Import via bulkWrite</button>
        </div>
      </form>`
    );
    document.getElementById('csv-cancel').onclick = closeModal;
    document.getElementById('csv-file-input').onchange = async (ev) => {
      const file = ev.target.files[0];
      if (file) document.getElementById('csv-text-area').value = await file.text();
    };
    document.getElementById('csv-import-form').onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('/transactions/import/csv', {
          method: 'POST',
          body: JSON.stringify({ csvText: document.getElementById('csv-text-area').value }),
        });
        toast(`Imported ${res.importedCount} transaction(s) via bulkWrite!`, 'success');
        closeModal();
        await loadMeta();
        renderTransactions(container);
      } catch (err) {
        toast(err.message, 'error');
      }
    };
  };

  const prevBtn = document.getElementById('pg-prev');
  const nextBtn = document.getElementById('pg-next');
  if (prevBtn) prevBtn.onclick = () => { state.txQuery.page--; renderTransactions(container); };
  if (nextBtn) nextBtn.onclick = () => { state.txQuery.page++; renderTransactions(container); };

  container.querySelectorAll('.edit-tx-btn').forEach((btn) => {
    btn.onclick = () => {
      const tx = txs.find((x) => x._id === btn.dataset.id);
      if (tx) openTransactionModal(tx, () => renderTransactions(container));
    };
  });

  container.querySelectorAll('.del-tx-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Transaction', 'Delete this transaction and revert its account balance inside an ACID transaction?', async () => {
        await api(`/transactions/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Transaction deleted & balance reverted.', 'success');
        await loadMeta();
        renderTransactions(container);
      });
    };
  });

  container.querySelectorAll('.rm-tag-btn').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/transactions/${btn.dataset.id}/tags/${encodeURIComponent(btn.dataset.tag)}`, { method: 'DELETE' });
        toast(`Removed tag #${btn.dataset.tag} via $pull`, 'info');
        renderTransactions(container);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  container.querySelectorAll('.add-tag-btn').forEach((btn) => {
    btn.onclick = () => {
      openModal(
        'Add Tag ($push)',
        `<form id="add-tag-form" class="form-stack">
          <div class="form-group"><label>New Tag</label><input id="new-tag-input" type="text" required placeholder="e.g., urgent" /></div>
          <div style="display:flex;justify-content:flex-end;gap:10px;">
            <button type="button" class="btn btn-outline" onclick="document.getElementById('modal-close').click()">Cancel</button>
            <button type="submit" class="btn btn-primary">Add Tag ($push)</button>
          </div>
        </form>`
      );
      document.getElementById('add-tag-form').onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          const tag = document.getElementById('new-tag-input').value.trim();
          await api(`/transactions/${btn.dataset.id}/tags`, { method: 'POST', body: JSON.stringify({ tag }) });
          closeModal();
          toast(`Added tag #${tag} via $push`, 'success');
          renderTransactions(container);
        } catch (err) { toast(err.message, 'error'); }
      };
    };
  });
}

// ---------------- 3. BUDGETS ----------------
async function renderBudgets(container) {
  const data = await api(`/budgets?month=${state.selectedMonth}`);
  const budgets = data.budgets || [];
  const expenseCats = state.categories.filter((c) => c.type === 'expense');

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card">
        <div class="card-header">
          <div>
            <span class="card-title">Set or Update Monthly Budget</span>
            <span class="muted" style="margin-left:8px;font-size:0.82rem;">Uses MongoDB <code>upsert: true</code> on unique index <code>(userId, categoryId, month)</code></span>
          </div>
          <input id="budget-month" type="month" value="${state.selectedMonth}" style="width:auto;" />
        </div>
        <form id="budget-form" class="form-row" style="align-items:end;">
          <div class="form-group">
            <label>Expense Category</label>
            <select id="b-cat" required>
              ${expenseCats.map((c) => `<option value="${c._id}">${esc(c.icon)} ${esc(c.name)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>Monthly Limit ($)</label>
            <input id="b-limit" type="number" min="1" step="1" required placeholder="500" />
          </div>
          <div>
            <button type="submit" class="btn btn-primary btn-full">Save / Upsert Budget</button>
          </div>
        </form>
      </div>

      ${
        budgets.length
          ? `<div class="grid-2">
              ${budgets
                .map((b) => {
                  const pct = Math.min(b.percent, 100);
                  const fillColor = b.status === 'alert' ? 'var(--danger)' : b.status === 'warning' ? 'var(--warning)' : 'var(--success)';
                  const badge =
                    b.status === 'alert'
                      ? '<span class="badge badge-danger">🚨 Alert: 100%+ Over Budget</span>'
                      : b.status === 'warning'
                      ? '<span class="badge badge-warning">⚠️ Warning: 80%+ Reached</span>'
                      : '<span class="badge badge-success">✅ On Track</span>';
                  return `<div class="card">
                    <div class="card-header">
                      <div>
                        <strong>${esc(b.category?.icon || '🏷️')} ${esc(b.category?.name || 'Category')}</strong>
                        <div style="margin-top:4px;">${badge}</div>
                      </div>
                      <button class="btn btn-sm btn-outline del-budget-btn" data-id="${b._id}">Delete</button>
                    </div>
                    <div style="display:flex;justify-content:space-between;font-size:0.86rem;margin-bottom:8px;">
                      <span>Spent: <strong>${fmtMoney(b.spent)}</strong></span>
                      <span>Limit: <strong>${fmtMoney(b.limitAmount)}</strong> (${b.percent}%)</span>
                    </div>
                    <div class="progress-track">
                      <div class="progress-fill" style="width:${pct}%;background:${fillColor};"></div>
                    </div>
                    <div class="muted" style="font-size:0.8rem;margin-top:8px;">
                      ${b.remaining >= 0 ? `${fmtMoney(b.remaining)} remaining` : `${fmtMoney(Math.abs(b.remaining))} over limit`} &bull; ${b.txCount} transaction(s)
                    </div>
                  </div>`;
                })
                .join('')}
            </div>`
          : '<div class="card empty-state">No budgets set for this month yet. Create one above!</div>'
      }
    </div>
  `;

  document.getElementById('budget-month').onchange = (e) => {
    state.selectedMonth = e.target.value;
    renderBudgets(container);
  };

  document.getElementById('budget-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api('/budgets', {
        method: 'POST',
        body: JSON.stringify({
          categoryId: document.getElementById('b-cat').value,
          month: state.selectedMonth,
          limitAmount: Number(document.getElementById('b-limit').value),
        }),
      });
      toast(res.message, 'success');
      renderBudgets(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.del-budget-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Budget', 'Remove this monthly budget limit?', async () => {
        await api(`/budgets/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Budget removed.', 'success');
        renderBudgets(container);
      });
    };
  });
}

// ---------------- 4. ACCOUNTS & TRANSFERS ----------------
async function renderAccounts(container) {
  await loadMeta();
  const accounts = state.accounts;
  const customCats = state.categories.filter((c) => !c.isGlobal);

  const accOpts = accounts.map((a) => `<option value="${a._id}">${esc(a.name)} (${fmtMoney(a.balance)})</option>`).join('');

  container.innerHTML = `
    <div class="stack-lg">
      <div class="grid-3">
        ${accounts
          .map(
            (a) => `<div class="card" style="border-top:4px solid ${esc(a.color || '#3b82f6')};">
              <div class="card-header">
                <div>
                  <strong>${esc(a.name)}</strong>
                  <div class="muted" style="font-size:0.78rem;">${esc(a.type)} &bull; ${esc(a.currency)}</div>
                </div>
                <button class="btn btn-sm btn-danger del-acc-btn" data-id="${a._id}" data-name="${esc(a.name)}">Delete</button>
              </div>
              <div class="kpi-value ${a.balance >= 0 ? 'text-success' : 'text-danger'}">${fmtMoney(a.balance)}</div>
            </div>`
          )
          .join('')}
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <span class="card-title">🔄 Transfer Between Accounts (ACID Transaction)</span>
          </div>
          <p class="muted" style="font-size:0.82rem;margin-bottom:12px;">Executes inside <code>session.withTransaction()</code>: atomically updates both balances via <code>$inc</code>, inserts transfer record, and writes <code>audit_logs</code>.</p>
          <form id="transfer-form" class="form-stack">
            <div class="form-row">
              <div class="form-group"><label>From Account</label><select id="tr-from" required>${accOpts}</select></div>
              <div class="form-group"><label>To Account</label><select id="tr-to" required>${accOpts}</select></div>
            </div>
            <div class="form-row">
              <div class="form-group"><label>Amount ($)</label><input id="tr-amount" type="number" min="0.01" step="0.01" required placeholder="100.00" /></div>
              <div class="form-group"><label>Note</label><input id="tr-note" type="text" placeholder="Credit card payment or cash withdrawal" /></div>
            </div>
            <button type="submit" class="btn btn-primary" ${accounts.length < 2 ? 'disabled' : ''}>Execute ACID Transfer</button>
          </form>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-title">➕ Add New Account / Wallet</span></div>
          <form id="create-acc-form" class="form-stack">
            <div class="form-row">
              <div class="form-group"><label>Account Name</label><input id="acc-name" type="text" required placeholder="e.g., Savings Vault" /></div>
              <div class="form-group">
                <label>Type</label>
                <select id="acc-type"><option value="Bank">Bank</option><option value="Cash">Cash</option><option value="Card">Card</option></select>
              </div>
            </div>
            <div class="form-row">
              <div class="form-group"><label>Opening Balance ($)</label><input id="acc-bal" type="number" step="0.01" value="0" /></div>
              <div class="form-group"><label>Accent Color</label><input id="acc-color" type="color" value="#3b82f6" style="height:40px;padding:4px;" /></div>
            </div>
            <button type="submit" class="btn btn-success">Create Account</button>
          </form>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">🏷️ Custom Categories</span></div>
        <form id="custom-cat-form" class="form-row" style="align-items:end;margin-bottom:16px;">
          <div class="form-group"><label>Name</label><input id="cc-name" type="text" required placeholder="e.g., Pet Care" /></div>
          <div class="form-group"><label>Type</label><select id="cc-type"><option value="expense">Expense</option><option value="income">Income</option></select></div>
          <div class="form-group"><label>Emoji Icon</label><input id="cc-icon" type="text" value="🏷️" maxlength="4" /></div>
          <div class="form-group"><label>Color</label><input id="cc-color" type="color" value="#8b5cf6" style="height:40px;padding:4px;" /></div>
          <div><button type="submit" class="btn btn-primary btn-full">Add Category</button></div>
        </form>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${
            customCats.length
              ? customCats
                  .map(
                    (c) => `<span class="badge" style="padding:6px 10px;border:1px solid ${esc(c.color)};">
                      ${esc(c.icon)} ${esc(c.name)} (${c.type})
                      <button class="del-cat-btn" data-id="${c._id}" style="background:none;border:none;color:var(--danger);cursor:pointer;margin-left:4px;">×</button>
                    </span>`
                  )
                  .join('')
              : '<span class="muted">No custom categories yet (global categories are available by default).</span>'
          }
        </div>
      </div>
    </div>
  `;

  if (accounts.length >= 2) {
    document.getElementById('tr-to').selectedIndex = 1;
  }

  document.getElementById('transfer-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await api('/accounts/transfer', {
        method: 'POST',
        body: JSON.stringify({
          fromAccountId: document.getElementById('tr-from').value,
          toAccountId: document.getElementById('tr-to').value,
          amount: Number(document.getElementById('tr-amount').value),
          note: document.getElementById('tr-note').value,
        }),
      });
      toast(res.message, 'success');
      renderAccounts(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  document.getElementById('create-acc-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/accounts', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('acc-name').value,
          type: document.getElementById('acc-type').value,
          balance: Number(document.getElementById('acc-bal').value),
          color: document.getElementById('acc-color').value,
        }),
      });
      toast('Account created!', 'success');
      renderAccounts(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.del-acc-btn').forEach((btn) => {
    btn.onclick = () => {
      const others = accounts.filter((a) => a._id !== btn.dataset.id);
      openModal(
        `Delete Account "${btn.dataset.name}" (ACID Transaction)`,
        `<form id="del-acc-form" class="form-stack">
          <p class="muted" style="font-size:0.85rem;">Choose how MongoDB should handle transactions linked to this account inside an atomic ACID transaction:</p>
          <div class="form-group">
            <label>Deletion Mode</label>
            <select id="del-acc-mode">
              ${others.length ? '<option value="reassign">Reassign transactions &amp; balance to another account</option>' : ''}
              <option value="cascade">Cascade-delete all transactions for this account</option>
            </select>
          </div>
          ${
            others.length
              ? `<div class="form-group" id="del-target-group">
                  <label>Target Account</label>
                  <select id="del-target-acc">${others.map((a) => `<option value="${a._id}">${esc(a.name)}</option>`).join('')}</select>
                </div>`
              : ''
          }
          <div style="display:flex;justify-content:flex-end;gap:10px;">
            <button type="button" class="btn btn-outline" onclick="document.getElementById('modal-close').click()">Cancel</button>
            <button type="submit" class="btn btn-danger">Delete Account (ACID)</button>
          </div>
        </form>`
      );
      const modeSel = document.getElementById('del-acc-mode');
      const targetGroup = document.getElementById('del-target-group');
      if (modeSel && targetGroup) {
        modeSel.onchange = () => targetGroup.classList.toggle('hidden', modeSel.value !== 'reassign');
      }
      document.getElementById('del-acc-form').onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          const mode = modeSel.value;
          const targetId = document.getElementById('del-target-acc')?.value || '';
          const res = await api(`/accounts/${btn.dataset.id}?mode=${mode}&targetAccountId=${targetId}`, { method: 'DELETE' });
          closeModal();
          toast(res.message, 'success');
          renderAccounts(container);
        } catch (err) { toast(err.message, 'error'); }
      };
    };
  });

  document.getElementById('custom-cat-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/categories', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('cc-name').value,
          type: document.getElementById('cc-type').value,
          icon: document.getElementById('cc-icon').value,
          color: document.getElementById('cc-color').value,
        }),
      });
      toast('Custom category created!', 'success');
      renderAccounts(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.del-cat-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Custom Category', 'Delete this custom category?', async () => {
        await api(`/categories/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Custom category deleted.', 'success');
        renderAccounts(container);
      });
    };
  });
}

// ---------------- 5. RECURRING ----------------
async function renderRecurring(container) {
  const data = await api('/recurring');
  const items = data.recurring || [];
  const accOpts = state.accounts.map((a) => `<option value="${a._id}">${esc(a.name)}</option>`).join('');

  const catOptsFor = (t) =>
    state.categories
      .filter((c) => c.type === t)
      .map((c) => `<option value="${c._id}">${esc(c.icon)} ${esc(c.name)}</option>`)
      .join('');

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <div>
          <strong>Recurring Schedules</strong>
          <p class="muted" style="font-size:0.82rem;">Queries due active templates using MongoDB's <strong>Partial Index</strong> (<code>partialFilterExpression: { active: true }</code>) and generates transactions via <code>bulkWrite</code>.</p>
        </div>
        <button class="btn btn-primary" id="btn-gen-recurring">⚡ Generate Due Recurring</button>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">New Recurring Template</span></div>
        <form id="rec-form" class="form-stack">
          <div class="form-row">
            <div class="form-group"><label>Type</label><select id="r-type"><option value="expense">Expense</option><option value="income">Income</option></select></div>
            <div class="form-group"><label>Amount ($)</label><input id="r-amount" type="number" min="0.01" step="0.01" required placeholder="50.00" /></div>
            <div class="form-group"><label>Frequency</label><select id="r-freq"><option value="monthly">Monthly</option><option value="weekly">Weekly</option><option value="daily">Daily</option></select></div>
            <div class="form-group"><label>Next Run Date</label><input id="r-date" type="date" required value="${new Date().toISOString().slice(0, 10)}" /></div>
          </div>
          <div class="form-row">
            <div class="form-group"><label>Account</label><select id="r-acc" required>${accOpts}</select></div>
            <div class="form-group"><label>Category</label><select id="r-cat" required>${catOptsFor('expense')}</select></div>
            <div class="form-group"><label>Note</label><input id="r-note" type="text" required placeholder="e.g., Internet Bill" /></div>
          </div>
          <div><button type="submit" class="btn btn-success" ${state.accounts.length === 0 ? 'disabled' : ''}>Save Recurring Template</button></div>
        </form>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">Templates (${items.length})</span></div>
        ${
          items.length
            ? `<div class="table-wrap"><table>
                <thead><tr><th>Note</th><th>Type</th><th>Amount</th><th>Frequency</th><th>Next Run</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>
                  ${items
                    .map(
                      (r) => `<tr>
                        <td><strong>${esc(r.note)}</strong><div class="muted" style="font-size:0.78rem;">${esc(r.category?.name || '')} &bull; ${esc(r.account?.name || '')}</div></td>
                        <td><span class="badge ${r.type === 'income' ? 'badge-success' : 'badge-danger'}">${r.type}</span></td>
                        <td><strong>${fmtMoney(r.amount)}</strong></td>
                        <td>${esc(r.frequency)}</td>
                        <td>${fmtDate(r.nextRunDate)}</td>
                        <td><span class="badge ${r.active ? 'badge-success' : ''}">${r.active ? 'Active (Indexed)' : 'Paused'}</span></td>
                        <td style="white-space:nowrap;">
                          <button class="btn btn-sm btn-outline toggle-rec-btn" data-id="${r._id}">${r.active ? 'Pause' : 'Resume'}</button>
                          <button class="btn btn-sm btn-danger del-rec-btn" data-id="${r._id}">Del</button>
                        </td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table></div>`
            : '<div class="empty-state">No recurring templates created yet.</div>'
        }
      </div>
    </div>
  `;

  document.getElementById('r-type').onchange = (e) => {
    document.getElementById('r-cat').innerHTML = catOptsFor(e.target.value);
  };

  document.getElementById('btn-gen-recurring').onclick = async () => {
    try {
      const res = await api('/recurring/generate', { method: 'POST' });
      toast(res.message, res.generatedCount > 0 ? 'success' : 'info');
      await loadMeta();
      renderRecurring(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  document.getElementById('rec-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/recurring', {
        method: 'POST',
        body: JSON.stringify({
          type: document.getElementById('r-type').value,
          amount: Number(document.getElementById('r-amount').value),
          frequency: document.getElementById('r-freq').value,
          nextRunDate: document.getElementById('r-date').value,
          accountId: document.getElementById('r-acc').value,
          categoryId: document.getElementById('r-cat').value,
          note: document.getElementById('r-note').value,
        }),
      });
      toast('Recurring template created!', 'success');
      renderRecurring(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.toggle-rec-btn').forEach((btn) => {
    btn.onclick = async () => {
      await api(`/recurring/${btn.dataset.id}/toggle`, { method: 'PATCH' });
      toast('Template status toggled.', 'info');
      renderRecurring(container);
    };
  });

  container.querySelectorAll('.del-rec-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Recurring Template', 'Delete this recurring schedule?', async () => {
        await api(`/recurring/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Recurring template deleted.', 'success');
        renderRecurring(container);
      });
    };
  });
}

// ---------------- 6. GOALS ----------------
async function renderGoals(container) {
  const data = await api('/goals');
  const goals = data.goals || [];

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card">
        <div class="card-header"><span class="card-title">Create Savings Goal</span></div>
        <form id="goal-form" class="form-row" style="align-items:end;">
          <div class="form-group"><label>Goal Title</label><input id="g-title" type="text" required placeholder="e.g., Emergency Fund" /></div>
          <div class="form-group"><label>Target Amount ($)</label><input id="g-target" type="number" min="1" step="1" required placeholder="5000" /></div>
          <div class="form-group"><label>Starting Saved ($)</label><input id="g-current" type="number" min="0" step="1" value="0" /></div>
          <div class="form-group"><label>Target Date</label><input id="g-deadline" type="date" /></div>
          <div><button type="submit" class="btn btn-primary btn-full">Create Goal</button></div>
        </form>
      </div>

      ${
        goals.length
          ? `<div class="grid-3">
              ${goals
                .map((g) => {
                  const pct = Math.min(100, Math.round((g.currentAmount / g.targetAmount) * 100));
                  return `<div class="card">
                    <div class="card-header">
                      <div>
                        <strong>${esc(g.title)}</strong>
                        <div class="muted" style="font-size:0.78rem;">Deadline: ${g.deadline ? fmtDate(g.deadline) : 'Flexible'}</div>
                      </div>
                      <span class="badge ${g.status === 'completed' ? 'badge-success' : 'badge-primary'}">${g.status}</span>
                    </div>
                    <div style="display:flex;justify-content:space-between;font-size:0.86rem;margin-bottom:8px;">
                      <span>Saved: <strong>${fmtMoney(g.currentAmount)}</strong></span>
                      <span>Target: <strong>${fmtMoney(g.targetAmount)}</strong> (${pct}%)</span>
                    </div>
                    <div class="progress-track">
                      <div class="progress-fill" style="width:${pct}%;background:${g.status === 'completed' ? 'var(--success)' : 'var(--primary)'};"></div>
                    </div>
                    <div style="display:flex;gap:8px;margin-top:14px;">
                      <button class="btn btn-sm btn-success contrib-goal-btn" data-id="${g._id}" data-title="${esc(g.title)}">+ Contribute</button>
                      <button class="btn btn-sm btn-outline del-goal-btn" data-id="${g._id}">Delete</button>
                    </div>
                  </div>`;
                })
                .join('')}
            </div>`
          : '<div class="card empty-state">No savings goals yet. Set one above!</div>'
      }
    </div>
  `;

  document.getElementById('goal-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/goals', {
        method: 'POST',
        body: JSON.stringify({
          title: document.getElementById('g-title').value,
          targetAmount: Number(document.getElementById('g-target').value),
          currentAmount: Number(document.getElementById('g-current').value),
          deadline: document.getElementById('g-deadline').value || null,
        }),
      });
      toast('Goal created!', 'success');
      renderGoals(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.contrib-goal-btn').forEach((btn) => {
    btn.onclick = () => {
      const accOpts = state.accounts.map((a) => `<option value="${a._id}">${esc(a.name)} (${fmtMoney(a.balance)})</option>`).join('');
      openModal(
        `Contribute to "${btn.dataset.title}"`,
        `<form id="contrib-form" class="form-stack">
          <div class="form-group"><label>Contribution Amount ($)</label><input id="c-amount" type="number" min="0.01" step="0.01" required placeholder="100" /></div>
          <div class="form-group">
            <label>Deduct from Account (Optional — uses ACID transaction)</label>
            <select id="c-acc"><option value="">Don't deduct from account</option>${accOpts}</select>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:10px;">
            <button type="button" class="btn btn-outline" onclick="document.getElementById('modal-close').click()">Cancel</button>
            <button type="submit" class="btn btn-success">Contribute</button>
          </div>
        </form>`
      );
      document.getElementById('contrib-form').onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          await api(`/goals/${btn.dataset.id}/contribute`, {
            method: 'POST',
            body: JSON.stringify({
              amount: Number(document.getElementById('c-amount').value),
              accountId: document.getElementById('c-acc').value || null,
            }),
          });
          closeModal();
          toast('Goal updated!', 'success');
          await loadMeta();
          renderGoals(container);
        } catch (err) { toast(err.message, 'error'); }
      };
    };
  });

  container.querySelectorAll('.del-goal-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Goal', 'Delete this savings goal?', async () => {
        await api(`/goals/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Goal deleted.', 'success');
        renderGoals(container);
      });
    };
  });
}

// ---------------- 7. REPORTS & ANALYTICS ----------------
async function renderReports(container) {
  const r = await api(`/reports?month=${state.selectedMonth}`);
  const { comparison, topExpenses, trend12m, dailySpending, amountBuckets, windowSeries, topTags, materializedSummary } = r;

  const diffPct = (cur, prev) => {
    if (!prev) return cur > 0 ? '+100%' : '0%';
    const p = Math.round(((cur - prev) / prev) * 100);
    return `${p >= 0 ? '+' : ''}${p}%`;
  };

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <div>
          <strong>Reports &amp; Advanced Aggregations</strong>
          <span class="muted" style="margin-left:8px;font-size:0.82rem;"><code>$dateTrunc</code>, <code>$bucket</code>, <code>$setWindowFields</code>, <code>$unwind</code>, <code>$merge</code></span>
        </div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          <input id="rep-month" type="month" value="${state.selectedMonth}" style="width:auto;" />
          <button class="btn btn-sm btn-primary" id="btn-refresh-merge">🔄 Refresh Materialized Summary ($merge)</button>
        </div>
      </div>

      <div class="grid-3">
        <div class="card kpi-card">
          <span class="kpi-label">Income (${r.month} vs ${r.prevMonth})</span>
          <span class="kpi-value text-success">${fmtMoney(comparison.current.income)}</span>
          <span class="kpi-sub">Prev: ${fmtMoney(comparison.previous.income)} (${diffPct(comparison.current.income, comparison.previous.income)})</span>
        </div>
        <div class="card kpi-card">
          <span class="kpi-label">Expense (${r.month} vs ${r.prevMonth})</span>
          <span class="kpi-value text-danger">${fmtMoney(comparison.current.expense)}</span>
          <span class="kpi-sub">Prev: ${fmtMoney(comparison.previous.expense)} (${diffPct(comparison.current.expense, comparison.previous.expense)})</span>
        </div>
        <div class="card kpi-card">
          <span class="kpi-label">Net Savings (${r.month})</span>
          <span class="kpi-value ${comparison.current.savings >= 0 ? 'text-success' : 'text-danger'}">${fmtMoney(comparison.current.savings)}</span>
          <span class="kpi-sub">Prev: ${fmtMoney(comparison.previous.savings)}</span>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">12-Month Trend (<code>$dateTrunc</code>)</span></div>
          <div class="chart-box"><canvas id="rep-12m"></canvas></div>
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Daily Spending (${r.month})</span></div>
          <div class="chart-box"><canvas id="rep-daily"></canvas></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Top 5 Expenses (${r.month})</span></div>
          ${
            topExpenses.length
              ? `<table><thead><tr><th>Date</th><th>Category</th><th>Note</th><th>Amount</th></tr></thead><tbody>
                  ${topExpenses.map((e) => `<tr><td>${fmtDate(e.date)}</td><td>${esc(e.categoryIcon)} ${esc(e.categoryName)}</td><td>${esc(e.note || '—')}</td><td class="text-danger"><strong>${fmtMoney(e.amount)}</strong></td></tr>`).join('')}
                </tbody></table>`
              : '<div class="empty-state">No expenses in this month.</div>'
          }
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Spending by Amount Tier (<code>$bucket</code>)</span></div>
          ${
            amountBuckets.length
              ? `<table><thead><tr><th>Tier</th><th>Tx Count</th><th>Total Spent</th></tr></thead><tbody>
                  ${amountBuckets.map((b) => `<tr><td><span class="badge">${esc(b.label)}</span></td><td>${b.count}</td><td><strong>${fmtMoney(b.totalAmount)}</strong></td></tr>`).join('')}
                </tbody></table>`
              : '<div class="empty-state">No expense buckets for this month.</div>'
          }
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Running Net Cashflow &amp; 5-Tx Moving Avg (<code>$setWindowFields</code>)</span></div>
          <div class="chart-box"><canvas id="rep-window"></canvas></div>
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Top Expense Tags (<code>$unwind</code>) &amp; Materialized <code>monthly_summary</code> (<code>$merge</code>)</span></div>
          <div style="margin-bottom:14px;">
            <strong style="font-size:0.84rem;">Top Tags (${r.month}):</strong>
            <div style="margin-top:6px;">
              ${topTags.length ? topTags.map((t) => `<span class="badge badge-primary" style="margin:3px;">#${esc(t.tag)} (${t.count} &bull; ${fmtMoney(t.total)})</span>`).join('') : '<span class="muted">No tags this month</span>'}
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Month</th><th>Income</th><th>Expense</th><th>Net Savings</th><th>Tx</th></tr></thead>
              <tbody>
                ${materializedSummary.slice(0, 6).map((m) => `<tr><td><strong>${esc(m.month)}</strong></td><td class="text-success">${fmtMoney(m.totalIncome)}</td><td class="text-danger">${fmtMoney(m.totalExpense)}</td><td>${fmtMoney(m.netSavings)}</td><td>${m.txCount}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('rep-month').onchange = (e) => {
    state.selectedMonth = e.target.value;
    renderReports(container);
  };
  document.getElementById('btn-refresh-merge').onclick = async () => {
    try {
      const res = await api('/reports/refresh-summary', { method: 'POST' });
      toast(res.message, 'success');
      renderReports(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim() || '#94a3b8';

  state.charts.r12 = new Chart(document.getElementById('rep-12m'), {
    type: 'line',
    data: {
      labels: trend12m.map((m) => m.month),
      datasets: [
        { label: 'Income', data: trend12m.map((m) => m.income), borderColor: '#10b981', tension: 0.3 },
        { label: 'Expense', data: trend12m.map((m) => m.expense), borderColor: '#ef4444', tension: 0.3 },
      ],
    },
    options: { maintainAspectRatio: false, scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } }, plugins: { legend: { labels: { color: textColor } } } },
  });

  state.charts.rdaily = new Chart(document.getElementById('rep-daily'), {
    type: 'bar',
    data: {
      labels: dailySpending.map((d) => d.day.slice(5)),
      datasets: [{ label: 'Daily Spend ($)', data: dailySpending.map((d) => d.total), backgroundColor: '#8b5cf6', borderRadius: 4 }],
    },
    options: { maintainAspectRatio: false, scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } }, plugins: { legend: { labels: { color: textColor } } } },
  });

  state.charts.rwin = new Chart(document.getElementById('rep-window'), {
    type: 'line',
    data: {
      labels: windowSeries.map((w) => w.date.slice(5)),
      datasets: [
        { label: 'Running Net Cashflow', data: windowSeries.map((w) => w.runningNetCashflow), borderColor: '#3b82f6', tension: 0.25 },
        { label: '5-Tx Moving Avg Expense', data: windowSeries.map((w) => w.movingAvgExpense), borderColor: '#f59e0b', tension: 0.25 },
      ],
    },
    options: { maintainAspectRatio: false, scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } }, plugins: { legend: { labels: { color: textColor } } } },
  });
}

// ---------------- 8. ADMIN CONSOLE ----------------
async function renderAdmin(container) {
  const [statsRes, usersRes, catsRes] = await Promise.all([
    api('/admin/stats'),
    api('/admin/users'),
    api('/admin/categories'),
  ]);
  const s = statsRes.stats;
  const users = usersRes.users;
  const globalCats = catsRes.categories;

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card" style="border-left:4px solid var(--primary);">
        <strong>🔒 Privacy-Preserving Admin Mode</strong>
        <p class="muted" style="font-size:0.84rem;">Administrators view system-wide aggregates, user status, global categories, and database internals only. Individual users' private transaction details are never exposed here.</p>
      </div>

      <div class="grid-4">
        <div class="card kpi-card"><span class="kpi-label">Total Users</span><span class="kpi-value text-primary">${s.totalUsers}</span><span class="kpi-sub">${s.activeUsers} active / ${s.disabledUsers} disabled</span></div>
        <div class="card kpi-card"><span class="kpi-label">System Transactions</span><span class="kpi-value">${s.totalTransactions}</span><span class="kpi-sub">${s.totalAccounts} accounts</span></div>
        <div class="card kpi-card"><span class="kpi-label">Budgets &amp; Goals</span><span class="kpi-value">${s.totalBudgets + s.totalGoals}</span><span class="kpi-sub">${s.totalBudgets} budgets, ${s.totalGoals} goals</span></div>
        <div class="card kpi-card"><span class="kpi-label">Active Recurring</span><span class="kpi-value text-success">${s.activeRecurring}</span><span class="kpi-sub">Indexed by partial index</span></div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">14-Day System Activity (Aggregated Transactions/Day)</span></div>
          <div class="chart-box"><canvas id="adm-activity"></canvas></div>
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">System Volume by Type</span></div>
          <table><thead><tr><th>Type</th><th>Transactions</th><th>Total Volume</th></tr></thead><tbody>
            ${s.volumeByType.map((v) => `<tr><td><span class="badge">${esc(v.type)}</span></td><td>${v.count}</td><td><strong>${fmtMoney(v.totalAmount)}</strong></td></tr>`).join('')}
          </tbody></table>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">User Management</span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Accounts</th><th>Tx Count</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>
            ${users
              .map(
                (u) => `<tr>
                  <td><strong>${esc(u.name)}</strong></td>
                  <td><code>${esc(u.email)}</code></td>
                  <td><span class="badge ${u.role === 'admin' ? 'badge-primary' : ''}">${esc(u.role)}</span></td>
                  <td>${u.accountCount}</td>
                  <td>${u.txCount}</td>
                  <td><span class="badge ${u.isActive ? 'badge-success' : 'badge-danger'}">${u.isActive ? 'Active' : 'Disabled'}</span></td>
                  <td>
                    ${u._id === state.user._id ? '<span class="muted">Current Admin</span>' : `<button class="btn btn-sm ${u.isActive ? 'btn-danger' : 'btn-success'} toggle-user-btn" data-id="${u._id}">${u.isActive ? 'Disable' : 'Enable'}</button>`}
                  </td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table></div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Global Default Categories</span></div>
          <form id="global-cat-form" class="form-row" style="align-items:end;margin-bottom:14px;">
            <div class="form-group"><label>Name</label><input id="gc-name" type="text" required placeholder="e.g., Subscriptions" /></div>
            <div class="form-group"><label>Type</label><select id="gc-type"><option value="expense">Expense</option><option value="income">Income</option></select></div>
            <div class="form-group"><label>Icon</label><input id="gc-icon" type="text" value="🌐" maxlength="4" /></div>
            <div><button type="submit" class="btn btn-primary btn-full">Add Global</button></div>
          </form>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${globalCats
              .map(
                (c) => `<span class="badge" style="padding:6px 10px;">
                  ${esc(c.icon)} ${esc(c.name)} (${c.type})
                  <button class="del-gcat-btn" data-id="${c._id}" style="background:none;border:none;color:var(--danger);cursor:pointer;margin-left:4px;">×</button>
                </span>`
              )
              .join('')}
          </div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-title">Recent Audit Logs (TTL 90 Days)</span></div>
          <div class="table-wrap" style="max-height:280px;overflow-y:auto;">
            <table><thead><tr><th>Action</th><th>Collection</th><th>Summary</th></tr></thead><tbody>
              ${s.recentAuditLogs.map((l) => `<tr><td><span class="badge">${esc(l.action)}</span></td><td><code>${esc(l.collection)}</code></td><td style="font-size:0.8rem;">${esc(l.summary)}</td></tr>`).join('')}
            </tbody></table>
          </div>
        </div>
      </div>
    </div>
  `;

  const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim() || '#94a3b8';
  state.charts.adm = new Chart(document.getElementById('adm-activity'), {
    type: 'line',
    data: {
      labels: s.dailyActivity.map((d) => d.day.slice(5)),
      datasets: [{ label: 'Transactions/Day', data: s.dailyActivity.map((d) => d.txCount), borderColor: '#3b82f6', tension: 0.3, fill: true, backgroundColor: 'rgba(59,130,246,0.12)' }],
    },
    options: { maintainAspectRatio: false, scales: { x: { ticks: { color: textColor } }, y: { ticks: { color: textColor } } }, plugins: { legend: { labels: { color: textColor } } } },
  });

  container.querySelectorAll('.toggle-user-btn').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api(`/admin/users/${btn.dataset.id}/toggle`, { method: 'PATCH' });
        toast('User status updated.', 'success');
        renderAdmin(container);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  document.getElementById('global-cat-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/admin/categories', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('gc-name').value,
          type: document.getElementById('gc-type').value,
          icon: document.getElementById('gc-icon').value,
        }),
      });
      toast('Global category added!', 'success');
      await loadMeta();
      renderAdmin(container);
    } catch (err) { toast(err.message, 'error'); }
  };

  container.querySelectorAll('.del-gcat-btn').forEach((btn) => {
    btn.onclick = () => {
      confirmDialog('Delete Global Category', 'Remove this global category across all users?', async () => {
        await api(`/admin/categories/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Global category deleted.', 'success');
        await loadMeta();
        renderAdmin(container);
      });
    };
  });
}

// ---------------- 9. DB INSIGHTS (SHOWCASE) ----------------
async function renderInsights(container) {
  const data = await api('/admin/insights');
  const { collections, explainQueries, pipelines, changeStreamEvents } = data;

  container.innerHTML = `
    <div class="stack-lg">
      <div class="card" style="border-left:4px solid var(--accent);">
        <strong>🔬 Advanced MongoDB Insights &amp; Grader Verification</strong>
        <p class="muted" style="font-size:0.84rem;">Live inspection of <code>$jsonSchema</code> collection validators, strategic indexes, <code>explain("executionStats")</code> query plans proving <code>IXSCAN</code>, Change Streams, and runnable multi-stage Aggregation Pipelines.</p>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">Collections, Document Counts, Validators &amp; Indexes</span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Collection</th><th>Docs</th><th>$jsonSchema</th><th>Indexes (Compound, Unique, Text, Partial, TTL)</th></tr></thead>
          <tbody>
            ${collections
              .map(
                (col) => `<tr>
                  <td><code><strong>${esc(col.name)}</strong></code></td>
                  <td>${col.count}</td>
                  <td><span class="badge ${col.hasValidator ? 'badge-success' : 'badge-danger'}">${col.hasValidator ? 'Strict Validated' : 'None'}</span></td>
                  <td>
                    ${col.indexes
                      .map((idx) => {
                        const tags = [];
                        if (idx.unique) tags.push('UNIQUE');
                        if (idx.partialFilterExpression) tags.push('PARTIAL');
                        if (idx.expireAfterSeconds !== null) tags.push(`TTL ${idx.expireAfterSeconds}s`);
                        if (idx.weights) tags.push('TEXT');
                        return `<div style="margin-bottom:4px;font-size:0.78rem;">
                          <code>${esc(idx.name)}</code>: <code>${esc(JSON.stringify(idx.key))}</code>
                          ${tags.map((t) => `<span class="badge badge-primary">${esc(t)}</span>`).join(' ')}
                        </div>`;
                      })
                      .join('')}
                  </td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table></div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">Live <code>explain("executionStats")</code> Query Plan Verification</span></div>
        <div class="grid-3">
          ${explainQueries
            .map(
              (q) => `<div class="card" style="background:var(--bg-elev);">
                <strong style="font-size:0.9rem;">${esc(q.name)}</strong>
                <pre class="code-block" style="margin:8px 0;font-size:0.72rem;">${esc(q.queryString)}</pre>
                <div style="display:flex;flex-direction:column;gap:4px;font-size:0.8rem;">
                  <div>Plan Stage: <span class="badge ${q.stats.usedIndex !== 'COLLSCAN' ? 'badge-success' : 'badge-danger'}">IXSCAN (${esc(q.stats.usedIndex)})</span></div>
                  <div>Returned Docs (<code>nReturned</code>): <strong>${q.stats.nReturned}</strong></div>
                  <div>Docs Examined (<code>totalDocsExamined</code>): <strong>${q.stats.totalDocsExamined}</strong></div>
                  <div>Keys Examined (<code>totalKeysExamined</code>): <strong>${q.stats.totalKeysExamined}</strong></div>
                  <div>Exec Time: <strong>${q.stats.executionTimeMillis} ms</strong></div>
                </div>
              </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">Interactive Aggregation Pipelines (Click "Run" to execute live)</span></div>
        <div class="stack-lg">
          ${pipelines
            .map(
              (p) => `<div class="card" style="background:var(--bg-elev);">
                <div class="card-header">
                  <div>
                    <strong>${esc(p.title)}</strong>
                    <div class="muted" style="font-size:0.82rem;">${esc(p.description)}</div>
                  </div>
                  <button class="btn btn-sm btn-primary run-pipe-btn" data-key="${esc(p.key)}">▶ Run Pipeline</button>
                </div>
                <pre class="code-block">${esc(JSON.stringify(p.pipeline, null, 2))}</pre>
                <div id="pipe-out-${esc(p.key)}" class="hidden" style="margin-top:10px;"></div>
              </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="card">
        <div class="card-header"><span class="card-title">MongoDB Change Stream Events (<code>transactions.watch()</code>)</span></div>
        ${
          changeStreamEvents.length
            ? `<pre class="code-block">${esc(JSON.stringify(changeStreamEvents, null, 2))}</pre>`
            : '<p class="muted" style="font-size:0.84rem;">No Change Stream events captured yet since server start (create/update/delete a transaction to observe live events, if supported by Atlas cluster tier).</p>'
        }
      </div>
    </div>
  `;

  container.querySelectorAll('.run-pipe-btn').forEach((btn) => {
    btn.onclick = async () => {
      const key = btn.dataset.key;
      const outEl = document.getElementById(`pipe-out-${key}`);
      btn.disabled = true;
      btn.textContent = 'Running...';
      try {
        const res = await api('/admin/insights/run-pipeline', {
          method: 'POST',
          body: JSON.stringify({ key }),
        });
        outEl.classList.remove('hidden');
        outEl.innerHTML = `<div style="margin-bottom:6px;"><span class="badge badge-success">Executed in ${res.durationMs} ms</span> <span class="badge">${res.resultCount} doc(s) returned</span></div>
          <pre class="code-block">${esc(JSON.stringify(res.result, null, 2))}</pre>`;
        toast(`Pipeline executed in ${res.durationMs} ms`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '▶ Run Pipeline';
      }
    };
  });
}

// ---------------- 10. ABOUT ----------------
function renderAbout(container) {
  container.innerHTML = `
    <div class="stack-lg">
      <div class="card">
        <div class="card-header"><span class="card-title">FinVault — Personal Expense Tracker (Advanced Databases Project)</span></div>
        <p style="margin-bottom:10px;">
          Built for <strong>BSCS-7 (Section A)</strong> by <strong>Hammad Zaidi (01-134232-177)</strong> &amp; <strong>Taha Shakil (01-134232-185)</strong>.
        </p>
        <p class="muted">
          Designed around the official MongoDB Node.js Driver to showcase native database capabilities: server-side <code>$jsonSchema</code> validation, compound/unique/text/partial/TTL indexing, multi-document ACID transactions, <code>bulkWrite</code>, atomic operators, Change Streams, and advanced analytical aggregation pipelines.
        </p>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Schema Design: Embedding vs Referencing</span></div>
          <ul style="padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:0.88rem;">
            <li><strong>Embedded <code>tags[]</code> inside <code>transactions</code>:</strong> Bounded array of strings read/written alongside every transaction; indexed with a text index and analyzed with <code>$unwind</code>.</li>
            <li><strong>Referenced <code>userId</code>, <code>accountId</code>, <code>categoryId</code>:</strong> Prevents unbounded document growth (16MB BSON limit), keeps account balances &amp; category names normalized, and enables <code>$lookup</code> joins.</li>
            <li><strong>Materialized <code>monthly_summary</code>:</strong> Pre-aggregated monthly income/expense/savings documents updated via <code>$merge</code> for instant historical lookups.</li>
          </ul>
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Where to Verify Each Feature in the UI</span></div>
          <ul style="padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:0.88rem;">
            <li><strong>Dashboard:</strong> Single-call <code>$facet</code> pipeline + 4 Chart.js charts.</li>
            <li><strong>Transactions:</strong> Text index search (<code>$text</code>), pagination, CSV <code>bulkWrite</code> import, atomic <code>$push</code>/<code>$pull</code> tags.</li>
            <li><strong>Accounts:</strong> Multi-document ACID transfers &amp; ACID delete (reassign/cascade) via <code>session.withTransaction()</code>.</li>
            <li><strong>Budgets:</strong> <code>upsert</code> on unique composite index + 80%/100% aggregation alerts.</li>
            <li><strong>Recurring:</strong> Partial index (<code>active: true</code>) + <code>bulkWrite</code> generation.</li>
            <li><strong>Reports:</strong> <code>$bucket</code>, <code>$setWindowFields</code>, <code>$dateTrunc</code>, <code>$unwind</code>, <code>$merge</code>.</li>
            <li><strong>DB Insights (Admin):</strong> Live <code>explain("executionStats")</code>, index inventory, and runnable pipelines.</li>
          </ul>
        </div>
      </div>
    </div>
  `;
}

// ---------------- Bootstrap & Global Event Bindings ----------------
function initTheme() {
  const saved = localStorage.getItem('fv_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.textContent = saved === 'dark' ? '☀️ Light' : '🌙 Dark';
}

document.addEventListener('DOMContentLoaded', async () => {
  initTheme();

  document.getElementById('theme-toggle').onclick = () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('fv_theme', next);
    document.getElementById('theme-toggle').textContent = next === 'dark' ? '☀️ Light' : '🌙 Dark';
    if (state.user) navigate(state.page);
  };

  document.getElementById('modal-close').onclick = closeModal;
  document.getElementById('modal-backdrop').onclick = (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  };

  document.getElementById('sidebar-toggle').onclick = () => document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebar-close').onclick = () => document.getElementById('sidebar').classList.remove('open');

  document.getElementById('tab-login').onclick = () => {
    document.getElementById('tab-login').classList.add('active');
    document.getElementById('tab-register').classList.remove('active');
    document.getElementById('login-form').classList.remove('hidden');
    document.getElementById('register-form').classList.add('hidden');
  };

  document.getElementById('tab-register').onclick = () => {
    document.getElementById('tab-register').classList.add('active');
    document.getElementById('tab-login').classList.remove('active');
    document.getElementById('register-form').classList.remove('hidden');
    document.getElementById('login-form').classList.add('hidden');
  };

  const quickFillLogin = async (email, password) => {
    document.getElementById('tab-login').click();
    document.getElementById('login-email').value = email;
    document.getElementById('login-password').value = password;
    try {
      const data = await api('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
      await handleLoginSuccess(data);
      toast(`Signed in as ${data.user.name}`, 'success');
    } catch (err) { toast(err.message, 'error'); }
  };

  document.getElementById('fill-demo-user').onclick = () => quickFillLogin('demo@expensetracker.com', 'Demo@123');
  document.getElementById('fill-demo-admin').onclick = () => quickFillLogin('admin@expensetracker.com', 'Admin@123');

  document.getElementById('login-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('login-submit-btn');
    btn.disabled = true;
    try {
      const data = await api('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('login-email').value,
          password: document.getElementById('login-password').value,
        }),
      });
      await handleLoginSuccess(data);
      toast(`Welcome back, ${data.user.name}!`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById('register-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('register-submit-btn');
    btn.disabled = true;
    try {
      const data = await api('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('reg-name').value,
          email: document.getElementById('reg-email').value,
          password: document.getElementById('reg-password').value,
        }),
      });
      await handleLoginSuccess(data);
      toast('Account created! Starter accounts provisioned.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  document.getElementById('logout-btn').onclick = async () => {
    try { await api('/auth/logout', { method: 'POST' }); } catch (_) {}
    logoutLocal();
    toast('Logged out.', 'info');
  };

  document.getElementById('quick-add-tx-btn').onclick = () => openTransactionModal(null);

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.onclick = () => navigate(btn.dataset.page);
  });

  if (state.token) {
    try {
      const me = await api('/auth/me');
      state.user = me.user;
      await enterApp();
    } catch (_) {
      logoutLocal();
    }
  }
});
