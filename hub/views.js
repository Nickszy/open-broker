// Open Broker hub — views.
//
// Four surfaces and nothing more: Overview (one big number + broker cards +
// merged positions), Positions (the full table with filters), Connectors
// (plugin cards with switches and an add form), Requests (paged, filterable,
// expandable). Every number is rendered through the shared formatters so the
// mono/tabular rhythm stays identical across pages.
import {
  state, views, api, registerView, money, amount, timeAgo, clock, escapeHtml,
  healthLabel, typeLabel, toast, skeleton, emptyState, statusDot,
} from './app.js';

/* ── small pieces ── */

function heroValue(value, currency) {
  if (!Number.isFinite(Number(value))) return '<span class="hero-value">—</span>';
  const [whole, cents] = money(value, currency, { decimals: 2 }).replace(/[^\d.,-]/g, '').split('.');
  return `<span class="hero-value">${escapeHtml(whole)}${cents ? `<span class="frac">.${escapeHtml(cents)}</span>` : ''}<span class="ccy">${escapeHtml(currency)}</span></span>`;
}

function brokerCard(account) {
  const value = account.sourceTotals?.netLiquidation ?? null;
  const currency = account.currency || account.sourceTotals?.currency || 'CNY';
  const status = account.ok ? 'ok' : 'error';
  return `<article class="card" data-health="${status}" data-account="${escapeHtml(account.id)}">
    <div class="card-top">
      <div class="card-id">
        <span class="card-name">${escapeHtml(account.label || account.connectorName)}</span>
        <sub>${escapeHtml(account.connector)}${account.transport ? ` · ${escapeHtml(account.transport)}` : ''}</sub>
      </div>
      <span class="card-status">${statusDot(account.ok ? 'ok' : 'error')}${account.ok ? '已连接' : '异常'}</span>
    </div>
    <div class="card-value">${value === null ? '<span class="muted" style="font-size:13px">按快照汇总</span>' : escapeHtml(amount(value))}<span class="ccy">${escapeHtml(currency)}</span></div>
    <div class="card-facts">
      <span class="k">持仓</span><b>${account.positionCount ?? 0}</b>
      <span class="k">最近刷新</span><b title="${escapeHtml(clock(account.queriedAt))}">${escapeHtml(timeAgo(account.queriedAt))}</b>
      <span class="k">快照</span><b>${account.complete === null ? '—' : account.complete ? '完整' : '部分'}</b>
    </div>
    ${account.ok ? '' : `<div class="card-err">${escapeHtml(account.error?.message || '读取失败')}</div>`}
    <div class="card-foot">
      <button class="btn btn-sm" type="button" data-refresh-account="${escapeHtml(account.id)}">
        <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7M13 3v3.2h-3.2"/></svg>刷新
      </button>
      <span class="mono" style="font-size:10px;letter-spacing:.08em;color:var(--text-faint)">只读</span>
    </div>
  </article>`;
}

function positionsTable(positions, { showAccounts = true } = {}) {
  if (!positions.length) {
    return emptyState({
      title: '还没有持仓',
      body: '连接一家券商并配置账户后，持仓会出现在这里。',
      mark: 'ledger',
      actions: '<a class="btn btn-primary" href="#/connectors">去连接器添加</a>',
    });
  }
  const rows = positions.map((row) => `<tr>
    <td><span class="sym">${escapeHtml(row.symbol)}</span></td>
    <td><span class="asset-name">${escapeHtml(row.name || '')}</span></td>
    <td class="num">${escapeHtml(amount(row.qty, { decimals: Math.abs(row.qty) < 1 ? 4 : 2 }))}</td>
    <td class="num">${row.price === null ? '<span class="muted">—</span>' : escapeHtml(amount(row.price, { decimals: 3 }))}
      ${row.priced ? '' : '<span class="cost-flag" title="券商未返回现价，按成本估值">成本</span>'}</td>
    <td class="num">${row.marketValue === null ? '<span class="muted">—</span>' : escapeHtml(amount(row.marketValue))}</td>
    <td><span class="ccy-tag">${escapeHtml(row.currency)}</span></td>
    ${showAccounts ? `<td><span class="accounts">${row.accounts.map((a) => `<span class="acct-badge">${escapeHtml(a.label)}</span>`).join('')}</span></td>` : ''}
  </tr>`).join('');
  return `<div class="table-wrap"><div class="table-scroll">
    <table class="data">
      <thead><tr>
        <th scope="col">代码</th><th scope="col">名称</th>
        <th scope="col" class="num">数量</th><th scope="col" class="num">现价</th>
        <th scope="col" class="num">市值</th><th scope="col">币种</th>
        ${showAccounts ? '<th scope="col">账户</th>' : ''}
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div></div>`;
}

function currencyStrip(valueByCurrency) {
  const entries = Object.entries(valueByCurrency || {});
  if (!entries.length) return '';
  return `<div class="hero-meta-wrap"><span class="hero-meta-label">按币种市值</span><dl class="hero-meta" aria-label="按币种市值">${entries.map(([ccy, row]) => `
    <div class="hero-stat">
      <dt>${escapeHtml(ccy)}</dt>
      <dd>${escapeHtml(amount(row.amount))}</dd>
    </div>`).join('')}</dl></div>`;
}

/* ── overview ── */

registerView('overview', async (root) => {
  root.innerHTML = skeleton('overview');
  const data = state.overview || await api('/api/overview');
  state.overview = data;
  const positions = data.positions || [];

  if (!data.accounts.length) {
    root.innerHTML = `<div class="view">
      ${emptyState({
        title: '还没有接入任何账户',
        body: '在数据目录的 <code>openbroker.config.json</code> 里配置一个账户，或先跑 <code>npm run hub:demo</code> 看看完整样子。凭据只从环境变量读取。',
        mark: 'plug',
        actions: `<a class="btn btn-primary" href="#/connectors">打开连接器</a>
                  <a class="btn" href="https://github.com/Nickszy/open-broker#quick-start" target="_blank" rel="noopener">配置指引</a>`,
      })}
    </div>`;
    return;
  }

  const missing = data.missingRates?.length
    ? `<span class="muted">未换算：${escapeHtml(data.missingRates.join('、'))}（在 openbroker.config.json 的 fx 中补汇率）</span>`
    : '';
  const errorCount = data.errors?.length || 0;

  root.innerHTML = `<div class="view">
    <section class="hero" aria-labelledby="hero-label">
      <div>
        <p class="hero-label" id="hero-label">总市值 · ${escapeHtml(data.baseCurrency)}
          ${errorCount ? `<span class="badge" data-kind="health" data-status="error">${errorCount} 个账户异常</span>` : ''}
        </p>
        ${heroValue(data.totalValue, data.baseCurrency)}
        <p class="hero-note">
          <span>${data.connectedCount}/${data.accountCount} 个账户已连接</span>
          <span aria-hidden="true">·</span>
          <span>${data.positionCount} 条持仓</span>
          <span aria-hidden="true">·</span>
          <span>${escapeHtml(timeAgo(data.fetchedAt))}更新</span>
          ${missing}
        </p>
      </div>
      ${currencyStrip(data.valueByCurrency)}
    </section>

    <section aria-labelledby="brokers-head">
      <div class="section-head">
        <h2 id="brokers-head">券商</h2>
        <span class="hint">现金按币种分开记，不跨币种相加</span>
      </div>
      <div class="cards">${data.accounts.map(brokerCard).join('')}</div>
    </section>

    <section aria-labelledby="pos-head">
      <div class="section-head">
        <h2 id="pos-head">合并持仓</h2>
        <a class="btn btn-sm btn-ghost" href="#/positions">全部持仓</a>
      </div>
      ${positionsTable(positions)}
    </section>
  </div>`;

  for (const button of root.querySelectorAll('[data-refresh-account]')) {
    button.addEventListener('click', async () => {
      const ico = button.querySelector('.ico');
      button.disabled = true;
      ico?.classList.add('spin');
      try {
        await api('/api/overview?refresh=1');
        state.overview = null;
        await api('/api/overview');
        state.overview = null;
        document.getElementById('refresh-all').click();
      } catch (error) {
        toast(String(error?.message || error), { kind: 'error' });
      } finally {
        button.disabled = false;
        ico?.classList.remove('spin');
      }
    });
  }
});

/* ── positions ── */

registerView('positions', async (root) => {
  root.innerHTML = skeleton('overview');
  const data = state.positions || await api('/api/positions');
  state.positions = data;
  const currencies = [...new Set((data.positions || []).map((row) => row.currency))].sort();

  root.innerHTML = `<div class="view">
    <section>
      <div class="section-head">
        <h2>持仓明细</h2>
        <div class="filters">
          <div class="seg" role="group" aria-label="按币种筛选">
            <button type="button" data-ccy="" aria-pressed="true">全部</button>
            ${currencies.map((ccy) => `<button type="button" data-ccy="${escapeHtml(ccy)}" aria-pressed="false">${escapeHtml(ccy)}</button>`).join('')}
          </div>
        </div>
      </div>
      <div id="pos-table">${positionsTable(data.positions || [])}</div>
    </section>
    <section>
      <div class="section-head"><h2>按币种</h2><span class="hint">市值与现金分列，避免混币种加总</span></div>
      <div class="table-wrap"><div class="table-scroll">
        <table class="data">
          <thead><tr><th scope="col">币种</th><th scope="col" class="num">市值</th><th scope="col" class="num">现金</th><th scope="col" class="num">折 ${escapeHtml(data.conversion?.baseCurrency || 'CNY')}</th></tr></thead>
          <tbody>${Object.entries(data.valueByCurrency || {}).map(([ccy, row]) => `<tr>
            <td><span class="ccy-tag">${escapeHtml(ccy)}</span></td>
            <td class="num">${escapeHtml(amount(row.amount))}</td>
            <td class="num">${escapeHtml(amount(data.cashByCurrency?.[ccy] ?? 0))}</td>
            <td class="num">${row.base === undefined ? '<span class="muted">无汇率</span>' : escapeHtml(amount(row.base))}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div></div>
    </section>
  </div>`;

  for (const button of root.querySelectorAll('[data-ccy]')) {
    button.addEventListener('click', () => {
      const ccy = button.dataset.ccy;
      for (const peer of root.querySelectorAll('[data-ccy]')) peer.setAttribute('aria-pressed', String(peer === button));
      const filtered = ccy ? data.positions.filter((row) => row.currency === ccy) : data.positions;
      document.getElementById('pos-table').innerHTML = positionsTable(filtered);
    });
  }
});

/* ── connectors ── */

function pluginCard(plugin) {
  const type = typeLabel(plugin);
  const health = plugin.health?.status || 'unknown';
  return `<article class="plugin" data-health="${escapeHtml(health)}" data-enabled="${plugin.enabled}" data-plugin="${escapeHtml(plugin.id)}">
    <div class="plugin-head">
      <div>
        <h3 class="plugin-name">${escapeHtml(plugin.name)}</h3>
        <div class="plugin-badges">
          <span class="badge" data-kind="${type.kind}">${type.text}</span>
          <span class="badge" data-kind="health" data-status="${escapeHtml(health)}">${healthLabel(health)}</span>
          <span class="badge">v${escapeHtml(plugin.version || '—')}</span>
          ${plugin.toolCount !== undefined ? `<span class="badge">${plugin.toolCount} 个工具</span>` : ''}
        </div>
      </div>
      <button class="switch" type="button" role="switch"
        aria-checked="${plugin.enabled}" aria-label="${escapeHtml(plugin.name)} 启停"
        data-toggle="${escapeHtml(plugin.id)}" ${health === 'error' && !plugin.enabled ? 'disabled' : ''}></button>
    </div>
    <p class="plugin-desc">${escapeHtml(plugin.description || '没有说明。')}</p>
    ${plugin.health?.lastError ? `<div class="card-err">${escapeHtml(plugin.health.lastError)}<br><span class="mono" style="font-size:10px;opacity:.7">${escapeHtml(clock(plugin.health.lastErrorAt))}</span></div>` : ''}
    <div class="plugin-foot">
      <span class="plugin-src" title="${escapeHtml(plugin.source)}">${escapeHtml(plugin.source)}</span>
      ${plugin.origin === 'built-in' ? '<span class="mono" style="font-size:10.5px;color:var(--text-faint)">内置</span>'
        : `<button class="btn btn-sm btn-ghost" type="button" data-remove="${escapeHtml(plugin.id)}">移除</button>`}
    </div>
  </article>`;
}

registerView('connectors', async (root) => {
  const data = state.plugins || await api('/api/plugins');
  state.plugins = data;
  renderConnectors(root, data);
});

function renderConnectors(root, data) {
  const plugins = data.plugins || [];
  const failing = plugins.filter((plugin) => plugin.health?.status === 'error' && plugin.enabled !== false).length;

  root.innerHTML = `<div class="view">
    <section>
      <div class="section-head">
        <h2>插件</h2>
        <span class="hint">${plugins.length} 个 · ${plugins.filter((p) => p.enabled).length} 个启用${failing ? ` · ${failing} 个异常` : ''}</span>
      </div>
      <div class="plugin-grid">${plugins.map(pluginCard).join('')}</div>
    </section>

    <section class="add-panel" aria-labelledby="add-head">
      <h3 id="add-head">添加插件</h3>
      <form class="add-row" id="add-form" novalidate>
        <div class="field">
          <label for="add-source">npm 包名或本地路径</label>
          <input class="input" id="add-source" name="source" type="text" autocomplete="off" spellcheck="false"
            placeholder="open-broker-broker-foo 或 ./plugins/my-broker" required />
        </div>
        <div class="field" style="flex:0 0 auto;justify-content:flex-end">
          <button class="btn btn-primary" type="submit">添加并加载</button>
        </div>
      </form>
      <p class="add-hint">
        原生插件目录里放 <code>plugin.json</code>（<code>type: "native"</code>）与导出连接器定义的 entry；
        MCP 透传插件在 <code>plugin.json</code> 里写 <code>type: "mcp"</code> 加 <code>command</code>/<code>url</code>，
        它的工具会以 <code>插件id__工具名</code> 出现在 Agent 的工具表里。
        插件从 <code>${escapeHtml(data.pluginsDir || './plugins')}</code> 自动发现。凭据只从环境变量读，不要写进插件。
      </p>
    </section>
  </div>`;

  root.querySelector('#add-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = root.querySelector('#add-source');
    const source = String(input.value || '').trim();
    if (!source) { toast('请填写 npm 包名或本地路径', { kind: 'error' }); input.focus(); return; }
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = '加载中…';
    try {
      const result = await api('/api/plugins', { method: 'POST', body: { action: 'add', source } });
      state.plugins = { ...data, plugins: result.plugins };
      state.overview = null;
      state.positions = null;
      renderConnectors(root, state.plugins);
      toast(`已添加 ${result.plugin.name}`, { kind: 'success' });
    } catch (error) {
      toast(String(error?.message || error), { kind: 'error', timeout: 7000 });
      button.disabled = false;
      button.textContent = '添加并加载';
    }
  });

  for (const button of root.querySelectorAll('[data-toggle]')) {
    button.addEventListener('click', async () => {
      const id = button.dataset.toggle;
      const next = button.getAttribute('aria-checked') !== 'true';
      button.disabled = true;
      try {
        const result = await api('/api/plugins', { method: 'POST', body: { action: 'toggle', id, enabled: next } });
        state.plugins = { ...data, plugins: result.plugins };
        state.overview = null;
        state.positions = null;
        renderConnectors(root, state.plugins);
        toast(`${result.plugin.name} 已${next ? '启用' : '停用'}`, { kind: 'success', timeout: 2200 });
      } catch (error) {
        button.disabled = false;
        toast(String(error?.message || error), { kind: 'error' });
      }
    });
  }

  for (const button of root.querySelectorAll('[data-remove]')) {
    button.addEventListener('click', async () => {
      const id = button.dataset.remove;
      if (!confirm(`从配置里移除插件 ${id}？目录不会被删除。`)) return;
      button.disabled = true;
      try {
        const result = await api('/api/plugins', { method: 'POST', body: { action: 'remove', id } });
        state.plugins = { ...data, plugins: result.plugins };
        state.overview = null;
        state.positions = null;
        renderConnectors(root, state.plugins);
        toast(`已移除 ${id}`, { kind: 'success', timeout: 2200 });
      } catch (error) {
        button.disabled = false;
        toast(String(error?.message || error), { kind: 'error' });
      }
    });
  }
}

/* ── requests ── */

function requestRow(row, index) {
  const params = JSON.stringify(row.params || {}, null, 2);
  return `<div class="req" data-open="false" data-index="${index}">
    <button class="req-head" type="button" aria-expanded="false" aria-controls="req-body-${index}">
      <span class="req-chev" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M4 2.5 8 6l-4 3.5"/></svg></span>
      <span class="req-tool"><b>${escapeHtml(row.label || row.tool)}</b><code>${escapeHtml(row.tool)}</code></span>
      <span class="req-time">${escapeHtml(clock(row.at))}</span>
      <span class="req-status">${statusDot(row.ok ? 'ok' : 'error')}${row.ok ? '成功' : escapeHtml(row.errorCode || '失败')}</span>
      <span class="req-dur">${row.durationMs} ms</span>
    </button>
    <div class="req-body" id="req-body-${index}">
      <div class="kv"><dt>参数（已打码）</dt><dd><pre class="code">${escapeHtml(params)}</pre></dd></div>
      <div class="kv"><dt>结果摘要</dt><dd><pre class="code">${escapeHtml(row.result ? JSON.stringify(row.result, null, 2) : '—')}</pre></dd></div>
      ${row.error ? `<div class="kv"><dt>错误</dt><dd><pre class="code req-err">${escapeHtml(row.error)}</pre></dd></div>` : ''}
    </div>
  </div>`;
}

async function loadRequests(root, { status = 'all', tool = '', page = 0 } = {}) {
  const params = new URLSearchParams({
    limit: String(state.requestPageSize),
    offset: String(page * state.requestPageSize),
  });
  if (status !== 'all') params.set('status', status);
  if (tool) params.set('tool', tool);
  const data = await api(`/api/requests?${params}`);
  const host = root.querySelector('#req-host');
  const total = data.total || 0;
  const pages = Math.max(1, Math.ceil(total / state.requestPageSize));
  host.innerHTML = total === 0
    ? emptyState({
        title: '没有符合条件的请求',
        body: 'Agent 每次调用 MCP 工具都会在这里留一行：时间、工具、打码参数、耗时与结果条数。',
        mark: 'log',
      })
    : `<div class="req-list">${data.entries.map(requestRow).join('')}</div>
       <div class="pager">
         <span>共 ${total} 条 · 第 ${page + 1}/${pages} 页</span>
         <span class="pager-btns">
           <button class="btn btn-sm" type="button" data-page="${page - 1}" ${page === 0 ? 'disabled' : ''}>上一页</button>
           <button class="btn btn-sm" type="button" data-page="${page + 1}" ${page + 1 >= pages ? 'disabled' : ''}>下一页</button>
         </span>
       </div>`;

  for (const row of host.querySelectorAll('.req')) {
    const head = row.querySelector('.req-head');
    head.addEventListener('click', () => {
      const open = row.dataset.open !== 'true';
      row.dataset.open = String(open);
      head.setAttribute('aria-expanded', String(open));
    });
  }
  for (const button of host.querySelectorAll('[data-page]')) {
    button.addEventListener('click', () => {
      const next = Number(button.dataset.page);
      state.requestPage = next;
      void loadRequests(root, { status: state.requestFilter.status, tool: state.requestFilter.tool, page: next });
    });
  }
}

registerView('requests', async (root) => {
  root.innerHTML = skeleton('overview');
  const tools = await api('/api/tools').catch(() => ({ tools: [] }));
  const toolNames = (tools.tools || []).map((tool) => tool.name);

  root.innerHTML = `<div class="view">
    <section>
      <div class="section-head">
        <h2>调用记录</h2>
        <div class="filters">
          <div class="seg" role="group" aria-label="按状态过滤">
            <button type="button" data-status="all" aria-pressed="true">全部</button>
            <button type="button" data-status="ok" aria-pressed="false">成功</button>
            <button type="button" data-status="error" aria-pressed="false">失败</button>
          </div>
          <label class="sr-only" for="tool-filter">按工具过滤</label>
          <select class="input" id="tool-filter" style="min-width:180px">
            <option value="">全部工具</option>
            ${toolNames.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div id="req-host">${emptyState({ title: '加载中', body: '正在读取请求记录…', mark: 'log' })}</div>
    </section>
  </div>`;

  await loadRequests(root, { status: 'all', tool: '', page: 0 });

  for (const button of root.querySelectorAll('[data-status]')) {
    button.addEventListener('click', () => {
      for (const peer of root.querySelectorAll('[data-status]')) peer.setAttribute('aria-pressed', String(peer === button));
      state.requestFilter.status = button.dataset.status;
      state.requestPage = 0;
      void loadRequests(root, { status: state.requestFilter.status, tool: state.requestFilter.tool, page: 0 });
    });
  }
  root.querySelector('#tool-filter')?.addEventListener('change', (event) => {
    state.requestFilter.tool = event.target.value;
    state.requestPage = 0;
    void loadRequests(root, { status: state.requestFilter.status, tool: state.requestFilter.tool, page: 0 });
  });
});

// Boot once the DOM is ready (the module is loaded with defer semantics).
import('./app.js').then(({ boot }) => { void boot(); });
