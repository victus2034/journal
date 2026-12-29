// Photos and measurements of every main page, on made-up sample trades and the tests' own alerts (no real data), at
// iPhone, iPad and laptop size, light and dark. Run by .github/workflows/design-photos.yml on the redesign branch only.
//   node tools/design-photos.mjs now     the app as it is     -> design-out/now/*.jpg + design-out/now.json
//   node tools/design-photos.mjs inventory   every view's titles, columns, numbers, buttons -> design-out/inventory.json
//   node tools/design-photos.mjs built   the app as built, whole pages in light -> design-out/built
//   node tools/design-photos.mjs new     design/*.html        -> design-out/new/*.jpg + design-out/new.json
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
import { chromium } from 'playwright';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), WHAT = process.argv[2] || 'now', OUT = path.join(ROOT, 'design-out');
if (!WHAT.startsWith('inventory')) fs.mkdirSync(path.join(OUT, WHAT), { recursive: true });
const SIZES = [['iphone', 393, 852, 2, true], ['ipad', 820, 1180, 2, true], ['laptop', 1536, 864, 1, false]], THEMES = ['light', 'dark'];
const server = http.createServer((q, r) => {
  const f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]) === '/' ? 'index.html' : decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'Content-Type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/', browser = await chromium.launch();

// What a page measures: height in screens, text under 11px, weak contrast, small tap targets, sideways scroll, hidden leftovers.
const measure = () => {
  const W = innerWidth, seen = e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && +c.opacity > 0.05; };
  const rgb = s => { const m = /rgba?\(([^)]+)\)/.exec(s); if (!m) return null; const p = m[1].split(/[ ,/]+/).map(Number); return [p[0], p[1], p[2], p[3] == null ? 1 : p[3]]; };
  const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const back = e => { const L = []; for (let p = e; p; p = p.parentElement) { const c = rgb(getComputedStyle(p).backgroundColor); if (c && c[3] > 0) { L.push(c); if (c[3] >= 0.99) break; } } let b = [255, 255, 255]; L.reverse().forEach(c => { b = b.map((v, i) => v * (1 - c[3]) + c[i] * c[3]); }); return b; };
  const all = [...document.body.querySelectorAll('*')], small = {}, sizes = {}; let texts = 0, tiny = 0, weak = 0; const weakEg = {}, tinyEg = {};
  all.forEach(e => {
    const own = [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()); if (!own || !seen(e) || e.closest('svg')) return;
    const c = getComputedStyle(e), px = parseFloat(c.fontSize), f = rgb(c.color); texts++; sizes[px] = (sizes[px] || 0) + 1; if (px < 11) { tiny++; const k = (e.id || String(e.className).slice(0, 40) || e.tagName) + ' ' + px; tinyEg[k] = (tinyEg[k] || 0) + 1; }
    if (!f) return; const b = back(e), t = b.map((v, i) => v * (1 - f[3]) + f[i] * f[3]), a = lum(t), z = lum(b), r = (Math.max(a, z) + 0.05) / (Math.min(a, z) + 0.05);
    if (r < (px >= 24 || (px >= 18.6 && +c.fontWeight >= 700) ? 3 : 4.5) && !e.closest('[disabled]')) { weak++; const k = (e.className && String(e.className).slice(0, 40) || e.tagName) + ' ' + r.toFixed(1); weakEg[k] = (weakEg[k] || 0) + 1; }
  });
  const taps = [...document.querySelectorAll('button,a[href],select,input,summary,[onclick]')].filter(seen), low = taps.filter(e => { const r = e.getBoundingClientRect(); return r.height < 32 || r.width < 24; });
  low.forEach(e => { const k = (e.id ? '#' + e.id : e.className ? '.' + String(e.className).split(' ')[0] : e.tagName); small[k] = (small[k] || 0) + 1; });
  // Shown by the C2 style though the older styles hide it.
  const css = document.getElementById('c2'), un = {}; if (css && !css.disabled) { const L = all.filter(e => e.getClientRects().length); css.disabled = true; L.filter(e => getComputedStyle(e).display === 'none').forEach(e => { const k = (e.id ? '#' + e.id : e.tagName + '.' + String(e.className).slice(0, 40)) + ' ' + (e.textContent || '').trim().slice(0, 24); un[k] = (un[k] || 0) + 1; }); css.disabled = false; }
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 8);
  return { screens: +(document.documentElement.scrollHeight / innerHeight).toFixed(1), wide: document.documentElement.scrollWidth - W, nodes: all.length, hidden: all.filter(e => !e.getClientRects().length).length, texts, tiny, tinyEg: top(tinyEg), unhid: Object.keys(un).slice(0, 12), sizes: Object.keys(sizes).length, weak, weakEg: top(weakEg), taps: taps.length, under32: low.length, small: top(small), under44: taps.filter(e => e.getBoundingClientRect().height < 44).length };
};
const result = [], errors = [];

async function openNow([dev, w, h, dpr, touch], theme) {
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'tests/fixtures/signals-parity.json.gz'))).toString('utf8'));
  const files = { 'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n', 'fibtl_rebuild_results.json': JSON.stringify(fx.results), 'fibtl_rebuild_meta.json': JSON.stringify(fx.meta) };
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dpr, isMobile: touch, hasTouch: touch, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(([t, by]) => {
    window.__scannerOpen = true; window.__oldLook = false; window.__sigAllRows = false; localStorage.setItem('tapeAndTarget.theme', t);
    const Real = Date, at = () => Real.now() + by; window.Date = new Proxy(Real, { construct: (D, a, n) => Reflect.construct(D, a.length ? a : [at()], n), apply: () => new Real(at()).toString(), get: (D, k) => k === 'now' ? at : Reflect.get(D, k) });
  }, [theme, fx.now * 1000 - Date.now()]);
  await ctx.route(u => !u.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    if (u.includes('chart.umd.js')) return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/javascript', body: fs.readFileSync(path.join(ROOT, 'node_modules/chart.js/dist/chart.umd.js')) });
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end'), rows = (fx.candles[q.get('symbol') + '_' + q.get('resolution')] || []).filter(x => x[0] >= a && x[0] <= b);
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }) });
    }
    return r.abort();
  });
  const page = await ctx.newPage(); page.on('pageerror', e => errors.push(dev + ' ' + theme + ': ' + e.message)); page.on('dialog', d => d.dismiss());
  const t0 = Date.now(); await page.goto(base, { waitUntil: 'load' }); await page.waitForFunction(() => typeof signalsReady !== 'undefined', null, { timeout: 30000 }); const boot = Date.now() - t0;
  await page.evaluate(async () => { await signalsReady; try { await autoRefreshAlerts(true); } catch (e) {} });
  await page.evaluate(() => {
    const at = new Date().toISOString(), G = state.signals.filter(g => g.kind === 'trendline' && g.stop > 0 && g.filled);
    state.accounts.push({ id: 'acc_ph', name: 'CoinDCX', hidden: false, market: 'crypto', currency: 'USD', startBalance: 500, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: at });
    state.trades = Array.from({ length: 40 }, (_, i) => { const g = G[Math.floor(i * G.length / 40)], long = g.side === 'long', e = +(signalEntry(g) * 1.001).toPrecision(6), up = i % 5 < 3 ? 1.014 : 0.991;
      return { id: 'ph' + i, accountId: 'acc_ph', date: g.date, time: g.time || '09:45', exitDate: g.date, exitTime: '23:59', symbol: g.symbol, direction: g.side, entry: e, exit: +(e * (long ? up : 2 - up)).toPrecision(6), stop: i % 6 ? g.stop : 0, qty: +(120 / e).toPrecision(3), fees: 0.123, leverage: 10, setup: ['Resistance TL', 'SP TL BR', 'FIB L2', ''][i % 4], rules: [true, false, i % 2 === 0, true, true], notes: '', confidence: i % 5 + 1, tagsMistakes: i % 4 ? [] : [MISTAKE_TAGS[0]], tagsPositives: i % 3 ? [] : [POSITIVE_TAGS[0]], updatedAt: at }; });
    state.goals = [{ id: 'g1', title: 'Monthly goal', target: 1700, metric: 'net_pnl', targets: { net_pnl: 1700 }, period: 'month', accountId: 'all', days: 'all', updatedAt: at }];
    // A made-up bot: two open trades, 31 closed ones.
    if (typeof c2Shell === 'function') {
      const T = Math.floor(Date.now() / 1000), day = 86400, R = [1.4, -1, 0.5, 1.5, -1, -1.02, 1.5, 0.5, -1, 1.45, 1.5];
      const coins = ['ZEC', 'LINK', 'ADA', 'SOL', 'ETH', 'XRP', 'DOGE', 'AVAX'];
      state.ui.botRun = { read: Date.now(), status: 'in_progress', at: Date.now() - 2 * 3600e3 };
      state.ui.botLive = { config: { risk: 2, maxLev: 10, breaks: true, trend: false, fib: false, killR: 0 }, settings: null, kill: { limit: 0, down: 1.2, tripped: false }, realized: 12.4, read: Date.now(),
        active: [{ pair: 'DELTA:ZECUSD', side: 'long', status: 'open', entry: 46.10, qty: 1.1, stopPct: 3.8, risk: 2, lev: 10, stopR: -1, bestR: 1.2 }, { pair: 'DELTA:LINKUSD', side: 'short', status: 'open', entry: 14.22, qty: 6, stopPct: 2.32, risk: 2, lev: 10, stopR: -1, bestR: 0.2 }],
        seen: coins.map((c, i) => ({ t: T - i * 5400, sym: c, what: i % 2 ? '1D resistance TL sell' : '1D support TL buy', why: i % 3 ? 'coin already has a trade' : '', traded: i % 3 === 0, status: i % 3 ? 'skipped' : 'placed' })) };
      state.ui.botOrders = cleanBotOrders({ list: Array.from({ length: 31 }, (_, i) => ({ id: 'tlbreak|' + coins[i % 8] + '|1d|' + i, pair: 'DELTA:' + coins[i % 8] + 'USD', side: i % 2 ? 'short' : 'long', qty: 1, placed: T - (31 - i) * day * 0.9 - 600, fill: T - (31 - i) * day * 0.9, exit: T - (31 - i) * day * 0.9 + 40000, status: 'closed', price: 10, sl: 9.7, kind: 'TL BR', why: R[i % 11] > 0 ? 'Trail TP' : 'SL', setup: 'breaks', lvl: '', plan: 10, r: R[i % 11] })), at: Date.now(), read: Date.now() });
      botPx = { at: Date.now(), map: { ZEC: 47.92, LINK: 14.25 }, busy: false, tried: Date.now() };
    }
    Object.assign(state.ui, { account: 'all', month: '2026-10', sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' } }); renderAll();
  });
  return { page, ctx, boot };
}
async function now(size, theme) {
  const dev = size[0], { page, ctx, boot } = await openNow(size, theme);
  const PAGES = [['home', () => switchTab('dashboard')], ['signals', () => { switchTab('signals'); setSigSec('overview'); }], ['alerts', () => { switchTab('signals'); setSigSec('alerts'); }], ['report', () => { switchTab('signals'); setSigSec('report'); }],
    ['demo', () => { switchTab('signals'); setSigSec('demo'); }], ['est', () => { switchTab('signals'); setSigSec('est'); }], ['real', () => { switchTab('signals'); setSigSec('real'); }], ['best', () => { switchTab('signals'); setSigSec('best'); }], ['fall', () => { switchTab('signals'); setSigSec('fall'); }], ['lp', () => { switchTab('signals'); setSigSec('lp'); }],
    ['edge', () => { switchTab('signals'); setSigSec('edge'); }], ['vsme', () => { switchTab('signals'); setSigSec('vsme'); }], ['market', () => { switchTab('signals'); setSigSec('market'); }], ['auto', () => { state.ui.sigKind = 'auto'; switchTab('signals'); renderSignalsTable(); }],
    ['analysis', () => { state.ui.sigKind = 'trendline'; switchTab('analysis'); setAnSec('overview'); }], ['size', () => { switchTab('analysis'); setAnSec('size'); }], ['trades', () => { switchTab('analysis'); setAnSec('trades'); }], ['calc', () => switchTab('calculator')], ['books', () => openSettings('books')], ['setbot', () => openSettings('bot')], ['connect', () => openSettings('connect')]].concat(WHAT !== 'built' ? [] : [['m-kind', () => { switchTab('signals'); setSigSec('overview'); document.getElementById('c2KindD').open = true; }], ['m-dates', () => { document.getElementById('c2KindD').open = false; document.getElementById('c2PerD').open = true; }], ['m-saved', () => { document.getElementById('c2PerD').open = false; document.getElementById('c2SlotD').open = true; }],
      ['m-more', () => { document.getElementById('c2SlotD').open = false; const d = document.querySelector('#view-signals details.menu'); d.open = true; }], ['m-filters', () => { document.querySelector('#view-signals details.menu').open = false; plToggleFilters(); }], ['m-title', () => { plToggleFilters(); document.getElementById('c2PickSig').open = true; }], ['m-acct', () => { document.getElementById('c2PickSig').open = false; document.getElementById('c2Acct').open = true; }],
      ['m-menu', () => { document.getElementById('c2Acct').open = false; if (innerWidth < 640) document.getElementById('c2MoreD').open = true; else sideToggle(); }], ['v-period', () => { document.getElementById('c2MoreD').open = false; if (document.body.classList.contains('side-open')) sideClose(); vwSet('overview', 'per'); }], ['v-cal', () => { switchTab('dashboard'); vwSet('dash', 'cal'); }], ['v-goal', () => vwSet('dash', 'goal')], ['v-day', () => vwSet('dash', 'day')],
      ['v-bot', () => { c2Go('auto'); vwSet('bot', 'res'); }], ['v-strats', () => vwSet('bot', 'strats')], ['v-growth', () => { c2Go('signals'); setSigSec('report'); plCxSet('growth'); }], ['v-repcal', () => plCxSet('cal')], ['v-freq', () => plCxSet('freq')], ['v-checks', () => { setSigSec('overview'); state.ui.sigTiles = 'checks'; renderSignalsTable(); }], ['v-mix', () => { delete state.ui.sigTiles; setSigSec('mix'); }],
      ['x-news', () => { switchTab('dashboard'); openWhatsNew(); }], ['x-trade', () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); document.querySelectorAll('#whatsNewModal,#wnModal').forEach(e => e.classList.add('hidden')); openInspector(state.trades[0]); }],
      ['x-guest', () => { document.querySelectorAll('#tradeInspectorDrawer').forEach(e => e.classList.add('hidden')); switchTab('signals'); setSigSec('overview'); document.body.classList.add('vj-guest'); }], ['x-locked', () => { document.body.classList.remove('vj-guest'); window.__scannerOpen = false; state.trades = []; journalLock(); switchTab('data'); }]]);
  for (const [name, go] of PAGES) {
    const t = await page.evaluate(new Function('return (async()=>{const t=performance.now();try{(' + go + ')()}catch(e){return "ERR "+e.message}const d=performance.now()-t;scrollTo(0,0);await new Promise(r=>setTimeout(r,500));return Math.round(d)})()'));
    result.push({ dev, theme, page: name, ms: t, boot, ...(await page.evaluate(measure)) });
    if (WHAT === 'built' || /^(home|signals|report|best|auto|analysis|calc|books|alerts)$/.test(name)) await page.screenshot({ fullPage: WHAT === 'built' && theme === 'light' && !/^[mx]-/.test(name), path: path.join(OUT, WHAT, name + '-' + dev + '-' + theme + '.jpg'), type: 'jpeg', quality: 82 });
  }
  await ctx.close();
}
// Every page, every view inside it, every small page inside that: its titles, column names, number labels, buttons and
// choices. The list a new design is checked against, so nothing is dropped.
async function inventory() {
  const { page, ctx } = await openNow(SIZES[2], 'light'), out = [], nap = ms => page.waitForTimeout(ms);
  await page.evaluate(async () => { Object.assign(state.ui, { sigKind: 'trendline', sigSec: 'best', bsCols: 'all', bsOpt: { v: 2, mode: 'quick', rank: 'steady', off: ['cap', 'one'], every: 2, wait: 14 } }); switchTab('signals'); renderSignalsTable(); await bsRun(); });
  await page.waitForFunction(() => document.getElementById('plBestNums'), null, { timeout: 90000 }).catch(e => errors.push('best settings did not finish: ' + e.message.slice(0, 80)));
  const grab = (tab, view, sub) => page.evaluate(([tab, view, sub, built]) => {
    const root = document.querySelector('main'), seen = e => e.getClientRects().length > 0, t = e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim(), uniq = L => [...new Set(L.filter(x => x && x.length < 90))];
    const q = s => [...root.querySelectorAll(s)].filter(seen);
    if (built) document.querySelectorAll('main details, #c2Acct').forEach(d => { d.open = true; });
    return { tab, view, sub, full: built ? document.body.innerText.replace(/\s+/g, ' ') + ' ' + [...document.querySelectorAll('main input,main select,main textarea,main button,#c2Top button')].filter(seen).map(e => [e.getAttribute('aria-label'), e.placeholder, e.title, e.id].join(' ')).join(' ') : undefined, titles: uniq(q('h2,h3,h4,.cx-q,legend,summary').map(t)), columns: uniq(q('th').map(t)), rows: uniq(q('tbody tr td:first-child').map(t)).slice(0, 40), labels: uniq(q('.cx-fk,.pl-kpi span,.pro-kpi span,.pl-kpi small,dt,label,.sig-lbl,.lbl,.cx-facts > * > :first-child').map(t)), buttons: uniq(q('button,summary,a[href]').map(e => t(e) || e.title || e.getAttribute('aria-label'))), fields: uniq(q('input,select,textarea').map(e => e.getAttribute('aria-label') || e.placeholder || e.id || e.name)), choices: uniq(q('select').flatMap(s => [...s.options].map(t))), tips: q('[title]').length, charts: q('canvas,svg').filter(e => e.getBoundingClientRect().width > 120).length };
  }, [tab, view, sub, WHAT === 'inventory-built']);
  const S = ['overview', 'alerts', 'report', 'demo', 'est', 'real', 'best', 'fall', 'lp', 'edge', 'mix', 'vsme', 'market'];
  const P = S.map(k => ['Signals / ' + k, "state.ui.sigKind='trendline';switchTab('signals');setSigSec('" + k + "')"]).concat([['Signals fib / overview', "state.ui.sigKind='fib';switchTab('signals');setSigSec('overview')"], ['Signals fib / edge', "state.ui.sigKind='fib';switchTab('signals');setSigSec('edge')"], ['Auto trade', "state.ui.sigKind='auto';switchTab('signals');renderSignalsTable()"], ['Dashboard', "state.ui.sigKind='trendline';switchTab('dashboard')"]],
    ['overview', 'demo', 'size', 'trades', 'market', 'ai', 'report'].map(k => ['Analysis / ' + k, "switchTab('analysis');setAnSec('" + k + "')"]), ['quick', 'calculator', 'ladder', 'planner'].map(k => ['Calculator / ' + k, "switchTab('calculator');calcUpdate({view:'" + k + "'})"]), ['books', 'bot', 'connect', 'backup', 'about'].map(k => ['Settings / ' + k, "openSettings('" + k + "')"]));
  for (const [name, go] of P) {
    try {
      await page.evaluate(go); await nap(250);
      const views = await page.evaluate(() => { const bar = [...document.querySelectorAll('main .cx-sw')].find(b => b.getClientRects().length); return bar ? [...bar.querySelectorAll('[aria-pressed]')].map(b => { const a = ['data-cx', 'data-bkb', 'data-vwb', 'data-setview'].find(x => b.hasAttribute(x)); return { a, k: b.getAttribute(a), l: b.textContent.trim() }; }) : []; });
      if (!views.length) { out.push(await grab(name, '', '')); continue; }
      for (const v of views) {
        await page.evaluate(v => [...document.querySelectorAll('main .cx-sw')].find(b => b.getClientRects().length).querySelector('[' + v.a + '="' + v.k + '"]').click(), v); await nap(90);
        const subs = await page.evaluate(() => ['data-fq', 'data-bsub'].flatMap(a => [...document.querySelectorAll('main .cx-sec [' + a + ']')].filter(b => b.getClientRects().length).map(b => [a, b.getAttribute(a), b.textContent.trim()])));
        for (const f of subs.length ? subs : [null]) { if (f) { await page.evaluate(([a, k]) => { const b = document.querySelector('main .cx-sec [' + a + '="' + k + '"]'); if (b) b.click(); }, f); await nap(60); } await page.evaluate(() => document.querySelectorAll('main details').forEach(d => { d.open = true; })); out.push(await grab(name, v.l, f ? f[2] : '')); }
      }
    } catch (e) { errors.push(name + ': ' + e.message.slice(0, 160)); }
  }
  const filters = await page.evaluate(() => [...document.querySelectorAll('#view-signals .sig-row')].map(r => ({ k: r.dataset.k, label: ((r.querySelector('.sig-l,.sig-lbl,span,label') || {}).textContent || '').trim(), text: [...new Set([...r.querySelectorAll('button,option')].map(b => (b.textContent || '').replace(/\s+/g, ' ').replace(/(?<=[a-z ])\d+$/i, '').trim()).filter(Boolean))].join(', ') })));
  const shell = await page.evaluate(() => [...document.querySelectorAll('header button,.mnav button')].map(b => (b.innerText || b.title || b.getAttribute('aria-label') || '').trim()));
  fs.writeFileSync(path.join(OUT, WHAT + '.json'), JSON.stringify({ filters, shell, views: out, errors }, null, 1)); console.log(out.length + ' views listed'); await ctx.close();
}
async function mock([dev, w, h, dpr, touch], theme) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dpr, isMobile: touch, hasTouch: touch, timezoneId: 'Asia/Kolkata' }), page = await ctx.newPage();
  page.on('pageerror', e => errors.push(dev + ' ' + theme + ': ' + e.message));
  await page.goto(base + 'design/index.html'); const shots = await page.evaluate(() => window.SHOTS);
  for (const [d, p] of shots) {
    await page.goto(base + 'design/index.html?d=' + d + '&p=' + p + '&t=' + theme); await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(80);
    result.push({ design: d, page: p, dev, theme, ...(await page.evaluate(measure)) });
    await page.screenshot({ path: path.join(OUT, 'new', d + '-' + p + '-' + dev + '-' + theme + '.jpg'), type: 'jpeg', quality: 82 });
  }
  await ctx.close();
}
async function compare(size, theme) {
  const { page, ctx } = await openNow(size, theme), dev = size[0], shot = n => page.screenshot({ path: path.join(OUT, WHAT, n + '-' + dev + '-' + theme + '.png') });
  await page.evaluate(async () => {
    const at = '2026-10-25T10:26:00.000Z', c = (kind, more, lock) => { const was = state.ui.sigKind; state.ui.sigKind = kind; const x = { at, saved: at, lock, cfg: Object.assign(slotSnap(kind), more) }; state.ui.sigKind = was; return x; };
    switchTab('signals'); setSigKind('trendline'); setSigSec('overview'); state.ui.sigLvlOff = [];
    state.sigSlots = { fib: [c('fib', { sigTgt: '2R' }, true), c('fib', { sigTgt: '1R', sigLvlOff: ['L1'] }), null, null, null], trendline: [c('trendline', { sigTgt: '2.5R' }, true), c('trendline', { sigTgt: '1.5R', sigTlType: 'br' }, true), c('trendline', { sigTgt: '2R' }), null, null] };
    [['trendline', 0, 'Sample trendline 2.5R'], ['trendline', 1, 'Sample trendline breaks 1.5R'], ['trendline', 2, 'Sample trendline 2R'], ['fib', 0, 'Sample fib 2R'], ['fib', 1, 'Sample fib no L1, 1R']].forEach(([k, i, n]) => stratNamePut(stratKey(k, state.sigSlots[k][i].cfg), n));
    state.ui.botSaved = { read: Date.now(), at, settings: { custom: [{ id: 'clive01', name: 'x', kind: 'trendline', slot: 1, at, cfg: state.sigSlots.trendline[0].cfg, bot: { kind: 'trendline' }, why: [] }] } }; botSetMemo = null; stratMemo = null;
    renderSignalsTable(); Object.assign(state.ui, { slotCmpPick: { trendline: [1, 2, 'fib:1', 'fib:2'] }, slotCmpPer: 'all', slotCmpSet: false }); slotCmpOpen = true; slotCmpDraw();
    for (let i = 0; i < 160 && (/reading/.test(document.getElementById('slotCmpSum').textContent) || /…/.test(document.getElementById('slotCmpChk').textContent)); i++) { await new Promise(r => setTimeout(r, 500)); if (i % 6 === 5) slotCmpDraw(); }
  });
  await shot('1-top');
  const go = f => page.evaluate(async f => { new Function(f)(); await new Promise(r => setTimeout(r, 400)); }, f);
  await go("document.querySelector('#slotCmp tr[data-cmpper-row]').scrollIntoView({block:'start'})"); await shot('2-periods');
  await go("const s=document.querySelector('#slotCmp .scm');s.scrollTop=s.scrollHeight"); await shot('3-checks');
  await go("document.getElementById('slotCmpSetBtn').click();document.getElementById('slotCmpSetBtn').scrollIntoView({block:'start'})"); await shot('4-settings');
  await go("state.ui.slotCmpSet=false;state.ui.slotCmpPick={};slotCmpDraw();document.querySelector('#slotCmp .scm').scrollTop=0"); await shot('5-one-type');
  result.push({ dev, theme, sum: await page.evaluate(() => document.getElementById('slotCmpSum').textContent) }); await ctx.close();
}
if (WHAT.startsWith('inventory')) { await inventory(); await browser.close(); server.close(); process.exit(0); }
const jobs = SIZES.flatMap(s => THEMES.map(t => [s, t])), run = WHAT === 'new' ? mock : WHAT === 'compare' ? compare : now;
await Promise.all([0, 1, 2].map(async () => { while (jobs.length) { const [s, t] = jobs.shift(); try { await run(s, t); } catch (e) { errors.push(s[0] + ' ' + t + ' stopped: ' + e.message); } } }));
fs.writeFileSync(path.join(OUT, WHAT + '.json'), JSON.stringify({ result, errors }, null, 1)); console.log(result.length + ' pages, errors: ' + JSON.stringify(errors.slice(0, 10)));
await browser.close(); server.close();
