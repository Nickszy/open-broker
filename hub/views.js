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

/**
 * The pin line on a card: "钉在 1.2.3" / "钉在 commit 6f2c1ab" / "跟随 main → …".
 * A pinned entry has no Update button (and says why); a tracking one does.
 */
function pinLine(plugin) {
  const pin = plugin.pin;
  if (!pin || !pin.text) return '';
  const updateable = pin.updateable === true;
  const hint = updateable
    ? '显式更新时才重新解析这个 tag/分支'
    : pin.pinned
      ? '固定版本，不随上游变动；要换版本请用新的来源重新添加'
      : '就地加载，改文件即生效（热重载）';
  return `<div class="pin-row" title="${escapeHtml(hint)}">
    <span class="pin-badge" data-pinned="${pin.pinned ? 'true' : 'false'}">
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M4 1.5h4M6 1.5v3.2M3.2 10.5h5.6L7.4 7.2V4.7h-3v2.5z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>
      <span>${escapeHtml(pin.text)}</span>
    </span>
    ${updateable
      ? `<button class="btn btn-sm btn-ghost" type="button" data-update="${escapeHtml(plugin.id)}">更新</button>`
      : `<span class="pin-note">${pin.pinned ? '不可更新' : '跟随目录'}</span>`}
  </div>`;
}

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
    ${pinLine(plugin)}
    <div class="plugin-foot">
      <span class="plugin-src" title="${escapeHtml(plugin.source)}">${escapeHtml(plugin.source)}</span>
      ${plugin.origin === 'built-in' ? '<span class="mono" style="font-size:10.5px;color:var(--text-faint)">内置</span>'
        : `<button class="btn btn-sm btn-ghost" type="button" data-remove="${escapeHtml(plugin.id)}">移除</button>`}
    </div>
  </article>`;
}

// The connectors page polls /api/plugins while it is on screen, so a plugin
// file edit (hot reload) shows up without touching the browser. One shared
// timer: it starts on entry and stops the moment the route changes.
let connectorsPoll = null;

function stopConnectorsPoll() {
  if (connectorsPoll) {
    clearInterval(connectorsPoll);
    connectorsPoll = null;
  }
}

function startConnectorsPoll(root) {
  stopConnectorsPoll();
  connectorsPoll = setInterval(async () => {
    if (state.route !== 'connectors') { stopConnectorsPoll(); return; }
    try {
      const data = await api('/api/plugins');
      // Repaint only when the registry actually changed. A world without
      // changes costs one JSON GET every few seconds and nothing else.
      if (data.revision === state.pluginRevision) return;
      state.plugins = data;
      state.pluginRevision = data.revision;
      renderConnectors(root, data);
      toast('插件有变化，已自动刷新', { kind: 'info', timeout: 2000 });
    } catch {
      stopConnectorsPoll();
    }
  }, 3000);
}

registerView('connectors', async (root) => {
  const data = state.plugins || await api('/api/plugins');
  state.plugins = data;
  state.pluginRevision = data.revision;
  renderConnectors(root, data);
  startConnectorsPoll(root);
});

function renderConnectors(root, data) {
  const plugins = data.plugins || [];
  const failing = plugins.filter((plugin) => plugin.health?.status === 'error' && plugin.enabled !== false).length;
  const installed = plugins.filter((plugin) => plugin.enabled).length;

  root.innerHTML = `<div class="view">
    <section>
      <div class="section-head">
        <h2>插件</h2>
        <span class="hint">${plugins.length} 个 · ${installed} 个启用${failing ? ` · ${failing} 个异常` : ''}${data.watching ? ' · 目录监听中' : ''}</span>
      </div>
      ${(data.warnings || []).length ? `<div class="warn-strip">${data.warnings.map((line) => `<span>${escapeHtml(line)}</span>`).join('')}</div>` : ''}
      <div class="plugin-grid">${plugins.map(pluginCard).join('')}</div>
    </section>

    <section class="add-panel" aria-labelledby="add-head">
      <h3 id="add-head">添加插件</h3>
      <form class="add-row" id="add-form" novalidate>
        <div class="field">
          <label for="add-source">安装来源（npm 包、github:owner/repo、git 地址或本地路径）</label>
          <input class="input" id="add-source" name="source" type="text" autocomplete="off" spellcheck="false"
            placeholder="acme-bank@1.2.3 · acme-bank@next · github:acme/bank#main · ./examples/plugins/example-native" required />
        </div>
        <div class="field" style="flex:0 0 auto;justify-content:flex-end">
          <button class="btn btn-primary" type="submit">安装</button>
        </div>
      </form>
      <p class="add-hint">
        <code>包名</code> 与 <code>包名@1.2.3</code> 会钉在安装时的版本；<code>包名@next</code>、<code>github:owner/repo#branch</code>
        跟着 tag/分支走，只有你点「更新」时才重新解析。<code>github:</code> 等价于 https 地址，走同一条 git 路径。
        本地路径就地加载，不复制。npm 安装不执行 install 脚本、不装 devDependencies，装进
        <code>${escapeHtml(data.installDir || '数据目录/plugins')}</code>。
        原生插件写 <code>plugin.json</code>（<code>type: "native"</code>）加导出连接器定义的 entry；
        MCP 透传插件写 <code>type: "mcp"</code> 加 <code>command</code>/<code>url</code>，工具以
        <code>插件id__工具名</code> 出现在 Agent 的工具表里。凭据只从环境变量读，不要写进插件。
        目录里改文件约一秒内热重载，只影响被改的那个插件。
      </p>
    </section>
  </div>`;

  root.querySelector('#add-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = root.querySelector('#add-source');
    const source = String(input.value || '').trim();
    if (!source) { toast('请填写安装来源', { kind: 'error' }); input.focus(); return; }
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = '安装中…';
    try {
      const result = await api('/api/plugins', { method: 'POST', body: { action: 'add', source } });
      state.plugins = { ...data, plugins: result.plugins };
      state.overview = null;
      state.positions = null;
      renderConnectors(root, state.plugins);
      const pin = result.plugin?.pin?.text ? `（${result.plugin.pin.text}）` : '';
      toast(`已安装 ${result.plugin.name}${pin}`, { kind: 'success', timeout: 6000 });
    } catch (error) {
      toast(String(error?.message || error), { kind: 'error', timeout: 9000 });
      button.disabled = false;
      button.textContent = '安装';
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

  for (const button of root.querySelectorAll('[data-update]')) {
    button.addEventListener('click', async () => {
      const id = button.dataset.update;
      button.disabled = true;
      button.textContent = '解析中…';
      try {
        const result = await api('/api/plugins', { method: 'POST', body: { action: 'update', id } });
        state.plugins = { ...data, plugins: result.plugins };
        state.overview = null;
        state.positions = null;
        renderConnectors(root, state.plugins);
        const pin = result.plugin?.pin?.text || '';
        toast(result.changed ? `${result.plugin?.name || id} 已更新（${pin}）` : `${id} 已是最新（${pin}）`, { kind: 'success', timeout: 5000 });
      } catch (error) {
        button.disabled = false;
        button.textContent = '更新';
        toast(String(error?.message || error), { kind: 'error', timeout: 9000 });
      }
    });
  }

  for (const button of root.querySelectorAll('[data-remove]')) {
    button.addEventListener('click', async () => {
      const id = button.dataset.remove;
      if (!confirm(`从配置里移除插件 ${id}？安装副本会一并删除，指向你自己目录的插件只取消注册。`)) return;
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

/* ── discover ── */

/**
 * One index card. Every string here comes from a JSON file maintained by pull
 * request, so nothing is interpolated as markup: values go through escapeHtml,
 * and the badge/kind is chosen from a fixed set here, never from the data.
 */
function discoverCard(entry, { installed }) {
  const kindBadge = entry.kind === 'mcp'
    ? '<span class="badge" data-kind="mcp">MCP 透传</span>'
    : '<span class="badge" data-kind="native">原生插件</span>';
  const builtinBadge = entry.builtin ? '<span class="badge" data-kind="builtin">内置</span>' : '';
  const isInstalled = installed.has(entry.id);
  const brokers = entry.brokers.length
    ? `<span class="disc-brokers">${entry.brokers.map((broker) => `<span class="acct-badge">${escapeHtml(broker)}</span>`).join('')}</span>`
    : '';
  let action;
  if (entry.builtin) {
    action = '<span class="disc-note">随仓库发布</span>';
  } else if (isInstalled) {
    action = '<span class="disc-note">已安装</span>';
  } else if (entry.installable) {
    action = `<button class="btn btn-sm btn-primary" type="button" data-install="${escapeHtml(entry.spec)}" data-install-name="${escapeHtml(entry.name)}">安装</button>`;
  } else {
    action = '<span class="disc-note" title="索引里的 spec 无法解析，可能写错了">来源无效</span>';
  }
  return `<article class="disc-card" data-id="${escapeHtml(entry.id)}" data-builtin="${entry.builtin}">
    <div class="disc-head">
      <h3 class="plugin-name">${escapeHtml(entry.name)}</h3>
      <div class="plugin-badges">${builtinBadge}${kindBadge}</div>
    </div>
    <p class="plugin-desc">${escapeHtml(entry.description || '没有说明。')}</p>
    <div class="disc-meta">
      ${entry.author ? `<span class="disc-author">作者 ${escapeHtml(entry.author)}</span>` : ''}
      ${brokers}
    </div>
    <div class="plugin-foot">
      <code class="disc-spec" title="${escapeHtml(entry.spec)}">${escapeHtml(entry.spec)}</code>
      ${action}
    </div>
  </article>`;
}

registerView('discover', async (root) => {
  root.innerHTML = skeleton('overview');
  const data = await api('/api/discover');
  state.discover = data;
  renderDiscover(root, data);
});

function renderDiscover(root, data) {
  const entries = data.entries || [];
  const installed = new Set(data.installed || []);
  const builtins = entries.filter((entry) => entry.builtin);
  const community = entries.filter((entry) => !entry.builtin);
  const sourceLabel = data.source === 'remote'
    ? `远程索引${data.cached ? '（缓存）' : ''}`
    : data.source === 'file'
      ? `本地索引 ${data.path || ''}`
      : '仓库内置索引';

  const section = (title, hint, list) => (list.length ? `<section>
    <div class="section-head"><h2>${title}</h2><span class="hint">${escapeHtml(hint)}</span></div>
    <div class="disc-grid">${list.map((entry) => discoverCard(entry, { installed })).join('')}</div>
  </section>` : '');

  root.innerHTML = `<div class="view">
    <section class="disc-intro">
      <p>
        索引来自${escapeHtml(sourceLabel)}，每条是一个安装来源。索引只是数据：没有任何东西会被自动安装，
        点「安装」走的是和手动填写来源完全相同的路径。
      </p>
      ${data.demo ? '<p class="disc-demo">演示模式：只读索引，安装会被拒绝。</p>' : ''}
      ${(data.warnings || []).length ? `<div class="warn-strip">${data.warnings.map((line) => `<span>${escapeHtml(line)}</span>`).join('')}</div>` : ''}
    </section>
    ${section('内置连接器', `${builtins.length} 个，随仓库发布，不可安装`, builtins)}
    ${section('社区与示例', `${community.length} 个，点安装后才会落地`, community)}
    ${entries.length === 0 ? emptyState({ title: '索引是空的', body: '检查 OPENBROKER_PLUGIN_INDEX，或看 docs/PLUGINS.md 里怎么往索引里加一条。', mark: 'plug' }) : ''}
    <section class="add-panel">
      <h3>提交自己的插件</h3>
      <p class="add-hint">
        往 <code>plugins/index.json</code> 的 <code>entries</code> 里加一条，开一个 PR。
        字段：<code>id / name / kind / spec / description / author / homepage / brokers</code>，
        <code>builtin</code> 只给仓库自带的连接器用。<code>spec</code> 必须符合安装语法
        （<code>name</code>、<code>name@1.2.3</code>、<code>name@next</code>、<code>github:owner/repo#ref</code>、git 地址或本地路径），
        否则卡片上不会出现安装按钮。详见 <code>docs/PLUGINS.md</code>。
      </p>
    </section>
  </div>`;

  for (const button of root.querySelectorAll('[data-install]')) {
    button.addEventListener('click', async () => {
      const spec = button.dataset.install;
      const name = button.dataset.installName || spec;
      button.disabled = true;
      button.textContent = '安装中…';
      try {
        const result = await api('/api/plugins', { method: 'POST', body: { action: 'install', source: spec } });
        state.plugins = null;
        state.pluginRevision = -1;
        state.overview = null;
        state.positions = null;
        toast(`已安装 ${result.plugin.name}`, { kind: 'success', timeout: 5000 });
        renderDiscover(root, { ...data, installed: [...installed, result.plugin.id] });
      } catch (error) {
        button.disabled = false;
        button.textContent = '安装';
        toast(`安装 ${name} 失败：${String(error?.message || error)}`, { kind: 'error', timeout: 9000 });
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
