// Temporary: times the Signals tab, v.316 against now, Zone shown and hidden, with ~7000 alerts.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(req.url.split('?')[0]);
  const file = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';
function seed() {
  const now = new Date().toISOString(), sigs = [], syms = Array.from({ length: 60 }, (_, i) => 'C' + i + 'USD');
  let x = 7;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  for (let i = 0; i < 7000; i++) {
    const d = new Date(Date.now() - Math.floor(rnd() * 360) * 864e5).toISOString().slice(0, 10);
    const kind = i % 7 < 4 ? undefined : i % 7 < 6 ? 'fib' : 'trendline', long = rnd() > 0.5, e = 100;
    const g = { id: 's' + i, date: d, time: '11:' + String(i % 60).padStart(2, '0'), symbol: syms[i % 60], side: long ? 'long' : 'short', entry: e, stop: long ? 98 : 102, tp1: long ? 103 : 97, timeframe: '1D', channel: 'CRYPTO 1D', market: 'crypto' };
    if (kind) g.kind = kind; if (kind === 'fib') g.level = 'L' + (1 + i % 4); if (kind === 'trendline') g.tlType = i % 2 ? 'br' : 'tc';
    sigs.push(g);
  }
  const accounts = [{ id: 'acc_cry', name: 'Test Crypto', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now }];
  return { version: 1, savedAt: now, accounts, trades: [], signals: sigs, goals: [], playbook: [], aliases: [], tombstones: [], reviews: [], reviewsAt: [], ui: { sigLive: { list: ['*'], at: 0 }, sigKind: 'trendline' } };
}
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function probe(file, hide, bot) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(() => { window.__scannerOpen = true; window.__sigAllRows = true; window.__oldLook = true; });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const s = seed(); if (hide) s.sigHide = { zone: true, at: new Date().toISOString() };
  await ctx.addInitScript(v => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', v); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s));
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto(base + file, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  const out = await page.evaluate(async bot => {
    if (bot && typeof botSpecOf === 'function') {
      const at = new Date(Date.now() - 3600e3).toISOString();
      const spec = botSpecOf('trendline', { sigTgt: '1.5R' }, 'ctlslot2', 'Trendline slot 2').bot;
      state.ui.botLive = { config: { breaks: true, trend: false, fib: true }, settings: null, read: Date.now() };
      state.ui.botSaved = { read: Date.now(), at, settings: { custom: [{ id: 'ctlslot2', name: 'Trendline slot 2', kind: 'trendline', slot: 2, at, cfg: { sigTgt: '1.5R' }, bot: spec }] } };
      botSetMemo = null;
    }
    const counts = {};
    ['sigKind', 'kindHidden', 'slotBotTags', 'botWanted', 'botCfg', 'renderSlotBar', 'renderSignalsTable', 'renderSigKindBar', 'renderAll', 'botSetKick', 'save'].forEach(n => {
      if (typeof window[n] !== 'function') return; const f = window[n]; counts[n] = 0;
      window[n] = function () { counts[n]++; return f.apply(this, arguments); };
    });
    const med = a => a.slice().sort((p, q) => p - q)[a.length >> 1];
    const time = (fn, n = 7) => { const a = []; for (let i = 0; i < n; i++) { const t = performance.now(); fn(); a.push(performance.now() - t); } return +med(a).toFixed(1); };
    const zero = () => Object.keys(counts).forEach(k => { counts[k] = 0; });
    const r = {};
    switchTab('signals'); setSigKind('trendline'); await new Promise(x => setTimeout(x, 300));
    zero(); r.tl = time(() => renderSignalsTable()); r.tlCalls = Object.assign({}, counts);
    zero(); r.all = time(() => renderAll(), 3); r.allCalls = Object.assign({}, counts);
    r.slotBar = time(() => renderSlotBar('trendline'), 50);
    if (typeof slotBotTags === 'function') r.tags = time(() => slotBotTags('trendline'), 50);
    zero(); r.sw = time(() => { setSigKind('fib'); setSigKind('trendline'); }, 5); r.swCalls = Object.assign({}, counts);
    // Long tasks over 3 s of idle: anything that keeps redrawing by itself.
    zero(); const lt = []; const po = new PerformanceObserver(l => l.getEntries().forEach(e => lt.push(Math.round(e.duration)))); po.observe({ entryTypes: ['longtask'] });
    await new Promise(x => setTimeout(x, 3000)); po.disconnect(); r.idleLong = lt; r.idleCalls = Object.assign({}, counts);
    r.kind = sigKind(); r.n = state.signals.length; r.v = document.querySelector('meta[name=app-version]').content;
    return r;
  }, bot);
  await ctx.close();
  console.log('PERF', file || 'index.html', hide ? 'zone-hidden' : 'zone-shown', bot ? 'bot' : 'nobot', JSON.stringify(out), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : '');
}
async function real(file, hide, kind) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(() => { window.__scannerOpen = true; });
  await ctx.route(url => /api\.github\.com/.test(url.href), r => r.abort());
  const now = new Date().toISOString();
  const s = { version: 1, savedAt: now, accounts: [{ id: 'acc_cry', name: 'Test Crypto', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now }],
    trades: [], signals: [], goals: [], playbook: [], aliases: [], tombstones: [], reviews: [], reviewsAt: [], ui: { sigKind: kind, sigTgt: '1.5R', sigChan: 'CRYPTO 1D' } };
  if (hide) s.sigHide = { zone: true, at: now };
  await ctx.addInitScript(v => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', v); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s));
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto(base + file, { waitUntil: 'load' });
  const t0 = Date.now();
  const out = await page.evaluate(async kind => {
    const lt = []; const po = new PerformanceObserver(l => l.getEntries().forEach(e => lt.push(Math.round(e.duration)))); po.observe({ entryTypes: ['longtask'] });
    await autoRefreshAlerts(true);
    switchTab('signals'); if (sigKind() !== kind) setSigKind(kind);
    const r = { n: state.signals.length, kinds: {} };
    state.signals.forEach(g => { const k = g.kind || 'zone'; r.kinds[k] = (r.kinds[k] || 0) + 1; });
    // candles: wait up to 150 s
    for (let i = 0; i < 150; i++) { await new Promise(x => setTimeout(x, 1000)); if (typeof tgtBusy !== 'undefined' && !tgtBusy && i > 10) break; }
    r.loadLong = { n: lt.length, sum: lt.reduce((a, b) => a + b, 0), max: Math.max(0, ...lt) };
    lt.length = 0;
    const med = a => a.slice().sort((p, q) => p - q)[a.length >> 1];
    const time = (fn, n = 5) => { const a = []; for (let i = 0; i < n; i++) { const t = performance.now(); fn(); a.push(performance.now() - t); } return +med(a).toFixed(0); };
    r.render = time(() => renderSignalsTable());
    r.all = time(() => renderAll(), 3);
    r.sw = time(() => { setSigKind(kind === 'fib' ? 'trendline' : 'fib'); setSigKind(kind); }, 3);
    await new Promise(x => setTimeout(x, 300)); lt.length = 0;
    // a user clicking around: slot picks and tab switches, 10 s
    const t1 = performance.now(); let clicks = 0;
    while (performance.now() - t1 < 10000) { const b = document.querySelector('#sigSlotSeg [data-slot="' + (1 + clicks % 2) + '"]'); if (b) b.click(); clicks++; await new Promise(x => setTimeout(x, 400)); }
    r.clickLong = { clicks, n: lt.length, sum: lt.reduce((a, b) => a + b, 0), max: Math.max(0, ...lt) };
    lt.length = 0; await new Promise(x => setTimeout(x, 8000));
    r.idleLong = { n: lt.length, sum: lt.reduce((a, b) => a + b, 0), max: Math.max(0, ...lt) };
    po.disconnect();
    r.kind = sigKind(); r.chan = state.ui.sigChan; r.drawMs = Math.round(sigDrawMs); r.v = document.querySelector('meta[name=app-version]').content;
    return r;
  }, kind);
  await ctx.close();
  console.log('REAL', file || 'index.html', hide ? 'zone-hidden' : 'zone-shown', kind, Math.round((Date.now() - t0) / 1000) + 's', JSON.stringify(out), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : '');
}
async function cmp(file, kind) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(() => { window.__scannerOpen = true; });
  await ctx.route(url => /api\.github\.com/.test(url.href), r => r.abort());
  const now = new Date().toISOString();
  const s = { version: 1, savedAt: now, accounts: [{ id: 'acc_cry', name: 'Test Crypto', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now }],
    trades: [], signals: [], goals: [], playbook: [], aliases: [], tombstones: [], reviews: [], reviewsAt: [], ui: { sigKind: kind, sigTgt: '1.5R' }, sigHide: { zone: true, at: now } };
  await ctx.addInitScript(v => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', v); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s));
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto(base + file, { waitUntil: 'load' });
  const r = await page.evaluate(async kind => {
    await autoRefreshAlerts(true); switchTab('signals'); if (sigKind() !== kind) setSigKind(kind);
    for (let i = 0; i < 150; i++) { await new Promise(x => setTimeout(x, 1000)); if (!tgtBusy && i > 10) break; }
    setSigTgt('1.5R'); slotPick(1); slotSave(); setSigTgt('2R'); slotPick(2); slotSave();
    await new Promise(x => setTimeout(x, 3000));
    const t = [];
    for (let i = 0; i < 10; i++) { const a = performance.now(); document.querySelector('#sigSlotSeg [data-slot="' + (1 + i % 2) + '"]').click(); t.push(Math.round(performance.now() - a)); await new Promise(x => setTimeout(x, 300)); }
    const sw = []; const other = kind === 'fib' ? 'trendline' : 'fib';
    for (let i = 0; i < 4; i++) { const a = performance.now(); setSigKind(i % 2 ? kind : other); sw.push(Math.round(performance.now() - a)); await new Promise(x => setTimeout(x, 300)); }
    const med = a => a.slice().sort((p, q) => p - q)[a.length >> 1];
    // What the tab shows, to compare old and new: every number on the strip, the cards and the table's first rows.
    slotPick(1); const txt = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ').trim();
    const shown = ['sigEdgeStrip', 'signalsTableBody', 'sigChanBar', 'sigCalendar'].map(txt).join(' | ');
    let h = 0; for (let i = 0; i < shown.length; i++) h = (h * 31 + shown.charCodeAt(i)) | 0;
    await new Promise(x => setTimeout(x, 4000));
    const q = { prog: tgtProg ? tgtProg.done + '/' + tgtProg.total : '-', qlen: tgtQ.length, wanted: tgtQ.filter(it => (tgtWant[it.k] || 0) >= tgtGen - 1).length, kinds: tgtQ.reduce((a, it) => { a[it.g.kind] = (a[it.g.kind] || 0) + 1; return a; }, {}) };
    let bad = 0, n = 0;
    if (typeof tgtHoldKeyNow === 'function') {
      const all = state.signals.concat(sigView.pairs.map(p => p.signal));
      all.forEach(g => { ['tp', '20'].forEach(h => { n++; if (tgtHoldKey(g, h) !== tgtHoldKeyNow(g, h === 'tp')) bad++; }); if (tgtKey(g) !== tgtKeyNow(g) || sigCandleSrc(g) !== sigCandleSrcNow(g)) bad++; });
    }
    return { q, keyCheck: n + ' checked, ' + bad + ' differ', demoLive: !!demoLive, click: med(t), clicks: t, sw: med(sw), hash: h, len: shown.length, sample: shown.slice(0, 160), v: document.querySelector('meta[name=app-version]').content };
  }, kind);
  console.log('CMP', file || 'index.html', kind, JSON.stringify(r), errs.length ? 'ERR ' + errs.slice(0, 3).join(' | ') : '');
  await ctx.close();
}
async function prof(file, kind) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(() => { window.__scannerOpen = true; });
  await ctx.route(url => /api\.github\.com/.test(url.href), r => r.abort());
  const now = new Date().toISOString();
  const s = { version: 1, savedAt: now, accounts: [{ id: 'acc_cry', name: 'Test Crypto', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now }],
    trades: [], signals: [], goals: [], playbook: [], aliases: [], tombstones: [], reviews: [], reviewsAt: [], ui: { sigKind: kind, sigTgt: '1.5R' }, sigHide: { zone: true, at: now } };
  await ctx.addInitScript(v => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', v); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s));
  const page = await ctx.newPage();
  await page.goto(base + file, { waitUntil: 'load' });
  await page.evaluate(async kind => {
    await autoRefreshAlerts(true); switchTab('signals'); if (sigKind() !== kind) setSigKind(kind);
    for (let i = 0; i < 150; i++) { await new Promise(x => setTimeout(x, 1000)); if (!tgtBusy && i > 10) break; }
    // two saved slots that differ
    setSigTgt('1.5R'); slotPick(1); slotSave(); setSigTgt('2R'); slotPick(2); slotSave();
    await new Promise(x => setTimeout(x, 3000));
  }, kind);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start');
  const ms = await page.evaluate(async () => {
    const t = []; 
    for (let i = 0; i < 8; i++) { const a = performance.now(); document.querySelector('#sigSlotSeg [data-slot="' + (1 + i % 2) + '"]').click(); t.push(Math.round(performance.now() - a)); await new Promise(x => setTimeout(x, 300)); }
    // pieces
    const m = {}; const tm = (k, f) => { const a = performance.now(); f(); m[k] = Math.round(performance.now() - a); };
    tm('save', () => save()); tm('stateJson', () => JSON.stringify(Object.assign({}, state, { signals: [] })));
    tm('render', () => renderSignalsTable()); tm('render2', () => renderSignalsTable());
    return { clicks: t, m, stateKB: Math.round(JSON.stringify(Object.assign({}, state, { signals: [] })).length / 1024), sigKB: Math.round(JSON.stringify(state.signals).length / 1024), lsKB: Math.round(Object.keys(localStorage).reduce((a, k) => a + (localStorage.getItem(k) || '').length, 0) / 1024) };
  });
  const { profile } = await cdp.send('Profiler.stop');
  const byId = {}; profile.nodes.forEach(n => { byId[n.id] = n; });
  const dt = {}; profile.samples.forEach((id, i) => { dt[id] = (dt[id] || 0) + (profile.timeDeltas[i] || 0); });
  const self = {}, incl = {};
  const parent = {}; profile.nodes.forEach(n => (n.children || []).forEach(c => { parent[c] = n.id; }));
  const name = n => (n.callFrame.functionName || '(anon)') + ':' + n.callFrame.lineNumber;
  Object.keys(dt).forEach(id => { const n = byId[id], us = dt[id]; self[name(n)] = (self[name(n)] || 0) + us;
    const seen = {}; let c = +id; while (c != null) { const nm = name(byId[c]); if (!seen[nm]) { seen[nm] = 1; incl[nm] = (incl[nm] || 0) + us; } c = parent[c]; } });
  const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => k + '=' + Math.round(v / 1000)).join('  ');
  console.log('PROF', file || 'index.html', kind, JSON.stringify(ms));
  console.log('PROF-SELF', top(self));
  console.log('PROF-INCL', top(incl));
  await ctx.close();
}

for (const k of ['trendline', 'fib']) for (const f of ['tests/.perf-old.html', '', 'tests/.perf-old.html', '']) { try { await cmp(f, k); } catch (e) { console.log('CMP fail', f, k, e.message); } }
await browser.close(); server.close();
