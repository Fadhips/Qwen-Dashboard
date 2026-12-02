const state = {
  csrfToken: null,
  page: 'overview',
  overviewDays: 7,
  usagePage: 1,
  usagePages: 1,
  keys: []
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const fmt = (value) => Number(value || 0).toLocaleString('en-US');
const shortFmt = (value) => {
  const n = Number(value || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return fmt(n);
};
const dateFmt = (value) => value ? new Date(value).toLocaleString() : 'Never';
const dayLabel = (value) => new Date(`${value}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

function toast(message, type = 'success') {
  const item = document.createElement('div');
  item.className = `toast ${type === 'error' ? 'error' : ''}`;
  item.textContent = message;
  $('#toast-root').append(item);
  setTimeout(() => item.remove(), 3600);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (state.csrfToken && ['POST', 'PATCH', 'DELETE'].includes((options.method || 'GET').toUpperCase())) {
    headers['X-CSRF-Token'] = state.csrfToken;
  }
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = data?.error?.message || `Request failed (${response.status})`;
    if (response.status === 401 && path !== '/admin/api/login') showLogin();
    throw new Error(message);
  }
  return data;
}

function showLogin() {
  $('#login-screen').classList.remove('hidden');
  $('#app-shell').classList.add('hidden');
  state.csrfToken = null;
}
function showApp() {
  $('#login-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
}

function setPage(page) {
  const allowed = ['overview', 'usage', 'keys', 'model'];
  if (!allowed.includes(page)) return;
  state.page = page;
  $$('.page').forEach((el) => el.classList.toggle('active', el.id === `page-${page}`));
  $$('.nav-item[data-page]').forEach((el) => el.classList.toggle('active', el.dataset.page === page));
  const names = { overview: 'Overview', usage: 'Usage logs', keys: 'API keys', model: 'Model status' };
  $('#breadcrumb-current').textContent = names[page];
  $('#sidebar').classList.remove('open');
  if (page === 'overview') loadOverview();
  if (page === 'usage') loadUsage();
  if (page === 'keys') loadKeys();
  if (page === 'model') loadHealth();
}

function setHealthState(health) {
  const ok = Boolean(health?.upstream?.ok);
  const label = ok ? 'ONLINE' : 'OFFLINE';
  ['#side-status-dot', '#top-status-dot'].forEach((selector) => {
    $(selector).classList.toggle('online', ok);
    $(selector).classList.toggle('offline', !ok);
  });
  $('#side-model-status').textContent = ok ? 'Inference endpoint online' : 'Inference endpoint unavailable';
  $('#top-status-text').textContent = ok ? 'Qwen online' : 'Qwen offline';
  $('#health-tag').textContent = label;
  $('#health-tag').className = `status-tag ${ok ? 'online' : 'offline'}`;
  $('#health-ring').classList.toggle('offline', !ok);
  $('#health-title').textContent = ok ? 'Qwen is reachable' : 'Qwen is unreachable';
  $('#health-description').textContent = ok ? 'Upstream model endpoint is responding.' : (health?.upstream?.error || 'Could not connect to model server.');
  $('#health-latency').textContent = health?.upstream?.latencyMs != null ? `${health.upstream.latencyMs} ms` : '—';
  $('#health-model').textContent = health?.model || 'qwen-local';
  $('#model-page-name').textContent = health?.model || 'qwen-local';
  $('#model-page-status').textContent = label;
  $('#model-page-status').className = `status-tag ${ok ? 'online' : 'offline'}`;
  $('#model-page-latency').textContent = health?.upstream?.latencyMs != null ? `${health.upstream.latencyMs} ms` : '—';
  $('#configured-model').textContent = health?.model || 'qwen-local';
  $('#model-connectivity').textContent = ok ? 'Connected' : 'Disconnected';
  $('#health-checked').textContent = health?.checkedAt ? dateFmt(health.checkedAt) : '—';
}

async function loadHealth() {
  try {
    const data = await api('/admin/api/health');
    setHealthState(data);
  } catch (error) {
    setHealthState({ model: 'qwen-local', upstream: { ok: false, error: error.message } });
  }
}

function renderChart(rows, days) {
  const root = $('#usage-chart');
  const map = new Map(rows.map((row) => [row.day, row]));
  const values = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    values.push(map.get(date) || { day: date, prompt_tokens: 0, completion_tokens: 0 });
  }
  const maximum = Math.max(1, ...values.map((x) => Math.max(Number(x.prompt_tokens || 0), Number(x.completion_tokens || 0))));
  root.innerHTML = '';
  if (!values.some((x) => Number(x.prompt_tokens || 0) + Number(x.completion_tokens || 0) > 0)) {
    root.innerHTML = '<div class="chart-empty">No token usage recorded in this period yet.</div>';
    return;
  }
  values.forEach((row) => {
    const group = document.createElement('div');
    group.className = 'bar-group';
    const bars = document.createElement('div');
    bars.className = 'bars';
    const input = document.createElement('div');
    input.className = 'bar input';
    input.style.height = `${Math.max(row.prompt_tokens ? 3 : 1, (Number(row.prompt_tokens || 0) / maximum) * 100)}%`;
    input.title = `Input: ${fmt(row.prompt_tokens)}`;
    const output = document.createElement('div');
    output.className = 'bar output';
    output.style.height = `${Math.max(row.completion_tokens ? 3 : 1, (Number(row.completion_tokens || 0) / maximum) * 100)}%`;
    output.title = `Output: ${fmt(row.completion_tokens)}`;
    bars.append(input, output);
    const label = document.createElement('span');
    label.className = 'bar-label';
    label.textContent = days > 14 ? new Date(`${row.day}T00:00:00`).getDate() : dayLabel(row.day);
    group.append(bars, label);
    root.append(group);
  });
}

async function loadOverview() {
  const days = state.overviewDays;
  $('#metric-range').textContent = 'All recorded time';
  try {
    const [overview, analytics, health] = await Promise.all([
      api(`/admin/api/overview?days=${days}`),
      api(`/admin/api/analytics?days=${days}`),
      api('/admin/api/health')
    ]);
    const t = overview.totals;
    $('#metric-total-tokens').textContent = shortFmt(overview.lifetime.total_tokens);
    $('#metric-requests').textContent = fmt(t.total_requests);
    $('#metric-prompt').textContent = shortFmt(t.prompt_tokens);
    $('#metric-completion').textContent = shortFmt(t.completion_tokens);
    $('#metric-success').textContent = `${fmt(t.successful_requests)} successful`;
    $('#summary-success').textContent = fmt(t.successful_requests);
    $('#summary-failed').textContent = fmt(t.failed_requests);
    $('#summary-latency').textContent = t.avg_latency_ms ? `${fmt(t.avg_latency_ms)} ms` : '—';
    $('#summary-incomplete').textContent = fmt(t.incomplete_usage);
    $('#active-keys').textContent = fmt(overview.keys.active || 0);
    $('#today-requests').textContent = fmt(overview.today.requests || 0);
    $('#today-tokens').textContent = shortFmt(overview.today.tokens || 0);
    renderChart(analytics.data, days);
    setHealthState(health);
    const quality = t.total_requests ? Math.max(0, Math.min(100, ((t.total_requests - t.incomplete_usage) / t.total_requests) * 100)) : 0;
    $('#usage-quality').textContent = t.total_requests ? `${quality.toFixed(1)}%` : '—';
    $('#quality-bar').style.width = `${quality}%`;
  } catch (error) {
    toast(error.message, 'error');
  }
}

function badgeForStatus(status) {
  if (status >= 200 && status < 400) return '<span class="status-badge ok">● SUCCESS</span>';
  if (status >= 400) return '<span class="status-badge err">● ERROR</span>';
  return '<span class="status-badge unknown">● UNKNOWN</span>';
}

async function loadUsage() {
  const params = new URLSearchParams({ page: String(state.usagePage), limit: '20' });
  if ($('#usage-status').value) params.set('status', $('#usage-status').value);
  if ($('#usage-key-filter').value) params.set('keyId', $('#usage-key-filter').value);
  try {
    const data = await api(`/admin/api/usage?${params}`);
    state.usagePages = Math.max(1, data.pages || 1);
    $('#usage-count').textContent = `${fmt(data.total)} records`;
    $('#usage-page-label').textContent = `Page ${data.page} of ${state.usagePages}`;
    $('#usage-prev').disabled = data.page <= 1;
    $('#usage-next').disabled = data.page >= state.usagePages;
    const tbody = $('#usage-table');
    tbody.innerHTML = '';
    if (!data.data.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No usage records found.</td></tr>';
      return;
    }
    data.data.forEach((row) => {
      const tr = document.createElement('tr');
      const cells = [
        `<span class="request-id">${escapeHtml((row.request_id || '').slice(0, 16))}</span>`,
        `<span>${escapeHtml(row.api_key_name || 'Unknown key')}</span>`,
        row.prompt_tokens == null ? '—' : fmt(row.prompt_tokens),
        row.completion_tokens == null ? '—' : fmt(row.completion_tokens),
        row.total_tokens == null ? '—' : fmt(row.total_tokens),
        row.latency_ms == null ? '—' : `${fmt(row.latency_ms)} ms`,
        badgeForStatus(row.http_status),
        escapeHtml(new Date(row.created_at).toLocaleString())
      ];
      cells.forEach((value) => { const td = document.createElement('td'); td.innerHTML = value; tr.append(td); });
      tbody.append(tr);
    });
  } catch (error) { toast(error.message, 'error'); }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function loadKeys() {
  try {
    const data = await api('/admin/api/keys');
    state.keys = data.data || [];
    $('#key-count').textContent = `${state.keys.length} keys`;
    const tbody = $('#keys-table');
    tbody.innerHTML = '';
    if (!state.keys.length) tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No API keys yet. Create one to start using the gateway.</td></tr>';
    state.keys.forEach((key) => {
      const tr = document.createElement('tr');
      const status = key.revoked_at ? '<span class="status-badge err">REVOKED</span>' : '<span class="status-badge ok">ACTIVE</span>';
      const limitText = `Req: ${key.daily_request_limit ? fmt(key.daily_request_limit) : '∞'}<br>Tokens: ${key.daily_token_limit ? fmt(key.daily_token_limit) : '∞'}`;
      tr.innerHTML = `<td><span class="key-name">${escapeHtml(key.name)}</span></td>
        <td><span class="key-prefix">${escapeHtml(key.key_prefix)}…</span></td>
        <td>${fmt(key.total_requests)}</td><td>${fmt(key.total_tokens)}</td>
        <td><span class="limit-text">${limitText}</span></td><td>${escapeHtml(key.last_used_at ? dateFmt(key.last_used_at) : 'Never')}</td>
        <td>${status}</td><td>${key.revoked_at ? '' : `<button class="mini-btn danger" data-revoke-key="${key.id}">Revoke</button>`}</td>`;
      tbody.append(tr);
    });
    const filter = $('#usage-key-filter');
    const selected = filter.value;
    filter.innerHTML = '<option value="">All API keys</option>';
    state.keys.filter((key) => !key.revoked_at).forEach((key) => {
      const option = document.createElement('option'); option.value = key.id; option.textContent = key.name; filter.append(option);
    });
    filter.value = selected;
  } catch (error) { toast(error.message, 'error'); }
}

async function loadModelPage() {
  await loadHealth();
  // Model details are deliberately limited to non-secret configuration.
}

function openKeyModal() {
  $('#key-modal').classList.remove('hidden');
  $('#key-create-form-wrap').classList.remove('hidden');
  $('#key-created-wrap').classList.add('hidden');
  $('#key-create-error').textContent = '';
  $('#key-create-form').reset();
  $('#new-key-request-limit').value = '0';
  $('#new-key-token-limit').value = '0';
}
function closeKeyModal() { $('#key-modal').classList.add('hidden'); }

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#login-error').textContent = '';
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = await api('/admin/api/login', { method: 'POST', body: JSON.stringify({
      username: $('#login-username').value,
      password: $('#login-password').value
    }) });
    state.csrfToken = data.csrfToken;
    $('#login-password').value = '';
    showApp();
    await loadOverview();
    toast('Signed in successfully.');
  } catch (error) {
    $('#login-error').textContent = error.message;
  } finally { button.disabled = false; }
});

$('#logout-btn').addEventListener('click', async () => {
  try { await api('/admin/api/logout', { method: 'POST', body: '{}' }); } catch { /* Expired sessions are cleared locally. */ }
  showLogin();
});

$$('.nav-item[data-page]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.page)));
$$('[data-go]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.go)));
$('#overview-range').addEventListener('change', (event) => { state.overviewDays = Number(event.target.value); loadOverview(); });
$('#refresh-overview').addEventListener('click', loadOverview);
$('#refresh-health').addEventListener('click', loadHealth);
$('#refresh-usage').addEventListener('click', loadUsage);
$('#refresh-keys').addEventListener('click', loadKeys);
$('#usage-status').addEventListener('change', () => { state.usagePage = 1; loadUsage(); });
$('#usage-key-filter').addEventListener('change', () => { state.usagePage = 1; loadUsage(); });
$('#usage-prev').addEventListener('click', () => { state.usagePage = Math.max(1, state.usagePage - 1); loadUsage(); });
$('#usage-next').addEventListener('click', () => { state.usagePage = Math.min(state.usagePages, state.usagePage + 1); loadUsage(); });
$('#mobile-menu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#create-key-btn').addEventListener('click', openKeyModal);
$('#close-key-modal').addEventListener('click', closeKeyModal);
$('#done-generated-key').addEventListener('click', () => { closeKeyModal(); loadKeys(); });
$('#key-modal').addEventListener('click', (event) => { if (event.target === $('#key-modal')) closeKeyModal(); });

$('#key-create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#key-create-error').textContent = '';
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const result = await api('/admin/api/keys', { method: 'POST', body: JSON.stringify({
      name: $('#new-key-name').value.trim(),
      dailyRequestLimit: Number($('#new-key-request-limit').value || 0),
      dailyTokenLimit: Number($('#new-key-token-limit').value || 0)
    }) });
    $('#key-create-form-wrap').classList.add('hidden');
    $('#key-created-wrap').classList.remove('hidden');
    $('#generated-key').textContent = result.key;
  } catch (error) { $('#key-create-error').textContent = error.message; }
  finally { submit.disabled = false; }
});

$('#copy-generated-key').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#generated-key').textContent); toast('API Key copied. Store it securely.'); }
  catch { toast('Clipboard access failed. Select and copy the key manually.', 'error'); }
});

$('#keys-table').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-revoke-key]');
  if (!button) return;
  const id = button.dataset.revokeKey;
  if (!confirm('Revoke this API Key? Applications using it will immediately lose access.')) return;
  button.disabled = true;
  try { await api(`/admin/api/keys/${id}`, { method: 'DELETE', body: '{}' }); toast('API Key revoked.'); await loadKeys(); }
  catch (error) { toast(error.message, 'error'); button.disabled = false; }
});

async function init() {
  try {
    const session = await api('/admin/api/session');
    state.csrfToken = session.csrfToken;
    showApp();
    await loadOverview();
  } catch {
    showLogin();
  }
}

init();
