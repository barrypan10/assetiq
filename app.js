const STORAGE_KEY = 'assetManager_v1';
const CACHE_TTL_MS = 15 * 60 * 1000;

let allocationChart = null;
let performanceChart = null;
let rateLimitHit = false;

// ── Storage ──────────────────────────────────────────────

function defaultData() {
  return {
    settings: { alphaVantageKey: '', groqKey: '', lastFullRefresh: null },
    assets: [],
    priceCache: {}
  };
}

function loadData() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || defaultData();
  } catch {
    return defaultData();
  }
}

function saveData(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

// ── Init ─────────────────────────────────────────────────

function init() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  loadSettingsIntoForm();
  loadTargetsIntoForm();
  renderAll();

  const data = loadData();
  const stale = !data.settings.lastFullRefresh ||
    (Date.now() - new Date(data.settings.lastFullRefresh).getTime()) > CACHE_TTL_MS;
  if (stale && data.assets.length > 0) {
    refreshAllPrices();
  }
}

// ── Tab Switching ─────────────────────────────────────────

function switchTab(name) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('visible'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('tab-active'));
  document.getElementById('tab-' + name).classList.add('visible');
  document.querySelector('[data-tab="' + name + '"]').classList.add('tab-active');
  if (name === 'analysis') renderAnalysis();
  if (name === 'opportunities') loadMarketPulse();
}

// ── Settings ──────────────────────────────────────────────

function loadSettingsIntoForm() {
  const { settings } = loadData();
  if (settings.alphaVantageKey) document.getElementById('input-av-key').value = settings.alphaVantageKey;
  if (settings.groqKey || settings.claudeKey) document.getElementById('input-claude-key').value = settings.groqKey || settings.claudeKey;
}

function saveApiKey(type) {
  const data = loadData();
  if (type === 'alphaVantage') {
    data.settings.alphaVantageKey = document.getElementById('input-av-key').value.trim();
  } else {
    data.settings.groqKey = document.getElementById('input-claude-key').value.trim();
  }
  saveData(data);
  showToast('API key saved.', 'success');
}

function exportData() {
  const blob = new Blob([JSON.stringify(loadData(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'assetiq-backup.json';
  a.click();
  URL.revokeObjectURL(url);
}

function importData(input) {
  const file = input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const imported = JSON.parse(e.target.result);
      if (!Array.isArray(imported.assets) || !imported.settings) throw new Error();
      saveData(imported);
      loadSettingsIntoForm();
      renderAll();
      showToast('Data imported successfully.', 'success');
    } catch {
      showToast('Import failed — invalid file.', 'error');
    }
  };
  reader.readAsText(file);
  input.value = '';
}

function clearAllData() {
  if (!confirm('Delete all assets and settings? This cannot be undone.')) return;
  localStorage.removeItem(STORAGE_KEY);
  loadSettingsIntoForm();
  renderAll();
  showToast('All data cleared.', 'success');
}

// ── Modal ─────────────────────────────────────────────────

function openModal(id = null) {
  document.getElementById('asset-form').reset();
  document.getElementById('form-id').value = '';
  document.getElementById('modal-title').textContent = 'Add Asset';
  onTypeChange();

  if (id) {
    const asset = loadData().assets.find(a => a.id === id);
    if (!asset) return;
    document.getElementById('modal-title').textContent = 'Edit Asset';
    document.getElementById('form-id').value = asset.id;
    document.getElementById('form-name').value = asset.name;
    document.getElementById('form-type').value = asset.type;
    document.getElementById('form-ticker').value = asset.ticker || '';
    document.getElementById('form-coin-id').value = asset.coinId || '';
    document.getElementById('form-quantity').value = asset.quantity;
    document.getElementById('form-manual-price').value = asset.manualPrice ?? '';
    document.getElementById('form-purchase-price').value = asset.purchasePrice ?? '';
    document.getElementById('form-notes').value = asset.notes || '';
    onTypeChange();
  }

  document.getElementById('modal-overlay').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
}

function handleOverlayClick(e) {
  if (e.target === document.getElementById('modal-overlay')) closeModal();
}

function onTypeChange() {
  const type = document.getElementById('form-type').value;
  document.getElementById('field-ticker').classList.toggle('hidden', type !== 'stock');
  document.getElementById('field-coin').classList.toggle('hidden', type !== 'crypto');
  document.getElementById('field-manual-price').classList.toggle('hidden', type !== 'real_estate');

  const qtyLabel = document.getElementById('label-quantity');
  const labels = {
    stock: 'Number of Shares',
    crypto: 'Amount of Coins / Tokens',
    cash: 'Total Balance ($)',
    real_estate: 'Number of Properties / Units'
  };
  qtyLabel.textContent = labels[type] || 'Quantity';
}

function saveAsset(e) {
  e.preventDefault();
  const data = loadData();
  const id = document.getElementById('form-id').value;
  const type = document.getElementById('form-type').value;

  const manualPrice = (type === 'real_estate')
    ? (parseFloat(document.getElementById('form-manual-price').value) || 0)
    : (type === 'cash' ? 1 : null);

  const quantity = parseFloat(document.getElementById('form-quantity').value) || 0;
  const purchasePrice = parseFloat(document.getElementById('form-purchase-price').value) || null;

  const asset = {
    id: id || crypto.randomUUID(),
    type,
    name: document.getElementById('form-name').value.trim(),
    ticker: type === 'stock' ? (document.getElementById('form-ticker').value.trim().toUpperCase() || null) : null,
    coinId: type === 'crypto' ? (document.getElementById('form-coin-id').value.trim().toLowerCase() || null) : null,
    quantity,
    manualPrice,
    purchasePrice,
    lastPrice: null,
    lastPriceUpdated: null,
    notes: document.getElementById('form-notes').value.trim()
  };

  // Set lastPrice for manual-priced assets immediately
  if (type === 'cash') {
    asset.lastPrice = 1;
    asset.lastPriceUpdated = new Date().toISOString();
  } else if (type === 'real_estate') {
    asset.lastPrice = manualPrice;
    asset.lastPriceUpdated = new Date().toISOString();
  }

  if (id) {
    const existing = data.assets.find(a => a.id === id);
    if (existing && asset.lastPrice === null) {
      asset.lastPrice = existing.lastPrice;
      asset.lastPriceUpdated = existing.lastPriceUpdated;
    }
    const idx = data.assets.findIndex(a => a.id === id);
    data.assets[idx] = asset;
  } else {
    data.assets.push(asset);
  }

  saveData(data);
  closeModal();
  renderAll();
  showToast(id ? 'Asset updated.' : 'Asset added.', 'success');
}

function deleteAsset(id) {
  if (!confirm('Delete this asset?')) return;
  const data = loadData();
  data.assets = data.assets.filter(a => a.id !== id);
  saveData(data);
  renderAll();
  showToast('Asset deleted.', 'success');
}

// ── Price APIs ────────────────────────────────────────────

async function fetchCryptoPrices(coinIds) {
  if (!coinIds.length) return {};
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinIds.join(','))}&vs_currencies=usd`
    );
    if (res.status === 429) { showToast('CoinGecko rate limit hit — try again later.', 'error'); return {}; }
    const json = await res.json();
    const out = {};
    for (const [id, vals] of Object.entries(json)) out[id] = vals.usd;
    return out;
  } catch {
    showToast('Network error fetching crypto prices.', 'error');
    return {};
  }
}

async function fetchStockPrice(ticker, apiKey) {
  if (rateLimitHit) return null;
  try {
    const key = apiKey || 'demo';
    const res = await fetch(
      `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(ticker)}&apikey=${encodeURIComponent(key)}`
    );
    const json = await res.json();
    if (json['Note']) {
      rateLimitHit = true;
      document.getElementById('rate-limit-banner').classList.remove('hidden');
      return null;
    }
    if (json['Error Message']) {
      showToast(`Invalid ticker: ${ticker}`, 'error');
      return null;
    }
    const price = parseFloat(json['Global Quote']?.['05. price']);
    return isNaN(price) ? null : price;
  } catch {
    showToast(`Network error fetching ${ticker}.`, 'error');
    return null;
  }
}

async function refreshAllPrices() {
  const data = loadData();
  const btn = document.getElementById('btn-refresh');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';

  // Crypto — one batched call
  const cryptoAssets = data.assets.filter(a => a.type === 'crypto' && a.coinId);
  if (cryptoAssets.length) {
    const ids = [...new Set(cryptoAssets.map(a => a.coinId))];
    const prices = await fetchCryptoPrices(ids);
    for (const asset of cryptoAssets) {
      if (prices[asset.coinId] !== undefined) {
        asset.lastPrice = prices[asset.coinId];
        asset.lastPriceUpdated = new Date().toISOString();
        data.priceCache[asset.coinId] = { price: prices[asset.coinId], fetchedAt: new Date().toISOString() };
      }
    }
  }

  // Stocks — one at a time, respect cache TTL
  const stockAssets = data.assets.filter(a => a.type === 'stock' && a.ticker);
  for (const asset of stockAssets) {
    const cached = data.priceCache[asset.ticker];
    const stale = !cached || (Date.now() - new Date(cached.fetchedAt).getTime()) > CACHE_TTL_MS;
    if (stale) {
      const price = await fetchStockPrice(asset.ticker, data.settings.alphaVantageKey);
      if (price !== null) {
        asset.lastPrice = price;
        asset.lastPriceUpdated = new Date().toISOString();
        data.priceCache[asset.ticker] = { price, fetchedAt: new Date().toISOString() };
      }
    } else {
      asset.lastPrice = cached.price;
    }
  }

  // Cash & real estate — use manualPrice
  for (const asset of data.assets.filter(a => a.type === 'cash' || a.type === 'real_estate')) {
    asset.lastPrice = asset.type === 'cash' ? 1 : (asset.manualPrice ?? 0);
    asset.lastPriceUpdated = new Date().toISOString();
  }

  data.settings.lastFullRefresh = new Date().toISOString();
  saveData(data);
  renderAll();

  btn.disabled = false;
  btn.textContent = 'Refresh Prices';
}

// ── Calculations ──────────────────────────────────────────

function assetValue(asset) {
  return (asset.lastPrice ?? 0) * asset.quantity;
}

function gainLossPct(asset) {
  if (!asset.purchasePrice || asset.lastPrice === null) return null;
  return ((asset.lastPrice - asset.purchasePrice) / asset.purchasePrice) * 100;
}

function calcTypePct(assets, type, totalValue) {
  if (!totalValue) return '0.0';
  const sum = assets.filter(a => a.type === type).reduce((s, a) => s + assetValue(a), 0);
  return (sum / totalValue * 100).toFixed(1);
}

function fmt(val) {
  return val.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function fmtPct(val) {
  return (val >= 0 ? '+' : '') + val.toFixed(2) + '%';
}

function typeLabel(type) {
  return { stock: 'Stock', crypto: 'Crypto', cash: 'Cash', real_estate: 'Real Estate' }[type] || type;
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Render ────────────────────────────────────────────────

function renderAll() {
  renderAssetsTable();
  renderDashboard();
  renderTargetAllocation();
  renderLastUpdated();
}

function renderLastUpdated() {
  const { settings } = loadData();
  const el = document.getElementById('last-updated');
  el.textContent = settings.lastFullRefresh
    ? 'Updated ' + new Date(settings.lastFullRefresh).toLocaleTimeString()
    : '';
}

function renderAssetsTable() {
  const { assets } = loadData();
  const tbody = document.getElementById('assets-tbody');
  const empty = document.getElementById('assets-empty');
  tbody.innerHTML = '';

  if (!assets.length) { empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');

  for (const asset of assets) {
    const val = assetValue(asset);
    const gl = gainLossPct(asset);
    const glHtml = gl !== null
      ? `<span class="${gl >= 0 ? 'positive' : 'negative'}">${fmtPct(gl)}</span>`
      : '<span class="muted">—</span>';
    const priceHtml = asset.lastPrice !== null ? escHtml(fmt(asset.lastPrice)) : '<span class="muted">—</span>';
    const idStr = asset.ticker || asset.coinId || '—';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escHtml(asset.name)}</td>
      <td><span class="badge badge-${asset.type}">${typeLabel(asset.type)}</span></td>
      <td class="muted">${escHtml(idStr)}</td>
      <td>${asset.quantity.toLocaleString()}</td>
      <td>${priceHtml}</td>
      <td>${escHtml(fmt(val))}</td>
      <td>${glHtml}</td>
      <td style="white-space:nowrap">
        <button class="btn-icon" onclick="openHistoryModal('${asset.id}')">History</button>
        <button class="btn-icon" onclick="openModal('${asset.id}')">Edit</button>
        <button class="btn-icon btn-icon-danger" onclick="deleteAsset('${asset.id}')">Delete</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

function renderDashboard() {
  const { assets } = loadData();
  const totalValue = assets.reduce((s, a) => s + assetValue(a), 0);

  document.getElementById('stat-total-value').textContent = fmt(totalValue);
  document.getElementById('stat-asset-count').textContent = assets.length;

  const withGL = assets
    .map(a => ({ a, gl: gainLossPct(a) }))
    .filter(x => x.gl !== null);

  if (withGL.length) {
    const best = withGL.reduce((b, c) => c.gl > b.gl ? c : b);
    const worst = withGL.reduce((b, c) => c.gl < b.gl ? c : b);
    const bEl = document.getElementById('stat-best');
    const wEl = document.getElementById('stat-worst');
    bEl.textContent = `${best.a.name} (${fmtPct(best.gl)})`;
    bEl.className = 'stat-value positive';
    wEl.textContent = `${worst.a.name} (${fmtPct(worst.gl)})`;
    wEl.className = 'stat-value negative';
  } else {
    document.getElementById('stat-best').textContent = '—';
    document.getElementById('stat-worst').textContent = '—';
    document.getElementById('stat-best').className = 'stat-value';
    document.getElementById('stat-worst').className = 'stat-value';
  }

  renderAllocationChart(assets, totalValue);
  renderPerformanceChart(assets);
  renderDashboardTable(assets, totalValue);
}

function renderAllocationChart(assets, totalValue) {
  const types  = ['stock', 'crypto', 'cash', 'real_estate'];
  const labels = ['Stocks', 'Crypto', 'Cash', 'Real Estate'];
  const colors = ['#6c63ff', '#f59e0b', '#10b981', '#ef4444'];
  const values = types.map(t => assets.filter(a => a.type === t).reduce((s, a) => s + assetValue(a), 0));

  if (allocationChart) allocationChart.destroy();
  allocationChart = new Chart(
    document.getElementById('chart-allocation').getContext('2d'),
    {
      type: 'doughnut',
      data: { labels, datasets: [{ data: values, backgroundColor: colors, borderColor: '#1a1d2e', borderWidth: 3 }] },
      options: {
        cutout: '65%',
        plugins: { legend: { labels: { color: '#94a3b8', boxWidth: 12 } } }
      }
    }
  );
}

function renderPerformanceChart(assets) {
  const sorted = [...assets].sort((a, b) => assetValue(b) - assetValue(a)).slice(0, 10);
  if (performanceChart) performanceChart.destroy();
  performanceChart = new Chart(
    document.getElementById('chart-performance').getContext('2d'),
    {
      type: 'bar',
      data: {
        labels: sorted.map(a => a.name),
        datasets: [{ data: sorted.map(a => assetValue(a)), backgroundColor: '#6c63ff', borderRadius: 4 }]
      },
      options: {
        indexAxis: 'y',
        plugins: { legend: { display: false } },
        scales: {
          x: {
            ticks: { color: '#94a3b8', callback: v => '$' + (v >= 1000 ? (v / 1000).toFixed(0) + 'k' : v) },
            grid: { color: '#1e2130' }
          },
          y: { ticks: { color: '#e2e8f0' }, grid: { display: false } }
        }
      }
    }
  );
}

function renderDashboardTable(assets, totalValue) {
  const tbody = document.getElementById('dashboard-tbody');
  const empty = document.getElementById('dashboard-empty');
  tbody.innerHTML = '';

  if (!assets.length) { empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');

  const sorted = [...assets].sort((a, b) => assetValue(b) - assetValue(a));
  for (const asset of sorted) {
    const val = assetValue(asset);
    const pct = totalValue > 0 ? (val / totalValue * 100).toFixed(1) : '0.0';
    const gl = gainLossPct(asset);
    const glHtml = gl !== null
      ? `<span class="${gl >= 0 ? 'positive' : 'negative'}">${fmtPct(gl)}</span>`
      : '<span class="muted">—</span>';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escHtml(asset.name)}</td>
      <td><span class="badge badge-${asset.type}">${typeLabel(asset.type)}</span></td>
      <td>${escHtml(fmt(val))}</td>
      <td>${glHtml}</td>
      <td>${pct}%</td>`;
    tbody.appendChild(tr);
  }
}

function renderAnalysis() {
  const { assets } = loadData();
  const totalValue = assets.reduce((s, a) => s + assetValue(a), 0);

  // Concentration warnings
  const warnEl = document.getElementById('concentration-warnings');
  warnEl.innerHTML = '';
  const concentrated = assets.filter(a => totalValue > 0 && assetValue(a) / totalValue > 0.30);
  if (concentrated.length) {
    for (const a of concentrated) {
      const pct = (assetValue(a) / totalValue * 100).toFixed(1);
      const div = document.createElement('div');
      div.className = 'warning-item';
      div.textContent = `⚠ ${a.name} is ${pct}% of your portfolio (>30%)`;
      warnEl.appendChild(div);
    }
  } else {
    warnEl.textContent = 'No concentration warnings.';
    warnEl.className = 'muted-text';
  }

  // Allocation breakdown
  const tbody = document.getElementById('allocation-tbody');
  tbody.innerHTML = '';
  const types = [
    { key: 'stock', label: 'Stocks' },
    { key: 'crypto', label: 'Crypto' },
    { key: 'cash', label: 'Cash' },
    { key: 'real_estate', label: 'Real Estate' }
  ];
  for (const { key, label } of types) {
    const val = assets.filter(a => a.type === key).reduce((s, a) => s + assetValue(a), 0);
    const pct = totalValue > 0 ? (val / totalValue * 100).toFixed(1) : '0.0';
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${label}</td><td>${escHtml(fmt(val))}</td><td>${pct}%</td>`;
    tbody.appendChild(tr);
  }
}

// ── AI ────────────────────────────────────────────────────

function buildPortfolioSnapshot(data) {
  const { assets } = data;
  const totalValue = assets.reduce((s, a) => s + assetValue(a), 0);
  return {
    totalValue,
    allocation: {
      stocks: calcTypePct(assets, 'stock', totalValue),
      crypto: calcTypePct(assets, 'crypto', totalValue),
      cash: calcTypePct(assets, 'cash', totalValue),
      realEstate: calcTypePct(assets, 'real_estate', totalValue)
    },
    assets: assets.map(a => ({
      name: a.name,
      type: typeLabel(a.type),
      id: a.ticker || a.coinId || 'N/A',
      quantity: a.quantity,
      value: assetValue(a),
      pct: totalValue > 0 ? (assetValue(a) / totalValue * 100).toFixed(1) : '0',
      gainLoss: gainLossPct(a)
    }))
  };
}

async function callGroq(prompt, apiKey) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      max_tokens: 1500,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error?.message || `API error ${res.status}`);
  }
  return (await res.json()).choices[0].message.content;
}

// ── Copy Prompt ───────────────────────────────────────────

function buildDetailedPrompt(includeOpportunities = false) {
  const data = loadData();
  const { assets } = data;
  const totalValue = assets.reduce((s, a) => s + assetValue(a), 0);
  const targets = data.settings.targets || {};

  const holdingsLines = assets.map(a => {
    const val = assetValue(a);
    const pct = totalValue > 0 ? (val / totalValue * 100).toFixed(1) : '0';
    const gl = gainLossPct(a);
    const glStr = gl !== null
      ? `| Gain/Loss: ${fmtPct(gl)} ($${Math.abs((a.lastPrice - a.purchasePrice) * a.quantity).toFixed(2)} ${gl >= 0 ? 'profit' : 'loss'})`
      : '';
    const id = a.ticker || a.coinId || '';
    return `  - ${a.name}${id ? ' (' + id + ')' : ''} [${typeLabel(a.type)}]
    Qty: ${a.quantity.toLocaleString()} | Price: ${a.lastPrice !== null ? fmt(a.lastPrice) : 'N/A'} | Value: ${fmt(val)} | ${pct}% of portfolio ${glStr}`;
  }).join('\n');

  const stockPct  = calcTypePct(assets, 'stock', totalValue);
  const cryptoPct = calcTypePct(assets, 'crypto', totalValue);
  const cashPct   = calcTypePct(assets, 'cash', totalValue);
  const rePct     = calcTypePct(assets, 'real_estate', totalValue);

  const targetSection = (targets.stock || targets.crypto || targets.cash || targets.real_estate)
    ? `\nMY TARGET ALLOCATION VS ACTUAL:
  - Stocks:      Target ${targets.stock || 0}%  →  Actual ${stockPct}%  (${(parseFloat(stockPct) - (targets.stock || 0)).toFixed(1)}% ${parseFloat(stockPct) >= (targets.stock || 0) ? 'over' : 'under'})
  - Crypto:      Target ${targets.crypto || 0}%  →  Actual ${cryptoPct}%  (${(parseFloat(cryptoPct) - (targets.crypto || 0)).toFixed(1)}% ${parseFloat(cryptoPct) >= (targets.crypto || 0) ? 'over' : 'under'})
  - Cash:        Target ${targets.cash || 0}%  →  Actual ${cashPct}%  (${(parseFloat(cashPct) - (targets.cash || 0)).toFixed(1)}% ${parseFloat(cashPct) >= (targets.cash || 0) ? 'over' : 'under'})
  - Real Estate: Target ${targets.real_estate || 0}%  →  Actual ${rePct}%  (${(parseFloat(rePct) - (targets.real_estate || 0)).toFixed(1)}% ${parseFloat(rePct) >= (targets.real_estate || 0) ? 'over' : 'under'})`
    : '';

  const concentrated = assets.filter(a => totalValue > 0 && assetValue(a) / totalValue > 0.20)
    .map(a => `  - ${a.name}: ${(assetValue(a) / totalValue * 100).toFixed(1)}% of portfolio`).join('\n');

  const withGL = assets.map(a => ({ a, gl: gainLossPct(a) })).filter(x => x.gl !== null);
  const best  = withGL.length ? withGL.reduce((b, c) => c.gl > b.gl ? c : b) : null;
  const worst = withGL.length ? withGL.reduce((b, c) => c.gl < b.gl ? c : b) : null;

  const marketSection = (marketCache && includeOpportunities)
    ? `\nLIVE MARKET DATA (as of ${new Date(marketCacheTime).toLocaleTimeString()}):
Trending Crypto: ${marketCache.trending.map(c => `${c.name} (${c.symbol})${c.change24h !== null ? ' ' + fmtPct(c.change24h) : ''}`).join(', ')}
Top 24h Gainers: ${marketCache.gainers.map(c => `${c.name} ${fmtPct(c.change24h)}`).join(', ')}
${marketCache.global ? `Total Crypto Market Cap: $${(marketCache.global.totalMarketCap / 1e12).toFixed(2)}T (${fmtPct(marketCache.global.marketCapChange24h)} 24h), BTC Dominance: ${marketCache.global.btcDominance.toFixed(1)}%` : ''}`
    : '';

  const ask = includeOpportunities
    ? `PLEASE PROVIDE:
1. Quick portfolio health check (2-3 sentences)
2. Top 3 gaps or weaknesses in my current portfolio
3. TOP 5 INVESTMENT OPPORTUNITIES right now, ranked by return/risk ratio:
   For each: Asset name | Type | Why it fits MY portfolio | Return potential | Risk level | Return/Risk score (1-10)
4. Any assets I should consider reducing or selling
5. Suggested next move with the highest return/risk ratio`
    : `PLEASE PROVIDE:
1. Overall portfolio assessment — health, balance, risk level (score it 1-10)
2. Top 3 strengths of this portfolio
3. Top 3 risks or weaknesses
4. Specific rebalancing suggestions to hit my target allocation
5. 3 actionable moves I can make this week to improve performance
6. Any red flags I should be aware of`;

  return `PORTFOLIO ANALYSIS REQUEST — ${new Date().toDateString()}
${'='.repeat(50)}

CONTEXT: I am a private investor managing my personal portfolio. I want specific, actionable advice to maximize my returns relative to risk.

MY PORTFOLIO SNAPSHOT:
  Total Value:   ${fmt(totalValue)}
  Total Assets:  ${assets.length}
  Last Updated:  ${data.settings.lastFullRefresh ? new Date(data.settings.lastFullRefresh).toLocaleString() : 'Not yet refreshed'}

ALLOCATION BREAKDOWN:
  Stocks / ETFs: ${stockPct}%  (${ fmt(assets.filter(a=>a.type==='stock').reduce((s,a)=>s+assetValue(a),0)) })
  Crypto:        ${cryptoPct}%  (${ fmt(assets.filter(a=>a.type==='crypto').reduce((s,a)=>s+assetValue(a),0)) })
  Cash:          ${cashPct}%  (${ fmt(assets.filter(a=>a.type==='cash').reduce((s,a)=>s+assetValue(a),0)) })
  Real Estate:   ${rePct}%  (${ fmt(assets.filter(a=>a.type==='real_estate').reduce((s,a)=>s+assetValue(a),0)) })
${targetSection}

ALL HOLDINGS (detailed):
${holdingsLines || '  No assets entered yet.'}

PERFORMANCE:
  Best performer:  ${best  ? best.a.name  + ' at ' + fmtPct(best.gl)  : 'N/A (no purchase prices entered)'}
  Worst performer: ${worst ? worst.a.name + ' at ' + fmtPct(worst.gl) : 'N/A (no purchase prices entered)'}

CONCENTRATION RISKS (>20% in one asset):
${concentrated || '  None'}
${marketSection}

${'='.repeat(50)}
${ask}

Note: Be specific and actionable. Consider my current allocation gaps, risk exposure, and market conditions.`;
}

async function copyPrompt(type) {
  const includeOpportunities = type === 'opportunities';
  const prompt = buildDetailedPrompt(includeOpportunities);
  try {
    await navigator.clipboard.writeText(prompt);
    showToast('Prompt copied! Paste it into ChatGPT or Claude.ai.', 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = prompt;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast('Prompt copied! Paste it into ChatGPT or Claude.ai.', 'success');
  }
}

async function getAISuggestions() {
  const data = loadData();
  if (!data.settings.groqKey) {
    showToast('Add your Claude API key in Settings first.', 'error');
    return;
  }
  if (!data.assets.length) {
    showToast('Add some assets first.', 'error');
    return;
  }

  const btn = document.getElementById('btn-ai');
  const spinner = document.getElementById('ai-spinner');
  const responseEl = document.getElementById('ai-response');
  btn.disabled = true;
  spinner.classList.remove('hidden');
  responseEl.textContent = 'Analyzing your portfolio…';

  try {
    const snap = buildPortfolioSnapshot(data);
    const assetLines = snap.assets.map(a => {
      const gl = a.gainLoss !== null ? `, Gain/Loss: ${fmtPct(a.gainLoss)}` : '';
      return `- ${a.name} (${a.type}${a.id !== 'N/A' ? ', ' + a.id : ''}): ${fmt(a.value)} = ${a.pct}% of portfolio${gl}`;
    }).join('\n');

    const prompt =
`You are a personal finance advisor. Analyze this portfolio and provide concise, practical insights.

Date: ${new Date().toDateString()}
Total Value: ${fmt(snap.totalValue)}
Allocation: Stocks ${snap.allocation.stocks}%, Crypto ${snap.allocation.crypto}%, Cash ${snap.allocation.cash}%, Real Estate ${snap.allocation.realEstate}%

Holdings:
${assetLines}

Provide:
1. Overall Assessment (2-3 sentences)
2. Top 3 Strengths
3. Top 3 Risks or Concerns
4. 3 Actionable Suggestions (diversification, risk management, rebalancing)
5. Any notable concentration risks (>20% in a single asset)

Be practical and concise. Do not recommend specific securities to buy or sell.`;

    const text = await callGroq(prompt, data.settings.groqKey);
    responseEl.textContent = text;
  } catch (err) {
    responseEl.textContent = 'Error: ' + err.message;
    showToast('AI analysis failed: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    spinner.classList.add('hidden');
  }
}

// ── Stock Autocomplete ────────────────────────────────────

let searchTimeout = null;

function searchTicker(query) {
  clearTimeout(searchTimeout);
  const dropdown = document.getElementById('ticker-dropdown');
  if (!query || query.length < 2) { dropdown.classList.add('hidden'); return; }
  searchTimeout = setTimeout(async () => {
    const { settings } = loadData();
    const key = settings.alphaVantageKey || 'demo';
    try {
      const res = await fetch(
        `https://www.alphavantage.co/query?function=SYMBOL_SEARCH&keywords=${encodeURIComponent(query)}&apikey=${encodeURIComponent(key)}`
      );
      const json = await res.json();
      const matches = (json.bestMatches || []).slice(0, 6);
      if (!matches.length) { dropdown.classList.add('hidden'); return; }
      dropdown.innerHTML = matches.map(m => `
        <div class="ticker-item" onclick="selectTicker('${escHtml(m['1. symbol'])}','${escHtml(m['2. name'])}')">
          <span class="ticker-symbol">${escHtml(m['1. symbol'])}</span>
          <span class="ticker-name">${escHtml(m['2. name'])}</span>
        </div>`).join('');
      dropdown.classList.remove('hidden');
    } catch { dropdown.classList.add('hidden'); }
  }, 350);
}

function selectTicker(symbol, name) {
  document.getElementById('form-ticker').value = symbol;
  if (!document.getElementById('form-name').value) {
    document.getElementById('form-name').value = name;
  }
  document.getElementById('ticker-dropdown').classList.add('hidden');
}

document.addEventListener('click', e => {
  if (!e.target.closest('.autocomplete-wrap')) {
    document.getElementById('ticker-dropdown')?.classList.add('hidden');
  }
});

// ── Price History ─────────────────────────────────────────

let historyChart = null;

async function openHistoryModal(id) {
  const asset = loadData().assets.find(a => a.id === id);
  if (!asset) return;
  if (asset.type === 'cash' || asset.type === 'real_estate') {
    showToast('No price history available for cash or real estate.', 'info'); return;
  }

  document.getElementById('history-title').textContent = asset.name + ' — 30 Day History';
  document.getElementById('history-overlay').classList.remove('hidden');
  document.getElementById('history-spinner').classList.remove('hidden');
  if (historyChart) { historyChart.destroy(); historyChart = null; }

  try {
    let labels = [], prices = [];
    if (asset.type === 'crypto' && asset.coinId) {
      const res = await fetch(
        `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(asset.coinId)}/market_chart?vs_currency=usd&days=30`
      );
      const json = await res.json();
      const raw = json.prices || [];
      labels = raw.map(p => new Date(p[0]).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
      prices = raw.map(p => p[1]);
    } else if (asset.type === 'stock' && asset.ticker) {
      const { settings } = loadData();
      const key = settings.alphaVantageKey || 'demo';
      const res = await fetch(
        `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(asset.ticker)}&apikey=${encodeURIComponent(key)}&outputsize=compact`
      );
      const json = await res.json();
      if (json['Note']) { showToast('Alpha Vantage rate limit hit.', 'error'); closeHistoryModal(); return; }
      const series = json['Time Series (Daily)'] || {};
      const days = Object.entries(series).slice(0, 30).reverse();
      labels = days.map(([d]) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
      prices = days.map(([, v]) => parseFloat(v['4. close']));
    }

    document.getElementById('history-spinner').classList.add('hidden');
    const trend = prices.length > 1 && prices[prices.length - 1] >= prices[0];
    const color = trend ? '#10b981' : '#ef4444';
    historyChart = new Chart(
      document.getElementById('chart-history').getContext('2d'),
      {
        type: 'line',
        data: {
          labels,
          datasets: [{
            data: prices,
            borderColor: color,
            backgroundColor: color + '18',
            borderWidth: 2,
            pointRadius: 0,
            fill: true,
            tension: 0.3
          }]
        },
        options: {
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { color: '#94a3b8', maxTicksLimit: 8 }, grid: { color: '#1e2130' } },
            y: { ticks: { color: '#94a3b8', callback: v => '$' + v.toLocaleString() }, grid: { color: '#1e2130' } }
          }
        }
      }
    );
  } catch {
    document.getElementById('history-spinner').classList.add('hidden');
    showToast('Failed to load price history.', 'error');
  }
}

function closeHistoryModal() {
  document.getElementById('history-overlay').classList.add('hidden');
}

function handleHistoryOverlayClick(e) {
  if (e.target === document.getElementById('history-overlay')) closeHistoryModal();
}

// ── Target Allocation ─────────────────────────────────────

function loadTargetsIntoForm() {
  const { settings } = loadData();
  const t = settings.targets || {};
  document.getElementById('target-stock').value = t.stock ?? '';
  document.getElementById('target-crypto').value = t.crypto ?? '';
  document.getElementById('target-cash').value = t.cash ?? '';
  document.getElementById('target-real-estate').value = t.real_estate ?? '';
}

function saveTargets() {
  const stock = parseFloat(document.getElementById('target-stock').value) || 0;
  const crypto = parseFloat(document.getElementById('target-crypto').value) || 0;
  const cash = parseFloat(document.getElementById('target-cash').value) || 0;
  const real_estate = parseFloat(document.getElementById('target-real-estate').value) || 0;
  const sum = stock + crypto + cash + real_estate;
  const warn = document.getElementById('target-sum-warning');
  if (sum !== 100) {
    warn.textContent = `⚠ Targets add up to ${sum}%, not 100%`;
    warn.style.color = '#f59e0b';
  } else {
    warn.textContent = '✓ Targets saved';
    warn.style.color = '#10b981';
  }
  const data = loadData();
  data.settings.targets = { stock, crypto, cash, real_estate };
  saveData(data);
  renderTargetAllocation();
}

function renderTargetAllocation() {
  const data = loadData();
  const targets = data.settings.targets;
  const box = document.getElementById('target-allocation-box');
  if (!targets || (!targets.stock && !targets.crypto && !targets.cash && !targets.real_estate)) {
    box.classList.add('hidden'); return;
  }
  box.classList.remove('hidden');

  const { assets } = data;
  const totalValue = assets.reduce((s, a) => s + assetValue(a), 0);
  const types = [
    { key: 'stock', label: 'Stocks' },
    { key: 'crypto', label: 'Crypto' },
    { key: 'cash', label: 'Cash' },
    { key: 'real_estate', label: 'Real Estate' }
  ];

  const container = document.getElementById('target-allocation-bars');
  container.innerHTML = types.map(({ key, label }) => {
    const actual = totalValue > 0
      ? parseFloat(calcTypePct(assets, key, totalValue))
      : 0;
    const target = targets[key] || 0;
    const diff = actual - target;
    const diffText = diff === 0 ? 'On target' : (diff > 0 ? `+${diff.toFixed(1)}% over` : `${diff.toFixed(1)}% under`);
    const diffColor = diff === 0 ? '#10b981' : Math.abs(diff) > 10 ? '#ef4444' : '#f59e0b';
    return `
      <div class="target-bar-row">
        <div class="target-bar-label">
          <span>${label}</span>
          <span style="color:${diffColor};font-size:0.8rem">${diffText}</span>
        </div>
        <div class="target-bar-track">
          <div class="target-bar-actual" style="width:${Math.min(actual, 100)}%" title="Actual: ${actual.toFixed(1)}%"></div>
          <div class="target-bar-marker" style="left:${Math.min(target, 100)}%" title="Target: ${target}%"></div>
        </div>
        <div class="target-bar-nums">
          <span class="muted-text">${actual.toFixed(1)}% actual</span>
          <span class="muted-text">${target}% target</span>
        </div>
      </div>`;
  }).join('');
}

// ── Market Data ───────────────────────────────────────────

let marketCache = null;
let marketCacheTime = 0;
const MARKET_TTL_MS = 5 * 60 * 1000;

async function fetchMarketData() {
  if (marketCache && Date.now() - marketCacheTime < MARKET_TTL_MS) return marketCache;

  const [trendingRes, gainersRes, globalRes] = await Promise.allSettled([
    fetch('https://api.coingecko.com/api/v3/search/trending'),
    fetch('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=price_change_percentage_24h_desc&per_page=10&page=1&sparkline=false&price_change_percentage=24h'),
    fetch('https://api.coingecko.com/api/v3/global')
  ]);

  const result = { trending: [], gainers: [], global: null };

  if (trendingRes.status === 'fulfilled' && trendingRes.value.ok) {
    const j = await trendingRes.value.json();
    result.trending = (j.coins || []).slice(0, 7).map(c => ({
      name: c.item.name,
      symbol: c.item.symbol.toUpperCase(),
      rank: c.item.market_cap_rank,
      change24h: c.item.data?.price_change_percentage_24h?.usd ?? null
    }));
  }

  if (gainersRes.status === 'fulfilled' && gainersRes.value.ok) {
    const j = await gainersRes.value.json();
    result.gainers = j.slice(0, 8).map(c => ({
      name: c.name,
      symbol: c.symbol.toUpperCase(),
      change24h: c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h
    }));
  }

  if (globalRes.status === 'fulfilled' && globalRes.value.ok) {
    const j = await globalRes.value.json();
    const d = j.data;
    result.global = {
      totalMarketCap: d.total_market_cap?.usd ?? 0,
      marketCapChange24h: d.market_cap_change_percentage_24h_usd ?? 0,
      btcDominance: d.market_cap_percentage?.btc ?? 0,
      activeCryptos: d.active_cryptocurrencies ?? 0
    };
  }

  marketCache = result;
  marketCacheTime = Date.now();
  return result;
}

async function loadMarketPulse() {
  document.getElementById('market-trending').innerHTML = '<span class="muted-text">Loading…</span>';
  document.getElementById('market-gainers').innerHTML = '<span class="muted-text">Loading…</span>';
  document.getElementById('market-overview').innerHTML = '<span class="muted-text">Loading…</span>';

  try {
    const data = await fetchMarketData();
    renderMarketPulse(data);
    document.getElementById('opp-last-scanned').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch {
    showToast('Failed to load market data.', 'error');
  }
}

function renderMarketPulse(data) {
  // Trending
  const trendingEl = document.getElementById('market-trending');
  if (data.trending.length) {
    trendingEl.innerHTML = data.trending.map(c => {
      const changeHtml = c.change24h !== null
        ? `<span class="${c.change24h >= 0 ? 'positive' : 'negative'}">${fmtPct(c.change24h)}</span>`
        : '';
      return `<div class="market-item">
        <span class="market-item-name"><span class="market-item-rank">${c.rank || '—'}</span>${escHtml(c.name)} <span class="muted">${escHtml(c.symbol)}</span></span>
        ${changeHtml}
      </div>`;
    }).join('');
  } else {
    trendingEl.textContent = 'No data available.';
  }

  // Top gainers
  const gainersEl = document.getElementById('market-gainers');
  if (data.gainers.length) {
    gainersEl.innerHTML = data.gainers.map(c => {
      const changeHtml = c.change24h !== null
        ? `<span class="${c.change24h >= 0 ? 'positive' : 'negative'}">${fmtPct(c.change24h)}</span>`
        : '';
      return `<div class="market-item">
        <span class="market-item-name">${escHtml(c.name)} <span class="muted">${escHtml(c.symbol)}</span></span>
        ${changeHtml}
      </div>`;
    }).join('');
  } else {
    gainersEl.textContent = 'No data available.';
  }

  // Global overview
  const overviewEl = document.getElementById('market-overview');
  if (data.global) {
    const g = data.global;
    const capT = (g.totalMarketCap / 1e12).toFixed(2);
    const capChange = g.marketCapChange24h;
    overviewEl.innerHTML = `
      <div class="market-overview-row">
        <span class="market-overview-label">Total Market Cap</span>
        <span class="market-overview-value">$${capT}T <span class="${capChange >= 0 ? 'positive' : 'negative'}">${fmtPct(capChange)}</span></span>
      </div>
      <div class="market-overview-row">
        <span class="market-overview-label">BTC Dominance</span>
        <span class="market-overview-value">${g.btcDominance.toFixed(1)}%</span>
      </div>
      <div class="market-overview-row">
        <span class="market-overview-label">Active Cryptos</span>
        <span class="market-overview-value">${g.activeCryptos.toLocaleString()}</span>
      </div>`;
  } else {
    overviewEl.textContent = 'No data available.';
  }
}

async function getOpportunities() {
  const data = loadData();
  if (!data.settings.groqKey) {
    showToast('Add your Claude API key in Settings first.', 'error');
    return;
  }

  const btn = document.getElementById('btn-opp-ai');
  const spinner = document.getElementById('opp-spinner');
  const responseEl = document.getElementById('opp-response');
  btn.disabled = true;
  spinner.classList.remove('hidden');
  responseEl.textContent = 'Fetching market data and analyzing opportunities…';

  try {
    const market = await fetchMarketData();
    const snap = data.assets.length ? buildPortfolioSnapshot(data) : null;

    const portfolioSection = snap
      ? `MY CURRENT PORTFOLIO:
Total Value: ${fmt(snap.totalValue)}
Allocation: Stocks ${snap.allocation.stocks}%, Crypto ${snap.allocation.crypto}%, Cash ${snap.allocation.cash}%, Real Estate ${snap.allocation.realEstate}%
Holdings:
${snap.assets.map(a => `- ${a.name} (${a.type}): ${fmt(a.value)} = ${a.pct}%${a.gainLoss !== null ? ', G/L: ' + fmtPct(a.gainLoss) : ''}`).join('\n')}`
      : 'MY CURRENT PORTFOLIO: No assets entered yet. Treat as a new investor looking to build a portfolio.';

    const trendingSection = market.trending.length
      ? `TRENDING CRYPTO (CoinGecko):\n${market.trending.map(c => `- ${c.name} (${c.symbol})${c.change24h !== null ? ': ' + fmtPct(c.change24h) + ' 24h' : ''}`).join('\n')}`
      : '';

    const gainersSection = market.gainers.length
      ? `TOP CRYPTO MOVERS 24h:\n${market.gainers.map(c => `- ${c.name} (${c.symbol}): ${fmtPct(c.change24h)} 24h`).join('\n')}`
      : '';

    const globalSection = market.global
      ? `CRYPTO MARKET GLOBAL:
- Total Market Cap: $${(market.global.totalMarketCap / 1e12).toFixed(2)}T (${fmtPct(market.global.marketCapChange24h)} 24h)
- BTC Dominance: ${market.global.btcDominance.toFixed(1)}%`
      : '';

    const prompt =
`You are an expert investment advisor. Your goal is to identify the highest return-to-risk opportunities available right now.

Date: ${new Date().toDateString()}

${portfolioSection}

LIVE MARKET DATA:
${trendingSection}

${gainersSection}

${globalSection}

TASK: Identify the TOP 5 investment opportunities ranked by return/risk ratio from highest to lowest.

For each opportunity provide:
- Asset name and type (stock, crypto, ETF, sector, etc.)
- Return potential: Low / Medium / High / Very High
- Risk level: Low / Medium / High / Very High
- Return/Risk Score: X/10 (10 = best ratio)
- Why it fits THIS portfolio specifically (gap it fills, diversification value)
- 1-sentence rationale on the opportunity right now

Consider: momentum, market trends, portfolio gaps, diversification benefits, current market conditions.
Be specific and actionable. Focus on assets that maximize return relative to risk.`;

    const text = await callGroq(prompt, data.settings.groqKey);
    responseEl.textContent = text;
    document.getElementById('opp-last-scanned').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (err) {
    responseEl.textContent = 'Error: ' + err.message;
    showToast('Failed to get recommendations: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    spinner.classList.add('hidden');
  }
}

// ── Toast ─────────────────────────────────────────────────

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  document.getElementById('toast-container').appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

// ── Landing ───────────────────────────────────────────────

function launchApp() {
  document.getElementById('landing').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');
  init();
}

function showLanding() {
  document.getElementById('app').classList.add('hidden');
  document.getElementById('landing').classList.remove('hidden');
}

// ── Bootstrap ─────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('dashboard-date').textContent =
    new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
});
