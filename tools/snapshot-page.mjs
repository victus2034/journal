// Opens the journal in headless Chromium on a saved snapshot of real data: every request the page
// makes is answered from the snapshot's files, with the page's clock at the snapshot's moment.
// Shared by tools/signals-audit.mjs and tools/best-settings.mjs.
//
// data: research/out/signals_parity of victus-indicator-strategy (part signals-parity of
//   bitunix_research.yml): state/<file>.gz, candles/<SYM>_<res>.json.gz, products.json, meta.json ({end}).
// nse: the sync repo's nse-candles branch (tools/nse-candles.mjs's files). config: the scanner's config.py.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const gz = f => zlib.gunzipSync(fs.readFileSync(f)).toString('utf8');

export async function openSnapshot({ data, nse, config, from, dcx }) {
  const meta = JSON.parse(fs.readFileSync(path.join(data, 'meta.json'), 'utf8'));
  const stateFiles = {};
  fs.readdirSync(path.join(data, 'state')).forEach(f => { stateFiles[f.replace(/\.gz$/, '')] = gz(path.join(data, 'state', f)); });
  const candles = {};
  fs.readdirSync(path.join(data, 'candles')).forEach(f => { candles[f.replace(/\.json\.gz$/, '')] = JSON.parse(gz(path.join(data, 'candles', f))); });
  const products = fs.readFileSync(path.join(data, 'products.json'), 'utf8');
  const configPy = config ? fs.readFileSync(config, 'utf8') : '';
  const nseBlobs = {};
  if (nse) fs.readdirSync(nse).filter(f => /\.(a|b)\.json$|^index\.json$/.test(f)).forEach(f => {
    const text = fs.readFileSync(path.join(nse, f), 'utf8');
    nseBlobs[crypto.createHash('sha1').update(text).digest('hex')] = { path: f, text };
  });
  // dcx: also the sync repo's dcx-candles branch (tools/dcx-candles.mjs's files), built from the
  // snapshot's own 15m / 1d candles, so the page reads its crypto candles there instead of Delta.
  const dcxBlobs = {};
  if (dcx) {
    const add = (p, o) => { const text = JSON.stringify(o); dcxBlobs[crypto.createHash('sha1').update(text).digest('hex')] = { path: p, text }; };
    const coins = {};
    Object.keys(candles).forEach(k => {
      const [sym, res] = k.split('_'), b = sym.replace(/USD$/, '');
      if (res === '15m') {
        const rows = candles[k].filter(r => r[0] + 900 <= meta.end).map(r => r.slice(0, 5)), months = {};
        if (!rows.length) return;
        rows.forEach(r => { const m = new Date(r[0] * 1000).toISOString().slice(0, 7); (months[m] = months[m] || []).push(r); });
        Object.keys(months).forEach(m => add(b + '.15m.' + m + '.json', { v: 1, sym: b, res: '15m', s: months[m] }));
        coins[b] = Object.assign(coins[b] || {}, { pair: 'B-' + b + '_USDT', first: rows[0][0], last: rows[rows.length - 1][0] });
      }
      if (res === '1d') {
        const rows = candles[k].filter(r => r[0] + 86400 <= meta.end).map(r => r.slice(0, 5));
        if (rows.length) add(b + '.1d.json', { v: 1, sym: b, res: '1d', s: rows });
      }
    });
    add('index.json', { v: 1, builtAt: new Date(meta.end * 1000).toISOString(), coins });
  }
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, req.url.split('?')[0] === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  let reads = 0;
  const json = (r, body) => r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body });
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) {
      const f = u.split('/').pop().split('?')[0];
      return f in stateFiles ? r.fulfill({ status: 200, contentType: 'text/plain', body: stateFiles[f] }) : r.fulfill({ status: 404, body: '' });
    }
    if (u.includes('/victus-indicator-strategy/main/config.py')) return configPy ? r.fulfill({ status: 200, contentType: 'text/plain', body: configPy }) : r.fulfill({ status: 404, body: '' });
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/trees/nse-candles')) { reads++; return json(r, JSON.stringify({ tree: Object.keys(nseBlobs).map(sha => ({ path: nseBlobs[sha].path, type: 'blob', sha })) })); }
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/trees/dcx-candles')) {
      reads++;
      return dcx ? json(r, JSON.stringify({ tree: Object.keys(dcxBlobs).map(sha => ({ path: dcxBlobs[sha].path, type: 'blob', sha })) })) : r.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' });
    }
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/blobs/')) {
      const b = nseBlobs[u.split('/').pop()] || dcxBlobs[u.split('/').pop()];
      reads++;
      return r.fulfill({ status: b ? 200 : 404, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' }, body: b ? b.text : '{}' });
    }
    if (u.startsWith('https://api.india.delta.exchange/v2/products')) return json(r, products);
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end');
      const ser = candles[q.get('symbol') + '_' + q.get('resolution')];
      reads++;
      const rows = (ser || []).filter(x => x[0] >= a && x[0] <= b && x[0] <= meta.end);
      return json(r, JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }));
    }
    return r.abort();
  });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  await page.clock.install({ time: new Date(meta.end * 1000) });
  await page.clock.resume();
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined', null, { timeout: 60000 });
  await page.evaluate(async () => {
    await signalsReady; while (sigAutoBusy) await new Promise(r => setTimeout(r, 100));
    state.ui.sigMkt = 'all';
    state.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
    oldFailAt = Infinity; // the older histories do not follow by themselves here (oldKick): only from, below, adds one
    await autoRefreshAlerts(true); switchTab('signals');
  });
  // from (YYYY-MM-DD, before 1 Jun 2026): also the 1 Jan 2025 history, as Load scanner alerts with that range does.
  if (from) await page.evaluate(async from => {
    const keys = ['fin', 'pen', 'ft', 'ftr', 'flv', 'zr4h', 'zrHtf', 'zrHtfRes', 'zrMeta', 'ftrRec', 'ftrRes', 'ftrMeta', 'ftr25Rec', 'ftr25Res', 'c4'];
    const name = { fin: 'finalized', pen: 'pending', ft: 'fibtl', ftr: 'fibtlRes', flv: 'fibLv', c4: 'cryptoLive4h' };
    const got = {};
    await Promise.all(keys.map(async k => { try { const r = await fetch(SCANNER_BASE + SCANNER_FILES[name[k] || k]); got[k] = r.ok ? await r.text() : ''; } catch (e) { got[k] = ''; } }));
    const plan = buildScannerPlan(got, from, r => !/^NSE$/i.test(r.market), true, false);
    applyScannerPlan(plan); save(); renderAll();
  }, from);
  const busy = () => page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0 || (typeof nseBusy !== 'undefined' && nseBusy) || mktLoading || mvLoading || demoLiveBusy);
  // Until the tab's own reads settle and a redraw asks for nothing more.
  const settle = async () => {
    for (let i = 0, quiet = 0; i < 4000; i++) {
      await page.waitForTimeout(150);
      if (await busy()) { quiet = 0; continue; }
      if (++quiet < 2) continue;
      const r0 = reads;
      await page.evaluate(() => renderSignalsTable());
      await page.waitForTimeout(250);
      if (reads === r0 && !(await busy())) break;
      quiet = 0;
    }
  };
  return { page, meta, errs, settle, busy, reads: () => reads, close: async () => { await browser.close(); server.close(); } };
}
