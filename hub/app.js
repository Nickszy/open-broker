// Open Broker hub — UI kernel.
//
// Small on purpose: a hash router, a fetch wrapper, formatting helpers and the
// toast queue. Views live in ./views.js and register themselves here, so the
// page ships as three plain files with no build step.

export const state = {
  route: 'overview',
  overview: null,
  plugins: null,
  pluginRevision: -1,
  discover: null,
  positions: null,
  requests: null,
  demo: false,
  version: '—',
  loading: new Set(),
  requestFilter: { status: 'all', tool: '' },
  requestPage: 0,
  requestPageSize: 25,
};

const ROUTES = {
  overview: { title: '总览', sub: '所有券商，一个账本。' },
  positions: { title: '持仓', sub: '跨账户合并，同一只证券只有一行。' },
  connectors: { title: '连接器', sub: '内置券商与插件：启停、健康、增删。' },
  discover: { title: '发现', sub: '社区插件索引：看清楚了再装。' },
  requests: { title: '请求记录', sub: 'Agent 每次调用都留一行，参数已打码。' },
};

export const views = new Map()
export function registerView(name, render) { views.set(name, render) }

/* ── formatting ── */

const moneyFormatCache = new Map();
export function money(value, currency = 'CNY', { decimals = 2 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const key = `${currency}:${decimals}`;
  let fmt = moneyFormatCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    } catch {
      fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    }
    moneyFormatCache.set(key, fmt);
  }
  return fmt.format(n);
}

export function amount(value, { decimals = 2 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(n);
}

export function compact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

export function timeAgo(iso) {
  if (!iso) return '—';
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '—';
  const diff = Date.now() - then;
  if (diff < 0) return '刚刚';
  const mins = Math.round(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(then).toLocaleDateString('zh-CN');
}

export function clock(iso) {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  return new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function healthLabel(status) {
  return ({ ok: '正常', error: '异常', degraded: '降级', disabled: '已停用', unknown: '未探测' })[status] || status || '未知';
}

export function typeLabel(plugin) {
  if (plugin.type === 'mcp') return { text: 'MCP 透传', kind: 'mcp' };
  if (plugin.origin === 'built-in') return { text: '内置', kind: 'builtin' };
  if (/node_modules|[\\/]node_modules[\\/]/.test(String(plugin.source || ''))) return { text: 'npm 插件', kind: 'npm' };
  return { text: '原生插件', kind: 'native' };
}

/* ── api ── */

export class ApiError extends Error {
  constructor(message, { code = 'error', status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body = null, signal = null } = {}) {
  const response = await fetch(path, {
    method,
    signal,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const error = payload?.error || {};
    throw new ApiError(error.message || `请求失败（HTTP ${response.status}）`, { code: error.code || 'http-error', status: response.status });
  }
  return payload;
}

/* ── toasts ── */

const toastHost = () => document.getElementById('toasts');

export function toast(message, { kind = 'info', timeout = 4200 } = {}) {
  const host = toastHost();
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.kind = kind;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = String(message);
  host.append(el);
  const remove = () => {
    el.dataset.leaving = 'true';
    setTimeout(() => el.remove(), 260);
  };
  const timer = setTimeout(remove, timeout);
  el.addEventListener('click', () => { clearTimeout(timer); remove(); });
}

/* ── router ── */

export function currentRoute() {
  const raw = String(location.hash || '').replace(/^#\/?/, '');
  const name = raw.split('?')[0] || 'overview';
  return ROUTES[name] ? name : 'overview';
}

export function navigate(route) {
  if (location.hash === `#/${route}`) return;
  location.hash = `#/${route}`;
}

/**
 * Paint the nav + header for a route. Idempotent, synchronous, and safe to call
 * before anything has loaded: the sidebar highlight must be right on the first
 * frame when the page is opened at #/requests, not after a round-trip.
 */
export function setActiveNav(route = currentRoute()) {
  for (const link of document.querySelectorAll('.nav-item')) {
    const active = link.dataset.view === route;
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const meta = ROUTES[route] || ROUTES.overview;
  const title = document.getElementById('view-title');
  const sub = document.getElementById('view-sub');
  if (title) title.textContent = meta.title;
  if (sub) sub.textContent = meta.sub;
  document.title = `Open Broker — ${meta.title}`;
  return route;
}

// Every render takes a ticket. A slow view that resolves after the user has
// moved on must not paint the old route's header over the new one.
let renderTicket = 0;

export async function renderRoute() {
  const route = currentRoute();
  const ticket = ++renderTicket;
  state.route = route;
  setActiveNav(route);
  const root = document.getElementById('view-root');
  const render = views.get(route);
  root.setAttribute('aria-busy', 'true');
  if (!render) {
    root.innerHTML = '<div class="empty"><h3>页面不存在</h3><p>回到 <a href="#/overview">总览</a>。</p></div>';
    root.setAttribute('aria-busy', 'false');
    return;
  }
  try {
    await render(root);
  } catch (error) {
    if (ticket === renderTicket) {
      root.innerHTML = emptyState({
        title: '这一页没能加载',
        body: escapeHtml(String(error?.message || error)),
        actions: '<button class="btn btn-primary" type="button" onclick="location.reload()">重新加载</button>',
      });
      toast(String(error?.message || error), { kind: 'error' });
    }
  } finally {
    if (ticket === renderTicket) {
      // The hash can move again while a view is still awaiting data; reassert
      // the highlight from the URL, which is the only source of truth.
      setActiveNav(currentRoute());
      root.setAttribute('aria-busy', 'false');
    }
  }
}

/**
 * Follow the URL even when no `hashchange` fires: `history.replaceState`/
 * `pushState` calls, and a page restored from the back/forward cache, change
 * `location.hash` silently. Without this the sidebar keeps the old highlight
 * (open #/requests after a #/connectors page restore and it stays on 连接器).
 */
export function syncRoute() {
  const route = currentRoute();
  if (route === state.route) {
    setActiveNav(route);
    return false;
  }
  void renderRoute();
  return true;
}

/* ── shared markup ── */

export function skeleton(name = 'overview') {
  const tpl = document.getElementById(`tpl-skeleton-${name}`);
  if (tpl) return tpl.innerHTML;
  return '<div class="skel-wrap" aria-hidden="true"><div class="skel skel-hero"></div><div class="skel skel-table"></div></div>';
}

export function emptyState({ title, body, actions = '', mark = 'ledger' }) {
  const marks = {
    ledger: '<svg viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 10h18a6 6 0 0 1 6 6v22H16a4 4 0 0 1-4-4z"/><path d="M12 34a4 4 0 0 1 4-4h20"/><path d="M19 17h10M19 23h10"/></svg>',
    plug: '<svg viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M18 8v8M30 8v8M14 16h20v8a10 10 0 0 1-20 0z"/><path d="M24 34v6"/></svg>',
    log: '<svg viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 12h24M12 20h24M12 28h16M12 36h10"/></svg>',
  };
  return `<div class="empty">
    <span class="empty-mark" aria-hidden="true">${marks[mark] || marks.ledger}</span>
    <h3>${title}</h3>
    <p>${body}</p>
    ${actions ? `<div class="empty-actions">${actions}</div>` : ''}
  </div>`;
}

export function statusDot(status) {
  const state = status === 'ok' ? 'ok' : status === 'error' ? 'error' : status === 'degraded' ? 'warn' : 'idle';
  return `<span class="dot" data-state="${state}" aria-hidden="true"></span>`;
}

/* ── boot ── */

export async function boot() {
  // Paint the sidebar from the URL before anything is fetched: opening
  // #/requests directly must highlight 请求记录 on the first frame.
  setActiveNav(currentRoute());
  window.addEventListener('hashchange', () => { void renderRoute(); });
  // back/forward cache restores and programmatic history calls change the hash
  // without a hashchange event; catch both.
  window.addEventListener('pageshow', () => { syncRoute(); });
  window.addEventListener('popstate', () => { syncRoute(); });
  document.getElementById('refresh-all')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const ico = btn.querySelector('.ico');
    btn.disabled = true;
    ico?.classList.add('spin');
    try {
      await api('/api/overview?refresh=1');
      state.overview = null;
      state.positions = null;
      state.requests = null;
      await renderRoute();
      toast('已刷新', { kind: 'success', timeout: 1800 });
    } catch (error) {
      toast(String(error?.message || error), { kind: 'error' });
    } finally {
      btn.disabled = false;
      ico?.classList.remove('spin');
    }
  });

  try {
    const health = await api('/api/health');
    state.demo = !!health.demo;
    state.version = health.version || '—';
    document.getElementById('demo-chip').hidden = !state.demo;
    document.getElementById('version-text').textContent = `v${state.version}`;
    const dot = document.getElementById('conn-dot');
    dot.dataset.state = 'ok';
    document.getElementById('conn-text').textContent = state.demo ? 'Demo 模式' : '本地服务已连接';
  } catch {
    document.getElementById('conn-dot').dataset.state = 'error';
    document.getElementById('conn-text').textContent = '服务未响应';
    toast('无法连接本地服务，请确认 npm run hub 正在运行', { kind: 'error', timeout: 8000 });
  }

  if (!location.hash) location.hash = '#/overview';
  await renderRoute();
  // A hash set by the line above fires hashchange asynchronously; make sure the
  // highlight matches whatever the URL ended up being, once, right now.
  setActiveNav(currentRoute());
}
