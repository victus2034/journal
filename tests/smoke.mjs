// Opens index.html in headless Chromium and fails on any script error.
// Runs twice: with an empty browser, and with a small made-up journal so the
// charts, tables and stats actually render. Every tab is opened on desktop
// and phone widths. Outside requests (CDN, GitHub, Delta) are blocked, so the
// check never depends on the network. One more pass fills storage to 86%
// and expects the storage warning. The last pass uploads a made-up CoinDCX
// trade report (.xlsx, then the same as .csv), checks every number it shows
// against the report, in Analysis and on the Dashboard, and switches brokers.
// The goal planner turns a target, days and trades a day into per-day and per-trade amounts.
// Then the CoinDCX import GitHub runs reads a fake CoinDCX (which checks every
// call is signed as CoinDCX documents) into a fake GitHub's journal.json; the
// journal syncs it, and trades the report already has must count only once.
// Last, the journal loads the scanner's alerts by itself and a fresh trade matches one.
// Delta and Gemini keys travel locked in journal.json between several devices, and a
// setup link / code / QR connects a new one (the QR is read back with jsQR).
// Phone alerts: the imports push to a fake ntfy once they saved, and the Settings card syncs the picks.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import crypto from 'node:crypto';
import os from 'node:os';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { EXPECTED, REPORT_ROWS, backtestXlsx, backtestCsv } from './backtest-fixture.mjs';
import { createRequire } from 'node:module';
const jsQR = createRequire(import.meta.url)('jsqr');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TABS = ['dashboard', 'signals', 'analysis', 'calculator', 'data'];

function fixture() {
  // Trading days on this machine's clock: the journal's day rolls over at 05:30.
  const day = n => { const d = new Date(Date.now() - 5.5 * 3600e3); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const now = new Date().toISOString();
  const accounts = [
    { id: 'acc_nse', name: 'Test NSE', market: 'nse', currency: 'INR', startBalance: 100000, maxRiskPct: 1, dailyLossLimit: 2, maxTradesPerDay: 5, defaultLeverage: 5, updatedAt: now },
    { id: 'acc_cry', name: 'Test Crypto', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now },
  ];
  const trades = [];
  for (let i = 0; i < 16; i++) {
    const crypto = i % 2 === 1, long = i % 3 !== 0, win = i % 4 !== 0;
    const entry = crypto ? 100 : 2000, stop = long ? entry * 0.99 : entry * 1.01;
    const move = (win ? 1.5 : -1) * Math.abs(entry - stop);
    const exit = long ? entry + move : entry - move, qty = crypto ? 2 : 10;
    const pnl = (long ? exit - entry : entry - exit) * qty, risk = Math.abs(entry - stop) * qty;
    trades.push({
      id: 'tr' + i, accountId: crypto ? 'acc_cry' : 'acc_nse', date: day(i), exitDate: day(i),
      time: '10:' + String(10 + i).padStart(2, '0'), exitTime: '11:00',
      symbol: crypto ? 'BTCUSD' : 'RELIANCE', direction: long ? 'long' : 'short',
      entry, exit, stop, qty, fees: 0.1, leverage: crypto ? 10 : 5, setup: i % 2 ? 'Breakout' : 'Pullback',
      rules: [true, false, true, false, true], notes: 'smoke test', updatedAt: now,
      playRules: i % 2 ? { 'Volume spike': true, 'Above VWAP': i % 3 !== 0 } : undefined,
      pnl, risk, r: pnl / risk,
    });
  }
  const goals = [{ id: 'g1', title: 'Test goal', target: 20, metric: 'net_pnl', targets: { net_pnl: 20 }, period: 'month', accountId: 'all', days: 'weekdays', updatedAt: now }];
  const playbook = [{ id: 'pb1', name: 'Breakout', rules: ['Volume spike', 'Above VWAP'], updatedAt: now }];
  // The Signals tests play symbols the scanner has since dropped (MAGIC, MRVL, RLC...) and made-up ones: a scanner
  // list of "*" keeps them all. droppedCoinsRun covers the real list (alerts on other symbols are deleted).
  return { version: 1, savedAt: now, accounts, trades, signals: [], goals, playbook, aliases: [], tombstones: [], reviews: [], reviewsAt: [], ui: { sigLive: { list: ['*'], at: 0 } } };
}

const server = http.createServer((req, res) => {
  const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]) === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const failures = [];
// Every test context counts as the owner's device (the page keeps scanner data from strangers, see lockedRun).
const newCtxRaw = browser.newContext.bind(browser);
browser.newContext = async o => { const c = await newCtxRaw(o); await c.addInitScript(() => { window.__scannerOpen = true; window.__sigAllRows = true; }); return c; };

// A stranger (no sync token, no trades) must load nothing of the scanner and see Signals locked.
async function lockedRun() {
  const ctx = await newCtxRaw({ viewport: { width: 1366, height: 900 } });
  let scanner = 0;
  await ctx.route(url => !url.href.startsWith(base), r => { if (/githubusercontent|api\.github/.test(r.request().url())) scanner++; r.abort(); });
  await ctx.addInitScript(() => { try { localStorage.setItem('tapeAndTarget.signals', JSON.stringify([{ id: 'old1', date: '2026-12-01', symbol: 'BTC', side: 'long', entry: 1, stop: 0.9, timeframe: '1D', channel: 'CRYPTO 1D', market: 'crypto' }])); } catch (e) {} });
  const page = await ctx.newPage();
  const errs = [];
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(500);
  const left = await page.evaluate(() => ({ n: state.signals.length, ls: localStorage.getItem('tapeAndTarget.signals') }));
  if (left.n || left.ls) errs.push('alerts left from an earlier visit were not wiped: ' + JSON.stringify(left));
  const got = await page.evaluate(async () => {
    switchTab('signals'); await autoRefreshAlerts(true); openScannerImport();
    return { locked: scannerLocked(), sigs: state.signals.length, note: !document.getElementById('sigLockedNote').classList.contains('hidden') };
  });
  await page.waitForTimeout(500);
  if (scanner) errs.push('stranger fetched scanner data ' + scanner + ' times');
  if (!got.locked || got.sigs || !got.note) errs.push('stranger not locked: ' + JSON.stringify(got));
  const open = await page.evaluate(() => { state.sync = { token: 'x', repo: 'a/b', branch: 'main', auto: false }; return scannerLocked(); });
  if (open) errs.push('sync token does not unlock');
  console.log(errs.length ? 'FAIL stranger sees nothing until sync or a trade' : 'ok   stranger sees nothing until sync or a trade (locked, 0 scanner reads)');
  errs.forEach(e => console.log('     ' + e)); if (errs.length) failures.push('locked');
  await ctx.close();
}

async function run(label, viewport, seed, filler = 0) {
  const ctx = await browser.newContext({ viewport });
  if (filler) await ctx.addInitScript(n => { try { localStorage.setItem('tapeAndTarget.test-filler', 'x'.repeat(n)); } catch (e) {} }, filler);
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  if (seed) await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.dismiss());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(500);
  for (const tab of TABS) {
    try { await page.evaluate(t => switchTab(t), tab); }
    catch (e) { errs.push('opening tab "' + tab + '" threw: ' + e.message.split('\n').slice(0, 3).join(' | ')); continue; }
    await page.waitForTimeout(300);
    const shown = await page.evaluate(t => { const v = document.getElementById('view-' + t); return !!v && !v.classList.contains('hidden') && v.offsetHeight > 0; }, tab);
    if (!shown) errs.push('tab "' + tab + '" did not show');
  }
  // Phones: the bottom bar is tabs only; logging a trade lives in Settings.
  if (viewport.width < 768) {
    const nav = await page.evaluate(() => ({ shown: getComputedStyle(document.getElementById('mobileNav')).display !== 'none', add: !!document.querySelector('#mobileNav [onclick*="openTrade"]') }));
    if (!nav.shown || nav.add) errs.push('mobile bar should show without a log-trade button: ' + JSON.stringify(nav));
    try {
      // A day past its loss limit asks first (dismissed here), so no form is right then.
      const limHit = await page.evaluate(() => { switchTab('data'); return dailyLimitState(viewCur()).hit; });
      await page.locator('#view-data button:has-text("Log trade")').click({ timeout: 2000 });
      await page.waitForTimeout(200);
      const form = await page.evaluate(() => ({ open: !document.getElementById('modalSheet').classList.contains('hidden'), title: document.getElementById('modalSheetTitle').textContent }));
      if (limHit ? form.open : (!form.open || form.title !== 'Log Trade to Journal')) errs.push('Settings Log trade did not open the trade form: ' + JSON.stringify(form));
      await page.keyboard.press('Escape');
    } catch (e) { errs.push('Settings Log trade: ' + e.message.split('\n')[0]); }
  }
  const warned = await page.evaluate(() => { const w = document.getElementById('storageWarn'); return !!w && !w.classList.contains('hidden'); });
  if (warned !== !!filler) errs.push(filler ? 'storage warning did not show with storage nearly full' : 'storage warning showed with storage nearly empty');
  if (seed) {
    const kept = await page.evaluate(() => (state.trades || []).length);
    if (kept !== seed.trades.length) errs.push('expected ' + seed.trades.length + ' trades after load, found ' + kept);
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Rupees and dollars: one switch shows every book in either currency, each
// converted at its own rate. The expected figures are worked out here from the
// fixture, apart from the app's own sums.
async function currencyRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  const inr = v => (v < 0 ? '-' : '') + '₹' + Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const usd = v => (v < 0 ? '-' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  // The app's P&L: price move times size, less fees.
  const pnlOf = t => (t.direction === 'long' ? t.exit - t.entry : t.entry - t.exit) * t.qty - (t.fees || 0);
  const net = id => seed.trades.filter(t => t.accountId === id).reduce((s, t) => s + pnlOf(t), 0);
  const nseNet = net('acc_nse'), cryNet = net('acc_cry');
  const nseBal = 100000 + nseNet, cryBal = 100 + cryNet;
  try {
    const look = () => page.evaluate(() => {
      const s = computeStats(statScoped());
      return { n: s.n, net: s.net, cur: viewCur(), bal: document.getElementById('topBalVal').innerText,
        sw: [...document.querySelectorAll('#allCurSwitch button')].map(b => b.innerText + (b.className.includes('amber') ? '*' : '')).join(','),
        ledger: document.getElementById('tradeLedgerTableBody').innerText, maxLoss: document.getElementById('riskDailyMaxLoss').innerText };
    });
    // A dollar book on its own, before the switch is used: its own currency.
    await page.evaluate(() => { delete state.ui.allCur; state.ui.account = 'acc_cry'; renderAll(); });
    let v = await look();
    check(v.cur === 'USD' && v.sw === '₹ INR,$ USD*' && v.n === 8 && near(v.net, cryNet) && v.bal === usd(cryBal), 'Test Crypto in its own dollars: ' + JSON.stringify(v));
    // The switch on a single book turns it into rupees at ₹85.
    await page.click('#allCurSwitch button[data-cur="INR"]');
    v = await look();
    check(v.cur === 'INR' && v.sw === '₹ INR*,$ USD' && v.n === 8 && near(v.net, cryNet * 85) && v.bal === inr(cryBal * 85), 'Test Crypto in rupees: ' + JSON.stringify(v));
    check(v.ledger.includes('₹') && !v.ledger.includes('$'), 'ledger not in rupees: ' + v.ledger.slice(0, 200));
    check(v.maxLoss === inr(2.5 * 85), 'daily loss limit in rupees: ' + v.maxLoss);
    // All books together, either way.
    await page.evaluate(() => { state.ui.account = 'all'; renderAll(); });
    v = await look();
    check(v.n === 16 && near(v.net, nseNet + cryNet * 85) && v.bal === inr(nseBal + cryBal * 85), 'All in rupees: ' + JSON.stringify(v));
    check(v.maxLoss === inr(2 + 2.5 * 85), 'All: daily loss limits added up: ' + v.maxLoss);
    await page.click('#allCurSwitch button[data-cur="USD"]');
    v = await look();
    check(v.n === 16 && near(v.net, nseNet / 85 + cryNet) && v.bal === usd(nseBal / 85 + cryBal), 'All in dollars: ' + JSON.stringify(v));
    // Today's NSE loss breaks that book's own ₹2 limit; the message is in dollars.
    const today = await page.evaluate(() => todayDay());
    const todayNse = seed.trades.filter(t => t.accountId === 'acc_nse' && t.date === today).reduce((s, t) => s + pnlOf(t), 0);
    const lim = await page.evaluate(() => dailyLimitState('USD'));
    check(todayNse < -2 && lim.hit && lim.msg.includes(usd(todayNse / 85)) && lim.msg.includes('Test NSE'), 'daily limit message: ' + JSON.stringify(lim) + ' today ' + todayNse);
    // Converting changes money only: sizes, risk % and mistakes are the same.
    const same = await page.evaluate(() => {
      const key = rows => rows.map(x => [x.t.id, x.xBal, x.riskPct, x.lossPct, x.r, x.flags.join('+')].join('|')).sort().join('\n');
      const native = key(analyzeTrades(allTrades()));
      return ['INR', 'USD'].every(c => { state.ui.allCur = c; return key(analyzeTrades(statScoped())) === native; });
    });
    check(same, 'analysis flags or sizes changed with the currency');
    // A dollar day is held to its own $2.50 limit in either currency: a $1 loss is
    // not a breach when shown as ₹85, a $3 loss is.
    const breach = await page.evaluate(() => {
      const d = iso(new Date()), t0 = state.trades.length;
      const add = (id, exit) => state.trades.push({ id, accountId: 'acc_cry', date: d, exitDate: d, time: '23:58', exitTime: '23:59', symbol: 'ETHUSD', direction: 'long', entry: 100, exit, stop: 0, qty: 1, fees: 0, rules: [] });
      const day = () => tradingDays(statScoped()).find(x => x.accountId === 'acc_cry' && x.date === d);
      const r = {};
      add('lossA', 99); state.ui.allCur = 'INR'; r.small = day().breached;
      add('lossB', 97); r.big = day().breached; state.ui.allCur = 'USD'; r.bigUsd = day().breached;
      state.trades.length = t0;
      return r;
    });
    check(breach.small === false && breach.big === true && breach.bigUsd === true, 'daily limit breach in another currency: ' + JSON.stringify(breach));
    await page.evaluate(() => { state.ui.allCur = 'INR'; renderAll(); switchTab('analysis'); });
    const an = await page.evaluate(() => ({ body: document.getElementById('anBody').innerText, brokers: [...document.querySelectorAll('#anBrokers tbody tr')].map(r => r.innerText.replace(/\s+/g, ' ').trim()) }));
    check(an.body.includes('₹') && !an.body.includes('$'), 'Analysis trade list not in rupees: ' + an.body.slice(0, 200));
    check(an.brokers.some(l => l.startsWith('Test Crypto USD @ ₹85 ' + (cryNet >= 0 ? '+' : '') + inr(cryNet * 85))), 'results by broker in rupees: ' + an.brokers.join(' | '));
    // The inspector shows the rupee figure and the book's own dollars.
    const insp = await page.evaluate(() => { const t = statScoped().find(x => x.id === 'tr1'); openInspector(t); return { pnl: document.getElementById('inspPnl').innerText, fees: document.getElementById('inspFees').innerText }; });
    const p1 = pnlOf(seed.trades.find(t => t.id === 'tr1')), sg = p1 >= 0 ? '+' : '';
    check(insp.pnl === sg + inr(p1 * 85) + ' (' + sg + usd(p1) + ')' && insp.fees === inr(0.1 * 85) + ' (' + usd(0.1) + ')', 'inspector: ' + JSON.stringify(insp) + ' expected ' + p1);
    await page.evaluate(() => closeInspector());
    // A book's rate is changed in its editor and used everywhere.
    await page.evaluate(() => { switchTab('data'); openBookEditor('acc_cry'); });
    check(await page.inputValue('#bkFx') === '85', 'rate field: ' + await page.inputValue('#bkFx'));
    await page.fill('#bkFx', '0');
    await page.click('#modalSheetSaveBtn');
    check(await page.evaluate(() => acct('acc_cry').fxRate === undefined && !document.getElementById('modalSheet').classList.contains('hidden')), 'a rate of 0 was accepted');
    await page.fill('#bkFx', '90');
    await page.click('#modalSheetSaveBtn');
    await page.waitForTimeout(100);
    v = await look();
    check(await page.evaluate(() => acct('acc_cry').fxRate) === 90 && near(v.net, nseNet + cryNet * 90) && v.bal === inr(nseBal + cryBal * 90), 'after rate 90: ' + JSON.stringify(v));
    check((await page.innerText('#booksList')).includes('Rate ₹90/$'), 'Books list does not show the rate');
    // Goals: an older all-books goal reads as rupees; a book's goal is in its currency.
    const goals = await page.evaluate(() => {
      state.goals.push({ id: 'g2', title: 'Crypto goal', target: 10, metric: 'net_pnl', targets: { net_pnl: 10, win_rate: 50 }, period: 'month', accountId: 'acc_cry' });
      const t = cur => { state.ui.allCur = cur; return state.goals.map(g => goalFocused(g).target); };
      const r = { inr: t('INR'), usd: t('USD'), win: goalTargetIn(state.goals[1], 'win_rate', 'INR') };
      state.ui.allCur = 'USD'; openGoal('new'); document.getElementById('gTitle').value = 'New dollar goal';
      return r;
    });
    await page.click('#modalSheetSaveBtn');
    check(near(goals.inr[0], 20) && near(goals.usd[0], 20 / 85) && near(goals.inr[1], 900) && near(goals.usd[1], 10) && goals.win === 50, 'goal targets: ' + JSON.stringify(goals));
    check(await page.evaluate(() => (state.goals.find(g => g.title === 'New dollar goal') || {}).cur) === 'USD', 'a new all-books goal did not keep its currency');
    // A % of capital goal is the same % in ₹ and $ (each book at its own rate), not one figure moved at ₹85.
    const pctGoal = await page.evaluate(() => {
      const g = { id: 'gp', title: 'Pct goal', metric: 'net_pnl', targets: { net_pnl: 1 }, pnlPct: 10, period: 'month', accountId: 'all', cur: 'INR' };
      return { inr: goalTargetIn(g, 'net_pnl', 'INR'), usd: goalTargetIn(g, 'net_pnl', 'USD'), capInr: goalStartCapital(g, 'INR'), capUsd: goalStartCapital(g, 'USD') };
    });
    check(pctGoal.capInr > 0 && Math.abs(pctGoal.inr - pctGoal.capInr / 10) <= 0.01 && Math.abs(pctGoal.usd - pctGoal.capUsd / 10) <= 0.01, '% of capital goal: ' + JSON.stringify(pctGoal));
    // Today card on All accounts: max risk is every book's, the same in ₹ and $.
    const riskMax = await page.evaluate(() => {
      const prev = [state.ui.account, state.ui.allCur]; state.ui.account = 'all';
      const read = cur => { state.ui.allCur = cur; updateRiskStatusStrip(cur); return document.getElementById('riskPctUsed').innerText; };
      const r = { inr: read('INR'), usd: read('USD') };
      state.ui.account = prev[0]; state.ui.allCur = prev[1];
      return r;
    });
    check(riskMax.inr.includes('1–1.5% max') && riskMax.usd.includes('1–1.5% max'), 'max risk on All accounts: ' + JSON.stringify(riskMax));
    // Editing the older goal while dollars are on screen keeps it in rupees.
    const label = await page.evaluate(() => { state.ui.allCur = 'USD'; openGoal('g1'); return document.getElementById('gk_net_pnl').parentElement.innerText; });
    await page.click('#modalSheetSaveBtn');
    const g1 = await page.evaluate(() => { const g = state.goals.find(x => x.id === 'g1'); return { cur: g.cur, t: g.targets.net_pnl }; });
    check(label.includes('₹ to earn') && g1.cur === 'INR' && g1.t === 20, 'editing an older goal in dollars: ' + JSON.stringify(g1) + ' ' + label);
    // Rates and goal currencies survive a sync clean-up; bad ones don't.
    const kept = await page.evaluate(() => {
      const s = sanitizeState(JSON.parse(JSON.stringify(state)));
      const bad = cleanAccount({ id: 'x', name: 'X', currency: 'USD', fxRate: -5 });
      return { rate: s.accounts.find(a => a.id === 'acc_cry').fxRate, cur: (s.goals.find(g => g.title === 'New dollar goal') || {}).cur, bad: 'fxRate' in bad };
    });
    check(kept.rate === 90 && kept.cur === 'USD' && !kept.bad, 'sanitize: ' + JSON.stringify(kept));
    // Goals planned for next week / next month wait for their window, then run like any other.
    for (const [pick, period] of [['next_week', 'week'], ['next_month', 'month']]) {
      await page.evaluate(p => { openGoal('new'); document.getElementById('gTitle').value = 'Plan ' + p; document.getElementById('gPeriod').value = p; }, pick);
      await page.click('#modalSheetSaveBtn');
      const ahead = await page.evaluate(([p, per]) => {
        const g = state.goals.find(x => x.title === 'Plan ' + p), d = parseDay(todayDay()); // the trading day, which starts at 05:30
        const want = per === 'week' ? iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) + 7)) : iso(new Date(d.getFullYear(), d.getMonth() + 1, 1));
        state.ui.goalIdx = state.goals.indexOf(g); updateGoalDisplays();
        openGoal(g.id); const sel = document.getElementById('gPeriod').value; closeModalSheet();
        const past = Object.assign({}, g, { startsOn: '2000-01-03' });
        return { period: g.period, startsOn: g.startsOn, want, start: iso(goalWindowStart(g)), end: iso(goalPeriodEnd(g)), n: goalProgress(g).n,
          days: goalDaysLeft(g), up: goalUpcoming(g), title: document.getElementById('goalTitle').innerText, sel,
          pastStart: iso(goalWindowStart(past)), nowStart: iso(goalWindowStart(per)), kept: (sanitizeState(JSON.parse(JSON.stringify(state))).goals.find(x => x.id === g.id) || {}).startsOn };
      }, [pick, period]);
      const endOk = period === 'week' ? ahead.end > ahead.start && (Date.parse(ahead.end) - Date.parse(ahead.start)) === 6 * 864e5 : ahead.end.slice(0, 7) === ahead.start.slice(0, 7);
      check(ahead.period === period && ahead.startsOn === ahead.want && ahead.start === ahead.want && endOk && ahead.n === 0 && ahead.up && ahead.days >= 5 && ahead.title.includes('starts') && ahead.sel === pick && ahead.pastStart === ahead.nowStart && ahead.kept === ahead.want, pick + ' goal: ' + JSON.stringify(ahead));
    }
    check(!('startsOn' in await page.evaluate(() => cleanGoal({ id: 'z', period: 'year', startsOn: '2099-01-01' }))) && !('startsOn' in await page.evaluate(() => cleanGoal({ id: 'z', period: 'week', startsOn: 'soon' }))), 'a bad start date survived the clean-up');
    // Every tab, every book, both currencies: no errors and no NaN on screen.
    for (const cur of ['INR', 'USD']) for (const acc of ['all', 'acc_nse', 'acc_cry']) for (const tab of TABS) {
      const bad = await page.evaluate(([c, a, t]) => { state.ui.allCur = c; state.ui.account = a; switchTab(t); renderAll(); const m = document.getElementById('view-' + t).innerText.match(/.{0,40}(NaN|undefined|Infinity%).{0,40}/); return m ? m[0] : ''; }, [cur, acc, tab]);
      check(!bad, `${cur} ${acc} ${tab} shows: ${bad}`);
    }
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'rupees and dollars: one switch for every book and tab';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Goal profit as a % of capital: typed in the goal editor, worked out from the
// balance each window opens with, shown on the card, kept through sync.
async function goalPctRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(() => { state.ui.allCur = 'INR'; state.ui.account = 'acc_nse'; switchTab('dashboard'); renderAll(); openGoal('new'); document.getElementById('gTitle').value = 'Grow 10%'; });
    await page.selectOption('#gAccount', 'acc_nse');
    await page.selectOption('#gPeriod', 'week');
    await page.selectOption('#gu_net_pnl', 'pct');
    await page.fill('#gv_net_pnl', '10');
    const hint = await page.innerText('#gPctHint');
    const [B, want] = await page.evaluate(() => { const b = balanceAtStart(acct('acc_nse'), iso(goalWindowStart('week'))); return [b, money(b * 0.1, 'INR')]; });
    check(B > 0 && hint.includes('10% of') && hint.includes('= ' + want), 'editor hint: ' + hint + ' want ' + want);
    await page.click('#modalSheetSaveBtn');
    const r = await page.evaluate(() => {
      const g = state.goals.find(x => x.title === 'Grow 10%');
      state.ui.goalIdx = state.goals.indexOf(g); updateGoalDisplays();
      const t1 = goalTargets(g).net_pnl;
      acct('acc_nse').startBalance = (acct('acc_nse').startBalance || 0) + 1000; // more capital at the window's start
      const t2 = goalTargets(g).net_pnl;
      acct('acc_nse').startBalance -= 1000;
      const back = sanitizeState(JSON.parse(JSON.stringify(state))).goals.find(x => x.id === g.id);
      return { pct: g.pnlPct, t1, t2, card: document.getElementById('goalTarget').innerText, kept: back.pnlPct, plain: cleanGoal({ id: 'z', pnlPct: 5, targets: { win_rate: 50 } }).pnlPct };
    });
    check(r.pct === 10 && Math.abs(r.t1 - B * 0.1) < 0.01 && Math.abs(r.t2 - r.t1 - 100) < 0.01, '% target: ' + JSON.stringify(r) + ' B=' + B);
    check(r.card.includes('10% of capital') && r.kept === 10 && r.plain === undefined, 'card / sync: ' + JSON.stringify(r));
    // Reopening shows the %; switching back to ₹ turns it into the amount.
    const re = await page.evaluate(() => { openGoal(state.goals.find(x => x.title === 'Grow 10%').id); return { u: document.getElementById('gu_net_pnl').value, v: document.getElementById('gv_net_pnl').value }; });
    await page.selectOption('#gu_net_pnl', 'amt');
    const amt = parseFloat(await page.inputValue('#gv_net_pnl'));
    await page.click('#modalSheetSaveBtn');
    const off = await page.evaluate(() => { const g = state.goals.find(x => x.title === 'Grow 10%'); return { pct: g.pnlPct, t: goalTargets(g).net_pnl }; });
    check(re.u === 'pct' && re.v === '10' && Math.abs(amt - B * 0.1) < 0.01 && off.pct === undefined && Math.abs(off.t - amt) < 0.01, 'back to amount: ' + JSON.stringify({ re, amt, off }));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'goal profit as a % of capital';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Broker report upload: preview, import, grouping into trades, stats, the
// broker's own book (Analysis and Dashboard), the duplicate checks, sync merge
// and removal. Journal trades must stay exactly as they were.
async function backtestRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const upload = async (name, mimeType, buffer) => {
    await page.setInputFiles('#btFileInput', { name, mimeType, buffer });
    await page.waitForSelector('#modalSheet:not(.hidden)', { timeout: 5000 });
    return { text: await page.innerText('#modalSheetBody'), button: await page.innerText('#modalSheetSaveBtn'), disabled: await page.isDisabled('#modalSheetSaveBtn') };
  };
  const BOOK = 'rep-coindcx-inr';
  try {
    const view = () => page.evaluate(() => {
      const on = id => { const el = document.getElementById(id); return !!el && !el.classList.contains('hidden') && el.offsetHeight > 0; };
      const rb = anReportBook();
      return { analysis: on('view-analysis'), report: on('anReport'), live: on('anLive'), empty: on('btEmpty'), broker: rb ? rb.reportBroker : '', account: state.ui.account,
        bar: [...document.querySelectorAll('#anBrokerBar [data-anbroker]')].map(b => b.innerText), on: (document.querySelector('#anBrokerBar .text-amber-400') || {}).innerText,
        lines: [...document.querySelectorAll('#anBrokers tbody tr')].map(r => r.innerText.replace(/\s+/g, ' ').trim()) };
    });
    await page.evaluate(() => switchTab('analysis'));
    let v = await view();
    check(v.live && !v.report && v.bar.join(',') === 'All books,Test NSE,Test Crypto', 'Analysis before any upload: ' + JSON.stringify(v));
    check(v.lines.length === 2 && v.lines[0].startsWith('Test NSE') && v.lines[1].startsWith('Test Crypto'), 'results by broker before upload: ' + v.lines.join(' | '));
    const before = await page.evaluate(() => ({ nse: computeStats(bookTrades('acc_nse')), usd: computeStats(allTrades().filter(t => acct(t.accountId).currency === 'USD')) }));

    const xlsx = backtestXlsx();
    let pv = await upload('report.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx);
    check(pv.text.includes(`${EXPECTED.rows} (${EXPECTED.orders} orders, ${EXPECTED.funding} funding)`), 'preview row counts wrong: ' + pv.text.replace(/\n/g, ' | '));
    check(pv.text.includes('Futures Orders (INR-M)'), 'preview did not name the orders sheet');
    check(pv.text.includes('+₹' + EXPECTED.net.toFixed(2)), 'preview report total wrong');
    check(/Skipped\s+1: row \d+ \(no pair or symbol\)/.test(pv.text), 'Total line under the table was not reported as skipped');
    check(/✓ every row/.test(pv.text), 'net = gross + settlement - fees check did not pass');
    check(pv.button === `Import ${EXPECTED.rows} rows` && !pv.disabled, 'import button wrong: ' + pv.button);
    check(await page.inputValue('#btBrokerInput') === 'CoinDCX', 'broker not read from the report: ' + await page.inputValue('#btBrokerInput'));
    await page.click('#modalSheetSaveBtn');
    await page.waitForTimeout(300);
    v = await view();
    check(v.analysis && v.report && v.live && v.broker === 'CoinDCX' && v.account === BOOK && v.on === 'CoinDCX' && await page.evaluate(() => anCurSec()) === 'report', 'after import Analysis did not open on CoinDCX\'s report: ' + JSON.stringify(v));
    check(v.bar.join(',') === 'All books,Test NSE,Test Crypto,CoinDCX', 'broker switch: ' + v.bar.join(','));
    const dcx = v.lines.find(l => l.startsWith('CoinDCX')) || '';
    check(dcx.includes('+₹' + EXPECTED.closedNet.toFixed(2)) && dcx.includes(`${EXPECTED.closed.length} +1 open`) && dcx.includes(`${EXPECTED.wins}/${EXPECTED.losses}`) && dcx.includes('Uploaded report'), 'CoinDCX line in results by broker: ' + dcx);
    check((await page.textContent('#btTitle')).startsWith('CoinDCX'), 'report title does not name the broker');
    const book = await page.evaluate(id => state.accounts.find(a => a.id === id) || null, BOOK);
    check(book && book.reportBroker === 'CoinDCX' && book.currency === 'INR' && book.market === 'crypto' && book.startBalance === 0, 'CoinDCX book: ' + JSON.stringify(book));

    const got = await page.evaluate(() => {
      const bt = state.backtest, all = btTrades(bt.rows), s = btStats(all);
      return {
        live: state.trades.length, rows: bt.rows.length, files: bt.files,
        closed: s.closed.map(t => ({ sym: t.sym, start: t.start, end: t.end, legs: t.legs.length, net: t.net, funding: t.funding, fees: t.fees, held: t.held, carried: t.carried })),
        open: s.open.map(t => ({ sym: t.sym, start: t.start, legs: t.legs.length, net: t.net })),
        wins: s.wins, losses: s.losses, net: s.net, total: s.total, maxDD: s.maxDD, fees: s.fees, funding: s.funding,
        check: document.getElementById('btCheck').innerText,
      };
    });
    check(got.live === seed.trades.length, 'journal trades changed: ' + got.live + ' trades');
    check(got.rows === EXPECTED.rows, 'stored ' + got.rows + ' rows');
    check(got.files.length === 1 && got.files[0].checked && got.files[0].cur === 'INR' && got.files[0].broker === 'CoinDCX', 'file record wrong: ' + JSON.stringify(got.files));
    check(got.closed.length === EXPECTED.closed.length, 'closed trades: ' + got.closed.length);
    EXPECTED.closed.forEach((e, i) => {
      const t = got.closed[i] || {};
      Object.keys(e).forEach(k => check(typeof e[k] === 'number' ? near(t[k], e[k]) : t[k] === e[k], `closed trade ${i + 1} ${k}: ${t[k]}, expected ${e[k]}`));
    });
    check(got.open.length === 1 && Object.keys(EXPECTED.open[0]).every(k => typeof EXPECTED.open[0][k] === 'number' ? near(got.open[0][k], EXPECTED.open[0][k]) : got.open[0][k] === EXPECTED.open[0][k]), 'open trade wrong: ' + JSON.stringify(got.open));
    check(got.wins === EXPECTED.wins && got.losses === EXPECTED.losses, `won/lost ${got.wins}/${got.losses}`);
    check(near(got.net, EXPECTED.closedNet) && near(got.total, EXPECTED.net), `net ${got.net}, total ${got.total}`);
    check(near(got.maxDD, EXPECTED.maxDD) && near(got.fees, EXPECTED.fees) && near(got.funding, EXPECTED.fundingTotal), `drawdown ${got.maxDD}, fees ${got.fees}, funding ${got.funding}`);
    check(got.check.startsWith(`✓ All ${EXPECTED.rows} report rows are in 7 trades`), 'row check line: ' + got.check);

    // The Dashboard counts them: CoinDCX's book on its own, and All accounts in rupees.
    const dash = await page.evaluate(() => {
      state.ui.month = 'all'; switchTab('dashboard');
      const s = computeStats(statScoped());
      const rep = reportTrades();
      return { n: s.n, net: s.net, wins: s.wins, losses: s.losses, pnl: document.getElementById('activePnlDeltaText').innerText, count: document.getElementById('activeTradesCountBadge').innerText,
        bal: document.getElementById('topBalVal').innerText, header: document.getElementById('accountsBar').innerText.replace(/\s+/g, ' '),
        ledger: document.getElementById('tradeLedgerTableBody').innerText, bookNet: bookNet('rep-coindcx-inr'),
        dates: rep.map(t => t.date + ' ' + t.time), analyzed: analyzeTrades(allTrades()).some(x => x.t.rep),
        held: rep.map(t => heldMins(t)), slots: document.getElementById('timeOfDayContainer').textContent.replace(/\s+/g, ' ') };
    });
    check(dash.n === EXPECTED.closed.length && near(dash.net, EXPECTED.closedNet) && dash.wins === EXPECTED.wins && dash.losses === EXPECTED.losses, 'dashboard stats for CoinDCX: ' + JSON.stringify(dash));
    check(dash.pnl === '+₹' + EXPECTED.closedNet.toFixed(2) && dash.count === `${EXPECTED.closed.length} trades`, `dashboard headline: ${dash.pnl}, ${dash.count}`);
    check(dash.bal === '₹' + EXPECTED.closedNet.toFixed(2) && near(dash.bookNet, EXPECTED.closedNet), `CoinDCX balance: ${dash.bal}, book net ${dash.bookNet}`);
    check(dash.header.includes('CoinDCX report'), 'header has no CoinDCX book: ' + dash.header);
    check(/REPORT/.test(dash.ledger) && !/SHORT|BUY/.test(dash.ledger), 'ledger rows for report trades: ' + dash.ledger.replace(/\n/g, ' | '));
    check(JSON.stringify(dash.dates.slice().sort()) === JSON.stringify(EXPECTED.closed.map(e => e.end.slice(0, 16)).sort()), 'report trades not dated by their close: ' + dash.dates.join(', '));
    check(dash.analyzed, 'size and mistake analysis left out the report trades');
    check(JSON.stringify(dash.held.slice().sort()) === JSON.stringify(EXPECTED.closed.map(e => (Date.parse(e.end.replace(' ', 'T')) - Date.parse(e.start.replace(' ', 'T'))) / 60000).sort()), 'held time of report trades: ' + dash.held);
    check(/05:30 - 06:00.*1 trade/.test(dash.slots) && /10:00 - 10:30.*3 trades/.test(dash.slots), 'time of day should go by when report trades opened: ' + dash.slots.slice(0, 300));
    const csvOut = await page.evaluate(async () => { let blob = null; const keep = URL.createObjectURL; URL.createObjectURL = b => { blob = b; return 'blob:test'; }; try { exportTradesCsv(); } finally { URL.createObjectURL = keep; } return blob ? (await blob.text()).trim().split('\r\n').length - 1 : -1; });
    check(csvOut === seed.trades.length, 'CSV export should hold journal trades only: ' + csvOut + ' rows');
    check(await page.evaluate(id => sanitizeState(JSON.parse(JSON.stringify(Object.assign({}, state, { accounts: state.accounts.filter(a => !a.reportBroker) })))).accounts.some(a => a.id === id), BOOK), 'loading uploads saved without their book did not make it');
    const all = await page.evaluate(() => {
      const res = cur => { state.ui.account = 'all'; state.ui.allCur = cur; renderAll(); const s = computeStats(statScoped()); return { n: s.n, net: s.net, pnl: document.getElementById('activePnlDeltaText').innerText }; };
      const inr = res('INR'), usd = res('USD');
      return { inr, usd, sw: [...document.querySelectorAll('#allCurSwitch button')].map(b => b.innerText) };
    });
    // Every book counts in either currency: dollar books at ₹85, CoinDCX at ₹99.30.
    const allN = before.nse.n + before.usd.n + EXPECTED.closed.length;
    check(all.inr.n === allN && near(all.inr.net, before.nse.net + before.usd.net * 85 + EXPECTED.closedNet), `All accounts in INR: ${JSON.stringify(all.inr)}, NSE ${JSON.stringify(before.nse)}, USD ${JSON.stringify(before.usd)}`);
    check(all.usd.n === allN && near(all.usd.net, before.nse.net / 85 + before.usd.net + EXPECTED.closedNet / 99.3), 'All accounts in USD: ' + JSON.stringify(all.usd));
    const dcxUsd = await page.evaluate(id => { state.ui.allCur = 'USD'; state.ui.account = id; renderAll(); switchTab('analysis'); return document.getElementById('btStrip').innerText.replace(/\s+/g, ' '); }, BOOK);
    check(dcxUsd.includes('+$' + (EXPECTED.closedNet / 99.3).toFixed(2)), 'CoinDCX report in dollars: ' + dcxUsd.slice(0, 200));
    await page.evaluate(() => { state.ui.account = 'all'; renderAll(); switchTab('dashboard'); });
    check(all.sw.join(',') === '₹ INR,$ USD', 'currency switch: ' + all.sw.join(','));
    check(await page.evaluate(() => computeStats(bookTrades('acc_nse')).n) === before.nse.n, 'Test NSE book changed');
    check(!(await page.evaluate(() => { openTrade(); const o = [...document.querySelectorAll('#mAcc option')].map(x => x.innerText).join(','); closeModalSheet(); return o; })).includes('CoinDCX'), 'trade form offers the report book');

    // A ledger row opens the trade's report rows in Analysis.
    const opened = await page.evaluate(() => { const t = reportTrades().slice().sort(byWhen)[0]; openReportTrade(t); return { account: state.ui.account, sec: state.ui.anSec, open: btOpenTrade, rows: document.getElementById('btBody').innerText }; });
    check(opened.account === BOOK && opened.sec === 'trades' && opened.open && /report rows?/.test(opened.rows), 'opening a report trade from the ledger: ' + JSON.stringify(opened).slice(0, 300));

    // Files live in Settings → Connections: Analysis has no Files tab, the Data tab lists them.
    // A report book has one row of sections: its Report first, then the ones every book has.
    check(/^Report Overview Demo vs you Position size Trades Market days AI review( ?\d+)?$/.test((await page.innerText('#anSecBar')).replace(/\s+/g, ' ').trim()) && !(await page.$('[data-btsec]')), 'report book sections: ' + await page.innerText('#anSecBar'));
    const dataFiles = await page.evaluate(() => { switchTab('data'); return document.getElementById('btFiles').innerText; });
    check(/Delete CoinDCX's report data/.test(dataFiles) && /Remove/.test(dataFiles), 'Sync & Settings does not list the report files: ' + JSON.stringify(dataFiles.slice(0, 400)));
    await page.evaluate(() => switchTab('analysis'));
    for (const sec of ['report', 'overview', 'size', 'trades', 'market', 'ai']) {
      await page.evaluate(k => setAnSec(k), sec);
      check(await page.evaluate(k => { const el = document.querySelector('[data-ansec="' + k + '"]'); return !!el && !el.classList.contains('hidden') && el.offsetHeight > 0; }, sec), 'report book section "' + sec + '" did not show');
    }
    // The old section names still land in the right place.
    check(await page.evaluate(() => { setBtSec('overview'); const a = anCurSec(); setBtSec('checks'); const b = anCurSec(); return a + ',' + b; }) === 'report,overview', 'old report section names');
    await page.evaluate(() => setAnSec('trades'));
    check(await page.evaluate(() => !document.getElementById('btTradesWrap').classList.contains('hidden') && document.getElementById('anAllTrades').classList.contains('hidden')), 'report book Trades: its report table, not the journal list');
    await page.click('#btBody tr[data-bttrade]');
    check(/report rows?/.test(await page.innerText('#btBody')), 'clicking a trade did not list its report rows');
    // A report trade gets its own review from its row, kept apart from the report and synced.
    const btnId = await page.getAttribute('#btBody [data-repreview]', 'data-repreview');
    // Its Review button opens the same Trade Inspector a journal trade does; Edit Trade there opens the form.
    await page.click('#btBody [data-repreview]');
    const insp = await page.evaluate(() => ({ open: !document.getElementById('tradeInspectorDrawer').classList.contains('translate-x-full'), del: document.getElementById('inspDelBtn').innerText,
      rows: document.querySelectorAll('#inspChecklist button:not([data-setup]):not([data-inspby])').length, tags: document.querySelectorAll('#inspTagsMistake button').length, id: activeInspectTrade && activeInspectTrade.id }));
    check(insp.open && insp.del === 'Report rows' && insp.rows === 5 && insp.tags > 5 && insp.id === btnId, 'report trade inspector: ' + JSON.stringify(insp));
    await page.click('#inspChecklist button:not([data-setup]):not([data-inspby]):nth-of-type(2)'); // tap: Risk within limit on
    check(await page.evaluate(id => JSON.stringify(state.repReviews[id].rules), btnId) === '[false,true,false,false,false]', 'tapping a rule on a report trade did not save');
    await page.click('#inspChecklist button:not([data-setup]):not([data-inspby]):nth-of-type(2)'); // and off again
    await page.evaluate(() => editActiveTrade());
    await page.waitForSelector('#modalSheet:not(.hidden)');
    await page.check('#mRule0'); await page.check('#mRule2');
    await page.click('#modalSheetBody [data-tag="FOMO Entry"]'); await page.click('#modalSheetBody [data-tag="Trailed Stop Loss"]');
    await page.fill('#mNotes', 'chased it'); await page.click('#mConfRow [data-conf="4"]');
    await page.click('#modalSheetSaveBtn');
    const rv = await page.evaluate(id => {
      const t = reportTrades().find(x => x.id === id), sp = syncPayload(state), back = sanitizeState(JSON.parse(JSON.stringify(sp)));
      const merged = mergeState(JSON.parse(JSON.stringify(state)), { accounts: state.accounts, trades: [], repReviews: { [id]: Object.assign({}, sp.repReviews[id], { notes: 'older', updatedAt: '2000-01-01' }) } });
      return { rules: t && t.rules, mis: t && t.tagsMistakes, pos: t && t.tagsPositives, notes: t && t.notes, conf: t && t.confidence, btn: document.querySelector('#btBody [data-repreview="' + id + '"]').innerText,
        synced: !!(sp.repReviews && sp.repReviews[id]), back: (back.repReviews[id] || {}).notes, merged: merged.repReviews[id].notes, net: t && t.pnl };
    }, btnId);
    check(JSON.stringify(rv.rules) === '[true,false,true,false,false]' && rv.mis[0] === 'FOMO Entry' && rv.pos[0] === 'Trailed Stop Loss' && rv.notes === 'chased it' && rv.conf === 4
      && rv.btn.includes('2/5') && rv.synced && rv.back === 'chased it' && rv.merged === 'chased it', 'report trade review: ' + JSON.stringify(rv));
    await page.evaluate(() => { btPick('btPair', 'B-AAA_USDT'); });
    check((await page.evaluate(() => btShown.length)) === 2, 'pair filter did not narrow to 2 trades');
    await page.evaluate(() => { btPick('btPair', 'all'); });

    // A journal book's Analysis table has a Review button too, opening the inspector.
    const anRv = await page.evaluate(() => { state.ui.account = 'acc_cry'; state.ui.anPeriod = 'all'; switchTab('analysis'); renderAll(); const b = document.querySelector('#anBody [data-anreview]'); if (!b) return null; b.click();
      return { label: b.innerText, open: !document.getElementById('tradeInspectorDrawer').classList.contains('translate-x-full'), id: activeInspectTrade.id === b.getAttribute('data-anreview'), del: document.getElementById('inspDelBtn').innerText }; });
    check(anRv && anRv.open && anRv.id && anRv.del === 'Delete' && /Review|rules/.test(anRv.label), 'Analysis review button for a journal trade: ' + JSON.stringify(anRv));
    await page.evaluate(() => { closeInspector(); state.ui.account = 'rep-coindcx-inr'; renderAll(); });
    // A journal book from the same switch shows its own analysis; back to the report after.
    await page.evaluate(() => anBrokerPick('acct:acc_nse'));
    v = await view();
    check(v.live && !v.report && v.broker === '' && v.account === 'acc_nse' && v.on === 'Test NSE', 'picking a book: ' + JSON.stringify(v));
    // Results by broker sits in Overview; a click on CoinDCX opens its report.
    await page.evaluate(() => setAnSec('overview'));
    await page.click(`#anBrokers tbody tr[data-anbroker="acct:${BOOK}"]`);
    v = await view();
    check(v.report && v.live && v.broker === 'CoinDCX' && await page.evaluate(() => anCurSec()) === 'report', 'clicking CoinDCX in results by broker: ' + JSON.stringify(v));
    // The Analysis period narrows the report too (the made-up report is from early 2026).
    await page.evaluate(() => { state.ui.anPeriod = '7d'; renderAnalysis(); });
    v = await view();
    check((await page.evaluate(() => btShown.length)) === 0 && (v.lines.find(l => l.startsWith('CoinDCX')) || '').startsWith('CoinDCX INR @ ₹99.3 — 0'), 'period 7 days did not narrow the report: ' + v.lines.join(' | '));
    await page.evaluate(() => { state.ui.anPeriod = 'all'; renderAnalysis(); });

    pv = await upload('report.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx);
    check(pv.disabled && pv.button === 'Nothing new' && /New rows to add\s+0/.test(pv.text), 'same .xlsx again was not caught as already uploaded');
    await page.evaluate(() => closeModalSheet());
    pv = await upload('report.csv', 'text/csv', backtestCsv());
    check(pv.disabled && new RegExp('Already uploaded\\s+' + EXPECTED.rows).test(pv.text), 'same report as .csv (no IDs) was not caught as already uploaded: ' + pv.text.replace(/\n/g, ' | '));
    await page.evaluate(() => closeModalSheet());
    pv = await upload('old.xls', 'application/vnd.ms-excel', Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0, 0, 0, 0]));
    check(/old-style \.xls/.test(pv.text) && pv.disabled, 'old .xls file was not explained');
    await page.evaluate(() => closeModalSheet());

    // Sync: the payload carries it, a device without it merges it in (its
    // book too, even from a build that never sent one), and a removal
    // travels as a tombstone.
    const sync = await page.evaluate(id => {
      const payload = JSON.parse(JSON.stringify(syncPayload(state)));
      const bare = sanitizeState({ accounts: state.accounts.filter(a => !a.reportBroker), trades: [], signals: [], goals: [] });
      const fresh = mergeState(bare, payload);
      const oldBuild = mergeState(bare, Object.assign({}, payload, { accounts: payload.accounts.filter(a => !a.reportBroker) }));
      const fileId = state.backtest.files[0].id;
      removeBacktestFile(fileId);
      const after = mergeState(state, payload);
      return { sent: (payload.backtest || { rows: [] }).rows.length, merged: fresh.backtest.rows.length, broker: fresh.backtest.files[0].broker,
        book: fresh.accounts.some(a => a.id === id), oldBook: oldBuild.accounts.some(a => a.id === id && a.reportBroker === 'CoinDCX'),
        tomb: !!state.tombstones['backtest:' + fileId], afterRemove: after.backtest.rows.length + after.backtest.files.length, emptyPayload: 'backtest' in syncPayload(state) };
    }, BOOK);
    check(sync.sent === EXPECTED.rows && sync.merged === EXPECTED.rows && sync.broker === 'CoinDCX', `sync carried ${sync.sent} rows, merged ${sync.merged}, broker ${sync.broker}`);
    check(sync.book && sync.oldBook, `CoinDCX book after merge: ${sync.book}, from an older build: ${sync.oldBook}`);
    check(sync.tomb && sync.afterRemove === 0, 'removed file came back from the synced copy');
    check(!sync.emptyPayload, 'empty backtest still written to the synced file');
    v = await view();
    const gone = await page.evaluate(() => ({ rep: reportTrades().length, dash: computeStats(bookTrades('rep-coindcx-inr')).n }));
    check(v.report && v.empty && v.account === BOOK && gone.rep === 0 && gone.dash === 0, 'after removing the only file: ' + JSON.stringify(v) + JSON.stringify(gone));

    // The .csv on its own gives the same trades as the .xlsx.
    pv = await upload('report.csv', 'text/csv', backtestCsv());
    check(pv.button === `Import ${EXPECTED.rows} rows`, 'CSV import button: ' + pv.button);
    check(await page.inputValue('#btBrokerInput') === 'CoinDCX', 'CoinDCX not known from its pair names in a CSV: ' + await page.inputValue('#btBrokerInput'));
    await page.fill('#btBrokerInput', 'Dhan');
    await page.click('#modalSheetSaveBtn');
    await page.waitForTimeout(300);
    const csv = await page.evaluate(() => { const s = btStats(btTrades(state.backtest.rows)); return { n: s.n, open: s.open.length, net: s.net, total: s.total, checked: state.backtest.files[0].checked, live: state.trades.length, book: state.accounts.find(a => a.id === 'rep-dhan-inr') || null }; });
    check(csv.n === EXPECTED.closed.length && csv.open === 1 && near(csv.net, EXPECTED.closedNet) && near(csv.total, EXPECTED.net) && csv.checked, 'CSV import differs from .xlsx: ' + JSON.stringify(csv));
    check(csv.live === seed.trades.length, 'journal trades changed after CSV import');
    check(csv.book && csv.book.market === 'nse' && csv.book.name === 'Dhan', 'Dhan book: ' + JSON.stringify(csv.book));
    v = await view();
    check(v.report && v.broker === 'Dhan' && v.account === 'rep-dhan-inr' && v.bar.join(',') === 'All books,Test NSE,Test Crypto,Dhan', 'typed broker not used (CoinDCX, emptied above, is off the bar like the header\'s): ' + JSON.stringify(v));

    // A second broker, named like a journal book: each shows only its own rows,
    // and "Delete this broker's report data" leaves the other alone.
    await page.evaluate(() => {
      const bt = btState(), now = new Date().toISOString();
      bt.files.push({ id: 'btother', name: 'other.csv', sheet: 'Sheet1', broker: 'Test Crypto', importedAt: now, updatedAt: now, rows: 1, added: 1, net: 5, cur: 'USD', checked: true });
      bt.rows.push({ id: 'other-1', file: 'btother', sym: 'BTCUSD', at: '2026-01-02 10:00:00', kind: 'order', type: 'Order', gross: 5, settle: 0, fee: 0, net: 5, cur: 'USD' },
        { id: 'other-2', file: 'btother', sym: 'ETHINR', at: '2026-01-03 10:00:00', kind: 'order', type: 'Order', gross: 7, settle: 0, fee: 0, net: 7, cur: 'INR' });
      ensureReportBooks(state); state.ui.allCur = 'INR'; renderAnalysis();
    });
    v = await view();
    check(v.bar.join(',') === 'All books,Test NSE,Test Crypto,Dhan,Test Crypto report,Test Crypto report INR', 'report broker named like a book, in two currencies: ' + v.bar.join(','));
    check((v.lines.find(l => l.startsWith('Dhan')) || '').includes('+₹' + EXPECTED.closedNet.toFixed(2)) && v.lines.some(l => l.startsWith('Test Crypto report USD @ ₹85 +₹425.00 1 ')) && v.lines.some(l => l.startsWith('Test Crypto report INR +₹7.00 1 ')), 'results by broker mixed brokers: ' + v.lines.join(' | '));
    check((await page.textContent('#btSub')).startsWith(`1 file · ${EXPECTED.rows} rows`), 'Dhan view counts other brokers: ' + await page.textContent('#btSub'));
    await page.evaluate(() => anBrokerPick('acct:rep-test-crypto-usd'));
    check((await page.textContent('#btSub')).startsWith('1 file · 1 row ·') && (await page.evaluate(() => btShown.map(t => t.sym).join(','))) === 'BTCUSD', 'second broker, dollar book: ' + await page.textContent('#btSub'));
    await page.evaluate(() => anBrokerPick('acct:rep-dhan-inr'));
    const del = await page.evaluate(() => {
      deleteAllBacktest();
      return { files: cleanBacktest(btState()).files.map(f => f.broker), rows: btState().rows.length, account: state.ui.account, books: state.accounts.filter(a => a.reportBroker).map(a => a.id).join(','), tomb: !!state.tombstones['accounts:rep-dhan-inr'] };
    });
    check(del.files.join(',') === 'Test Crypto' && del.rows === 2 && del.account === 'all' && del.books === 'rep-coindcx-inr,rep-test-crypto-usd,rep-test-crypto-inr' && del.tomb, 'deleting Dhan touched other brokers: ' + JSON.stringify(del));
    await page.setViewportSize({ width: 390, height: 844 });
    for (const tab of TABS) { await page.evaluate(t => switchTab(t), tab); await page.waitForTimeout(150); }
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 3).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'broker report upload: Analysis and Dashboard (.xlsx and .csv)');
  errs.forEach(e => { console.log('     ' + e); failures.push('backtest: ' + e); });
}

// CoinDCX's API doesn't answer web pages, so GitHub reads it for the journal:
// tools/coindcx-import.mjs runs here against a fake CoinDCX, which checks every
// request's signature the way CoinDCX documents it (HMAC-SHA256 hex of the
// exact JSON body), and a fake GitHub holding journal.json. CoinDCX sends the
// made-up report's own transactions (to be counted once), new trades after it,
// a USDT-margined trade and a broken row, over two pages. The journal then
// syncs that file and must show the same book an uploaded report would.
async function coindcxRun(seed) {
  const KEY = 'test-key-123', SECRET = 'test-secret-456', REPO = 'victus/sync';
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  const ist = (at, extra = 0) => Date.parse(at.replace(' ', 'T') + '+05:30') + extra;
  const tx = (pair, at, stage, amount, fee, extra = 0.8374, mc = 'INR') => ({ pair, stage, amount, fee_amount: fee, price_in_inr: 1, source: 'user', parent_type: 'Derivatives::Futures::Order', parent_id: 'ord-' + pair + at + amount, settlement_amount: 0, margin_currency_short_name: mc, position_id: 'pos-' + pair, created_at: ist(at, extra), updated_at: ist(at, extra) });
  // The report's rows again: one with the report's own ID, one order split into two fills.
  const inr = [];
  REPORT_ROWS.forEach((r, i) => {
    const stage = r.type === 'By Funding' ? 'funding' : 'default';
    if (r.pair === 'B-AAA_USDT' && r.gross === 100) { inr.push(tx(r.pair, r.at, stage, 60, 2.4, 200), tx(r.pair, r.at, stage, 40, 1.6, 1100)); return; }
    const t = tx(r.pair, r.at, stage, r.gross, r.fee, 400 + i);
    if (r.pair === 'B-BBB_USDT' && r.gross === -80) t.id = r.id;
    inr.push(t);
  });
  const dupStored = REPORT_ROWS.length; // 18 rows: one more fill, one skipped by its ID
  // After the report: DDD (left open in it) closes, FFF is a whole trade, 55 small wins.
  inr.push(tx('B-DDD_USDT', '2026-09-05 09:00:00', 'default', 30, 3));
  inr.push(tx('B-FFF_USDT', '2026-09-06 10:00:00', 'default', 0, 2), tx('B-FFF_USDT', '2026-09-06 11:00:00', 'funding', -1, 0), tx('B-FFF_USDT', '2026-09-06 12:00:00', 'exit', 50, 2));
  for (let i = 0; i < 55; i++) {
    const d = '2026-09-' + String(7 + Math.floor(i / 10)).padStart(2, '0') + ' ' + String(10 + i % 10).padStart(2, '0') + ':';
    inr.push(tx('B-PAG_USDT', d + '00:00', 'default', 0, 0.5), tx('B-PAG_USDT', d + '30:00', 'default', 2, 0.5));
  }
  inr.push({ stage: 'default', amount: 5, fee_amount: 0, created_at: ist('2026-09-08 10:00:00'), margin_currency_short_name: 'INR' }); // no pair
  const usdt = [tx('B-GGG_USDT', '2026-09-06 10:00:00', 'default', 0, 0.1, 0, 'USDT'), tx('B-GGG_USDT', '2026-09-06 14:00:00', 'default', 5, 0.1, 0, 'USDT')];
  usdt[1].created_at = '2026-09-06T08:30:00.000Z'; // a time written out instead of milliseconds
  // Five days ago (whatever today is), two trades whose fills come in too: LNK
  // bought at 11.99 and 12.015 (12.00 on average) and sold at 12.05 and 12.15
  // (12.10), and ORF shorted at 2.00, closed at 2.004 (its closing fills come
  // in later: two halves of one order alike in every field, as CoinDCX's carry
  // no id). One more fill 20 days back, which only the first read reaches.
  const D = new Date(Date.now() - 5 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
  inr.push(tx('B-LNK_USDT', D + ' 10:05:00', 'default', 0, 1, 0), tx('B-LNK_USDT', D + ' 14:00:00', 'exit', 993, 1, 0));
  inr.push(tx('B-ORF_USDT', D + ' 11:00:00', 'default', 0, 0.5, 0), tx('B-ORF_USDT', D + ' 11:30:00', 'tpsl_exit', -20, 0.5, 0));
  const fill = (pair, at, side, price, quantity, extra = 0.8374) => ({ price, quantity, is_maker: false, fee_amount: 0.1, pair, side, timestamp: ist(at, extra), order_id: 'ord-' + pair + at + side });
  const OLD = new Date(Date.now() - 20 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
  const fills = [fill('B-LNK_USDT', D + ' 10:05:00', 'buy', '11.99', 60), fill('B-LNK_USDT', D + ' 10:05:00', 'buy', 12.015, '40', 400),
    fill('B-LNK_USDT', D + ' 14:00:00', 'sell', 12.05, 50), fill('B-LNK_USDT', D + ' 14:00:00', 'sell', 12.15, 50, 900),
    fill('B-ORF_USDT', D + ' 11:00:00', 'sell', 2, 50), fill('B-OLD_USDT', OLD + ' 09:00:00', 'buy', 1, 10)];
  const orfClose = [fill('B-ORF_USDT', D + ' 11:30:00', 'buy', 2.004, 25), fill('B-ORF_USDT', D + ' 11:30:00', 'buy', 2.004, 25)];
  // One without a side: counted as unreadable, its field names shown.
  const noSide = Object.assign({}, fill('B-LNK_USDT', D + ' 12:00:00', 'buy', 12, 1));
  delete noSide.side;
  fills.push(noSide);
  const F = ' · 5 fills read, 1 unreadable (fields: price, quantity, is_maker, fee_amount, pair, timestamp, order_id)', F1 = F.replace('5 fills', '6 fills');
  let API_NET = 99.3 + 20 + 45 + 55 + 991 - 21; // report trades, DDD now closed (-7 + 27), FFF, PAG, LNK, ORF
  let API_CLOSED = 6 + 1 + 1 + 55 + 2;
  const NEW_ROWS = inr.length - 2 + usdt.length;

  // ---- the fake CoinDCX ----
  // Futures wallets: rupees 8000.5 free + 144.28 locked; USDT 80 + 0.02 + 2 in cross margin.
  const mock = { mode: 'ok', calls: [], bad: [], ip: '203.0.113.7', ipReads: 0, wallets: [
    { id: 'w-inr', currency_short_name: 'INR', balance: '8000.5', locked_balance: '144.28', cross_order_margin: '0.0', cross_user_margin: '0.0' },
    { id: 'w-usdt', currency_short_name: 'USDT', balance: '80', locked_balance: '0.0', cross_order_margin: '0.02', cross_user_margin: '2' }] };
  const W = ' · wallet INR 8144.78, USDT 82.02';
  function coindcx(req, body) {
    const p0 = new URL(req.url, 'http://x').pathname.replace(/^\/cdx/, ''), h = req.headers;
    let p = {};
    try { p = JSON.parse(body); } catch (e) {}
    mock.calls.push({ path: p0, p });
    const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
    // CoinDCX's firewall turning a server away, before any key is looked at.
    if (mock.mode === 'forbidden') return [403, '<html><head><title>403 Forbidden</title></head><body><h1>Access denied</h1><p>' + 'Request blocked. '.repeat(12) + '</p></body></html>', 'text/html'];
    // The wallets are a GET that still carries the signed body, as CoinDCX's own example sends it.
    const wantMethod = p0 === '/exchange/v1/derivatives/futures/wallets' ? 'GET' : 'POST';
    if (req.method !== wantMethod || h['content-type'] !== 'application/json' || h['x-auth-apikey'] !== KEY || h['x-auth-signature'] !== sig) {
      if (!(h['x-auth-apikey'] === KEY && h['x-auth-signature'] !== sig)) mock.bad.push(req.method + ' ' + p0 + ' ' + JSON.stringify(h));
      return [401, { code: 401, message: 'Invalid credentials', status: 'error' }];
    }
    if (p0 === '/exchange/v1/derivatives/futures/wallets') {
      if (!(Math.abs(p.timestamp - Date.now()) < 60000)) { mock.bad.push('body ' + p0 + ' ' + body); return [400, { code: 400, message: 'Invalid Request', status: 'error' }]; }
      return mock.mode === 'noWallet' ? [404, { message: 'Not found' }] : [200, mock.wallets];
    }
    if (!(Math.abs(p.timestamp - Date.now()) < 60000) || !Array.isArray(p.margin_currency_short_name) || typeof p.page !== 'string' || typeof p.size !== 'string') {
      mock.bad.push('body ' + p0 + ' ' + body);
      return [400, { code: 400, message: 'Invalid Request', status: 'error' }];
    }
    const mc = p.margin_currency_short_name[0], page = +p.page, size = +p.size, slice = list => list.slice((page - 1) * size, page * size);
    if (p0 === '/exchange/v1/derivatives/futures/positions') {
      if ((mock.mode === 'noUsdt' && mc === 'USDT') || mock.mode === 'all400') return [400, { code: 400, message: 'Invalid margin', status: 'error' }];
      return [200, slice(mc === 'INR' ? [...new Set(inr.map(t => t.position_id))].filter(Boolean).map(id => ({ id, pair: id.slice(4), active_pos: 0, margin_currency_short_name: 'INR' })) : [{ id: 'pos-B-GGG_USDT', pair: 'B-GGG_USDT', active_pos: 0, margin_currency_short_name: 'USDT' }])];
    }
    // Fills: from the start of from_date up to the start of to_date (UTC days), a page at a time.
    // The real CoinDCX left out a day's fills while that day was to_date.
    if (p0 === '/exchange/v1/derivatives/futures/trades') {
      if (mock.fillsMode === 'none') return [404, { message: 'Not found' }];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.from_date || '') || !/^\d{4}-\d{2}-\d{2}$/.test(p.to_date || '') || p.to_date < p.from_date) { mock.bad.push('fill dates ' + body); return [400, { message: 'Invalid Request' }]; }
      // As the real one: at most 7 days (both ends counted) a call, and only 30 days back.
      const span = (Date.parse(p.to_date) - Date.parse(p.from_date)) / 864e5, oldest = new Date(Date.now() - 30 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
      if (span > 6 || p.from_date < oldest || mock.fillsMode === 'range') return [400, { code: 400, message: 'From Date not in range', status: 'error' }];
      if ((mock.mode === 'noUsdt' && mc === 'USDT') || mock.mode === 'all400') return [400, { code: 400, message: 'Invalid margin', status: 'error' }];
      const day = x => new Date(x.timestamp).toISOString().slice(0, 10);
      return [200, slice(mc === 'INR' ? fills.filter(x => mock.fillsMode === 'allDates' || (day(x) >= p.from_date && day(x) < p.to_date)) : [])];
    }
    if (p0 !== '/exchange/v1/derivatives/futures/positions/transactions') return [404, { message: 'Not found' }];
    if (p.stage !== 'all') { mock.bad.push('stage ' + p.stage); return [400, { message: 'Invalid Request' }]; }
    if ((mock.mode === 'noUsdt' && mc === 'USDT') || mock.mode === 'all400') return [400, { code: 400, message: 'Invalid margin', status: 'error' }];
    let list = mc === 'INR' ? inr : mc === 'USDT' ? usdt : [];
    // The older form: refused without position ids, then only those positions.
    if (mock.mode === 'needIds') {
      if (!p.position_ids) return [400, { code: 400, message: 'position_ids is required', status: 'error' }];
      const ids = p.position_ids.split(',');
      list = list.filter(t => ids.includes(t.position_id));
    }
    // A transaction arriving while it pages pushes the list one row down: page 2 repeats page 1's last row.
    if (mock.mode === 'shift' && page > 1) return [200, list.slice((page - 1) * size - 1, page * size - 1)];
    return [200, mock.mode === 'noPaging' ? list : slice(list)];
  }

  // ---- the fake GitHub: journal.json of each repo, with its sha ----
  const gh = { files: {}, puts: [], conflicts: 0, rawReads: 0, big: false, beforePut: null, bad: [] };
  const b64lines = s => Buffer.from(s).toString('base64').replace(/.{60}/g, '$&\n');
  function github(method, url, headers, body) {
    const u = new URL(url), m = u.pathname.match(/^(?:\/gh)?\/repos\/([^/]+\/[^/]+)\/contents\/journal\.json$/);
    if (!m) return [404, { message: 'Not Found' }];
    if (!/^Bearer (gh-token|app-token)$/.test(headers.authorization || '')) { gh.bad.push(method + ' auth ' + headers.authorization); return [401, { message: 'Bad credentials' }]; }
    const f = gh.files[m[1]];
    if (method === 'GET') {
      if (!f || u.searchParams.get('ref') !== 'main') return [404, { message: 'Not Found' }];
      if (/raw/.test(headers.accept || '')) { gh.rawReads++; return [200, f.text, 'text/plain']; }
      return [200, { name: 'journal.json', path: 'journal.json', sha: f.sha, size: Buffer.byteLength(f.text), encoding: gh.big ? 'none' : 'base64', content: gh.big ? '' : b64lines(f.text) }];
    }
    if (method === 'PUT') {
      let p = {};
      try { p = JSON.parse(body); } catch (e) {}
      if (gh.beforePut) { const fn = gh.beforePut; gh.beforePut = null; fn(); }
      const cur = gh.files[m[1]];
      if (p.branch !== 'main' || (cur ? p.sha !== cur.sha : !!p.sha)) { if (cur && p.sha !== cur.sha) gh.conflicts++; return [409, { message: 'journal.json does not match ' + (p.sha || '') }]; }
      const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8');
      try { JSON.parse(text); } catch (e) { gh.bad.push('PUT not JSON'); return [422, { message: 'bad' }]; }
      const sha = crypto.createHash('sha1').update(text).digest('hex');
      gh.files[m[1]] = { text, sha };
      gh.puts.push({ message: p.message, by: headers.authorization.slice(7) });
      return [cur ? 200 : 201, { content: { sha } }];
    }
    return [405, { message: 'no' }];
  }
  const stored = () => JSON.parse(gh.files[REPO].text);
  // A device saving between the import's read and its write.
  const phoneSaves = () => {
    const j = stored();
    j.trades.push(Object.assign({}, j.trades[0], { id: 'tr-phone', notes: 'saved on the phone', updatedAt: new Date().toISOString() }));
    const text = JSON.stringify(j, null, 2);
    gh.files[REPO] = { text, sha: crypto.createHash('sha1').update(text).digest('hex') };
  };

  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url.startsWith('/cdx/') && mock.mode === 'blocked') return req.socket.destroy();
      // api.ipify.org: the PC's public IP, read only when CoinDCX refuses the key.
      if (req.url === '/ip') { mock.ipReads++; res.writeHead(mock.ip ? 200 : 500, { 'Content-Type': 'text/plain' }); return res.end(mock.ip || '<html>busy</html>'); }
      const [status, data, type] = req.url.startsWith('/cdx/') ? coindcx(req, body) : github(req.method, 'http://x' + req.url, req.headers, body);
      res.writeHead(status, { 'Content-Type': type || 'application/json' });
      res.end(typeof data === 'string' ? data : JSON.stringify(data));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const fakeBase = 'http://127.0.0.1:' + fake.address().port;
  const summary = path.join(os.tmpdir(), 'cdx-summary-' + process.pid + '.md');
  // The script as the workflow runs it, on a server whose clock is UTC.
  const runImport = (extra = {}) => new Promise(resolve => {
    const before = gh.puts.length;
    mock.calls = [];
    try { fs.writeFileSync(summary, ''); } catch (e) {}
    execFile(process.execPath, [path.join(ROOT, 'tools', 'coindcx-import.mjs')], {
      env: Object.assign({ PATH: process.env.PATH, TZ: 'UTC', COINDCX_API_KEY: KEY, COINDCX_API_SECRET: SECRET, GITHUB_TOKEN: 'gh-token', GITHUB_REPOSITORY: REPO,
        GITHUB_API_URL: fakeBase + '/gh', COINDCX_BASE: fakeBase + '/cdx', IP_URL: fakeBase + '/ip', GITHUB_STEP_SUMMARY: summary }, extra),
      timeout: 60000
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: (stdout + stderr).trim(), puts: gh.puts.slice(before).map(p => p.message), summary: fs.readFileSync(summary, 'utf8').trim() }));
  });

  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request();
    const [status, data, type] = github(req.method(), req.url(), await req.allHeaders(), req.postData() || '');
    return route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': type || 'application/json' }, body: typeof data === 'string' ? data : JSON.stringify(data) });
  });
  // A key the earlier in-page import saved on this device.
  const seeded = Object.assign({}, seed, { coindcx: { key: KEY, secret: SECRET, lastAt: '' } });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const books = () => page.evaluate(() => {
    const s = id => { const st = computeStats(bookTrades(id)); return { n: st.n, net: st.net }; };
    const usd = state.accounts.find(a => a.id === 'rep-coindcx-usd');
    return { inr: s('rep-coindcx-inr'), usd: s('rep-coindcx-usd'), usdBook: usd ? [usd.name, usd.currency, usd.reportBroker] : null,
      api: state.backtest.rows.filter(r => r.file === 'cdx-api').length, rows: state.backtest.rows.length, journal: state.trades.length };
  });
  const sync = () => page.evaluate(() => syncNow({ quiet: true }));
  const card = () => page.evaluate(() => { switchTab('data'); renderDataView(); return {
    badge: document.getElementById('cdxStatusBadge').innerText, bad: document.getElementById('cdxStatusBadge').className.includes('rose'),
    status: document.getElementById('cdxStatus').innerText, links: [...document.querySelectorAll('#cdxSteps a')].map(a => a.href) }; });
  try {
    // The key typed into the page before is gone from this device.
    const wiped = await page.evaluate(([k, s]) => ({ inState: 'coindcx' in state, stored: [localStorage.getItem('tapeAndTarget.v2') || '', localStorage.getItem(SAFE_KEY) || ''].filter(x => x.includes(k) || x.includes(s)).length }), [KEY, SECRET]);
    check(!wiped.inState && wiped.stored === 0, 'old CoinDCX key on this device: ' + JSON.stringify(wiped));
    let c = await card();
    check(c.badge === 'Not set up' && c.status.startsWith('Nothing from CoinDCX yet') && c.links.length === 0, 'card before sync: ' + JSON.stringify(c));

    // The report first, as lakky has it, then synced to (fake) GitHub.
    await page.setInputFiles('#btFileInput', { name: 'report.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: backtestXlsx() });
    await page.waitForSelector('#modalSheet:not(.hidden)', { timeout: 5000 });
    await page.click('#modalSheetSaveBtn');
    await page.waitForTimeout(300);
    let b = await books();
    check(b.inr.n === EXPECTED.closed.length && near(b.inr.net, EXPECTED.closedNet), 'report alone: ' + JSON.stringify(b));
    await page.evaluate(r => { state.sync = { token: 'app-token', repo: r, branch: 'main', auto: false, lastAt: '', lastSha: '' }; save(); }, REPO);
    let s = await sync();
    check(s.ok && gh.puts.length === 1 && stored().backtest.rows.length === EXPECTED.rows, 'first sync: ' + JSON.stringify(s) + ' ' + gh.puts.length);
    c = await card();
    check(JSON.stringify(c.links) === JSON.stringify([`https://github.com/${REPO}/settings/secrets/actions`, `https://github.com/${REPO}/actions/workflows/coindcx.yml`]), 'setup links: ' + JSON.stringify(c.links));

    // No secrets yet: says what to add, asks nothing of CoinDCX, changes nothing.
    let r = await runImport({ COINDCX_API_KEY: '' });
    check(r.code === 1 && /Add the COINDCX_API_KEY and COINDCX_API_SECRET secrets/.test(r.out) && mock.calls.length === 0 && !r.puts.length, 'no secrets: ' + JSON.stringify(r));
    // A wrong secret is refused on the first call; with nothing imported yet there is nothing to write.
    // The key is locked to the PC's IP (CoinDCX, since 2026-10-29): the reason names the IP the PC has now.
    let ips = mock.ipReads;
    r = await runImport({ COINDCX_API_SECRET: 'wrong-secret' });
    check(r.code === 1 && r.out === "::error::CoinDCX refused the key (401) from this server's IP 203.0.113.7. The key is locked to one IP: if it isn't 203.0.113.7, make a CoinDCX key for 203.0.113.7 and put it in the two secrets. Or a secret was copied short." && mock.calls.length === 1 && !r.puts.length && mock.ipReads === ips + 1, 'wrong secret: ' + JSON.stringify(r) + ' after ' + mock.calls.length + ' calls');
    // The IP can't be read (or comes back as a page): the reason says how to find it instead.
    mock.ip = '';
    r = await runImport({ COINDCX_API_SECRET: 'wrong-secret' });
    check(r.code === 1 && r.out === "::error::CoinDCX refused the key (401). The key is locked to one IP: if the server's IP changed, make a CoinDCX key for the new IP and put it in the two secrets. Or a secret was copied short.", 'wrong secret, no IP: ' + JSON.stringify(r));
    mock.ip = '203.0.113.7';
    check(!r.out.includes(KEY) && !r.out.includes('wrong-secret'), 'the run printed the key');

    // The right one: two pages of rupee futures and one of USDT, the wallets and
    // 90 days of fills a week at a time, saved in one commit.
    const tomorrow = new Date(Date.now() + 29.5 * 3600e3).toISOString().slice(0, 10);
    r = await runImport();
    const want = `Imported ${NEW_ROWS} new rows from CoinDCX · 1 unreadable transaction skipped` + W + F1;
    check(r.code === 0 && r.out === want && r.summary === want, 'import: ' + JSON.stringify(r) + ', expected "' + want + '"');
    check(JSON.stringify(r.puts) === JSON.stringify([`CoinDCX: ${NEW_ROWS} new rows`]), 'commits: ' + JSON.stringify(r.puts));
    check(mock.bad.length === 0 && gh.bad.length === 0, 'requests CoinDCX or GitHub would refuse: ' + mock.bad.concat(gh.bad).join(' | '));
    const isFill = x => x.path.endsWith('/trades');
    const paths = mock.calls.filter(x => !isFill(x)).map(x => [x.path.split('/').pop(), x.p.margin_currency_short_name, x.p.page].filter(v => v != null).join(':'));
    check(paths.join(',') === 'transactions:INR:1,transactions:INR:2,transactions:USDT:1,wallets', 'calls made: ' + paths.join(','));
    // Fill windows: from tomorrow (Indian date) back, 7 days each, every day covered,
    // for both margins, until CoinDCX says the dates are out of its range (30 days here).
    // CoinDCX stops at the start of to_date, so ending at today would miss today's fills.
    const weeks = mc => mock.calls.filter(x => isFill(x) && x.p.margin_currency_short_name[0] === mc).map(x => [x.p.from_date, x.p.to_date, x.p.page]);
    const wk = weeks('INR'), dayMs = d => Date.parse(d + 'T00:00:00Z');
    const covered = wk.length && wk[0][1] === tomorrow && wk.every((w, i) => w[2] === '1' && dayMs(w[1]) - dayMs(w[0]) === 6 * 864e5 && (!i || w[1] === wk[i - 1][0]))
      && JSON.stringify(weeks('USDT')) === JSON.stringify(wk);
    check(covered && wk.length === 6 && dayMs(wk[4][0]) === dayMs(tomorrow) - 30 * 864e5, 'fill windows: ' + JSON.stringify(wk));
    let j = stored();
    const ddd = j.backtest.rows.find(x => x.file === 'cdx-api' && x.sym === 'B-DDD_USDT' && x.gross === 30);
    check(ddd && ddd.at === '2026-09-05 09:00:00' && ddd.fee === 3 && ddd.net === 27 && ddd.kind === 'order' && ddd.cur === 'INR', 'stored in Indian time on a UTC server: ' + JSON.stringify(ddd));
    check(!gh.files[REPO].text.includes(KEY) && !gh.files[REPO].text.includes(SECRET), 'the key went into journal.json');
    const written = JSON.stringify(j.backtest);

    // The journal syncs it in: same book as before, counted once with the report.
    s = await sync();
    b = await books();
    check(s.ok && b.journal === seed.trades.length && b.api === NEW_ROWS, 'sync in: ' + JSON.stringify(s) + ' ' + JSON.stringify(b));
    check(b.inr.n === API_CLOSED && near(b.inr.net, API_NET), 'CoinDCX book after the import: ' + JSON.stringify(b.inr) + ', expected ' + API_CLOSED + ' trades, ' + API_NET);
    check(b.usd.n === 1 && near(b.usd.net, 4.8) && JSON.stringify(b.usdBook) === '["CoinDCX USD","USD","CoinDCX"]', 'USDT futures book: ' + JSON.stringify(b));
    // It writes them exactly as the journal does: its push back changes no row or file record...
    check(JSON.stringify(stored().backtest) === written, 'the journal rewrote what the import wrote');
    // ...and the next sync has nothing to send.
    s = await sync();
    check(s.ok && s.changed === false, 'second sync: ' + JSON.stringify(s));
    c = await card();
    check(c.badge === 'Importing' && !c.bad && c.status.startsWith(`${NEW_ROWS} CoinDCX rows in the journal, last changed `) && c.status.endsWith(' Wallet: ₹8,144.78 INR futures · $82.02 USDT futures.'), 'card after import: ' + JSON.stringify(c));

    // CoinDCX's own wallet is the CoinDCX books' balance, not one worked out from the trades.
    const wal = stored().backtest.files.find(f => f.id === 'cdx-api').wallet;
    check(wal && wal.INR === 8144.78 && wal.USD === 82.02 && Object.keys(wal).join() === 'at,INR,USD', 'wallet on the file: ' + JSON.stringify(wal));
    // The calculator sizes from that same wallet, not "No balance to size from yet".
    const calcCdx = await page.evaluate(() => { switchTab('calculator'); calcApplyAccount('rep-coindcx-inr'); calcUpdate({ stopLossPercent: 0.75 }); return { cap: calcSettings().capital, note: document.getElementById('quickNote').innerText, margin: document.getElementById('quickMargin').innerText }; });
    check(calcCdx.cap === 8144.78 && !/No balance/.test(calcCdx.note) && calcCdx.margin !== '—', 'calculator ignores the CoinDCX wallet: ' + JSON.stringify(calcCdx));
    // Quick size: ₹150 risk typed in INR follows the header to $ at the book's rate; capital used × leverage = position.
    const qs = await page.evaluate(() => {
      const box = () => ({ risk: calcSettings().quickRisk, label: document.getElementById('quickRiskCur').innerText, margin: document.getElementById('quickMargin').innerText,
        pos: document.getElementById('quickPos').innerText, lev: document.getElementById('quickPosLev').innerText, m: calcRecommend({ capital: calcSettings().capital, riskAmount: Number(calcSettings().quickRisk), stopLossPercent: 0.75, leverage: 5, costPercent: calcSettings().costPercent, takeProfitPercent: 0 }) });
      state.ui.allCur = 'INR'; renderAll(); calcUpdate({ quickRisk: 150, leverage: 5, stopLossPercent: 0.75 });
      const inr = box(), rate = fxRate(acct('rep-coindcx-inr'));
      state.ui.allCur = 'USD'; renderAll();
      const usd = box();
      state.ui.allCur = 'INR'; renderAll();
      return { inr, usd, back: box(), rate };
    });
    const qnear = (a, b) => Math.abs(a - b) < 0.011;
    check(qs.inr.label === '₹' && qs.usd.label === '$' && qnear(qs.usd.risk, 150 / qs.rate) && qnear(qs.back.risk, 150), 'quick risk does not follow ₹/$: ' + JSON.stringify(qs));
    check(qnear(qs.inr.m.positionValue, qs.inr.m.margin * 5) && qs.inr.lev.toLowerCase() === 'at 5×' && qs.inr.pos.startsWith('₹') && qs.usd.pos.startsWith('$') && qs.inr.margin !== qs.inr.pos, 'quick size margin vs position: ' + JSON.stringify(qs));
    await page.evaluate(() => { state.ui.allCur = ''; calcUpdate({ accountId: '', quickRisk: '', leverage: 1 }); });
    const balances = () => page.evaluate(() => {
      switchTab('dashboard');
      const head = id => { state.ui.account = id; renderAll(); const tag = document.getElementById('topBalLive');
        return { top: document.getElementById('topBalVal').innerText, chart: document.getElementById('chartBalLabel').innerText, tag: tag.classList.contains('hidden') ? '' : tag.innerText, title: tag.title }; };
      const out = { inr: bookBalance(acct('rep-coindcx-inr')), usd: bookBalance(acct('rep-coindcx-usd')), nse: bookBalance(acct('acc_nse')), nseComputed: bookComputedBalance(acct('acc_nse')),
        want: money(bookBalance(acct('rep-coindcx-inr')), 'INR'), nseWant: money(bookComputedBalance(acct('acc_nse')), 'INR'), cdx: head('rep-coindcx-inr'), other: head('acc_nse') };
      const w = cdxWallet(acct('rep-coindcx-inr'));
      out.cdxWhen = w ? balTimeText(w.old ? w.at : Math.max(Date.parse(w.at), Date.parse(w.seen), cdxReadAt())) : '';
      out.cdxAt = w ? balTimeText(w.at) : '';
      state.ui.account = 'all'; switchTab('data'); renderAll();
      out.books = [...document.querySelectorAll('#booksList > div')].map(d => d.innerText.replace(/\s+/g, ' ')).filter(t => /CoinDCX/.test(t)).join(' | ');
      return out;
    });
    let bal = await balances();
    check(bal.inr === 8144.78 && bal.usd === 82.02 && bal.nse === bal.nseComputed, 'book balances: ' + JSON.stringify(bal));
    // The tag is the date and time of the figure in India time, not a word (lakky, 14 Nov).
    const BAL_TIME = /^\d{1,2} [A-Z][a-z]{2}, \d{1,2}:\d{2} [AP]M$/;
    check(bal.cdx.top === bal.want && bal.cdx.chart === bal.want && bal.cdx.tag === bal.cdxWhen && BAL_TIME.test(bal.cdx.tag) && /^Balance read .* \(India time\)\. CoinDCX futures wallet/.test(bal.cdx.title), 'header on the CoinDCX book: ' + JSON.stringify(bal.cdx));
    check(bal.other.top === bal.nseWant && bal.other.tag === '', 'header on another book: ' + JSON.stringify(bal.other));
    // Another broker's report book keeps the balance worked out from its trades (tried, then taken out again).
    const dhanBal = await page.evaluate(() => {
      const bt = state.backtest, accounts = state.accounts.slice();
      bt.files.push({ id: 'dhan1', name: 'dhan.csv', sheet: 'Trades', broker: 'Dhan', importedAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', rows: 1, added: 1, net: 5, cur: 'INR', checked: true });
      bt.rows.push({ id: 'd1', file: 'dhan1', sym: 'RELIANCE', at: '2026-09-01 10:00:00', kind: 'order', type: 'By Order', gross: 5, settle: 0, fee: 0, net: 5, cur: 'INR' });
      ensureReportBooks(state);
      const a = acct('rep-dhan-inr'), out = { id: a.id, bal: bookBalance(a), computed: bookComputedBalance(a) };
      bt.files = bt.files.filter(f => f.id !== 'dhan1'); bt.rows = bt.rows.filter(r => r.file !== 'dhan1'); state.accounts = accounts;
      return out;
    });
    check(dhanBal.id === 'rep-dhan-inr' && dhanBal.bal === dhanBal.computed && dhanBal.bal === 5, 'a Dhan report book: ' + JSON.stringify(dhanBal));
    check((bal.books.match(/· CoinDCX wallet/g) || []).length === 2 && bal.books.includes('₹8,144.78') && bal.books.includes('$82.02'), 'Trading Books: ' + bal.books);

    // The fills sit on the file after the wallet, each in the journal's own shape and on the Indian clock.
    const cdxRec = stored().backtest.files.find(f => f.id === 'cdx-api'), fl = cdxRec.fills || [];
    check(Object.keys(cdxRec).slice(-2).join() === 'wallet,fills' && fl.length === 6 && fl.every(x => Object.keys(x).join() === 'id,at,sym,side,price,qty,cur')
      // Oldest first; two in the same second go by their ID.
      && fl.every((x, i) => !i || fl[i - 1].at < x.at || (fl[i - 1].at === x.at && fl[i - 1].id < x.id))
      && JSON.stringify(fl.map(x => [x.at, x.sym, x.side, x.price, x.qty, x.cur]).sort()) === JSON.stringify([[D + ' 10:05:00', 'B-LNK_USDT', 'buy', 11.99, 60, 'INR'], [D + ' 10:05:00', 'B-LNK_USDT', 'buy', 12.015, 40, 'INR'],
        [D + ' 11:00:00', 'B-ORF_USDT', 'sell', 2, 50, 'INR'], [D + ' 14:00:00', 'B-LNK_USDT', 'sell', 12.05, 50, 'INR'], [D + ' 14:00:00', 'B-LNK_USDT', 'sell', 12.15, 50, 'INR'], [OLD + ' 09:00:00', 'B-OLD_USDT', 'buy', 1, 10, 'INR']].sort()), 'fills on the file: ' + JSON.stringify(cdxRec).slice(-700));
    // With them, the alert LNK was bought off finds the trade: its side, entry and
    // exit from the fills, dated when it opened, and R in the alert's own R: its
    // entry 12.11 to its stop 12.01, on the trade's size (₹991 is $9.98 at ₹99.30;
    // 100 × 0.10 is $10). Bought at 12.00, past that stop, it still has an R.
    // ORF (a short, its close not in yet) has no prices, so no alert can claim it.
    const sigs = () => page.evaluate(([D]) => {
      const sg = (id, sym, time, side, entry, stop) => ({ id, key: 'tl|' + sym, kind: 'trendline', date: D, time, symbol: sym, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: '+2R', resultR: 1.9, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('sg-lnk', 'LNKUSD', '09:50', 'long', 12.11, 12.01), sg('sg-orf', 'ORFUSD', '10:30', 'long', 2, 1.98),
        Object.assign(sg('sg-lnk-zone', 'LNKUSD', '09:55', 'long', 12, 11.9), { kind: undefined, key: 'zone|LNKUSD' })];
      // "Fill stops from signals" only touches journal trades: a CoinDCX trade has no stop of its own to fill.
      const pairs = matchSignals('trendline'), p = pairs.find(x => x.signal.id === 'sg-lnk'), q = pairs.find(x => x.signal.id === 'sg-orf'), t = p.trade;
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'vsme', sigFilter: 'orphans' });
      switchTab('signals'); renderAll();
      const text = id => document.getElementById(id).innerText.replace(/\s+/g, ' ');
      return { t: t && [t.rep, t.symbol, t.direction, +t.entry.toFixed(6), +t.exit.toFixed(6), t.qty, t.date, t.time], r: myOutcome(p) && myOutcome(p).r, orf: !!q.trade,
        strip: text('sigEdgeStrip'), vs: text('sigVsMine'), orphans: text('signalsTableBody'),
        refused: [btPrices({ closed: true, carried: false, start: D + ' 10:05:00', end: D + ' 14:00:00' }, [{ at: D + ' 10:05:00', side: 'buy', price: 12, qty: 100 }, { at: D + ' 14:00:00', side: 'sell', price: 12.1, qty: 60 }]),
          btPrices({ closed: true, carried: true, start: D + ' 10:05:00', end: D + ' 14:00:00' }, [{ at: D + ' 10:05:00', side: 'buy', price: 12, qty: 100 }, { at: D + ' 14:00:00', side: 'sell', price: 12.1, qty: 100 }])] };
    }, [D]);
    let v = await sigs();
    check(JSON.stringify(v.t) === JSON.stringify([true, 'LNK/USDT', 'long', 12, 12.1, 100, D, '10:05']) && near(v.r, 991 / 99.3 / 10) && !v.orf, 'alert matched to a CoinDCX trade: ' + JSON.stringify(v));
    check(v.strip.includes('1 taken by you') && /LNK\/USDT LONG .*\+1\.00R \(\+0\.83%\)/.test(v.vs) && !v.orphans.includes('ORF') && JSON.stringify(v.refused) === '[null,null]', 'Signals tab: ' + JSON.stringify(v));
    // Matched trades took their alert's setup on their own (stops too, for journal trades): send that, so the run below starts level.
    // Both LNK alerts paired with it; the zone alert's 12.00 is its entry exactly, the trendline's 12.11 is not.
    check((await page.evaluate(() => reportTrades().find(t => t.symbol === 'LNK/USDT' || /LNK/.test(t.symbol)) || {})).setup === 'ZONE', 'setup from the alert on a CoinDCX trade (the closest price)');
    await sync();

    // Analysis, results by broker and Files say where the rows came from.
    const an = await page.evaluate(() => {
      state.ui.account = 'rep-coindcx-inr'; state.ui.anPeriod = 'all'; switchTab('analysis'); renderAll();
      const o = { check: document.getElementById('btCheck').innerText, title: document.getElementById('btTitle').textContent,
        line: [...document.querySelectorAll('#anBrokers tbody tr')].map(x => x.innerText.replace(/\s+/g, ' ').trim()).find(l => l.startsWith('CoinDCX ')) || '' };
      switchTab('data'); o.files = document.getElementById('btFiles').innerText; switchTab('analysis');
      return o;
    });
    check(an.check.startsWith('✓ All ') && an.check.includes(`${dupStored} rows from the API are already in an uploaded report and count once.`), 'Analysis check line: ' + an.check);
    check(an.title === 'CoinDCX · trades from its report and API', 'Analysis title: ' + an.title);
    check(an.line.includes('+₹' + API_NET.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })) && an.line.endsWith('Report + API'), 'results by broker: ' + an.line);
    check(an.files.includes('CoinDCX API') && an.files.includes('✓ Every transaction CoinDCX sent is stored once') && an.files.includes("Added by GitHub's hourly CoinDCX import"), 'Files: ' + an.files.slice(0, 400));

    // The next hour: nothing new, no commit.
    r = await runImport();
    check(r.code === 0 && r.out === 'Up to date, nothing new from CoinDCX · 1 unreadable transaction skipped' + W + F && !r.puts.length, 'second run: ' + JSON.stringify(r));
    // Later runs read the fills from three days before the newest one kept.
    const later = mock.calls.filter(x => isFill(x) && x.p.margin_currency_short_name[0] === 'INR').map(x => x.p.from_date);
    check(later.length === 2 && later[1] <= new Date(Date.parse(D + 'T08:30:00Z') - 3 * 864e5).toISOString().slice(0, 10) && later[0] > later[1], 'later fill reads: ' + JSON.stringify(later));
    // An answer that ignores paging (the whole list on every page) still ends.
    mock.mode = 'noPaging';
    r = await runImport();
    check(r.code === 0 && r.out.startsWith('Up to date') && mock.calls.filter(x => !isFill(x)).length === 4 && !r.puts.length, 'paging ignored: ' + r.out + ' after ' + mock.calls.length + ' calls');
    // A margin type CoinDCX won't list is skipped and named; the other still comes in.
    mock.mode = 'noUsdt';
    r = await runImport();
    check(r.code === 0 && r.out === 'Up to date, nothing new from CoinDCX · 1 unreadable transaction skipped · USDT futures not read (CoinDCX answered 400: Invalid margin)' + W + F && !r.puts.length, 'USDT refused: ' + JSON.stringify(r));
    // Neither one read fails the run and leaves the reason for the journal, once.
    mock.mode = 'all400';
    r = await runImport();
    check(r.code === 1 && r.out === '::error::CoinDCX answered 400: Invalid margin.' && JSON.stringify(r.puts) === '["CoinDCX import failed"]', 'both refused: ' + JSON.stringify(r));
    check(stored().backtest.files.find(f => f.id === 'cdx-api').note === 'CoinDCX answered 400: Invalid margin.' && stored().backtest.rows.length === EXPECTED.rows + NEW_ROWS, 'note on the file: ' + JSON.stringify(stored().backtest.files));
    r = await runImport();
    check(r.code === 1 && !r.puts.length, 'the same failure again: ' + JSON.stringify(r));
    // The reason and the wallet sit on the file as the journal keeps them: its sync has nothing to send.
    s = await sync();
    check(s.ok && s.changed === false, 'sync after a failed run: ' + JSON.stringify(s));
    c = await card();
    check(c.badge === 'Last run failed' && c.bad && c.status.startsWith("GitHub's last run failed: CoinDCX answered 400: Invalid margin. " + NEW_ROWS + ' CoinDCX rows'), 'card after a failed run: ' + JSON.stringify(c));
    b = await books();
    check(b.inr.n === API_CLOSED && near(b.inr.net, API_NET), 'book after a failed run: ' + JSON.stringify(b));
    // While it fails, the wallet is the last one read, not today's: the header, Trading Books
    // and the card say so (lakky's ₹3,704.85 vs CoinDCX's ₹6,705.82 on 3 Nov, a refused key).
    check(/Last known wallet \(from before the failure/.test(c.status), 'card wallet while failing: ' + c.status);
    bal = await balances();
    check(bal.inr === 8144.78 && bal.cdx.top === bal.want && bal.cdx.tag === bal.cdxAt && BAL_TIME.test(bal.cdx.tag) && /^Nothing newer since .* \(India time\)\. Last known CoinDCX/.test(bal.cdx.title) && /GitHub's import is failing/.test(bal.cdx.title) && /Why: CoinDCX answered 400: Invalid margin\. Journal-computed balance: /.test(bal.cdx.title)
      && bal.books.split('· CoinDCX wallet from ' + bal.cdxAt + ' (import failing)').length === 3 && !/last known/i.test(bal.books), 'wallet while the import fails: ' + JSON.stringify(bal));
    check(await page.evaluate(() => document.getElementById('topBalLive').className.includes('amber')), 'last known wallet tag is not amber');
    // Working again clears it.
    mock.mode = 'ok';
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["CoinDCX import working again"]' && !('note' in stored().backtest.files.find(f => f.id === 'cdx-api')), 'recovered: ' + JSON.stringify(r));
    await sync();
    c = await card();
    check(c.badge === 'Importing' && !c.bad && / Wallet: ₹8,144\.78 INR futures/.test(c.status), 'card after recovering: ' + JSON.stringify(c));
    bal = await balances();
    check(bal.cdx.tag === bal.cdxWhen && BAL_TIME.test(bal.cdx.tag) && !/failing/.test(bal.cdx.title) && !/import failing/.test(bal.books) && (bal.books.match(/· CoinDCX wallet/g) || []).length === 2, 'wallet after recovering: ' + JSON.stringify(bal));
    check(await page.evaluate(() => { state.ui.account = 'rep-coindcx-inr'; renderAll(); const on = document.getElementById('topBalLive').className.includes('emerald'); state.ui.account = 'all'; renderAll(); return on; }), 'wallet tag is not green again');
    // An hourly import that read the same wallet since dates it (lakky, 6 Dec: "right balance but it shows date outdated"),
    // once this device has synced after that run; a run it has not synced yet does not.
    const readAt = await page.evaluate(() => {
      const w = cdxWallet(acct('rep-coindcx-inr')), wt = Math.max(Date.parse(w.at) || 0, Date.parse(w.seen) || 0), was = balTimeText(wt);
      const keepRun = state.ui.cdxLastRun, keepAt = state.sync.lastAt, done = wt + 40 * 60e3, tag = () => { state.ui.account = 'rep-coindcx-inr'; renderAll(); return document.getElementById('topBalLive').innerText; };
      state.ui.cdxLastRun = { at: done - 30e3, status: 'completed', conclusion: 'success', done, url: '' };
      state.sync.lastAt = new Date(done + 60e3).toISOString();
      const synced = tag(), want = balTimeText(done);
      state.sync.lastAt = new Date(done - 60e3).toISOString();
      const notYet = tag();
      state.ui.cdxLastRun = Object.assign({}, state.ui.cdxLastRun, { conclusion: 'failure' });
      state.sync.lastAt = new Date(done + 60e3).toISOString();
      const failed = tag();
      state.ui.cdxLastRun = keepRun; state.sync.lastAt = keepAt; state.ui.account = 'all'; renderAll();
      return [synced === want, notYet === was, failed === was, synced !== was].join(' ') + ' | ' + [synced, want, notYet, was, failed].join(' / ');
    });
    check(/^true true true true/.test(readAt), 'the import\'s last read dates the wallet: ' + readAt);

    // A device saves between the import's read and write: read again, merge, nothing lost.
    inr.push(tx('B-HHH_USDT', '2026-09-20 10:00:00', 'default', 0, 1), tx('B-HHH_USDT', '2026-09-20 12:00:00', 'default', 11, 1));
    API_NET += 9; API_CLOSED += 1;
    gh.beforePut = phoneSaves;
    const conflictsBefore = gh.conflicts;
    r = await runImport();
    j = stored();
    check(r.code === 0 && r.out.startsWith('Imported 2 new rows from CoinDCX') && gh.conflicts === conflictsBefore + 1 && JSON.stringify(r.puts) === '["CoinDCX: 2 new rows"]', 'save during the import: ' + JSON.stringify(r));
    check(j.trades.some(t => t.id === 'tr-phone') && j.backtest.rows.filter(x => x.sym === 'B-HHH_USDT').length === 2, 'after the conflict: phone trade ' + j.trades.some(t => t.id === 'tr-phone') + ', HHH rows ' + j.backtest.rows.filter(x => x.sym === 'B-HHH_USDT').length);
    // A journal file over 1 MB comes without content; it is read raw.
    gh.big = true;
    const raws = gh.rawReads;
    r = await runImport();
    gh.big = false;
    check(r.code === 0 && r.out.startsWith('Up to date') && gh.rawReads === raws + 1 && !r.puts.length, 'large journal file: ' + JSON.stringify(r) + ' raw reads ' + (gh.rawReads - raws));
    // No journal file in the repo yet: says so.
    r = await runImport({ GITHUB_REPOSITORY: 'victus/empty' });
    check(r.code === 1 && /journal\.json isn't in victus\/empty \(branch main\) yet\. Turn on GitHub Sync/.test(r.out) && mock.calls.length === 0, 'no journal file: ' + JSON.stringify(r));
    // CoinDCX not answering is said plainly (no IP read: the key wasn't refused).
    mock.mode = 'blocked';
    ips = mock.ipReads;
    r = await runImport();
    check(r.code === 1 && /^::error::Could not reach CoinDCX \(.+\)\. If this keeps happening, check the server's internet\.$/.test(r.out) && mock.ipReads === ips, 'blocked: ' + JSON.stringify(r) + ', IP read ' + (mock.ipReads - ips) + ' times');
    mock.mode = 'ok';
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["CoinDCX import working again"]', 'after blocked: ' + JSON.stringify(r));

    // Without the report the API alone gives the same book (once the transaction
    // it held back by ID comes in), read the older way, with position ids.
    await sync();
    await page.evaluate(() => removeBacktestFile(state.backtest.files.find(f => f.id !== 'cdx-api').id));
    await sync();
    mock.mode = 'needIds';
    r = await runImport();
    // (The broken row has no position, so this form doesn't send it.)
    check(r.code === 0 && r.out === 'Imported 1 new row from CoinDCX' + W + F, 'import after removing the report: ' + JSON.stringify(r));
    check(mock.calls.some(x => x.path.endsWith('/positions') && x.p.margin_currency_short_name[0] === 'INR') && mock.calls.some(x => x.p.position_ids), 'position ids were not tried: ' + mock.calls.map(x => x.path).join(','));
    mock.mode = 'ok';
    await sync();
    b = await books();
    check(b.inr.n === API_CLOSED && near(b.inr.net, API_NET) && b.rows === b.api && b.journal === seed.trades.length + 1, 'API alone: ' + JSON.stringify(b));

    // A journal with only another broker's report, while the pages shift: each
    // transaction once, in a CoinDCX book of its own.
    const dhan = { id: 'dhan1', name: 'dhan.csv', sheet: 'Trades', broker: 'Dhan', importedAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', rows: 1, added: 1, net: 5, cur: 'INR', checked: true };
    const bare = { version: 1, savedAt: new Date().toISOString(), accounts: [], trades: [], signals: [], goals: [], playbook: [], aliases: {}, tombstones: {}, reviews: {}, reviewsAt: {},
      backtest: { files: [dhan], rows: [{ id: 'd1', file: 'dhan1', sym: 'RELIANCE', at: '2026-09-01 10:00:00', kind: 'order', type: 'By Order', gross: 5, settle: 0, fee: 0, net: 5, cur: 'INR' }] } };
    gh.files['victus/fresh'] = { text: JSON.stringify(bare, null, 2), sha: 'f0' };
    mock.mode = 'shift';
    r = await runImport({ GITHUB_REPOSITORY: 'victus/fresh' });
    mock.mode = 'ok';
    const fj = JSON.parse(gh.files['victus/fresh'].text), all = inr.length - 1 + usdt.length;
    const fileRec = fj.backtest.files[1] || {};
    check(r.code === 0 && r.out === `Imported ${all} new rows from CoinDCX · 1 unreadable transaction skipped` + W + F1 && fj.backtest.rows.length === all + 1 && new Set(fj.backtest.rows.map(x => x.id)).size === all + 1, 'fresh journal, shifting pages: ' + JSON.stringify(r) + ' rows ' + fj.backtest.rows.length);
    check(fileRec.broker === 'CoinDCX' && fileRec.checked === true && JSON.stringify(fj.backtest.files[0]) === JSON.stringify(dhan) && JSON.stringify(Object.assign({}, fj, { backtest: bare.backtest, savedAt: bare.savedAt })) === JSON.stringify(bare), 'journal with a Dhan report: ' + JSON.stringify(fj.backtest.files));
    // A journal that never had an upload has no backtest part yet: it is added, last, as the journal writes it.
    const none = Object.assign({}, bare);
    delete none.backtest;
    gh.files['victus/none'] = { text: JSON.stringify(none, null, 2), sha: 'n0' };
    r = await runImport({ GITHUB_REPOSITORY: 'victus/none' });
    const nj = JSON.parse(gh.files['victus/none'].text);
    check(r.code === 0 && r.out === `Imported ${all} new rows from CoinDCX · 1 unreadable transaction skipped` + W + F1 && nj.backtest && nj.backtest.rows.length === all && Object.keys(nj).pop() === 'backtest', 'journal with no uploads: ' + JSON.stringify(r) + ' ' + JSON.stringify(Object.keys(nj)));

    // CoinDCX turning the PC away stops at the first call and says so, with its IP,
    // without the page's HTML. The reason is long: the journal keeps 300
    // characters of it, and so does the file, so neither keeps rewriting it.
    mock.mode = 'forbidden';
    r = await runImport();
    const pre = 'CoinDCX refused the request (403, server IP 203.0.113.7: ';
    const said = (pre + '403 Forbidden Access denied ' + 'Request blocked. '.repeat(12)).slice(0, pre.length + 160) + "). The key is locked to one IP: if it isn't 203.0.113.7, make a CoinDCX key for 203.0.113.7 and put it in the two secrets.";
    check(r.code === 1 && r.out === '::error::' + said && mock.calls.length === 1 && JSON.stringify(r.puts) === '["CoinDCX import failed"]', 'refused by CoinDCX: ' + JSON.stringify(r) + ' after ' + mock.calls.length + ' calls');
    check(said.length > 300 && stored().backtest.files.find(f => f.id === 'cdx-api').note === said.slice(0, 300), 'long reason on the file: ' + said.length);
    s = await sync();
    r = await runImport();
    check(s.ok && r.code === 1 && !r.puts.length, 'the long reason again, after a sync: ' + JSON.stringify(s) + ' ' + JSON.stringify(r));
    mock.mode = 'ok';
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["CoinDCX import working again"]', 'after refused: ' + JSON.stringify(r));

    // The wallet moves (a deposit, say): one commit, and the journal follows it.
    // The same figure again changes nothing; a wallet CoinDCX won't show keeps the last one.
    mock.wallets[0].balance = '9000.5';
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["CoinDCX wallet balance"]' && r.out.endsWith(' · wallet INR 9144.78, USDT 82.02' + F), 'wallet moved: ' + JSON.stringify(r));
    r = await runImport();
    check(r.code === 0 && !r.puts.length, 'the same wallet again: ' + JSON.stringify(r));
    mock.mode = 'noWallet';
    r = await runImport();
    mock.mode = 'ok';
    check(r.code === 0 && r.out.endsWith(' · wallet balance not read (CoinDCX answered 404: Not found)' + F) && !r.puts.length && stored().backtest.files.find(f => f.id === 'cdx-api').wallet.INR === 9144.78, 'wallet not shown: ' + JSON.stringify(r));
    s = await sync();
    bal = await balances();
    check(s.ok && bal.inr === 9144.78 && bal.cdx.top === bal.want, 'balance after the wallet moved: ' + JSON.stringify(bal));

    // ORF's closing fill comes in on its own: one commit; synced, ORF has its prices
    // and shows as a trade no alert explains (a short; the only ORF alert is a long).
    fills.push(...orfClose);
    const F2 = F.replace('5 fills', '7 fills');
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["CoinDCX trade prices"]' && r.out.endsWith(F2) && stored().backtest.files.find(f => f.id === 'cdx-api').fills.length === 8, 'new fills: ' + JSON.stringify(r));
    s = await sync();
    v = await sigs();
    check(s.ok && /ORF\/USDT SHORT 2 .*No alert/.test(v.orphans) && !v.orf && v.strip.includes('1 taken by you'), 'a CoinDCX trade with no alert: ' + JSON.stringify(v));
    // Its row opens the trade in the Trade Inspector, like any trade. Fills changing alone
    // (no new rows) are seen too, as the trades are worked out again.
    const orf = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#signalsTableBody tr')].find(tr => tr.innerText.includes('ORF/USDT'));
      row.click();
      const out = { inspector: !document.getElementById('tradeInspectorDrawer').classList.contains('translate-x-full') && activeInspectTrade.symbol === 'ORF/USDT', side: document.getElementById('inspSide').innerText };
      closeInspector();
      const f = state.backtest.files.find(x => x.id === 'cdx-api'), all = f.fills, px = () => !!reportTrades().find(t => t.symbol === 'ORF/USDT').px;
      f.fills = all.filter(x => !(x.sym === 'B-ORF_USDT' && x.side === 'buy'));
      out.without = px();
      f.fills = all;
      out.with = px();
      state.ui.account = 'all'; renderAll();
      return out;
    });
    check(JSON.stringify(orf) === '{"inspector":true,"side":"' + orf.side + '","without":false,"with":true}' && /BUY|SHORT/.test(orf.side), 'ORF row and its prices: ' + JSON.stringify(orf));
    s = await sync();
    check(s.ok && s.changed === false, 'sync after the new fill: ' + JSON.stringify(s));
    // Fills CoinDCX won't show: said, nothing written, the ones kept stay.
    mock.fillsMode = 'none';
    r = await runImport();
    mock.fillsMode = '';
    check(r.code === 0 && r.out.endsWith(' · trade prices not read (CoinDCX answered 404: Not found)') && !r.puts.length && stored().backtest.files.find(f => f.id === 'cdx-api').fills.length === 8, 'fills not shown: ' + JSON.stringify(r));
    // Even this week's dates refused: said with CoinDCX's words, nothing written.
    mock.fillsMode = 'range';
    r = await runImport();
    mock.fillsMode = '';
    check(r.code === 0 && r.out.endsWith(' · trade prices not read (CoinDCX answered 400: From Date not in range)') && !r.puts.length, 'fill dates refused: ' + JSON.stringify(r));
    // An answer that ignores the dates (every fill for every week) still keeps each
    // one once, ORF's two alike halves included.
    mock.fillsMode = 'allDates';
    r = await runImport();
    mock.fillsMode = '';
    check(r.code === 0 && r.out.endsWith(F2.replace('7 fills', '8 fills')) && !r.puts.length, 'fill dates ignored: ' + JSON.stringify(r));

    // Every tab still draws with the API rows in.
    for (const tab of TABS) {
      const bad = await page.evaluate(t => { switchTab(t); renderAll(); const m = document.getElementById('view-' + t).innerText.match(/.{0,40}(NaN|undefined|Infinity%).{0,40}/); return m ? m[0] : ''; }, tab);
      check(!bad, `${tab} shows: ${bad}`);
    }
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  fake.close();
  try { fs.unlinkSync(summary); } catch (e) {}
  const label = 'CoinDCX import on GitHub: signed calls, journal.json, counted once with the report';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Fixes from the 11 Oct audit: a CoinDCX book with only its wallet (no starting
// balance typed) still has a % return; the month headline is coloured by its
// sign; a time-of-day card lists the report trades it counts; the ledger's book
// filter survives a re-render; the trade form refuses a stop on the wrong side.
async function fixesRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  try {
    const v = await page.evaluate(() => {
      const d = todayDay(), old = '2024-12-02';
      // An old losing trade (before this month) and this month's winner: opened 10:05, closed 11:40.
      const row = (id, at, kind, gross, fee) => ({ id, file: 'cdx-api', sym: 'B-ETH_USDT', at, kind, type: kind, gross, settle: 0, fee, net: gross - fee, cur: 'INR' });
      state.backtest = cleanBacktest({ files: [{ id: 'cdx-api', name: 'CoinDCX API', broker: 'CoinDCX', importedAt: new Date().toISOString(), cur: 'INR', wallet: { at: new Date().toISOString(), INR: 5000 } }],
        rows: [row('o1', old + ' 09:00:00', 'order', 0, 10), row('c1', old + ' 12:00:00', 'order', -3000, 10),
          row('o2', d + ' 10:05:00', 'order', 0, 5), row('c2', d + ' 11:40:00', 'order', 505, 5)] });
      ensureReportBooks(state);
      Object.assign(state.ui, { account: 'rep-coindcx-inr', allCur: 'INR', month: 'current', kpiGreenDays: false, dashSec: 'habits' });
      switchTab('dashboard'); renderAll();
      const ret = [...document.querySelectorAll('#kpiRibbon > div')].find(c => /RETURN/i.test(c.innerText)).innerText.replace(/\s+/g, ' ');
      const head = document.getElementById('activePnlDeltaText');
      const headLine = head.parentElement.innerText;
      // The 10:00 card: clicking it lists the report trade that opened then.
      const slot = [...document.querySelectorAll('#timeOfDayContainer > div')].find(c => c.innerText.includes('10:00 - 10:30'));
      slot && slot.click();
      const focused = document.getElementById('tradeLedgerTableBody').innerText;
      clearLedgerFocus();
      // Book filter in the ledger, then something re-renders.
      state.ui.account = 'all'; renderAll();
      const sel = document.getElementById('filterAccountSelect');
      sel.value = 'rep-coindcx-inr'; renderAll();
      const kept = sel.value;
      // Trade form: a long with its stop above the entry is refused.
      const said = [], realToast = toast; toast = m => said.push(m);
      openTrade(null, { accountId: state.accounts.find(a => !a.reportBroker).id, symbol: 'TEST', direction: 'long', entry: 100, exit: 101, qty: 1, stop: 102 });
      const n0 = state.trades.length;
      const saveBtn = document.getElementById('modalSheetSaveBtn');
      saveBtn && saveBtn.click();
      const refused = state.trades.length === n0;
      document.getElementById('mStop').value = '99'; document.getElementById('mExitTime').value = '11:30';
      saveBtn && saveBtn.click();
      const added = state.trades.length === n0 + 1 ? state.trades[0] : null;
      toast = realToast;
      return { ret, headLine, headCls: head.className, focused, kept, said, refused, saved: !!saveBtn, added: added && [added.stop, added.exitTime] };
    });
    // Opening balance: wallet 5000 less this month's 495 = 4505; 495 on it is +10.99%.
    check(/RETURN \+10\.99% \+₹495\.00 on ₹4,505\.00/i.test(v.ret), 'CoinDCX return from its wallet: ' + v.ret);
    check(/^Net P&L:? \+₹495\.00/.test(v.headLine) && v.headCls.includes('emerald'), 'month headline: ' + v.headLine + ' ' + v.headCls);
    check(/ETH\/USDT/.test(v.focused), 'time-of-day card lists its report trade: ' + v.focused.replace(/\s+/g, ' ').slice(0, 200));
    check(v.kept === 'rep-coindcx-inr', 'ledger book filter reset to ' + v.kept);
    check(v.saved && v.refused && v.said.some(m => /stop must be below/.test(m)), 'wrong-side stop: ' + JSON.stringify(v.said));
    check(JSON.stringify(v.added) === '[99,"11:30"]', 'trade with exit time: ' + JSON.stringify(v.added));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'audit fixes: wallet return, headline, time slot, ledger filter, trade form';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// CoinDCX trades in the size and mistake analysis. A report has no prices, but
// CoinDCX's fee is a fixed share of each order's value, so the fees give each
// trade's side and size. The fees here are built from sizes picked in this file;
// the app has to find those sizes again, and the balance before each trade is
// worked out here from the wallet, apart from the app's own sums.
async function cdxSizeRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.dismiss());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const TAKER = 0.0005 * 1.18, MAKER = 0.0002 * 1.18, WALLET = 20000;
  // [id, at, gross, fee]: a long (taker in, maker out), a short closed in two
  // parts, a trade from the old 0.1% rate, one with a fee-less close (size
  // unknown), and one whose prices come from fills only.
  const T = [
    { id: 'L', side: 'long', open: 10000, rows: [['L1', '2026-09-10 10:00:00', 0, 10000 * TAKER], ['L2', '2026-09-10 11:00:00', 150, 10150 * MAKER]] },
    { id: 'S', side: 'short', open: 20000, rows: [['S1', '2026-09-11 09:00:00', 0, 20000 * MAKER], ['S2', '2026-09-11 09:30:00', 100, 9900 * TAKER], ['S3', '2026-09-11 09:40:00', 100, 9900 * TAKER]] },
    { id: 'O', side: 'long', open: 5000, rows: [['O1', '2024-12-10 10:00:00', 0, 5000 * 0.001], ['O2', '2024-12-10 12:00:00', -100, 4900 * 0.001]] },
    { id: 'U', side: '', open: null, rows: [['U1', '2026-09-12 10:00:00', 0, 3], ['U2', '2026-09-12 10:05:00', -40, 0]] },
  ];
  const net = t => t.rows.reduce((s, r) => s + r[2] - r[3], 0);
  // By close: O, L, S, U. Balance before = wallet - every trade's net + the nets before it.
  const order = ['O', 'L', 'S', 'U'].map(id => T.find(t => t.id === id));
  const total = order.reduce((s, t) => s + net(t), 0);
  let prior = 0;
  const want = order.map(t => { const before = WALLET - total + prior; prior += net(t); return { id: t.id, side: t.side, before, x: t.open != null ? t.open / before : null }; });
  try {
    const v = await page.evaluate(({ T, WALLET }) => {
      const rows = [];
      T.forEach(t => t.rows.forEach(([id, at, gross, fee]) => rows.push({ id, file: 'cdx-api', sym: 'B-' + t.id + 'X_USDT', at, kind: 'order', type: 'By Order', gross, settle: 0, fee, net: gross - fee, cur: 'INR' })));
      state.backtest = cleanBacktest({ files: [{ id: 'cdx-api', name: 'CoinDCX API', broker: 'CoinDCX', importedAt: new Date().toISOString(), cur: 'INR', wallet: { at: new Date().toISOString(), INR: WALLET } }], rows });
      ensureReportBooks(state);
      const book = state.accounts.find(a => a.id === 'rep-coindcx-inr');
      Object.assign(book, { maxRiskPct: 1, maxNotionalX: 1, maxTradesPerDay: 0, dailyLossLimit: 0 });
      const byId = {}; reportTrades().forEach(t => { byId[t.symbol.split('X/')[0]] = t; });
      const sizes = {}; Object.keys(byId).forEach(k => { const z = byId[k].size; sizes[k] = z && { d: z.direction, open: z.open, from: z.from }; });
      // Straight from btSize: two parts that agree in every way can't tell a side.
      const flat = btSize({ closed: true, carried: false, gross: 0, legs: [{ kind: 'order', gross: 0, settle: 0, fee: 1 }, { kind: 'order', gross: 0.0000001, settle: 0, fee: 1 }] }, null, 'rep-coindcx-inr');
      const fills = btSize({ closed: true, carried: false, gross: 5, legs: [{ kind: 'order', gross: 0, settle: 0, fee: 0 }, { kind: 'order', gross: 5, settle: 0, fee: 0 }] }, { direction: 'short', entry: 2, exit: 1.9, qty: 50 }, 'rep-coindcx-inr');
      // The CoinDCX book in Analysis: Overview is the report; Size & mistakes is the journal analysis on its trades.
      Object.assign(state.ui, { account: 'rep-coindcx-inr', allCur: 'INR', anPeriod: 'all', anSec: 'report', btPair: 'all' });
      switchTab('analysis'); renderAnalysis();
      const shown = id => !document.getElementById(id).classList.contains('hidden');
      const sec = k => !document.querySelector('[data-ansec="' + k + '"]').classList.contains('hidden');
      const overview = { live: shown('anLive'), report: shown('anReport'), repSec: sec('report'), ovSec: sec('overview') };
      setAnSec('trades');
      const checks = { live: shown('anLive'), report: shown('anReport'), bar: document.getElementById('anSecBar').innerText };
      anVisible = 99; renderAnalysis();
      const table = [...document.querySelectorAll('#anBody tr')].map(tr => [...tr.children].map(td => td.innerText.trim()));
      const rows2 = analyzeTrades(statScoped()).map(x => ({ id: x.t.symbol.split('X/')[0], side: tradeSide(x.t), before: x.before, x: x.xBal, flags: x.flags }));
      const strip = [...document.querySelectorAll('#anStrip > div')].map(d => d.firstElementChild.textContent + ' ' + d.querySelector('.mono-num').textContent).join(' | ');
      // The pair picked in the report narrows the analysis too.
      state.ui.btPair = 'B-LX_USDT'; renderAnalysis();
      const onePair = document.querySelectorAll('#anBody tr').length;
      state.ui.btPair = 'all';
      // A journal book still shows only the journal analysis.
      state.ui.account = state.accounts.find(a => !a.reportBroker && a.market === 'crypto').id; renderAnalysis();
      const journal = { live: shown('anLive'), report: shown('anReport') };
      // No fills yet (CoinDCX lists them a day late): Signals still holds the trade
      // against the alerts, on the side its fees give, dated when it opened.
      const sigT = {}; signalTrades().filter(t => t.rep).forEach(t => { sigT[t.symbol.split('X/')[0]] = [t.direction, t.date, t.time]; });
      return { sizes, flat, fills, overview, checks, table, rows: rows2, strip, onePair, journal, sigT, k: fxk(book, 'USD') };
    }, { T, WALLET });
    for (const t of T) {
      const got = v.sizes[t.id];
      if (t.open == null) check(got == null, t.id + ': size should be unknown, got ' + JSON.stringify(got));
      else check(got && got.d === t.side && near(got.open, t.open) && got.from === 'fees', t.id + ': size from fees ' + JSON.stringify(got) + ' want ' + t.side + ' ' + t.open);
    }
    check(v.flat === null, 'two alike fees should not give a side: ' + JSON.stringify(v.flat));
    check(v.fills && v.fills.direction === 'short' && v.fills.from === 'fills' && near(v.fills.open, 100 / v.k), 'size from fills when fees are missing: ' + JSON.stringify(v.fills));
    check(v.overview.report && v.overview.repSec && !v.overview.ovSec, 'CoinDCX opens on its report section: ' + JSON.stringify(v.overview));
    check(v.checks.report && v.checks.live && /^Report/.test(v.checks.bar.trim()) && /Overview/.test(v.checks.bar), 'the checks run on the report book too: ' + JSON.stringify(v.checks));
    check(v.journal.live && !v.journal.report, 'journal book in Analysis: ' + JSON.stringify(v.journal));
    check(v.rows.length === 4, 'report trades analysed: ' + v.rows.length);
    for (const w of want) {
      const r = v.rows.find(x => x.id === w.id);
      if (!r) { check(false, w.id + ' not analysed'); continue; }
      check(r.side === w.side && near(r.before, w.before) && (w.x == null ? r.x == null : near(r.x, w.x, 1e-6)), w.id + ': ' + JSON.stringify(r) + ' want ' + JSON.stringify(w));
      // maxNotionalX 1: every sized trade is bigger than the balance only if x > 1.
      check((r.flags.indexOf('oversize') !== -1) === (w.x != null && w.x > 1), w.id + ' oversize flag: ' + r.flags.join());
    }
    const line = id => v.table.find(r => r[1] === id + 'X/USDT') || [];
    // The side pill, then the Auto / Manual tag (no live bot here: all Manual).
    const side = id => String(line(id)[2] || '').split(/\s+/);
    check(side('L').join(' ') === 'LONG MANUAL' && side('S').join(' ') === 'SHORT MANUAL' && side('U').join(' ') === 'REPORT MANUAL', 'side column: ' + JSON.stringify(v.table.map(r => r.slice(1, 3))));
    check(line('L')[4] === '₹10,000.00' && line('U')[4] === '—' && line('U')[5] === '—', 'position column: ' + JSON.stringify(v.table.map(r => r.slice(1, 6))));
    check(/(^| \| )TRADES CHECKED 4 \|/i.test(v.strip), 'headline: ' + v.strip);
    check(v.onePair === 1, 'pair filter in the analysis: ' + v.onePair + ' rows');
    check(JSON.stringify(v.sigT) === JSON.stringify({ O: ['long', '2024-12-10', '10:00'], L: ['long', '2026-09-10', '10:00'], S: ['short', '2026-09-11', '09:00'] }), 'report trades on Signals, side from fees: ' + JSON.stringify(v.sigT));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'CoinDCX size and mistakes: side and size from fees, balance from wallet';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// The header fits on one line on wide screens whatever book is picked, and a
// trade's review (rules kept, what went right, mistakes) is marked from the
// inspector, saved, and still there after a reload.
async function reviewRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  for (const width of [1520, 1920]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    for (const id of ['all', 'acc_nse', 'acc_cry']) {
      const h = await page.evaluate(id => { state.ui.account = id; renderAll(); const t = document.getElementById('topBalLive'); t.classList.remove('hidden'); t.innerText = '30 Sep, 12:30 PM'; document.getElementById('topBalVal').innerText = '₹88,008.57';
        const ab = document.getElementById('accountsBar'), hd = document.querySelector('header'); return { h: hd.offsetHeight, w: hd.offsetWidth, pos: getComputedStyle(hd).position, cut: ab.scrollWidth - ab.clientWidth }; }, id);
      // From 1440px (v.260, B Pro) the header is a fixed left sidebar instead of one top line.
      if (width >= 1440) check(h.pos === 'fixed' && h.w <= 240 && h.cut === 0, width + 'px, ' + id + ': header not a tidy sidebar ' + JSON.stringify(h));
      else check(h.h < 80 && h.cut === 0, width + 'px, ' + id + ': header not on one line ' + JSON.stringify(h));
    }
    await ctx.close();
  }
  // iPad portrait: the header takes two lines, so the tabs never sit on the version pill and every book shows (they slid over it, books cut to 10px).
  for (const width of [768, 820]) {
    const ctx = await browser.newContext({ viewport: { width, height: 1100 } });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const h = await page.evaluate(() => {
      const r = s => document.querySelector(s).getBoundingClientRect(), pill = r('#appVerPill'), nav = r('.top-nav'), ab = document.getElementById('accountsBar'), bal = r('.hdr-balbox');
      const over = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return { onPill: over(pill, nav), cut: ab.scrollWidth - ab.clientWidth, balIn: bal.right <= innerWidth, wide: document.documentElement.scrollWidth - innerWidth, h: document.querySelector('header').offsetHeight };
    });
    check(!h.onPill && h.cut === 0 && h.balIn && h.wide <= 0 && h.h < 120, width + 'px (iPad portrait) header: ' + JSON.stringify(h));
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(() => openInspector(allTrades().find(t => t.id === 'tr1')));
    const rows = () => page.evaluate(() => [...document.querySelectorAll('#inspChecklist button:not([data-setup]):not([data-inspby])')].map(b => b.innerText.replace(/\s+/g, ' ')));
    const before = await rows();
    await page.click('#inspChecklist button:not([data-setup]):not([data-inspby]):nth-of-type(2)'); // Risk within limit: missed -> kept
    await page.click('#inspChecklist button:not([data-setup]):not([data-inspby]):nth-of-type(1)'); // Traded a planned setup: kept -> missed
    await page.click('#inspTagsPositive button:has-text("Trailed Stop Loss")');
    await page.click('#inspTagsMistake button:has-text("FOMO Entry")');
    await page.click('#inspChecklist button:has-text("Volume spike")');
    const after = await rows();
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(300);
    const saved = await page.evaluate(() => { const t = state.trades.find(x => x.id === 'tr1'); return { rules: t.rules, pos: t.tagsPositives, mis: t.tagsMistakes, play: t.playRules, notes: t.notes }; });
    check(before.length === 7 && after.length === 7 && after[1].startsWith('✓') && after[0].startsWith('✕'), 'inspector rows: ' + JSON.stringify({ before, after }));
    check(JSON.stringify(saved.rules) === '[false,true,true,false,true]' && JSON.stringify(saved.pos) === '["Trailed Stop Loss"]' && JSON.stringify(saved.mis) === '["FOMO Entry"]'
      && saved.play['Volume spike'] === false && saved.play['Above VWAP'] === true && saved.notes === 'smoke test', 'review not saved: ' + JSON.stringify(saved));
    // Tapping a tag again takes it off.
    await page.evaluate(() => openInspector(allTrades().find(t => t.id === 'tr1')));
    await page.click('#inspTagsMistake button:has-text("FOMO Entry")');
    check(JSON.stringify(await page.evaluate(() => state.trades.find(x => x.id === 'tr1').tagsMistakes)) === '[]', 'a mistake tag did not come off');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'one-line header (two on iPad portrait), trade review marked from the inspector';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Withdrawals: money taken out is logged from the goal card, counts toward a
// "Money withdrawn" target, lowers the book's worked-out balance, syncs, and
// can be removed again.
async function tradingDayRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const t = (id, date, time, exit) => ({ id, accountId: 'acc_cry', date, exitDate: date, time, exitTime: time, symbol: 'ETHUSD', direction: 'long', entry: 100, exit, stop: 99, qty: 1, fees: 0, rules: [], updatedAt: seed.savedAt });
  const journal = Object.assign({}, seed, { trades: [
    t('late1', '2026-10-11', '22:00', 99), t('late2', '2026-10-12', '01:30', 98), t('next', '2026-10-12', '05:30', 101), t('sep', '2026-10-01', '01:00', 102),
  ], goals: [] });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(journal));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  try {
    await page.clock.setFixedTime(new Date('2026-10-12T05:15:00+05:30'));
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const look = () => page.evaluate(() => {
      const day = id => dayOf(state.trades.find(x => x.id === id));
      const days = tradingDays(statScoped()).filter(d => d.accountId === 'acc_cry').map(d => d.date + ':' + d.count + (d.breached ? '!' : '')).join(',');
      return { today: todayDay(), month: curMonthKey(), late2: day('late2'), next: day('next'), sep: day('sep'), days, stored: state.trades.find(x => x.id === 'late2').date + ' ' + state.trades.find(x => x.id === 'late2').time,
        lim: dailyLimitState('USD', 'acc_cry').hit, inMonth: monthFilter(scoped()).filter(x => x.accountId === 'acc_cry').length, goalN: goalProgress({ period: 'day', accountId: 'acc_cry' }).n };
    });
    let v = await look();
    // 05:15: still the 11th. The 01:30 trade joins the 22:00 one; together they break the $2.50 limit.
    check(v.today === '2026-10-11' && v.month === '2026-10' && v.late2 === '2026-10-11' && v.next === '2026-10-12' && v.sep === '2026-09-30' && v.stored === '2026-10-12 01:30', '05:30 day: ' + JSON.stringify(v));
    check(v.days === '2026-09-30:1,2026-10-11:2!,2026-10-12:1' && v.lim === true && v.inMonth === 3 && v.goalN === 2, '05:30 day buckets: ' + JSON.stringify(v));
    // A CoinDCX trade closed at 01:10 counts for the day before too, in its report and on the dashboard.
    const rep = await page.evaluate(() => {
      const row = (id, at, gross, fee) => ({ id, file: 'cdx-api', sym: 'B-ETH_USDT', at, kind: 'order', type: 'order', gross, settle: 0, fee, net: gross - fee, cur: 'INR' });
      state.backtest = cleanBacktest({ files: [{ id: 'cdx-api', name: 'CoinDCX API', broker: 'CoinDCX', importedAt: new Date().toISOString(), cur: 'INR' }],
        rows: [row('o1', '2026-10-11 23:50:00', 0, 5), row('c1', '2026-10-12 01:10:00', 105, 5)] });
      ensureReportBooks(state);
      const r = reportTrades()[0], b = btTrades(btState().rows)[0];
      return { date: r.date, time: r.time, day: dayOf(r), btDay: b.day };
    });
    check(rep.date === '2026-10-12' && rep.time === '01:10' && rep.day === '2026-10-11' && rep.btDay === '2026-10-11', 'report trade day: ' + JSON.stringify(rep));
    await page.evaluate(() => { state.backtest = { files: [], rows: [] }; ensureReportBooks(state); });
    // 05:45: the 12th has begun.
    await page.clock.setFixedTime(new Date('2026-10-12T05:45:00+05:30'));
    v = await look();
    check(v.today === '2026-10-12' && v.lim === false && v.goalN === 1, 'after 05:30: ' + JSON.stringify(v));
    // The setting: midnight puts every trade back on its calendar day, and survives a reload.
    await page.evaluate(() => openSettings('books'));
    check(await page.inputValue('#dayCutoffSel') === '330', 'setting does not show 05:30: ' + await page.inputValue('#dayCutoffSel'));
    await page.selectOption('#dayCutoffSel', '0');
    v = await look();
    check(v.late2 === '2026-10-12' && v.sep === '2026-10-01' && v.days === '2026-10-01:1,2026-10-11:1,2026-10-12:2', 'midnight cutoff: ' + JSON.stringify(v));
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(300);
    check(await page.evaluate(() => dayCutoff()) === 0, 'cutoff not kept after reload');
    check(await page.evaluate(() => sanitizeState({ accounts: [], trades: [], ui: { dayCutoff: 99, dayCutoffMin: 999 } }).ui.dayCutoffMin === undefined && dayCutoff() === 0), 'a bad cutoff survived the clean-up');
    // An hour saved before minutes were kept: the old 2 AM default moves to 05:30, any other hour stays.
    const old = await page.evaluate(() => { const keep = Object.assign({}, state.ui); delete state.ui.dayCutoffMin; state.ui.dayCutoff = 2; const a = dayCutoff(); state.ui.dayCutoff = 4; const b = dayCutoff(); state.ui = keep; return [a, b]; });
    check(old[0] === 330 && old[1] === 240, 'old hour setting: ' + JSON.stringify(old));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'trading day rolls over at 05:30 (00:00 UTC)';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Goal planner: target, days and trades a day in; per day, per trade and trades in all out.
async function goalPlannerRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  for (const vp of [{ width: 1366, height: 900 }, { width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ viewport: vp });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(vp.width + 'px page error: ' + (e.stack || e.message)));
    // A goal needs trading days left: near a month's end there are none, and before the
    // day's cutoff on the 1st the trading day is still last month's. Run as of the 15th, noon.
    { const d = new Date(); d.setDate(15); d.setHours(12, 0, 0, 0); await page.clock.setFixedTime(d); }
    try {
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(300);
      await page.evaluate(() => { switchTab('calculator'); state.ui.allCur = 'INR'; renderAll(); switchTab('calculator'); calcUpdate({ view: 'planner', accountId: 'acc_nse' }); });
      await page.selectOption('#gpGoal', 'custom');
      await page.fill('#gpTarget', '600'); await page.fill('#gpDays', '2'); await page.fill('#gpTrades', '3');
      const out = await page.innerText('#gpPlan');
      check(/PER DAY[\s\S]*₹300\.00/i.test(out) && /PER TRADE[\s\S]*₹100\.00/i.test(out) && /TRADES IN ALL\s*6\b/i.test(out) && /6 trades × ₹100\.00 = ₹600\.00/.test(out), vp.width + 'px 600 in 2 days at 3 a day: ' + JSON.stringify(out));
      // Uneven numbers: 1000 over 3 days at 2 a day.
      await page.fill('#gpTarget', '1000'); await page.fill('#gpDays', '3'); await page.fill('#gpTrades', '2');
      const out2 = await page.innerText('#gpPlan');
      check(/₹333\.33/.test(out2) && /₹166\.67/.test(out2) && /TRADES IN ALL\s*6\b/i.test(out2), vp.width + 'px 1000 in 3 days at 2 a day: ' + JSON.stringify(out2));
      // Target as % of capital: 10% of the balance, and switching back converts it to the amount.
      await page.click('#gpUnitPct');
      await page.fill('#gpTarget', '10');
      const pc = await page.evaluate(() => { const B = gpContext().balance; return { B, want: +(B * 0.1).toFixed(2), plan: document.getElementById('gpPlan').innerText, hint: document.getElementById('gpTargetHint').innerText, money: calcMoney(+(B * 0.1).toFixed(2), viewCur()) }; });
      check(pc.B > 0 && pc.plan.includes(pc.money) && pc.hint.includes(pc.money) && pc.hint.includes('10% of'), vp.width + 'px 10% of capital: ' + JSON.stringify(pc));
      await page.click('#gpUnitAmt');
      check(+(await page.inputValue('#gpTarget')) === pc.want && (await page.innerText('#gpTargetHint')).includes('10% of your'), vp.width + 'px % back to amount: ' + await page.inputValue('#gpTarget'));
      await page.fill('#gpTarget', '1000');
      // Advanced stays folded (and empty) until opened, then shows the edge check.
      check(await page.evaluate(() => !document.getElementById('gpAdvanced').open && document.getElementById('gpAdvOut').innerHTML === ''), vp.width + 'px advanced not folded');
      await page.click('#gpAdvanced summary');
      await page.waitForTimeout(100);
      const adv = await page.innerText('#gpAdvOut');
      check(/Position needed per trade/i.test(adv) && /₹166\.67/.test(adv), vp.width + 'px advanced plan: ' + adv.slice(0, 200));
      // Picking a goal fills in what is left and the trading days; typing a target goes back to your own.
      await page.selectOption('#gpGoal', 'g1');
      const g = await page.evaluate(() => { const gl = gpMoneyGoals().find(x => x.id === 'g1'); return { need: +Math.max(0, gl.target - goalProgress(gl).net).toFixed(2), days: goalDaysLeft(gl), t: document.getElementById('gpTarget').value, d: document.getElementById('gpDays').value }; });
      check(+g.t === g.need && +g.d === g.days, vp.width + 'px goal fill: ' + JSON.stringify(g));
      // The planner follows the header's ₹ / $ (the calculator has no switch of its own).
      check(await page.evaluate(() => !document.getElementById('calcCurrencySeg')), vp.width + 'px calculator still has its own currency switch');
      for (const c of ['USD', 'INR']) {
        await page.evaluate(() => { const g1 = state.goals.find(x => x.id === 'g1'); g1.target = g1.targets.net_pnl = 100000; calcUpdate({ accountId: '' }); gpSet('gpGoalId', 'g1'); });
        // The header's own button, clicked while the calculator is open.
        await page.click('#accountsBar button[data-cur="' + c + '"]');
        const mix = await page.evaluate(c => { const g0 = state.goals.find(x => x.id === 'g1'); return { want: +Math.max(0, goalTargetIn(g0, 'net_pnl', c) - goalProgress(g0, c).net).toFixed(2), t: +document.getElementById('gpTarget').value, sym: document.getElementById('gpCur').innerText, calc: calcSettings().currency, plan: document.getElementById('gpOut').innerText }; }, c);
        const sym = c === 'INR' ? '₹' : '$', other = c === 'INR' ? '$' : '₹';
        check(mix.want > 0 && mix.t === mix.want && mix.sym === sym && mix.calc === c && mix.plan.includes(sym) && !mix.plan.includes(other), vp.width + 'px header ' + c + ': ' + JSON.stringify(mix));
      }
      // A linked book's balance converts too: the ₹1,00,000 book in dollars.
      const conv = await page.evaluate(() => { state.ui.allCur = 'USD'; renderAll(); switchTab('calculator'); calcApplyAccount('acc_nse'); const s = calcSettings(); return { cur: s.currency, cap: s.capital, want: +(calcAccountBalance(acct('acc_nse')) / fxRate(acct('acc_nse'))).toFixed(2) }; });
      check(conv.cur === 'USD' && conv.cap === conv.want, vp.width + 'px linked book not converted: ' + JSON.stringify(conv));
      await page.evaluate(() => { state.ui.allCur = 'INR'; renderAll(); switchTab('calculator'); calcUpdate({ accountId: '' }); });
      await page.fill('#gpTarget', '900');
      check(await page.inputValue('#gpGoal') === 'custom' && await page.inputValue('#gpTarget') === '900', vp.width + 'px typing a target did not switch to own target');
      // Kept after a reload, advanced still open.
      await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(300);
      await page.evaluate(() => switchTab('calculator'));
      check(await page.inputValue('#gpTarget') === '900' && await page.evaluate(() => document.getElementById('gpAdvanced').open), vp.width + 'px not kept after reload');
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (vp.width > 640) for (const w of [1366, 1024]) {
        await page.setViewportSize({ width: w, height: 900 });
        const hh = await page.evaluate(() => document.querySelector('header').offsetHeight);
        check(hh < 80, w + 'px header not on one line: ' + hh);
      }
      check(wide <= 1, vp.width + 'px page scrolls sideways by ' + wide);
    } catch (e) {
      errs.push(vp.width + 'px threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
    }
    await ctx.close();
  }
  const label = 'goal planner: per day, per trade, trades in all';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

async function withdrawRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const before = await page.evaluate(() => {
      state.goals.push({ id: 'gw', title: 'Bank it', target: 1000, metric: 'withdraw', targets: { withdraw: 1000, net_pnl: 50 }, period: 'month', accountId: 'acc_nse' });
      state.ui.goalIdx = state.goals.length - 1; state.ui.account = 'acc_nse'; save(); switchTab('dashboard'); renderAll();
      return { bal: bookBalance(acct('acc_nse')), start: balanceAtStart(acct('acc_nse'), todayDay()) };
    });
    await page.click('button:has-text("Withdraw")');
    await page.waitForSelector('#modalSheet:not(.hidden)');
    await page.selectOption('#wdAcc', 'acc_nse');
    await page.fill('#wdAmt', '400');
    await page.fill('#wdNote', 'payout');
    await page.click('#modalSheetSaveBtn');
    const after = await page.evaluate(() => {
      const g = state.goals.find(x => x.id === 'gw'); state.ui.goalFocus = { gw: 'withdraw' }; updateGoalDisplays();
      const sp = syncPayload(state), back = sanitizeState(JSON.parse(JSON.stringify(sp)));
      return { bal: bookBalance(acct('acc_nse')), start: balanceAtStart(acct('acc_nse'), todayDay()), got: goalWithdrawn(g, 'INR'), card: document.getElementById('goalCurrent').innerText,
        chip: document.getElementById('goalChips').innerText.replace(/\s+/g, ' '), synced: (sp.withdrawals || []).length, back: back.withdrawals.length, note: (state.withdrawals[0] || {}).note };
    });
    check(Math.abs(after.bal - (before.bal - 400)) < 1e-6 && Math.abs(after.start - before.start) < 1e-6 && after.got === 400 && after.card.includes('400') && /withdrawn/i.test(after.chip)
      && after.synced === 1 && after.back === 1 && after.note === 'payout', 'withdrawal: ' + JSON.stringify({ before, after }));
    // A withdrawal deleted here stays deleted when an older copy comes back from GitHub.
    await page.click('button:has-text("Withdraw")');
    await page.waitForSelector('#modalSheet:not(.hidden)');
    const old = await page.evaluate(() => JSON.parse(JSON.stringify(state.withdrawals)));
    await page.click('#wdList [data-wdrm]');
    await page.waitForTimeout(200);
    const gone = await page.evaluate(old => { closeModalSheet(); const m = mergeState(JSON.parse(JSON.stringify(state)), { accounts: state.accounts, trades: [], withdrawals: old });
      return { left: state.withdrawals.length, merged: m.withdrawals.length, bal: bookBalance(acct('acc_nse')) }; }, old);
    check(gone.left === 0 && gone.merged === 0 && Math.abs(gone.bal - before.bal) < 1e-6, 'removing a withdrawal: ' + JSON.stringify(gone));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'withdrawals: logged, counted toward the goal, in the balance, synced, removable';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Delta's wallet figure comes from the PC's import (journal.json `deltaBalance`),
// never from a key in the browser: every device shows it, the header says how
// old it is, an older figure never replaces a newer one. A Delta key an older
// build saved can be copied into GitHub's secrets, and goes once the PC import works.
async function deltaShareRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const deltaAsks = [];
  const open = async (vp, s) => {
    const ctx = await browser.newContext({ viewport: vp });
    await ctx.route(url => !url.href.startsWith(base), r => { if (/delta\.exchange\/v2\/(wallet|fills)/.test(r.request().url())) deltaAsks.push(r.request().url()); return r.abort(); });
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s || seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
    page.on('dialog', d => d.accept());
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    return { ctx, page };
  };
  const phone = await open({ width: 390, height: 844 });
  try {
    const at = await phone.page.evaluate(() => Date.now());
    const p = await phone.page.evaluate(at => Object.assign(syncPayload(state), { deltaBalance: { value: 0.01, field: 'net equity', at: at - 20 * 60e3 } }), at);
    const got = await phone.page.evaluate(p => {
      const before = bookBalance(acct(deltaAccountId()));
      state = mergeState(state, p); adoptSyncedBalance(); save();
      state.ui.account = deltaAccountId(); renderAll(); applyLiveBalance();
      const tag = document.getElementById('topBalLive');
      // An older figure from GitHub never replaces the newer one held here.
      const stale = mergeState(JSON.parse(JSON.stringify(state)), Object.assign({}, p, { deltaBalance: { value: 33.23, field: 'net equity', at: p.deltaBalance.at - 3600e3 } }));
      return { before, after: bookBalance(acct(deltaAccountId())), top: document.getElementById('topBalVal').innerText, tag: tag.classList.contains('hidden') ? '' : tag.innerText,
        when: balTimeText(p.deltaBalance.at), green: tag.className.includes('emerald'), title: tag.title, stale: stale.delta.liveBalance.value, key: !!(state.delta && state.delta.key) };
    }, p);
    check(got.after === 0.01 && got.before !== 0.01 && got.top.includes('0.01') && got.tag === got.when && /^\d{1,2} [A-Z][a-z]{2}, \d{1,2}:\d{2} [AP]M$/.test(got.tag) && got.green && /by your server's import/.test(got.title) && got.stale === 0.01 && !got.key,
      'phone after sync: ' + JSON.stringify(got));
    // Three hours with nothing newer (PC off): still shown, marked last known.
    const old = await phone.page.evaluate(() => { liveDeltaBalance = Object.assign({}, liveDeltaBalance, { at: Date.now() - 3 * 3600e3 }); applyLiveBalance(); const t = document.getElementById('topBalLive');
      switchTab('data'); renderAll(); const books = document.getElementById('booksList').innerText.replace(/\s+/g, ' '); switchTab('dashboard');
      return { tag: t.innerText, when: balTimeText(liveDeltaBalance.at), amber: t.className.includes('amber'), title: t.title, books,
        // Fixed instants, worked out by hand: 15:00 UTC is 8:30 PM in India; 18:45 UTC is past midnight there; ISO strings too; nothing for junk.
        fixed: [balTimeText(Date.UTC(2026, 10, 14, 15, 0)), balTimeText(Date.UTC(2026, 10, 14, 18, 45)), balTimeText('2026-11-11T14:43:45.506Z'), balTimeText(Date.UTC(2026, 0, 1, 6, 30)), balTimeText('junk'), balTimeText(undefined), balTimeText(0)] };
    });
    check(old.tag === old.when && old.amber && /^Nothing newer since /.test(old.title) && /is the server's import running\?/.test(old.title) && old.books.includes('· Delta wallet from ' + old.when) && !/last known/i.test(old.books), 'old figure: ' + JSON.stringify(old));
    check(JSON.stringify(old.fixed) === JSON.stringify(['14 Nov, 8:30 PM', '15 Nov, 12:15 AM', '11 Nov, 8:13 PM', '1 Jan, 12:00 PM', '', '', '']), 'balance time text: ' + JSON.stringify(old.fixed));
    // All books: the total is as old as its oldest stale part (amber); none stale, the newest read (green).
    const mix = await phone.page.evaluate(() => {
      const real = cdxWallet, deltaAt = liveDeltaBalance.at, now = Date.now(), H = 3600e3;
      state.ui.account = 'all'; renderAll();
      const other = viewBooks().find(a => a.id !== deltaAccountId());
      const run = (dAgo, w) => {
        liveDeltaBalance = Object.assign({}, liveDeltaBalance, { at: now - dAgo });
        cdxWallet = a => other && a.id === other.id ? Object.assign({ value: 100, note: w.old ? 'x' : '' }, w) : null;
        applyLiveBalance(); const t = document.getElementById('topBalLive');
        return [t.innerText, t.className.includes('amber') ? 'amber' : 'green'];
      };
      const iso = ago => new Date(now - ago).toISOString();
      const out = {
        other: !!other,
        // The old one is named (lakky, 6 Dec: All accounts read "25 Nov, 6:15 PM", Delta's last read beside today's CoinDCX).
        deltaOld: [run(3 * H, { at: iso(48 * H), seen: iso(10 * 60e3), old: false }), ['Delta ' + balTimeText(now - 3 * H), 'amber']],
        cdxOld: [run(20 * 60e3, { at: iso(48 * H), seen: iso(5 * 60e3), old: true }), ['CoinDCX ' + balTimeText(now - 48 * H), 'amber']],
        bothOk: [run(20 * 60e3, { at: iso(48 * H), seen: iso(5 * 60e3), old: false }), [balTimeText(now - 5 * 60e3), 'green']],
        bothOld: [run(3 * H, { at: iso(48 * H), seen: iso(1 * H), old: true }), ['CoinDCX ' + balTimeText(now - 48 * H), 'amber']],
        noDate: [run(20 * 60e3, { at: undefined, seen: undefined, old: true }), ['LAST KNOWN', 'amber']]
      };
      cdxWallet = real; liveDeltaBalance = Object.assign({}, liveDeltaBalance, { at: deltaAt }); state.ui.account = deltaAccountId(); renderAll(); applyLiveBalance();
      return out;
    });
    check(mix.other && ['deltaOld', 'cdxOld', 'bothOk', 'bothOld', 'noDate'].every(k => JSON.stringify(mix[k][0]) === JSON.stringify(mix[k][1])), 'balance time with Delta and CoinDCX: ' + JSON.stringify(mix));
    // The phone keeps it after a reload.
    await phone.page.reload({ waitUntil: 'load' }); await phone.page.waitForTimeout(300);
    const kept = await phone.page.evaluate(() => bookBalance(acct(deltaAccountId())));
    check(kept === 0.01, 'phone after reload: ' + kept);

    // A PC with a key from an older build, the PC import not set up yet: no key boxes,
    // the key is never used here, and the steps offer it for copying into the secrets.
    const sync = { token: 'gh-token', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
    const pc = await open({ width: 1366, height: 900 }, Object.assign({}, seed, { sync, delta: { key: 'dk-OLD', secret: 'ds-OLD', lastAt: '2026-10-26T10:00:00Z', lastFillTime: 5, liveBalance: { value: 0.02, field: 'net equity', at: Date.now() - 3600e3 } } }));
    await pc.ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    await pc.page.waitForTimeout(2500);
    const v = await pc.page.evaluate(() => { openSettings('connect'); renderDataView(); return {
      boxes: !!document.getElementById('deltaKeyInput') || !!document.getElementById('deltaSecretInput') || /Test & Connect|Import Full History/.test(document.body.innerText),
      badge: document.getElementById('deltaStatusBadge').innerText, steps: document.getElementById('dxPcSteps').innerText, key: state.delta.key,
      inSync: JSON.stringify(syncPayload(state)).includes('dk-OLD') || JSON.stringify(syncPayload(state)).includes('ds-OLD'), live: liveDeltaBalance && liveDeltaBalance.value }; });
    check(!v.boxes && v.badge === 'Not set up' && /Saved on this device:\s*Copy key\s*Copy secret/.test(v.steps) && v.key === 'dk-OLD' && !v.inSync && v.live === 0.02, 'old key, PC not set up: ' + JSON.stringify(v));
    check(!deltaAsks.length, 'the browser still asked Delta with a key: ' + deltaAsks.join(' '));
    await pc.page.click('#dxOldKey button:has-text("Copy secret")');
    await pc.page.waitForTimeout(200);
    check((await pc.page.evaluate(() => navigator.clipboard.readText())) === 'ds-OLD', 'Copy secret did not copy the secret');
    await pc.page.click('#dxOldKey button:has-text("Copy key")');
    await pc.page.waitForTimeout(200);
    check((await pc.page.evaluate(() => navigator.clipboard.readText())) === 'dk-OLD', 'Copy key did not copy the key');
    // A failed PC run (IP refused) keeps it; the first good one deletes it from this device.
    let k = await pc.page.evaluate(() => { state.deltaImport = { lastFillTime: 0, openPositions: {}, note: 'Delta refused the IP', updatedAt: new Date().toISOString() }; renderDataView(); return state.delta.key || ''; });
    check(k === 'dk-OLD', 'a failed PC run deleted the key');
    k = await pc.page.evaluate(() => { state.deltaImport = { lastFillTime: 9, openPositions: {}, updatedAt: new Date().toISOString() }; renderDataView();
      return { key: state.delta.key || '', sec: state.delta.secret || '', stored: localStorage.getItem('tapeAndTarget.v2').includes('dk-OLD'), live: state.delta.liveBalance && state.delta.liveBalance.value, steps: document.getElementById('dxPcSteps').innerText, badge: document.getElementById('deltaStatusBadge').innerText }; });
    check(!k.key && !k.sec && !k.stored && k.live === 0.02 && k.steps === '' && k.badge === 'Importing', 'PC import works, old key kept: ' + JSON.stringify(k));
    await pc.ctx.close();
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await phone.ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Delta from the PC only: balance on every device, no key boxes, old key copied then deleted');
  errs.forEach(e => { console.log('     ' + e); failures.push('delta share: ' + e); });
}

// A device whose alerts were never loaded by hand still gets them: the journal
// reads the scanner's files itself on opening, so a trade taken off a fresh
// alert matches it. A second look at Signals inside 15 minutes reads nothing.
async function alertRefreshRun(seed) {
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  // Noon IST two days ago, so the trade 20 min later never crosses midnight (a run near midnight IST failed).
  const at = Math.floor((Date.now() + 5.5 * 3600e3) / 864e5) * 864e5 - 5.5 * 3600e3 + 12 * 3600e3 - 2 * 864e5, ist = new Date(at + 5.5 * 3600e3).toISOString();
  const tradeTime = new Date(at + 5.5 * 3600e3 + 20 * 60e3).toISOString();
  const line = JSON.stringify({ delivered_at_utc: new Date(at).toISOString(), symbol: 'SOLUSDT', exchange: 'bitunix', timeframe: '4h', side: 'long', zone_type: 'demand',
    alert_price: 150.2, level: 149, zone_bottom: 149, zone_top: 150, body_entry: 150, planned_entry: 150, stop_price: 148.5, score: 8,
    message: '**SOL | BUY | 4H**\nPrice 150.20\nEntry 150 · SL 148.5', trade_id: 'smoke-sol-1' });
  let hits = 0;
  await ctx.route(url => !url.href.startsWith(base), async r => {
    const u = r.request().url();
    if (!u.includes('/scanner-runtime-state/')) return r.abort();
    hits++;
    const f = u.split('/').pop().split('?')[0];
    return r.fulfill({ status: 200, body: f === 'crypto_alert_records.jsonl' ? line + '\n' : f.endsWith('.json') ? '{}' : '' });
  });
  const trade = { id: 'trSol', accountId: 'acc_cry', date: tradeTime.slice(0, 10), exitDate: tradeTime.slice(0, 10), time: tradeTime.slice(11, 16), exitTime: tradeTime.slice(11, 16),
    symbol: 'SOLUSD', direction: 'long', entry: 150, exit: 151.5, stop: 148.5, qty: 1, fees: 0, leverage: 10, setup: '', rules: [], notes: '', updatedAt: new Date().toISOString() };
  const seeded = Object.assign({}, seed, { trades: seed.trades.concat([trade]) });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => (state.signals || []).length > 0, null, { timeout: 8000 });
    const got = await page.evaluate(() => { const pr = matchSignals('zone').find(x => x.signal.symbol && /SOL/.test(x.signal.symbol)); return { n: state.signals.length, date: pr && pr.signal.date, time: pr && pr.signal.time, trade: pr && pr.trade && pr.trade.id }; });
    check(got.n === 1, 'alerts loaded on opening: ' + got.n);
    check(got.date === ist.slice(0, 10) && got.time === ist.slice(11, 16), 'alert date/time not in IST: ' + JSON.stringify(got) + ' want ' + ist.slice(0, 16));
    check(got.trade === 'trSol', 'trade did not match the fresh alert: ' + JSON.stringify(got));
    const before = hits;
    await page.evaluate(() => switchTab('signals')); await page.waitForTimeout(400);
    check(hits === before, 'read the scanner again inside 10 minutes: ' + (hits - before) + ' more requests');
    const fresh = await page.evaluate(() => document.getElementById('sigFresh').innerText);
    check(/^Newest alert /.test(fresh), 'freshness line: ' + JSON.stringify(fresh));
    // A reload keeps them, and does not add the same alert twice.
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(300);
    const after = await page.evaluate(() => { state.ui.sigAutoAt = 0; return autoRefreshAlerts().then(() => state.signals.length); });
    check(after === 1, 'alerts after reload and a second read: ' + after);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Scanner alerts load by themselves and match a fresh trade');
  errs.forEach(e => { console.log('     ' + e); failures.push('alert refresh: ' + e); });
}

// 30m S/R zones are gone (lakky, 2026-10-27) and the zone backtest rebuilt under
// today's rules replaces every zone alert before its cutoff: a 30m row, an old 4H
// row and a stored 30m signal all go; rebuilt 4H / 1D rows and a live 4H row after
// the cutoff stay; a rebuilt fill inside a US news window is left out; fib alerts
// and hand-pasted signals are untouched.
async function zoneRebuildRun(seed) {
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const H = 3600e3, now = Date.now(), cutoff = now - 2 * 24 * H;
  const isoAt = t => new Date(t).toISOString(), ist = t => new Date(t + 5.5 * H).toISOString().replace('Z', '+05:30');
  const fin = (sym, tf, t, extra) => JSON.stringify(Object.assign({ market: 'CRYPTO', timeframe: tf, date: ist(t).slice(0, 10), symbol: sym, side: 'long',
    trade_id: sym + tf + t, alert_time: ist(t), filled: true, outcome: 'SL', final_result: 'SL', net_realized_r: -1.1, alert_price: 100, stop_price: 99,
    planned_entry: 100, zone_bottom: 99.5, zone_top: 100 }, extra || {}));
  const files = {
    'daily_backtest_finalized_records.jsonl': [fin('OLD30USD', '30m', cutoff - 30 * H), fin('OLD4HUSD', '4h', cutoff - 30 * H), fin('LIVE4HUSD', '4h', cutoff + 5 * H)].join('\n'),
    'zone_rebuild_4h.jsonl': [fin('RB4HUSD', '4h', cutoff - 20 * H, { rebuild: true }), fin('NEWSUSD', '4h', cutoff - 19 * H, { rebuild: true, news_window: true })].join('\n'),
    'zone_rebuild_htf.jsonl': JSON.stringify({ market: 'crypto', symbol: 'RBDAYUSD', tf: '1d', price: 101, kind: 'zone', plan: { side: 'long', entry: 100, sl: 99 },
      zone_bottom: 99.5, zone_top: 100, id: 'zone|RBDAYUSD|1d@1|rb', key: 'zone|RBDAYUSD|1d', sent_ts: Math.floor((cutoff - 40 * H) / 1000), rebuild: true }),
    'zone_rebuild_htf_results.json': JSON.stringify({ 'zone|RBDAYUSD|1d@1|rb': { outcome: '2R', filled: true, resolved: true, r1: true, r2: true, sl: false, be: false } }),
    'zone_rebuild_meta.json': JSON.stringify({ since: isoAt(cutoff - 50 * 24 * H), cutoff: isoAt(cutoff), built_at: isoAt(cutoff) }),
    'fib_trendline_alert_records.jsonl': [
      JSON.stringify({ market: 'crypto', symbol: 'FIBUSD', tf: '4h', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
        id: 'fib|FIBUSD@1', sent_ts: Math.floor((cutoff - 30 * H) / 1000) }),
      JSON.stringify({ market: 'crypto', symbol: 'LFIBUSD', tf: '4h', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
        id: 'fib|LFIBUSD@1', sent_ts: Math.floor((cutoff + 3 * H) / 1000) })].join('\n'),
    'fibtl_rebuild_records.jsonl': JSON.stringify({ market: 'crypto', symbol: 'RBFIBUSD', tf: '1d', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
      id: 'fib|RBFIBUSD@1|rb', key: 'fib|RBFIBUSD', sent_ts: Math.floor((cutoff - 30 * H) / 1000), rebuild: true }),
    'fibtl_rebuild_results.json': JSON.stringify({ 'fib|RBFIBUSD@1|rb': { outcome: 'SL', filled: true, resolved: true, r1: false, r2: false, sl: true, be: false } }),
    'fibtl_rebuild_meta.json': JSON.stringify({ cutoff: isoAt(cutoff), built_at: isoAt(cutoff) }),
  };
  await ctx.route(url => !url.href.startsWith(base), async r => {
    const u = r.request().url();
    if (!u.includes('/scanner-runtime-state/')) return r.abort();
    const f = u.split('/').pop().split('?')[0];
    return r.fulfill({ status: 200, body: files[f] != null ? files[f] + '\n' : f.endsWith('.json') ? '{}' : '' });
  });
  const d = ist(cutoff - 60 * H).slice(0, 10);
  const signals = [
    { id: 's30', key: 'SOL|x|30m|long', date: d, time: '10:00', symbol: 'SOL', side: 'long', market: 'CRYPTO', timeframe: '30m', channel: 'CRYPTO 30m', srcRank: 3 },
    { id: 'sOld', key: 'ETH|x|4h|long', date: d, time: '10:00', symbol: 'ETH', side: 'long', market: 'CRYPTO', timeframe: '4h', channel: 'CRYPTO 4h', srcRank: 3 },
    { id: 'sHand', date: d, time: '11:00', symbol: 'HAND', side: 'long', channel: 'CRYPTO 30M' },
  ];
  const seeded = Object.assign({}, seed, { signals });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => (state.signals || []).some(g => g.symbol === 'RB4HUSD'), null, { timeout: 8000 });
    const syms = await page.evaluate(() => state.signals.map(g => g.symbol).sort().join(','));
    check(syms === 'HAND,LFIBUSD,LIVE4HUSD,RB4HUSD,RBDAYUSD,RBFIBUSD', 'signals after the rebuild: ' + syms);
    const day = await page.evaluate(() => { const g = state.signals.find(x => x.symbol === 'RBDAYUSD'); return g && [g.channel, g.outcome, g.rb]; });
    check(day && day[0] === 'CRYPTO 1D' && day[1] === '+2R' && day[2] === true, 'rebuilt 1D zone: ' + JSON.stringify(day));
    // A second read changes nothing.
    const again = await page.evaluate(() => { state.ui.sigAutoAt = 0; return autoRefreshAlerts().then(() => state.signals.length); });
    check(again === 6, 'signals after a second read: ' + again);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + '30m zones dropped, rebuilt zone / fib / trendline backtest replaces old alerts');
  errs.forEach(e => { console.log('     ' + e); failures.push('zone rebuild: ' + e); });
}

// While the journal stays open it keeps reading the scanner by itself (every 10
// minutes, 2 after a failed read), and starts GitHub's CoinDCX import once the
// last run is an hour old, so the wallet balance stays fresh.
async function autoKeepRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  let scanner = 0, scanDown = false, lastRun = null, runReads = 0, dispatched = [], dispatchStatus = 204;
  await ctx.route(url => !url.href.startsWith(base), async r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) {
      scanner++;
      if (scanDown) return r.fulfill({ status: 503, body: '' });
      return r.fulfill({ status: 200, body: u.split('?')[0].endsWith('.json') ? '{}' : '' });
    }
    if (u.startsWith('https://api.github.com/repos/victus/sync/actions/workflows/coindcx.yml/runs')) {
      runReads++;
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ workflow_runs: lastRun ? [{ created_at: lastRun }] : [] }) });
    }
    if (u === 'https://api.github.com/repos/victus/sync/actions/workflows/coindcx.yml/dispatches' && r.request().method() === 'POST') {
      dispatched.push({ body: r.request().postData(), auth: (await r.request().allHeaders()).authorization });
      return r.fulfill({ status: dispatchStatus, headers: { 'Access-Control-Allow-Origin': '*' }, body: dispatchStatus === 204 ? '' : '{"message":"Resource not accessible by personal access token"}' });
    }
    return r.abort();
  });
  const now = Date.parse('2026-10-22T10:00:00Z');
  const cdx = { files: [{ id: 'cdx-api', name: 'CoinDCX API', broker: 'CoinDCX', importedAt: new Date(now).toISOString(), cur: 'INR', wallet: { at: new Date(now).toISOString(), INR: 5000 } }], rows: [] };
  const seeded = Object.assign({}, seed, { backtest: cdx, sync: { token: 'gh-token', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' } });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  await page.clock.install({ time: now });
  lastRun = new Date(now - 20 * 60e3).toISOString();   // GitHub ran it 20 min ago
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.clock.runFor(5000);
    await page.waitForTimeout(300);
    check(scanner > 0, 'scanner not read on opening');
    check(runReads === 1 && dispatched.length === 0, 'import started though GitHub ran it 20 min ago: ' + JSON.stringify({ runReads, dispatched }));
    // 9 minutes on: nothing due yet. 11 minutes on: the scanner is read again.
    let before = scanner;
    await page.clock.runFor(9 * 60e3); await page.waitForTimeout(200);
    check(scanner === before, 'scanner read again inside 10 minutes: ' + (scanner - before));
    await page.clock.runFor(2 * 60e3); await page.waitForTimeout(300);
    check(scanner > before, 'scanner not read again after 10 minutes while open');
    // The scanner is down: the line says so, and it tries again 2 minutes later.
    scanDown = true; before = scanner;
    await page.clock.runFor(11 * 60e3); await page.waitForTimeout(300);
    const down = await page.evaluate(() => document.getElementById('sigFresh').innerText);
    check(scanner > before && /couldn't reach the scanner/.test(down), 'failed read not shown: ' + JSON.stringify(down));
    scanDown = false; before = scanner;
    await page.clock.runFor(3 * 60e3); await page.waitForTimeout(300);
    const up = await page.evaluate(() => document.getElementById('sigFresh').innerText);
    check(scanner > before && !/couldn't reach/.test(up), 'no retry 2 minutes after a failed read: ' + JSON.stringify(up));
    // An hour after GitHub's last run, the journal starts it itself, with the sync token.
    check(dispatched.length === 0, 'import started before the hour: ' + dispatched.length);
    await page.clock.runFor(30 * 60e3); await page.waitForTimeout(300);
    check(dispatched.length === 1 && JSON.parse(dispatched[0].body).ref === 'main' && dispatched[0].auth === 'Bearer gh-token', 'import not started an hour after the last run: ' + JSON.stringify(dispatched));
    // And not again for the next hour, even though the run list still shows the old run.
    await page.clock.runFor(40 * 60e3); await page.waitForTimeout(300);
    check(dispatched.length === 1, 'import started twice inside an hour: ' + dispatched.length);
    // A token without Actions access: the CoinDCX card says what to give it.
    dispatchStatus = 403;
    await page.clock.runFor(15 * 60e3);
    // The start is a few fetches through the test's routes: on a busy runner 300 ms was not
    // always enough for the second one to land. Wait for it (up to 5 s), then for the card.
    for (let i = 0; i < 50 && dispatched.length < 2; i++) await page.waitForTimeout(100);
    let card = '';
    for (let i = 0; i < 50; i++) {
      card = await page.evaluate(() => { switchTab('data'); renderDataView(); return document.getElementById('cdxStatus').innerText; });
      if (/GitHub said 403/.test(card)) break;
      await page.waitForTimeout(100);
    }
    check(dispatched.length === 2 && /GitHub said 403/.test(card) && /Actions: Read and write/.test(card), 'card after a refused start: ' + JSON.stringify({ n: dispatched.length, card }));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Alerts and the CoinDCX import keep refreshing while the journal stays open');
  errs.forEach(e => { console.log('     ' + e); failures.push('auto keep: ' + e); });
}

// tools/delta-import.mjs, the Delta import that runs on lakky's PC (Delta only
// answers a key from its whitelisted IPs, and the phone's keeps changing). It
// runs here against a fake Delta, which checks every signature the way Delta
// documents it (HMAC-SHA256 hex of GET + timestamp + path + query), and a fake
// GitHub holding journal.json. The trades it builds must be the ones the
// journal's own in-page import builds from the same fills, each order once.
async function deltaImportRun(seed) {
  const KEY = 'dx-key-1', SECRET = 'dx-secret-2', REPO = 'victus/sync';
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const mock = { fills: [], txs: [], calls: [], bad: [], refuse: null, ip: '203.0.113.9', ipReads: 0, equity: '512.25', products: true };
  const tx = (id, type, amount, at, asset = 'USD') => ({ uuid: 'e5f0c2a1-' + id, transaction_type: type, amount: String(amount), balance: '0', asset_symbol: asset, created_at: at, meta_data: {} });
  const fill = (id, sym, side, size, price, at, order, fee = 0.05) => ({ id, product_symbol: sym, side, size, price: String(price), commission: String(fee), created_at: at, order_id: order });
  const CV = { BTCUSD: 0.001, ETHUSD: 0.01, SOLUSD: 1 };
  function delta(req) {
    const u = new URL(req.url, 'http://x'), path = u.pathname.replace(/^\/dx/, ''), h = req.headers;
    mock.calls.push(path + u.search);
    if (path === '/v2/products') return mock.products ? [200, { result: Object.keys(CV).map(k => ({ symbol: k, contract_value: String(CV[k]) })) }] : [503, { raw: 'down' }];
    const sig = crypto.createHmac('sha256', SECRET).update('GET' + h.timestamp + path + u.search).digest('hex');
    if (h['api-key'] !== KEY || h.signature !== sig || !/^\d{10}$/.test(h.timestamp || '')) { mock.bad.push(path + ' signature'); return [401, { success: false, error: { code: 'invalid_api_key' } }]; }
    if (mock.refuse === 'ip') return [401, { success: false, error: { code: 'ip_not_whitelisted_for_api_key', context: { client_ip: '198.51.100.4' } } }];
    if (mock.refuse === 'ipBare') return [401, { success: false, error: { code: 'ip_not_whitelisted_for_api_key' } }];
    if (path === '/v2/wallet/balances') return [200, { meta: { net_equity: mock.equity }, result: [] }];
    if (path === '/v2/fills') {
      const start = Number(u.searchParams.get('start_time') || 0), after = Number(u.searchParams.get('after') || 0), size = Number(u.searchParams.get('page_size'));
      const all = mock.fills.filter(f => Date.parse(f.created_at.replace(/(\.\d{3})\d+/, '$1')) * 1000 >= start).sort((a, b) => a.created_at < b.created_at ? 1 : -1);
      const page = all.slice(after, after + 2); // two a page, so paging is used
      if (size !== 200) mock.bad.push('page_size ' + size);
      return [200, { result: page, meta: { after: after + 2 < all.length ? String(after + 2) : null } }];
    }
    if (path === '/v2/wallet/transactions') {
      // Newest first, two a page, so paging is used.
      const after = Number(u.searchParams.get('after') || 0), size = Number(u.searchParams.get('page_size'));
      const all = mock.txs.slice().sort((a, b) => a.created_at < b.created_at ? 1 : -1), page = all.slice(after, after + 2);
      if (size !== 100) mock.bad.push('tx page_size ' + size);
      return [200, { result: page, meta: { after: after + 2 < all.length ? String(after + 2) : null } }];
    }
    return [404, { error: { code: 'not_found' } }];
  }
  const gh = { files: {}, puts: [] };
  function github(method, url, headers, body) {
    const u = new URL(url), m = u.pathname.match(/^(?:\/gh)?\/repos\/([^/]+\/[^/]+)\/contents\/journal\.json$/);
    if (!m || headers.authorization !== 'Bearer gh-token') return [404, { message: 'Not Found' }];
    const f = gh.files[m[1]];
    if (method === 'GET') return f ? [200, { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text).toString('base64') }] : [404, { message: 'Not Found' }];
    if (method === 'PUT') {
      const p = JSON.parse(body || '{}');
      if (f ? p.sha !== f.sha : !!p.sha) return [409, { message: 'conflict' }];
      const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8'), sha = crypto.createHash('sha1').update(text).digest('hex');
      gh.files[m[1]] = { text, sha }; gh.puts.push(p.message);
      return [f ? 200 : 201, { content: { sha } }];
    }
    return [405, {}];
  }
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url === '/ip') { mock.ipReads++; res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(mock.ip); }
      const [status, data] = req.url.startsWith('/dx/') ? delta(req) : github(req.method, 'http://x' + req.url, req.headers, body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const fakeBase = 'http://127.0.0.1:' + fake.address().port;
  const runImport = (extra = {}) => new Promise(resolve => {
    const before = gh.puts.length;
    mock.calls = [];
    execFile(process.execPath, [path.join(ROOT, 'tools', 'delta-import.mjs')], {
      env: Object.assign({ PATH: process.env.PATH, TZ: 'UTC', DELTA_API_KEY: KEY, DELTA_API_SECRET: SECRET, GITHUB_TOKEN: 'gh-token', GITHUB_REPOSITORY: REPO,
        GITHUB_API_URL: fakeBase + '/gh', DELTA_BASE: fakeBase + '/dx', IP_URL: fakeBase + '/ip' }, extra),
      timeout: 60000
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: (stdout + stderr).trim(), puts: gh.puts.slice(before) }));
  });
  const stored = () => JSON.parse(gh.files[REPO].text);
  const dTrades = j => (j.trades || []).filter(t => t.src && t.src.startsWith('delta:'));

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request(), u = req.url();
    if (/\/actions\//.test(u)) return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' });
    const [status, data] = github(req.method(), u, await req.allHeaders(), req.postData() || '');
    return route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  });
  // The crypto book's starting balance was set on 1 Oct: Delta money moves count from then.
  const seeded = Object.assign({}, seed, { sync: { token: 'gh-token', repo: REPO, branch: 'main', auto: false, lastAt: '', lastSha: '' },
    accounts: seed.accounts.map(a => a.id === 'acc_cry' ? Object.assign({}, a, { startAt: '2026-10-01T00:00:00.000Z' }) : a) });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.accept());
  const sync = () => page.evaluate(() => syncNow({ quiet: true }));
  const card = () => page.evaluate(() => { openSettings('connect'); renderDataView(); return { status: document.getElementById('dxPcStatus').innerText, bad: document.getElementById('dxPcStatus').className.includes('rose'), steps: document.getElementById('dxPcSteps').innerText }; });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    // A trade logged by hand that Delta will bring in too: matched, not doubled.
    await page.evaluate(() => { state.trades.push(stamp({ id: 'hand1', accountId: 'acc_cry', date: '2026-10-20', time: '15:30', exitTime: '16:00', exitDate: '2026-10-20', symbol: 'SOLUSD', direction: 'short', entry: 150, exit: 148, stop: 0, qty: 2, fees: 0.1, leverage: 10, setup: '', rules: [], notes: 'by hand' })); save(); });
    // The journal goes up first, with a field another feature keeps there.
    let s = await sync();
    const j0 = stored(); j0.keysLock = { v: 1, data: 'kept-as-is' }; const t0 = JSON.stringify(j0); gh.files[REPO] = { text: t0, sha: crypto.createHash('sha1').update(t0).digest('hex') };
    let c = await card();
    check(s.ok && /^Not set up yet/.test(c.status) && /DELTA_API_KEY/.test(c.steps) && /whitelisted for your server's IP/.test(c.steps), 'card before: ' + JSON.stringify(c));

    // No secrets: says what to add and touches nothing.
    let r = await runImport({ DELTA_API_KEY: '' });
    check(r.code === 1 && /Add the DELTA_API_KEY and DELTA_API_SECRET secrets/.test(r.out) && !r.puts.length && !mock.calls.length, 'no secrets: ' + JSON.stringify(r));

    // First run: the whole history. BTC long closed (two entry fills), ETH short
    // still open, SOL short matching the hand-logged trade, XRP with no contract size.
    mock.fills = [
      fill(1, 'BTCUSD', 'buy', 10, 60000, '2026-10-20T04:00:00.123456Z', 'o1'), fill(2, 'BTCUSD', 'buy', 10, 60200, '2026-10-20T04:05:00.000001Z', 'o2'),
      fill(3, 'BTCUSD', 'sell', 20, 61000, '2026-10-20T20:00:00.5Z', 'o3', 0.1),
      fill(4, 'ETHUSD', 'sell', 100, 2500, '2026-10-21T09:00:00Z', 'o4'),
      fill(5, 'SOLUSD', 'sell', 2, 150, '2026-10-20T10:00:10Z', 'o5'), fill(6, 'SOLUSD', 'buy', 2, 148, '2026-10-20T10:30:10Z', 'o6'),
      fill(7, 'XRPUSD', 'buy', 5, 2, '2026-10-21T10:00:00Z', 'o7'), fill(8, 'XRPUSD', 'sell', 5, 2.1, '2026-10-21T11:00:00Z', 'o8')
    ];
    // The wallet's own history: money in and out (taken), trading P&L, fees, funding and a rupee row (left out).
    mock.txs = [
      tx(500, 'deposit', 300, '2026-09-20T10:00:00Z'), // before the starting balance was set: already in it
      tx(501, 'deposit', 100, '2026-10-19T18:45:00Z'), tx(502, 'cashflow', -5, '2026-10-20T20:00:00Z'), tx(503, 'commission', -0.1, '2026-10-20T20:00:00Z'),
      tx(504, 'sub_account_transfer', -10, '2026-10-21T02:00:00Z'), tx(505, 'perpetual_futures_funding', -0.02, '2026-10-21T08:00:00Z'),
      tx(506, 'withdrawal', -40.5, '2026-10-22T05:00:00Z'), tx(507, 'deposit', 500, '2026-10-22T06:00:00Z', 'INR')
    ];
    r = await runImport();
    let j = stored(), dt = dTrades(j);
    const btc = dt.find(t => t.src === 'delta:o3');
    check(r.code === 0 && /^Imported 1 new trade from Delta · 8 fills read · skipped XRPUSD \(Delta gave no contract size\) · 3 deposits \/ withdrawals added · balance 512\.25 \(net equity\)$/.test(r.out) && JSON.stringify(r.puts) === '["Delta: 1 new trade"]', 'first run: ' + JSON.stringify(r));
    check(mock.bad.length === 0, 'requests Delta would refuse: ' + mock.bad.join(' | '));
    // Money in / out: dated in India time (a 00:15 IST deposit is the 20th), deposits marked, each with its Delta id.
    const mv = (j.withdrawals || []).filter(w => w.src).map(w => [w.id, w.date, w.amount, w.kind || 'out', w.src, w.accountId].join(' ')).sort();
    check(JSON.stringify(mv) === JSON.stringify(['dtxe5f0c2a1-501 2026-10-20 100 deposit delta:tx:e5f0c2a1-501 acc_cry', 'dtxe5f0c2a1-504 2026-10-21 10 out delta:tx:e5f0c2a1-504 acc_cry', 'dtxe5f0c2a1-506 2026-10-22 40.5 out delta:tx:e5f0c2a1-506 acc_cry'])
      && j.deltaImport.lastMoveAt === Date.parse('2026-10-22T06:00:00Z') && j.deltaImport.movesFrom === '2026-10-01T00:00:00.000Z' && mock.calls.some(x => x === '/v2/wallet/transactions?page_size=100&after=2'), 'money in / out from the wallet: ' + JSON.stringify(mv) + ' ' + j.deltaImport.lastMoveAt);
    check(btc && btc.accountId === 'acc_cry' && btc.date === '2026-10-20' && btc.time === '09:30' && btc.exitDate === '2026-10-21' && btc.exitTime === '01:30' && btc.direction === 'long' && btc.entry === 60100 && btc.exit === 61000 && btc.qty === 0.02 && Math.abs(btc.fees - 0.2) < 1e-9 && btc.leverage === 10 && btc.rules.length === 5 && btc.updatedAt, 'BTC trade: ' + JSON.stringify(btc));
    check(j.trades.find(t => t.id === 'hand1').src === 'delta:o6' && dt.length === 2, 'hand-logged SOL not matched: ' + JSON.stringify(dt.map(t => t.src)));
    check(j.deltaImport && j.deltaImport.lastFillTime === Date.parse('2026-10-21T11:00:00Z') * 1000 && JSON.stringify(j.deltaImport.openPositions) === JSON.stringify({ ETHUSD: Date.parse('2026-10-21T09:00:00Z') * 1000 }) && !('note' in j.deltaImport), 'resume point: ' + JSON.stringify(j.deltaImport));
    check(j.deltaBalance && j.deltaBalance.value === 512.25 && j.deltaBalance.field === 'net equity' && JSON.stringify(j.keysLock) === '{"v":1,"data":"kept-as-is"}', 'balance / other fields: ' + JSON.stringify({ b: j.deltaBalance, k: j.keysLock }));
    check(mock.calls.some(x => x.startsWith('/v2/fills?page_size=200&after=')) && !mock.calls.some(x => /start_time/.test(x)), 'first run paging: ' + mock.calls.join(','));

    // The phone syncs: the trade and the balance arrive, the card says it works, nothing to push back.
    const pre = stored();
    s = await sync();
    // Nothing of the run's to write back: the moves and the read point stay as the run wrote them (v.206).
    check(JSON.stringify(stored().withdrawals) === JSON.stringify(pre.withdrawals) && JSON.stringify(stored().deltaImport) === JSON.stringify(pre.deltaImport), 'the sync rewrote the run\'s moves: ' + JSON.stringify([pre.withdrawals, stored().withdrawals, pre.deltaImport, stored().deltaImport]).slice(0, 900));
    let p = await page.evaluate(() => ({ n: state.trades.filter(t => t.src === 'delta:o3').length, bal: state.delta && state.delta.liveBalance && state.delta.liveBalance.value, di: !!state.deltaImport }));
    c = await card();
    check(s.ok && p.n === 1 && p.bal === 512.25 && p.di && /^Your server imports Delta every 30 minutes/.test(c.status) && /2 Delta trades in the journal/.test(c.status) && !c.bad && c.steps === '', 'phone after the run: ' + JSON.stringify({ s, p, c }));
    const pw = await page.evaluate(() => (state.withdrawals || []).filter(w => w.src).map(w => w.id + ':' + (w.kind || 'out')).sort().join(','));
    check(pw === 'dtxe5f0c2a1-501:deposit,dtxe5f0c2a1-504:out,dtxe5f0c2a1-506:out', 'the phone keeps the moves and which way they went: ' + pw);
    s = await sync();
    check(s.ok && s.changed === false, 'second sync rewrote the file: ' + JSON.stringify(s));
    // The phone's sync keeps where the wallet was read up to (v.206: it dropped both, so the next run wrote them back, a commit both ways each time).
    j = stored();
    check(j.deltaImport.lastMoveAt === Date.parse('2026-10-22T06:00:00Z') && j.deltaImport.movesFrom === '2026-10-01T00:00:00.000Z'
      && await page.evaluate(() => state.deltaImport.lastMoveAt === Date.parse('2026-10-22T06:00:00Z') && sanitizeState(JSON.parse(JSON.stringify({ deltaImport: state.deltaImport }))).deltaImport.movesFrom === '2026-10-01T00:00:00.000Z'),
      'a sync dropped the wallet read point: ' + JSON.stringify(j.deltaImport));

    // Second run: ETH closes; only fills from the open ETH position on are read.
    mock.fills.push(fill(9, 'ETHUSD', 'buy', 100, 2400, '2026-10-22T09:00:00Z', 'o9'));
    r = await runImport();
    j = stored();
    check(r.code === 0 && /^Imported 1 new trade from Delta/.test(r.out) && dTrades(j).length === 3 && JSON.stringify(j.deltaImport.openPositions) === '{}' && dTrades(j).find(t => t.src === 'delta:o9').direction === 'short', 'ETH closed: ' + JSON.stringify(r) + ' ' + JSON.stringify(j.deltaImport));
    check(mock.calls.some(x => x.includes('start_time=' + Date.parse('2026-10-21T09:00:00Z') * 1000)), 'resume start: ' + mock.calls.join(','));
    // Nothing new: no commit.
    r = await runImport();
    check(r.code === 0 && r.out.startsWith('Up to date, no new Delta trades') && !r.puts.length, 'nothing new: ' + JSON.stringify(r));
    // A funding row newer than the read point is no reason to commit: every trade, fee and funding charge is one.
    mock.txs.push(tx(508, 'perpetual_futures_funding', -0.01, '2026-10-22T14:00:00Z'));
    r = await runImport();
    check(r.code === 0 && !r.puts.length && stored().deltaImport.lastMoveAt === Date.parse('2026-10-22T06:00:00Z'), 'a funding row alone made a commit: ' + JSON.stringify(r));

    // The PC's IP moved: Delta names it, the run says so, the phone shows it in red with the steps.
    mock.refuse = 'ip';
    r = await runImport();
    const why = "Delta refused this server's IP 198.51.100.4: it isn't whitelisted on the key. On Delta, add 198.51.100.4 to the key's IPs (or make a Read Data key for it and update the two secrets).";
    check(r.code === 1 && r.out === '::error::' + why && JSON.stringify(r.puts) === '["Delta import failed"]' && stored().deltaImport.note === why && stored().deltaImport.lastFillTime === j.deltaImport.lastFillTime, 'IP refused: ' + JSON.stringify(r));
    await sync();
    c = await card();
    check(c.bad && c.status.startsWith("GitHub's last Delta run failed: " + why) && /DELTA_API_KEY/.test(c.steps), 'card after the refusal: ' + JSON.stringify(c));
    // Without Delta naming it, the PC asks api.ipify.org.
    mock.refuse = 'ipBare';
    const ips = mock.ipReads;
    r = await runImport();
    check(r.code === 1 && r.out.includes("Delta refused this server's IP 203.0.113.9") && mock.ipReads === ips + 1, 'IP from ipify: ' + JSON.stringify(r));
    mock.refuse = null;
    r = await runImport();
    check(r.code === 0 && JSON.stringify(r.puts) === '["Delta import working again"]' && !('note' in stored().deltaImport), 'working again: ' + JSON.stringify(r));

    // A trade deleted on the phone stays deleted, even when the record is lost and the whole history is read again.
    await sync();
    await page.evaluate(() => { const t = state.trades.find(x => x.src === 'delta:o3'); noteDeleted('trades', t.id, t.src); state.trades = state.trades.filter(x => x !== t);
      noteDeleted('withdrawals', 'dtxe5f0c2a1-506'); state.withdrawals = state.withdrawals.filter(w => w.id !== 'dtxe5f0c2a1-506'); save(); });
    await sync();
    const lost = stored(); delete lost.deltaImport; const lt = JSON.stringify(lost); gh.files[REPO] = { text: lt, sha: crypto.createHash('sha1').update(lt).digest('hex') };
    r = await runImport();
    j = stored();
    check(r.code === 0 && !r.out.startsWith('Imported') && !dTrades(j).some(t => t.src === 'delta:o3') && new Set(dTrades(j).map(t => t.src)).size === dTrades(j).length && j.deltaImport.lastFillTime > 0 && (j.withdrawals || []).filter(w => w.src).map(w => w.id).sort().join(',') === 'dtxe5f0c2a1-501,dtxe5f0c2a1-504', 'full re-read after a delete: ' + JSON.stringify(r) + ' ' + JSON.stringify(dTrades(j).map(t => t.src)));
    // Contract sizes unreadable: nothing imported, the reason kept.
    mock.products = false;
    r = await runImport();
    check(r.code === 1 && /contract sizes could not be read/.test(stored().deltaImport.note || ''), 'no contract sizes: ' + JSON.stringify(r));
    mock.products = true;
    // No crypto book in the file: says so.
    const nb = stored(); nb.accounts = nb.accounts.filter(a => a.market !== 'crypto'); const nt = JSON.stringify(nb); gh.files['victus/nobook'] = { text: nt, sha: 'nb' };
    r = await runImport({ GITHUB_REPOSITORY: 'victus/nobook' });
    check(r.code === 1 && /no crypto book/.test(r.out), 'no crypto book: ' + JSON.stringify(r));
    check(!r.out.includes(KEY) && !r.out.includes(SECRET), 'the run printed the key');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  fake.close();
  const label = 'Delta import on the PC: signed calls, trades, resume, IP named, deletes kept';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// "Import now" on the phone: the CoinDCX import runs on lakky's PC (CoinDCX locks
// each key to one IP), so a run waits in GitHub's queue while the PC is off. The
// button asks GitHub for a run, says whether it waits for the PC, runs or is done,
// then syncs the rows the PC's run added. A refused key shows the reason the run
// left, a run the PC never picks up says so after 15 minutes, and a token without
// Actions access is told what it needs.
async function importNowRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const REPO = 'victus/sync', TOKEN = 'gh-token', RUN_URL = 'https://github.com/victus/sync/actions/runs/';
  const gh = { files: {}, puts: 0, dispatched: [], dispatchStatus: 204, runs: [], runReads: 0, dx: null };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request(), u = new URL(req.url()), h = await req.allHeaders();
    const reply = (status, data) => route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: data === null ? '' : JSON.stringify(data) });
    if (h.authorization !== 'Bearer ' + TOKEN) return reply(401, { message: 'Bad credentials' });
    // Delta's job: missing (404) until the test adds it.
    const dx = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/delta\.yml\/(dispatches|runs)$/);
    if (dx) {
      if (!gh.dx) return reply(404, { message: 'Not Found' });
      if (dx[1] === 'dispatches') { gh.dx.dispatched.push(JSON.parse(req.postData() || '{}')); return reply(204, null); }
      return reply(200, { workflow_runs: gh.dx.runs.slice(0, 1) });
    }
    if (u.pathname === '/repos/' + REPO + '/actions/workflows/coindcx.yml/dispatches' && req.method() === 'POST') {
      gh.dispatched.push(JSON.parse(req.postData() || '{}'));
      return gh.dispatchStatus === 204 ? reply(204, null) : reply(gh.dispatchStatus, { message: 'Resource not accessible by personal access token' });
    }
    if (u.pathname === '/repos/' + REPO + '/actions/workflows/coindcx.yml/runs' && req.method() === 'GET') {
      gh.runReads++;
      return reply(200, { total_count: gh.runs.length, workflow_runs: gh.runs.slice(0, Number(u.searchParams.get('per_page')) || 30) });
    }
    if (u.pathname !== '/repos/' + REPO + '/contents/journal.json') return reply(404, { message: 'Not Found' });
    const f = gh.files[REPO];
    if (req.method() === 'GET') return f ? reply(200, { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text).toString('base64') }) : reply(404, { message: 'Not Found' });
    if (req.method() === 'PUT') {
      const p = JSON.parse(req.postData() || '{}');
      if (f ? p.sha !== f.sha : !!p.sha) return reply(409, { message: 'conflict' });
      const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8'), sha = crypto.createHash('sha1').update(text).digest('hex');
      gh.files[REPO] = { text, sha }; gh.puts++;
      return reply(f ? 200 : 201, { content: { sha } });
    }
    return reply(405, { message: 'no' });
  });
  const now = Date.parse('2026-11-02T14:00:00Z');
  const cdxFile = { id: 'cdx-api', name: 'CoinDCX API', broker: 'CoinDCX', importedAt: new Date(now - 864e5).toISOString(), updatedAt: new Date(now - 864e5).toISOString(), cur: 'INR', wallet: { at: new Date(now - 864e5).toISOString(), INR: 5000 } };
  const seeded = Object.assign({}, seed, { backtest: { files: [cdxFile], rows: [] }, sync: { token: TOKEN, repo: REPO, branch: 'main', auto: false, lastAt: '', lastSha: '' } });
  // GitHub's schedule ran it 20 minutes ago, so the hourly start leaves it alone.
  gh.runs = [{ id: 1, created_at: new Date(now - 20 * 60e3).toISOString(), status: 'completed', conclusion: 'success', html_url: RUN_URL + 1 }];
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  await page.clock.install({ time: now });
  const settle = async (ms) => { await page.clock.runFor(ms); await page.waitForTimeout(400); };
  // Press Import now and wait (real time) until GitHub has answered the dispatch: only then is
  // the first look at the runs set on the fake clock, so a slow runner can't leave settle() early.
  const press = async sel => {
    await page.click(sel);
    for (let i = 0; i < 50 && await page.evaluate(() => Object.values(pcRuns).some(r => r.step === 'asking')); i++) await page.waitForTimeout(100);
  };
  const view = () => page.evaluate(() => ({ text: document.getElementById('cdxRunStatus').innerText, cls: document.getElementById('cdxRunStatus').className,
    btn: document.getElementById('cdxRunBtn').innerText, off: document.getElementById('cdxRunBtn').disabled,
    link: document.getElementById('cdxRunLink').classList.contains('hidden') ? '' : document.getElementById('cdxRunLink').href,
    card: document.getElementById('cdxStatus').innerText, rows: state.backtest.rows.filter(r => r.file === 'cdx-api').length, toasts: window.__toasts.slice(),
    dx: document.getElementById('dxRunStatus').innerText, dxCard: document.getElementById('dxPcStatus').innerText, dxBtn: document.getElementById('dxRunBtn').disabled }));
  // What the PC's run leaves in the sync repo: this device's journal plus its rows.
  const pcRun = async (rows, note) => {
    const j = await page.evaluate(() => syncPayload(state));
    const at = new Date(now + 60 * 60e3).toISOString();
    const row = (id, gross, fee) => ({ id, file: 'cdx-api', sym: 'B-ETH_USDT', at: '2026-11-02 19:00:00', kind: 'order', type: 'By Order', gross, settle: 0, fee, net: gross - fee, cur: 'INR' });
    j.backtest = { files: [Object.assign({}, cdxFile, { updatedAt: at }, note ? { note } : {})], rows: rows.map((r, i) => row('px' + i + r, r, 1)) };
    const text = JSON.stringify(j, null, 2);
    gh.files[REPO] = { text, sha: crypto.createHash('sha1').update(text).digest('hex') };
  };
  const newRun = async (status) => {
    const t = await page.evaluate(() => Date.now());
    gh.runs.unshift({ id: gh.runs.length + 1, created_at: new Date(t).toISOString(), status, conclusion: null, html_url: RUN_URL + (gh.runs.length + 1) });
    return gh.runs[0];
  };
  try {
    await page.goto(base, { waitUntil: 'load' });
    await settle(5000);
    await page.evaluate(() => { window.__toasts = []; const real = toast; toast = m => { window.__toasts.push(String(m)); real(m); }; openSettings('connect'); renderDataView(); });
    check(gh.dispatched.length === 0 && gh.runReads === 1, 'started on opening though GitHub ran it 20 min ago: ' + JSON.stringify(gh));
    let v = await view();
    check(v.btn === 'Import now' && !v.off && v.text === '' && !v.link, 'button before: ' + JSON.stringify(v));

    // 1. Pressed on the phone while the PC is off: asked, then waiting for the PC.
    await press('#cdxRunBtn');
    await page.waitForTimeout(300);
    v = await view();
    check(gh.dispatched.length === 1 && gh.dispatched[0].ref === 'main', 'dispatch: ' + JSON.stringify(gh.dispatched));
    check(/^Asked GitHub at /.test(v.text) && v.off && v.btn === 'Importing…' && v.toasts.some(t => /asked for: it runs on your server\. A note pops up here when it's done\./.test(t)), 'after the press: ' + JSON.stringify(v));
    const run1 = await newRun('queued');
    await settle(5000);
    v = await view();
    check(/^Waiting in GitHub's queue since \d\d:\d\d( [AP]M)?: your server runs one job at a time/.test(v.text) && v.link === RUN_URL + run1.id && v.off, 'queued: ' + JSON.stringify(v));
    // A second press while it watches only says where it is.
    await page.evaluate(() => pcImportNow());
    await page.waitForTimeout(200);
    check(gh.dispatched.length === 1 && (await view()).toasts.pop().startsWith('Waiting in GitHub\'s queue'), 'second press started another run: ' + gh.dispatched.length);
    // The PC comes on: running, then done; the sync brings its two rows.
    run1.status = 'in_progress';
    await settle(10000);
    v = await view();
    check(v.text === 'Running on your server…' && v.rows === 0, 'running: ' + JSON.stringify(v));
    await pcRun([40, -15]);
    Object.assign(run1, { status: 'completed', conclusion: 'success' });
    await settle(10000);
    await page.waitForTimeout(600);
    v = await view();
    check(v.text === 'CoinDCX import done · 2 new rows.' && v.rows === 2 && !v.off && v.btn === 'Import now' && /text-emerald-300/.test(v.cls), 'done: ' + JSON.stringify(v));
    check(v.toasts.includes('CoinDCX import done · 2 new rows.'), 'no toast when done: ' + JSON.stringify(v.toasts));
    const polls = gh.runReads;
    await settle(60000);
    check(gh.runReads === polls, 'still watching after it was done: ' + (gh.runReads - polls));

    // 2. From Signals → More, the key refused (the hotspot's IP moved): the reason the run left shows.
    await page.evaluate(() => switchTab('signals'));
    await page.click('#view-signals details.menu summary');
    await press('#view-signals details.menu >> text=Import CoinDCX + Delta');
    await page.waitForTimeout(300);
    check(gh.dispatched.length === 2, 'Signals → More did not start it: ' + gh.dispatched.length);
    const why = "CoinDCX refused the key (401) from this server's IP 203.0.113.7. The key is locked to one IP: if it isn't 203.0.113.7, make a CoinDCX key for 203.0.113.7 and put it in the two secrets. Or a secret was copied short.";
    await pcRun([40, -15], why);
    const run2 = await newRun('completed');
    run2.conclusion = 'success';
    await settle(5000);
    await page.waitForTimeout(600);
    await page.evaluate(() => openSettings('connect'));
    v = await view();
    check(v.text.endsWith('but CoinDCX said no: ' + why) && /text-rose-300/.test(v.cls) && v.card.startsWith("GitHub's last run failed: " + why), 'refused key: ' + JSON.stringify(v));

    // 3. The PC never picks it up: after 15 minutes it stops watching and says so.
    await press('#cdxRunBtn');
    await page.waitForTimeout(300);
    await newRun('pending');
    await settle(5000);
    v = await view();
    check(/^Waiting in GitHub's queue/.test(v.text) && v.off, 'pending: ' + JSON.stringify(v));
    await settle(15 * 60e3);
    // A look at GitHub fired inside those 15 minutes may still be answering (real time):
    // let it land and give it the poll after it, so a slow runner can't catch it mid-look.
    for (let i = 0; i < 40 && await page.evaluate(() => pcLive()); i++) await settle(10e3);
    v = await view();
    check(/^Still waiting in GitHub's queue since \d\d:\d\d( [AP]M)?: .*New trades come in with the next sync\.$/.test(v.text) && !v.off && v.btn === 'Import now', 'gave up: ' + JSON.stringify(v));
    check(/The run from \d\d:\d\d( [AP]M)? is waiting in GitHub's queue: your server runs one job at a time/.test(v.card) && !/Import last run/.test(v.card), 'card does not say the run waits for the PC: ' + JSON.stringify(v.card));
    const reads = gh.runReads;
    await settle(60000);
    check(gh.runReads === reads, 'kept watching after 15 minutes: ' + (gh.runReads - reads));

    // 4. A token without Actions access: says what to give it.
    gh.dispatchStatus = 403;
    await press('#cdxRunBtn');
    await page.waitForTimeout(400);
    v = await view();
    check(v.text === 'GitHub refused (403): give the sync token Actions: Read and write, then press Import now again.' && !v.off && /GitHub said 403/.test(v.card), 'refused token: ' + JSON.stringify(v));
    // 6a. Delta's job is there but has no secrets: it stops before writing, and GitHub
    // still calls the run a success. The card says it isn't set up, not "nothing new".
    gh.dispatchStatus = 204;
    gh.dx = { dispatched: [], runs: [] };
    await page.evaluate(() => { openSettings('connect'); renderDataView(); });
    await press('#dxRunBtn');
    await page.waitForTimeout(300);
    const t6a = await page.evaluate(() => Date.now());
    gh.runs.unshift({ id: 40, created_at: new Date(t6a).toISOString(), status: 'completed', conclusion: 'success', html_url: RUN_URL + 40 });
    gh.dx.runs.unshift({ id: 41, created_at: new Date(t6a).toISOString(), status: 'completed', conclusion: 'success', html_url: RUN_URL + 41 });
    await settle(5000);
    await page.waitForTimeout(600);
    v = await view();
    check(/^Ran at \d\d:\d\d( [AP]M)?, but nothing reached the journal: Delta isn't set up on GitHub yet\. Add the DELTA_API_KEY and DELTA_API_SECRET secrets/.test(v.dx) && !/nothing new/.test(v.dx) && !v.dxBtn && /^Not set up yet/.test(v.dxCard), 'Delta without secrets: ' + JSON.stringify(v));
    check(await page.evaluate(() => /text-rose-300/.test(document.getElementById('dxRunStatus').className)), 'Delta without secrets not shown in red');
    check(v.toasts.some(t => /Delta: not set up yet, see its card/.test(t)), 'toast for Delta without secrets: ' + JSON.stringify(v.toasts));

    // 6. Delta through the PC too: one press (on the Delta card) runs both jobs, each
    // card says how its own went, and one note says both.
    gh.dispatchStatus = 204;
    gh.dx = { dispatched: [], runs: [] };
    const nd = gh.dispatched.length;
    await page.evaluate(() => { openSettings('connect'); renderDataView(); });
    v = await view();
    check(/^Not set up yet/.test(v.dxCard), 'Delta card before: ' + JSON.stringify(v.dxCard));
    await press('#dxRunBtn');
    await page.waitForTimeout(300);
    v = await view();
    check(gh.dispatched.length === nd + 1 && gh.dx.dispatched.length === 1 && gh.dx.dispatched[0].ref === 'main' && v.off && v.dxBtn, 'both not started: ' + JSON.stringify({ cdx: gh.dispatched.length - nd, dx: gh.dx.dispatched, v }));
    const t6 = await page.evaluate(() => Date.now());
    gh.runs.unshift({ id: 50, created_at: new Date(t6).toISOString(), status: 'completed', conclusion: 'success', html_url: RUN_URL + 50 });
    gh.dx.runs.unshift({ id: 51, created_at: new Date(t6).toISOString(), status: 'in_progress', conclusion: null, html_url: RUN_URL + 51 });
    // What the PC's two runs leave: the CoinDCX rows as they were, one new Delta trade and Delta's record.
    const j6 = await page.evaluate(() => syncPayload(state)), later = new Date(now + 2 * 3600e3).toISOString();
    j6.trades.push({ id: 'dxnew', accountId: 'acc_cry', date: '2026-11-02', time: '19:00', exitTime: '19:30', exitDate: '2026-11-02', symbol: 'BTCUSD', direction: 'long', entry: 60000, exit: 61000, stop: 0, qty: 0.01, fees: 0.1, leverage: 10, setup: '', rules: [false, false, false, false, false], notes: '', src: 'delta:o100', updatedAt: later });
    j6.deltaImport = { lastFillTime: 1, openPositions: {}, updatedAt: later };
    j6.backtest.files.forEach(f => { if (f.id === 'cdx-api') { delete f.note; f.updatedAt = later; } }); // the key works again
    const text6 = JSON.stringify(j6, null, 2);
    gh.files[REPO] = { text: text6, sha: crypto.createHash('sha1').update(text6).digest('hex') };
    await settle(5000);
    await page.waitForTimeout(600);
    v = await view();
    check(v.text === 'CoinDCX import done · nothing new.' && v.dx === 'Running on your server…' && v.off, 'CoinDCX done, Delta running: ' + JSON.stringify(v));
    gh.dx.runs[0].status = 'completed'; gh.dx.runs[0].conclusion = 'success';
    await settle(10000);
    await page.waitForTimeout(600);
    v = await view();
    check(v.dx === 'Delta import done · 1 new trade.' && !v.dxBtn && /^Your server imports Delta every 30 minutes/.test(v.dxCard) && v.toasts.includes('CoinDCX: nothing new · Delta: 1 new trade'), 'both done: ' + JSON.stringify(v));

    // 5. No GitHub Sync on this device: nothing is asked, it says what to connect.
    gh.dispatchStatus = 204;
    const n = gh.dispatched.length;
    await page.evaluate(() => { state.sync = { token: '', repo: '', branch: 'main', auto: false, lastAt: '', lastSha: '' }; renderDataView(); });
    await page.evaluate(() => pcImportNow());
    await page.waitForTimeout(200);
    v = await view();
    check(gh.dispatched.length === n && /^Connect GitHub Sync first/.test(v.toasts.pop()), 'no sync: ' + JSON.stringify(v));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'CoinDCX Import now from the phone: waits for the PC, runs, syncs, says why not';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Fib / trendline / 1D+ zone results priced with the scanner's costs (Delta fee,
// breakeven offset and stop slippage): a fib or trendline out in full at its TP (1R,
// as the alert prints), a 1D+ zone held for 2R; 1D+ zones shown as zones, and a 1W
// result that closes weeks after its alert still reaches the journal.
async function fibTlRun(seed) {
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const now = Math.floor(Date.now() / 1000), old = now - 20 * 86400;
  const rec = (id, kind, market, tf, plan, ts, extra) => JSON.stringify(Object.assign({ id, kind, market, tf, symbol: 'X' + id, plan, sent_ts: ts, price: plan.entry }, extra || {}));
  const recs = [
    rec('a', 'fib', 'crypto', '4h', { entry: 100, sl: 97, side: 'long' }, now - 3600),
    rec('b', 'fib', 'crypto', '1d', { entry: 50, sl: 51, side: 'short' }, now - 7200),
    rec('c', 'trendline', 'nse', '1d', { entry: 200, sl: 196, side: 'long', target_r: 1 }, now - 9000),
    rec('d', 'zone', 'nse', '1d', { entry: 200, sl: 196, side: 'long' }, now - 9600, { zone_bottom: 197, zone_top: 200 }),
    rec('w', 'fib', 'crypto', '1w', { entry: 10, sl: 9, side: 'long' }, old),
    // 1R traded, not 2R: the scanner held it for 2R, but the TP (1R) counts in full (lakky, 2026-11-09)
    rec('f', 'fib', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 10800),
    rec('g', 'fib', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 11000),
    rec('h', 'trendline', 'crypto', '4h', { entry: 100, sl: 97, side: 'long', target_r: 1 }, now - 11200),
    rec('i', 'fib', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 11400),
    rec('j', 'fib', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 11600),
    // a 1D+ zone is still held for 2R: 1R then breakeven is the breakeven
    rec('k', 'zone', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 11800, { zone_bottom: 98, zone_top: 100 }),
    rec('m', 'zone', 'crypto', '1d', { entry: 100, sl: 97, side: 'long' }, now - 12000, { zone_bottom: 98, zone_top: 100 }),
  ].join('\n') + '\n';
  const done = o => ({ filled: true, resolved: true, outcome: o });
  const res = { a: done('SL'), b: done('BE'), c: done('SL'), d: done('BE'), w: done('2R'),
    f: Object.assign(done('1R'), { r1: true, be: true }), g: Object.assign(done('1R'), { r1: true, sl: true }), h: Object.assign(done('1R'), { r1: true }),
    i: Object.assign(done('1R'), { r1: true }), j: { filled: true, resolved: false, outcome: '1R', r1: true },
    k: Object.assign(done('1R'), { r1: true, be: true }), m: Object.assign(done('2R'), { r1: true, r2: true }) };
  const wOpen = { w: { filled: true, resolved: false, outcome: 'open' } };
  let served = res;
  await ctx.route(url => !url.href.startsWith(base), async r => {
    const u = r.request().url();
    if (!u.includes('/scanner-runtime-state/')) return r.abort();
    const f = u.split('/').pop().split('?')[0];
    return r.fulfill({ status: 200, body: f === 'fib_trendline_alert_records.jsonl' ? recs : f === 'fib_trendline_results.json' ? JSON.stringify(served) : f.endsWith('.json') ? '{}' : '' });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    const got = await page.evaluate(([r, x]) => {
      const out = {}; parseFibTl(r, JSON.stringify(x)).records.forEach(g => { out[g.key] = { r: g.resultR, o: g.outcome, kind: g.kind, daily: g.scoredDaily, lo: g.zoneLow }; });
      return out;
    }, [recs, res]);
    // Fibs and trendlines are out at 1R (the alert's TP), 1D+ zones held for 2R, with the
    // scanner's costs. Risk 3%: cost 0.0826 / 3 = 0.02753R, so +1R = 0.97247R and +2R =
    // 1.97247R; breakeven (0.0933 - 1.000933 x 0.05) / 3 - 0.02753 = -0.01312R.
    const want = { a: -1.0437, b: -0.019627, c: -1.07765, d: -0.01818, f: 0.972467, g: 0.972467, h: 0.972467, i: 0.972467, j: 0.972467, k: -0.013116, m: 1.972467 };
    Object.keys(want).forEach(k => check(got[k] && Math.abs(got[k].r - want[k]) < 1e-4, `R of ${k}: ${got[k] && got[k].r} want ${want[k]}`));
    // A fib that reached its TP is +1R in full, whatever came after (breakeven, stop,
    // timeout, still open); a fib the breakeven closed before the TP (b) stays BE; a 1D+
    // zone that reached 1R and came back is the breakeven, and its 2R is +2R.
    check(['f', 'g', 'h', 'i', 'j'].every(k => got[k] && got[k].o === '+1R'), 'TP counts in full: ' + JSON.stringify(['f', 'g', 'h', 'i', 'j'].map(k => got[k])));
    check(got.b && got.b.o === 'BE' && got.k && got.k.o === 'BE' && got.m && got.m.o === '+2R', 'BE before the TP / zone held for 2R: ' + JSON.stringify([got.b, got.k, got.m]));
    check(got.d && got.d.kind === undefined && got.d.daily === true && got.d.lo === 197, '1D zone not a zone: ' + JSON.stringify(got.d));
    check(got.a && got.a.kind === 'fib' && got.c.kind === 'trendline', 'fib / trendline kinds: ' + JSON.stringify(got));
    // A device that took the 1W alert while it was open, and has newer alerts since,
    // still gets its result: the refresh reaches back to the oldest open alert.
    served = wOpen;
    await page.evaluate(() => { state.signals = []; state.ui.sigAutoAt = 0; return autoRefreshAlerts(true); });
    served = res;
    const wBefore = await page.evaluate(() => { const g = state.signals.find(s => s.key === 'w'); return g && g.resultR; });
    check(wBefore === null || wBefore === undefined, '1W should start open: ' + wBefore);
    await page.evaluate(() => { state.ui.sigAutoAt = 0; return autoRefreshAlerts(true); });
    const w = await page.evaluate(() => { const g = state.signals.find(s => s.key === 'w'); return g && g.resultR; });
    // 2R on a 1W fib: +1R less 0.0826 / 10 = 0.99174R
    check(typeof w === 'number' && Math.abs(w - 0.99174) < 1e-4, '1W result never arrived: ' + w);
    // Copies kept by v.179 (breakeven, timeout, open) or before it (+2R) are re-priced: recent
    // ones on the next refresh, older ones (w, 20 days back, past the refresh window) on the
    // first refresh after an app update.
    const rp = await page.evaluate(async () => {
      const old = { f: { outcome: 'BE', resultR: -0.0131 }, i: { outcome: 'timeout', resultR: null }, j: { outcome: 'open', resultR: null }, w: { outcome: '+2R', resultR: 1.9917 } };
      Object.keys(old).forEach(k => { const g = state.signals.find(s => s.key === k); if (g) Object.assign(g, old[k]); });
      const now = () => Object.keys(old).map(k => { const g = state.signals.find(s => s.key === k); return g ? [g.outcome, g.resultR] : null; });
      state.ui.sigAutoAt = 0; await autoRefreshAlerts(true);
      const same = now();
      state.ui.sigPriceVer = '2026-11-09.179'; state.ui.sigAutoAt = 0; await autoRefreshAlerts(true);
      return { same, upd: now(), ver: state.ui.sigPriceVer === appVersion() };
    });
    check(rp.same.slice(0, 3).every(x => x && x[0] === '+1R' && Math.abs(x[1] - 0.9725) < 1e-4) && rp.same[3] && rp.same[3][0] === '+2R', 'recent copies re-priced, old one waits for an update: ' + JSON.stringify(rp.same));
    check(rp.upd[3] && rp.upd[3][0] === '+1R' && Math.abs(rp.upd[3][1] - 0.9917) < 1e-4 && rp.ver, 'old copy re-priced after an app update: ' + JSON.stringify(rp));
    // Fib levels: L1-L4 come back from the alert's key and entry (the scanner's own
    // levels for this XAUT alert).
    const lv = await page.evaluate(() => {
      const a = { id: '1', kind: 'fib', key: 'fib|XAUTUSD|4h|1|1791374400|4215.9|2@1', side: 'long', entry: 4142.134, stop: 4123.6925, price: 4170.83, filled: true, outcome: '+2R', resultR: 1.9, date: '2026-10-12', time: '10:00', symbol: 'XAUTUSD' };
      const g = fibGeom(a);
      return { lv: g && g.levels, entry: g && g.entryLevel, noKey: fibGeom({ kind: 'fib', key: 'a', entry: 1, stop: 0.9 }) };
    });
    const wantLv = { L1: 4170.2992, L2: 4155.546, L3: 4142.134, L4: 4127.3808 };
    Object.keys(wantLv).forEach(k => check(lv.lv && Math.abs(lv.lv[k] - wantLv[k]) < 1e-6, `fib ${k}: ${lv.lv && lv.lv[k]} want ${wantLv[k]}`));
    check(lv.entry === 'L3', 'zone 2 should enter at L3: ' + lv.entry);
    check(lv.noKey === null, 'an alert without a fib key has no levels');
    // What-ifs at L1 / L2 / L4 from the scanner, priced like the real result. The
    // Level filter scores each alert at the picked level: its own result where it
    // entered, the what-if elsewhere, and leaves out alerts with neither.
    const wi = await page.evaluate(() => {
      const rec = JSON.stringify({ id: 'fib|XAUTUSD|4h|1|1791374400|4215.9|2@1', kind: 'fib', market: 'crypto', tf: '4h', symbol: 'XAUTUSD', price: 4150, sent_ts: 1791806036, plan: { entry: 4142.134, sl: 4123.6925, side: 'long' } });
      const lvr = { 'fib|XAUTUSD|4h|1|1791374400|4215.9|2@1': { L1: { entry: 4170.2992, filled: true, resolved: true, outcome: 'SL', sl: true }, L2: { entry: 4155.546, outcome: 'not reached', filled: false, resolved: true }, L4: { entry: 4127.3808, filled: true, resolved: true, outcome: '2R', r1: true, r2: true } } };
      const g = parseFibTl(rec + '\n', '{}', JSON.stringify(lvr)).records[0];
      g.filled = true; g.outcome = '+1R'; g.resultR = 0.9;
      const l1 = { id: 'z1', kind: 'fib', key: 'fib|BTCUSD|4h|1|1791374400|100|1@z1', side: 'long', entry: 99, stop: 96, filled: true, outcome: 'SL', resultR: -1.05, date: '2026-10-12', time: '10:00', symbol: 'BTCUSD' };
      const pairs = [{ signal: g, trade: null }, { signal: l1, trade: null }];
      const at = k => { state.ui.sigKind = 'fib'; state.ui.sigLvl = k; return sigLvlPairs(pairs).map(p => ({ e: p.signal.entry, r: p.signal.resultR, f: p.signal.filled, wi: p.signal.lvlWhatIf || '', same: p.signal === g || p.signal === l1 })); };
      const out = { w: g.fibWhatIf, all: at(''), L1: at('L1'), L2: at('L2'), L3: at('L3'), L4: at('L4'), again: sigLvlPairs(pairs)[0].signal === sigLvlPairs(pairs)[0].signal };
      state.ui.sigKind = 'zone'; out.zone = sigLvlPairs(pairs).length; state.ui.sigLvl = '';
      const offs = o => { state.ui.sigKind = 'fib'; state.ui.sigLvlOff = o; return sigLvlPairs(pairs).map(p => p.signal === g ? 'L3' : 'L1'); };
      out.offL1 = offs(['L1']); out.offL3 = offs(['L3']); out.offAll = offs(['L1', 'L2', 'L3', 'L4']); out.offNone = offs([]);
      state.ui.sigKind = 'zone'; out.offZone = (state.ui.sigLvlOff = ['L1'], sigLvlPairs(pairs).length); state.ui.sigLvlOff = []; state.ui.sigKind = 'fib';
      state.ui.sigKind = 'zone';
      return out;
    });
    // L4: risk 3.6883 on 4127.38 = 0.08936%; its 2R is out at the TP, 1R less 0.0826% / 0.08936% = 1 - 0.9243
    const l4r = 1 - 0.0826 / (Math.abs(4127.3808 - 4123.6925) / 4127.3808 * 100);
    check(wi.w && wi.w.L4 && Math.abs(wi.w.L4.resultR - l4r) < 1e-3, 'L4 what-if R: ' + JSON.stringify(wi.w && wi.w.L4));
    check(wi.w && wi.w.L2 && wi.w.L2.outcome === 'not reached' && wi.w.L2.resultR === null, 'L2 not reached: ' + JSON.stringify(wi.w && wi.w.L2));
    check(wi.all.length === 2 && wi.all.every(x => x.same), 'All levels keeps every alert as is: ' + JSON.stringify(wi.all));
    check(wi.L3.length === 1 && wi.L3[0].same && wi.L3[0].r === 0.9, 'L3 = the alert that entered at L3: ' + JSON.stringify(wi.L3));
    check(wi.L1.length === 2 && wi.L1[0].wi === 'L1' && wi.L1[0].r < 0 && Math.abs(wi.L1[0].e - 4170.2992) < 1e-6 && wi.L1[1].same, 'L1 = what-if + the L1 alert: ' + JSON.stringify(wi.L1));
    check(wi.L2.length === 1 && wi.L2[0].f === false && wi.L2[0].wi === 'L2', 'L2 never reached = no fill: ' + JSON.stringify(wi.L2));
    check(wi.L4.length === 1 && Math.abs(wi.L4[0].r - l4r) < 1e-3 && wi.L4[0].f === true, 'L4 = what-if result: ' + JSON.stringify(wi.L4));
    check(wi.again, 'same copy on every redraw');
    check(wi.offL1.join() === 'L3' && wi.offL3.join() === 'L1' && wi.offAll.length === 0 && wi.offNone.length === 2 && wi.offZone === 2, 'Levels on/off by entry level: ' + JSON.stringify([wi.offL1, wi.offL3, wi.offAll, wi.offNone, wi.offZone]));
    check(wi.zone === 2, 'Level ignored outside Fib alerts: ' + wi.zone);
    // Trendline Type: support = lower line (0), resistance = upper line (1); the line
    // comes from the key, or the side when an old key has none.
    const tt = await page.evaluate(() => {
      const mk = (id, line, side) => ({ signal: { id, kind: 'trendline', key: line == null ? 'tl|X' : 'tl|BTCUSD|4h|' + line + '|1|2@' + id, side, entry: 100, stop: 99 }, trade: null });
      const pairs = [mk('s1', 0, 'long'), mk('r1', 1, 'short'), mk('s2', 0, 'long'), mk('old', null, 'short'), mk('sb', 0, 'short'), mk('rb', 1, 'long')];
      const ids = k => { state.ui.sigKind = 'trendline'; state.ui.sigTlType = k; return sigLvlPairs(pairs).map(p => p.signal.id).join(); };
      const out = { all: ids(''), sup: ids('support'), res: ids('resistance'), spbr: ids('spbr'), rsbr: ids('rsbr') };
      state.ui.sigKind = 'fib'; out.fib = sigLvlPairs(pairs).length; state.ui.sigTlType = '';
      return out;
    });
    check(tt.all === 's1,r1,s2,old,sb,rb' && tt.sup === 's1,s2' && tt.res === 'r1,old' && tt.spbr === 'sb' && tt.rsbr === 'rb' && tt.fib === 6, 'trendline type filter: ' + JSON.stringify(tt));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Fib, trendline and 1D+ zone results match the scanner');
  errs.forEach(e => { console.log('     ' + e); failures.push('fib/tl results: ' + e); });
}

// The Signals backtest report: drawn only once its section is open, and its
// numbers checked against a hand-worked run of seven results.
async function sigBacktestRun(seed) {
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    // The Exit-at cache and the alert store load from IndexedDB after "load"; the cache draws
    // the Signals tab again when it lands.
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    const v = await page.evaluate(() => {
      // In time order: +2 -1 -1 +1 | -1 +2 -1, then one never filled and one still open.
      // Equity 2 1 0 1 0 2 1: total +1R, peak 2, deepest fall 2R, 4 alerts under the peak.
      const rs = [2, -1, -1, 1, -1, 2, -1];
      const sg = (i, r, extra) => Object.assign({ id: 'bt' + i, key: 'k' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: 'S' + i + 'USD', side: i % 2 ? 'short' : 'long', score: '',
        market: 'CRYPTO', timeframe: i < 4 ? '4H' : '1D', channel: i < 4 ? 'CRYPTO 4H' : 'CRYPTO 1D', filled: true, outcome: r > 0 ? (r === 2 ? '+2R' : '+1R') : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 }, extra || {});
      state.signals = rs.map((r, i) => sg(i, r)).concat([sg(7, null, { filled: false, outcome: '', resultR: null, date: '2026-10-08' }), sg(8, null, { outcome: 'open', resultR: null, date: '2026-10-09' })]);
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigBtDim: 'channel', sigBtSort: null });
      switchTab('signals'); renderAll();
      const text = id => document.getElementById(id).innerText.replace(/\s+/g, ' ');
      const out = { lazy: [text('sigBacktest'), text('sigSetups')] };
      setSigSec('report');
      out.rep = text('sigBacktest');
      out.edgeStill = text('sigSetups');
      setSigSec('edge');
      out.edge = text('sigSetups');
      out.st = sigRunStats(rs);
      setSigSec('report');
      setSigBtSort('tot');
      const tbls = document.querySelectorAll('#sigBacktest table'); out.firstRow = (tbls[tbls.length - 1].querySelector('tbody tr') || {}).innerText || '';
      const said = [], realToast = toast, realUrl = URL.createObjectURL;
      toast = m => said.push(m); URL.createObjectURL = () => 'blob:x';
      exportSigBacktestCsv();
      toast = realToast; URL.createObjectURL = realUrl;
      out.said = said;
      return out;
    });
    check(v.lazy[0] === '' && v.lazy[1] === '', 'hidden sections should wait until opened: ' + JSON.stringify(v.lazy));
    check(v.edgeStill === '' && v.edge.length > 0, 'edge drawn only when opened: ' + JSON.stringify([v.edgeStill, v.edge.slice(0, 80)]));
    const st = v.st;
    check(st.n === 7 && st.tot === 1 && st.maxDD === 2 && st.longestDD === 4 && st.maxLs === 2 && st.maxWs === 1 && Math.abs(st.pf - 1.25) < 1e-9 && Math.abs(st.payoff - 5 / 3) < 1e-9 && st.wins === 3 && st.losses === 4, 'run stats: ' + JSON.stringify(st));
    const has = t => v.rep.toUpperCase().includes(t.toUpperCase());
    ['GRADED ALERTS 7', 'WIN RATE 43%', 'EXPECTANCY +0.14R', 'TOTAL R +1.00R', 'PROFIT FACTOR 1.25', 'AVERAGE WIN +1.67R', 'AVERAGE LOSS -1.00R', 'PAYOFF RATIO 1.67', 'MAX DRAWDOWN -2.00R longest 4 alerts', 'STREAKS 1W / 2L', 'FILL RATE 89%']
      .forEach(t => check(has(t), 'report should show "' + t + '": ' + v.rep.slice(0, 900)));
    check(/CRYPTO 4h 4 100% 4 50% \+0\.25R \+1\.00R 1\.50 -2\.00R/.test(v.rep) && /CRYPTO 1D 5 80% 3 33% \+0\.00R \+0\.00R 1\.00 -1\.00R/.test(v.rep), 'channel rows: ' + v.rep.slice(-700));
    check(/^CRYPTO 4h/.test(v.firstRow.trim()), 'sorted by total R: ' + v.firstRow);
    check(JSON.stringify(v.said) === '["Exported 9 alerts"]', 'CSV export: ' + JSON.stringify(v.said));
    // The % beside Total R / Average R is the price move (R × the 1% stops), and says so (v.177).
    const strip = await page.evaluate(() => { const el = document.getElementById('sigEdgeStrip'); return { t: el.innerText.replace(/\s+/g, ' '), tip: (el.querySelector('span[title*="price move"]') || {}).title || '' }; });
    check(/Total R \+1\.00R \(\+1\.00% price move\)/i.test(strip.t) && /Average R \+0\.14R \(\+0\.14% price move\)/i.test(strip.t) && /not an account return/.test(strip.tip), 'price move label: ' + JSON.stringify(strip));
    // The R curve (lakky, 2026-11-08): equity 0 2 1 0 1 0 2 1, so a 0-2R axis in 0.5R steps, the
    // deepest fall 2R, dates under alerts 1, 2, 4, 5 and 7, and a tip for the alert under the pointer.
    const c = await page.evaluate(() => ({ y: [...document.querySelectorAll('#sigBtChart .dc-y:not(.dc-y2) span')].map(s => s.textContent), y2: [...document.querySelectorAll('#sigBtChart .dc-y2 span')].map(s => s.textContent),
      x: [...document.querySelectorAll('#sigBtChart .dc-x span')].map(s => s.textContent), dd: document.querySelector('#sigBtChart .dc-ddlab').textContent, start: document.querySelector('#sigBtChart .dc-startlab').textContent,
      head: document.querySelector('#sigBtChart .dc-head').innerText.replace(/\s+/g, ' '), days: ['2026-10-01', '2026-10-02', '2026-10-04', '2026-10-05', '2026-10-07'].map(fmtDay) }));
    check(JSON.stringify(c.y) === '["0R","+0.5R","+1.0R","+1.5R","+2.0R"]' && c.start === 'start 0R' && JSON.stringify(c.y2) === '["0R","-2.0R"]' && c.dd === 'Drawdown from the last high · max -2.00R', 'R curve axis 0-2R, drawdown 2R: ' + JSON.stringify(c));
    check(JSON.stringify(c.x) === JSON.stringify(c.days) && /^Equity curve, every alert at 1R total \+1\.00R · /.test(c.head), 'dates of alerts 1, 2, 4, 5, 7 and the total: ' + JSON.stringify(c));
    // Each draw starts the price loaders (Exit-at walks, SL candles); the last one to finish
    // draws the tab again. Hover only once they are idle (CI, 13 Nov), and send the pointer event
    // to the plot itself, as the touch check below does: a real mouse could land off a plot that a
    // redraw had moved or replaced, and the tip came back empty.
    await page.waitForFunction(() => tgtReady && signalsLoaded && !tgtBusy && !slcBusy, null, { timeout: 8000 });
    const tip7 = await page.evaluate(() => {
      const plot = document.getElementById('sigBtPlot'), r = plot.getBoundingClientRect();
      plot.dispatchEvent(new PointerEvent('pointermove', { clientX: r.right - 1, clientY: r.top + r.height / 2, pointerType: 'mouse', bubbles: true }));
      return plot.querySelector('.dc-tip').innerText.replace(/\s+/g, ' ').trim();
    });
    check(/^#7 · .* 10:00 S6USD Long 1D -1\.00R SL Total \+1\.00R -1\.00R from the high$/.test(tip7), 'tip at the last alert: ' + tip7);
    // On a phone or iPad a finger lifting also "leaves": the tip stays until a tap elsewhere.
    const touch = await page.evaluate(() => {
      const plot = document.getElementById('sigBtPlot'), r = plot.getBoundingClientRect(), tip = plot.querySelector('.dc-tip'), x = r.left + r.width / 7 * 2;
      const ev = (type, cx, el) => (el || plot).dispatchEvent(new PointerEvent(type, { clientX: cx, clientY: r.top + r.height / 2, pointerType: 'touch', bubbles: true }));
      ev('pointerdown', x); ev('pointerup', x); ev('pointerleave', x);
      const after = tip.classList.contains('hidden') ? 'hidden' : tip.innerText.replace(/\s+/g, ' ').trim();
      ev('pointerdown', 5, document.body);
      return { after, away: tip.classList.contains('hidden') };
    });
    check(/^#2 · .* S1USD Short 4H -1\.00R SL Total \+1\.00R -1\.00R from the high$/.test(touch.after) && touch.away, 'a tap keeps its tip until a tap elsewhere: ' + JSON.stringify(touch));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals backtest report: drawn when opened, numbers by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('signals backtest: ' + e); });
}

// Worst week / worst month (v.227, lakky 2026-12-05: "add a filter on worst week and month so i can see what can be
// the worst output come"): the cards on top of Signals and in the Demo account worked out by hand, and a tap makes
// the whole tab that week / month (Period Custom) with Back to the period it came from.
async function worstSpanRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const card = (sel) => page.evaluate(sel => { const el = document.querySelector(sel); return el ? { t: el.innerText.replace(/\s+/g, ' ').trim(), tip: el.title, btn: el.getAttribute('role') } : null; }, sel);
  const view = () => page.evaluate(() => { const t = id => (document.getElementById(id) || {}).innerText || ''; const p = state.ui.sigPeriod;
    return { p: [p.mode, p.from, p.to, !!p.worst], strip: t('sigEdgeStrip').replace(/\s+/g, ' '), note: t('sigWorstNote').replace(/\s+/g, ' '), sum: t('sigWhichSum'),
      inputs: [document.getElementById('sigCustomFrom').value, document.getElementById('sigCustomTo').value], wide: document.documentElement.scrollWidth }; });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    // ---- Pure: a tie goes to the newer span, a span is cut to the period, a whole month by its name ----
    const pure = await page.evaluate(() => {
      const it = (date, v) => ({ date, v }), L = [it('2026-10-28', -1), it('2026-10-30', -1), it('2026-11-03', 2)], R = { from: '2026-10-28', to: '2026-11-30' };
      const tie = worstSpan([it('2026-10-06', -1), it('2026-10-13', -1), it('2026-10-20', 1)], 'w'), cut = worstSpan(L, 'w', R), mo = worstSpan(L, 'm', R), whole = worstSpan([it('2026-10-28', -1), it('2026-11-03', 2)], 'm');
      return { tie: [tie.worst.from, tie.worst.to, tie.n, tie.lost], cut: [cut.worst.from, cut.worst.to, cut.worst.v, cut.worst.cut, worstSpanTxt(cut)], mo: [mo.worst.from, mo.worst.to, mo.worst.cut, worstSpanTxt(mo)], whole: [whole.worst.from, whole.worst.to, worstSpanTxt(whole)], none: worstSpan([], 'w') };
    });
    check(JSON.stringify(pure.tie) === '["2026-10-12","2026-10-18",3,2]', 'a tie goes to the newer week (Mon 12 - Sun 18 Oct), 2 of 3 lost: ' + JSON.stringify(pure.tie));
    check(JSON.stringify(pure.cut) === '["2026-10-28","2026-11-01",-2,true,"28 Oct – 1 Nov"]', 'week cut to the period (from 28 Oct): ' + JSON.stringify(pure.cut));
    check(JSON.stringify(pure.mo) === '["2026-10-28","2026-10-31",true,"28–31 Oct"]' && JSON.stringify(pure.whole) === '["2026-10-01","2026-10-31","Oct 2026"]' && pure.none === null, 'month cut / whole: ' + JSON.stringify(pure));

    // ---- The tab: 10 trendline alerts at 1% stops, R by hand ----
    // Weeks (Mon-Sun): 5-11 Oct -1 · 12-18 Oct -2 · 26 Oct-1 Nov -3 · 2-8 Nov +4 · 9-15 Nov +1 = -1R; 3 of 5 lost, avg -0.20R.
    // Months: Oct -6R (6 trades), Nov +5R: 1 of 2 lost. Demo $100, $1 a trade: before 27 Oct $97, so the worst week is -3/97 = -3.09%.
    await page.evaluate(() => {
      const L = [['2026-10-06', -1], ['2026-10-13', -1], ['2026-10-15', -1], ['2026-10-27', -1], ['2026-10-28', -1], ['2026-10-30', -1], ['2026-11-03', 2], ['2026-11-05', 2], ['2026-11-10', 2], ['2026-11-12', -1]];
      state.signals = L.map(([date, r], i) => ({ id: 'ws' + i, key: 'ws' + i, kind: 'trendline', date, time: '10:00', symbol: 'W' + i + 'USD', side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, entry: 100, stop: 99 }));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigMarket: '', sigAsset: '', sigCoins: '', mktFilter: '', mvFilter: '', sigTgt: '', sigNoFee: false, sigSkipTiny: false, sigSec: 'alerts' });
      state.ui.sigDemo = { start: 100, mode: 'fixed', fixed: 1, real: false };
      switchTab('signals'); renderAll();
    });
    let w = await card('#sigEdgeStrip [data-strip="worstw"]'), m = await card('#sigEdgeStrip [data-strip="worstm"]');
    check(w && /^Worst week -3\.00R 26 Oct – 1 Nov · 3 trades lost in 3 of 5 weeks · tap to see it$/i.test(w.t) && w.btn === 'button', 'worst week card: ' + JSON.stringify(w));
    check(w && w.tip === 'The worst calendar week (Monday to Sunday, by the day each alert fired): 3 trades, 0W / 3L, -3.00R (-3.00% price move). 3 of the 5 weeks with trades lost; an average week made -0.20R. Tap to see only that week.', 'worst week tip: ' + (w && w.tip));
    check(m && /^Worst month -6\.00R Oct 2026 · 6 trades lost in 1 of 2 months · tap to see it$/i.test(m.t) && m.btn === 'button', 'worst month card: ' + JSON.stringify(m));
    let v = await view();
    check(/Total R -1\.00R/i.test(v.strip) && v.note === '' && !v.p[3], 'all history first: ' + JSON.stringify(v));

    // Tap the worst week: Period Custom 26 Oct - 1 Nov, its 3 alerts only, a note with the way back.
    await page.click('#sigEdgeStrip [data-strip="worstw"]');
    v = await view();
    check(JSON.stringify(v.p) === '["custom","2026-10-26","2026-11-01",true]' && JSON.stringify(v.inputs) === '["2026-10-26","2026-11-01"]', 'tap → that week: ' + JSON.stringify(v));
    check(/Alerts 3 /i.test(v.strip) && /Total R -3\.00R/i.test(v.strip) && v.note === 'Showing the worst week of All: 26 Oct – 1 Nov · Back to All' && /Worst week 26 Oct – 1 Nov/.test(v.sum), 'the week alone: ' + JSON.stringify(v));
    w = await card('#sigEdgeStrip [data-strip="worstw"]');
    check(w && /the only week in view$/i.test(w.t) && w.btn === null, 'one week in view: no tap: ' + JSON.stringify(w));
    check(v.wide <= 390, 'no sideways scroll on a phone: ' + v.wide);
    await page.click('#sigWorstBack');
    v = await view();
    check(JSON.stringify(v.p) === '["all","","",false]' && /Total R -1\.00R/i.test(v.strip) && v.note === '', 'Back to All: ' + JSON.stringify(v));

    // The worst month, then its worst week (cut to the month's end): Back still goes to All.
    await page.click('#sigEdgeStrip [data-strip="worstm"]');
    v = await view();
    check(JSON.stringify(v.p) === '["custom","2026-10-01","2026-10-31",true]' && /Alerts 6 /i.test(v.strip) && /Total R -6\.00R/i.test(v.strip) && /^Showing the worst month of All: Oct 2026 · Back to All$/.test(v.note), 'tap → October: ' + JSON.stringify(v));
    w = await card('#sigEdgeStrip [data-strip="worstw"]');
    check(w && /^Worst week -3\.00R 26–31 Oct · 3 trades lost in 3 of 3 weeks/i.test(w.t), 'October\'s worst week, cut to 31 Oct: ' + JSON.stringify(w));
    await page.click('#sigEdgeStrip [data-strip="worstw"]');
    v = await view();
    check(JSON.stringify(v.p) === '["custom","2026-10-26","2026-10-31",true]' && /Total R -3\.00R/i.test(v.strip) && v.note === 'Showing the worst week of All: 26–31 Oct · Back to All', 'worst week of the worst month, Back to All: ' + JSON.stringify(v));
    // A period picked by hand ends the worst view.
    await page.evaluate(() => setSigPeriod('all'));
    v = await view();
    check(v.p[0] === 'all' && !v.p[3] && v.note === '', 'a period picked by hand: ' + JSON.stringify(v));

    // ---- Demo account: the same weeks and months in money ----
    await page.evaluate(() => setSigSec('demo'));
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/i.test(document.getElementById('sigDemoOut').innerText));
    w = await card('#sigDemoStats [data-demo="worstw"]'); m = await card('#sigDemoStats [data-demo="worstm"]');
    const end = await card('#sigDemoStats [data-demo="end"]');
    check(end && /^Final balance \$99\.00/i.test(end.t), 'demo final balance $99: ' + JSON.stringify(end));
    check(w && /^Worst week -\$3\.00 26 Oct – 1 Nov · -3\.09% lost in 3 of 5 weeks · tap to see it$/i.test(w.t) && w.btn === 'button' && /-3\.09% of the \$97\.00 balance before its first trade/.test(w.tip), 'demo worst week: ' + JSON.stringify(w));
    check(m && /^Worst month -\$6\.00 Oct 2026 · -6\.00% lost in 1 of 2 months · tap to see it$/i.test(m.t) && /average month made -\$0\.50/.test(m.tip), 'demo worst month: ' + JSON.stringify(m));
    // Results by week / month tag the same row "worst".
    const tag = by => page.evaluate(by => { demoSetBy(by); return [...document.querySelectorAll('#sigDemoPeriods [data-worstrow]')].map(s => s.closest('tr').dataset.demorow); }, by);
    const tw = await tag('week'), tm = await tag('month');
    check(JSON.stringify(tw) === '["week of 2026-10-26"]' && JSON.stringify(tm) === '["2026-10"]', 'Results by week / month tag the worst row: ' + JSON.stringify([tw, tm]));
    // A tap in the Demo account: the tab becomes that week and the account starts it from $100.
    await page.click('#sigDemoStats [data-demo="worstw"]');
    await page.waitForFunction(() => /Final balance \$97\.00/i.test((document.querySelector('#sigDemoStats [data-demo="end"]') || {}).innerText || ''), null, { timeout: 5000 }).catch(() => {});
    v = await view();
    const end2 = await card('#sigDemoStats [data-demo="end"]');
    check(JSON.stringify(v.p) === '["custom","2026-10-26","2026-11-01",true]' && end2 && /^Final balance \$97\.00/i.test(end2.t), 'demo tap → that week from $100: ' + JSON.stringify([v.p, end2]));
    await page.click('#sigWorstBack');
    v = await view();
    check(v.p[0] === 'all' && !v.p[3] && v.note === '', 'Back from the demo tap: ' + JSON.stringify(v.p));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals worst week / month: cards by hand, tap shows that span, Back');
  errs.forEach(e => { console.log('     ' + e); failures.push('worst week / month: ' + e); });
}

// Signals redesign (v.167): two filter panels that fold to one line, Reset, the Coins
// filter (Top 3 / Top 5 / Picks, by market cap or most alerts), the Backtest report's
// "How sure is this?" and "Top coins vs all crypto", worked out by hand. Then the
// rebuilt history (several MB from 1 Jun) is downloaded once, and fib / trendline
// records keep the scanner's fill and close times.
async function sigRedesignRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const H = 3600e3, cutoff = Date.now() - 2 * 24 * H, isoAt = t => new Date(t).toISOString();
  const sent = Math.floor((cutoff - 30 * H) / 1000), sentOld = Math.floor((cutoff - 60 * 24 * H) / 1000);
  const files = {
    // One rebuilt alert from 2 days back, one from 2 months back (older than any refresh window).
    'fibtl_rebuild_records.jsonl': JSON.stringify({ market: 'crypto', symbol: 'RBFIBUSD', tf: '1d', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
      id: 'fib|RBFIBUSD@1|rb', key: 'fib|RBFIBUSD', sent_ts: sent, rebuild: true }) + '\n'
      + JSON.stringify({ market: 'crypto', symbol: 'RBOLDUSD', tf: '1d', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
      id: 'fib|RBOLDUSD@1|rb', key: 'fib|RBOLDUSD', sent_ts: sentOld, rebuild: true }),
    'fibtl_rebuild_results.json': JSON.stringify({ 'fib|RBFIBUSD@1|rb': { outcome: '2R', filled: true, resolved: true, r1: true, r2: true, sl: false, be: false, fill_ts: sent + 3600, end_ts: sent + 6 * 3600 } }),
    'fibtl_rebuild_meta.json': JSON.stringify({ cutoff: isoAt(cutoff), built_at: isoAt(cutoff) }),
  };
  const hits = {};
  await ctx.route(url => !url.href.startsWith(base), async r => {
    const u = r.request().url();
    if (!u.includes('/scanner-runtime-state/')) return r.abort();
    const f = u.split('/').pop().split('?')[0];
    hits[f] = (hits[f] || 0) + 1;
    return r.fulfill({ status: 200, body: files[f] != null ? files[f] + '\n' : f.endsWith('.json') ? '{}' : '' });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => (state.signals || []).some(g => g.symbol === 'RBFIBUSD'), null, { timeout: 8000 });
    // Fill and close times: 1h and 6h after the alert, so 5 hours in the trade.
    const rb = await page.evaluate(() => { const g = state.signals.find(x => x.symbol === 'RBFIBUSD'); return [g.endTs - g.fillTs, g.outcome]; });
    check(rb[0] === 5 * 3600 && rb[1] === '+1R', 'rebuilt record keeps fill / close times: ' + JSON.stringify(rb));
    const once = Object.assign({}, hits);
    await page.evaluate(() => autoRefreshAlerts(true));
    await page.evaluate(() => autoRefreshAlerts(true));
    check(once['fibtl_rebuild_records.jsonl'] === 1 && hits['fibtl_rebuild_records.jsonl'] === 1 && hits['fibtl_rebuild_results.json'] === 1 && hits['zone_rebuild_4h.jsonl'] === 1,
      'rebuilt history read once while unchanged: ' + JSON.stringify(hits));
    check(hits['fibtl_rebuild_meta.json'] === 3 && hits['fib_trendline_alert_records.jsonl'] === 3, 'meta and live files read every time: ' + JSON.stringify(hits));
    // A new rebuild (new built_at) is read again, once.
    files['fibtl_rebuild_meta.json'] = JSON.stringify({ cutoff: isoAt(cutoff), built_at: isoAt(cutoff + 60e3) });
    await page.evaluate(() => autoRefreshAlerts(true));
    await page.evaluate(() => autoRefreshAlerts(true));
    check(hits['fibtl_rebuild_records.jsonl'] === 2, 'a new rebuild is read once more: ' + JSON.stringify(hits));
    // lakky, 2026-11-09 (Fib 608 -> 531 on one PC): after "Delete all signals" the device took
    // back only the last days, and "Load scanner alerts" (Last 1 month) only a month, while it
    // still counted the rebuild as taken. The whole rebuilt history must come back either way.
    const syms = () => page.evaluate(() => (state.signals || []).filter(g => g.rb).map(g => g.symbol).sort().join(','));
    check(await syms() === 'RBFIBUSD,RBOLDUSD', 'both rebuilt alerts held: ' + await syms());
    await page.evaluate(() => { state.signals = []; save(); return autoRefreshAlerts(true); });
    check(await syms() === 'RBFIBUSD,RBOLDUSD', 'after Delete all signals the rebuilt history comes back: ' + await syms());
    check(hits['fibtl_rebuild_records.jsonl'] === 3, 'read again because the device lost it: ' + JSON.stringify(hits));
    await page.evaluate(() => autoRefreshAlerts(true));
    check(hits['fibtl_rebuild_records.jsonl'] === 3, 'then skipped again while held: ' + JSON.stringify(hits));
    await page.evaluate(() => { state.signals = []; save(); openScannerImport(); });
    await page.waitForFunction(() => /alerts/.test((document.getElementById('scanStatus') || {}).innerText || '') && !/Fetching/.test(document.getElementById('scanStatus').innerText), null, { timeout: 8000 });
    const st = await page.evaluate(() => document.getElementById('scanStatus').innerText);
    check(/with the scanner's rebuilt history/.test(st), 'Load scanner alerts says it brings the rebuilt history: ' + st);
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(300);
    check(await syms() === 'RBFIBUSD,RBOLDUSD', 'Load scanner alerts (Last 1 month) brings the whole rebuilt history: ' + await syms());

    // lakky, 2026-12-07: pick the timeframes to load ("only 1D data"), and longer ranges. A 4H rebuilt alert joins.
    files['fibtl_rebuild_records.jsonl'] += '\n' + JSON.stringify({ market: 'crypto', symbol: 'RB4HUSD', tf: '4h', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
      id: 'fib|RB4HUSD@1|rb', key: 'fib|RB4HUSD', sent_ts: sent, rebuild: true });
    files['fibtl_rebuild_meta.json'] = JSON.stringify({ cutoff: isoAt(cutoff), built_at: isoAt(cutoff + 120e3) });
    await page.evaluate(() => { state.signals = []; state.ui.sigImpTf = ['1D']; save(); return autoRefreshAlerts(true); });
    check(await syms() === 'RBFIBUSD,RBOLDUSD', 'with 1D picked the quiet refresh leaves the 4H alert out: ' + await syms());
    await page.evaluate(() => { state.ui.sigImpTf = []; return autoRefreshAlerts(true); });
    check(await syms() === 'RB4HUSD,RBFIBUSD,RBOLDUSD', 'back on All the rebuilt history is read again with the 4H alert: ' + await syms());
    await page.evaluate(() => { state.signals = []; state.ui.sigImpTf = ['1D']; state.ui.sigImpBack = '12'; save(); openScannerImport(); });
    await page.waitForFunction(() => /alerts/.test((document.getElementById('scanStatus') || {}).innerText || '') && !/Fetching/.test(document.getElementById('scanStatus').innerText), null, { timeout: 8000 });
    const dlg = await page.evaluate(() => [document.getElementById('scanBack').value, [...document.querySelectorAll('#scanTf button[aria-pressed="true"]')].map(b => b.dataset.tf).join(','),
      [...document.getElementById('scanBack').options].map(o => o.value).join(','), document.getElementById('scanStatus').innerText]);
    check(dlg[0] === '12' && dlg[1] === '1D' && dlg[2] === '7d,1,3,6,12,2025,0' && /1D · earliest/.test(dlg[3]) && /^2 alerts/.test(dlg[3]), 'dialog remembers 12 months + 1D, lists the ranges: ' + JSON.stringify(dlg));
    await page.click('#scanTf button[data-tf="4H"]');
    await page.selectOption('#scanBack', '2025');
    await page.waitForFunction(() => /4H \+ 1D/.test(document.getElementById('scanStatus').innerText) && /no alerts before/.test(document.getElementById('scanOut').innerText), null, { timeout: 8000 });
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(300);
    const kept = await page.evaluate(() => [JSON.stringify(state.ui.sigImpTf), state.ui.sigImpBack]);
    check(await syms() === 'RB4HUSD,RBFIBUSD,RBOLDUSD' && kept[0] === '["4H","1D"]' && kept[1] === '2025', 'Import takes 1D + 4H and keeps the pick: ' + await syms() + ' ' + kept);
    await page.evaluate(() => { state.ui.sigImpTf = []; state.ui.sigImpBack = '1'; save(); });

    // The 2025 history (own files): read only when the range reaches before 1 Jun 2026, and not by the quiet refresh.
    const ts25 = Math.floor(Date.parse('2025-03-10T10:00:00+05:30') / 1000);
    files['fibtl_rebuild_2025_records.jsonl'] = JSON.stringify({ market: 'crypto', symbol: 'RB25USD', tf: '1d', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 },
      id: 'fib|RB25USD@1|rb', key: 'fib|RB25USD', sent_ts: ts25, rebuild: true })
      + '\n' + JSON.stringify({ market: 'crypto', symbol: 'RBDUPUSD', tf: '1d', price: 101, kind: 'fib', plan: { side: 'long', entry: 100, sl: 99 }, id: 'fib|RBDUPUSD@1|rb', key: 'fib|RBDUPUSD', sent_ts: sent, rebuild: true });
    files['fibtl_rebuild_2025_results.json'] = JSON.stringify({ 'fib|RB25USD@1|rb': { outcome: '2R', filled: true, resolved: true, r1: true, r2: true, sl: false, be: false, fill_ts: ts25 + 3600, end_ts: ts25 + 6 * 3600 } });
    const has = () => page.evaluate(() => (state.signals || []).filter(g => /^RB(25|DUP)USD$/.test(g.symbol)).map(g => g.symbol).sort().join(','));
    const h25 = () => hits['fibtl_rebuild_2025_records.jsonl'] || 0, h25a = h25();
    await page.evaluate(() => autoRefreshAlerts(true));
    check(h25() === h25a && await has() === '', 'the quiet refresh never reads the 2025 files: ' + JSON.stringify(hits));
    const loadRange = async v => {
      await page.evaluate(() => { state.signals = []; save(); openScannerImport(); });
      await page.waitForFunction(() => !/Fetching/.test(document.getElementById('scanStatus').innerText), null, { timeout: 8000 });
      await page.selectOption('#scanBack', v);
      await page.waitForFunction(() => !/Fetching/.test(document.getElementById('scanStatus').innerText), null, { timeout: 8000 });
      await page.waitForTimeout(200);
      await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(300);
    };
    await loadRange('3');
    check(h25() === h25a && await has() === '', 'Last 3 months does not read the 2025 files: ' + JSON.stringify(hits));
    await loadRange('12');
    check(await has() === '', 'Last 12 months leaves March 2025 out and takes no alert twice: ' + await has());
    await loadRange('2025');
    check(await has() === 'RB25USD' && h25() > h25a, 'Since 1 Jan 2025 brings the March 2025 alert, not a copy of one the base rebuild has: ' + await has());
    const n25 = await page.evaluate(() => state.signals.filter(g => g.symbol === 'RBFIBUSD').length);
    check(n25 === 1, 'the base rebuild alert is held once: ' + n25);
    await page.evaluate(() => { state.ui.sigImpTf = []; state.ui.sigImpBack = '1'; save(); });

    const v = await page.evaluate(() => {
      const text = id => (document.getElementById(id) || {}).innerText.replace(/\s+/g, ' ');
      const out = {};
      out.coins = ['BTCUSD', 'ETHUSD', '1000PEPEUSD', 'TSLAXUSD', 'SOXLBUSD', 'NVDAXUSD', 'MRVL', 'XAUTUSD', 'SLVONUSD', 'TRXUSD', 'S0USD'].map(s => coinOf({ symbol: s, market: 'CRYPTO' }) || '-').join(' ')
        + ' ' + (coinOf({ symbol: 'RELIANCE', market: 'NSE' }) || '-');
      // In time order. BTC +2 +2 -1 +2 | ETH +2 -1 +2 | XRP -1 | BNB +2 | SOL -1 -1 | DOGE -1 -1 -1 | ADA -1 +2,
      // then an xStock, gold and an NSE stock (not coins).
      const plan = [['BTC', 2], ['BTC', 2], ['BTC', -1], ['BTC', 2], ['ETH', 2], ['ETH', -1], ['ETH', 2], ['XRP', -1], ['BNB', 2], ['SOL', -1], ['SOL', -1],
        ['DOGE', -1], ['DOGE', -1], ['DOGE', -1], ['ADA', -1], ['ADA', 2], ['TSLAX', 2], ['XAUT', -1], ['RELIANCE', -1]];
      const hrs = [2, 4, 10, 30];
      state.signals = plan.map(([c, r], i) => {
        const nse = c === 'RELIANCE', t0 = Date.parse('2026-10-' + String(i + 1).padStart(2, '0') + 'T10:00:00+05:30') / 1000;
        const g = { id: 'rd' + i, key: 'rd' + i, kind: 'fib', date: '2026-10-' + String(i + 1).padStart(2, '0'), time: '10:00', symbol: nse ? c : c + 'USD', side: 'long', score: '',
          market: nse ? 'NSE' : 'CRYPTO', timeframe: '4H', channel: (nse ? 'NSE' : 'CRYPTO') + ' 4H', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 };
        if (c === 'BTC') { g.fillTs = t0 + 600; g.endTs = g.fillTs + hrs[i] * 3600; }
        return g;
      });
      Object.assign(state.ui, { sigKind: 'fib', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigTgt: '', sigNoFee: false,
        sigStop: { mode: 'off' }, sigTrail: { on: false }, sigHold: 'tp', sigCoins: '', sigCoinRank: 'cap', sigCoinPicks: undefined, sigFold: {}, sigLvl: '' });
      switchTab('signals'); renderAll();
      const alerts = () => text('sigEdgeStrip').match(/Alerts (\d+)/)[1];
      out.all = alerts();
      out.panels = [!!document.querySelector('#sigWhichPanel #sigPeriodBar'), !!document.querySelector('#sigRulesPanel #sigTgtBar'), !!document.querySelector('#sigWhichPanel #sigCoinBar')];
      document.querySelector('#sigCoinBar button[data-coins="top3"]').click();
      state.ui.coinNames = true; renderSignalsTable();
      out.top3 = [alerts(), text('sigCoinList'), /Total R \+7\.00R/.test(text('sigEdgeStrip')), text('sigWhichSum'), text('sigPeriodHint')];
      document.getElementById('sigCoinRank').value = 'alerts'; document.getElementById('sigCoinRank').dispatchEvent(new Event('change'));
      out.byAlerts = [alerts(), text('sigCoinList')];
      setSigCoinRank('cap');
      document.querySelector('#sigCoinBar button[data-coins="picks"]').click();
      out.picks = [alerts(), [...document.querySelectorAll('#sigCoinPicks .sig-coin.on')].map(b => b.dataset.coin).join(',')];
      document.querySelector('#sigCoinPicks button[data-coin="SOL"]').click();
      out.unpick = [alerts(), JSON.stringify(state.ui.sigCoinPicks)];
      toggleSigCoinPick('SOL');
      // The report, with Top 3 picked: its numbers are Top 3's, the compare has every group.
      setSigCoins('top3'); setSigSec('report');
      out.rep = text('sigBacktest');
      out.sure = text('sigSure');
      out.rows = [...document.querySelectorAll('#sigCoinCmp tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ').trim());
      out.cur = (document.querySelector('#sigCoinCmp tr.cur') || {}).innerText;
      out.verdict = text('sigCoinCmp').match(/Top 3 [^\n]*?(likely real, not luck|maybe: needs more alerts|could be luck|too few alerts to tell)/);
      out.verdict = out.verdict && out.verdict[1];
      out.lastTable = (() => { const t = document.querySelectorAll('#sigBacktest table'); return t[t.length - 1].querySelector('thead').innerText.replace(/\s+/g, ' '); })();
      // Pure figures.
      const a = [2, 2, 2, -1, 2, 2, 2, -1, 2, 2, 2, -1], b = [-1, -1, 2, -1, -1, -1, 2, -1, -1, -1, -1, -1];
      out.gap = [sigGapWord(sigGap(a, b)).w, sigGapWord(sigGap(a, a.slice().reverse())).w, sigGapWord(sigGap(a.slice(0, 5), b)).w];
      out.mean = sigMeanRange(sigRunStats([2, -1, -1, 1, -1, 2, -1]));
      out.win = sigWinRange(3, 7);
      // Panels: fold one, it says its settings in one line; Reset inside the title doesn't unfold it.
      setSigSec('alerts'); setSigCoins('');
      return out;
    });
    check(v.coins === 'BTC ETH 1000PEPE - - - - - - TRX S0 -', 'coins: ' + v.coins);
    check(v.all === '19' && v.panels.every(Boolean), 'all alerts, panels: ' + JSON.stringify([v.all, v.panels]));
    check(v.top3[0] === '8' && v.top3[1] === 'BTC, ETH, XRP' && v.top3[2] && /Top 3 \(BTC, ETH, XRP\)/.test(v.top3[3]) && /BTC, ETH, XRP/.test(v.top3[4]), 'Top 3: ' + JSON.stringify(v.top3));
    check(v.byAlerts[0] === '10' && v.byAlerts[1] === 'BTC, DOGE, ETH', 'Top 3 by most alerts: ' + JSON.stringify(v.byAlerts));
    check(v.picks[0] === '9' && v.picks[1] === 'BTC,ETH,SOL' && v.unpick[0] === '7' && v.unpick[1] === '["BTC","ETH"]', 'picks: ' + JSON.stringify([v.picks, v.unpick]));
    // Top 3: 8 results, total +7, 5 wins; BTC's times 2h 4h 10h 30h: median 7h.
    check(/GRADED ALERTS 8/i.test(v.rep) && /TOTAL R \+7\.00R/i.test(v.rep) && /Too few to trust · 8/.test(v.sure) && /median 7\.0h/.test(v.sure) && /4 trades, fill to close/.test(v.sure), 'report on Top 3: ' + v.sure);
    const row = k => v.rows.find(r => r.startsWith(k)) || '';
    check(/^All crypto 7 coins 16 16 44% \+0\.31R .* \+5\.00R/.test(row('All crypto')), 'all crypto row: ' + row('All crypto'));
    check(/^Top 3 BTC, ETH, XRP 8 8 63% \+0\.88R .* \+7\.00R/.test(row('Top 3')), 'top 3 row: ' + row('Top 3'));
    check(/^Top 5 BTC, ETH, XRP, BNB, SOL 11 11 55% \+0\.64R .* \+7\.00R/.test(row('Top 5')), 'top 5 row: ' + row('Top 5'));
    check(/^Other coins not in the top 5 5 5 20% -0\.40R .* -2\.00R/.test(row('Other coins')), 'other coins row: ' + row('Other coins'));
    check(/^Your picks BTC, ETH, SOL 9 9 56% \+0\.67R .* \+6\.00R/.test(row('Your picks')), 'picks row: ' + row('Your picks'));
    check(/^BTC 4 4 75% \+1\.25R/.test(row('BTC')) && /^DOGE/.test(row('DOGE')) === false, 'each coin: ' + v.rows.join(' | '));
    check(/^Top 3/.test(v.cur || '') && v.verdict === 'too few alerts to tell', 'current group and verdict: ' + JSON.stringify([v.cur, v.verdict]));
    check(/^Channel/i.test(v.lastTable.trim()), 'breakdown table stays last: ' + v.lastTable);
    check(JSON.stringify(v.gap) === '["likely real, not luck","could be luck","too few alerts to tell"]', 'gap words: ' + JSON.stringify(v.gap));
    // t(6) = 2.447 from the table: 1/7 ± 2.447 × 1.4639 / √7.
    check(v.mean && Math.abs(v.mean.lo - (1 / 7 - 2.447 * 1.46385 / Math.sqrt(7))) < 0.02 && Math.abs(v.mean.hi - (1 / 7 + 2.447 * 1.46385 / Math.sqrt(7))) < 0.02, 'mean range: ' + JSON.stringify(v.mean));
    check(v.win && Math.abs(v.win.lo - 15.82) < 0.05 && Math.abs(v.win.hi - 74.95) < 0.05, 'Wilson 3 of 7: ' + JSON.stringify(v.win));
    // Fold the rules panel by its title; it says its settings; Reset doesn't unfold it.
    await page.click('#sigRulesPanel > summary h3');
    // The details "toggle" event fires on a later task, so wait for it to be saved.
    await page.waitForFunction(() => state.ui.sigFold && state.ui.sigFold.rules === true, null, { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => setSigTgt('2R'));
    const f1 = await page.evaluate(() => ({ open: document.getElementById('sigRulesPanel').open, fold: state.ui.sigFold, sum: document.getElementById('sigRulesSum').innerText, reset: !!document.getElementById('sigRulesResetBtn') }));
    check(f1.open === false && f1.fold.rules === true && /exit at 2R · stop stays · held till TP or SL · with fees/.test(f1.sum) && f1.reset, 'folded rules: ' + JSON.stringify(f1));
    await page.click('#sigRulesResetBtn');
    const f2 = await page.evaluate(() => ({ open: document.getElementById('sigRulesPanel').open, tgt: state.ui.sigTgt, sum: document.getElementById('sigRulesSum').innerText, reset: !!document.getElementById('sigRulesResetBtn') }));
    check(f2.open === false && f2.tgt === '' && f2.sum === "scanner's own exits · with fees" && !f2.reset, 'after Reset: ' + JSON.stringify(f2));
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => { switchTab('signals'); renderAll(); });
    const f3 = await page.evaluate(() => [document.getElementById('sigRulesPanel').open, document.getElementById('sigWhichPanel').open]);
    check(f3[0] === false && f3[1] === true, 'fold kept after reload: ' + JSON.stringify(f3));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals redesign: panels, Coins filter, top coins compare, how sure, history read once, by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('signals redesign: ' + e); });
}

// Charts (lakky, 2026-11-08: "anywhere where graph is using or showing make it usable and
// more informative"). The Dashboard's and the broker report's tips worked out by hand, then the
// Dashboard chart on the real Chart.js: the same file the page loads from the CDN (same
// integrity hash), served here from node_modules.
async function chartsRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const cdn = u => u.href.startsWith('https://cdn.jsdelivr.net/npm/chart.js@');
  const lib = fs.readFileSync(path.join(ROOT, 'node_modules/chart.js/dist/chart.umd.js'));
  await ctx.route(cdn, r => r.fulfill({ status: 200, contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: lib }));
  await ctx.route(url => !url.href.startsWith(base) && !cdn(url), r => r.abort());
  // Three crypto trades today: +$3, -$1, +$2.
  const d = new Date(Date.now() - 5.5 * 3600e3), today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const tr = (i, exit, qty) => ({ id: 'ch' + i, accountId: 'acc_cry', date: today, exitDate: today, time: '10:1' + i, exitTime: '11:00', symbol: 'BTCUSD', direction: 'long', entry: 100, exit, stop: 99, qty, fees: 0, leverage: 10, setup: 'Breakout', notes: '', updatedAt: seed.savedAt, pnl: (exit - 100) * qty, risk: qty, r: exit - 100 });
  const data = Object.assign({}, seed, { trades: [tr(0, 101, 3), tr(1, 99.5, 2), tr(2, 102, 1)] });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(data));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    // By hand: a day that closed at +$10 (+$11 before fees), made +$4 on 3 trades, $2 under a +$12 high.
    const p = await page.evaluate(() => {
      const dd = { date: '2026-11-05', n: 3, w: 2, l: 1, pnl: 4, net: 10, gross: 11, dd: -2, peak: 12 };
      const closed = [{ net: 5, fees: 0.5, held: 90 }, { net: -8, fees: 0, held: null }], data = [0, 5, -3];
      return { net: eqTipLines(dd, 'net', 'USD'), gross: eqTipLines(dd, 'gross', 'USD'), dd: eqTipLines(dd, 'dd', 'USD'), one: eqTipLines(Object.assign({}, dd, { n: 1, w: 1, l: 0, dd: 0 }), 'net', 'USD'),
        bt: [0, 1, 2].map(i => btTipLines(closed, data, i, 'USD')), day: longDay('2026-11-05'), held: btHeld(90) };
    });
    check(JSON.stringify(p.net) === '["Total +$10.00","That day +$4.00 · 3 trades (2W / 1L)","Under the high by $2.00"]', 'equity tip, net: ' + JSON.stringify(p.net));
    check(p.gross[0] === 'Total before fees +$11.00' && JSON.stringify(p.dd) === '["Drawdown -$2.00 from a high of +$12.00","That day +$4.00 · 3 trades (2W / 1L)"]', 'equity tip, gross and drawdown: ' + JSON.stringify([p.gross, p.dd]));
    check(JSON.stringify(p.one) === '["Total +$10.00","That day +$4.00 · 1 trade (1W / 0L)"]', 'one trade, at the high: ' + JSON.stringify(p.one));
    check(/^Thu,? 5 Nov 2026$/.test(p.day), 'a day in full: ' + p.day);
    check(JSON.stringify(p.bt) === JSON.stringify(['Start +$0.00', ['Trade +$5.00 (fees $0.50)', 'Held ' + p.held, 'Total +$5.00'], ['Trade -$8.00', 'Total -$3.00', 'Under the high by $8.00']]), 'broker report tip: ' + JSON.stringify(p.bt));
    // The real chart: hovering anywhere over it picks today and shows what it did.
    await page.evaluate(() => { state.ui.allCur = 'USD'; switchTab('dashboard'); renderAll(); });
    await page.waitForFunction(() => typeof Chart !== 'undefined' && mainEquityChartInstance, null, { timeout: 10000 });
    await page.evaluate(() => { state.ui.allCur = 'USD'; renderAll(); });
    await page.$eval('#mainEquityChart', el => el.scrollIntoView({ block: 'center' }));
    const tipOf = async () => {
      const b = await page.$eval('#mainEquityChart', el => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
      await page.mouse.move(b.x + b.w * 0.3, b.y + b.h * 0.2); await page.mouse.move(b.x + b.w * 0.5, b.y + b.h * 0.9);
      return page.evaluate(() => { const t = mainEquityChartInstance.tooltip; return { on: !!(t && t.getActiveElements().length), title: t && t.title, body: ((t && t.body) || []).map(x => x.lines).flat(), opts: mainEquityChartInstance.options.interaction }; });
    };
    let t = await tipOf();
    const want = await page.evaluate(day => longDay(day), today);
    check(t.on && JSON.stringify(t.title) === JSON.stringify([want]) && JSON.stringify(t.body) === '["Total +$4.00","That day +$4.00 · 3 trades (2W / 1L)"]' && t.opts.mode === 'index' && t.opts.intersect === false,
      'Dashboard chart: hover far from the point still shows today: ' + JSON.stringify(t));
    await page.evaluate(() => changeChartMetric('dd'));
    t = await tipOf();
    check(JSON.stringify(t.body) === '["Drawdown +$0.00 from a high of +$4.00","That day +$4.00 · 3 trades (2W / 1L)"]', 'Drawdown view tip: ' + JSON.stringify(t.body));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Charts: Dashboard and broker report tips by hand, on the real Chart.js');
  errs.forEach(e => { console.log('     ' + e); failures.push('charts: ' + e); });
}

// Demo account: $100 that takes every graded alert in order and compounds. The
// numbers are worked out by hand from seven alerts at a 1% stop: +2 -1 -1 +1 -1 +2 -1.
async function demoAccountRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const load = () => page.evaluate(() => {
    const rs = [2, -1, -1, 1, -1, 2, -1];
    const sg = (i, r, extra) => Object.assign({ id: 'dm' + i, key: 'd' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: 'S' + i + 'USD', side: i % 2 ? 'short' : 'long', score: '',
      market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: r > 0 ? (r === 2 ? '+2R' : '+1R') : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 }, extra || {});
    state.signals = rs.map((r, i) => sg(i, r)).concat([sg(7, null, { filled: false, outcome: '', resultR: null, date: '2026-10-08' })]);
    Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', mktFilter: '', sigTgt: '', sigNoFee: false });
    // These made-up coins aren't on Delta, so the money is checked with real orders off
    // (any size); real orders have their own test (demoRealRun).
    state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false });
    // The trade list is folded by default; these checks read it, so it starts open here.
    demoTrOpen = true;
    switchTab('signals'); renderAll();
  });
  const text = () => page.evaluate(() => document.getElementById('sigDemo').innerText.replace(/\s+/g, ' '));
  const realOff = () => page.click('#sigDemo button[data-real="0"]');
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => { state.ui.sigSec = 'alerts'; });
    await load();
    check(await text() === '', 'Demo account waits until opened');
    await page.evaluate(() => setSigSec('demo'));
    // 1% of the balance: 100 → 102 → 100.98 → 99.9702 → 100.9699 → 99.9602 → 101.9594 → 100.9398.
    let t = await text();
    ['Final balance $100.94', 'from $100.00 · peak $102.00', 'Return +0.94%', 'Trades 7', '3W / 4L', 'Max drawdown -2.00%', '-$2.04 at most', 'Lowest balance $99.96', 'Leverage needed 1.0x']
      .forEach(x => check(t.includes(x), 'default demo should show "' + x + '": ' + t.slice(0, 700)));
    check(/Same alerts, other risk sizes .*2% \$101\.76 \+1\.76%/.test(t), '2% row (100 → 101.7586): ' + t.slice(0, 1400));
    const first = await page.$eval('#sigDemoTrades tbody tr', tr => tr.innerText.replace(/\s+/g, ' ').trim());
    check(/^7 2026-10-07 10:00 S6USD Long 4H 1\.00% -1\.00R SL \$1\.02 \$101\.96 · 1\.0x — -\$0\.08 -\$1\.02 \$100\.94$/.test(first), 'newest trade first, with its fee: ' + first);
    check((await text()).includes('Real orders off') && (await text()).includes('every trade at its exact risk ÷ stop size') && (await text()).includes('(0 of 7 placed)'), 'real orders off says so, and that none of these made-up coins is on Delta');
    // Fees (lakky, 2026-11-07): on by default at Delta's rates and said in money. Worked out
    // here apart from the app: each result already carries 0.0826R of fee on a 1% stop, so the
    // fee paid is risk × 0.0826 and the result before fees is R + 0.0826.
    const RS = [2, -1, -1, 1, -1, 2, -1];
    const play = feePct => { let b = 100, f = 0; RS.forEach(r => { const risk = b / 100, fee = risk * feePct; f += fee; b += risk * (r + 0.0826) - fee; }); return { b, f }; };
    const usd = v => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const lm = play(0.0826), none = play(0), mm = play(0.118), ll = play(0.0472);
    t = await text();
    // v.229: the key numbers show; the rates are folded under Details until tapped, and stay open across redraws.
    check(t.includes('Fees on · Delta ' + usd(lm.f) + ' paid') && t.includes('Rate (limit in, market out) 0.0826%') && !t.includes('maker in'), 'fee note: broker, paid and rate, the legs folded: ' + t.slice(0, 900));
    check(t.includes('Per trade (7 trades) about ' + usd(lm.f / 7)) && t.includes('Without fees ' + usd(none.b)) && t.includes('Final balance ' + usd(lm.b)) && t.includes('after fees'), 'fees paid ' + usd(lm.f) + ', without ' + usd(none.b) + ': ' + t.slice(0, 900));
    // The tap and a redraw in the same moment (Exit at prices landing): it must stay open, so the state is set on the
    // tap itself, not on the toggle event a task later (CI caught this: the redraw drew it shut).
    await page.evaluate(() => { document.querySelector('#sigDemoFeeLine summary').click(); renderSigDemoNow(); });
    t = await text();
    check(t.includes('Limit in, market out: 0.02% maker in + 0.05% taker out + 18% GST = 0.0826% of each position') && await page.evaluate(() => demoHow.fee === true), 'Details opens the fee legs: ' + t.slice(0, 900));
    const feeCol = await page.$$eval('#sigDemoTrades tbody tr', trs => trs.map(tr => tr.children[8].innerText.trim()));
    check(feeCol.length === 7 && feeCol.every(x => /^-\$0\.0[89]$/.test(x)), 'a fee on every trade: ' + JSON.stringify(feeCol));
    // Market in and out: 0.05% + 0.05% + GST = 0.118%; limit both: 0.0472%.
    await page.selectOption('#sigDemoOrders', 'mm');
    t = await text();
    check(t.includes('0.05% taker in + 0.05% taker out + 18% GST = 0.1180%') && t.includes('Final balance ' + usd(mm.b)) && t.includes(usd(mm.f) + ' paid'), 'market in and out (Details still open after the redraw) → ' + usd(mm.b) + ': ' + t.slice(0, 700));
    await page.selectOption('#sigDemoOrders', 'll');
    t = await text();
    check(t.includes('= 0.0472%') && t.includes('Final balance ' + usd(ll.b)), 'limit in and out → ' + usd(ll.b) + ': ' + t.slice(0, 700));
    await page.selectOption('#sigDemoOrders', 'lm');
    // CoinDCX: same rates as Delta on lakky's fills, so the same balance; its rates are its own.
    await page.click('#sigDemo button[data-broker="coindcx"]');
    t = await text();
    check(t.includes('Fees on · CoinDCX') && t.includes('Rate (limit in') && t.includes('Final balance ' + usd(lm.b)), 'CoinDCX: ' + t.slice(0, 700));
    await page.fill('#sigDemoTk', '0.1');
    const dcx = play((0.02 + 0.1) * 1.18);
    t = await text();
    check(t.includes('0.02% maker in + 0.1% taker out + 18% GST = 0.1416%') && t.includes('Final balance ' + usd(dcx.b)), 'CoinDCX taker 0.1% → ' + usd(dcx.b) + ': ' + t.slice(0, 700));
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'sigDemoTk', 'typing a fee keeps focus');
    await page.click('#sigDemo button[data-broker="delta"]');
    check(await page.inputValue('#sigDemoTk') === '0.05' && (await text()).includes('Final balance ' + usd(lm.b)), 'Delta keeps its own 0.05% taker');
    for (const v of ['', '-0.01', '2']) { await page.fill('#sigDemoMk', v); check((await text()).includes('Enter the maker and taker fees'), 'maker "' + v + '" says what is wrong: ' + (await text()).slice(0, 300)); }
    await page.fill('#sigDemoMk', '0.02');
    // No fees is the tab's Fees switch: the line says off and what fees would have cost.
    await page.click('#sigDemo button[data-broker="off"]');
    t = await text();
    check(await page.evaluate(() => state.ui.sigNoFee === true) && t.includes('Fees off') && t.includes('Final balance ' + usd(none.b)) && t.includes("With Delta's fees (limit in, market out, 0.0826%) " + usd(lm.b)) && !(await page.$('#sigDemoOrders')), 'no fees: ' + t.slice(0, 700));
    check(await page.$eval('#sigFeeBar button[data-nofee="1"]', b => b.className.includes('text-amber-400')), 'the tab Fees switch shows Without');
    await page.click('#sigDemo button:has-text("Charge fees")');
    t = await text();
    check(await page.evaluate(() => state.ui.sigNoFee === false) && t.includes('Fees on · Delta') && t.includes('Final balance ' + usd(lm.b)), 'charge fees turns them back on: ' + t.slice(0, 400));
    // Reset puts the broker, orders and rates back.
    await page.selectOption('#sigDemoOrders', 'mm'); await page.click('#sigDemo button[data-broker="coindcx"]');
    await page.click('#sigDemo button:has-text("Reset")');
    check(await page.inputValue('#sigDemoOrders') === 'lm' && (await text()).includes('Fees on · Delta') && (await page.inputValue('#sigDemoTk')) === '0.05', 'reset: Delta, limit in, market out');
    check((await text()).includes('Real orders on · Delta'), 'reset turns real orders back on');
    await realOff();
    // A new balance redraws the results and keeps the box focused.
    await page.fill('#sigDemoStart', '1000');
    t = await text();
    check(t.includes('Final balance $1,009.40') && t.includes('Return +0.94%'), '$1,000 start: ' + t.slice(0, 500));
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'sigDemoStart', 'typing keeps focus in the balance box');
    // Fixed $10: 1000 → 1020 → 1010 → 1000 → 1010 → 1000 → 1020 → 1010; deepest fall 20 from 1020.
    await page.click('#sigDemo button[data-mode="fixed"]');
    await page.fill('#sigDemoRisk', '10');
    t = await text();
    check(t.includes('Final balance $1,010.00') && t.includes('Return +1.00%') && t.includes('Max drawdown -1.96%') && t.includes('-$20.00 at most'), 'fixed $10: ' + t.slice(0, 600));
    // Kept on the device: a reload opens on the same settings.
    await page.reload({ waitUntil: 'load' });
    await load();
    await page.evaluate(() => setSigSec('demo'));
    const kept = await page.evaluate(() => ({ start: document.getElementById('sigDemoStart').value, risk: document.getElementById('sigDemoRisk').value, t: document.getElementById('sigDemo').innerText.replace(/\s+/g, ' ') }));
    check(kept.start === '1000' && kept.risk === '10' && kept.t.includes('Final balance $1,010.00'), 'settings kept after reload: ' + JSON.stringify(kept).slice(0, 300));
    // Fees off: each result gets 0.0826% / 1% = 0.0826R back (worked out here, apart from the app).
    await page.evaluate(() => setSigNoFee(true));
    let b = 1000; [2, -1, -1, 1, -1, 2, -1].forEach(r => { b += 10 * (r + 0.0826); });
    t = await text();
    check(t.includes('Final balance $' + b.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })), 'no fees → $' + b.toFixed(2) + ': ' + t.slice(0, 500));
    await page.evaluate(() => setSigNoFee(false));
    // Rupees, then reset to $100 at 1%.
    await page.click('#sigDemo button[data-cur="INR"]');
    check((await text()).includes('Final balance ₹1,010.00'), 'rupee label: ' + (await text()).slice(0, 400));
    await page.click('#sigDemo button:has-text("Reset")');
    await realOff();
    check((await text()).includes('Final balance $100.94'), 'reset to $100 at 1%: ' + (await text()).slice(0, 400));
    // Wrong inputs say what is wrong instead of drawing nonsense.
    const bad = [['#sigDemoStart', '', 'Enter a starting balance above 0.'], ['#sigDemoStart', '-5', 'Enter a starting balance above 0.'], ['#sigDemoStart', '1e13', 'too large'], ['#sigDemoStart', '100', 'Final balance $100.94'],
      ['#sigDemoRisk', '0', 'as a % above 0'], ['#sigDemoRisk', '150', "can't be more than 100%"], ['#sigDemoRisk', '1', 'Final balance $100.94']];
    for (const [sel, val, want] of bad) { await page.fill(sel, val); const x = await text(); check(x.includes(want), sel + ' = "' + val + '" should say "' + want + '": ' + x.slice(0, 300)); }
    await page.click('#sigDemo button[data-mode="fixed"]');
    await page.fill('#sigDemoRisk', '500');
    check((await text()).includes('more than the starting balance'), 'risk over the balance warns');
    // Pure checks: a leverage cap, a blown account, and a stop the account can't pay.
    const p = await page.evaluate(() => {
      const rows = [2, -1, -1, 1, -1, 2, -1].map(r => ({ r, slp: 1 }));
      const capped = demoRun(rows, { start: 100, mode: 'pct', pct: 5, lev: 2 }), two = demoRun(rows, { start: 100, mode: 'pct', pct: 2, lev: 0 });
      const blown = demoRun([{ r: -1.2, slp: 1 }, { r: -1, slp: 1 }, { r: -1, slp: 1 }], { start: 100, mode: 'fixed', fixed: 50, lev: 0 });
      const all = demoRun([{ r: -1.5, slp: 0.5 }], { start: 100, mode: 'pct', pct: 100, lev: 0 });
      // A fee: risk 1 on a 0.5% stop = a 200 position; 0.1% of it is 0.2 = 0.2R.
      const fee = demoRun([{ r: 2, slp: 0.5, fee: 0.2 }, { r: -1, slp: 0.5, fee: 0.2 }], { start: 100, mode: 'fixed', fixed: 1, lev: 0 });
      // NSE pays 0.1063% whatever the broker; no stop, no fee.
      const keep = demoRows;
      demoRows = [{ g: 1, slp: 0.5, nse: true }, { g: 1, slp: 0.5, nse: false }, { g: 1, slp: null, nse: false }];
      const pl = demoPlay({ feePct: 0.118 }, true).map(x => x.fee), off = demoPlay({ feePct: 0.118 }, false).map(x => x.fee);
      demoRows = keep;
      return { feeEnd: fee.end, fees: fee.fees, fee0: fee.trades[0].fee, pl, off, capEnd: capped.end, twoEnd: two.end, capN: capped.capped, capLev: capped.maxLev, blownAt: blown.blownAt, blownEnd: blown.end, blownN: blown.trades.length, allEnd: all.end, allLev: all.maxLev };
    });
    check(Math.abs(p.capEnd - p.twoEnd) < 1e-9 && Math.abs(p.twoEnd - 101.7586070) < 1e-6 && p.capN === 7 && p.capLev === 2, '5% risk capped at 2x on a 1% stop = 2% risk: ' + JSON.stringify(p));
    check(p.blownAt === 1 && p.blownEnd === 0 && p.blownN === 2, 'fixed $50: 100 → 40 → 0, blown on trade 2: ' + JSON.stringify(p));
    check(p.allEnd === 0 && p.allLev === 200, 'a loss past the balance stops at 0; 100% on a 0.5% stop needs 200x: ' + JSON.stringify(p));
    check(Math.abs(p.feeEnd - 100.6) < 1e-9 && Math.abs(p.fees - 0.4) < 1e-9 && Math.abs(p.fee0 - 0.2) < 1e-9, 'fixed 1 at 0.2R fee: 100 + 1.8 - 1.2 = 100.60, 0.40 paid: ' + JSON.stringify(p));
    check(Math.abs(p.pl[0] - 0.2126) < 1e-9 && Math.abs(p.pl[1] - 0.236) < 1e-9 && p.pl[2] === 0 && p.off.every(x => x === 0), 'NSE 0.1063% / crypto 0.118% on a 0.5% stop, none without a stop or with fees off: ' + JSON.stringify(p));
    await page.fill('#sigDemoStart', '100'); await page.fill('#sigDemoRisk', '60');
    await page.evaluate(() => { state.signals.forEach(g => { if (g.resultR != null) g.resultR = -1; }); renderAll(); });
    t = await text();
    check(/Account blown on trade 2 of 7/.test(t) && t.includes('Final balance $0.00') && t.includes('Trades 2'), 'blown account says so: ' + t.slice(0, 500));
    // Phone: no sideways scroll on the page.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { demoReset(); });
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    check(sw <= 390, 'phone width scrolls sideways: ' + sw);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals demo account: $100 compounded by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('demo account: ' + e); });
}

// Estimator (lakky, 2026-11-23: "in signals add estimator where if i give an time period so it
// will give me results number example 1week, 1 month, 3 month, 6, 12 months"). Fourteen days,
// 1-14 Oct, each with the same two trendline alerts: 10:00 -1R, 11:00 +2R on 1% stops. Every
// day is alike, so every run of N days is too, and the numbers can be worked out by hand:
// N days = 2N trades, N wins / N losses, +N R, worst fall -1R (the 10:00 loss from the last
// high), $100 at 1% a trade x 0.99 x 1.02 a day. Then the pure parts on mixed data: the
// day-joined drawdown against sigRunStats' trade-by-trade one, and the runs' average against
// days x the history's average day.
// Demo account withdrawals (lakky, 2026-11-29: "withdrawal amount set after specific amount hit withdrawal
// some amount and then start again"): after each trade that leaves the balance at or above the target, take
// out the profit above the start / a fixed amount / a % of the balance, then trade on from what is left.
async function demoWithdrawRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const text = sel => page.evaluate(s => { const el = document.querySelector(s); return el ? el.innerText.replace(/\s+/g, ' ').trim() : null; }, sel);
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  try {
    await page.goto(base, { waitUntil: 'load' });
    // ---- Pure, by hand: 10% of the balance, +2R, +2R, -1R, +2R on a 1% stop, no fees ----
    const P = await page.evaluate(() => {
      const rows = [2, 2, -1, 2].map(r => ({ r, slp: 1 })), c = w => ({ start: 100, mode: 'pct', pct: 10, lev: 0, wd: w });
      const pick = x => ({ end: x.end, wd: x.wd, total: x.total, ret: x.ret, peak: x.peak, low: x.low, dd: x.maxDDPct, ddm: x.maxDD, n: x.wds.length, bal: x.trades.map(t => [t.bal, t.wd, t.after]), sums: x.wds.map(w => w.sum) });
      return {
        none: pick(demoRun(rows, c(null))),
        start: pick(demoRun(rows, c({ at: 130, mode: 'start', amt: 0 }))),
        fixed: pick(demoRun(rows, c({ at: 130, mode: 'fixed', amt: 20 }))),
        pct: pick(demoRun(rows, c({ at: 130, mode: 'pct', amt: 50 }))),
        // Still above the target after a small withdrawal: taken out again after the next trade.
        again: pick(demoRun([2, 2, 2].map(r => ({ r, slp: 1 })), c({ at: 110, mode: 'fixed', amt: 5 }))),
        // A fixed risk keeps its money; a target never reached takes nothing.
        fixRisk: pick(demoRun(rows, { start: 100, mode: 'fixed', fixed: 10, lev: 0, wd: { at: 125, mode: 'start', amt: 0 } })),
        never: pick(demoRun(rows, c({ at: 1000, mode: 'start', amt: 0 }))),
        // Landing exactly on the target counts as reaching it: 100 → 120 at a 120 target.
        exact: pick(demoRun([{ r: 2, slp: 1 }], c({ at: 120, mode: 'start', amt: 0 })))
      };
    });
    const eq = (a, b) => a.length === b.length && a.every((x, i) => Array.isArray(x) ? eq(x, b[i]) : near(x, b[i]));
    // Off: 100 → 120 → 144 → 129.6 → 155.52, as before withdrawals existed.
    check(near(P.none.end, 155.52) && P.none.wd === 0 && near(P.none.total, 155.52) && P.none.n === 0 && near(P.none.peak, 155.52) && near(P.none.dd, 10), 'off: unchanged ' + JSON.stringify(P.none));
    // Back to start: 120, 144 → take 44 → 100, 90, 108. Total 152 (+52%). The fall from 100 to 90 is 10%; the withdrawal is not a drawdown.
    check(eq(P.start.bal, [[120, 0, 120], [144, 44, 100], [90, 0, 90], [108, 0, 108]]) && near(P.start.end, 108) && near(P.start.wd, 44) && near(P.start.total, 152) && near(P.start.ret, 52)
      && near(P.start.peak, 144) && near(P.start.low, 90) && near(P.start.dd, 10) && near(P.start.ddm, 10) && P.start.n === 1, 'back to start by hand: ' + JSON.stringify(P.start));
    // Fixed 20: 144 → 124, then 111.6, 133.92 → 113.92 (taken twice, 40).
    check(eq(P.fixed.bal, [[120, 0, 120], [144, 20, 124], [111.6, 0, 111.6], [133.92, 20, 113.92]]) && near(P.fixed.wd, 40) && near(P.fixed.total, 153.92) && near(P.fixed.dd, 10) && eq(P.fixed.sums, [20, 40]), 'fixed 20 by hand: ' + JSON.stringify(P.fixed));
    // 50%: 144 → 72, then 64.8, 77.76.
    check(eq(P.pct.bal, [[120, 0, 120], [144, 72, 72], [64.8, 0, 64.8], [77.76, 0, 77.76]]) && near(P.pct.total, 149.76) && near(P.pct.low, 64.8) && near(P.pct.dd, 10), '50% by hand: ' + JSON.stringify(P.pct));
    check(eq(P.again.bal, [[120, 5, 115], [138, 5, 133], [159.6, 5, 154.6]]) && near(P.again.wd, 15) && P.again.n === 3, 'still above the target: taken out after every trade: ' + JSON.stringify(P.again));
    // Fixed 10 risk, back to start at 125: 120, 140 → take 40 → 100, 90, 110. Total 150.
    check(eq(P.fixRisk.bal, [[120, 0, 120], [140, 40, 100], [90, 0, 90], [110, 0, 110]]) && near(P.fixRisk.total, 150), 'fixed risk: ' + JSON.stringify(P.fixRisk));
    check(P.exact.n === 1 && near(P.exact.end, 100) && near(P.exact.wd, 20), 'exactly on the target: taken out: ' + JSON.stringify(P.exact));
    check(P.never.n === 0 && near(P.never.end, 155.52) && near(P.never.total, 155.52), 'target never reached: nothing taken out: ' + JSON.stringify(P.never));

    // ---- On the tab: 8 made-up alerts, any size, fees on ----
    await page.evaluate(() => {
      const rs = [2, 2, 2, -1, 2, 2, -1, 2];
      state.signals = rs.map((r, i) => ({ id: 'wd' + i, key: 'w' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: 'W' + i + 'USD', side: 'long', score: '',
        market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 }));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', mktFilter: '', sigTgt: '', sigNoFee: false, sigCoins: '', sigSec: 'alerts' });
      state.ui.sigDemo = { start: 100, mode: 'pct', pct: 10, real: false };
      demoTrOpen = true; demoHow.wd = true;
      switchTab('signals'); renderAll(); setSigSec('demo');
    });
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/.test(document.getElementById('sigDemoOut').innerText));
    check(!(await page.$('#sigDemoWdLine')) && /Take money out each time/.test(await text('#sigDemoWdForm')), 'off by default, says what it does');
    const offEnd = await text('#sigDemoStats [data-demo="end"]');
    await page.click('#sigDemo button[data-wd="1"]');
    let st = await page.evaluate(() => state.ui.sigDemo);
    check(st.wd === true && st.wdAt === 200 && st.wdMode === 'start', 'turning it on keeps 2x the start as the target: ' + JSON.stringify(st));
    // +2R, +2R, +2R, -1R ... at 10%: 120, 144 → 100, 120, 108, 129.6 → 100, 120, 108, 129.6 → 100.
    await page.fill('#sigDemoWdAt', '125');
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'sigDemoWdAt', 'typing the target keeps focus');
    // What the tab shows is demoRun's own result on the tab's rows.
    const R = await page.evaluate(() => { const cfg = demoCfg(), r = demoRun(demoPlay(cfg, cfg.feesOn), cfg), off = demoRun(demoPlay(cfg, cfg.feesOn), Object.assign({}, cfg, { wd: null }));
      return { cfg: cfg.wd, end: money(r.end, 'USD'), wd: money(r.wd, 'USD'), total: money(r.total, 'USD'), ret: pfmt(r.ret), n: r.wds.length, off: money(off.total, 'USD'), trades: r.trades.length, first: r.wds[0] && money(r.wds[0].amt, 'USD') }; });
    check(R.cfg && R.cfg.at === 125 && R.n === 3 && R.wd === '$103.20' && R.end === '$100.00' && R.total === '$203.20' && R.first === '$44.00', 'three withdrawals at 125 (44 + 29.6 + 29.6): ' + JSON.stringify(R));
    let line = await text('#sigDemoWdLine');
    check(line.includes('Each time a trade leaves the balance at $125.00 or more, take out the profit above $100.00 (back to the start)') && line.includes('Withdrawals on $103.20 taken out') && line.includes('3 withdrawals (2 Oct – 8 Oct) about $34.40 each')
      && line.includes('Left in the account ' + R.end) && line.includes('With what was taken out ' + R.total + ' (' + R.ret + ')') && line.includes('Without withdrawals ' + R.off), 'withdrawals note: ' + line);
    const wrows = await page.$$eval('#sigDemoWds tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    check(wrows.length === 3 && wrows[0] === '3 8 Oct 10:00 -$29.60 $100.00 $103.20 $129.60 #8 W7USD' && wrows[2] === '1 2 Oct 10:00 -$44.00 $100.00 $44.00 $144.00 #2 W1USD', 'withdrawals table, newest first, back to $100: ' + JSON.stringify(wrows));
    check((await text('#sigDemoStats [data-demo="end"]')) === 'Final balance ' + R.end + ' from $100.00 · ' + R.wd + ' taken out', 'final balance card: ' + (await text('#sigDemoStats [data-demo="end"]')));
    check((await text('#sigDemoStats [data-demo="ret"]')).startsWith('Return ' + R.ret), 'return counts what was taken out: ' + (await text('#sigDemoStats [data-demo="ret"]')));
    check((await text('#sigDemoStats [data-demo="low"]')) === 'Lowest balance $100.00 +0.00% vs start', 'never under the start here: ' + (await text('#sigDemoStats [data-demo="low"]')));
    // The chart: a point for each trade and one for each withdrawal (the drop); tips say so.
    const ch = await page.evaluate(() => ({ pts: document.querySelector('#sigDemoPlot polyline').getAttribute('points').split(' ').length, head: document.querySelector('#sigDemoChart .dc-head').innerText.replace(/\s+/g, ' ') }));
    check(ch.pts === 1 + 8 + 3 && /Balance after each trade and withdrawal 3 withdrawals/.test(ch.head), 'chart points and title: ' + JSON.stringify(ch));
    const tip = await page.evaluate(() => { const pl = document.getElementById('sigDemoPlot'), r = pl.getBoundingClientRect(), n = 11;
      pl.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 3 / n * r.width, clientY: r.top + 5, bubbles: true }));
      const a = pl.querySelector('.dc-tip').innerText.replace(/\s+/g, ' ');
      pl.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 4 / n * r.width, clientY: r.top + 5, bubbles: true }));
      return [a, pl.querySelector('.dc-tip').innerText.replace(/\s+/g, ' ')]; });
    check(/Withdrawal -\$44\.00 from \$144\.00 Balance \$100\.00 Taken out so far \$44\.00/.test(tip[0]) && /^#3 /.test(tip[1]), 'tip on the drop, then trade #3: ' + JSON.stringify(tip));
    // The trades list shows the money taken out under the balance.
    const outs = await page.$$eval('#sigDemoTrades [data-wdout]', ds => ds.map(d => d.innerText.trim()));
    check(outs.length === 3 && outs.every(o => /^-\$\S+ out → \$100\.00$/.test(o)), 'trades list: ' + JSON.stringify(outs));
    // Other risk sizes play the same withdrawals.
    const cmp = await page.evaluate(() => document.getElementById('sigDemoOut').innerText.replace(/\s+/g, ' '));
    check(/same withdrawals\. Risk a trade Final balance Taken out Return/.test(cmp), 'risk table has Taken out: ' + cmp.slice(cmp.indexOf('Same alerts'), cmp.indexOf('Same alerts') + 300));
    // Fixed and % amounts.
    await page.click('#sigDemo button[data-wdmode="fixed"]');
    await page.fill('#sigDemoWdAmt', '20');
    line = await text('#sigDemoWdLine');
    const F = await page.evaluate(() => { const cfg = demoCfg(), r = demoRun(demoPlay(cfg, cfg.feesOn), cfg); return { n: r.wds.length, wd: money(r.wd, 'USD'), amts: r.wds.map(w => w.amt) }; });
    check(line.includes('take out $20.00, then trade on') && F.amts.every(a => a === 20) && line.includes(F.wd + ' taken out') && line.includes(F.n + ' withdrawals ('), 'fixed $20: ' + line + ' ' + JSON.stringify(F));
    await page.click('#sigDemo button[data-wdmode="pct"]');
    await page.fill('#sigDemoWdAmt', '25');
    check((await text('#sigDemoWdLine')).includes('take out 25% of the balance'), '25%: ' + (await text('#sigDemoWdLine')));
    // Wrong inputs say what is wrong.
    const bad = [['pct', '#sigDemoWdAmt', '100', 'Enter the withdrawal as a % above 0 and under 100.'], ['pct', '#sigDemoWdAmt', '0', 'as a % above 0'], ['pct', '#sigDemoWdAmt', '25', 'Withdrawals on'],
      ['fixed', '#sigDemoWdAmt', '125', 'Enter a withdrawal above 0 and under the target ($125.00)'], ['fixed', '#sigDemoWdAmt', '-5', 'above 0 and under the target'], ['fixed', '#sigDemoWdAmt', '20', 'Withdrawals on'],
      ['fixed', '#sigDemoWdAt', '100', 'above the starting balance ($100.00)'], ['fixed', '#sigDemoWdAt', '', 'above the starting balance'], ['fixed', '#sigDemoWdAt', '1e13', 'too large'], ['fixed', '#sigDemoWdAt', '125', 'Withdrawals on']];
    for (const [mode, sel, v, want] of bad) {
      if (!(await page.$('#sigDemo button[data-wdmode="' + mode + '"].text-amber-400'))) await page.click('#sigDemo button[data-wdmode="' + mode + '"]');
      await page.fill(sel, v);
      const o = await text('#sigDemoOut');
      check(o.includes(want), mode + ' ' + sel + ' "' + v + '" should say "' + want + '": ' + o.slice(0, 200));
    }
    // A wrong withdrawal box leaves the Estimator's money alone, and the Estimator never counts withdrawals.
    await page.fill('#sigDemoWdAt', '50');
    await page.evaluate(() => setSigSec('est'));
    let est = await text('#sigEstMoney');
    check(est.includes('withdrawals not counted') && !/Set Withdraw/.test(est) && !/text-rose/.test(await page.$eval('#sigEstMoney', e => e.innerHTML)), 'estimator with a bad target: ' + est);
    const estOn = await text('#sigEstStats');
    await page.evaluate(() => { state.ui.sigDemo.wd = false; save(); renderSigEstNow(); });
    check((await text('#sigEstStats')) === estOn && !(await text('#sigEstMoney')).includes('withdrawals'), 'estimator the same with withdrawals on or off');
    // ₹ 1,000: turning it on sets ₹2,000; Off goes back to the plain result; Reset turns it off.
    await page.evaluate(() => { state.ui.sigDemo = { start: 1000, cur: 'INR', mode: 'pct', pct: 10, real: false, wd: false, wdAt: 200, wdFixed: 5000 }; save(); setSigSec('demo'); });
    await page.click('#sigDemo button[data-wd="1"]');
    st = await page.evaluate(() => state.ui.sigDemo);
    check(st.wdAt === 2000 && st.wdFixed === 1000 && (await text('#sigDemoWdLine')).includes('at ₹2,000.00 or more') && /1 withdrawal \(\d+ Oct\) ₹[\d,.]+ Left in the account/.test(await text('#sigDemoWdLine')), '₹1,000 start: target ₹2,000: ' + JSON.stringify(st) + ' ' + (await text('#sigDemoWdLine')));
    await page.click('#sigDemo button[data-wd="0"]');
    check(!(await page.$('#sigDemoWdLine')) && !(await page.$('#sigDemoWdAt')), 'off: no line, no boxes');
    await page.click('#sigDemo button[data-wd="1"]');
    await page.click('#sigDemo button:has-text("Reset")');
    st = await page.evaluate(() => state.ui.sigDemo);
    check(st.wd === false && !(await page.$('#sigDemoWdLine')), 'reset turns withdrawals off');
    await page.evaluate(() => { state.ui.sigDemo = { start: 100, mode: 'pct', pct: 10, real: false }; save(); renderSigDemoNow(); });
    check((await text('#sigDemoStats [data-demo="end"]')) === offEnd, 'off: same as before withdrawals: ' + offEnd);
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('Demo withdrawals:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Demo withdrawals: back to start / fixed / % after the target, by hand; drawdown not hurt by a withdrawal; line, table, chart, trades, bad inputs, Estimator untouched');
}

async function estimatorRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const load = fresh => page.evaluate(fresh => {
    const sg = (d, t, r, i) => ({ id: 'es' + i, key: 'e' + i, kind: 'trendline', date: '2026-10-' + String(d).padStart(2, '0'), time: t, symbol: 'E' + (i % 5) + 'USD', side: 'long', score: '',
      market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 });
    state.signals = [];
    for (let d = 1; d <= 14; d++) { state.signals.push(sg(d, '10:00', -1, state.signals.length)); state.signals.push(sg(d, '11:00', 2, state.signals.length)); }
    Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', mktFilter: '', sigTgt: '', sigNoFee: false });
    // Made-up coins aren't on Delta: money with real orders off (any size).
    state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false, start: 100, mode: 'pct', pct: 1, cur: 'USD' });
    if (fresh) delete state.ui.sigEst;
    switchTab('signals'); renderAll();
  }, fresh);
  const text = () => page.evaluate(() => document.getElementById('sigEst').innerText.replace(/\s+/g, ' '));
  const cards = () => page.$$eval('#sigEstStats [data-est]', cs => Object.fromEntries(cs.map(c => [c.dataset.est, c.innerText.replace(/\s+/g, ' ').trim()])));
  const rows = () => page.$$eval('#sigEstTable tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
  const usd = v => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pc = v => (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(2) + '%';
  const bal = days => 100 * Math.pow(0.99 * 1.02, days);
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => { state.ui.sigSec = 'alerts'; });
    await load(true);
    check(await text() === '', 'Estimator waits until opened');
    const bar = await page.$$eval('#sigSecBar button', bs => bs.map(b => b.innerText.trim()));
    check(bar.indexOf('Estimator') === bar.indexOf('Demo account') + 1, 'Estimator tab right after Demo account: ' + JSON.stringify(bar));
    await page.evaluate(() => setSigSec('est'));
    let t = await text();
    check(t.includes('From 28 graded alerts over 14 days (1 Oct → 14 Oct): 2.0 a day · average +0.50R · 50% won.'), 'basis line: ' + t.slice(0, 600));
    check(t.includes('Money as the Demo account: $100.00 start · 1% of the balance a trade · any size · fees on'), 'money line: ' + t.slice(0, 600));
    // Default period: 1 month (30 days), longer than the 14-day history: said so, no real last month.
    let c = await cards();
    check(c.n === 'Trades 60 8 in 10: 60 to 60 · 30 days' && c.wl === 'Wins / losses 30W / 30L 50% of past alerts won' && c.r === 'Total R +30.00R 8 in 10: +30.00R to +30.00R', '1 month by hand: ' + JSON.stringify(c));
    check(c.bal === 'Balance ' + usd(bal(30)) + ' +' + usd(bal(30) - 100) + ' from $100.00' && c.ret === 'Return ' + pc(bal(30) - 100) + ' 8 in 10: ' + pc(bal(30) - 100) + ' to ' + pc(bal(30) - 100), '1 month money ' + usd(bal(30)) + ': ' + JSON.stringify(c));
    check(c.up === 'Chance of profit 100% runs that ended above 0R' && c.dd === 'Worst fall -1.00R 1 in 10 runs: -1.00R or worse' && c.last === 'Last 1 month, real — history is only 14 days', 'chance, fall, last: ' + JSON.stringify(c));
    check(t.includes('The history in view is 14 days, shorter than 1 month'), 'short history said: ' + t.slice(0, 900));
    // Every period in one table, by hand.
    let rs = await rows();
    const want = [['1 week', 7], ['1 month', 30], ['3 months', 91], ['6 months', 183], ['12 months', 365]].map(([l, d]) => l + (l === '1 month' ? ' picked' : '') + ' ' + 2 * d + ' +' + d.toFixed(2) + 'R +' + d.toFixed(2) + 'R to +' + d.toFixed(2) + 'R ' + usd(bal(d)) + ' ' + pc(bal(d) - 100) + ' 100% -1.00R ' + (d <= 14 ? '+' + d.toFixed(2) + 'R' : '—'));
    check(JSON.stringify(rs) === JSON.stringify(want), 'table by hand:\n' + rs.join('\n') + '\nwant\n' + want.join('\n'));
    // 1 week fits the history: the last 7 days really made +7R on 14 trades.
    await page.click('#sigEst button[data-estp="1w"]');
    c = await cards();
    check(c.n.startsWith('Trades 14 ') && c.last === 'Last 1 week, real +7.00R 14 trades · ' + pc(bal(7) - 100), '1 week: ' + JSON.stringify(c));
    check(!(await text()).includes('shorter than'), 'no short-history note for 1 week');
    // A table row picks its period.
    await page.click('#sigEstTable tr[data-estrow="6m"]');
    c = await cards();
    check(await page.evaluate(() => state.ui.sigEst.p) === '6m' && c.n.startsWith('Trades 366 ') && c.r.startsWith('Total R +183.00R'), 'row click picks 6 months: ' + JSON.stringify(c));
    // Custom: 2 weeks = the whole history, so "last, real" is the Demo account's own result.
    await page.click('#sigEst button[data-estp="custom"]');
    check(await page.inputValue('#sigEstN') === '2' && await page.inputValue('#sigEstU') === 'w', 'custom starts at 2 weeks');
    c = await cards();
    check(c.n.startsWith('Trades 28 ') && c.last === 'Last 2 weeks, real +14.00R 28 trades · ' + pc(bal(14) - 100), 'custom 2 weeks: ' + JSON.stringify(c));
    check((await rows()).some(r => r.startsWith('2 weeks picked 28 +14.00R')), 'custom row in the table');
    await page.fill('#sigEstN', '10'); await page.selectOption('#sigEstU', 'd');
    c = await cards();
    check(c.n.startsWith('Trades 20 ') && c.r.startsWith('Total R +10.00R') && c.last.startsWith('Last 10 days, real +10.00R 20 trades'), '10 days: ' + JSON.stringify(c));
    await page.fill('#sigEstN', '7');
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'sigEstN', 'typing keeps focus in the box');
    for (const [v, u, w] of [['', 'd', 'Enter how long: a number above 0.'], ['0', 'd', 'Enter how long'], ['-3', 'w', 'Enter how long'], ['abc', 'd', 'Enter how long'], ['0.2', 'd', 'under a day'], ['121', 'm', 'Keep it to 10 years'], ['1e9', 'd', 'Keep it to 10 years']]) {
      await page.selectOption('#sigEstU', u); await page.fill('#sigEstN', v).catch(() => page.evaluate(x => estSet('n', x), v));
      const x = await text();
      check(x.includes(w) && !(await page.$('#sigEstStats')) && (await rows()).length === 5, v + ' ' + u + ' should say "' + w + '" and keep the 5 set periods: ' + x.slice(0, 400));
    }
    await page.selectOption('#sigEstU', 'm'); await page.fill('#sigEstN', '1.5');
    c = await cards();
    check(c.n.startsWith('Trades 92 ') && c.n.includes('46 days'), '1.5 months = 46 days (365/12 x 1.5 = 45.6): ' + JSON.stringify(c));
    // Kept on the device.
    await page.click('#sigEst button[data-estp="3m"]');
    await page.reload({ waitUntil: 'load' });
    await load();
    await page.evaluate(() => setSigSec('est'));
    check(((await cards()).n || '').startsWith('Trades 182 '), 'picked 3 months kept after reload: ' + JSON.stringify(await cards()));
    // Money follows the Demo account: fixed $2 a trade = +$2 a day; a change there shows here.
    await page.evaluate(() => { setSigSec('demo'); demoSet('mode', 'fixed'); demoSet('fixed', '2'); setSigSec('est'); estPick('1w'); });
    c = await cards();
    check(c.bal === 'Balance $114.00 +$14.00 from $100.00' && c.ret.startsWith('Return +14.00%'), 'fixed $2 a trade, 1 week: ' + JSON.stringify(c));
    check((await text()).includes('$2.00 a trade'), 'money line says fixed risk');
    // Same history, other check: whole history in the Demo account = the estimator's last 2 weeks.
    await page.evaluate(() => { demoSet('mode', 'pct'); demoSet('pct', '1'); state.ui.sigEst = { p: 'custom', n: 14, u: 'd' }; save(); setSigSec('est'); });
    const lastEst = (await cards()).last;
    await page.evaluate(() => setSigSec('demo'));
    const demoRet = await page.$eval('#sigDemoStats [data-demo="ret"]', el => el.innerText.replace(/\s+/g, ' '));
    check(lastEst.endsWith(demoRet.match(/[+-]\d+\.\d+%/)[0]) && demoRet.includes(pc(bal(14) - 100)), 'last 14 days = Demo account return ' + pc(bal(14) - 100) + ': ' + lastEst + ' | ' + demoRet);
    // A Demo setting that can't run leaves R and says why money is missing.
    await page.evaluate(() => { demoSet('start', ''); setSigSec('est'); });
    c = await cards(); t = await text();
    check(c.bal.startsWith('Balance — no money estimate') && c.r.startsWith('Total R +14.00R') && t.includes('Enter a starting balance above 0.'), 'no money with a bad start: ' + JSON.stringify(c));
    await page.evaluate(() => { demoSet('start', '100'); setSigSec('est'); });
    // Same view, same numbers (seeded).
    const a1 = await text(); await page.evaluate(() => estDrawOut()); check(a1 === await text(), 'same numbers on a redraw');
    // Pure parts on mixed data.
    const p = await page.evaluate(() => {
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      // 1) Max drawdown joined by days = trade by trade.
      let bad = 0;
      for (let k = 0; k < 200; k++) {
        const vs = Array.from({ length: 1 + Math.floor(rnd() * 40) }, () => rnd() < 0.45 ? 1 + rnd() * 2 : -1), days = [];
        for (let i = 0; i < vs.length;) { const n = Math.floor(rnd() * 4); days.push(vs.slice(i, i + n)); i += n; }
        const P = { e: 0, pk: 0, dd: 0, min: 0 }; days.forEach(d => estStep(P, estAgg(d)));
        let e = 0, mn = 0; vs.forEach(v => { e += v; mn = Math.min(mn, e); });
        if (Math.abs(P.dd - sigRunStats(vs).maxDD) > 1e-9 || Math.abs(P.e - e) > 1e-9 || Math.abs(P.min - mn) > 1e-9) bad++;
      }
      // 2) The runs' average = days x the average day (within 4 standard errors), and the same seed gives the same runs.
      const dr = Array.from({ length: 40 }, () => { const n = Math.floor(rnd() * 6), rs = Array.from({ length: n }, () => rnd() < 0.4 ? 2 : -1); return { n, w: rs.filter(r => r > 0).length, l: rs.filter(r => r < 0).length, R: estAgg(rs), M: null }; });
      const H = 30, runs = estSim(dr, H, 1000, 99), again = estSim(dr, H, 1000, 99);
      const mean = a => a.reduce((x, y) => x + y, 0) / a.length, sd = a => { const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / (a.length - 1)); };
      const dn = dr.map(d => d.n), dR = dr.map(d => d.R.s);
      return { bad, nMean: mean(runs.map(x => x.n)), nWant: H * mean(dn), nSe: sd(dn) * Math.sqrt(H) / Math.sqrt(1000), rMean: mean(runs.map(x => x.R.e)), rWant: H * mean(dR), rSe: sd(dR) * Math.sqrt(H) / Math.sqrt(1000),
        same: JSON.stringify(runs.map(x => x.R.e)) === JSON.stringify(again.map(x => x.R.e)), days: [estDaysOf(1, 'm'), estDaysOf(3, 'm'), estDaysOf(6, 'm'), estDaysOf(12, 'm'), estDaysOf(1, 'w')] };
    });
    check(p.bad === 0, 'day-joined drawdown differs from trade by trade in ' + p.bad + ' of 200');
    check(Math.abs(p.nMean - p.nWant) < 4 * p.nSe && Math.abs(p.rMean - p.rWant) < 4 * p.rSe && p.same, 'runs average ' + JSON.stringify(p));
    check(JSON.stringify(p.days) === '[30,91,183,365,7]', 'period days: ' + JSON.stringify(p.days));
    // "Last, real" is the newest days: 14 Oct's +2R turned into -1R leaves the last week +4R (the first week stays +7R).
    await page.evaluate(() => { const g = state.signals.find(x => x.date === '2026-10-14' && x.time === '11:00'); g.resultR = -1; g.outcome = 'SL'; renderAll(); setSigSec('est'); estPick('1w'); });
    c = await cards();
    check(c.last === 'Last 1 week, real +4.00R 14 trades · ' + pc(100 * Math.pow(0.99 * 1.02, 6) * 0.99 * 0.99 - 100), 'last week is the newest 7 days: ' + JSON.stringify(c));
    // Nothing graded: says so instead of zeros.
    await page.evaluate(() => { state.signals = []; renderAll(); setSigSec('est'); });
    check((await text()).includes('No alerts with a result in this view yet'), 'empty view says so');
    // Phone: no sideways scroll on the page.
    await load();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { setSigSec('est'); estPick('12m'); });
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    check(sw <= 390, 'phone width scrolls sideways: ' + sw);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals estimator: 1W-12M + custom worked out by hand, day-joined drawdown, money = Demo account');
  errs.forEach(e => { console.log('     ' + e); failures.push('estimator: ' + e); });
}

// Demo account deep data (lakky, 2026-11-08: "graph does not show proper view ... every day
// trades and every weeks trades and avg hold time avg top 3-5 cryptos"). Nine alerts on
// 5-15 Oct, $1 fixed risk on 1% stops at Delta's fees (the fee the scanner's R already
// carries), so each trade's money is its R:
//  1 05 Oct BTC +2 held 120m · 2 05 Oct ETH -1 60m · 3 06 Oct XRP +1 300m · 4 07 Oct DOGE -1 30m
//  5 08 Oct BNB +2 600m · 6 12 Oct SOL -1 90m · 7 13 Oct ADA +1 45m · 8 14 Oct BTC -1 (no times)
//  9 15 Oct ETH +2 1440m. Balance 100 → 102 → 101 → 102 → 101 → 103 → 102 → 103 → 102 → 104.
// Hold: 8 timed, avg 2685 / 8 = 335.6m, median 90m. Weeks: 5-11 Oct 5 trades +3 (3 / 2),
// avg hold 222m; 12-18 Oct 4 trades +1 (2 / 2), 525m. Top 3 (BTC ETH XRP): 5 trades +3,
// 60% won, avg 480m; Top 5 (+BNB SOL): 7 trades +4; All: 9 trades +4.
// Exit at times: A long 100 / 99 on 15m candles reaches 1R on the candle 15m after the fill;
// B short 200 / 202 never does and leaves on time 320 candles (4800m) after its fill.
// Assets row (Both / Crypto / xStocks) and Coins CoinDCX / Delta (lakky, 2026-11-13), and the Demo account's
// "What changed the result" line from any size to real orders, one rule at a time.
async function coinVenueRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const usd = v => (v < 0 ? '-' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const susd = v => (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pf = v => (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(2) + '%';
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    // Pure: what each symbol is and which broker lists it (the Demo account's own lists).
    const kinds = await page.evaluate(() => ['BTCUSD', 'MAGICUSD', 'MNT', '0G', 'NVDAXUSD', 'SOXLBUSD', 'MRVL', 'XAUTUSD', 'SLVONUSD', 'RELIANCE'].map(sym => {
      const g = { symbol: sym, market: sym === 'RELIANCE' ? 'NSE' : 'CRYPTO' };
      return sym + ':' + symKind(g) + ':' + (onVenue(g, 'coindcx') ? 'D' : '-') + (onVenue(g, 'delta') ? 'd' : '-');
    }).join(' '));
    check(kinds === 'BTCUSD:coin:Dd MAGICUSD:coin:D- MNT:coin:-- 0G:coin:D- NVDAXUSD:stock:-d SOXLBUSD:stock:-d MRVL:stock:-d XAUTUSD:other:-d SLVONUSD:other:-d RELIANCE:nse:--', 'kinds and brokers: ' + kinds);
    // The CoinDCX test is the Demo account's: an alert it lists has a spec there, one it does not has none.
    const same = await page.evaluate(() => ['BTCUSD', 'MAGICUSD', 'MNT', '0G', 'NVDAXUSD', 'MRVL', 'XAUTUSD', '1000PEPEUSD', 'SUSD', 'US'].every(sym => {
      const g = { symbol: sym, market: 'CRYPTO', side: 'long', entry: 10, price: 10, stop: 9 };
      return onVenue(g, 'coindcx') === !!demoSpec(g, Object.assign(demoCfg(), { broker: 'coindcx' })) && onVenue(g, 'delta') === !!demoSpec(g, Object.assign(demoCfg(), { broker: 'delta' }));
    }));
    check(same, 'Coins CoinDCX / Delta use the same list as the Demo account');
    // Gold / silver on CoinDCX (v.259): not coins, Commodity, CoinDCX lists them.
    const gold = await page.evaluate(() => ['XAUUSD', 'XAGUSD'].map(sym => { const g = { symbol: sym, market: 'CRYPTO' }; return sym + ':' + symKind(g) + ':' + (onVenue(g, 'coindcx') ? 'D' : '-'); }).join(' '));
    check(gold === 'XAUUSD:other:D XAGUSD:other:D', 'gold / silver: ' + gold);
    // Signals: 7 alerts. BTC +2, MAGIC -1, MNT +2 (coins); NVDAX +2, MRVL -1 (xStocks); XAUT -1; RELIANCE -1 (NSE).
    const v = await page.evaluate(() => {
      const text = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ');
      const plan = [['BTCUSD', 2], ['MAGICUSD', -1], ['MNT', 2], ['NVDAXUSD', 2], ['MRVL', -1], ['XAUTUSD', -1], ['RELIANCE', -1]];
      state.signals = plan.map(([sym, r], i) => ({ id: 'cv' + i, key: 'cv' + i, kind: 'fib', date: '2026-10-0' + (i + 1), time: '10:00', symbol: sym, side: 'long', score: '',
        market: sym === 'RELIANCE' ? 'NSE' : 'CRYPTO', timeframe: '1D', channel: (sym === 'RELIANCE' ? 'NSE' : 'CRYPTO') + ' 1D', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 98, entry: 100 }));
      Object.assign(state.ui, { sigKind: 'fib', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigTgt: '', sigNoFee: false,
        sigStop: { mode: 'off' }, sigTrail: { on: false }, sigHold: 'tp', sigCoins: '', sigCoinRank: 'cap', sigCoinPicks: undefined, sigFold: {}, sigLvl: '' });
      switchTab('signals'); renderAll();
      const out = { buttons: [...document.querySelectorAll('#sigCoinBar button[data-coins]')].map(b => b.innerText).join(), assets: [...document.querySelectorAll('#sigAssetBar button[data-asset]')].map(b => b.innerText.replace(/\s+/g, ' ')).join() };
      const read = () => [text('sigEdgeStrip').match(/Alerts (\d+)/)[1], (text('sigEdgeStrip').match(/Total R ([+-][\d.]+R)/) || [])[1], text('sigCoinTest'), text('sigWhichSum'), text('sigPeriodHint')];
      const asset = k => document.querySelector('#sigAssetBar button[data-asset="' + k + '"]').click(), coins = k => document.querySelector('#sigCoinBar button[data-coins="' + k + '"]').click();
      out.all = read();
      asset('crypto'); out.crypto = read();
      asset('xstock'); out.xstock = read();
      out.xTop3 = (coins('top3'), read()); coins('');
      asset('commodity'); out.commodity = read();
      asset(''); coins('dcx'); out.dcx = read();
      coins('delta'); out.delta = read();
      // Assets and Coins together: xStocks on Delta, crypto on Delta, crypto on CoinDCX.
      asset('xstock'); out.xDelta = read();
      asset('crypto'); out.cDelta = read();
      coins('dcx'); out.cDcx = read();
      asset(''); coins('');
      // The report's compare, with CoinDCX picked: markets rows and the xStocks vs crypto gap.
      setSigCoins('dcx'); setSigSec('report');
      out.rows = [...document.querySelectorAll('#sigCoinCmp tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ').trim());
      out.cur = (document.querySelector('#sigCoinCmp tr.cur') || {}).innerText;
      out.gap = text('sigMktGap');
      setSigSec('alerts'); setSigCoins('');
      return out;
    });
    check(v.buttons === 'All,Top 3,Top 5,Top 10,Top 20,Top 30,Top 50,Picks,CoinDCX,Delta' && v.assets === 'Both 7,Crypto 3,xStocks 2,Commodity 1', 'Coins and Assets buttons: ' + JSON.stringify([v.buttons, v.assets]));
    check(v.all[0] === '7' && v.all[1] === '+2.00R', 'all: ' + JSON.stringify(v.all));
    check(v.crypto[0] === '3' && v.crypto[1] === '+3.00R' && /Crypto only/.test(v.crypto[3]) && /Crypto only/.test(v.crypto[4]), 'Crypto: ' + JSON.stringify(v.crypto));
    check(v.xstock[0] === '2' && v.xstock[1] === '+1.00R' && /xStocks only/.test(v.xstock[3]), 'xStocks: ' + JSON.stringify(v.xstock));
    check(v.commodity[0] === '1' && v.commodity[1] === '-1.00R' && /Commodity only/.test(v.commodity[3]), 'Commodity: ' + JSON.stringify(v.commodity));
    check(v.xTop3[0] === '2', 'xStocks + Top 3: Top 3 is greyed (no coins), so the tap leaves All on: ' + JSON.stringify(v.xTop3));
    check(v.xDelta[0] === '2' && v.xDelta[1] === '+1.00R' && /^2 alerts on Delta .* · none left out/.test(v.xDelta[2]), 'xStocks + Delta: ' + JSON.stringify(v.xDelta));
    check(v.cDelta[0] === '1' && v.cDelta[1] === '+2.00R' && /left out 2: MAGIC 1, MNT 1$/.test(v.cDelta[2]) && /Crypto only · Delta only: 1 of 3 symbols/.test(v.cDelta[3]), 'Crypto + Delta: ' + JSON.stringify(v.cDelta));
    check(v.cDcx[0] === '2' && v.cDcx[1] === '+1.00R' && /left out 1: MNT 1$/.test(v.cDcx[2]), 'Crypto + CoinDCX: ' + JSON.stringify(v.cDcx));
    check(v.dcx[0] === '2' && v.dcx[1] === '+1.00R' && /^2 alerts on CoinDCX \(list of 7 Nov 2026\), 2 symbols · left out 5: /.test(v.dcx[2]) && /MNT 1, MRVL 1, NVDAX 1, RELIANCE 1, XAUT 1$/.test(v.dcx[2]), 'CoinDCX: ' + JSON.stringify(v.dcx));
    check(v.delta[0] === '4' && v.delta[1] === '+2.00R' && /^4 alerts on Delta \(list of 7 Nov 2026\), 4 symbols · left out 3: /.test(v.delta[2]) && /MAGIC 1/.test(v.delta[2]), 'Delta: ' + JSON.stringify(v.delta));
    const row = k => v.rows.find(r => r.startsWith(k)) || '';
    check(/^xStocks tokenised US stocks 2 2 50% \+0\.50R .* \+1\.00R/.test(row('xStocks')) && /^On CoinDCX what its futures list 2 2 50% \+0\.50R/.test(row('On CoinDCX'))
      && /^On Delta what its futures list 4 4 50% \+0\.50R/.test(row('On Delta')) && /^Gold, silver, oil 1 1 0% -1\.00R/.test(row('Gold, silver, oil')) && /^All crypto 3 coins 3 3 67% \+1\.00R/.test(row('All crypto')), 'markets rows: ' + v.rows.join(' | '));
    check(/^On CoinDCX/.test(v.cur || '') && /^xStocks \+0\.50R vs \+1\.00R a trade for crypto \(2 vs 3\)/.test(v.gap), 'current row and xStocks vs crypto: ' + JSON.stringify([v.cur, v.gap]));
    // Demo account: 8 alerts on Delta at 2% of $100 (the real-orders test's set), with "What changed the result".
    const A = [['BTCUSD', 'long', 75000, 72000, -1], ['ETHUSD', 'long', 2240, 2228.8, 2], ['DOGEUSD', 'short', 0.0718, 0.07185, 2], ['VELVETUSD', 'long', 0.05, 0.0498, -1],
      ['RLCUSD', 'long', 0.43, 0.43 * (1 - 0.0012), -1.5], ['MAGICUSD', 'long', 0.1, 0.098, 1], ['MRVL', 'long', 140, 137.2, 1], ['SOLUSD', 'short', 90, 91.8, -1]];
    const slps = await page.evaluate(A => {
      state.signals = A.map((a, i) => ({ id: 'wy' + i, key: 'w' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: a[0], side: a[1], score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: a[4] > 0 ? '+' + a[4] + 'R' : 'SL', resultR: a[4], hasReportR: true, price: a[2], entry: a[2], stop: a[3] }));
      Object.assign(state.ui, { sigKind: 'trendline', sigCoins: '', sigSec: 'demo' });
      state.ui.sigDemo = { start: 100, mode: 'pct', pct: 2 };
      switchTab('signals'); renderAll();
      return state.signals.map(slPct);
    }, A);
    // Worked out here: compound 2% a trade, skipping and capping one rule at a time (fees net out: Delta's = the scanner's).
    const play = (skip, capRlc) => { let b = 100; A.forEach((a, i) => { if (skip.includes(a[0])) return; let pos = b * 0.02 / (slps[i] / 100); if (capRlc && a[0] === 'RLCUSD' && pos > b * 10) pos = b * 10; b += pos * slps[i] / 100 * a[4]; }); return b; };
    const s0 = play([], false), s1 = play(['MAGICUSD'], false), s2 = play(['MAGICUSD', 'DOGEUSD', 'VELVETUSD'], false), s3 = play(['MAGICUSD', 'DOGEUSD', 'VELVETUSD'], true), s4 = 102.10266;
    const why = await page.$eval('#sigDemoWhy', el => el.innerText.replace(/\s+/g, ' '));
    const want = ['Any size, every alert ' + usd(s0) + ' (' + pf(s0 - 100) + ')',
      '+ Not on Delta (1 skipped) ' + susd(s1 - s0) + ' (' + pf(s1 - s0) + ')',
      '+ Stop too tight (2 skipped) ' + susd(s2 - s1) + ' (' + pf(s2 - s1) + ')',
      '+ Coin\'s max leverage (1 sized down) ' + susd(s3 - s2) + ' (' + pf(s3 - s2) + ')',
      '+ Whole contracts (1 skipped', '= Real orders ' + usd(s4) + ' (' + pf(s4 - 100) + ')'];
    want.forEach(w => check(why.includes(w), 'what changed: wants "' + w + '" in: ' + why));
    // The steps add up: any size + each change = the result.
    const steps = await page.$$eval('#sigDemoWhy [data-why] b', bs => bs.map(b => parseFloat(b.innerText.replace(/[^\d.+-]/g, '').replace(/\(.*$/, ''))));
    check(steps.length === 4, 'four steps: ' + JSON.stringify(steps));
    // The button keeps only Delta's coins on the tab: MAGIC goes, so nothing is "not on Delta".
    await page.click('#sigDemoWhy button');
    const after = await page.evaluate(() => ({ coins: state.ui.sigCoins, why: document.getElementById('sigDemoWhy').innerText.replace(/\s+/g, ' '), real: document.getElementById('sigDemoRealLine').innerText.replace(/\s+/g, ' ') }));
    check(after.coins === 'delta' && !/not on Delta/.test(after.why) && !/not on Delta/.test(after.real) && /4 of 7 placed/.test(after.real) && after.why.includes('Any size, every alert ' + usd(s1)) && after.why.includes('= Real orders ' + usd(s4)) && !/Show only/.test(after.why),
      'Show only Delta coins: ' + JSON.stringify(after));
    // CoinDCX broker with Coins on CoinDCX: nothing "not on CoinDCX" either.
    await page.evaluate(() => { setSigCoins('dcx'); demoFees('coindcx'); });
    const dcx = await page.evaluate(() => document.getElementById('sigDemoRealLine').innerText.replace(/\s+/g, ' '));
    // CoinDCX lists 7 of the 8 (not MRVL): the Demo plays exactly those 7.
    check(!/not on CoinDCX/.test(dcx) && /\d of 7 placed/.test(dcx), 'Coins CoinDCX + Demo on CoinDCX play the same 7 alerts: ' + dcx);
    // Real orders off: no "What changed" line; Always 1 (a test) has none either.
    await page.evaluate(() => { demoSet('real', false); });
    check(!(await page.$('#sigDemoWhy')), 'no What changed line with real orders off');
    await page.evaluate(() => { demoSet('real', true); demoSet('lot1', 'always'); });
    check(!(await page.$('#sigDemoWhy')), 'no What changed line for Always 1 order');
    await page.evaluate(() => { demoReset(); setSigCoins(''); });
    // Analysis's Coins row has the same options and filters trades with them.
    const an = await page.evaluate(() => {
      switchTab('analysis'); renderAll();
      return [...document.querySelectorAll('#anCoinBar button[data-coins]')].map(b => b.innerText).join();
    });
    check(an === '' || an === 'All,Top 3,Top 5,Top 10,Top 20,Top 30,Top 50,Picks,CoinDCX,Delta', 'Analysis Coins buttons: ' + an);
    // Phone: no sideways scroll with a broker line showing.
    await page.evaluate(() => { switchTab('signals'); setSigSec('alerts'); setSigCoins('delta'); });
    await page.setViewportSize({ width: 390, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth) <= 390, 'phone width scrolls sideways with Coins on Delta');
    await page.evaluate(() => setSigCoins(''));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Assets (Both / Crypto / xStocks), Coins CoinDCX / Delta, and the Demo account\'s What changed the result');
  errs.forEach(e => { console.log('     ' + e); failures.push('coins venue: ' + e); });
}
// Market (All / Crypto / Indian) above Channel, and Assets x Coins that keep nothing (lakky,
// 2026-11-14: xStocks + CoinDCX showed "0 of 7 symbols" and a row of dashes). Every combo either
// shows alerts or says which filter left none, with the way back; a Coins option that can keep
// nothing is greyed and a tap says why; picking Assets / Market / Channel puts such a pick back
// to All. Indian narrows Channel to NSE channels and hides Assets / Coins; Analysis the same.
async function marketFilterRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  // [symbol, channel, R]: coins on CoinDCX (BTC, MAGIC), one coin on neither (MNT), xStocks (NVDAX, MRVL: Delta only), gold, NSE.
  const PLAN = [['BTCUSD', 'CRYPTO 1D', 2], ['MAGICUSD', 'CRYPTO 4H', -1], ['MNT', 'CRYPTO 1D', 2], ['NVDAXUSD', 'CRYPTO 4H', 2], ['MRVL', 'CRYPTO 1D', -1],
    ['XAUTUSD', 'CRYPTO 4H', -1], ['RELIANCE', 'NSE 1D', -1], ['TCS', 'NSE 4H', 2], ['INFY', 'NSE 1D', 2]];
  const isNse = c => /^NSE/.test(c);
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    await page.evaluate(PLAN => {
      state.signals = PLAN.map(([sym, ch, r], i) => ({ id: 'mk' + i, key: 'mk' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: sym, side: 'long', score: '',
        market: /^NSE/.test(ch) ? 'NSE' : 'CRYPTO', timeframe: ch.split(' ')[1], channel: ch, filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 98, entry: 100 }));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigMarket: '', sigAsset: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigTgt: '', sigNoFee: false,
        sigStop: { mode: 'off' }, sigTrail: { on: false }, sigHold: 'tp', sigCoins: '', sigCoinRank: 'cap', sigCoinPicks: undefined, sigFold: {}, sigLvl: '', sigTlType: '' });
      switchTab('signals'); renderAll();
    }, PLAN);
    const read = () => page.evaluate(() => {
      const t = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ');
      const m = t('sigEdgeStrip').match(/Alerts (\d+)/), r = t('sigEdgeStrip').match(/Total R ([+-][\d.]+R)/);
      const empty = document.getElementById('sigEmpty');
      return { n: m ? +m[1] : null, r: r ? r[1] : '', empty: empty ? empty.dataset.why : '', emptyTxt: empty ? empty.innerText.replace(/\s+/g, ' ') : '', dashes: /Win rate — /.test(t('sigEdgeStrip')),
        market: [...document.querySelectorAll('#sigMarketBar button')].map(b => b.innerText.replace(/\s+/g, ' ')).join(), chans: [...document.querySelectorAll('#sigChanSel option')].map(o => o.innerText),
        chan: state.ui.sigChan, assetsOn: !document.getElementById('sigAssetWrap').classList.contains('hidden'), coinsOn: !document.getElementById('sigCoinWrap').classList.contains('hidden'),
        grey: [...document.querySelectorAll('#sigCoinBar button[aria-disabled]')].map(b => b.dataset.coins).join(), coins: state.ui.sigCoins, note: t('sigCoinNote'), warn: t('sigCoinWarn'), sum: t('sigWhichSum'),
        rows: [...document.querySelectorAll('#sigMarketWrap, #sigChanBar, #sigAssetWrap, #sigCoinWrap')].map(el => el.closest('.sig-row').querySelector('.sig-lab').innerText).join() };
    });
    const click = (sel) => page.evaluate(s => document.querySelector(s).click(), sel);
    const chanPick = v => page.evaluate(v => { const s = document.getElementById('sigChanSel'); s.value = v; s.onchange(); }, v);
    // Worked out here, not by the app: what each pick keeps.
    const want = f => { const k = PLAN.filter(f); return { n: k.length, r: (k.reduce((t, x) => t + x[2], 0) >= 0 ? '+' : '') + k.reduce((t, x) => t + x[2], 0).toFixed(2) + 'R' }; };
    const all = await read();
    check(all.rows === 'Market,Channel,Assets,Coins', 'Market sits above Channel: ' + all.rows);
    check(all.market === 'All 9,Crypto 6,Indian 3' && all.n === 9, 'Market buttons: ' + JSON.stringify(all));
    // Indian: NSE channels only, Assets and Coins hidden, the NSE alerts' own R.
    await click('#sigMarketBar button[data-market="nse"]');
    const nse = await read(), wN = want(x => isNse(x[1]));
    check(nse.n === wN.n && nse.r === wN.r && !nse.assetsOn && !nse.coinsOn, 'Indian: ' + JSON.stringify(nse) + ' want ' + JSON.stringify(wN));
    check(JSON.stringify(nse.chans) === JSON.stringify(['All Indian channels (3)', 'NSE 4h (1)', 'NSE 1D (2)']), 'Indian channels: ' + JSON.stringify(nse.chans));
    check(/Indian market/.test(nse.sum), 'summary names the market: ' + nse.sum);
    await chanPick('NSE 1D');
    const n1d = await read();
    check(n1d.n === 2 && n1d.r === '-0.00R' || n1d.n === 2 && n1d.r === '+1.00R', 'Indian + NSE 1D: ' + JSON.stringify(n1d));
    // Crypto: the NSE channel goes, crypto channels only; Assets and Coins back.
    await click('#sigMarketBar button[data-market="crypto"]');
    const cr = await read(), wC = want(x => !isNse(x[1]));
    check(cr.chan === '' && cr.n === wC.n && cr.r === wC.r && cr.assetsOn && cr.coinsOn && JSON.stringify(cr.chans) === JSON.stringify(['All crypto channels (6)', 'CRYPTO 4h (3)', 'CRYPTO 1D (3)']), 'Crypto: ' + JSON.stringify(cr));
    // All + an NSE channel: Assets / Coins hidden and off even if set.
    await page.evaluate(() => { state.ui.sigAsset = 'crypto'; state.ui.sigCoins = 'dcx'; });
    await click('#sigMarketBar button[data-market=""]');
    await chanPick('NSE 4H');
    const n4 = await read();
    check(n4.n === 1 && n4.r === '+2.00R' && !n4.assetsOn && !n4.coinsOn && !/Crypto only|CoinDCX/.test(n4.sum), 'All + NSE 4H ignores Assets / Coins: ' + JSON.stringify(n4));
    await chanPick('');
    await page.evaluate(() => { state.ui.sigAsset = ''; state.ui.sigCoins = ''; renderSignalsTable(); });
    // The state lakky had saved: xStocks + CoinDCX. It says why, and the button gets the alerts back.
    await page.evaluate(() => { state.ui.sigAsset = 'xstock'; state.ui.sigCoins = 'dcx'; renderSignalsTable(); });
    const xd = await read();
    check(xd.n === null && xd.empty === 'coins' && /CoinDCX lists none of these xStocks alerts\. 2 xStocks alerts before Coins\./.test(xd.emptyTxt) && /Coins: All \(2\)/.test(xd.emptyTxt) && /Assets: Both/.test(xd.emptyTxt)
      && /CoinDCX lists none of these xStocks alerts, so 0 alerts/.test(xd.warn), 'xStocks + CoinDCX says why: ' + JSON.stringify(xd));
    await click('#sigEmpty button');
    const xa = await read(), wX = want(x => /^(NVDAX|MRVL)/.test(x[0]));
    check(xa.coins === '' && xa.n === wX.n && xa.r === wX.r && xa.grey === 'top3,top5,top10,top20,top30,top50,picks,dcx', 'Coins: All, and greyed what keeps no xStocks: ' + JSON.stringify(xa));
    // BTC day with no BTC candles on the device (Delta unreachable): the empty note says so, not just "no alerts".
    await page.evaluate(() => { const c = mktCache(), keep = c.byDate; window.__keepMkt = keep; c.byDate = {}; mktFailedAt = Date.now(); mktLoadErr = 'Could not load BTC candles (Failed to fetch). Check your connection and try again.'; state.ui.mktFilter = 'bull'; renderSignalsTable(); });
    const bd = await read();
    check(bd.empty === 'btcday' && /No alerts here on BTC bullish days \(Could not load BTC candles \(Failed to fetch\)\)\./.test(bd.emptyTxt) && /All days/.test(bd.emptyTxt), 'BTC day with no BTC candles says why: ' + JSON.stringify(bd));
    check(/Could not load BTC candles \(Failed to fetch\)/.test(await page.evaluate(() => (document.getElementById('sigMktBarNote') || {}).innerText || '')), 'BTC day row shows the load error');
    await page.evaluate(() => { mktLoadErr = ''; renderSignalsTable(); });
    check(/\(no BTC daily candles yet\)/.test((await read()).emptyTxt), 'BTC day with no candles and no error says so');
    // With no BTC days the day counts are unknown: a dash, not 0 (All days still counts every alert).
    const cnts = await page.evaluate(() => { state.ui.mktFilter = ''; renderSignalsTable(); return [...document.querySelectorAll('#sigMktBar button[data-btcday]')].map(b => b.dataset.btcday + '=' + (b.querySelector('span') || {}).innerText).join(); });
    check(/^=\d+,bull=–,bear=–,side=–,wtr=–,atr=–$/.test(cnts), 'BTC day counts with no BTC days: ' + cnts);
    await page.evaluate(() => { mktCache().byDate = window.__keepMkt; mktFailedAt = 0; state.ui.mktFilter = ''; renderSignalsTable(); });
    // v.224 (lakky, 2026-12-05, "go with 4h"): BTC's trend from 4h candles closed by the alert, the day's rule on 4h;
    // Day switches back; a time with no 4h candle covering it uses the day.
    const tf = await page.evaluate(() => {
      const c = mktCache(), keepH4 = c.h4, P = 4 * 3600, now = Math.floor(Date.now() / 1000);
      const last = now - now % P - P, m = {};
      let p = 100;
      for (let i = 80; i >= 1; i--) { const t = last - (i - 1) * P, o = p; p = i > 10 ? p * 1.004 : p * 0.97; m[t] = [o, Math.max(o, p) * 1.001, Math.min(o, p) * 0.999, p]; }
      c.h4 = m; mkt4hMemo = null;
      const at = ts => { const d = new Date(ts * 1000), z = n => String(n).padStart(2, '0'); return [d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()), z(d.getHours()) + ':' + z(d.getMinutes())]; };
      const up = at(last - 11 * P + 60), down = at(last + P + 60), out = {};
      state.ui.mktTf = '4h';
      out.up = mktBiasOn(...up); out.down = mktBiasOn(...down);
      out.trade = mktBiasOfTrade({ openDate: down[0], openTime: down[1], date: down[0], time: down[1] });
      out.noTime = mktBiasOn(down[0], '') === (mktTrendOn(mktDayOf(down[0], '')) || {}).bias || mktBiasOn(down[0], '') === null;
      out.old = mktBiasOn('2020-01-01', '10:00');           // no 4h candle that far back: the day (none either) -> null
      state.ui.mktTf = '1d';
      const day = mktTrendOn(mktDayOf(...down));
      out.dayMode = mktBiasOn(...down) === (day ? day.bias : null);
      renderSignalsTable();
      out.chips = [...document.querySelectorAll('#sigMktBar button[data-btctf]')].map(b => b.dataset.btctf + (b.className.includes('text-amber-400') ? '*' : '')).join();
      delete state.ui.mktTf; c.h4 = keepH4; mkt4hMemo = null; renderSignalsTable();
      return out;
    });
    check(tf.up === 'bull' && tf.down === 'bear' && tf.trade === 'bear' && tf.noTime && tf.old === null && tf.dayMode && tf.chips === '4h,1d*', 'BTC trend 4h / Day: ' + JSON.stringify(tf));
    // A greyed option does nothing but say why.
    await click('#sigCoinBar button[data-coins="dcx"]');
    const toast = await page.evaluate(() => { const c = document.getElementById('toastContainer'); return c && c.lastElementChild ? c.lastElementChild.innerText : ''; });
    check(await page.evaluate(() => state.ui.sigCoins) === '' && /CoinDCX lists none of these xStocks alerts/.test(toast), 'tap on greyed CoinDCX: ' + toast);
    // CoinDCX picked first, then xStocks: Coins goes back to All and says so.
    await click('#sigAssetBar button[data-asset=""]');
    await click('#sigCoinBar button[data-coins="dcx"]');
    await click('#sigAssetBar button[data-asset="xstock"]');
    const back = await read();
    check(back.coins === '' && back.n === 2 && back.note === 'Coins back to All: CoinDCX lists none of these xStocks alerts', 'xStocks after CoinDCX: ' + JSON.stringify(back));
    // Every Assets x Coins pick, clicked: numbers, or a line saying why - never a row of dashes.
    const combos = [];
    for (const a of ['', 'crypto', 'xstock']) for (const c of ['', 'top3', 'top5', 'picks', 'dcx', 'delta']) {
      await page.evaluate(() => { state.ui.sigAsset = ''; state.ui.sigCoins = ''; state.ui.sigMarket = ''; renderSignalsTable(); });
      await click('#sigAssetBar button[data-asset="' + a + '"]');
      await click('#sigCoinBar button[data-coins="' + c + '"]');
      const v = await read();
      combos.push((a || 'both') + '+' + (c || 'all') + '=' + (v.n != null ? v.n : v.empty) + (v.coins !== c ? '(' + (v.coins || 'all') + ')' : ''));
      check((v.n > 0 && !v.dashes) || v.empty, 'combo ' + a + '+' + c + ': ' + JSON.stringify(v));
    }
    // Both keeps NSE too; Crypto = BTC, MAGIC, MNT (CoinDCX: BTC, MAGIC; Delta: BTC); xStocks = NVDAX, MRVL (Delta lists both,
    // CoinDCX neither); Delta also lists XAUT.
    check(combos.join(' ') === 'both+all=9 both+top3=1 both+top5=1 both+picks=1 both+dcx=2 both+delta=4 crypto+all=3 crypto+top3=1 crypto+top5=1 crypto+picks=1 crypto+dcx=2 crypto+delta=1 '
      + 'xstock+all=2 xstock+top3=2(all) xstock+top5=2(all) xstock+picks=2(all) xstock+dcx=2(all) xstock+delta=2', 'every combo: ' + combos.join(' '));
    // Indian with nothing: a device with no NSE alerts greys it and says how to get them.
    await page.evaluate(() => { state.signals = state.signals.filter(g => !isNseSig(g)); Object.assign(state.ui, { sigAsset: '', sigCoins: '', sigMarket: '' }); renderSignalsTable(); });
    const noNse = await page.evaluate(() => { const b = document.querySelector('#sigMarketBar button[data-market="nse"]'); return { dis: b.getAttribute('aria-disabled'), title: b.title }; });
    check(noNse.dis === 'true' && /Load scanner alerts/.test(noNse.title), 'no NSE alerts: Indian greyed: ' + JSON.stringify(noNse));
    await page.evaluate(() => { state.ui.sigMarket = 'nse'; renderSignalsTable(); });
    const nn = await read();
    check(nn.empty === 'market' && /No Indian trendline alerts on this device/.test(nn.emptyTxt), 'Indian with no NSE alerts: ' + JSON.stringify(nn));
    await page.evaluate(() => setSigMarket(''));
    // Phone: the Market row fits, no sideways scroll.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { setSigMarket('crypto'); });
    check(await page.evaluate(() => document.documentElement.scrollWidth) <= 390, 'phone scrolls sideways with the Market row');
    await page.setViewportSize({ width: 1180, height: 820 });
    // Analysis: the same Market row on trades (the sample's NSE book and crypto book).
    const an = await page.evaluate(() => {
      switchTab('analysis'); anResetFilters();
      const t = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ');
      const out = { buttons: [...document.querySelectorAll('#anMarketBar button')].map(b => b.innerText.replace(/\s+/g, ' ')).join(), rows: [...document.querySelectorAll('#anMarketWrap, #anChanBar')].map(el => el.closest('.sig-row').querySelector('.sig-lab').innerText).join() };
      const nT = () => statScoped().filter(x => anPassCoin(x) && anInRange(dayOf(x), anRangeFull())).length;
      document.querySelector('#anMarketBar button[data-market="nse"]').click();
      out.nse = { n: nT(), chan0: (document.querySelector('#anChanSel option') || {}).innerText, assets: !document.getElementById('anAssetWrap').classList.contains('hidden'), coins: !document.getElementById('anCoinWrap').classList.contains('hidden'), sum: t('anWhichSum') };
      document.querySelector('#anMarketBar button[data-market="crypto"]').click();
      out.crypto = { n: nT(), chan0: (document.querySelector('#anChanSel option') || {}).innerText, assets: !document.getElementById('anAssetWrap').classList.contains('hidden') };
      document.querySelector('#anAssetBar button[data-asset="xstock"]').click();
      const e = document.getElementById('anEmpty');
      out.empty = e ? e.dataset.why + ': ' + e.innerText.replace(/\s+/g, ' ') : '';
      anResetFilters();
      return out;
    });
    const nseT = seed.trades.filter(t => t.accountId === 'acc_nse').length, cryT = seed.trades.length - nseT;
    check(an.rows === 'Market,Channel' && an.buttons === 'All ' + seed.trades.length + ',Crypto ' + cryT + ',Indian ' + nseT, 'Analysis Market row: ' + JSON.stringify(an));
    check(an.nse.n === nseT && /^All Indian channels/.test(an.nse.chan0) && !an.nse.assets && !an.nse.coins && /Indian market/.test(an.nse.sum), 'Analysis Indian: ' + JSON.stringify(an.nse));
    check(an.crypto.n === cryT && /^All crypto channels/.test(an.crypto.chan0) && an.crypto.assets, 'Analysis Crypto: ' + JSON.stringify(an.crypto));
    check(/^assets: No xStocks trades here\. Assets: Both$/.test(an.empty), 'Analysis says why it is empty: ' + an.empty);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Market (All / Crypto / Indian) narrows Channel; Assets x Coins that keep nothing are greyed, reset or explained (Signals + Analysis)');
  errs.forEach(e => { console.log('     ' + e); failures.push('market filter: ' + e); });
}
async function demoDeepRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  const bars = { AUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101.6, 100, 101.5], [t0 + 2 * Q, 102.1, 101, 101.2], [t0 + 3 * Q, 101, 98.9, 99]], BUSD: [] };
  for (let i = 0; i < 320; i++) bars.BUSD.push(i === 0 ? [t0, 200.1, 199.8, 199.9] : i === 1 ? [t0 + Q, 200.5, 198.5, 199] : [t0 + i * Q, 200, 199, 199.4]);
  let calls = 0, gone = false;
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), b = bars[u.searchParams.get('symbol')];
    if (!b) return route.abort();
    calls++;
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: gone ? [] : b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const text = sel => page.evaluate(s => { const el = document.querySelector(s); return el ? el.innerText.replace(/\s+/g, ' ').trim() : null; }, sel);
  try {
    await page.goto(base, { waitUntil: 'load' });
    // ---- Pure: a rebuilt history row fills only after the candle that reaches the alert band (v.184) ----
    const late = await page.evaluate(t0 => {
      const Q = 900, base = { side: 'long', entry: 100, stop: 99, timeframe: '1D', date: '2026-10-01', time: '10:00', kind: 'fib' };
      // candle 1 away from the band, candle 2 reaches the band and the entry at once, candle 3 runs, candle 4 comes back to the entry
      const cs = [{ time: t0, high: 102, low: 101.5, close: 101.8 }, { time: t0 + Q, high: 101.8, low: 99.9, close: 101.5 }, { time: t0 + 2 * Q, high: 103, low: 101.2, close: 102.5 }, { time: t0 + 3 * Q, high: 102.5, low: 99.95, close: 100.2 }];
      const live = tgtWalk(Object.assign({ key: 'fib|X|1d|a@1' }, base), cs, 15), rb = tgtWalk(Object.assign({ key: 'fib|X|1d|a@1|rb', rb: true }, base), cs, 15);
      const never = tgtWalk(Object.assign({ key: 'fib|X|1d|a@1|rb', rb: true }, base), cs.slice(0, 3), 15);
      const brk = tgtWalk(Object.assign({ key: 'tl|X|1d|0|1|2|br@1|rb', rb: true }, base, { kind: 'trendline' }), cs, 15);
      const wk = tgtWalk(Object.assign({ key: 'fib|X|1w|a@1|rb', rb: true }, base, { timeframe: '1W' }), cs, 15);
      return { live: live.ft, rb: rb.ft, never: never.none, brk: brk.ft, wk: wk.ft, t1: (t0 + Q) * 1000, t3: (t0 + 3 * Q) * 1000,
        keys: [tgtHoldKey(Object.assign({ key: 'k', rb: true }, base), 'tp'), tgtHoldKey(Object.assign({ key: 'k' }, base), 'tp')] };
    }, Date.parse('2026-10-01T04:30:00Z') / 1000);
    if (late.live !== late.t1) errs.push('late alert: a live alert should fill in the band candle: ' + JSON.stringify(late));
    if (late.rb !== late.t3) errs.push('late alert: a rebuilt row should fill only after the band candle: ' + JSON.stringify(late));
    if (late.never !== 'entry not reached') errs.push('late alert: no later touch should be no fill: ' + JSON.stringify(late));
    if (late.brk !== late.t1) errs.push('late alert: a rebuilt break row is unchanged: ' + JSON.stringify(late));
    // 1W: the 3% band (103) is reached by candle 1, so candle 2 can fill
    if (late.wk !== late.t1) errs.push('late alert: 1W uses the 3% band: ' + JSON.stringify(late));
    if (!/\|ab$/.test(late.keys[0]) || /\|ab$/.test(late.keys[1])) errs.push('late alert: rebuilt rows need their own kept walk: ' + JSON.stringify(late.keys));
    // ---- Pure: walk times, the exit time of each rule, hold, labels, axis steps ----
    const p = await page.evaluate(t0 => {
      const sig = { side: 'long', entry: 100, stop: 99, timeframe: '4H', date: '2026-10-01', time: '10:00' }, Q = 900;
      const w = tgtWalk(sig, [{ time: t0, high: 100.1, low: 99.95, close: 100 }, { time: t0 + Q, high: 100.5, low: 99.9, close: 100.4 }, { time: t0 + 2 * Q, high: 101.2, low: 100.3, close: 101 },
        { time: t0 + 3 * Q, high: 102.1, low: 101.5, close: 102 }, { time: t0 + 4 * Q, high: 102, low: 98.9, close: 99 }], 15);
      const at = (tg, mv, tr) => { const o = tgtScore(sig, w, tg, true, mv, tr); return o && [o.label, o.at]; };
      return { ft: w.ft, te: w.te, pt: w.pt, r1: at({ r: 1 }), r2: at({ r: 2 }), r3: at({ r: 3 }), be: at({ r: 3 }, stopMove('be', 0.5)), trail: at({ r: 1 }, null, trailMove('R', 0.5, 0.5)),
        fill: tgtWalk(sig, [{ time: t0, high: 100.1, low: 98.5, close: 99 }], 15),
        // v.222: a moved stop exits on the first candle down to it, not the dip's lowest. Best +2R at 15m, dips to
        // +1.2R (30m) and +0.4R (45m), new best +2.5R at 60m, dips to +1R (75m) and +0.1R (90m), the stop at 105m.
        dip: (() => {
          const k = (i, h, l) => ({ time: t0 + i * Q, high: h, low: l, close: (h + l) / 2 });
          const w2 = tgtWalk(sig, [k(0, 100.1, 99.95), k(1, 102, 101.5), k(2, 101.9, 101.2), k(3, 101.5, 100.4), k(4, 102.5, 100.6), k(5, 102, 101), k(6, 101.2, 100.1), k(7, 100.5, 98.9)], 15);
          const at2 = (tg, mv, tr) => { const o = tgtScore(sig, w2, tg, true, mv, tr); return o && [o.label, o.at, +o.r.toFixed(3)]; };
          return { pt: w2.pt, tts: w2.tts, tta: w2.tta, ps: w2.ps, trail: at2({ r: 1 }, null, trailMove('R', 0.5, 0.5)), shift: at2({ r: 3 }, stopMove('shift', 1, 0.3)), be: at2({ r: 3 }, stopMove('be', 1)),
            old: (() => { const o = tgtScore(sig, Object.assign({}, w2, { pt: w2.pt.map(x => x.slice(0, 2)), tts: undefined }), { r: 1 }, true, null, trailMove('R', 0.5, 0.5)); return o && o.at; })() };
        })(),
        h: [demoHoldOf({ source: 'target', at: 45 }, {}), demoHoldOf({ source: 'target' }, { fillTs: 1, endTs: 61 }), demoHoldOf({ source: 'recorded' }, { fillTs: 1000, endTs: 4600 }), demoHoldOf({ source: 'recorded' }, { fillTs: 1000 }), demoHoldOf({ source: 'recorded' }, { fillTs: 5000, endTs: 1000 })],
        lab: ['+2R', '-1R', '+1.5R', 'SL', 'BE', 'Trail +1.5R'].map(demoLab), ax: niceAxis(80.37, 102.93, 4).ticks, flat: niceAxis(100, 100, 4).ticks.length };
    }, Date.parse('2026-10-01T04:30:00Z') / 1000);
    check(p.ft === Date.parse('2026-10-01T04:30:00Z') && p.te === 60 && JSON.stringify(p.pt) === '[[15,15],[30,30],[45,45]]', 'walk keeps the fill time, exit 60m later and each point\'s time: ' + JSON.stringify(p));
    check(JSON.stringify([p.r1, p.r2, p.r3, p.be]) === '[["Target",30],["Target",45],["SL",60],["BE",60]]', '1R at 30m, 2R at 45m, the stop at 60m, breakeven on the stop candle: ' + JSON.stringify([p.r1, p.r2, p.r3, p.be]));
    check(p.trail && p.trail[1] === 60, 'Trail TP ends on the stop candle: ' + JSON.stringify(p.trail));
    check(p.fill.sl === 1 && p.fill.te === 0, 'stopped on the fill candle: held 0m: ' + JSON.stringify(p.fill));
    check(JSON.stringify([p.dip.pt, p.dip.tts, p.dip.tta, p.dip.ps]) === '[[[0,0],[15,15],[60,45,1.2,30]],[1,75,0.1,90],105,1]', 'walk keeps each dip\'s earlier lows: ' + JSON.stringify(p.dip));
    // Trail +1.5R stop: hit by the 30m dip to +1.2R (the dip's lowest was 45m); SL to +0.3R: the 90m candle, not the stop
    // candle at 105m; BE: nothing at or under 0 before the stop candle, so 105m. R (0.05% slip) is the same either way.
    check(JSON.stringify([p.dip.trail, p.dip.shift, p.dip.be]) === '[["Trail TP",30,1.449],["SL shift",90,0.25],["BE",105,-0.05]]', 'a moved stop exits on the first candle down to it: ' + JSON.stringify(p.dip));
    check(p.dip.old === 45, 'a walk kept before v.222 (no earlier lows) still reads the dip\'s lowest candle: ' + JSON.stringify(p.dip.old));
    check(JSON.stringify(p.h) === '[45,null,60,null,null]', 'hold: Exit at\'s time, else the scanner\'s fill → close, never negative: ' + JSON.stringify(p.h));
    check(JSON.stringify(p.lab) === '["","","","SL","BE","Trail +1.5R"]', 'an R label is not said twice: ' + JSON.stringify(p.lab));
    check(JSON.stringify(p.ax) === '[80,90,100,110]' && p.flat >= 2, 'axis in round steps: ' + JSON.stringify(p));

    // ---- As they happen (v.221): sized from the cash on hand at the fill, booked at the close, margin held while open ----
    // $100, 10% risk, your 2x cap, any size. A (fill 0, close 100, +1R, 10% stop): $10 risk, $100 position, $50 margin.
    // B (10-50, -1R): fits beside A ($100 margin of $100). C (20-200, 5% stop, +2R): $200 position, $100 margin: no room.
    // D (60, after B closed: $90 cash, A's $50 held): $9 risk, $90 position, $45 margin: no room. E (150, after A closed
    // at $100): +$10 -> $110. Booked B, A, E. One at a time the same rows give $143.748 (each sized on results not known yet).
    const tm = await page.evaluate(() => {
      const row = (ft, xt, r, slp) => ({ r, slp, fee: 0, spec: null, ft, xt });
      const rows = [row(0, 100, 1, 10), row(10, 50, -1, 10), row(20, 200, 2, 5), row(60, 300, 1, 10), row(150, 160, 1, 10)];
      const cfg = { start: 100, mode: 'pct', pct: 10, lev: 2, real: false, timing: 'real' };
      const a = demoRun(rows, cfg), b = demoRun(rows, Object.assign({}, cfg, { timing: 'seq' })), d = a.skips.find(k => k.i === 3);
      return { end: +a.end.toFixed(6), order: a.trades.map(t => t.i).join(','), bals: a.trades.map(t => +t.bal.toFixed(6)).join(','), skips: a.skips.map(k => k.i + ':' + k.why).join(','),
        d: d && [d.before, d.used, d.nOpen], open: a.maxOpen, timed: a.timed, seq: +b.end.toFixed(6), seqTimed: b.timed, dd: +a.maxDD.toFixed(6),
        none: demoRun([row(0, 100, 1, 10), { r: 1, slp: 10, fee: 0, spec: null }], cfg).timed };
    });
    check(tm.end === 110 && tm.order === '1,0,4' && tm.bals === '90,100,110' && tm.skips === '2:margin,3:margin' && JSON.stringify(tm.d) === '[90,50,1]' && tm.open === 2 && tm.timed && tm.dd === 10,
      'as they happen, by hand: ' + JSON.stringify(tm));
    check(tm.seq === 143.748 && tm.seqTimed === false && tm.none === false, 'one at a time = $143.748, and a row with no times plays one at a time: ' + JSON.stringify(tm));

    // ---- The Demo account in scanner mode: 9 alerts by hand ----
    await page.evaluate(() => {
      const L = [['2026-10-05', '10:00', 'BTCUSD', 2, 120], ['2026-10-05', '14:00', 'ETHUSD', -1, 60], ['2026-10-06', '09:00', 'XRPUSD', 1, 300], ['2026-10-07', '11:00', 'DOGEUSD', -1, 30], ['2026-10-08', '12:00', 'BNBUSD', 2, 600],
        ['2026-10-12', '10:00', 'SOLUSD', -1, 90], ['2026-10-13', '15:00', 'ADAUSD', 1, 45], ['2026-10-14', '08:00', 'BTCUSD', -1, null], ['2026-10-15', '20:00', 'ETHUSD', 2, 1440]];
      state.signals = L.map(([date, time, symbol, r, h], i) => { const f = Date.parse(date + 'T' + time + ':00+05:30') / 1000 + 600;
        return Object.assign({ id: 'dd' + i, key: 'dd' + i, kind: 'trendline', date, time, symbol, side: i % 3 ? 'long' : 'short', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true,
          outcome: r > 0 ? '+' + r + 'R' : 'SL', resultR: r, hasReportR: true, price: 100, entry: 100, stop: i % 3 ? 99 : 101 }, h == null ? {} : { fillTs: f, endTs: f + h * 60 }); });
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', mktFilter: '', sigTgt: '', sigNoFee: false, sigCoins: '', sigSec: 'alerts' });
      state.ui.sigDemo = { start: 100, mode: 'fixed', fixed: 1, real: false };
      switchTab('signals'); renderAll(); setSigSec('demo');
    });
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/.test(document.getElementById('sigDemoOut').innerText));
    const f = await page.evaluate(() => ({ avg: btHeld(336), med: btHeld(90), w1: btHeld(222), w2: btHeld(525), t3: btHeld(480), t5: btHeld(Math.round((120 + 60 + 300 + 1440 + 600 + 90) / 6)), t10: btHeld(Math.round((120 + 60 + 300 + 1440 + 600 + 90 + 30) / 7)), d5: fmtDay('2026-10-05'), d15: fmtDay('2026-10-15'), d16: fmtDay('2026-10-16') }));
    const hold = await text('#sigDemoStats [data-demo="hold"]');
    check(hold === 'Avg hold ' + f.avg + ' median ' + f.med + ' · 8 of 9 timed', 'Avg hold card (2685 / 8 = 336m, median 90m): ' + hold);
    check((await text('#sigDemoStats [data-demo="end"]')) === 'Final balance $104.00 from $100.00 · peak $104.00', 'final balance card: ' + (await text('#sigDemoStats [data-demo="end"]')));
    // The chart: round price steps, five dates from the first trade to the last, the drawdown.
    const c = await page.evaluate(() => ({ y: [...document.querySelectorAll('#sigDemoChart .dc-y:not(.dc-y2) span')].map(s => s.textContent), x: [...document.querySelectorAll('#sigDemoChart .dc-x span')].map(s => s.textContent),
      dd: document.querySelector('#sigDemoChart .dc-ddlab').textContent, y2: [...document.querySelectorAll('#sigDemoChart .dc-y2 span')].map(s => s.textContent), start: document.querySelector('#sigDemoChart .dc-startlab').textContent,
      pts: document.querySelector('#sigDemoPlot polyline').getAttribute('points').split(' ').length }));
    check(JSON.stringify(c.y) === '["$100","$101","$102","$103","$104"]' && c.start === 'start $100', 'price axis $100-$104 and the start line: ' + JSON.stringify(c));
    // As they happen (v.221) a point is the day its trade closed: the last, ETH 15 Oct 20:10 held 24h, closed on the 16th.
    check(c.x.length === 4 && c.x[0] === f.d5 && c.x[3] === f.d16 && c.pts === 10, 'dates from the first trade to the last close (a day once), a point per trade and the start: ' + JSON.stringify(c));
    check(c.dd === 'Drawdown from the last high · max -0.98%' && c.y2[1] === '-1.0%', 'drawdown 1 from 102 = -0.98%: ' + JSON.stringify(c));
    await page.$eval('#sigDemoPlot', el => el.scrollIntoView({ block: 'center' }));
    const b = await page.$eval('#sigDemoPlot', el => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    await page.mouse.move(b.x + b.w - 1, b.y + b.h / 2);
    const tipEnd = await text('#sigDemoPlot .dc-tip');
    check(/^#9 · .* ETHUSD Long 4H \+\$2\.00 \+2\.00R Balance \$104\.00 Held 1d 0h$/.test(tipEnd), 'tooltip at the last point is trade 9: ' + tipEnd);
    await page.mouse.move(b.x + b.w / 9 * 2, b.y + b.h / 2);
    check(/^#2 · .* ETHUSD Long 4H -\$1\.00 -1\.00R SL Balance \$101\.00 -0\.98% Held 1h 0m$/.test(await text('#sigDemoPlot .dc-tip')), 'trade 2 with its drawdown: ' + (await text('#sigDemoPlot .dc-tip')));
    await page.mouse.move(b.x + 1, b.y + b.h / 2);
    check((await text('#sigDemoPlot .dc-tip')) === 'Start $100.00', 'left edge is the start: ' + (await text('#sigDemoPlot .dc-tip')));
    await page.mouse.move(b.x + b.w / 2, b.y + b.h + 200);
    check(await page.$eval('#sigDemoPlot .dc-tip', t => t.classList.contains('hidden')), 'tooltip hides when the pointer leaves');
    // Results by day (11 days of alerts), newest first; a day opens its trades.
    const rows = () => page.$$eval('#sigDemoBy tbody tr[data-demorow]', trs => trs.map(tr => tr.innerText.replace('▸', '').replace(/\s+/g, ' ').trim()));
    check(/^Results by day/.test(await text('#sigDemoBy')), 'by day for under two weeks of alerts: ' + (await text('#sigDemoBy')).slice(0, 80));
    let r = await rows();
    check(r.length === 8 && /^Thu,? 15 Oct 1 1 \/ 0 \+\$2\.00 \+1\.96% 1d 0h \$104\.00$/.test(r[0]) && /^Mon,? 5 Oct 2 1 \/ 1 \+\$1\.00 \+1\.00% 1h 30m \$101\.00$/.test(r[7]), '8 days, newest first: ' + r.join(' | '));
    await page.click('#sigDemoBy tr[data-demorow="2026-10-05"]');
    let sub = await page.$$eval('#sigDemoBy .demo-sub .demo-tl', ls => ls.map(l => l.innerText.replace(/\s+/g, ' ').trim()));
    check(sub.length === 2 && /^#2 .*ETHUSD Long 4H -1\.00R SL -\$1\.00 held 1h 0m$/.test(sub[0]) && /^#1 .*BTCUSD Short 4H \+2\.00R \+\$2\.00 held 2h 0m$/.test(sub[1]), '5 Oct opens its 2 trades: ' + sub.join(' | '));
    await page.click('#sigDemoBy tr[data-demorow="2026-10-05"]');
    check(!(await page.$('#sigDemoBy .demo-sub')), 'tapping again closes it');
    // By week and month.
    await page.click('#sigDemoBy button[data-demoby="week"]');
    r = await rows();
    check(r.length === 2 && r[0] === '12–18 Oct 4 2 / 2 +$1.00 +0.97% ' + f.w2 + ' $104.00' && r[1] === '5–11 Oct best 5 3 / 2 +$3.00 +3.00% ' + f.w1 + ' $103.00', 'two weeks: ' + r.join(' | '));
    check(await page.evaluate(() => state.ui.sigDemo.by) === 'week', 'the pick is kept');
    await page.click('#sigDemoBy button[data-demoby="month"]');
    r = await rows();
    check(r.length === 1 && r[0] === 'October 2026 9 5 / 4 +$4.00 +4.00% ' + f.avg + ' $104.00', 'one month: ' + r.join(' | '));
    // By coin: Top 3 / 5 / 10 / 15 / 20 / 30 by market cap against all (lakky, 2026-12-04: "add more like
    // top 10,15,20,30"), and every coin, folded until tapped ("keep it shut and if i want i just click it").
    // Top 10 adds DOGE's -1 (8 trades, 4 won, +3, avg +0.375); Top 15 adds ADA's +1 = all 9; Top 20 / 30
    // add no coin traded here, so they read as All, and their coins are faded.
    await page.click('#sigDemoBy button[data-demoby="coin"]');
    const topRows = () => page.$$eval('#sigDemoTop tbody tr', trs => trs.map(tr => tr.innerText.replace('▸', '').replace(/\s+/g, ' ').trim()));
    let top = await topRows();
    const all9 = ' 9 56% +$4.00 +$0.44 +0.44R ' + f.avg;
    const wantTop = ['Top 3 BTC, ETH, XRP 5 60% +$3.00 +$0.60 +0.60R ' + f.t3, 'Top 5 BTC, ETH, XRP, BNB, SOL 7 57% +$4.00 +$0.57 +0.57R ' + f.t5,
      'Top 10 + TRX, ZEC, HYPE, DOGE, LINK 8 50% +$3.00 +$0.38 +0.38R ' + f.t10, 'Top 15 + XMR, ADA, NEAR, BCH, XLM' + all9, 'Top 20 + LTC, AVAX, SUI, UNI, BTW' + all9,
      'Top 30 + HBAR, 1000SHIB, TAO, QNT, AAVE, 1000PEPE, ENA, ONDO, VVV, ASTER' + all9,
      'Top 50 + DOT, WLFI, PENGU, ETC, WLD, INJ, TRUMP, FIL, APT, ARB, OP, STRK, JUP, LDO, DASH, SEI, VIRTUAL, FARTCOIN, 1000BONK, PUMP' + all9, 'All' + all9];
    check(JSON.stringify(top) === JSON.stringify(wantTop), 'Top 3 / 5 / 10 / 15 / 20 / 30 / All by hand: ' + top.join(' | '));
    const faded = await page.$$eval('#sigDemoTop .demo-coins .text-slate-600', ss => ss.map(s => s.innerText).join(','));
    check(faded === 'TRX,ZEC,HYPE,LINK,XMR,NEAR,BCH,XLM,LTC,AVAX,SUI,UNI,BTW,HBAR,1000SHIB,TAO,QNT,AAVE,1000PEPE,ENA,ONDO,VVV,ASTER,DOT,WLFI,PENGU,ETC,WLD,INJ,TRUMP,FIL,APT,ARB,OP,STRK,JUP,LDO,DASH,SEI,VIRTUAL,FARTCOIN,1000BONK,PUMP', 'coins with no trades here are faded: ' + faded);
    await page.click('#sigDemoTop tr[data-demorow="#top3"]');
    sub = await page.$$eval('#sigDemoTop .demo-sub .demo-tl', ls => ls.map(l => l.innerText.replace(/\s+/g, ' ').trim().split(' ')[0]));
    check(sub.join(',') === '#9,#8,#3,#2,#1', 'Top 3 opens its 5 trades: ' + sub.join(','));
    await page.click('#sigDemoTop tr[data-demorow="#top10"]');
    sub = await page.$$eval('#sigDemoTop tr[data-demorow="#top10"] + .demo-sub .demo-tl', ls => ls.map(l => l.innerText.replace(/\s+/g, ' ').trim().split(' ')[0]));
    check(sub.join(',') === '#9,#8,#6,#5,#4,#3,#2,#1', 'Top 10 opens its 8 trades (all but ADA): ' + sub.join(','));
    // Every coin: shut until tapped, its line says how many coins made and lost money.
    const shut = await page.evaluate(() => ({ table: !!document.getElementById('sigDemoCoins'), btn: document.getElementById('sigDemoCoinsBtn').innerText.replace(/\s+/g, ' ').trim(), exp: document.getElementById('sigDemoCoinsBtn').getAttribute('aria-expanded') }));
    check(!shut.table && shut.btn === '▸ Every coin 7 coins · 5 made money · 2 lost tap to see each coin' && shut.exp === 'false', 'every coin shut by default: ' + JSON.stringify(shut));
    await page.click('#sigDemoCoinsBtn');
    const coins = await page.$$eval('#sigDemoCoins tbody tr[data-demorow]', trs => trs.map(tr => tr.dataset.demorow + ' ' + tr.children[3].innerText.trim()));
    check(coins.join(',') === 'BNB +$2.00,BTC +$1.00,ETH +$1.00,ADA +$1.00,XRP +$1.00,DOGE -$1.00,SOL -$1.00', 'every coin, most money first: ' + coins.join(','));
    await page.click('#sigDemoCoins tr[data-demorow="SOL"]');
    check((await page.$$('#sigDemoCoins .demo-sub .demo-tl')).length === 1, 'a coin opens its trades');
    await page.click('#sigDemoCoinsBtn');
    check(!(await page.$('#sigDemoCoins')) && /tap to see each coin/.test(await page.$eval('#sigDemoCoinsBtn', b => b.innerText)), 'tapping again shuts it');
    // A coin from What to improve opens the list with that coin's trades.
    await page.evaluate(() => demoJump('coin', 'DOGE'));
    check((await page.$$('#sigDemoCoins tr[data-demorow="DOGE"] + .demo-sub .demo-tl')).length === 1, 'a jump to a coin opens Every coin');
    await page.click('#sigDemoCoinsBtn');
    // By most alerts: BTC 2, ETH 2, then one each by name; Top 10 is every coin, so 15 / 20 / 30 are left out.
    top = await page.evaluate(() => { state.ui.sigCoinRank = 'alerts'; demoByDraw(); const r = [...document.querySelectorAll('#sigDemoTop tbody tr')].map(tr => tr.innerText.replace('▸', '').replace(/\s+/g, ' ').trim()); state.ui.sigCoinRank = 'cap'; demoByDraw(); return r; });
    check(top.length === 4 && /^Top 3 BTC, ETH, ADA 5 /.test(top[0]) && /^Top 5 BTC, ETH, ADA, BNB, DOGE 7 /.test(top[1]) && top[2] === 'Top 10 + SOL, XRP' + all9 && top[3] === 'All' + all9,
      'by most alerts, a row the same as the one above is left out: ' + JSON.stringify(top));
    // Wins, losses and streaks, by hand (every trade risks $1, fees as the scanner's, so P&L = R):
    // wins 2+1+2+1+2 = $8 over 5, losses 4 × $1; payoff 1.6 needs 100 / 2.6 = 38% won; fees 9 × 0.0826.
    const keys = await page.$$eval('#sigDemoKeys [data-demo]', cs => cs.map(c => c.dataset.demo + ' ' + c.innerText.replace(/\s+/g, ' ').trim().toLowerCase()));
    const wantK = ['avgw avg win +$1.60 +1.60r · 5 wins', 'avgl avg loss -$1.00 -1.00r · 4 losses', 'payoff payoff 1.60 break-even at 38% won · you 56%', 'exp expectancy +$0.44 +0.44r a trade',
      'pf profit factor 2.00 won $8.00 ÷ lost $4.00', 'wstreak win streak 1 won +$2.00 · ' + f.d5.toLowerCase(), 'lstreak losing streak 1 lost -$1.00 (-0.98%) · ' + f.d5.toLowerCase(), 'fees fees $0.74 9% of what winners made'];
    check(JSON.stringify(keys) === JSON.stringify(wantK), 'wins, losses and streaks by hand: ' + JSON.stringify(keys));
    // What to improve: groups of 3+; Short = Resistance TL here, so it shows once, by its level / type name.
    const tips = await page.evaluate(() => ({ bad: document.getElementById('sigDemoBad').innerText.replace(/\s+/g, ' ').trim(), good: [...document.querySelectorAll('#sigDemoGood .demo-tip')].map(b => b.innerText.replace(/\s+/g, ' ').trim()) }));
    check(tips.bad === 'Costing you No group of 3+ trades lost money.' && JSON.stringify(tips.good) === JSON.stringify(['Level / type Support TL +$2.00 6 trades · 50% won · avg +0.33R', 'Level / type Resistance TL +$2.00 3 trades · 67% won · avg +0.67R']),
      'what to improve, no group twice: ' + JSON.stringify(tips));
    await page.click('#sigDemoGood .demo-tip[data-tipk="Support TL"]');
    const jump = await page.evaluate(() => ({ by: state.ui.sigDemo.by, open: [...document.querySelectorAll('#sigDemoGroups .demo-sub .demo-tl')].length, head: document.querySelector('#sigDemoBy').innerText.slice(0, 30) }));
    check(jump.by === 'setup' && jump.open === 6 && /^Results by level \/ type/i.test(jump.head), 'a tip opens its group under Results by: ' + JSON.stringify(jump));
    // The other splits: exit, weekday (Mon first), stop size and time held in their own order.
    const split = async k => { await page.click('#sigDemoBy button[data-demoby="' + k + '"]'); return page.$$eval('#sigDemoGroups tbody tr[data-demorow]', trs => trs.map(tr => tr.dataset.demorow + ' ' + tr.children[1].innerText.trim() + ' ' + tr.children[3].innerText.trim()).join(', ')); };
    check(await split('exit') === '+2R 3 +$6.00, +1R 2 +$2.00, SL 4 -$4.00', 'by exit: ' + await split('exit'));
    check(await split('dow') === 'Mon 3 +$0.00, Tue 2 +$2.00, Wed 2 -$2.00, Thu 2 +$4.00', 'by weekday: ' + await split('dow'));
    check(await split('stop') === '1 - 2% 9 +$4.00', 'by stop size: ' + await split('stop'));
    check(await split('hold') === 'under 1h 2 +$0.00, 1 - 4h 3 +$0.00, 4 - 12h 2 +$3.00, 1 - 3 days 1 +$2.00, Not timed 1 -$1.00', 'by time held: ' + await split('hold'));
    // Trades: folded until opened, with Won / Lost filters.
    await page.click('#sigDemoBy button[data-demoby="coin"]');
    const fold = await page.evaluate(() => ({ table: !!document.getElementById('sigDemoTrades'), btn: document.getElementById('sigDemoTradesBtn').innerText.replace(/\s+/g, ' ').trim() }));
    check(!fold.table && /^▸ Trades 9 placed · 5 won · 4 lost tap to see every trade$/i.test(fold.btn), 'trades folded by default: ' + JSON.stringify(fold));
    await page.click('#sigDemoTradesBtn');
    const trRows = () => page.$$eval('#sigDemoTrades tbody tr', trs => trs.map(tr => tr.children[0].innerText.trim() + ' ' + tr.children[9].innerText.trim()).join(','));
    check(await trRows() === '9 +$2.00,8 -$1.00,7 +$1.00,6 -$1.00,5 +$2.00,4 -$1.00,3 +$1.00,2 -$1.00,1 +$2.00' && !(await page.$('#sigDemoTrF button[data-demotf="skip"]')), 'opened: all 9, newest first, no Skipped chip: ' + await trRows());
    await page.click('#sigDemoTrF button[data-demotf="lost"]');
    check(await trRows() === '8 -$1.00,6 -$1.00,4 -$1.00,2 -$1.00', 'Lost: the 4 losses: ' + await trRows());
    await page.click('#sigDemoTrF button[data-demotf="won"]');
    check(await trRows() === '9 +$2.00,7 +$1.00,5 +$2.00,3 +$1.00,1 +$2.00', 'Won: the 5 wins: ' + await trRows());
    await page.click('#sigDemoTrF button[data-demotf="all"]');
    await page.click('#sigDemoTradesBtn');
    check(!(await page.$('#sigDemoTrades')), 'tapping Trades again folds it');
    // Phone: no sideways scroll, and an open row's trades stay on screen.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#sigDemoBy button[data-demoby="day"]');
    await page.click('#sigDemoBy tr[data-demorow="2026-10-05"]');
    const ph = await page.evaluate(() => { const box = document.querySelector('#sigDemoPeriods').parentElement.getBoundingClientRect();
      return { sw: document.documentElement.scrollWidth, over: [...document.querySelectorAll('#sigDemoBy .demo-tl > span')].filter(s => s.getBoundingClientRect().right > box.right + 1).length, tbl: document.querySelector('#sigDemoPeriods').scrollWidth - box.width }; });
    check(ph.sw <= 390 && ph.over === 0 && ph.tbl <= 1, 'phone: no sideways scroll, trades and table fit: ' + JSON.stringify(ph));
    await page.setViewportSize({ width: 1180, height: 820 });

    // ---- Exit at: hold times from the candles; old walks read again only while this is open ----
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: 'SL', resultR: -1, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('a', 'A', 'long', 100, 99), sg('b', 'B', 'short', 200, 202)];
      Object.assign(state.ui, { sigTgt: '1R', sigHold: '20', sigSec: 'edge' }); delete state.ui.sigDemo.by; save(); renderAll();
    });
    await page.waitForFunction(() => /2 of 2 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText) && !tgtBusy, null, { timeout: 10000 });
    await page.evaluate(() => setSigSec('demo'));
    await page.waitForFunction(() => /Avg hold/.test((document.querySelector('#sigDemoStats [data-demo="hold"]') || {}).innerText || ''));
    const ex = await page.evaluate(() => ({ holds: demoRows.map(x => x.hold), card: document.querySelector('#sigDemoStats [data-demo="hold"]').innerText.replace(/\s+/g, ' '), want: 'Avg hold ' + btHeld(Math.round((15 + 4800) / 2)) }));
    check(JSON.stringify(ex.holds) === '[15,4800]' && ex.card.startsWith(ex.want), 'Exit at 1R: A 15m, B on time after 4800m: ' + JSON.stringify(ex));
    // A walk kept before times (no ft): not read again on another section, read once here.
    const n0 = calls;
    await page.evaluate(() => { Object.values(tgtCache()).forEach(w => { delete w.ft; delete w.te; delete w.pt; delete w.tta; delete w.tts; delete w.ps; }); Object.keys(tgtTried).forEach(k => delete tgtTried[k]); Object.keys(tgtChunks).forEach(k => delete tgtChunks[k]); tgtIdx = Promise.resolve({}); setSigSec('edge'); renderAll(); });
    await page.waitForTimeout(400);
    check(calls === n0, 'no re-read outside the Demo account: ' + (calls - n0));
    await page.evaluate(() => { setSigSec('demo'); });
    await page.waitForFunction(n => !tgtBusy && Object.values(tgtCache()).every(w => w.ft != null && w.ps), n0, { timeout: 10000 }).catch(() => {});
    check(calls === n0 + 2 && await page.evaluate(() => JSON.stringify(demoRows.map(x => x.hold))) === '[15,4800]', 'each old walk read once for its times: ' + (calls - n0));
    // Read again with the candles gone: the old walk is kept, not lost.
    gone = true;
    await page.evaluate(() => { Object.values(tgtCache()).forEach(w => { delete w.ft; }); Object.keys(tgtTried).forEach(k => delete tgtTried[k]); Object.keys(tgtChunks).forEach(k => delete tgtChunks[k]); tgtIdx = Promise.resolve({}); renderAll(); });
    await page.waitForFunction(n => !tgtBusy, null, { timeout: 10000 });
    await page.waitForTimeout(300);
    const kept = await page.evaluate(() => Object.values(tgtCache()).map(w => Array.isArray(w.p)));
    check(calls >= n0 + 4 && JSON.stringify(kept) === '[true,true]', 'candles gone on a re-read: the old walks stay: ' + JSON.stringify(kept) + ' calls ' + (calls - n0));
    // A "no fill" from the scanner that the walk fills later: Edge & breakdowns still draws, and
    // the Scanner row leaves it out (lakky, 2026-11-08: the whole section came up empty).
    gone = false;
    const edge = await page.evaluate(() => {
      Object.keys(tgtChunks).forEach(k => delete tgtChunks[k]); // the empty blocks read while the candles were gone
      state.signals.push(Object.assign({}, state.signals[0], { id: 'c', key: 'kc', filled: false, outcome: 'no fill', resultR: null }));
      try { setSigSec('edge'); renderAll(); return 'ok'; } catch (e) { return 'threw ' + e.message; }
    });
    await page.waitForFunction(() => !tgtBusy && /3 of 3 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText), null, { timeout: 10000 }).catch(() => {});
    const cmp = await page.evaluate(() => ({ rows: [...document.querySelectorAll('#sigTgtCmp > div > table tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ').trim()), note: document.getElementById('sigTgtCmp').innerText.replace(/\s+/g, ' '), out: document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' ') }));
    check(edge === 'ok' && /^Scanner 2 /.test(cmp.rows[0]) && /^1R 3 /.test(cmp.rows[1]) && cmp.note.includes('except 1 the scanner had as no fill that filled later within 20 candles') && /Target/.test(cmp.out),
      'scanner no fill, walk filled: Edge draws, Scanner row 2, targets 3: ' + edge + ' ' + JSON.stringify(cmp).slice(0, 600));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals demo account: graph, results by day / week / coin, hold times');
  errs.forEach(e => { console.log('     ' + e); failures.push('demo deep data: ' + e); });
}

// Real orders in the Demo account (lakky, 2026-11-07: "is it possible to have my desire sl
// ... make it practical ... different and random sl ... check is it showing correct").
// Part 1, by hand on Delta's own contract sizes (7 Nov 2026): $100 risking 2% a trade.
//  1 BTC  long  75000 / 72000 (4%):  wants a $50 position, 1 contract is $75 -> skipped
//  2 ETH  long  2240 / 2228.8 (0.5%): $400 wanted, 17 x $22.40 = $380.80, risk $1.904, +2R
//  3 DOGE short stop 0.07% -> under the 0.1% min, skipped
//  4 VELVET long 0.05 / 0.0498 (0.4%): its tick 0.0001 is 0.2%, so 3 ticks = 0.6% -> skipped
//  5 RLC  long 0.12% stop: $1,730 wanted, RLC max 10x = $1,038.08, 241 x $4.30 = $1,036.30, -1.5R
//  6 MAGIC is not on Delta -> skipped
//  7 MRVL (Delta's MRVLBUSD) 140 / 137.2: 7 x $14 = $98, risk $1.96, +1R
//  8 SOL  short 90 / 91.8: 1 x $90, risk $1.80, -1R
// Part 2: 400 random alerts on random Delta coins, prices and stops from 0.01% to 40%, at
// random balances, risks, caps and settings, each checked against a sizing worked out here.
async function demoRealRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  // Delta's product list, served from here: 25 coins, BTC's contract made 0.01 to see the live list win.
  const live = { success: true, result: Array.from({ length: 25 }, (_, i) => ({ symbol: i ? 'FAKE' + i + 'USD' : 'BTCUSD', contract_type: 'perpetual_futures', state: 'live', contract_value: i ? '1' : '0.01', tick_size: '0.5', initial_margin: '0.5', short_description: 'x' })) };
  let liveOn = false, liveCalls = 0;
  await ctx.route(url => !url.href.startsWith(base), r => {
    if (liveOn && /\/v2\/products\?/.test(r.request().url())) { liveCalls++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(live) }); }
    return r.abort();
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const text = () => page.evaluate(() => document.getElementById('sigDemo').innerText.replace(/\s+/g, ' '));
  const usd = v => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // symbol, side, entry, stop, scanner R (after its 0.0826% fee, which Delta's default fee equals)
  const A = [['BTCUSD', 'long', 75000, 72000, -1], ['ETHUSD', 'long', 2240, 2228.8, 2], ['DOGEUSD', 'short', 0.0718, 0.07185, 2], ['VELVETUSD', 'long', 0.05, 0.0498, -1],
    ['RLCUSD', 'long', 0.43, 0.43 * (1 - 0.0012), -1.5], ['MAGICUSD', 'long', 0.1, 0.098, 1], ['MRVL', 'long', 140, 137.2, 1], ['SOLUSD', 'short', 90, 91.8, -1]];
  try {
    await page.goto(base, { waitUntil: 'load' });
    // The alerts and price data load from IndexedDB after the page: let them land first.
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    await page.evaluate(A => {
      state.signals = A.map((a, i) => ({ id: 'rl' + i, key: 'r' + i, kind: 'trendline', date: '2026-10-0' + (i + 1), time: '10:00', symbol: a[0], side: a[1], score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: a[4] > 0 ? '+' + a[4] + 'R' : 'SL', resultR: a[4], hasReportR: true, price: a[2], entry: a[2], stop: a[3] }));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', mktFilter: '', sigTgt: '', sigNoFee: false, sigSec: 'demo' });
      state.ui.sigDemo = { start: 100, mode: 'pct', pct: 2 };
      demoTrOpen = true; demoHow.real = true;
      switchTab('signals'); renderAll();
    }, A);
    let t = await text();
    // 100 -> +3.808 -> -1.86534 -> +1.96 -> -1.80 = 102.10266
    check(t.includes('Real orders on · Delta 4 of 8 placed') && t.includes('Whole contracts, rounded down') && t.includes('Skipped 4: 1 smaller than 1 contract · 1 stop under 0.1% · 1 stop within 3 ticks · 1 not on Delta') && t.includes('(1 sized down to the coin\'s max leverage)'), 'real orders note: ' + t.slice(0, 1600));
    check(t.includes('Final balance $102.10') && t.includes('Trades 4 +4 skipped'), 'real orders by hand → $102.10: ' + t.slice(0, 1800));
    // v.229: the Skipped line names every reason, so its counts add up to the total (no free margin was left out before).
    const skipSum = await page.evaluate(() => { const l = [...document.querySelectorAll('#sigDemoRealLine .dn-line')].map(d => d.innerText).find(x => /^Skipped/.test(x)) || '', m = l.match(/^Skipped ([\d,]+): (.*)$/);
      return m ? [+m[1].replace(/,/g, ''), m[2].split(' · ').reduce((a, x) => a + +x.match(/^[\d,]+/)[0].replace(/,/g, ''), 0)] : null; });
    check(skipSum && skipSum[0] === 4 && skipSum[1] === 4, 'skipped reasons add up to the total: ' + JSON.stringify(skipSum));
    // The "= Real orders" row is the Final balance card.
    const eq = await page.evaluate(() => [document.querySelector('#sigDemoWhy .dn-sum').innerText.split(' ')[0], document.querySelector('#sigDemoStats [data-demo="end"] .mono-num').innerText]);
    check(eq[0] === eq[1] && eq[0] === '$102.10', '= Real orders matches Final balance: ' + JSON.stringify(eq));
    // innerText needs the table laid out (hidden, its cells run together): wait for it to show.
    await page.waitForFunction(() => { const t = document.getElementById('sigDemoTrades'); return t && t.offsetParent !== null; }, null, { timeout: 5000 }).catch(() => {});
    const rows = await page.$$eval('#sigDemoTrades tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    const want = [
      /^8 2026-10-08 10:00 SOLUSD Short 4H 2\.00% -1\.00R SL \$1\.80 \$90\.00 · 0\.9x 1 SOL /,
      /^7 2026-10-07 10:00 MRVL Long 4H 2\.00% \+1\.00R \+1R \$1\.96 \$98\.00 · 1\.0x 0\.7 MRVLB /,
      /^6 2026-10-06 10:00 MAGICUSD Long 4H 2\.00% \+1\.00R Skipped: MAGICUSD is not on Delta$/,
      /^5 2026-10-05 10:00 RLCUSD Long 4H 0\.12% -1\.50R SL \$1\.24 \$1,036\.30 · 10\.0x max 2410 RLC /,
      /^4 2026-10-04 10:00 VELVETUSD Long 4H 0\.40% -1\.00R Skipped: stop 0\.400% is within 3 ticks \(1 tick = 0\.2000%\)$/,
      /^3 2026-10-03 10:00 DOGEUSD Short 4H 0\.07% \+2\.00R Skipped: stop 0\.070% is under the 0\.1% min$/,
      /^2 2026-10-02 10:00 ETHUSD Long 4H 0\.50% \+2\.00R \+2R \$1\.90 \$380\.80 · 3\.8x 0\.17 ETH /,
      /^1 2026-10-01 10:00 BTCUSD Long 4H 4\.00% -1\.00R Skipped: 1 contract \(0\.001 BTC\) = \$75\.00 risks \$3\.00 at this stop, more than the \$2\.00 planned$/];
    want.forEach((re, i) => check(re.test(rows[i] || ''), 'trade row ' + (8 - i) + ' ' + re + ': ' + rows[i]));
    // What to improve: the 4 skipped would have made -1 +2 -1 +1 = +1R, 2 of them won, by reason.
    const skips = await page.$eval('#sigDemoSkips', el => [el.innerText.replace(/\s+/g, ' ').trim(), [...el.querySelectorAll('.demo-chip')].map(c => c.textContent)]).catch(() => null);
    check(skips && skips[0].startsWith('Skipped 4 would have made +1.00R (2 of 4 won)')
      && JSON.stringify(skips[1]) === JSON.stringify(['1 smaller than 1 contract · -1.00R', '1 stop under 0.1% · +2.00R', '1 stop within 3 ticks · -1.00R', '1 not on Delta · +1.00R']), 'skipped alerts summed by reason: ' + JSON.stringify(skips));
    // The list's Skipped filter shows only those four.
    await page.click('#sigDemoTrF button[data-demotf="skip"]');
    check(JSON.stringify(await page.$$eval('#sigDemoTrades tbody tr', trs => trs.map(tr => tr.dataset.skip))) === '["venue","ticks","tight","lot"]', 'Skipped filter: the 4 skipped');
    await page.click('#sigDemoTrF button[data-demotf="all"]');
    // Take 1 contract instead: BTC goes in at $75 (risk $3, -1R), the rest re-size from there.
    // 100 -3 = 97; ETH 17 x 22.4, +3.808 = 100.808; RLC 234 x 4.3 = 1006.2, -1.81116 = 98.99684;
    // MRVL 7 x 14, +1.96 = 100.95684; SOL 1 x 90, -1.80 = 99.15684.
    await page.click('#sigDemo button[data-lot1="one"]');
    t = await text();
    check(t.includes('Final balance $99.16') && t.includes('5 of 8 placed') && t.includes('1 taken at 1 contract (more than planned, never over 2× the plan) up to 3.0% of balance') && t.includes('Too small for 1 contract: taken at 1 contract if it risks up to 2× the plan'), 'take 1 contract → $99.16: ' + t.slice(0, 1800));
    check(/^1 2026-10-01 10:00 BTCUSD Long 4H 4\.00% -1\.00R SL \$3\.00 \$75\.00 · 0\.8x 0\.001 BTC min /.test(await page.$eval('#sigDemoTrades tbody tr:last-child', tr => tr.innerText.replace(/\s+/g, ' ').trim())), 'BTC at 1 contract');
    // Limit 1.5× still takes BTC ($3 = 1.5 × $2); 1.5× is the edge, so a smaller plan skips it.
    await page.selectOption('#sigDemoLot1Cap', '1.5');
    check((await text()).includes('Final balance $99.16'), '1.5× limit still takes BTC at exactly 1.5×');
    // 1% of $100 = $1 planned: 1 BTC contract risks $3 = 3× and 1 SOL contract $1.80 = 1.8× → both over 1.5×, skipped.
    await page.evaluate(() => demoSet('pct', '1'));
    t = await text();
    const btc1 = await page.$eval('#sigDemoTrades tbody tr:last-child', tr => tr.innerText.replace(/\s+/g, ' ').trim());
    check(t.includes('2 where 1 contract risks over 1.5× the plan') && /Skipped: 1 contract \(0\.001 BTC\) = \$75\.00 risks \$3\.00 at this stop, more than 1\.5× the \$1\.00 planned$/.test(btc1)
      && await page.$eval('#sigDemoTrades tbody tr:last-child', tr => tr.dataset.skip) === 'big', 'over the 1.5× limit → skipped: ' + btc1 + ' | ' + t.slice(0, 900));
    await page.selectOption('#sigDemoLot1Cap', '0');
    check((await text()).includes('2 taken at 1 contract') && !(await text()).includes('never over'), '"whatever it risks" takes BTC at 3× and SOL at 1.8×');
    await page.evaluate(() => demoSet('pct', '2'));
    // Always 1 contract (test): every placed trade is exactly 1 contract, whatever the risk.
    // BTC 1 x 75 = $75, -1R at 4% = -3 → 97; ETH 1 x 22.4 at 0.5% = $0.112 x 2 = +0.224;
    // RLC 1 x 4.3 at 0.12% x -1.5; MRVL 1 x 14 at 2% x +1; SOL 1 x 90 at 2% x -1 = 95.70.
    await page.click('#sigDemo button[data-lot1="always"]');
    t = await text();
    // (the scanner R is after Delta's default fee, so each trade nets risk × R)
    let b1 = 100;
    [[75, 4, -1], [22.4, 0.5, 2], [4.3, 0.12, -1.5], [14, 2, 1], [90, 2, -1]].forEach(([p, sl, r]) => { b1 += p * sl / 100 * r; });
    check(t.includes('Test: every trade is 1 contract (whatever it risks)') && t.includes('5 of 8 placed') && t.includes('Final balance ' + usd(b1)) && (await page.getAttribute('#sigDemoStats [data-demo="end"]', 'title')) === 'Risk 1 contract a trade (test)' && !t.includes('Same alerts, other risk sizes'), 'always 1 contract → ' + usd(b1) + ': ' + t.slice(0, 1600));
    const units = await page.$$eval('#sigDemoTrades tbody tr:not([data-skip])', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    check(units.length === 5 && /0\.001 BTC min/.test(units[4]) && /0\.01 ETH min/.test(units[3]) && /1 SOL min/.test(units[0]), 'always: 1 contract each: ' + units.join(' | '));
    await page.click('#sigDemo button[data-lot1="skip"]');
    check((await text()).includes('as many contracts as the risk allows, never more risk than planned') && !(await page.$('#sigDemoLot1Cap')), 'Max within risk says so, no limit box');
    // Min stop 0: DOGE is placed (0.07% stop, $2 / 0.0007 = $2,872 needs 28x of 100x, 400 x $7.18).
    await page.fill('#sigDemoMinStop', '0');
    t = await text();
    check(t.includes('5 of 8 placed') && !t.includes('stop under'), 'min stop 0 places DOGE: ' + t.slice(0, 1400));
    for (const v of ['-1', '11', '']) { await page.fill('#sigDemoMinStop', v); check((await text()).includes('Enter the min stop'), 'min stop "' + v + '" says what is wrong'); }
    await page.fill('#sigDemoMinStop', '0.1');
    // Real orders off: every alert at its exact size, 2% each, compounding.
    let b = 100; A.forEach(a => { b += b * 0.02 * a[4]; });
    check(t.includes('Any size, every alert ' + usd(b)) || (await text()).includes('Any size, every alert ' + usd(b)), 'real orders note gives the any-size result ' + usd(b));
    await page.click('#sigDemo button[data-real="0"]');
    t = await text();
    check(t.includes('Final balance ' + usd(b)) && t.includes('Real orders off') && t.includes('As real Delta orders (4 of 8 placed) $102.10'), 'off → ' + usd(b) + ': ' + t.slice(0, 1400));
    await page.click('#sigDemo button:has-text("Use real orders")');
    check((await text()).includes('Final balance $102.10'), 'Use real orders turns them back on');
    // CoinDCX: its own minimum orders (BTC 0.001 and $60, ETH $24, SOL 0.01), no MRVL or VELVET.
    await page.click('#sigDemo button[data-broker="coindcx"]');
    t = await text();
    check(t.includes('Real orders on · CoinDCX') && t.includes('Whole min orders, rounded down') && t.includes('not on CoinDCX'), 'CoinDCX specs: ' + t.slice(0, 1400));
    await page.click('#sigDemo button[data-broker="delta"]');
    // Rupees: Delta India's ₹85 a dollar, so 1 BTC contract = ₹6,375; ₹10,000 at 2% wants ₹5,000.
    await page.evaluate(() => { demoSet('cur', 'INR'); demoSet('start', '10000'); });
    const rb = await page.$eval('#sigDemoTrades tbody tr:last-child', tr => tr.innerText.replace(/\s+/g, ' ').trim());
    check(/1 contract \(0\.001 BTC\) = ₹6,375\.00 risks ₹255\.00 at this stop, more than the ₹200\.00 planned/.test(rb), 'rupees use ₹85 a dollar: ' + rb);
    await page.evaluate(() => { demoSet('cur', 'USD'); demoSet('start', '100'); });
    // Delta's live list wins over the saved one: BTC at 0.01 a contract ($750) and FAKE coins.
    liveOn = true;
    await page.evaluate(() => { demoLiveAt = 0; renderSigDemoNow(); });
    await page.waitForFunction(() => !!demoLive, null, { timeout: 5000 });
    t = await text();
    check(liveCalls === 1 && t.includes('read live from Delta') && t.includes('0 of 8 placed') && t.includes('None of these 8 alerts'), 'live specs: only BTC + 24 fake coins listed, so nothing places: calls ' + liveCalls + ' ' + t.slice(0, 900));
    await page.evaluate(() => { demoLive = null; demoLiveAt = Date.now(); renderSigDemoNow(); });
    // Part 2: random alerts, checked trade by trade against sizing worked out here.
    const res = await page.evaluate(() => {
      let seed = 20261107; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const syms = Object.keys(DEMO_DELTA), runs = [];
      for (let k = 0; k < 40; k++) {
        const cfg = Object.assign(demoCfg(), { start: [100, 1000, 25000][k % 3], mode: k % 5 ? 'pct' : 'fixed', pct: [0.5, 1, 2, 5][k % 4], fixed: [1, 10, 50][k % 3], lev: [0, 5, 20][k % 3], lot1: ['skip', 'one', 'always', 'one'][k % 4], lot1Cap: [0, 1.5, 2, 3, 5][k % 5], minStop: [0, 0.1, 0.3][k % 3], real: true, broker: 'delta' });
        const rows = Array.from({ length: 10 }, () => {
          const sym = syms[Math.floor(rnd() * syms.length)], entry = Math.pow(10, rnd() * 8 - 3), slp = Math.pow(10, rnd() * 3.6 - 2), side = rnd() < 0.5 ? 'long' : 'short';
          const sig = { symbol: sym, side, entry, stop: side === 'long' ? entry * (1 - slp / 100) : entry * (1 + slp / 100), market: 'CRYPTO' };
          return { sig, r: [-1.3, -1, 1, 2, 0.4][Math.floor(rnd() * 5)], slp: slPct(sig), fee: 0.0826 / slPct(sig), spec: demoSpec(sig, cfg) };
        });
        runs.push({ cfg, rows: rows.map(x => ({ sym: x.sig.symbol, entry: x.sig.entry, r: x.r, slp: x.slp, fee: x.fee, spec: x.spec })), out: demoRun(rows, cfg) });
      }
      return { runs, specs: DEMO_DELTA };
    });
    let n = 0, placed = 0, skipped = 0;
    res.runs.forEach((run, k) => {
      const cfg = run.cfg, o = run.out;
      let bal = cfg.start, ti = 0, si = 0;
      for (let i = 0; i < run.rows.length; i++) {
        const x = run.rows[i], d = res.specs[x.sym], step = d[0] * x.entry, tickPct = d[1] / x.entry * 100;
        n++;
        // the spec itself
        check(Math.abs(x.spec.step - step) <= 1e-9 * step && x.spec.maxLev === d[2] && Math.abs(x.spec.tickPct - tickPct) <= 1e-9 * tickPct, 'spec ' + x.sym + ' ' + JSON.stringify(x.spec));
        const plan = cfg.mode === 'fixed' ? Math.min(cfg.fixed, bal) : bal * cfg.pct / 100;
        const why = x.slp < cfg.minStop ? 'tight' : x.slp < 3 * tickPct ? 'ticks' : '';
        const lim = bal * Math.min(d[2], cfg.lev || Infinity);
        let lots = Math.floor(Math.min(plan / (x.slp / 100), lim) / step + 1e-9), one = false;
        let big = false;
        if (!why && cfg.lot1 === 'always') { lots = step <= lim * (1 + 1e-9) ? 1 : 0; one = lots === 1; }
        else if (!why && lots < 1 && cfg.lot1 === 'one' && step <= lim * (1 + 1e-9)) {
          // 1 contract only while it risks at most lot1Cap x the plan (0 = any)
          if (!cfg.lot1Cap || step * x.slp / 100 <= plan * cfg.lot1Cap * (1 + 1e-9)) { lots = 1; one = true; } else big = true;
        }
        if (why || lots < 1) {
          const sk = o.skips[si++], w = why || (big ? 'big' : 'lot');
          check(sk && sk.i === i && sk.why === w, 'run ' + k + ' alert ' + i + ' should skip (' + w + '): ' + JSON.stringify(sk));
          skipped++; continue;
        }
        const tr = o.trades[ti++];
        if (!tr) { errs.push('run ' + k + ' alert ' + i + ' missing'); break; }
        const pos = lots * step, risk = pos * x.slp / 100, fee = pos * 0.0826 / 100;
        let pnl = risk * x.r - fee; if (bal + pnl < 0) pnl = -bal;
        bal += pnl; placed++;
        check(tr.i === i && Math.abs(tr.units - lots * d[0]) <= 1e-9 * lots * d[0] && Math.abs(tr.risk - risk) <= 1e-9 * risk && Math.abs(tr.fee - fee) <= 1e-9 * fee && Math.abs(tr.bal - bal) <= 1e-9 * Math.max(1, bal) && tr.one === one,
          'run ' + k + ' alert ' + i + ' ' + x.sym + ': ' + lots + ' contracts, risk ' + risk + ', balance ' + bal + ' vs ' + JSON.stringify({ units: tr.units, risk: tr.risk, bal: tr.bal, one: tr.one }));
        // never more risk than planned unless one contract was asked for; never past the leverage
        check(one || tr.risk <= plan * (1 + 1e-9), 'run ' + k + ' alert ' + i + ' risks more than planned');
        check(cfg.lot1 !== 'one' || !cfg.lot1Cap || tr.risk <= plan * cfg.lot1Cap * (1 + 1e-9), 'run ' + k + ' alert ' + i + ' risks over the ' + cfg.lot1Cap + 'x limit');
        check(tr.pos <= lim * (1 + 1e-9), 'run ' + k + ' alert ' + i + ' over its max leverage');
        if (bal <= cfg.start * 1e-6) break;
      }
      check(Math.abs(o.end - bal) <= 1e-9 * Math.max(1, bal), 'run ' + k + ' ends at ' + bal + ', the app says ' + o.end);
    });
    check(n === 400 && placed > 80 && skipped > 80, 'random audit covered placed and skipped trades: ' + n + ' alerts, ' + placed + ' placed, ' + skipped + ' skipped');
    console.log('     random audit: ' + n + ' alerts, ' + placed + ' placed, ' + skipped + ' skipped, all sized as worked out here');
    // Phone: no sideways scroll on the page.
    await page.setViewportSize({ width: 390, height: 844 });
    check(await page.evaluate(() => document.documentElement.scrollWidth) <= 390, 'phone width scrolls sideways');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals demo account: real orders (contracts, max leverage, min stop) by hand and 400 random alerts');
  errs.forEach(e => { console.log('     ' + e); failures.push('demo real orders: ' + e); });
}

// Trades take their alert's stop, setup and fib level; the review queue; empty
// books off the bar; old deletion markers dropped; setup picked in the inspector.
async function cleanupRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => {
      // The trading day (05:30 cut-off), so the AI review's period holds these trades at any hour.
      const d = todayDay(), out = {};
      state.playbook = [{ id: 'pbf', name: 'FIB', rules: ['L1', 'L2', 'L3', 'L4'] }];
      // Fib from 110 (top) entering at L3 = 100: L1 103.8, L2 101.8, L3 100, L4 98.
      const fib = { id: 'sgf', kind: 'fib', key: 'fib|XFIB|4h|1|2|110|2', date: d, time: '09:50', symbol: 'XFIB', side: 'long', entry: 100, stop: 97, filled: true, scoredDaily: true };
      const zone = { id: 'sgz', date: d, time: '09:55', symbol: 'YZON', side: 'short', zoneLow: 50, zoneHigh: 51, stop: 52, filled: true };
      const tr = (id, sym, dir, entry, exit, extra) => Object.assign({ id, accountId: 'acc_cry', date: d, time: '10:00', symbol: sym, direction: dir, entry, exit, qty: 1, fees: 0, stop: 0, setup: '', rules: [], notes: '' }, extra || {});
      state.signals = [fib, zone];
      state.trades = state.trades.concat([tr('tf1', 'XFIBUSD', 'long', 98.1, 99), tr('tz1', 'YZONUSD', 'short', 50.5, 50, { setup: 'Breakout', stop: 51.5 }), tr('tq2', 'QQQUSD', 'long', 10, 9)]);
      save(); renderAll();
      const f = state.trades.find(t => t.id === 'tf1'), z = state.trades.find(t => t.id === 'tz1');
      out.fib = { stop: f.stop, src: f.stopSrc, setup: f.setup, auto: f.setupAuto, pr: f.playRules, r: +derive(f).r.toFixed(4) };
      out.zone = { stop: z.stop, src: z.stopSrc || null, setup: z.setup };
      // The hand Review tab is gone (v.230): AI review lists the period's trades with Gemini's mark, and its
      // tab counts the ones not marked yet. Two marks take two off.
      localStorage.removeItem('tapeAndTarget.aiMarks'); aiMarksMemo = null; state.ui.aiPeriod = '7d'; state.ui.aiMarkF = ''; state.ui.aiTrAll = true;
      const ids = () => aiUnmarked().map(t => t.id);
      out.q0 = ['tf1', 'tz1', 'tq2'].filter(id => ids().includes(id));
      out.label = anSecList().find(x => x.k === 'ai').label;
      out.noReview = !anSecList().some(x => x.k === 'review') && typeof reviewQueue === 'undefined' && !document.getElementById('reviewQueuePanel');
      const n0 = aiUnmarked().length;
      out.took = aiTakeMarks([{ n: 1, m: 'right', ok: 'Break entry at plan', bad: '' }, { n: 2, m: 'wrong', ok: '', bad: 'Late fill <i>0.4%</i> past the alert' }, { n: 9, m: 'mixed', ok: 'x', bad: '' }], ['tf1', 'tq2'], new Date().toISOString());
      out.q1 = ['tf1', 'tz1', 'tq2'].filter(id => ids().includes(id));
      out.n1 = n0 - aiUnmarked().length;
      out.label1 = anSecList().find(x => x.k === 'ai').label;
      // An old device still on "review" opens AI review.
      state.ui.anSec = 'review'; switchTab('analysis'); renderAll();
      out.panel = document.getElementById('aiTrades').innerText.replace(/\s+/g, ' ');
      out.rowMarks = ['tf1', 'tz1', 'tq2'].map(id => (document.querySelector('#aiTrades [data-aitrade="' + id + '"]') || { dataset: {} }).dataset.mark);
      out.escaped = !document.querySelector('#aiTrades i') && document.getElementById('aiTrades').innerText.includes('<i>0.4%</i>');
      document.querySelector('#aiMarkBar [data-aimark="wrong"]').click();
      out.wrongOnly = [...document.querySelectorAll('#aiTrades [data-aitrade]')].map(el => el.dataset.aitrade);
      state.ui.aiMarkF = 'bogus'; renderAiTrades();
      out.bogus = document.querySelectorAll('#aiTrades [data-aitrade]').length;
      state.ui.aiMarkF = '';
      out.week = document.getElementById('weeklyReview').textContent.replace(/\s+/g, ' ');
      out.shown = [...document.querySelectorAll('[data-ansec]')].filter(el => !el.classList.contains('hidden')).map(el => el.getAttribute('data-ansec'));
      out.sec = state.ui.anSec;
      openInspector(allTrades().find(t => t.id === 'tq2'));
      out.insp = document.getElementById('inspAi').classList.contains('hidden') ? null : document.getElementById('inspAi').innerText.replace(/\s+/g, ' ');
      openInspector(allTrades().find(t => t.id === 'tz1'));
      out.inspNone = document.getElementById('inspAi').classList.contains('hidden');
      // Inspector: setup chips and the FIB checklist with L4 ticked.
      openInspector(allTrades().find(t => t.id === 'tf1'));
      out.chips = [...document.querySelectorAll('#inspChecklist [data-setup]')].map(b => b.textContent);
      out.rows = [...document.querySelectorAll('#inspChecklist button:not([data-setup]):not([data-inspby])')].map(b => b.innerText.replace(/\s+/g, ' '));
      out.rTxt = document.getElementById('inspR').innerText;
      document.querySelector('#inspChecklist [data-setup="None"]').click();
      out.afterNone = { setup: state.trades.find(t => t.id === 'tf1').setup, pr: state.trades.find(t => t.id === 'tf1').playRules || null };
      // An empty book stays off the bar until it is picked.
      state.accounts.push({ id: 'acc_empty', name: 'EmptyBook', currency: 'INR', market: 'nse', startBalance: 0 });
      state.ui.account = 'all'; renderAccountsBar();
      out.bar = document.getElementById('accountsBar').innerText;
      state.ui.account = 'acc_empty'; renderAccountsBar();
      out.barPicked = document.getElementById('accountsBar').innerText;
      state.ui.account = 'all';
      // Deletion markers: 30 days, a deleted Delta order 183.
      const ago = n => new Date(Date.now() - n * 864e5).toISOString();
      out.tomb = Object.keys(cleanTombstones({ 'trades:old': ago(40), 'trades:new': ago(5), 'trades:src:delta:1': ago(40), 'goals:old': ago(31) })).sort();
      return out;
    });
    check(v.fib.stop === 97 && v.fib.src === 'alert' && v.fib.setup === 'FIB' && v.fib.auto === true && JSON.stringify(v.fib.pr) === '{"L1":false,"L2":false,"L3":false,"L4":true}', 'fib trade from its alert: ' + JSON.stringify(v.fib));
    check(Math.abs(v.fib.r - (99 - 98.1) / (98.1 - 97)) < 1e-4, 'R from the alert stop: ' + v.fib.r);
    check(v.zone.stop === 51.5 && v.zone.src === null && v.zone.setup === 'Breakout', 'typed stop and setup left alone: ' + JSON.stringify(v.zone));
    check(v.q0.length === 3 && /^AI review \(\d+\)$/.test(v.label) && v.noReview, 'AI review count before: ' + JSON.stringify([v.q0, v.label, v.noReview]));
    check(v.took === 2 && JSON.stringify(v.q1) === '["tz1"]' && v.n1 === 2 && v.label1 === 'AI review (' + (+v.label.match(/\d+/)[0] - 2) + ')', 'marks take trades off the count: ' + JSON.stringify([v.took, v.q1, v.n1, v.label, v.label1]));
    check(/EACH TRADE/i.test(v.panel) && /✓ 1 · ✗ 1 · ~ 0/.test(v.panel) && v.panel.includes('Break entry at plan') && v.panel.includes('YZONUSD') && JSON.stringify(v.rowMarks) === '["right","none","wrong"]' && v.escaped, 'AI review trade list: ' + JSON.stringify([v.panel.slice(0, 400), v.rowMarks, v.escaped]));
    check(JSON.stringify(v.wrongOnly) === '["tq2"]' && v.bogus > 2, 'mark filter: ' + JSON.stringify([v.wrongOnly, v.bogus]));
    check(/week summary/i.test(v.week) && JSON.stringify(v.shown) === '["ai"]' && v.sec === 'ai', 'old Review tab opens AI review: ' + JSON.stringify([v.shown, v.sec]));
    check(v.insp && /AI review · ✗ Wrong/i.test(v.insp) && v.insp.includes('Late fill') && v.inspNone, 'inspector AI mark: ' + JSON.stringify([v.insp, v.inspNone]));
    check(JSON.stringify(v.chips) === '["FIB","None"]', 'setup chips: ' + JSON.stringify(v.chips));
    check(v.rows.includes('✓ L4') && v.rows.includes('○ L1') && v.rTxt.includes('stop from alert'), 'inspector checklist: ' + JSON.stringify([v.rows, v.rTxt]));
    check(v.afterNone.setup === '' && v.afterNone.pr === null, 'setup cleared from the inspector: ' + JSON.stringify(v.afterNone));
    check(!v.bar.includes('EmptyBook') && v.barPicked.includes('EmptyBook'), 'empty book on the bar: ' + JSON.stringify([v.bar, v.barPicked]));
    check(JSON.stringify(v.tomb) === '["trades:new","trades:src:delta:1"]', 'deletion markers kept: ' + JSON.stringify(v.tomb));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'alert fills stop and setup, AI review marks, empty books hidden, old markers dropped');
  errs.forEach(e => { console.log('     ' + e); failures.push('cleanup: ' + e); });
}

// Revenge sizing, behaviour score and the weekly process grade. Two losses in a
// row, then a trade three times their size: flagged, with the extra size's share
// of its loss (-6 x (1 - 100/300) = -4). A smaller one after that is not.
async function behaviourRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => {
      const d = todayDay();
      const tr = (id, time, exitTime, exit, qty, stop) => ({ id, accountId: 'acc_cry', date: d, exitDate: d, time, exitTime, symbol: 'XREVUSD', direction: 'long', entry: 100, exit, qty, fees: 0, stop: stop || 0, setup: '', rules: [], notes: '' });
      state.trades = state.trades.concat([tr('rv1', '10:00', '10:10', 99, 1, 99.5), tr('rv2', '10:20', '10:30', 99, 1), tr('rv3', '10:40', '10:50', 98, 3), tr('rv4', '11:30', '11:40', 99, 1.1)]);
      state.ui.account = 'all'; state.ui.weekOffset = 0; state.ui.dashSec = 'week';
      save(); switchTab('dashboard'); renderAll();
      const rows = analyzeTrades(statScoped()), mine = rows.filter(x => /^rv/.test(x.t.id));
      const out = { flagged: mine.filter(x => x.revenge).map(x => x.t.id) };
      const r3 = mine.find(x => x.t.id === 'rv3');
      out.r3 = r3 && r3.revenge ? { run: r3.revenge.lossRun, x: +r3.revenge.x.toFixed(4), extra: +r3.revenge.extraLoss.toFixed(4), flag: r3.flags.includes('revengeSize') } : null;
      const b = behaviourScore(mine);
      out.score = { n: b.n, calm: b.parts.disc.calm, clean: b.parts.disc.clean, rules: b.parts.disc.rules, disc: b.disc, stops: b.parts.risk.stops, rev: b.revenge.length };
      out.empty = behaviourScore([]);
      out.calm = AN_RULES.find(r => r.k === 'calm').broke(r3);
      const host = document.getElementById('processGrade');
      out.panel = host ? host.innerText.replace(/\s+/g, ' ') : '';
      out.grade = host && host.querySelector('[data-grade]') ? host.querySelector('[data-grade]').getAttribute('data-grade') : null;
      out.bars = host ? host.querySelectorAll('[data-bscore]').length : 0;
      return out;
    });
    check(JSON.stringify(v.flagged) === '["rv3"]', 'revenge-sized trades: ' + JSON.stringify(v.flagged));
    check(v.r3 && v.r3.run === 2 && v.r3.x === 3 && v.r3.extra === -4 && v.r3.flag, 'revenge sizing on rv3: ' + JSON.stringify(v.r3));
    check(v.calm === true, 'calm rule should count revenge sizing');
    // rv2 and rv3 re-entered within 15 min of a loss, rv4 traded past the 2.5 daily loss limit: 1 of 4 calm.
    // Nothing reviewed or ticked, so those checks stay out; one stop in four.
    check(v.score.n === 4 && v.score.calm === 0.25 && v.score.clean === null && v.score.rules === null && v.score.disc === 25 && v.score.stops === 0.25 && v.score.rev === 1, 'behaviour score: ' + JSON.stringify(v.score));
    check(v.empty.overall === null && v.empty.grade === null, 'empty week should have no grade: ' + JSON.stringify(v.empty));
    check(/^[A-F]$/.test(v.grade || '') && v.bars === 3 && /PROCESS GRADE/i.test(v.panel) && v.panel.includes('XREVUSD') && v.panel.includes('3.0× size after 2 losses') && v.panel.includes('revenge-sized trade'), 'process grade panel: ' + JSON.stringify([v.grade, v.bars, v.panel.slice(0, 600)]));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'revenge sizing, behaviour score, weekly process grade');
  errs.forEach(e => { console.log('     ' + e); failures.push('behaviour: ' + e); });
}

// Every trade gets a setup and its level from the scanner's alerts. Line 0 (support)
// runs 100 -> 102 over the day before its alert, so an hour after the alert it is at
// 102.083; the alert's risk is 1. A long at 102.3 is SUPPORT, a short at 100.5 is
// 1.58R under it: SP BROKEN. Line 1 (resistance) sits at 120: a short at 120.2 is
// RESISTANCE, a long at 121.5 RT BROKEN. Anything picked by hand stays.
async function setupLevelRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => {
      const out = {};
      const d = iso(new Date(Date.now() - 2 * 864e5)), later = iso(new Date(Date.now() + 5 * 864e5 - 2 * 864e5));
      const at = istMs(d, '09:00') / 1000;
      // The scanner's file: a trendline record keeps its two anchor prices.
      const line = JSON.stringify({ id: 'tl|XLINE/USDT:USDT|4h|0|' + (at - 86400) + '|' + at + '@' + at, kind: 'trendline', line: 0, market: 'crypto', symbol: 'XLINE/USDT:USDT', tf: '4h', price: 102.5, sent_ts: at, plan: { side: 'long', entry: 102, sl: 101 }, from: [100, 'a'], to: [102, 'b'] });
      out.parsed = parseFibTl(line, '{}', '{}').records[0].tl;
      state.playbook = [{ id: 'pbf', name: 'FIB', rules: ['L1', 'L2', 'L3', 'L4'] }, { id: 'pbt', name: 'TRENDLINE', rules: ['SUPPORT', 'RESISTANCE', 'SP BROKEN', 'RT BROKEN'] }, { id: 'pbc', name: 'Checklist', rules: ['A', 'B'] }];
      const sig = (id, sym, ln, side, entry, stop, tl) => ({ id, kind: 'trendline', key: `tl|${sym}|4h|${ln}|${at - 86400}|${at}@${at}`, date: d, time: '09:00', symbol: sym, side, entry, stop, tl, timeframe: '4H', filled: true, scoredDaily: true });
      state.signals = [sig('sga', 'TLA', 0, 'long', 102, 101, [100, 102]), sig('sgb', 'TLB', 1, 'short', 120, 121, [120, 120])];
      const tr = (id, sym, dir, entry, exit, extra) => Object.assign({ id, accountId: 'acc_cry', date: d, time: '10:00', symbol: sym + 'USD', direction: dir, entry, exit, qty: 1, fees: 0, stop: 0, setup: '', rules: [], notes: '' }, extra || {});
      state.trades = state.trades.concat([
        tr('a1', 'TLA', 'long', 102.3, 103), tr('a2', 'TLA', 'short', 100.5, 100), tr('b1', 'TLB', 'short', 120.2, 119), tr('b2', 'TLB', 'long', 121.5, 121),
        tr('old', 'TLA', 'long', 102.3, 103, { date: later }),
        tr('h1', 'TLA', 'long', 102.3, 102, { setup: 'FIB', playRules: { L1: false, L2: true, L3: false, L4: false } }),
        tr('z1', 'TLA', 'long', 102.2, 103, { setup: 'ZONE', setupAuto: true }),
        tr('n1', 'TLA', 'long', 102.3, 103, { noSetup: true }),
        tr('c1', 'TLB', 'short', 120.1, 119, { setup: 'Checklist', playRules: { A: true, B: false } })
      ]);
      save(); renderAll();
      const one = id => { const t = state.trades.find(x => x.id === id); return [t.setup, Object.keys(t.playRules || {}).filter(k => t.playRules[k]).join(','), !!t.playAuto]; };
      out.got = {}; ['a1', 'a2', 'b1', 'b2', 'old', 'h1', 'z1', 'n1', 'c1'].forEach(id => { out.got[id] = one(id); });
      renderPlaybook();
      const card = n => [...document.querySelectorAll('#playbookList > div')].find(x => x.querySelector('.text-amber-300') && x.querySelector('.text-amber-300').textContent === n);
      out.tl = card('TRENDLINE').innerText.replace(/\s+/g, ' ');
      out.chk = card('Checklist').innerText.replace(/\s+/g, ' ');
      out.cov = document.getElementById('playCoverage').innerText;
      // The inspector: one level at a time, and a level tapped by hand is yours.
      openInspector(allTrades().find(t => t.id === 'a1'));
      out.rows0 = [...document.querySelectorAll('#inspChecklist button:not([data-setup]):not([data-inspby])')].map(b => b.innerText.replace(/\s+/g, ' ')).slice(-4);
      [...document.querySelectorAll('#inspChecklist button:not([data-setup]):not([data-inspby])')].find(b => /RESISTANCE/.test(b.innerText) && !/BROKEN/.test(b.innerText)).click();
      out.after = one('a1');
      alertFillKey = ''; fillFromAlerts();
      out.kept = one('a1');
      return out;
    });
    check(JSON.stringify(v.parsed) === '[100,102]', 'trendline anchors kept from the scanner file: ' + JSON.stringify(v.parsed));
    const want = { a1: ['TRENDLINE', 'SUPPORT', true], a2: ['TRENDLINE', 'SP BROKEN', true], b1: ['TRENDLINE', 'RESISTANCE', true], b2: ['TRENDLINE', 'RT BROKEN', true], old: ['', '', false],
      h1: ['FIB', 'L2', false], z1: ['TRENDLINE', 'SUPPORT', true], n1: ['', '', false], c1: ['Checklist', 'A', false] };
    Object.keys(want).forEach(id => check(JSON.stringify(v.got[id]) === JSON.stringify(want[id]), id + ': ' + JSON.stringify(v.got[id]) + ' wanted ' + JSON.stringify(want[id])));
    check(/SUPPORT ?100% win · 2 trades/.test(v.tl) && /SP BROKEN ?100% win · 1 trade/.test(v.tl) && /RESISTANCE ?100% win · 1 trade/.test(v.tl) && /RT BROKEN ?0% win · 1 trade/.test(v.tl) && !/Broke a rule/.test(v.tl) && /5 trades \(5 from alerts\)/.test(v.tl), 'trendline levels card: ' + v.tl);
    check(/Kept every rule/.test(v.chk) && /Broke a rule ?100% win · 1 trade/.test(v.chk), 'checklist setup still kept/broke: ' + v.chk);
    check(/have a setup · \d+ have a level · \d+ filled in from alerts/.test(v.cov), 'coverage line: ' + v.cov);
    check(JSON.stringify(v.rows0) === '["✓ SUPPORT","○ RESISTANCE","○ SP BROKEN","○ RT BROKEN"]', 'inspector levels: ' + JSON.stringify(v.rows0));
    check(JSON.stringify(v.after) === '["TRENDLINE","RESISTANCE",false]' && JSON.stringify(v.kept) === '["TRENDLINE","RESISTANCE",false]', 'level picked by hand stays: ' + JSON.stringify([v.after, v.kept]));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'setup and level from fib and trendline alerts, playbook levels');
  errs.forEach(e => { console.log('     ' + e); failures.push('setup level: ' + e); });
}

// Analysis filters (lakky, 2026-10-31): the Signals tab's filter set on your own
// trades. Expected counts are worked out by hand from the trades seeded here.
async function analysisFiltersRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const d = await page.evaluate(() => {
      const d = iso(new Date(Date.now() - 2 * 864e5)), later = iso(new Date(Date.now() + 3 * 864e5));
      const at = istMs(d, '09:00') / 1000;
      state.playbook = [{ id: 'pbf', name: 'FIB', rules: ['L1', 'L2', 'L3', 'L4'] }, { id: 'pbt', name: 'TRENDLINE', rules: ['SUPPORT', 'RESISTANCE', 'SP BROKEN', 'RT BROKEN'] }, { id: 'pbc', name: 'Checklist', rules: ['A', 'B'] }];
      const sig = (id, sym, ln, side, entry, stop, tl) => ({ id, kind: 'trendline', channel: 'CRYPTO 4H', key: `tl|${sym}|4h|${ln}|${at - 86400}|${at}@${at}`, date: d, time: '09:00', symbol: sym, side, entry, stop, tl, timeframe: '4H', filled: true, scoredDaily: true });
      state.signals = [sig('sga', 'TLA', 0, 'long', 102, 101, [100, 102]), sig('sgb', 'TLB', 1, 'short', 120, 121, [120, 120]),
        { id: 'zz', date: d, time: '09:00', symbol: 'ZZ', side: 'long', entry: 50, stop: 49, channel: 'CRYPTO 1D', filled: true }];
      const tr = (id, sym, dir, entry, exit, extra) => Object.assign({ id, accountId: 'acc_cry', date: d, time: '10:00', symbol: sym + 'USD', direction: dir, entry, exit, qty: 1, fees: 0, stop: 0, setup: '', rules: [], notes: '' }, extra || {});
      state.trades = state.trades.concat([
        tr('a1', 'TLA', 'long', 102.3, 103, { fees: 0.1 }), tr('a2', 'TLA', 'short', 100.5, 100), tr('b1', 'TLB', 'short', 120.2, 119), tr('b2', 'TLB', 'long', 121.5, 121),
        tr('old', 'TLA', 'long', 102.3, 103, { date: later }),
        tr('h1', 'TLA', 'long', 102.3, 102, { setup: 'FIB', playRules: { L1: false, L2: true, L3: false, L4: false } }),
        tr('z1', 'TLA', 'long', 102.2, 103, { setup: 'ZONE', setupAuto: true }),
        tr('n1', 'TLA', 'long', 102.3, 103, { noSetup: true }),
        tr('c1', 'TLB', 'short', 120.1, 119, { setup: 'Checklist', playRules: { A: true, B: false } }),
        tr('zz1', 'ZZ', 'long', 50.2, 51)
      ]);
      state.ui.account = 'acc_cry'; state.ui.allCur = 'USD'; state.ui.anSec = 'overview';
      save(); renderAll(); switchTab('analysis');
      return d;
    });
    const read = (ui) => page.evaluate(u => {
      Object.assign(state.ui, { anKind: '', anLvl: '', anTlType: '', anChan: '', anNoFee: false, anPeriod: 'all' }, u);
      renderAnalysis();
      const card = k => { const c = document.querySelector('#anStrip [data-ancard="' + k + '"]'); return c ? c.innerText.replace(/\s+/g, ' ') : ''; };
      const checked = [...document.querySelectorAll('#anStrip > div')].find(x => /Trades checked/i.test(x.innerText));
      const cnt = {}; document.querySelectorAll('#anKindBar button').forEach(b => { cnt[b.dataset.ankind || 'all'] = +b.querySelector('.cnt').innerText; });
      const brk = document.querySelector('#anBrokers tr[data-anbroker="acct:acc_cry"]');
      return { n: checked ? +checked.querySelector('.mono-num').innerText : 0, net: card('net'), cnt, brk: brk ? brk.children[2].innerText.trim() : '',
        lvl: !document.getElementById('anLvlWrap').classList.contains('hidden'), tl: !document.getElementById('anTlWrap').classList.contains('hidden'),
        chans: [...document.querySelectorAll('#anChanSel option')].map(o => o.innerText), hint: document.getElementById('anFilterHint').innerText, rules: document.getElementById('anRulesSum').innerText };
    }, ui);
    const all = await read({});
    check(JSON.stringify(all.cnt) === JSON.stringify({ all: 18, zone: 1, fib: 1, trendline: 5, none: 11 }), 'alert type counts: ' + JSON.stringify(all.cnt));
    check(all.n === 18 && !all.lvl && !all.tl, 'all trades: ' + JSON.stringify(all));
    check(all.chans.length === 3 && /\(18\)$/.test(all.chans[0]) && /4h \(5\)$/i.test(all.chans[1]) && /1D \(1\)$/i.test(all.chans[2]), 'channel list: ' + all.chans.join());
    const tl = await read({ anKind: 'trendline' });
    check(tl.n === 5 && tl.tl && !tl.lvl && tl.brk === '5', 'trendline trades (and the broker table): ' + JSON.stringify(tl));
    const types = {};
    for (const k of ['support', 'resistance', 'spbr', 'rsbr']) types[k] = (await read({ anKind: 'trendline', anTlType: k })).n;
    check(JSON.stringify(types) === '{"support":2,"resistance":1,"spbr":1,"rsbr":1}', 'trendline types: ' + JSON.stringify(types));
    const fib = await read({ anKind: 'fib' }), l2 = await read({ anKind: 'fib', anLvl: 'L2' }), l1 = await read({ anKind: 'fib', anLvl: 'L1' });
    check(fib.n === 1 && fib.lvl && !fib.tl && l2.n === 1 && l1.n === 0, 'fib levels: ' + JSON.stringify([fib.n, fib.lvl, l2.n, l1.n]));
    const none = await read({ anKind: 'none' });
    check(none.n === 11, 'no-alert trades: ' + none.n);
    const c4 = await read({ anChan: 'CRYPTO 4H' }), c1 = await read({ anChan: 'CRYPTO 1D' });
    check(c4.n === 5 && c1.n === 1, 'channels: ' + JSON.stringify([c4.n, c1.n]));
    // a1 made 0.70 before a 0.10 fee, z1 made 0.80: 1.40 with fees, 1.50 without.
    const w = await read({ anKind: 'trendline', anTlType: 'support' }), wo = await read({ anKind: 'trendline', anTlType: 'support', anNoFee: true });
    check(/\+\$1\.40/.test(w.net) && /\+\$1\.50/.test(wo.net) && /no fees/.test(wo.rules) && /with fees/.test(w.rules), 'fees with / without: ' + JSON.stringify([w.net, wo.net, wo.rules]));
    const day1 = await read({ anPeriod: '1d' });
    const cust = await read({ anPeriod: 'custom', anCustom: { from: d, to: d } });
    const swap = await read({ anPeriod: 'custom', anCustom: { from: d, to: '2000-01-01' } });
    check(day1.cnt.all === 0, '1 day: ' + JSON.stringify(day1.cnt));
    // The sample journal's own crypto trades can land on that day too (it depends on the clock).
    const own = await page.evaluate(day => state.trades.filter(t => t.accountId === 'acc_cry' && /^tr\d/.test(t.id) && dayOf(t) === day).length, d);
    check(cust.cnt.all === 9 + own && cust.n === 9 + own && cust.hint.indexOf(d + ' → ' + d) === 0, 'custom range: ' + JSON.stringify([cust.cnt, cust.n, cust.hint]));
    check(swap.cnt.all > 9 + own, 'custom range given backwards still reads from 2000 to the day: ' + JSON.stringify(swap.cnt));
    // Clicking through the bar works too.
    await page.evaluate(() => { Object.assign(state.ui, { anKind: '', anPeriod: 'all' }); renderAnalysis(); });
    await page.click('#anKindBar button[data-ankind="fib"]');
    await page.click('#anLvlBar button[data-lvl="L2"]');
    const clicked = await page.evaluate(() => [state.ui.anKind, state.ui.anLvl, document.getElementById('anFilterHint').innerText, !document.getElementById('anReset').classList.contains('hidden')]);
    check(clicked[0] === 'fib' && clicked[1] === 'L2' && /fib L2/.test(clicked[2]) && clicked[3], 'clicking the bars: ' + JSON.stringify(clicked));
    // Overview insights: setups by result, and a click on one filters the tab to it.
    await page.click('#anReset');
    const bd = await page.evaluate(() => { state.ui.anBdDim = 'setup'; renderAnalysis();
      const rows = [...document.querySelectorAll('#anBreakdown [data-bdk]')].map(r => r.getAttribute('data-bdk') + ':' + r.children[1].innerText);
      return { rows, ins: [...document.querySelectorAll('#anInsights .ins-row')].map(r => r.innerText.replace(/\s+/g, ' ')), kind: state.ui.anKind }; });
    check(bd.kind === '' && bd.rows.indexOf('Support TL:2') !== -1 && bd.rows.indexOf('Fib L2:1') !== -1 && bd.rows.indexOf('Zone:1') !== -1 && bd.rows.indexOf('No alert:11') !== -1, 'results by setup: ' + JSON.stringify(bd.rows));
    check(bd.ins.length >= 2 && bd.ins.some(t => /^. Keep: /.test(t)), 'insights: ' + JSON.stringify(bd.ins));
    await page.click('#anBreakdown [data-bdk="Support TL"]');
    const after = await page.evaluate(() => [state.ui.anKind, state.ui.anTlType, document.querySelector('#anStrip [data-ancard="win"] .mono-num').innerText]);
    check(after[0] === 'trendline' && after[1] === 'support', 'clicking a setup filters to it: ' + JSON.stringify(after));
    // Delta / All books get the broker report's view: 8 numbers, equity, pairs, days.
    // Support TL is a1 (+0.60 after a 0.10 fee) and z1 (+0.80), both on TLAUSD.
    const rep = await page.evaluate(() => { state.ui.anSec = 'report'; renderAnalysis();
      const card = l => (document.querySelector('#anStrip [data-ancard="' + l + '"] .mono-num') || {}).innerText;
      return { head: !document.getElementById('anRepHead').classList.contains('hidden'), net: card('net'), win: card('win'), fees: document.getElementById('anRepSub').innerText, bw: card('bw'), n: document.querySelectorAll('#anStrip > div').length,
        pairs: [...document.querySelectorAll('#btPairs [data-anpair]')].map(b => b.getAttribute('data-anpair')), days: document.querySelectorAll('#btDays > div').length, sel: [...document.querySelectorAll('#anPairSel option')].map(o => o.value) }; });
    check(rep.head && rep.n === 8 && /\+\$1\.40/.test(rep.net) && rep.win === '100%' && /fees \$0\.10/.test(rep.fees) && /^\+\$0\.80 TLAUSD \+\$0\.60 TLAUSD$/.test(rep.bw.replace(/\s+/g, ' ')) && rep.pairs.join() === 'TLAUSD' && rep.days === 1 && rep.sel.indexOf('TLAUSD') !== -1, 'journal report: ' + JSON.stringify(rep));
    const onePair = await page.evaluate(() => { state.ui.anKind = ''; state.ui.anTlType = ''; state.ui.anPair = 'ZZUSD'; renderAnalysis(); const n = +[...document.querySelectorAll('#anStrip > div')].find(x => /Trades checked/i.test(x.innerText)).querySelector('.mono-num').innerText; state.ui.anPair = ''; return n; });
    check(onePair === 1, 'pair filter on a journal book: ' + onePair);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Analysis filters: alert type, period, channel, level, trendline type, fees');
  errs.forEach(e => { console.log('     ' + e); failures.push('analysis filters: ' + e); });
}

// Analysis in Signals' design, and its demo mode (lakky, 2026-11-08: "check what mistakes
// i did if i go with the tp and sl not with amount i saw and exit"): each trade with a
// stop is replayed from its own entry on (fake) Delta candles with the panel's target,
// then set beside the exit taken. Every plan figure below is worked out by hand.
async function anDemoRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  // Three days ago, 10:00 IST: every trade opens then.
  const d0 = new Date(Date.now() - 3 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
  const T0 = Date.parse(d0 + 'T10:00:00+05:30'), H = 3600e3;
  // Each coin: a flat price, and a few moves at given times after the entry.
  const PATHS = {
    BTCUSD: { base: 100, ev: [[0.5 * H, 'h', 101.6]] },               // long 100 / 99: reaches 1.5R at 10:30
    ETHUSD: { base: 200, ev: [[0.3 * H, 'h', 202.5]] },               // short 200 / 202: stopped at 10:18
    SOLUSD: { base: 50, ev: [[0.6 * H, 'l', 48.9]] },                 // long 50 / 49: stopped at 10:36
    XRPUSD: { base: 1, ev: [[40 * H, 'h', 1.016]] },                  // long 1 / 0.99: 1.5R only after 40 h (15m candles)
    ADAUSD: { base: 10, ev: [] }                                      // long 10 / 9.9: never moves, still open
  };
  const reads = [];
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), sym = u.searchParams.get('symbol'), p = PATHS[sym];
    const res = u.searchParams.get('resolution'), ms = { '1m': 60e3, '15m': 900e3, '4h': 4 * H }[res];
    // BTC days (1d / 1h) are not the demo's: refused, like the other tests do; so is the BTC 4h trend (v.224: 300 days in one read).
    if (!ms || (sym === 'BTCUSD' && res === '4h' && +u.searchParams.get('end') - +u.searchParams.get('start') > 200 * 86400)) return route.abort();
    reads.push(sym + ' ' + res);
    if (!p) return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: [] }) });
    const from = +u.searchParams.get('start') * 1000, to = Math.min(+u.searchParams.get('end') * 1000, Date.now()), out = [];
    for (let t = Math.ceil(from / ms) * ms; t < to; t += ms) {
      let h = p.base * 1.0005, l = p.base * 0.9995;
      p.ev.forEach(([at, k, v]) => { const e = T0 + at; if (e >= t && e < t + ms) { if (k === 'h') h = Math.max(h, v); else l = Math.min(l, v); } });
      out.push({ time: t / 1000, open: p.base, high: h, low: l, close: p.base });
    }
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: out.reverse() }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady, null, { timeout: 5000 });
    await page.evaluate(d => {
      const tr = (id, sym, dir, entry, exit, stop, qty, extra) => Object.assign({ id, accountId: 'acc_cry', date: d, time: '10:00', exitDate: d, exitTime: '11:00', symbol: sym, direction: dir, entry, exit, stop, qty, fees: 0.1, setup: '', rules: [], notes: '' }, extra || {});
      state.trades = state.trades.filter(t => t.accountId !== 'acc_cry').concat([
        tr('dBTC', 'BTCUSD', 'long', 100, 100.5, 99, 2),     // you +0.9, plan +1.5R = 3 - 0.1 = +2.9
        tr('dETH', 'ETHUSD', 'short', 200, 203, 202, 1),     // you -3.1, plan SL -1.0505R = -2.101 - 0.1 = -2.201
        tr('dSOL', 'SOLUSD', 'long', 50, 49.6, 49, 2),       // you -0.9, plan SL -1.0245R = -2.049 - 0.1 = -2.149
        tr('dXRP', 'XRPUSD', 'long', 1, 1.004, 0.99, 100),   // you +0.3, plan +1.5R = 1.5 - 0.1 = +1.4
        tr('dADA', 'ADAUSD', 'long', 10, 10.05, 9.9, 1),     // still open on the plan
        tr('dNo', 'DOGEUSD', 'long', 0.2, 0.21, 0, 100)      // no stop: not replayed
      ]);
      state.signals = [];
      Object.assign(state.ui, { account: 'acc_cry', allCur: 'USD', anSec: 'overview', anKind: '', anChan: '', anLvl: '', anTlType: '', anCoins: '', anNoFee: false, anPeriod: 'all', mktFilter: '', anPair: '' });
      delete state.ui.anPlay;
      save(); renderAll(); switchTab('analysis');
    }, d0);
    // The Signals design: two folding panels, 8 cards, and no candle read without the demo.
    const look = await page.evaluate(() => ({ which: !!document.querySelector('#anWhichPanel[open] #anPeriodBar'), rules: !!document.querySelector('#anRulesPanel[open] #anTgtBar'),
      exits: [...document.querySelectorAll('#anTgtBar button')].map(b => b.innerText).join(), cards: document.querySelectorAll('#anStrip > div').length,
      coins: [...document.querySelectorAll('#anCoinBar button[data-coins]')].map(b => b.innerText).join(), line: document.getElementById('anDemoLine').classList.contains('hidden') }));
    check(look.which && look.rules && look.exits === 'My exit,1R,1.5R,2R,3R,1%,2%,3%' && look.cards === 8 && look.coins === 'All,Top 3,Top 5,Top 10,Top 20,Top 30,Top 50,Picks,CoinDCX,Delta' && look.line, 'Signals-style panels: ' + JSON.stringify(look));
    await page.waitForTimeout(300);
    check(reads.length === 0, 'no candles read with My exit: ' + reads.join());
    // Fold a panel: it says in one line what it is set to, and stays folded after a reload.
    await page.click('#anWhichPanel > summary h3');
    await page.waitForTimeout(100);
    const sum = await page.evaluate(() => ({ open: document.getElementById('anWhichPanel').open, sum: document.getElementById('anWhichSum').innerText, fold: state.ui.sigFold }));
    check(!sum.open && /All trades · All · all channels/.test(sum.sum) && sum.fold && sum.fold.anWhich === true, 'folded Which trades: ' + JSON.stringify(sum));
    await page.click('#anWhichPanel > summary h3');
    // Demo at 1.5R: the Demo section opens and every trade with a stop is read.
    await page.click('#anTgtBar button[data-tgt="1.5R"]');
    await page.waitForFunction(() => !anDemoBusy && /4 of 6 trades replayed/.test(document.getElementById('anDemoLine').innerText), null, { timeout: 15000 });
    const v = await page.evaluate(() => {
      const card = k => (document.querySelector('#anStrip [data-ancard="' + k + '"]') || {}).innerText || '';
      const rows = {}; document.querySelectorAll('#anDemoTable tbody tr').forEach(tr => { rows[tr.getAttribute('data-demorow')] = [...tr.children].map(td => td.innerText.replace(/\s+/g, ' ').trim()); });
      return { sec: state.ui.anSec, shown: !document.querySelector('[data-ansec="demo"]').classList.contains('hidden'), line: document.getElementById('anDemoLine').innerText,
        n: card('demo-n'), net: card('net'), diff: card('diff'), win: card('win'), avgr: card('avgr'), rows, head: document.getElementById('anDemoHead').innerText.replace(/\s+/g, ' ').trim(), chips: [...document.querySelectorAll('#anDemoLine .demo-chip')].map(c => c.innerText).join('|'), habit: (document.getElementById('anDemoHabit') || {}).innerText || '',
        groups: [...document.querySelectorAll('#anDemoGroups [data-verdict]')].map(b => b.getAttribute('data-verdict') + ':' + b.innerText.replace(/\s+/g, ' ')),
        rules: document.getElementById('anRulesSum').innerText };
    });
    check(v.sec === 'demo' && v.shown, 'picking a target opens Demo vs you: ' + v.sec);
    check(/2 with no stop|1 with no stop/.test(v.line) && /1 still open/.test(v.line), 'demo line counts the trades it could not play: ' + v.line);
    // Only open trades in view (lakky, 6 Dec: 8 bot shorts at 1.5R showed no data): the card says why.
    const openOnly = await page.evaluate(() => {
      const keep = state.ui.anPair, card = k => ((document.querySelector('#anStrip [data-ancard="' + k + '"]') || {}).innerText || '').replace(/\s+/g, ' ').trim();
      state.ui.anPair = 'ADAUSD'; renderAnalysis(); const r = card('demo-n') + ' | ' + card('net'); state.ui.anPair = keep; renderAnalysis(); return r;
    });
    check(/^Replayed 0 of 1 trade · 1 open \| Demo net P&L — 1 open: none at 1\.5R or its SL yet$/i.test(openOnly), 'all open: the card says why there is no result: ' + openOnly);
    // Plan: +2.90 -2.201 -2.149 +1.40 = -0.05; you: +0.90 -3.10 -0.90 +0.30 = -2.80; plan vs you +2.75.
    check(/-\$0\.05/.test(v.net) && /you -\$2\.80/.test(v.net), 'demo net vs yours: ' + v.net);
    check(/\+\$2\.75/.test(v.diff) && /what your exits cost/.test(v.diff), 'plan vs you: ' + v.diff);
    check(/50%/.test(v.win) && /you 50%/.test(v.win), 'win rate: ' + v.win);
    const row = (id, you, plan, how, diff, what) => {
      const r = v.rows[id];
      check(r && r[1].indexOf(you) === 0 && r[2].indexOf(plan) === 0 && r[2].indexOf(how) !== -1 && r[3] === diff && r[4] === what, id + ': ' + JSON.stringify(r));
    };
    row('dBTC', '+$0.90', '+$2.90', 'Target', '+$2.00', 'Closed before the TP');
    row('dETH', '-$3.10', '-$2.20', 'SL', '+$0.90', 'Lost past the stop');
    row('dSOL', '-$0.90', '-$2.15', 'SL', '-$1.25', 'Cut before the stop');
    row('dXRP', '+$0.30', '+$1.40', 'Target', '+$1.10', 'Closed before the TP');
    check(!v.rows.dADA && !v.rows.dNo, 'open and stop-less trades are not in the table: ' + Object.keys(v.rows).join());
    // Times (lakky, 2026-12-06, v.230): when you closed under You, when the plan hit its TP / SL under Plan (IST).
    // Every trade opens d0 10:00 and you closed at 11:00. BTC's 1.5R at 10:30, ETH's stop at 10:18, SOL's at 10:36
    // (1m candles: exact). XRP's 1.5R 40 h after the entry is on a 15m candle (1m ends at d0+1 17:30): "~", its span in the tip.
    const day = n => new Date(Date.parse(d0 + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    const outs = await page.evaluate(() => { const o = {}; document.querySelectorAll('#anDemoTable tbody tr').forEach(tr => { const g = k => { const e = tr.querySelector('[data-out="' + k + '"]'); return e ? [e.innerText.trim(), e.title] : null; }; o[tr.getAttribute('data-demorow')] = { in: g('in'), you: g('you'), plan: g('plan') }; }); return o; });
    const outOk = (id, plan) => { const o = outs[id]; check(o && o.in && o.in[0].indexOf(d0 + ' 10:00 · in ') === 0 && o.you && o.you[0] === d0 + ' 11:00' && o.plan && o.plan[0] === plan, id + ' times: ' + JSON.stringify(o)); };
    outOk('dBTC', d0 + ' 10:30'); outOk('dETH', d0 + ' 10:18'); outOk('dSOL', d0 + ' 10:36'); outOk('dXRP', '~' + day(2) + ' 02:00');
    check(outs.dXRP && /15m candle 02:00–02:15/.test(outs.dXRP.plan[1]) && outs.dBTC && /Target/.test(outs.dBTC.plan[1]), 'plan time tips: ' + JSON.stringify([outs.dXRP, outs.dBTC]));
    check(/Costliest habit: Closed before the TP · 2 trades · \$3\.10 less than the plan/.test(v.habit), 'costliest habit: ' + v.habit);
    // +0.48R: plan - you in R a trade, BTC +2.00 / 2, ETH +0.90 / 2, SOL -1.25 / 2, XRP +1.10 / 1 = 1.925 / 4.
    check(v.head === 'Plan made -$0.05 4 trades held to the rules You made -$2.80 same trades, your exits Your exits cost $2.75 +0.48R a trade vs the plan', 'demo head, three figures: ' + v.head);
    check(v.chips === 'Exit 1.5R|Held till TP or SL' && /Back to my exits/.test(v.line), 'demo rules as chips: ' + v.chips + ' / ' + v.line);
    check(v.groups.length === 3 && /^early:/.test(v.groups[0]) && v.groups.some(g => /^saved:/.test(g)), 'groups: ' + JSON.stringify(v.groups));
    check(/demo: exit at 1\.5R/.test(v.rules), 'rules summary: ' + v.rules);
    // Candles: 1m first, and no more once 1.5R closes the trade. ETH and SOL are stopped and
    // BTC reaches 1.5R within the day: 1m only. XRP's 1.5R comes after 40 h, so it reads 15m
    // candles too; ADA (open) reads on up to now. DOGE (no stop) is never read.
    const rd = reads.join();
    check(/BTCUSD 1m/.test(rd) && !/BTCUSD 15m/.test(rd) && !/ETHUSD 15m/.test(rd) && !/SOLUSD 15m/.test(rd) && /XRPUSD 15m/.test(rd) && /ADAUSD 15m/.test(rd) && !/DOGE/.test(rd) && !/4h/.test(rd) && reads.length === 7, 'candle reads: ' + rd);
    // A group click lists only its trades.
    await page.click('#anDemoGroups [data-verdict="saved"]');
    const only = await page.evaluate(() => [...document.querySelectorAll('#anDemoTable tbody tr')].map(tr => tr.getAttribute('data-demorow')));
    check(only.join() === 'dSOL', 'group filter: ' + only.join());
    // Redraws read nothing again, and neither does a reload: the trades 1.5R closes are kept,
    // and ADA, still open, was read under 15 minutes ago.
    const before = reads.length;
    await page.evaluate(() => renderAnalysis());
    await page.waitForTimeout(400);
    check(reads.length === before, 'no new reads on a redraw: ' + reads.slice(before).join());
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady, null, { timeout: 5000 });
    await page.evaluate(() => switchTab('analysis'));
    await page.waitForFunction(() => document.getElementById('anDemoLine') && /4 of 6 trades replayed/.test(document.getElementById('anDemoLine').innerText) && !anDemoBusy, null, { timeout: 15000 });
    await page.waitForTimeout(300);
    check(reads.length === before, 'nothing read again after a reload: ' + reads.slice(before).join());
    // 3R: BTC's walk stopped at 1.5R, so it is read on (to now, still open); XRP's already
    // runs to now and ADA's is fresh. ETH and SOL stay stopped.
    await page.click('#anTgtBar button[data-tgt="3R"]');
    // "3 still open" only once BTC's later candles are in (until then it is waiting for prices).
    await page.waitForFunction(() => !anDemoBusy && /2 of 6 trades replayed.*3 still open/.test(document.getElementById('anDemoLine').innerText), null, { timeout: 15000 });
    const r3 = await page.evaluate(() => ({ line: document.getElementById('anDemoLine').innerText, ids: [...document.querySelectorAll('#anDemoTable tbody tr')].map(tr => tr.getAttribute('data-demorow')).sort().join() }));
    check(reads.slice(before).join() === 'BTCUSD 1m,BTCUSD 15m' && /3 still open/.test(r3.line) && r3.ids === 'dETH,dSOL', '3R reads only BTC on: ' + reads.slice(before).join() + ' ' + JSON.stringify(r3));
    // Back to 1.5R: nothing read, the same figures.
    const b15 = reads.length;
    await page.click('#anTgtBar button[data-tgt="1.5R"]');
    await page.waitForFunction(() => !anDemoBusy && /4 of 6 trades replayed/.test(document.getElementById('anDemoLine').innerText), null, { timeout: 15000 });
    await page.waitForTimeout(300);
    const bt = await page.evaluate(() => [...document.querySelector('#anDemoTable tr[data-demorow="dBTC"]').children].map(td => td.innerText.replace(/\s+/g, ' ').trim()));
    check(reads.length === b15 && bt[2].indexOf('+$2.90') === 0, 'back to 1.5R, nothing read: ' + reads.slice(b15).join() + ' ' + JSON.stringify(bt));
    // Hold 1 day: XRP's 1.5R comes too late, so it closes at the day's price (Time exit).
    await page.click('#anHoldBar button[data-hold="1d"]');
    await page.waitForFunction(() => !anDemoBusy && document.querySelector('#anDemoTable tr[data-demorow="dXRP"]'), null, { timeout: 15000 });
    await page.waitForTimeout(300);
    const x1 = await page.evaluate(() => [...document.querySelector('#anDemoTable tr[data-demorow="dXRP"]').children].map(td => td.innerText.replace(/\s+/g, ' ').trim()));
    check(/Time exit/.test(x1[2]) && x1[2].indexOf('-$0.10') === 0, 'XRP held 1 day: ' + JSON.stringify(x1));
    // A time exit is the hold's end, exactly (no "~"): a day after the entry.
    const x1t = await page.evaluate(() => document.querySelector('#anDemoTable tr[data-demorow="dXRP"] [data-out="plan"]').innerText.trim());
    check(x1t === new Date(Date.parse(d0 + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10) + ' 10:00', 'XRP time exit at: ' + x1t);
    // Coins: Top 3 by market cap keeps BTC, ETH and XRP.
    await page.click('#anHoldBar button[data-hold="tp"]');
    await page.click('#anCoinBar button[data-coins="top3"]');
    await page.waitForFunction(() => !anDemoBusy, null, { timeout: 15000 });
    await page.evaluate(() => { state.ui.coinNames = true; renderAnalysis(); });
    const top = await page.evaluate(() => ({ ids: [...document.querySelectorAll('#anDemoTable tbody tr')].map(tr => tr.getAttribute('data-demorow')).sort().join(), list: (document.getElementById('anCoinList') || {}).innerText }));
    check(top.ids === 'dBTC,dETH,dXRP' && top.list === 'BTC, ETH, XRP', 'Top 3 coins: ' + JSON.stringify(top));
    // xStocks: none of these trades; CoinDCX lists every coin here, so it keeps what All keeps.
    const anIds = async (sel) => { await page.click(sel); await page.waitForFunction(() => !anDemoBusy, null, { timeout: 15000 });
      return page.evaluate(() => ({ ids: [...document.querySelectorAll('#anDemoTable tbody tr[data-demorow]')].map(tr => tr.getAttribute('data-demorow')).sort().join(), line: ((document.getElementById('anCoinTest') || {}).innerText || '').replace(/\s+/g, ' '), sum: document.getElementById('anWhichSum').innerText })); };
    const anAll = await anIds('#anCoinBar button[data-coins=""]'), anX = await anIds('#anAssetBar button[data-asset="xstock"]'), anC = await anIds('#anAssetBar button[data-asset="crypto"]'), anD = await anIds('#anCoinBar button[data-coins="dcx"]');
    check(anAll.ids.split(',').length >= 3 && anX.ids === '' && /xStocks only/.test(anX.sum) && anC.ids === anAll.ids && anD.ids === anAll.ids && /none left out/.test(anD.line) && /Crypto only · CoinDCX only/.test(anD.sum), 'Analysis Assets / CoinDCX: ' + JSON.stringify([anAll, anX, anC, anD]));
    await page.click('#anAssetBar button[data-asset=""]');
    await page.click('#anCoinBar button[data-coins="top3"]');
    await page.waitForFunction(() => !anDemoBusy, null, { timeout: 15000 });
    // Reset puts back My exit: no demo line, the usual cards.
    await page.click('#anRulesResetBtn');
    const off = await page.evaluate(() => ({ line: document.getElementById('anDemoLine').classList.contains('hidden'), checked: [...document.querySelectorAll('#anStrip > div')].some(d => /Trades checked/.test(d.innerText)), tgt: anTgt(), quick: document.querySelectorAll('#anDemoQuick button').length }));
    check(off.line && off.checked && !off.tgt && off.quick === 7, 'reset to my exits: ' + JSON.stringify(off));
    // Pure: the walk across candle sizes. 1m then 15m candles; the fill is the candle the entry is in.
    const pure = await page.evaluate(() => {
      const px = { side: 'long', entry: 100, stop: 99, inMs: 600000 };
      const m = (t, h, l, c, r) => ({ t, h, l, c, r });
      const a = anWalk(px, [m(540000, 100.2, 98.5, 100, 60000), m(600000, 100.3, 99.5, 100.2, 60000), m(660000, 100.4, 99.8, 100.1, 60000), m(900000, 101.6, 100, 101.5, 900000)], Infinity);
      const b = anWalk(px, [m(600000, 100.3, 98.9, 100.2, 60000)], Infinity);
      const c = anWalk(px, [m(0, 1, 1, 1, 60000)], Infinity);
      const sc = w => { const o = tgtScore({ entry: 100, stop: 99, side: 'long', market: '' }, w, { k: '1.5R', r: 1.5 }, true, null, null); return o && [+o.r.toFixed(4), o.label]; };
      return { a: sc(a), b: sc(b), c: c.none || '' };
    });
    // a: the 98.5 dip came before the entry minute, so it doesn't count; 1.5R is reached on the 15m candle.
    check(JSON.stringify(pure.a) === '[1.5,"Target"]' && JSON.stringify(pure.b) === '[-1.0495,"SL"]' && /no candles/.test(pure.c), 'pure walk: ' + JSON.stringify(pure));
    // Pure: your exit time (an exit past midnight with no exit day is the next day; a report trade's close)
    // and the candle size the demo read at a moment (1m to 15m at 1,900 1m candles, cut to 15m; 15m to 4h likewise).
    const tm = await page.evaluate(() => {
      const inMs = istMs('2026-12-04', '22:06');
      const T = (o, a) => istStamp(anYouOutMs(o, a == null ? inMs : a));
      const px = { inMs };
      const b1 = Date.parse('2026-12-06T05:45:00+05:30'), b2 = Date.parse('2026-12-25T21:30:00+05:30');
      return [T({ date: '2026-12-04', time: '22:06', exitTime: '01:15' }), T({ date: '2026-12-04', time: '22:06', exitDate: '2026-12-07', exitTime: '09:30' }), T({ date: '2026-12-04', time: '22:06', exitTime: '' }),
        T({ rep: true, date: '2026-12-05', time: '03:40', exitDate: '2026-12-05', exitTime: '03:40' }), T({ rep: true, date: '2026-12-05', time: '' }),
        anDemoResAt(px, b1 - 60000), anDemoResAt(px, b1), anDemoResAt(px, b2 - 60000), anDemoResAt(px, b2), istStamp(NaN)];
    });
    // 22:06 IST = 16:36 UTC; 1m from 16:35 UTC for 1,900 minutes (31h40m) = 6 Dec 00:15 UTC = 05:45 IST (on a 15m line).
    // 15m from there for 1,900 x 15 minutes (19d19h) = 25 Dec 19:15 UTC, cut to 4h: 16:00 UTC = 21:30 IST.
    check(JSON.stringify(tm) === JSON.stringify(['2026-12-05 01:15', '2026-12-07 09:30', '', '2026-12-05 03:40', '', 1, 15, 15, 240, '']), 'exit time helpers: ' + JSON.stringify(tm));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Analysis: Signals-style panels and demo mode (plan TP / SL vs your exit)';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Number rows stay readable (lakky, 2026-11-08, iPad: "hard to see ... worst trade"):
// 2 across on a phone, 4 on an iPad or laptop, 8 only from 1440px; no value or line
// under it cut off or ending in "…", even for lakh-sized rupee figures; Best / worst
// shows both figures, one under the other, and the sign stays with its amount.
async function statRowsRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  for (const [name, vp, cols] of [['phone', { width: 390, height: 844 }, 2], ['iPad', { width: 1180, height: 820 }, 4], ['iPad portrait', { width: 820, height: 1180 }, 4], ['desktop', { width: 1600, height: 900 }, 8]]) {
    const ctx = await browser.newContext({ viewport: vp, timezoneId: 'Asia/Kolkata' });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(name + ' page error: ' + (e.stack || e.message)));
    try {
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(200);
      // Two big trades on the rupee book: a lakh-sized loss and a big win.
      await page.evaluate(() => {
        // On days the rupee book has no other trade (the made-up journal's crypto days), so each is its own best / worst day.
        const used = new Set(state.trades.filter(t => t.accountId === 'acc_nse').map(dayOf)), t0 = state.trades.find(t => t.accountId === 'acc_nse');
        // The first two past days with no rupee trade. Fixed odd days found none between 00:00 and
        // 05:30 IST, when the made-up journal (machine clock - 5.5h) and the page's date differ by a day.
        const free = []; for (let n = 1; free.length < 2 && n < 60; n++) { const d = iso(new Date(Date.now() - n * 864e5)); if (!used.has(d)) free.push(d); }
        state.trades.push(Object.assign({}, t0, { id: 'bigL', date: free[0], exitDate: free[0], entry: 2000, exit: 1785.0898, stop: 1990, qty: 500, direction: 'long', pnl: -107455.2, risk: 5000, r: -21.49 }));
        state.trades.push(Object.assign({}, t0, { id: 'bigW', date: free[1], exitDate: free[1], entry: 2000, exit: 2197.5309, stop: 1990, qty: 500, direction: 'long', pnl: 98765.35, risk: 5000, r: 19.75 }));
        Object.assign(state.ui, { account: 'acc_nse', allCur: 'INR', month: 'all', anPeriod: 'all', anKind: '', anChan: '', anCoins: '', anPair: '' });
        delete state.ui.anPlay;
        save(); renderAll(); switchTab('dashboard');
      });
      // Measured after the rows are fitted (they fit on the next frame).
      const read = id => page.evaluate(id => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(() => {
        const row = document.getElementById(id), cut = [];
        row.querySelectorAll('*').forEach(el => { const cs = getComputedStyle(el); if (cs.textOverflow === 'ellipsis' || el.scrollWidth > el.clientWidth + 1 && cs.overflow !== 'visible') cut.push(el.textContent.trim()); });
        const card = l => [...row.children].find(c => c.firstElementChild && c.firstElementChild.textContent.trim().toLowerCase() === l);
        const pair = c => c ? [...c.querySelectorAll('.stat-pair')].map(p => p.innerText.replace(/\s+/g, ' ').trim()) : [];
        // A sign on its own line: a line box ending in "-" or "+" inside any card.
        const lone = [...row.querySelectorAll('.mono-num, .truncate')].filter(el => el.getClientRects().length && /(^|\n)[+-]\s*(\n|$)/.test(el.innerText)).map(el => el.innerText);
        res({ cols: getComputedStyle(row).gridTemplateColumns.split(' ').length, cut, lone, net: (card('net p&l') || {}).innerText, bw: pair(card('best / worst')), bwd: pair(card('best / worst day')) });
      }))), id);
      const dash = await read('kpiRibbon');
      check(dash.cols === cols, name + ': dashboard row has ' + dash.cols + ' columns, wanted ' + cols);
      check(!dash.cut.length && !dash.lone.length, name + ': dashboard cut off: ' + JSON.stringify(dash.cut.concat(dash.lone)));
      check(dash.bwd.length === 2 && /^\+₹98,765\.35 \d+ \w+$/.test(dash.bwd[0]) && /^-₹1,07,455\.20 \d+ \w+$/.test(dash.bwd[1]), name + ': best / worst day: ' + JSON.stringify(dash.bwd));
      await page.evaluate(() => switchTab('analysis'));
      const an = await read('anStrip');
      check(an.cols === cols, name + ': analysis row has ' + an.cols + ' columns, wanted ' + cols);
      check(!an.cut.length && !an.lone.length, name + ': analysis cut off: ' + JSON.stringify(an.cut.concat(an.lone)));
      check(an.bw.length === 2 && /^\+₹98,765\.35 RELIANCE$/.test(an.bw[0]) && /^-₹1,07,455\.20 RELIANCE$/.test(an.bw[1]), name + ': best / worst: ' + JSON.stringify(an.bw));
      // Turning the iPad (or resizing the window) refits the rows.
      if (name === 'iPad') {
        await page.setViewportSize({ width: 1500, height: 900 });
        // A resize is fitted on the frame after it (a redraw before its first paint).
        await page.waitForTimeout(300);
        const wide = await read('anStrip');
        check(wide.cols === 8 && !wide.cut.length, 'iPad turned to 1500px: ' + JSON.stringify(wide));
      }
    } catch (e) {
      errs.push(name + ' threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
    }
    await ctx.close();
  }
  const label = 'Number rows readable on phone, iPad and desktop (no cut-off values, Best / worst stacked)';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// A trade goes to the alert whose entry is closest to its own (lakky, 2026-11-03).
// The real case: a BTC long at 76,449 on 31 Oct went to the 1W fib (L1 77,313) because
// the rebuilt history had replaced the live 1M fib alert he took (L2 76,355). The live
// alerts the rebuild hides are kept aside for matching, survive a reload, and stay off
// the Signals tab. Fib alerts at L1 / L2 / L4 get their own level's geometry.
async function alertPriceMatchRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  // Noon IST two days ago; the trade at 18:00 IST the same day.
  const at = Math.floor((Date.now() + 5.5 * 3600e3) / 864e5) * 864e5 - 5.5 * 3600e3 + 12 * 3600e3 - 2 * 864e5;
  const ist = ms => new Date(ms + 5.5 * 3600e3).toISOString();
  const s = ms => Math.floor(ms / 1000), tradeAt = at + 6 * 3600e3;
  const rec = (key, tf, sentMs, entry, sl, extra) => Object.assign({ market: 'crypto', symbol: 'BTCUSD', tf, price: entry + 500, kind: 'fib', plan: { side: 'long', entry, sl },
    id: key + '@' + s(sentMs), key, sent_ts: s(sentMs) }, extra || {});
  const w1L1 = 'fib|BTCUSD|1w|1|1782691200|87378.8|1|L1', m1L2 = 'fib|BTCUSD|1M|1|1667260800|126192.6|1|L2', w1L2 = 'fib|BTCUSD|1w|1|1782691200|87378.8|1|L2';
  const live = [rec(w1L1, '1w', at - 6 * 864e5, 77312.828, 67024.8125), rec(m1L2, '1M', at, 76355.37, 71362.9), rec(w1L2, '1w', tradeAt - 10 * 60e3, 74056.19, 70281.4505)];
  // The rebuild keeps the 1W L1 (at its candle's close) and has no 1M alert at all.
  const rebuilt = [Object.assign(rec(w1L1, '1w', at - 6 * 864e5 - 15 * 3600e3, 77312.828, 73242.0305), { id: w1L1 + '@' + s(at - 6 * 864e5 - 15 * 3600e3) + '|rb', rebuild: true })];
  const files = {
    'fib_trendline_alert_records.jsonl': live.map(r => JSON.stringify(r)).join('\n') + '\n',
    'fibtl_rebuild_records.jsonl': rebuilt.map(r => JSON.stringify(r)).join('\n') + '\n',
    'fibtl_rebuild_meta.json': JSON.stringify({ since: new Date(at - 30 * 864e5).toISOString(), cutoff: new Date(at + 864e5).toISOString(), built_at: new Date(at + 864e5).toISOString() })
  };
  let serve = true, hits = 0;
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (!serve || !u.includes('/scanner-runtime-state/')) return r.abort();
    hits++;
    const f = u.split('/').pop().split('?')[0];
    return r.fulfill({ status: 200, body: files[f] != null ? files[f] : f.endsWith('.json') ? '{}' : '' });
  });
  const T = ist(tradeAt);
  const trade = { id: 'trBtc', accountId: 'acc_cry', date: T.slice(0, 10), exitDate: T.slice(0, 10), time: T.slice(11, 16), exitTime: '23:30',
    symbol: 'BTCUSD', direction: 'long', entry: 76449, exit: 77986.2, stop: 0, qty: 0.005, fees: 0, leverage: 10, setup: '', rules: [], notes: '', updatedAt: new Date().toISOString() };
  const seeded = Object.assign({}, seed, { trades: seed.trades.concat([trade]),
    playbook: [{ id: 'pbf', name: 'FIB', rules: ['L1', 'L2', 'L3', 'L4'] }, { id: 'pbt', name: 'TRENDLINE', rules: ['SUPPORT', 'RESISTANCE', 'SP BROKEN', 'RT BROKEN'] }] });
  await ctx.addInitScript(x => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', x); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  const look = () => page.evaluate(() => {
    const t = state.trades.find(x => x.id === 'trBtc'), c = tradeAlertMap().trBtc, a = anTradeSetup(t, anAlertMap());
    const row = analyzeTrades(statScoped()).find(x => x.t.id === 'trBtc');
    return { fibSignals: state.signals.filter(g => g.kind === 'fib').map(g => g.key), sent: sentSigs.map(g => g.key.split('@')[0]).sort(),
      tf: c && c.sig.timeframe, rule: c && c.rule, chan: a.chan, level: a.level, setup: t.setup, ticked: Object.keys(t.playRules || {}).filter(k => t.playRules[k]).join(),
      stop: t.stop, stopSrc: t.stopSrc || '', flags: row ? row.flags : null };
  });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => sentSigs.length > 0 && state.trades.some(t => t.id === 'trBtc' && t.setup), null, { timeout: 8000 });
    const v = await look();
    check(JSON.stringify(v.fibSignals) === JSON.stringify([rebuilt[0].id]), 'Signals keep the rebuilt history only: ' + JSON.stringify(v.fibSignals));
    check(JSON.stringify(v.sent) === JSON.stringify([m1L2, w1L1, w1L2].sort()), 'live alerts the rebuild replaced are kept aside: ' + JSON.stringify(v.sent));
    check(v.tf === '1MO' && v.rule === 'L2' && v.chan === 'CRYPTO 1MO' && v.level === 'L2', 'BTC trade goes to the 1M L2 alert (closest entry): ' + JSON.stringify(v));
    check(v.setup === 'FIB' && v.ticked === 'L2', 'setup and level filled in: ' + JSON.stringify(v));
    check(v.stop === 71362.9 && v.stopSrc === 'alert' && v.flags && v.flags.indexOf('noAlert') === -1, "the matched alert's stop, and it counts as traded from an alert: " + JSON.stringify(v));
    // A reload with the scanner out of reach: the kept alerts come back from the device.
    serve = false; const before = hits;
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => sentSigs.length === 3, null, { timeout: 8000 });
    await page.waitForTimeout(2800);
    const r = await look();
    check(r.tf === '1MO' && r.chan === 'CRYPTO 1MO' && r.ticked === 'L2' && hits === before, 'after a reload, offline: ' + JSON.stringify(r) + ' reads ' + (hits - before));

    const u = await page.evaluate(() => {
      const out = {};
      // L1 / L2 / L4 alerts: geometry from their own level (the scanner's 1M levels).
      const g = fibGeom({ kind: 'fib', key: 'fib|BTCUSD|1M|1|1667260800|126192.6|1|L2@1793327605', entry: 76355.37, stop: 71362.9 });
      out.lv = g && FIB_LEVEL_KEYS.map(k => Math.round(g.levels[k]));
      out.old = fibGeom({ kind: 'fib', key: 'fib|ZECUSD|4h|1|1792339200|1367.83|2@1792810800', entry: 1192.039, stop: 1100 }).entryLevel;
      const l4 = fibGeom({ kind: 'fib', key: 'fib|ZECUSD|4h|1|1792339200|1367.83|2|L4@1792812168|rb', entry: 1156.8808, stop: 1112.93 });
      out.l4 = [l4.entryLevel, Math.round(l4.levels.L3 * 1000) / 1000, fibNearest(l4, 1158)];
      // Trendlines: a long near a short break alert is not that alert's; a touch of a line
      // that broke before the trade does not count; a live alert beats its rebuilt twin.
      const d = iso(new Date(Date.now() - 864e5)), ms = istMs(d, '09:00') / 1000;
      const tl = (id, line, side, entry, stop, time, extra) => Object.assign({ id, kind: 'trendline', key: `tl|TLX|4h|${line}|${ms - 86400}|${ms}${extra || ''}@${ms}`, date: d, time,
        symbol: 'TLX', side, entry, stop, tl: [entry, entry], timeframe: '4H', channel: 'CRYPTO 4H' });
      const idxOf = list => { const keep = state.signals; state.signals = list; try { return setupAlertIndex(); } finally { state.signals = keep; } };
      const tr = (entry, time, dir) => ({ id: 'x', symbol: 'TLXUSD', direction: dir || 'long', entry, date: d, time });
      const brk = Object.assign(tl('b', 0, 'short', 100.05, 101, '10:00', '|br'), { key: `tl|TLX|4h|0|${ms - 86400}|${ms + 1}|br@${ms}` });
      const far = tl('far', 0, 'long', 100.6, 99.6, '10:30'); far.key = far.key.replace(`|${ms - 86400}|`, `|${ms - 80000}|`);
      const c1 = classifyTrade(tr(100, '11:00'), idxOf([brk, far]));
      out.brk = c1 && c1.sig.id;
      const touch = tl('t', 0, 'long', 100.02, 99, '08:00'), broke = Object.assign(tl('b2', 0, 'short', 99.5, 100.5, '09:30', '|br')), other = tl('o', 0, 'long', 100.6, 99.6, '08:30');
      other.key = other.key.replace(`|${ms - 86400}|`, `|${ms - 90000}|`);
      out.broken = (classifyTrade(tr(100, '10:00'), idxOf([touch, broke, other])) || {}).sig;
      out.broken = out.broken && out.broken.id;
      out.beforeBreak = (classifyTrade(tr(100, '09:00'), idxOf([touch, broke, other])) || {}).sig;
      out.beforeBreak = out.beforeBreak && out.beforeBreak.id;
      const twin = Object.assign({}, touch, { id: 'rb', rb: true, time: '08:50' });
      out.twin = classifyTrade(tr(100, '10:00'), idxOf([touch, twin])).sig.id;
      // The broker's name can be longer than the scanner's: Delta MRVLBUSD, scanner MRVL.
      const mr = Object.assign(tl('m', 0, 'long', 250, 245, '08:00'), { symbol: 'MRVL', key: `tl|MRVL/USDT:USDT|4h|0|${ms - 86400}|${ms}@${ms}` });
      const cm = classifyTrade({ symbol: 'MRVLBUSD', direction: 'long', entry: 250.5, date: d, time: '09:00' }, idxOf([mr]));
      out.mrvl = cm && cm.sig.id;
      return out;
    });
    check(JSON.stringify(u.lv) === JSON.stringify([88538, 76355, 65280, 53098]), "an L2 alert's levels: " + JSON.stringify(u.lv));
    check(u.old === 'L3' && JSON.stringify(u.l4) === JSON.stringify(['L4', 1192.039, 'L4']), 'older keys and L4 keys: ' + JSON.stringify([u.old, u.l4]));
    check(u.brk === 'far', 'a long is not matched to a short break alert: ' + u.brk);
    check(u.broken === 'o' && u.beforeBreak === 't', 'a broken line no longer counts after its break: ' + JSON.stringify([u.broken, u.beforeBreak]));
    check(u.twin === 't', 'a live alert beats its rebuilt twin at the same price: ' + u.twin);
    check(u.mrvl === 'm', 'MRVLBUSD matches the scanner MRVL: ' + u.mrvl);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'trades match the alert with the closest entry, live alerts the rebuild replaced included');
  errs.forEach(e => { console.log('     ' + e); failures.push('alert price match: ' + e); });
}

// AI review: the key stays out of the synced file and backups, the period's trades
// go to (a fake) Gemini with the key, and its pros / cons / improve show in Analysis.
async function aiReviewRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const GEM = 'https://generativelanguage.googleapis.com/';
  const DELTA = 'https://api.india.delta.exchange/';
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith(GEM) && !url.href.startsWith(DELTA), r => r.abort());
  // A made-up XAIUSD long: in at 100 (stop 99) 3 days ago at 10:00 IST, out at 101 at 10:30.
  // While open: low 99.8 at 10:05, high 101.5 at 10:10. After: 104 at 11:00, low 100.5 at 12:30.
  const d3 = new Date(Date.now() + 5.5 * 3600e3 - 3 * 864e5).toISOString().slice(0, 10);
  const inMs = Date.parse(d3 + 'T10:00:00+05:30'), outMs = inMs + 30 * 60e3;
  const deltaCalls = [];
  await ctx.route(DELTA + '**', route => {
    const u = new URL(route.request().url());
    deltaCalls.push(u.searchParams.get('symbol') + ' ' + u.searchParams.get('resolution'));
    const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
    if (u.searchParams.get('symbol') !== 'XAIUSD') return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ success: true, result: [] }) });
    const out = [];
    for (let t = +u.searchParams.get('start'); t < +u.searchParams.get('end'); t += 60) {
      const ms = t * 1000, m = (ms - inMs) / 60e3;
      let h = 100.1, l = 100;
      if (m > 0 && m < 30) { h = 100.5; l = 100.2; }
      if (m === 5) l = 99.8;
      if (m === 10) h = 101.5;
      if (m >= 30) { h = 101.2; l = 100.9; }
      if (m === 60) h = 104;
      if (m === 150) l = 100.5;
      out.push({ time: t, open: l, high: h, low: l, close: h, volume: 1 });
    }
    route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ success: true, result: out.reverse() }) });
  });
  const calls = [];
  let mode = 'ok';
  await ctx.route(GEM + '**', async route => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST' } });
    calls.push({ url: req.url(), key: req.headers()['x-goog-api-key'], body: req.postData() });
    const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
    if (mode === 'quota') return route.fulfill({ status: 429, headers: cors, body: JSON.stringify({ error: { code: 429, message: 'Resource exhausted' } }) });
    if (mode === 'busy' && req.url().includes('gemini-2.5-flash:')) return route.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand.' } }) });
    if (mode === 'busy404') return route.fulfill({ status: req.url().includes('lite') ? 404 : 503, headers: cors, body: JSON.stringify({ error: { message: 'x' } }) });
    if (mode === 'allbusy') return route.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: { code: 503, message: 'high demand' } }) });
    if (mode === 'nomodel' && req.url().includes('gemini-2.5-flash')) return route.fulfill({ status: 404, headers: cors, body: JSON.stringify({ error: { code: 404, message: 'not found' } }) });
    // The connection drops ("Failed to fetch"): once, on every review call, or
    // everywhere (the reachability check too). 'slow' hangs past the time limit.
    const post = req.method() === 'POST';
    if ((mode === 'drop1' && post && calls.filter(c => c.post).length === 0) || (mode === 'dropall' && post) || mode === 'down') { calls[calls.length - 1].post = post; return route.abort('failed'); }
    if (post) calls[calls.length - 1].post = true;
    if (mode === 'slow' && post && req.url().includes('gemini-2.5-flash:')) { await new Promise(r => setTimeout(r, 1500)); return route.abort('failed').catch(() => {}); }
    if (!post && mode !== 'ok') return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ name: 'models/x' }) });
    // Each trade: XAIUSD's line (found by its number n in the prompt) is marked wrong; a number past the list,
    // and a mark that is not right / wrong / mixed, are dropped.
    const sent = (() => { try { return JSON.parse(req.postData()).contents[0].parts[0].text; } catch (e) { return ''; } })();
    const xn = +((sent.split('\n').find(l => l.includes('|XAIUSD|')) || '0|').split('|')[0]) || 0;
    const answer = { verdict: 'You cut winners early.', wrong: [{ point: 'Pullback shorts lose', proof: '-3R total' }, { point: '<b>x</b>', proof: '' }], right: [{ point: 'Breakout longs win', proof: '6 of 8 won' }], trailing: [{ point: 'Trail starts too tight', proof: 'XAIUSD went 3% on' }], vas: [{ point: 'Fib 1h shorts lose', proof: 'avg -1R' }], setup: [{ point: 'Enter at L3 only', proof: 'L3 won 4 of 5' }], rules: [{ point: 'Skip pullback shorts', proof: 'They lost most' }],
      trades: [{ n: xn, mark: 'Wrong', right: 'Alert entry', wrong: 'Closed at +1R, ran 3%' }, { n: 999, mark: 'right', right: 'x', wrong: '' }, { n: 1, mark: 'maybe', right: '', wrong: '' }] };
    route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: JSON.stringify(answer) }] } }] }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    // No key yet: a clear message and no call.
    await page.evaluate(() => { state.ui.aiPeriod = '30d'; state.ui.anSec = 'ai'; switchTab('analysis'); renderAll(); });
    await page.click('#aiRunBtn');
    check(/Gemini API key/.test(await page.innerText('#aiStatus')) && !calls.length, 'no key should ask for one');
    // Save the key in Settings.
    await page.evaluate(() => openSettings('connect'));
    await page.fill('#aiKeyInput', 'AIzaTESTKEY');
    await page.evaluate(() => saveAiKey());
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => {
      const t = todayDay(), tm = aiRange('tm'), lm = aiRange('lm'), d30 = aiRange('30d');
      const back = new Date(parseDay(tm.from)); back.setDate(back.getDate() - 1);
      return {
        badge: document.getElementById('aiKeyBadge').innerText,
        inSync: JSON.stringify(syncPayload(state)).includes('AIzaTESTKEY') || JSON.stringify(state).includes('AIzaTESTKEY'),
        tmOk: tm.from.slice(8) === '01' && tm.to === t && tm.from.slice(0, 7) === t.slice(0, 7),
        lmOk: lm.from.slice(8) === '01' && lm.to === iso(back),
        d30: d30, n30: allTrades().filter(x => dayOf(x) >= d30.from && dayOf(x) <= d30.to).length
      };
    });
    check(v.badge === 'Key saved', 'badge after saving: ' + v.badge);
    check(!v.inSync, 'the Gemini key must never be in the synced file or journal state');
    check(v.tmOk && v.lmOk, 'this / last month ranges: ' + JSON.stringify(v));
    check(calls.length === 1 && calls[0].key === 'AIzaTESTKEY' && /models\/gemini-2\.5-flash$/.test(calls[0].url), 'Save & Test should check the key once: ' + JSON.stringify(calls.map(c => c.url)));
    // The price measures, by hand from the candles above.
    const m = await page.evaluate(([d]) => {
      state.trades.push({ id: 'aiE1', accountId: 'acc_cry', date: d, exitDate: d, time: '10:00', exitTime: '10:30', symbol: 'XAIUSD', direction: 'long', entry: 100, exit: 101, stop: 99, qty: 2, fees: 0, leverage: 10, setup: 'Breakout', rules: [], notes: 'scared after a loss', tagsMistakes: [], tagsPositives: ['Trailed Stop Loss'], updatedAt: new Date().toISOString() });
      // Two VAS fib alerts: the long was taken (alert made 3R), the short skipped (-1R).
      state.signals = (state.signals || []).concat([
        { id: 'aiS1', kind: 'fib', date: d, time: '09:58', side: 'long', symbol: 'XAIUSDT', timeframe: '1h', score: '8', entry: 100, stop: 99, exit: 103, resultR: 3, outcome: 'win' },
        { id: 'aiS2', kind: 'fib', date: d, time: '14:00', side: 'short', symbol: 'XAIUSDT', timeframe: '1h', score: '6', entry: 102, stop: 103, exit: 103, resultR: -1, outcome: 'loss' }]);
      save();
      return aiPriceCheck(aiPeriodRows('30d')).then(r => r.aiE1);
    }, [d3]);
    check(m && m.mfePct === 1.5 && m.maePct === 0.2 && m.mfeU === 1.5 && m.kept === 67 && m.peakToExit === 20 && m.a1Best === 3 && m.a1Worst === 0.1 && m.a4Best === 3 && m.a4Worst === 0.5 && m.a4BestU === 3 && m.unit === 'R'
      && JSON.stringify(m.labels) === '["early_exit"]' && m.missed === 6 && m.res === 1, 'price measures: ' + JSON.stringify(m));
    check(deltaCalls.some(c => c === 'XAIUSD 1m') && deltaCalls.includes('BTCUSD 1m'), 'candles asked: ' + JSON.stringify(deltaCalls.slice(0, 5)));
    // Review.
    calls.length = 0; deltaCalls.length = 0;
    await page.evaluate(() => { state.ui.anSec = 'ai'; switchTab('analysis'); });
    await page.click('#aiRunBtn');
    await page.waitForFunction(() => document.querySelector('#aiResult [data-ai-sec]'), null, { timeout: 5000 });
    const body = calls[0] ? JSON.parse(calls[0].body) : {};
    const prompt = ((((body.contents || [])[0] || {}).parts || [])[0] || {}).text || '';
    const lines = prompt.split('\n').filter(l => /^(\d+|-)\|\d{4}-\d\d-\d\d\|/.test(l));
    check(calls.length === 1 && calls[0].key === 'AIzaTESTKEY' && /gemini-2\.5-flash:generateContent$/.test(calls[0].url), 'review call: ' + JSON.stringify(calls.map(c => c.url)));
    check(lines.length === 17 && v.n30 === 16, 'trades sent: ' + lines.length + ' of 16 + 1');
    check(!deltaCalls.some(c => c.startsWith('XAIUSD')), 'a second read of finished trades should use the saved candles: ' + JSON.stringify(deltaCalls));
    const xai = lines.find(l => l.includes('|XAIUSD|')) || '';
    check(prompt.includes('price data for 1 of 17 trades') && prompt.includes('early_exit (a winner closed') && /: 1, about 510 INR/.test(prompt) && xai.includes('|3|1|1.5|0.2|1.5R|67|20|3|0.1|3|0.5|early_exit|scared after a loss') && prompt.includes('no BTCUSD candles on Delta'), 'price check in prompt: ' + xai + ' / ' + (prompt.match(/PRICE CHECK[^\n]*\n[^\n]*/) || [''])[0]);
    check(prompt.includes('- fib: 2 alerts, result known 2, win 50%, avg 1R | taken 1: alert avg 3R, your avg 1R | skipped 1: alert avg -1R') && prompt.includes('- fib short: 1 alerts, result known 1, win 0%, avg -1R | taken 0 | skipped 1') && prompt.includes('TradingView'), 'VAS block: ' + (prompt.match(/VAS ALERTS[\s\S]{0,700}/) || [''])[0]);
    check(prompt.includes('- trailed: 1 trades, 1 wins, net 170 INR, winners kept 67% of best move, early_exit 1, gave_back 0, your avg 1R, the alert\'s own avg 3R on the same trades'), 'trailing block: ' + (prompt.match(/TRAILING SL[\s\S]{0,500}/) || [''])[0]);
    check(xai.includes('|first of day|trailed|fib 1h score 8 win|3|1|'), 'trade line alert columns: ' + xai);
    check(/^\d+\|/.test(xai) && xai.includes('|XAIUSD|long|MANUAL|||||||100|') && prompt.includes('WHO PLACED THEM: 0 of 17 trades') && !prompt.includes('BOT RULES') && lines.map(l => l.split('|')[0]).join(',') === Array.from({ length: 17 }, (_, i) => i + 1).join(','), 'numbered lines and placed_by: ' + xai + ' / ' + lines.map(l => l.split('|')[0]).join(','));
    check(prompt.includes('mark every numbered trade right, wrong or mixed') && JSON.stringify(body.generationConfig.responseSchema.required).includes('trades'), 'asks for a mark per trade');
    check(prompt.includes('Test Crypto (USD') && prompt.includes('BY SETUP') && prompt.includes('Breakout') && prompt.includes('Volume spike') && prompt.includes('FLAG MEANINGS') && !prompt.includes('AIzaTESTKEY'), 'prompt content: ' + prompt.slice(0, 400));
    check(body.generationConfig && body.generationConfig.responseMimeType === 'application/json' && body.generationConfig.responseSchema, 'asks for JSON');
    const shown = await page.innerText('#aiResult');
    check(shown.includes('You cut winners early.') && /TRAILING SL/i.test(shown) && shown.includes('XAIUSD went 3% on') && /price data for 1/.test(shown) && /2 VAS alerts/.test(shown), 'verdict and trailing shown: ' + shown.slice(0, 300));
    check(shown.includes('Breakout longs win') && shown.includes('6 of 8 won') && shown.includes('Skip pullback shorts') && shown.includes('Fib 1h shorts lose') && shown.includes('Enter at L3 only') && /WHAT WENT WRONG/i.test(shown) && /WHAT WENT RIGHT/i.test(shown) && /VAS ALERTS/i.test(shown) && /CHANGE NEXT/i.test(shown) && /17 trades \(0 by the bot\) · 1 marked/.test(shown), 'review shown: ' + shown.slice(0, 400));
    const mk = await page.evaluate(() => ({ marks: aiMarks(), row: (el => el ? [el.dataset.mark, el.innerText.replace(/\s+/g, ' ')] : null)(document.querySelector('#aiTrades [data-aitrade="aiE1"]')),
      tab: [...document.querySelectorAll('#anSecBar .tab')].map(b => b.innerText.replace(/\s+/g, ' ')).join('|'), unmarked: aiUnmarked().length, period: aiPeriodTrades().length }));
    check(Object.keys(mk.marks).length === 1 && mk.marks.aiE1 && mk.marks.aiE1.m === 'wrong' && mk.row && mk.row[0] === 'wrong' && mk.row[1].includes('Closed at +1R, ran 3%') && mk.row[1].includes('Alert entry')
      && mk.unmarked === mk.period - 1 && new RegExp('AI review ?' + mk.unmarked + '$').test(mk.tab), 'marks from the review: ' + JSON.stringify(mk));
    check(await page.$$eval('#aiResult [data-ai-sec]', els => els.length) === 6, 'six sections');
    check(shown.includes('<b>x</b>') && !(await page.$('#aiResult b')), 'AI text must be escaped');
    check(!thinkingShown(shown), 'thought parts must be dropped');
    // Survives a reload.
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(300);
    await page.evaluate(() => { state.ui.anSec = 'ai'; switchTab('analysis'); });
    check((await page.innerText('#aiResult')).includes('Breakout longs win'), 'last review should stay after reload');
    // Quota error, and the fallback model when the default is gone.
    mode = 'quota'; calls.length = 0;
    await page.click('#aiRunBtn'); await page.waitForTimeout(400);
    check(/free limit/.test(await page.innerText('#aiStatus')), 'quota message: ' + await page.innerText('#aiStatus'));
    mode = 'nomodel'; calls.length = 0;
    await page.click('#aiRunBtn');
    await page.waitForFunction(() => !aiBusy, null, { timeout: 5000 });
    check(calls.length === 2 && /gemini-flash-latest:generateContent$/.test(calls[1].url) && (await page.innerText('#aiResult')).includes('gemini-flash-latest'), 'fallback model: ' + JSON.stringify(calls.map(c => c.url)));
    // Overloaded (503): the same model is tried again, then the next one answers.
    await page.evaluate(() => { aiRetryMs = [10, 10]; });
    mode = 'busy'; calls.length = 0;
    await page.click('#aiRunBtn');
    await page.waitForFunction(() => !aiBusy, null, { timeout: 8000 });
    check(JSON.stringify(calls.map(c => c.url.replace(/^.*models\//, ''))) === JSON.stringify(['gemini-2.5-flash:generateContent', 'gemini-2.5-flash:generateContent', 'gemini-2.5-flash:generateContent', 'gemini-flash-latest:generateContent'])
      && (await page.innerText('#aiResult')).includes('gemini-flash-latest'), 'busy retry then fallback: ' + JSON.stringify(calls.map(c => c.url.replace(/^.*models\//, ''))));
    mode = 'allbusy'; calls.length = 0;
    await page.click('#aiRunBtn');
    await page.waitForFunction(() => !aiBusy, null, { timeout: 8000 });
    check(calls.length === 12 && /overloaded/.test(await page.innerText('#aiStatus')), 'all busy: ' + calls.length + ' ' + await page.innerText('#aiStatus'));
    // Busy everywhere and the lite models missing: still "overloaded", not "model not found".
    mode = 'busy404'; calls.length = 0;
    await page.click('#aiRunBtn');
    await page.waitForFunction(() => !aiBusy, null, { timeout: 8000 });
    check(calls.length === 8 && /overloaded/.test(await page.innerText('#aiStatus')), 'busy + missing lite: ' + calls.length + ' ' + await page.innerText('#aiStatus'));
    // "Failed to fetch" (lakky, 3 Nov, desktop Chrome): one dropped connection used to
    // end the review. Now a quick check that Gemini is reachable, the same model again, and it answers.
    const seq = () => JSON.stringify(calls.map(c => (c.post ? 'POST ' : 'GET ') + c.url.replace(/^.*models\//, '')));
    const runAi = async () => { calls.length = 0; await page.evaluate(() => { localStorage.removeItem('tapeAndTarget.aiReview'); renderAiResult(null); }); await page.click('#aiRunBtn'); await page.waitForFunction(() => !aiBusy, null, { timeout: 8000 }); };
    mode = 'drop1'; await runAi();
    check(seq() === JSON.stringify(['POST gemini-2.5-flash:generateContent', 'GET gemini-2.5-flash', 'POST gemini-2.5-flash:generateContent'])
      && (await page.innerText('#aiResult')).includes('Breakout longs win') && !(await page.innerText('#aiStatus')), 'one dropped connection should be retried: ' + seq() + ' ' + await page.innerText('#aiStatus'));
    // Every review call drops but Gemini answers the check: three tries in all, then "kept dropping".
    mode = 'dropall'; await runAi();
    let st = await page.innerText('#aiStatus');
    check(seq() === JSON.stringify(['POST gemini-2.5-flash:generateContent', 'GET gemini-2.5-flash', 'POST gemini-2.5-flash:generateContent', 'POST gemini-flash-latest:generateContent'])
      && /kept dropping \(Failed to fetch\)/.test(st) && !(await page.$('#aiResult [data-ai-sec]')), 'every call dropped: ' + seq() + ' ' + st);
    // Gemini can't be reached at all (blocked network): stop at once and say what to do.
    mode = 'down'; await runAi();
    st = await page.innerText('#aiStatus');
    check(seq() === JSON.stringify(['POST gemini-2.5-flash:generateContent', 'GET gemini-2.5-flash']) && /can't reach Gemini \(Failed to fetch\)/.test(st) && /VPN, ad-blocker/.test(st) && /Copy for Gemini app/.test(st), 'Gemini unreachable: ' + seq() + ' ' + st);
    // Offline: no calls wasted, and the message says so.
    // (Routed requests skip Playwright's offline switch, so the route drops them too.)
    await ctx.setOffline(true); mode = 'down'; await runAi(); await ctx.setOffline(false);
    st = await page.innerText('#aiStatus');
    check(seq() === JSON.stringify(['POST gemini-2.5-flash:generateContent']) && /You're offline/.test(st), 'offline: ' + seq() + ' ' + st);
    // A call that hangs past the limit moves to the next model instead of waiting forever.
    await page.evaluate(() => { aiTimeoutMs = 300; });
    mode = 'slow'; await runAi();
    await page.evaluate(() => { aiTimeoutMs = 150000; });
    check(seq() === JSON.stringify(['POST gemini-2.5-flash:generateContent', 'GET gemini-2.5-flash', 'POST gemini-flash-latest:generateContent'])
      && (await page.innerText('#aiResult')).includes('gemini-flash-latest'), 'hung call should time out to the next model: ' + seq() + ' ' + await page.innerText('#aiStatus'));
    // A bot trade: placed_by AUTO with the bot's own order (setup, alert entry, fill, stop, exit, R) and its rules.
    const bot = await page.evaluate(([d]) => {
      const open = istMs(d, '11:00'), close = istMs(d, '12:00');
      state.trades.push({ id: 'aiB1', accountId: 'acc_cry', date: d, exitDate: d, time: '11:00', exitTime: '12:00', symbol: 'XBTUSD', direction: 'short', entry: 50, exit: 48.5, stop: 51, qty: 1, fees: 0, leverage: 10, setup: '', rules: [], notes: '', updatedAt: new Date().toISOString() });
      state.ui.botOrders = cleanBotOrders({ list: [{ id: 'tlbreak|XBT|1d|1|2', pair: 'DELTA:XBTUSD', side: 'short', qty: 1, placed: open / 1000 - 120, fill: open / 1000 + 10, exit: close / 1000 + 10, status: 'closed', price: 50, sl: 51, kind: 'TL BR', why: 'Trail TP', setup: 'trend', lvl: '', plan: 50.1, r: 1.42 }], at: Date.now(), read: Date.now() });
      save();
      const one = botOrderOf({ id: 'fib|ETH|1d|9', pair: 'ETHUSDT', side: 'long', qty: 2, placed_ts: 100, fill_ts: 200, exit_ts: 300, status: 'closed', fill_price: 10, sl: 9, kind: 'fib', level: 'L4', plan_entry: 10.01, r: -1.05, exit_why: 'SL' });
      const p = aiReviewPrompt('30d', {});
      const line = p.text.split('\n').find(l => l.includes('|XBTUSD|')) || '';
      state.trades = state.trades.filter(t => t.id !== 'aiB1'); delete state.ui.botOrders; save();
      return { line, auto: p.auto, rules: (p.text.match(/BOT RULES[\s\S]*?bot_\* columns/) || [''])[0], one: [one.kind, one.lvl, one.plan, one.r, one.setup, aiBotSetup(one)] };
    }, [d3]);
    check(bot.auto === 1 && bot.line.includes('|XBTUSD|short|AUTO|TL with BTC trend (break)|50.1|50|51|Trail TP|1.42|50|48.5|'), 'bot trade line: ' + bot.line);
    check(bot.rules.includes('TL breaks:') && bot.rules.includes('TL with BTC trend:') && bot.rules.includes('one trade per coin') && /15R or more/.test(bot.rules), 'bot rules block: ' + bot.rules);
    check(JSON.stringify(bot.one) === JSON.stringify(['FIB', 'L4', 10.01, -1.05, '', 'fib L4']), 'bot order keeps setup, level, alert entry and R: ' + JSON.stringify(bot.one));
    // Remove.
    await page.evaluate(() => { switchTab('data'); removeAiKey(); });
    check(await page.evaluate(() => !aiCfg().key && !localStorage.getItem('tapeAndTarget.gemini')), 'key should be removed');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'AI trade review (Gemini key, prompt, pros / cons / improve)');
  errs.forEach(e => { console.log('     ' + e); failures.push('ai review: ' + e); });
}

// The reorganized layout: what sits where on each tab, and the numbers that
// moved with it (Results by broker total, the rule count in the strip, the
// calculator's book, chart labels over more than a year).
async function layoutRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const s2 = JSON.parse(JSON.stringify(seed));
  s2.accounts.push({ id: 'acc_unused', name: 'Unused', market: 'nse', currency: 'INR', startBalance: 0, updatedAt: new Date().toISOString() });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(s2));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.dismiss());
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => {
      const out = {};
      const shown = el => !!el && !el.closest('.hidden') && el.offsetHeight > 0;
      // Dashboard: the goal and today side by side at the top, then the month and its numbers, then the sections.
      state.ui.account = 'all'; state.ui.allCur = 'USD'; save(); switchTab('dashboard');
      const kids = [...document.getElementById('view-dashboard').children];
      const at = el => kids.indexOf(el.closest('#view-dashboard > *'));
      out.order = [document.getElementById('riskTodayPnl'), document.getElementById('goalTitle'), document.getElementById('activeMonthTitle'), document.getElementById('kpiRibbon'), document.getElementById('dashDesk'), document.getElementById('dashSecBar')].map(at);
      out.today = [...kids[0].children].map(c => c.querySelector('#goalTitle') ? 'goal' : c.querySelector('#riskTodayPnl') ? 'today' : '?').join('|');
      out.dash = DASH_SECS.map(x => x.label).join('|');
      // Analysis, all books: one row of sections, empty book left out, a total line.
      state.ui.anSec = 'overview'; state.ui.anPeriod = 'all'; switchTab('analysis'); renderAll();
      out.anSecs = [...document.querySelectorAll('#anSecBar button')].map(b => b.innerText).join('|');
      out.bar = [...document.querySelectorAll('#anBrokerBar [data-anbroker]')].map(b => b.innerText).join('|');
      out.lines = [...document.querySelectorAll('#anBrokers tbody tr')].map(r => r.cells[0].innerText.split(/\s/)[0] + ' ' + r.cells[2].innerText);
      out.total = [...document.querySelectorAll('#anBrokers tfoot td')].map(td => td.innerText.trim());
      const st = computeStats(allTrades().map(t => toView(t, 'USD')));
      out.want = { net: signedMoney(st.net, 'USD'), n: String(st.n) };
      out.aiShown = shown(document.getElementById('aiReviewCard'));
      out.brokersShown = shown(document.getElementById('anBrokers'));
      // The strip's "broke a rule" is the scorecard's count.
      out.strip = [...document.querySelectorAll('#anStrip > div')].find(d => /Trades checked/i.test(d.textContent)).textContent.replace(/\s+/g, ' ');
      out.score = (document.getElementById('anRules').textContent.match(/Broke at least one\S*\s*[^·]*·\s*(\d+) trades/) || [])[1];
      setAnSec('ai'); out.aiOnly = shown(document.getElementById('aiReviewCard')) && !shown(document.getElementById('anBrokers'));
      setAnSec('trades'); out.allTrades = { here: shown(document.getElementById('anAllTrades')), closed: !document.getElementById('anAllTrades').open };
      // A trade a year back: the size chart keeps the year in its labels.
      const old = Object.assign({}, state.trades[0], { id: 'old1', date: '2025-01-15', exitDate: '2025-01-15' });
      state.trades.push(old); save(); setAnSec('size'); renderAll();
      out.labels = typeof Chart === 'undefined' ? null : anChartInstance.data.labels.slice(0, 2);
      state.trades = state.trades.filter(t => t.id !== 'old1'); save();
      // Settings in three groups, Books & rules first; a link can open another.
      switchTab('data');
      out.set = [...document.querySelectorAll('#setSecBar button')].map(b => b.innerText).join('|');
      out.setBooks = shown(document.getElementById('booksList')) && !shown(document.getElementById('syncRepoInput'));
      openSettings('connect');
      out.setConnect = shown(document.getElementById('syncRepoInput')) && shown(document.getElementById('btFiles')) && !shown(document.getElementById('booksList'));
      openSettings('backup');
      out.setBackup = shown(document.getElementById('storageUsage')) && !shown(document.getElementById('syncRepoInput'));
      out.nav = document.getElementById('navTab-data').innerText;
      // Calculator: no book picked yet, so it sizes from the header's book, then the one traded last.
      delete state.calculatorSettings; state.ui.account = 'acc_cry'; save(); switchTab('calculator');
      out.calcCry = { id: calcSettings().accountId, cap: calcSettings().capital, bal: +(bookBalance(acct('acc_cry')) * fxk(acct('acc_cry'), viewCur())).toFixed(2) };
      delete state.calculatorSettings; state.ui.account = 'all'; save(); switchTab('calculator');
      const last = allTrades().slice().sort((a, b) => -byWhen(a, b))[0];
      out.calcAll = { id: calcSettings().accountId, want: last.accountId };
      calcPickAccount(''); switchTab('calculator'); renderCalculator();
      out.calcCustom = { id: calcSettings().accountId, picked: calcSettings().accountPicked };
      // A report trade's prices come from the broker's fills, when there are any.
      out.px = [tradePx({ rep: true, px: { entry: 0.2176, exit: 0.2144 } }, 'entry'), tradePx({ rep: true, px: { entry: 0.2176, exit: 0.2144 } }, 'exit'), tradePx({ rep: true }, 'entry'), tradePx({ entry: 5 }, 'entry')];
      return out;
    });
    check(JSON.stringify(v.order) === '[0,0,1,2,3,4]' && v.today === 'goal|today', 'dashboard order (goal + today, month, numbers, desk, sections): ' + JSON.stringify([v.order, v.today]));
    check(v.dash === "Equity & calendar|Day's trades|Week & grade|Time & habits", 'dashboard sections: ' + v.dash);
    check(/^Report\|Overview\|Demo vs you\|Position size\|Trades\|Market days\|AI review(\s*\d+)?$/.test(v.anSecs), 'analysis sections: ' + v.anSecs);
    check(v.bar === 'All books|Test NSE|Test Crypto' && v.lines.join(',') === 'Test 8,Test 8', 'empty book left out of Analysis: ' + JSON.stringify([v.bar, v.lines]));
    check(v.total[0] === 'Total' && v.total[1] === v.want.net && v.total[2] === v.want.n, 'results by broker total: ' + JSON.stringify([v.total, v.want]));
    check(v.brokersShown && !v.aiShown && v.aiOnly, 'AI review has its own section: ' + JSON.stringify([v.brokersShown, v.aiShown, v.aiOnly]));
    check(v.score && v.strip.includes(v.score + ' (') && v.strip.includes('broke a rule'), 'strip and scorecard agree: ' + JSON.stringify([v.strip, v.score]));
    check(v.allTrades.here && v.allTrades.closed, 'All trades folded under Trades: ' + JSON.stringify(v.allTrades));
    check(v.labels === null || (/^25-01-15/.test(v.labels[0]) && /^\d\d-\d\d-\d\d/.test(v.labels[1])), 'size chart labels over two years: ' + JSON.stringify(v.labels));
    check(v.set === 'Books & rules|Auto trade|Connections|Backup' && v.setBooks && v.setConnect && v.setBackup && v.nav === 'Settings', 'settings groups: ' + JSON.stringify([v.set, v.setBooks, v.setConnect, v.setBackup, v.nav]));
    check(v.calcCry.id === 'acc_cry' && Math.abs(v.calcCry.cap - v.calcCry.bal) < 0.005, 'calculator sizes from the header book: ' + JSON.stringify(v.calcCry));
    check(v.calcAll.id === v.calcAll.want, 'calculator on All accounts uses the book traded last: ' + JSON.stringify(v.calcAll));
    check(v.calcCustom.id === '' && v.calcCustom.picked === true, 'Custom picked by hand stays: ' + JSON.stringify(v.calcCustom));
    check(JSON.stringify(v.px) === '["0.2176","0.2144","—",5]', 'report trade prices from fills: ' + JSON.stringify(v.px));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'layout: sections per tab, broker total, strip vs scorecard, calculator book, chart years');
  errs.forEach(e => { console.log('     ' + e); failures.push('layout: ' + e); });
}
// The clean redesign (v.132): today's loss-limit bar, channel dropdown, mistake picker, tabs.
async function cleanRun(seed) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.dismiss());
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof state !== 'undefined' && state);
    const v = await page.evaluate(() => {
      const out = {};
      const now = new Date().toISOString(), d = todayDay();
      // Test Crypto (USD) has a $2.50 daily loss limit; a $1.00 loss today uses 40% of it.
      state.trades = state.trades.filter(t => !(t.accountId === 'acc_cry' && dayOf(t) === d));
      state.trades.push({ id: 'cl1', accountId: 'acc_cry', date: d, exitDate: d, time: '10:00', exitTime: '10:30', symbol: 'ETHUSD', direction: 'long', entry: 100, exit: 99.5, stop: 99, qty: 2, fees: 0, leverage: 10, pnl: -1, risk: 2, r: -0.5, updatedAt: now });
      state.ui.account = 'acc_cry'; save(); switchTab('dashboard'); renderAll();
      out.bar = document.getElementById('riskLossBar').style.width;
      out.barCls = document.getElementById('riskLossBar').className;
      out.barTxt = document.getElementById('riskLossUsedText').innerText;
      out.pnl = document.getElementById('riskTodayPnl').innerText;
      // A $2.00 loss is 80%: the bar turns amber.
      Object.assign(state.trades.find(t => t.id === 'cl1'), { exit: 99, pnl: -2, r: -1 }); renderAll();
      out.bar2 = [document.getElementById('riskLossBar').style.width, document.getElementById('riskLossBar').className];
      // Section bars are plain tabs; the open one is marked, a count sits in its own span.
      out.tabs = [...document.querySelectorAll('#dashSecBar .tab')].map(b => (b.classList.contains('on') ? '*' : '') + b.firstChild.textContent + (b.querySelector('.cnt') ? '(' + b.querySelector('.cnt').innerText + ')' : '')).join('|');
      // Signals: channels are one dropdown, empty channels left out, and picking one filters.
      const g = (id, ch) => ({ id, key: 'z|' + id, kind: 'zone', date: d, time: '09:00', symbol: 'X' + id, side: 'long', market: 'CRYPTO', timeframe: ch.split(' ')[1], channel: ch, entry: 100, stop: 99, price: 100, updatedAt: now });
      state.signals = [g('a', 'CRYPTO 1D'), g('b', 'CRYPTO 1D'), g('c', 'CRYPTO 4H')];
      state.ui.sigKind = 'zone'; state.ui.sigChan = ''; state.ui.sigPeriod = 'all'; save(); switchTab('signals'); renderAll();
      const sel = document.getElementById('sigChanSel');
      out.opts = sel ? [...sel.options].map(o => o.innerText).join('|') : null;
      out.chipsLeft = document.querySelectorAll('#sigChanBar button').length;
      sel.value = 'CRYPTO 4H'; sel.dispatchEvent(new Event('change'));
      out.chan = state.ui.sigChan;
      out.picked = document.getElementById('sigChanSel').value;
      out.kind = [...document.querySelectorAll('#sigKindBar button')].map(b => (b.classList.contains('on') ? '*' : '') + b.innerText).join('|');
      // Analysis tabs: no hand Review tab; AI review carries the count of trades Gemini has not marked.
      state.ui.account = 'all'; state.ui.anSec = 'ai'; state.ui.aiPeriod = 'tm'; save(); switchTab('analysis'); renderAll();
      out.anTabs = [...document.querySelectorAll('#anSecBar .tab')].map(b => b.firstChild.textContent + (b.querySelector('.cnt') ? '(' + b.querySelector('.cnt').innerText + ')' : '')).join('|');
      const row = document.querySelector('#aiTrades [data-aitrade="cl1"]');
      out.row = row ? [row.dataset.mark, row.innerText.replace(/\s+/g, ' ')] : null;
      let a;
      // Time & habits: one short row per half-hour slot, in time order, with a bar; tags the same way.
      state.ui.account = 'acc_cry'; state.ui.dashSec = 'habits'; save(); switchTab('dashboard'); renderAll();
      const slots = [...document.querySelectorAll('#timeOfDayContainer > .hrow')];
      out.slotTimes = slots.map(r => r.innerText.slice(0, 13));
      out.slotBars = slots.every(r => r.querySelector('.hbar > i'));
      out.habitsTall = document.querySelector('[data-dashsec="habits"]').offsetHeight;
      out.reviewOnDash = !!document.querySelector('#view-dashboard #reviewQueuePanel');
      a = slots.find(r => r.innerText.startsWith('10:00 - 10:30'));
      if (a) a.click();
      out.afterClick = state.ui.dashSec;

      out.fonts = [...new Set([...document.querySelectorAll('#view-dashboard *')].map(el => getComputedStyle(el).fontFamily.split(',')[0].replace(/"/g, '').trim()))];
      return out;
    });
    check(v.bar === '40%' && /bg-emerald-500/.test(v.barCls) && v.barTxt === '40% of $2.50' && v.pnl === '-$1.00', 'loss bar at 40%: ' + JSON.stringify([v.bar, v.barCls, v.barTxt, v.pnl]));
    check(v.bar2[0] === '80%' && /bg-amber-500/.test(v.bar2[1]), 'loss bar at 80% turns amber: ' + JSON.stringify(v.bar2));
    check(/^\*Equity & calendar\|Day's trades\|Week & grade\|Time & habits$/.test(v.tabs) && /^Report\|Overview\|Demo vs you\|Position size\|Trades\|Market days\|AI review\(\d+\)$/.test(v.anTabs), 'dashboard and analysis tabs: ' + v.tabs + ' / ' + v.anTabs);
    check(v.opts === 'All channels (3)|CRYPTO 4h (1)|CRYPTO 1D (2)' && v.chipsLeft === 0, 'channel dropdown: ' + JSON.stringify([v.opts, v.chipsLeft]));
    check(v.chan === 'CRYPTO 4H' && v.picked === 'CRYPTO 4H', 'channel picked from the dropdown: ' + JSON.stringify([v.chan, v.picked]));
    check(/^\*Zone alerts 3\|Fib alerts 0\|Trendline alerts 0\|Auto trade \d+$/.test(v.kind), 'scanner switch: ' + v.kind);
    check(v.row && v.row[0] === 'none' && v.row[1].includes('ETHUSD') && v.row[1].includes('MANUAL'), 'trade row in AI review: ' + JSON.stringify(v.row));
    check(v.slotTimes.length > 0 && v.slotTimes.every((t, i, l) => !i || l[i - 1] <= t) && v.slotBars && v.habitsTall < 900 && !v.reviewOnDash, 'time & habits compact rows: ' + JSON.stringify([v.slotTimes, v.slotBars, v.habitsTall, v.reviewOnDash]));
    check(v.afterClick === 'ledger', 'clicking a slot opens its trades: ' + v.afterClick);
    check(!v.fonts.some(f => /mono/i.test(f)), 'no monospace font left on the dashboard: ' + JSON.stringify(v.fonts));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'clean redesign: loss bar, tabs, channel dropdown, AI review row, one font');
  errs.forEach(e => { console.log('     ' + e); failures.push('clean: ' + e); });
}
// What's new: tapping the version pill opens the update log. The newest entry
// is this build's version and marked Current; versions only go down the list.
// Backup file round trip (Settings → Backup): a fresh device restores everything the file
// holds, setups included (v.206: they were left behind); junk files change nothing.
// iPhone fit (lakky, 2026-11-24: "Improve iPhone ui its it not fully optimise"). Every tab and section
// on iPhone sizes, upright and on its side, with the notch / home bar insets the home-screen app gets:
// no sideways page scroll, a short header that scrolls away, 16px boxes (iPhone zooms on smaller ones),
// buttons big enough to tap, one-line table rows, a full-screen inspector, nothing under the notch.
// iPad and desktop keep their sticky header and small boxes.
async function iphoneRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const secs = [['dashboard', 'setDashSec', ['overview', 'ledger', 'week', 'habits']], ['signals', 'setSigSec', ['alerts', 'report', 'demo', 'est', 'edge', 'vsme', 'market']], ['signals', 'setSigKind', ['fib', 'auto', 'zone']],
    ['analysis', 'setAnSec', ['report', 'overview', 'demo', 'size', 'trades', 'market', 'ai']], ['calculator', null, ['quick', 'options', 'calculator', 'ladder', 'planner']], ['data', null, ['books', 'connect', 'backup']]];
  const DEVICES = [
    ['iPhone SE', { width: 375, height: 667 }, true, { top: 20, bottom: 0, left: 0, right: 0 }],
    ['iPhone 15', { width: 393, height: 852 }, true, { top: 59, bottom: 34, left: 0, right: 0 }],
    ['iPhone Pro Max', { width: 430, height: 932 }, true, { top: 59, bottom: 34, left: 0, right: 0 }],
    ['iPhone on its side', { width: 852, height: 393 }, true, { top: 0, bottom: 21, left: 59, right: 59 }],
    ['iPad', { width: 1180, height: 820 }, false, null],
    ['desktop', { width: 1600, height: 900 }, false, null],
  ];
  for (const [name, vp, phone, inset] of DEVICES) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: phone, hasTouch: phone, timezoneId: 'Asia/Kolkata' });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(name + ' page error: ' + (e.stack || e.message)));
    // A day past its loss limit asks before the trade form opens: yes.
    page.on('dialog', d => d.accept());
    // Phones in a wide font: Inter is blocked here, and the fallback differs by machine (CI's was
    // 16px wider on the Calculator's account box), so measure in about the widest common one.
    if (phone) await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { const st = document.createElement('style'); st.textContent = ':root:not(#_) *{font-family:"DejaVu Sans",Verdana,sans-serif!important}'; document.head.appendChild(st); }));
    try {
      if (inset) { const cdp = await ctx.newCDPSession(page); await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: inset }); }
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(300);
      const upright = phone && vp.width < 640;
      // A phone that never folded a panel starts with the Analysis filters folded, like Signals'.
      const folds = await page.evaluate(() => { switchTab('analysis'); return ['anWhichPanel', 'anRulesPanel', 'sigWhichPanel'].map(id => document.getElementById(id).open); });
      check(upright ? folds.every(o => !o) : folds.every(o => o), name + ': filter panels open = ' + JSON.stringify(folds));
      const seen = { small: new Set(), zoom: new Set(), wide: [] };
      for (const [tab, setter, list] of secs) {
        for (const k of list) {
          await page.evaluate(([tab, setter, k]) => {
            if (tab === 'calculator') { switchTab('calculator'); calcUpdate({ view: k }); }
            else if (tab === 'data') openSettings(k);
            else { switchTab(tab); window[setter](k); }
          }, [tab, setter, k]);
          await page.waitForTimeout(60);
          const m = await page.evaluate(() => {
            const vw = document.documentElement.clientWidth, shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
            const zoom = [...document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=hidden]), select, textarea')]
              .filter(shown).filter(el => parseFloat(getComputedStyle(el).fontSize) < 16).map(el => el.id || el.className.slice(0, 30));
            const small = [...document.querySelectorAll('#accountsBar button, .seg button, [id$="Bar"] > button.py-1, #view-analysis button.py-0\\.5, #view-signals button.py-0\\.5')]
              .filter(shown).filter(el => el.getBoundingClientRect().height < 31.5).map(el => (el.closest('[id]') || {}).id + ' "' + el.innerText.trim().slice(0, 12) + '" ' + Math.round(el.getBoundingClientRect().height));
            // Rows in a sideways scroller: no cell's text wraps to a second line.
            const tall = [...document.querySelectorAll('.overflow-x-auto table td')].filter(shown).filter(td => getComputedStyle(td).whiteSpace !== 'nowrap').length;
            return { over: document.documentElement.scrollWidth - vw, zoom, small, tall };
          });
          const where = name + ' ' + tab + '/' + k;
          if (m.over > 0) seen.wide.push(where + ' scrolls sideways by ' + m.over + 'px');
          if (phone) {
            m.zoom.forEach(z => seen.zoom.add(tab + '/' + k + ' ' + z));
            m.small.forEach(z => seen.small.add(tab + '/' + k + ' ' + z));
          }
          if (upright) check(m.tall === 0, where + ': ' + m.tall + ' table cells still wrap');
        }
      }
      check(!seen.wide.length, seen.wide.slice(0, 5).join('; '));
      if (phone) {
        check(!seen.zoom.size, name + ': boxes under 16px (iPhone zooms on them): ' + [...seen.zoom].slice(0, 6).join('; '));
        check(!seen.small.size, name + ': buttons under 32px tall: ' + [...seen.small].slice(0, 6).join('; '));
      } else {
        // iPad and desktop are as they were: the small boxes stay small.
        const f = await page.evaluate(() => { switchTab('signals'); return parseFloat(getComputedStyle(document.getElementById('sigChanSel')).fontSize); });
        check(f < 16, name + ': Signals channel box grew to ' + f + 'px');
      }
      // Header: sticky on iPad / desktop; on a phone two short lines that scroll away, clear of the status bar.
      const h = await page.evaluate(() => { switchTab('dashboard'); window.scrollTo(0, 0); const hd = document.querySelector('header'), r = hd.getBoundingClientRect(), cs = getComputedStyle(hd);
        const bal = document.querySelector('.hdr-balbox').getBoundingClientRect(), logo = document.querySelector('.hdr-left img').getBoundingClientRect(), books = document.getElementById('accountsBar').getBoundingClientRect();
        return { pos: cs.position, h: r.height, pt: parseFloat(cs.paddingTop), sameLine: Math.abs((bal.top + bal.bottom) / 2 - (logo.top + logo.bottom) / 2) < 6, booksTop: books.top, balRight: bal.right, vw: document.documentElement.clientWidth,
          cover: parseFloat(getComputedStyle(document.body, '::before').height) || 0, padL: parseFloat(getComputedStyle(document.body).paddingLeft), padB: parseFloat(getComputedStyle(document.body).paddingBottom), logoL: logo.left }; });
      if (phone) {
        check(h.pos !== 'sticky' && h.pos !== 'fixed', name + ': header still sticks (' + h.pos + ')');
        check(h.pt >= inset.top + 9, name + ': header top padding ' + h.pt + 'px under a ' + inset.top + 'px status bar');
        check(h.cover === inset.top, name + ': status bar strip ' + h.cover + 'px, wanted ' + inset.top);
        check(h.logoL >= inset.left, name + ': logo at x=' + h.logoL + ', under the notch (' + inset.left + 'px)');
        check(h.balRight <= h.vw - inset.right, name + ': balance runs to ' + h.balRight + ' past the notch');
      } else if (vp.width >= 1440) check(h.pos === 'fixed', name + ': sidebar header not fixed (' + h.pos + ')');
      else check(h.pos === 'sticky', name + ': header no longer sticky (' + h.pos + ')');
      if (upright) {
        check(h.sameLine && h.h - h.pt <= 100, name + ': header not two short lines: ' + JSON.stringify(h));
        check(h.padB >= 68 + inset.bottom, name + ': page ends ' + h.padB + 'px above the bottom, tab bar + home bar need ' + (68 + inset.bottom));
        // Bottom tab bar clears the home bar; toasts sit above it.
        const nav = await page.evaluate(() => { toast('iPhone check'); const n = document.getElementById('mobileNav'), t = document.getElementById('toastContainer');
          return { navPadB: parseFloat(getComputedStyle(n).paddingBottom), navTop: n.getBoundingClientRect().top, toastBottom: t.getBoundingClientRect().bottom }; });
        check(nav.navPadB >= inset.bottom, name + ': tab bar ' + nav.navPadB + 'px over a ' + inset.bottom + 'px home bar');
        check(nav.toastBottom <= nav.navTop, name + ': toast at ' + nav.toastBottom + ' sits on the tab bar (top ' + nav.navTop + ')');
        // Trade inspector covers the screen; the trade form gives the date its own line.
        const sh = await page.evaluate(() => { switchTab('analysis');
          // Long notes: the middle must scroll, not push the buttons off the screen.
          openInspector(Object.assign({}, state.trades[0], { notes: 'Waited for the retest, then sized down. '.repeat(40) })); const d = document.getElementById('tradeInspectorDrawer').getBoundingClientRect();
          const edit = document.querySelector('#tradeInspectorDrawer [onclick="editActiveTrade()"]').getBoundingClientRect().bottom; closeInspector();
          openTrade(); const dt = document.getElementById('mDate').getBoundingClientRect(), tm = document.getElementById('mTime').getBoundingClientRect(); closeModalSheet();
          return { w: d.width, vw: document.documentElement.clientWidth, dateW: dt.width, timeW: tm.width, timeBelow: tm.top > dt.bottom - 1, edit, vh: innerHeight }; });
        check(sh.edit <= sh.vh - inset.bottom, name + ': inspector Edit Trade at ' + sh.edit + 'px, off a ' + sh.vh + 'px screen less the ' + inset.bottom + 'px home bar');
        check(Math.abs(sh.w - sh.vw) < 1, name + ': inspector ' + sh.w + 'px wide on a ' + sh.vw + 'px screen');
        check(sh.timeBelow && sh.dateW > sh.timeW * 1.5, name + ': trade form date not on its own line: ' + JSON.stringify(sh));
      }
      if (name === 'iPad') {
        const w = await page.evaluate(() => { openInspector(Object.assign({}, state.trades[0], { notes: 'Waited for the retest, then sized down. '.repeat(40) })); const r = document.getElementById('tradeInspectorDrawer').getBoundingClientRect().width;
          const edit = document.querySelector('#tradeInspectorDrawer [onclick="editActiveTrade()"]').getBoundingClientRect().bottom; closeInspector(); return { r, edit, vh: innerHeight }; });
        check(Math.round(w.r) === 384 && w.edit <= w.vh, 'iPad: inspector ' + JSON.stringify(w) + ', was 384px wide with Edit Trade on screen');
      }
    } catch (e) {
      errs.push(name + ' threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
    }
    await ctx.close();
  }
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  check(/<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">/.test(html) && /viewport-fit=cover/.test(html), 'home-screen app meta tags missing');
  const label = 'iPhone fit: no sideways scroll, 16px boxes, 32px buttons, short header, notch and home bar clear (iPad / desktop unchanged)';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

async function backupRestoreRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const data = Object.assign({}, seed, {
    withdrawals: [{ id: 'w1', accountId: 'acc_cry', date: seed.trades[0].date, amount: 5, note: 'bank', updatedAt: seed.savedAt }, { id: 'w2', accountId: 'acc_cry', date: seed.trades[0].date, amount: 7, kind: 'deposit', note: '', updatedAt: seed.savedAt }],
    reviews: { [seed.trades[0].date]: 'kept my stops' }, reviewsAt: { [seed.trades[0].date]: seed.savedAt },
    playbook: [{ id: 'pb1', name: 'Breakout', rules: ['Volume spike', 'Above VWAP'], updatedAt: seed.savedAt }, { id: 'pbf', name: 'FIB', rules: ['L1', 'L2', 'L3', 'L4'], levels: true, updatedAt: seed.savedAt }]
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(data));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  let accept = true;
  page.on('dialog', d => accept ? d.accept() : d.dismiss());
  const lastToast = () => page.evaluate(() => { const c = document.getElementById('toastContainer'); return c && c.lastElementChild ? c.lastElementChild.innerText : ''; });
  const restore = async (name, text) => {
    await page.setInputFiles('#restoreFileInput', { name, mimeType: 'application/json', buffer: Buffer.from(text) });
    await page.waitForTimeout(300);
  };
  const snap = () => page.evaluate(() => JSON.stringify({ t: state.trades.map(t => t.id + ':' + t.pnl).sort(), g: state.goals.map(g => g.id), p: state.playbook.map(p => p.name + '/' + p.rules.join('|') + (p.levels ? '/lv' : '')), w: (state.withdrawals || []).map(w => w.id + ':' + (w.kind || 'out') + ':' + w.amount), r: state.reviews, a: state.accounts.map(a => a.id + ':' + a.startBalance) }));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(() => switchTab('data'));
    const want = await snap();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => downloadBackupFile())]);
    const file = fs.readFileSync(await dl.path(), 'utf8');
    check(!/"keysLock"|"token"/.test(file), 'the backup holds keys or the token');
    // A fresh device: nothing in it.
    await page.evaluate(() => { state.trades = []; state.goals = []; state.playbook = []; state.withdrawals = []; state.reviews = {}; save(); renderAll(); });
    await restore('backup.json', file);
    check(await snap() === want && /restored/.test(await lastToast()), 'restored journal differs: ' + await snap() + ' vs ' + want);
    // Junk: not JSON, the wrong shape, lists that aren't lists, an empty file. Nothing changes.
    for (const [name, text, msg] of [['junk.json', '{"trades": [1, 2', /Invalid backup file/], ['other.json', '{"hello": "world"}', /not a journal backup/], ['bad.json', '{"accounts": [], "trades": [], "goals": "x"}', /not a journal backup/], ['null.json', 'null', /not a journal backup/], ['empty.json', '', /Invalid backup file/]]) {
      await restore(name, text);
      check(await snap() === want && msg.test(await lastToast()), name + ': ' + await lastToast());
    }
    // Saying no to the question keeps the journal as it is.
    accept = false;
    await restore('backup2.json', JSON.stringify(Object.assign(JSON.parse(file), { trades: [] })));
    check(await snap() === want, 'cancelled restore changed the journal');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'backup file: download, restore on a fresh device (setups too), junk files refused';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

async function whatsNewRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  for (const vp of [{ width: 1366, height: 900 }, { width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ viewport: vp });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const w = vp.width;
    try {
      const pill = page.locator('#appVerPill');
      check(await pill.isVisible(), w + 'px: version pill visible');
      await pill.click();
      const v = await page.evaluate(() => {
        const ver = document.querySelector('meta[name="app-version"]').content;
        const items = [...document.querySelectorAll('#wnBack .wn-item')];
        const box = document.getElementById('wnBox');
        const r = box ? box.getBoundingClientRect() : null;
        return {
          ver, pill: document.getElementById('appVerPill').textContent.trim(),
          first: items[0] ? items[0].querySelector('.wn-title b').innerText : null,
          firstCur: items[0] ? !!items[0].querySelector('.wn-cur') : false,
          curCount: document.querySelectorAll('#wnBack .wn-cur').length,
          sub: (document.querySelector('#wnBack .wn-sub') || {}).innerText,
          vers: CHANGELOG.map(e => e.v),
          empty: CHANGELOG.filter(e => !e.title || !e.pts || !e.pts.length).map(e => e.v),
          shown: items.length, n: CHANGELOG.length,
          fits: r ? r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight : false,
          date: items[0] ? items[0].querySelector('.wn-date').innerText : null,
        };
      });
      const num = x => { const [d, n] = x.split('.'); return [d, +n]; };
      const down = v.vers.every((x, i, l) => { if (!i) return true; const [a, an] = num(l[i - 1]), [b, bn] = num(x); return a > b || (a === b && an > bn); });
      check(v.vers[0] === v.ver, w + 'px: newest entry is this build (' + v.vers[0] + ' vs ' + v.ver + ')');
      check(v.first === v.pill && v.firstCur && v.curCount === 1, w + 'px: current marked once on the pill version: ' + JSON.stringify([v.first, v.pill, v.firstCur, v.curCount]));
      check(down && new Set(v.vers).size === v.vers.length, w + 'px: versions go down the list: ' + v.vers.join(','));
      check(v.empty.length === 0 && v.shown === v.n && v.n >= 30, w + 'px: every entry has a title and bullets: ' + JSON.stringify([v.empty, v.shown, v.n]));
      check(v.sub === 'This copy: ' + v.ver && v.fits && /^\d{1,2} [A-Z][a-z]{2} \d{4}$/.test(v.date), w + 'px: header, date and fit: ' + JSON.stringify([v.sub, v.fits, v.date]));
      await page.locator('#wnBack .wn-head button').click();
      check(await page.locator('#wnBack').count() === 0, w + 'px: Close shuts it');
      await pill.click();
      await page.keyboard.press('Escape');
      check(await page.locator('#wnBack').count() === 0, w + 'px: Escape shuts it');
      await pill.click();
      await page.mouse.click(5, vp.height - 5);
      check(await page.locator('#wnBack').count() === 0, w + 'px: tapping outside shuts it');
    } catch (e) {
      errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
    }
    await ctx.close();
  }
  const label = "what's new: version pill opens the update log";
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}
// GitHub sync card: no Branch field (always main), repo and token masked with
// neutral hints, and a connection saved by an older build keeps syncing.
async function syncSettingsRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const REPO = 'someone/private-sync', TOKEN = 'secret-token-123';
  const gh = { gets: [], puts: [], files: {} };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request(), u = new URL(req.url()), h = await req.allHeaders();
    const m = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/journal\.json$/);
    const reply = (status, data) => route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    if (!m || h.authorization !== 'Bearer ' + TOKEN) return reply(404, { message: 'Not Found' });
    if (req.method() === 'GET') {
      gh.gets.push(m[1] + '@' + u.searchParams.get('ref'));
      const f = gh.files[m[1] + '@' + u.searchParams.get('ref')];
      return f ? reply(200, { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text).toString('base64') }) : reply(404, { message: 'Not Found' });
    }
    if (req.method() === 'PUT') {
      const p = JSON.parse(req.postData() || '{}'), key = m[1] + '@' + p.branch, cur = gh.files[key];
      if (cur ? p.sha !== cur.sha : !!p.sha) return reply(409, { message: 'conflict' });
      const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8'), sha = crypto.createHash('sha1').update(text).digest('hex');
      gh.files[key] = { text, sha };
      gh.puts.push(key);
      return reply(cur ? 200 : 201, { content: { sha } });
    }
    return reply(405, { message: 'no' });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message)));
  page.on('dialog', d => d.accept());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const card = () => page.evaluate(() => {
    openSettings('connect'); renderDataView();
    const repo = document.getElementById('syncRepoInput'), tok = document.getElementById('syncTokenInput');
    const box = repo.closest('.bg-terminal-card');
    return { branch: !!document.getElementById('syncBranchInput'), text: box.innerText, html: box.innerHTML,
      repo: [repo.type, repo.value, repo.placeholder], tok: [tok.type, tok.value, tok.placeholder] };
  });
  const settle = async () => { for (let i = 0; i < 50 && await page.evaluate(() => syncBusy); i++) await page.waitForTimeout(100); };
  try {
    // A new device: empty, masked fields with plain hints; nothing names GitHub's repo or token format.
    let c = await card();
    check(!c.branch && !/\bBranch\b/.test(c.text), 'Branch field gone: ' + JSON.stringify(c.text));
    check(c.repo[0] === 'password' && c.tok[0] === 'password', 'repo and token masked: ' + JSON.stringify([c.repo, c.tok]));
    check(!/victus2034|trading-journal|github_pat/i.test(c.html), 'card shows no repo name or token hint');
    check(c.repo[2] === 'owner/repo' && c.tok[2] === 'Paste token', 'neutral hints: ' + JSON.stringify([c.repo[2], c.tok[2]]));
    // Typed in and saved: branch is main, the sync goes to main.
    await page.fill('#syncRepoInput', REPO);
    await page.fill('#syncTokenInput', TOKEN);
    await page.click('button:has-text("Save & Connect")');
    await page.waitForTimeout(300); await settle();
    let st = await page.evaluate(() => Object.assign({}, state.sync));
    check(st.repo === REPO && st.token === TOKEN && st.branch === 'main', 'saved: ' + JSON.stringify([st.repo, st.branch]));
    check(gh.puts.length === 1 && gh.puts[0] === REPO + '@main' && gh.gets.every(g => g === REPO + '@main'), 'first sync to main: ' + JSON.stringify(gh));
    // Saved values come back into the masked fields (still there, still hidden).
    c = await card();
    check(c.repo[1] === REPO && c.tok[1] === TOKEN && c.repo[0] === 'password' && !c.text.includes(REPO) && !c.text.includes(TOKEN), 'saved values kept, hidden: ' + JSON.stringify([c.repo, c.tok[0]]));
    // A connection an older build saved with no branch at all keeps syncing to main.
    await page.evaluate(([r, t]) => { const s = state.sync; state.sync = { token: t, repo: r, auto: false, lastAt: s.lastAt, lastSha: s.lastSha }; save(); }, [REPO, TOKEN]);
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(300); await settle();
    const getsBefore = gh.gets.length;
    await page.evaluate(() => { state.trades.push(Object.assign({}, state.trades[0], { id: 'tr-after-reload', notes: 'logged after reload', updatedAt: new Date().toISOString() })); save(); });
    let r = await page.evaluate(() => syncNow({ quiet: true }));
    const sent = JSON.parse(gh.files[REPO + '@main'].text).trades.some(t => t.id === 'tr-after-reload');
    check(r.ok && r.changed !== false && sent && gh.puts[gh.puts.length - 1] === REPO + '@main' && gh.gets.slice(getsBefore).every(g => g === REPO + '@main'), 'old config (no branch) syncs to main: ' + JSON.stringify([r, sent, gh.puts]));
    // Save & Connect on it fills in main; one saved on another branch keeps it, since there is no field to change it.
    await page.evaluate(() => { openSettings('connect'); renderDataView(); saveSyncSettings(); });
    await page.waitForTimeout(300); await settle();
    st = await page.evaluate(() => state.sync.branch);
    check(st === 'main', 'save fills in main: ' + st);
    await page.evaluate(() => { state.sync.branch = 'dev'; state.sync.lastSha = ''; save(); openSettings('connect'); renderDataView(); saveSyncSettings(); });
    await page.waitForTimeout(300); await settle();
    st = await page.evaluate(() => state.sync.branch);
    check(st === 'dev' && gh.gets[gh.gets.length - 1] === REPO + '@dev', 'older non-main branch kept: ' + JSON.stringify([st, gh.gets.slice(-2)]));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'GitHub sync card: no branch field, repo and token hidden, old setups keep syncing';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}
// Keys on your other devices: the Gemini key locked into journal.json with a
// passphrase, unlocked once on a new device, then kept in step; setup codes and links.
// The Delta key never goes in (its import runs on the PC), and a lock an older
// build made with the Delta key inside is resealed without it.
// Several browsers (devices) share one fake GitHub. The lock is also opened by hand
// here in Node (PBKDF2 + AES-GCM), so it is the standard cipher, not something only
// the page itself can read.
async function keysLockRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const REPO = 'someone/private-sync', TOKEN = 'github_pat_sync-token-456', PASS = 'blue tiger seven', PASS2 = 'green lamp river';
  const DKEY = 'delta-key-AAA111', DSEC = 'delta-secret-BBB222', GKEY = 'AIza-gemini-CCC333';
  const gh = { files: {}, puts: 0 };
  const ghFile = () => { const f = gh.files[REPO + '@main']; return f ? JSON.parse(f.text) : null; };
  const ghText = () => (gh.files[REPO + '@main'] || {}).text || '';
  const devices = [];
  async function device(name, opts = {}) {
    const ctx = await browser.newContext({ viewport: opts.phone ? { width: 390, height: 844 } : { width: 1366, height: 900 } });
    await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
    await ctx.route('https://api.github.com/**', async route => {
      const req = route.request(), u = new URL(req.url()), h = await req.allHeaders();
      const m = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/journal\.json$/);
      const reply = (status, data) => route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      if (!m || h.authorization !== 'Bearer ' + TOKEN) return reply(404, { message: 'Not Found' });
      const key = m[1] + '@' + (req.method() === 'GET' ? u.searchParams.get('ref') : JSON.parse(req.postData() || '{}').branch);
      if (req.method() === 'GET') {
        const f = gh.files[key];
        return f ? reply(200, { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text).toString('base64') }) : reply(404, { message: 'Not Found' });
      }
      if (req.method() === 'PUT') {
        const p = JSON.parse(req.postData() || '{}'), cur = gh.files[key];
        if (cur ? p.sha !== cur.sha : !!p.sha) return reply(409, { message: 'conflict' });
        const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8'), sha = crypto.createHash('sha1').update(text).digest('hex');
        gh.files[key] = { text, sha }; gh.puts++;
        return reply(cur ? 200 : 201, { content: { sha } });
      }
      return reply(405, { message: 'no' });
    });
    if (opts.seed) await ctx.addInitScript(([s, g]) => {
      if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); if (g) localStorage.setItem('tapeAndTarget.gemini', g); sessionStorage.setItem('seeded', '1'); }
    }, [JSON.stringify(opts.seed), opts.gemini ? JSON.stringify({ key: opts.gemini, model: '' }) : '']);
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(name + ' page error: ' + (e.stack || e.message)));
    page.on('dialog', d => d.accept());
    await page.goto(base + (opts.hash || ''), { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const dev = { ctx, page, name };
    devices.push(dev);
    return dev;
  }
  const until = async (page, fn, arg, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await page.evaluate(fn, arg)) return true; await page.waitForTimeout(100); } return false; };
  const settle = page => until(page, () => !syncBusy && !keysBusy);
  const card = page => page.evaluate(() => { openSettings('connect'); renderDataView(); const b = document.getElementById('keysBox'); return { text: b.innerText, badge: (document.getElementById('keysBadge') || {}).innerText || '' }; });
  const modal = page => page.evaluate(() => ({ open: !document.getElementById('modalSheet').classList.contains('hidden'), title: document.getElementById('modalSheetTitle').innerText, body: document.getElementById('modalSheetBody').innerText }));
  const keysOf = page => page.evaluate(() => ({ dk: (state.delta || {}).key || '', ds: (state.delta || {}).secret || '', gk: aiCfg().key }));
  const connect = async page => {
    await page.evaluate(() => { openSettings('connect'); renderDataView(); });
    await page.fill('#syncRepoInput', REPO); await page.fill('#syncTokenInput', TOKEN);
    await page.click('button:has-text("Save & Connect")');
    await page.waitForTimeout(300); await settle(page);
  };
  try {
    // ---- Device A (the PC): has the keys, turns it on ----
    const A = await device('A', { seed: Object.assign({}, seed, { delta: { key: DKEY, secret: DSEC, lastAt: '', lastFillTime: 0 } }), gemini: GKEY });
    await connect(A.page);
    let c = await card(A.page);
    check(c.badge === 'Off' && /Save keys to GitHub/.test(c.text) && /Delta and CoinDCX need nothing here/.test(c.text), 'A starts Off: ' + JSON.stringify(c));
    check(!/keysLock/.test(ghText()) && !ghText().includes(DKEY), 'nothing about keys on GitHub before it is on');
    await A.page.click('#keysBox button:has-text("Save keys to GitHub")');
    let mo = await modal(A.page);
    check(mo.open && /This device's Gemini key is locked/.test(mo.body) && !/Delta/.test(mo.body), 'create dialog names the key: ' + JSON.stringify(mo));
    await A.page.fill('#mKeysNew', 'short'); await A.page.fill('#mKeysNew2', 'short'); await A.page.click('#modalSheetSaveBtn');
    let err = await A.page.evaluate(() => document.getElementById('mKeysErr').innerText);
    check(/at least 8/.test(err) && !(await A.page.evaluate(() => state.keysLock)), 'short passphrase refused: ' + err);
    await A.page.fill('#mKeysNew', PASS); await A.page.fill('#mKeysNew2', PASS + 'x'); await A.page.click('#modalSheetSaveBtn');
    err = await A.page.evaluate(() => document.getElementById('mKeysErr').innerText);
    check(/don't match/.test(err), 'mismatch refused: ' + err);
    await A.page.fill('#mKeysNew2', PASS); await A.page.click('#modalSheetSaveBtn');
    check(await until(A.page, () => !!state.keysLock && document.getElementById('modalSheet').classList.contains('hidden')), 'lock made, dialog closed');
    await A.page.waitForTimeout(200); await settle(A.page);
    let f = ghFile();
    const text = ghText();
    check(f && f.keysLock && f.keysLock.s && f.keysLock.c && f.keysLock.n === 600000 && JSON.stringify(f.keysLock.has) === '["ai"]', 'keysLock on GitHub: ' + JSON.stringify(f && f.keysLock));
    check(![DKEY, DSEC, GKEY, PASS, TOKEN].some(x => text.includes(x)), 'no key, secret, passphrase or token in journal.json in plain text');
    // Opened by hand: PBKDF2-SHA256 600k over the passphrase, AES-256-GCM with its AAD.
    const open = (lock, pass) => {
      const u = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const k = crypto.pbkdf2Sync(pass, u(lock.s), lock.n, 32, 'sha256'), ct = u(lock.c);
      const d = crypto.createDecipheriv('aes-256-gcm', k, u(lock.i)); d.setAAD(Buffer.from('victus-keys-1')); d.setAuthTag(ct.subarray(ct.length - 16));
      return JSON.parse(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8'));
    };
    let plain = null; try { plain = open(f.keysLock, PASS); } catch (e) { errs.push('Node could not open the lock: ' + e.message); }
    check(plain && !plain.delta && plain.ai.key === GKEY && Object.keys(plain).join() === 'ai', 'lock holds the Gemini key only: ' + JSON.stringify(plain));
    let wrongOpens = true; try { open(f.keysLock, PASS2); } catch (e) { wrongOpens = false; }
    check(!wrongOpens, 'a wrong passphrase does not open it in Node either');
    const bk = await A.page.evaluate(() => [!!syncPayload(state).keysLock, 'keysLock' in backupPayload(state), JSON.stringify(state.sync).includes('"vault"')]);
    check(bk[0] && !bk[1] && bk[2], 'synced, left out of backup files, vault kept on the device: ' + JSON.stringify(bk));
    c = await card(A.page);
    check(c.badge === 'On' && /Gemini key follows you/.test(c.text), 'A shows On: ' + JSON.stringify(c));

    // ---- Device B (the iPhone home-screen app): empty, connects with repo + token ----
    const B = await device('B', { phone: true });
    c = await card(B.page);
    check(c.badge === 'New device?' && /Use setup code/.test(c.text), 'B starts as a new device: ' + JSON.stringify(c));
    await connect(B.page);
    mo = await modal(B.page);
    check(mo.open && mo.title === 'Unlock your keys' && /\(Gemini key\)/.test(mo.body), 'B is asked for the passphrase after connecting: ' + JSON.stringify(mo));
    check((await B.page.evaluate(() => state.trades.length)) === seed.trades.length, 'B pulled the journal');
    await B.page.fill('#mKeysPass', PASS2); await B.page.click('#modalSheetSaveBtn');
    await until(B.page, () => /Wrong/.test(document.getElementById('mKeysErr').innerText));
    let k = await keysOf(B.page);
    check(!k.dk && !k.gk && (await modal(B.page)).open, 'wrong passphrase fills nothing: ' + JSON.stringify(k));
    await B.page.fill('#mKeysPass', PASS); await B.page.click('#modalSheetSaveBtn');
    await until(B.page, () => document.getElementById('modalSheet').classList.contains('hidden'));
    await settle(B.page);
    k = await keysOf(B.page);
    check(!k.dk && !k.ds && k.gk === GKEY, 'B got the Gemini key and no Delta key: ' + JSON.stringify(k));
    const gc = await B.page.evaluate(() => ({ boxes: !!document.getElementById('deltaKeyInput'), form: !document.getElementById('aiKeyForm').classList.contains('hidden'),
      saved: document.getElementById('aiKeySaved').innerText, box: document.getElementById('aiKeyInput').value }));
    check(!gc.boxes && !gc.form && /Key saved/.test(gc.saved) && /Change key/.test(gc.saved) && gc.box === '', 'no Delta key boxes, Gemini key out of sight: ' + JSON.stringify(gc));
    c = await card(B.page);
    check(c.badge === 'On', 'B shows On: ' + c.badge);
    // Reload: B keeps the keys and needs no passphrase again.
    await B.page.reload({ waitUntil: 'load' }); await B.page.waitForTimeout(300);
    await B.page.evaluate(() => syncNow()); await settle(B.page);
    check(!(await modal(B.page)).open && (await keysOf(B.page)).gk === GKEY, 'after a reload: no passphrase asked, key kept');

    // ---- A changes its Gemini key (Change key opens the boxes): B picks it up, no passphrase ----
    const lockAt = f.keysLock.at;
    await A.page.evaluate(() => { openSettings('connect'); renderDataView(); });
    check(!(await A.page.isVisible('#aiKeyInput')), 'A\'s saved Gemini key box is on show');
    await A.page.click('#aiKeySaved button:has-text("Change key")');
    await A.page.fill('#aiKeyInput', 'AIza-NEW1'); await A.page.click('button:has-text("Save & Test")');
    check(await until(A.page, at => state.keysLock.at !== at && !syncBusy, lockAt), 'A wrote a new lock');
    await settle(A.page);
    check(ghFile().keysLock.at !== lockAt && !(await A.page.isVisible('#aiKeyInput')), 'new lock pushed to GitHub, box hidden again');
    await B.page.evaluate(() => syncNow({ quiet: true })); await settle(B.page);
    k = await keysOf(B.page);
    check(k.gk === 'AIza-NEW1' && !k.dk, 'B followed the new Gemini key: ' + JSON.stringify(k));
    // A key removed on B stays removed there while the lock doesn't change, and isn't removed from GitHub.
    await B.page.evaluate(() => removeAiKey());
    await B.page.evaluate(() => syncNow({ quiet: true })); await settle(B.page);
    await A.page.evaluate(() => syncNow({ quiet: true })); await settle(A.page);
    k = await keysOf(B.page);
    check(!k.gk, 'B: removed Gemini key came back: ' + JSON.stringify(k));
    plain = open(ghFile().keysLock, PASS);
    check(plain.ai && plain.ai.key === 'AIza-NEW1' && (await keysOf(A.page)).gk === 'AIza-NEW1', 'removing on B did not remove it from GitHub or A');
    // B saves its own Gemini key: A gets it.
    await B.page.evaluate(() => { openSettings('connect'); renderDataView(); });
    await B.page.fill('#aiKeyInput', 'AIza-from-phone'); await B.page.click('button:has-text("Save & Test")');
    await until(B.page, () => !!state.keysLock && !syncBusy && !keysBusy); await B.page.waitForTimeout(500); await settle(B.page);
    await A.page.evaluate(() => syncNow({ quiet: true })); await settle(A.page);
    k = await keysOf(A.page);
    check(k.gk === 'AIza-from-phone' && k.dk === DKEY, 'A followed B\'s Gemini key; its old Delta key stayed on A only: ' + JSON.stringify(k));
    check(![DKEY, DSEC].some(x => ghText().includes(x)) && !open(ghFile().keysLock, PASS).delta, 'the Delta key reached GitHub');

    // ---- Setup link: device C opens it, types the passphrase once ----
    await A.page.evaluate(() => { openSettings('connect'); renderDataView(); });
    await A.page.click('#keysBox button:has-text("Set up another device")');
    await until(A.page, () => !!document.getElementById('mShareCode'));
    const share = await A.page.evaluate(() => ({ code: document.getElementById('mShareCode').value, link: document.getElementById('mShareLink').value,
      qr: !!document.getElementById('setupQr'), body: document.getElementById('modalSheetBody').innerText,
      dark: (document.querySelector('#setupQr path').getAttribute('d').match(/M/g) || []).length }));
    check(/^VJ1\./.test(share.code) && share.link === base + '#vjsetup=' + share.code && share.qr && /home-screen app/.test(share.body), 'setup code, link and QR shown: ' + JSON.stringify(share).slice(0, 200));
    check(![TOKEN, REPO, PASS].some(x => share.code.includes(x)), 'setup code holds no plain token or repo');
    // The QR decodes back to the link (jsQR, a separate decoder).
    const qr = await A.page.evaluate(l => qrMatrix(l), share.link);
    const n = qr.length + 8, S = 4, W = n * S, px = new Uint8ClampedArray(W * W * 4);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) { const my = Math.floor(y / S) - 4, mx = Math.floor(x / S) - 4, on = my >= 0 && mx >= 0 && my < qr.length && mx < qr.length && qr[my][mx], i = (y * W + x) * 4; px[i] = px[i + 1] = px[i + 2] = on ? 0 : 255; px[i + 3] = 255; }
    const dec = jsQR(px, W, W);
    check(dec && dec.data === share.link, 'QR decodes to the link: ' + (dec ? dec.data.slice(0, 60) : 'no read'));
    check(share.dark === qr.flat().filter(Boolean).length, 'SVG draws every dark module');
    await A.page.click('#modalSheetSaveBtn');
    const C = await device('C', { phone: true, hash: '#vjsetup=' + share.code });
    mo = await modal(C.page);
    check(mo.open && mo.title === 'Set up this device' && !C.page.url().includes('vjsetup'), 'link opens the setup dialog and leaves the address bar: ' + C.page.url());
    check((await C.page.evaluate(() => document.getElementById('mSetupCode').value)) === share.code, 'code prefilled');
    await C.page.fill('#mSetupPass', PASS2); await C.page.click('#modalSheetSaveBtn');
    await until(C.page, () => /Wrong passphrase/.test(document.getElementById('mSetupErr').innerText));
    check(!(await C.page.evaluate(() => syncReady())), 'wrong passphrase: nothing connected');
    await C.page.fill('#mSetupPass', PASS); await C.page.click('#modalSheetSaveBtn');
    await until(C.page, () => document.getElementById('modalSheet').classList.contains('hidden')); await settle(C.page);
    const cs = await C.page.evaluate(() => ({ repo: state.sync.repo, token: state.sync.token, auto: state.sync.auto, trades: state.trades.length }));
    k = await keysOf(C.page);
    check(cs.repo === REPO && cs.token === TOKEN && cs.auto && cs.trades === seed.trades.length, 'C connected from the link: ' + JSON.stringify(Object.assign({}, cs, { token: cs.token === TOKEN })));
    check(!k.dk && k.gk === 'AIza-from-phone' && (await card(C.page)).badge === 'On', 'C got the key with the same passphrase: ' + JSON.stringify(k));
    // ---- Device D: the code pasted into Repository Name works too ----
    const D = await device('D', { phone: true });
    // D already has a Gemini key of its own: it keeps it, and GitHub's stays as it was.
    await D.page.evaluate(() => { aiSetCfg({ key: 'AIza-D-own', model: '' }); openSettings('connect'); renderDataView(); });
    await D.page.fill('#syncRepoInput', share.code); await D.page.click('button:has-text("Save & Connect")');
    mo = await modal(D.page);
    check(mo.open && mo.title === 'Set up this device' && !(await D.page.evaluate(() => state.sync && state.sync.repo)), 'code in the repo box opens setup, not saved as a repo name');
    await D.page.fill('#mSetupPass', PASS); await D.page.click('#modalSheetSaveBtn');
    await until(D.page, () => document.getElementById('modalSheet').classList.contains('hidden')); await settle(D.page);
    k = await keysOf(D.page);
    check((await D.page.evaluate(() => state.sync.repo)) === REPO, 'D set up from a pasted code');
    check(k.gk === 'AIza-D-own' && open(ghFile().keysLock, PASS).ai.key === 'AIza-from-phone', 'D kept its own Gemini key, GitHub kept its: ' + k.gk);
    // A damaged or cut code is turned away with a reason.
    const E = await device('E', { phone: true });
    const flip = share.code.slice(0, -5) + (share.code.slice(-5, -4) === 'A' ? 'B' : 'A') + share.code.slice(-4);
    for (const [bad, why] of [[flip, /Wrong passphrase, or the code was cut/], [share.code.slice(0, 40), /isn't a whole setup code/]]) {
      await E.page.evaluate(code => openSetupCode(code), bad);
      await E.page.fill('#mSetupPass', PASS); await E.page.click('#modalSheetSaveBtn');
      await until(E.page, () => !document.getElementById('mSetupErr').classList.contains('hidden'));
      const m2 = await E.page.evaluate(() => document.getElementById('mSetupErr').innerText);
      check(why.test(m2) && !(await E.page.evaluate(() => syncReady())), 'bad code refused: ' + m2);
      await E.page.evaluate(() => closeModalSheet());
    }

    // ---- Start over with a new passphrase on A: C asks for the new one ----
    await A.page.evaluate(() => { delete state.sync.vault; save(); renderKeysCard(); });
    c = await card(A.page);
    check(c.badge === 'Locked' && /Forgot it/.test(c.text), 'A without its saved key shows Locked: ' + JSON.stringify(c));
    // Inline unlock with a wrong passphrase, then start over.
    await A.page.fill('#keysPassInput', PASS2); await A.page.click('#keysBox button:has-text("Unlock")');
    await until(A.page, () => /Wrong/.test(document.getElementById('keysErr').innerText));
    await A.page.click('#keysBox button:has-text("Forgot it?")');
    await A.page.fill('#mKeysNew', PASS2); await A.page.fill('#mKeysNew2', PASS2); await A.page.click('#modalSheetSaveBtn');
    await until(A.page, () => document.getElementById('modalSheet').classList.contains('hidden')); await A.page.waitForTimeout(200); await settle(A.page);
    plain = open(ghFile().keysLock, PASS2);
    check(!plain.delta && plain.ai.key === 'AIza-from-phone', 'new lock under the new passphrase');
    await C.page.evaluate(() => syncNow({ quiet: true })); await settle(C.page);
    c = await card(C.page);
    check(c.badge === 'Locked' && (await keysOf(C.page)).gk === 'AIza-from-phone', 'C keeps its key and asks for the new passphrase: ' + JSON.stringify(c));
    await C.page.fill('#keysPassInput', PASS2); await C.page.click('#keysBox button:has-text("Unlock")');
    await until(C.page, () => (document.getElementById('keysBadge') || {}).innerText === 'On');
    check((await card(C.page)).badge === 'On', 'C unlocked inline with the new passphrase');

    // ---- Taken off GitHub: every device keeps its keys, nothing new arrives ----
    await A.page.evaluate(() => { openSettings('connect'); renderDataView(); });
    await A.page.click('#keysBox button:has-text("Take keys off GitHub")');
    await A.page.waitForTimeout(200); await settle(A.page);
    f = ghFile();
    check(f.keysLock && f.keysLock.off && !f.keysLock.c, 'GitHub holds only the "off" marker: ' + JSON.stringify(f.keysLock));
    await C.page.evaluate(() => syncNow({ quiet: true })); await settle(C.page);
    const cv = await C.page.evaluate(() => !!state.sync.vault);
    c = await card(C.page);
    check(!cv && c.badge === 'Off' && (await keysOf(C.page)).gk === 'AIza-from-phone', 'C forgot the passphrase key, kept its key: ' + JSON.stringify(c));
    // Off still offers Set up another device: it picks the passphrase first, then shows the code.
    check(/Set up another device/.test(c.text), 'Off shows Set up another device too: ' + JSON.stringify(c.text));
    await C.page.click('#keysBox button:has-text("Set up another device")');
    mo = await modal(C.page);
    check(mo.open && mo.title === 'Save keys to GitHub', 'it asks for a passphrase first: ' + mo.title);
    await C.page.fill('#mKeysNew', PASS); await C.page.fill('#mKeysNew2', PASS); await C.page.click('#modalSheetSaveBtn');
    check(await until(C.page, () => !!document.getElementById('mShareCode') && /^VJ1\./.test(document.getElementById('mShareCode').value)), 'then the setup code shows');
    // The push to GitHub can finish after the code shows: wait for the new lock there.
    for (let i = 0; i < 80 && !(ghFile().keysLock || {}).c; i++) await C.page.waitForTimeout(100);
    await settle(C.page);
    check((await modal(C.page)).title === 'Set up another device' && !!(ghFile().keysLock || {}).c && open(ghFile().keysLock, PASS).ai.key === 'AIza-from-phone', 'and the key is on GitHub again');
    await C.page.click('#modalSheetSaveBtn'); await settle(C.page);

    // ---- A lock from an older build, with the Delta key sealed inside ----
    const b64u = b => Buffer.from(b).toString('base64url');
    const sealOld = (salt, pass, obj, at) => {
      const u = x => Buffer.from(x, 'base64url'), k = crypto.pbkdf2Sync(pass, u(salt), 600000, 32, 'sha256'), iv = crypto.randomBytes(12);
      const ci = crypto.createCipheriv('aes-256-gcm', k, iv); ci.setAAD(Buffer.from('victus-keys-1'));
      return { v: 1, s: salt, i: b64u(iv), c: b64u(Buffer.concat([ci.update(JSON.stringify(obj)), ci.final(), ci.getAuthTag()])), n: 600000, at, has: ['delta', 'ai'] };
    };
    const putLock = lock => { const j = ghFile(); j.keysLock = lock; const t = JSON.stringify(j, null, 2); gh.files[REPO + '@main'] = { text: t, sha: crypto.createHash('sha1').update(t).digest('hex') }; };
    const OLD = { delta: { key: 'dk-OLDLOCK', secret: 'ds-OLDLOCK' }, ai: { key: 'AIza-from-phone', model: '' } };
    // C made the lock it holds (its passphrase key is open, nothing newer to read): it reseals it without Delta.
    const salt = ghFile().keysLock.s, old1 = sealOld(salt, PASS, OLD, new Date().toISOString());
    putLock(old1);
    await C.page.evaluate(l => { state.keysLock = l; state.sync.vault.at = l.at; save(); }, old1);
    await C.page.evaluate(() => syncNow({ quiet: true })); await settle(C.page);
    for (let i = 0; i < 40 && (ghFile().keysLock.has || []).includes('delta'); i++) await C.page.waitForTimeout(100);
    plain = open(ghFile().keysLock, PASS);
    check(JSON.stringify(ghFile().keysLock.has) === '["ai"]' && !plain.delta && plain.ai.key === 'AIza-from-phone' && !(await keysOf(C.page)).dk, 'C resealed the old lock without the Delta key: ' + JSON.stringify([ghFile().keysLock.has, plain]));
    // A new device unlocking an old lock: gets the Gemini key only, and the lock loses the Delta key.
    putLock(sealOld(salt, PASS, OLD, new Date(Date.now() + 1000).toISOString()));
    const F = await device('F', { phone: true });
    await connect(F.page);
    mo = await modal(F.page);
    check(mo.open && /\(Gemini key\)/.test(mo.body) && !/Delta/.test(mo.body), 'F is asked for the Gemini key only: ' + JSON.stringify(mo));
    await F.page.fill('#mKeysPass', PASS); await F.page.click('#modalSheetSaveBtn');
    await until(F.page, () => document.getElementById('modalSheet').classList.contains('hidden')); await settle(F.page);
    for (let i = 0; i < 40 && (ghFile().keysLock.has || []).includes('delta'); i++) await F.page.waitForTimeout(100);
    k = await keysOf(F.page);
    plain = open(ghFile().keysLock, PASS);
    check(!k.dk && !k.ds && k.gk === 'AIza-from-phone' && !plain.delta && JSON.stringify(ghFile().keysLock.has) === '["ai"]' && !ghText().includes('dk-OLDLOCK'), 'F: ' + JSON.stringify({ k, has: ghFile().keysLock.has }));
    // The newer of two locks wins a merge, whichever side it is on.
    const mg = await A.page.evaluate(() => {
      const L = at => ({ v: 1, s: 'c2FsdHNhbHRzYWx0c2FsdA', i: 'aXZpdml2aXZpdml2', c: 'Y2lwaGVydGV4dGNpcGhlcnRleHQ', n: 600000, at, has: ['delta'] });
      const a = mergeState(Object.assign({}, state, { keysLock: L('2026-11-02T10:00:00.000Z') }), { accounts: state.accounts, trades: [], keysLock: L('2026-11-02T09:00:00.000Z') });
      const b = mergeState(Object.assign({}, state, { keysLock: L('2026-11-02T08:00:00.000Z') }), { accounts: state.accounts, trades: [], keysLock: L('2026-11-02T09:00:00.000Z') });
      const bad = mergeState(Object.assign({}, state, { keysLock: undefined }), { accounts: state.accounts, trades: [], keysLock: { v: 1, at: 'x', s: '<script>', i: 'a', c: 'b' } });
      return [a.keysLock.at, b.keysLock.at, 'keysLock' in bad];
    });
    check(mg[0] === '2026-11-02T10:00:00.000Z' && mg[1] === '2026-11-02T09:00:00.000Z' && !mg[2], 'merge keeps the newer lock, drops a bad one: ' + JSON.stringify(mg));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  for (const d of devices) await d.ctx.close();
  const label = 'keys on other devices: locked in journal.json, unlocked once, kept in step; setup link, code and QR';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}
// Signals "Exit at": alerts re-scored at fixed targets from (fake) Delta candles,
// every number worked out by hand.
async function exitTargetRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  // A: long 100, stop 99. Fills, runs to +2.1%, then stopped. B: short 200, stop 202:
  // fills, best -0.75%, then sits; 20 4H candles later closes at 199.4 (+0.3% its way).
  const bars = { AUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101.6, 100, 101.5], [t0 + 2 * Q, 102.1, 101, 101.2], [t0 + 3 * Q, 101, 98.9, 99]], BUSD: [] };
  for (let i = 0; i < 320; i++) bars.BUSD.push(i === 0 ? [t0, 200.1, 199.8, 199.9] : i === 1 ? [t0 + Q, 200.5, 198.5, 199] : [t0 + i * Q, 200, 199, 199.4]);
  let calls = 0;
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), b = bars[u.searchParams.get('symbol')];
    if (!b) return route.abort();
    calls++;
    check(u.searchParams.get('resolution') === '15m', 'a 4H alert reads 15m candles: ' + u.href);
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop, r, mkt) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: mkt || 'CRYPTO', timeframe: '4H', channel: (mkt || 'CRYPTO') + ' 4H',
        filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('a', 'A', 'long', 100, 99, 0.9), sg('b', 'B', 'short', 200, 202, -1), sg('c', 'RELIANCE', 'long', 100, 99, 0.9, 'NSE')];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '', sigHold: '20' });
      switchTab('signals'); renderAll();
    });
    await page.waitForFunction(() => /2 of 3 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText) && !/reading/.test(document.getElementById('sigTgtCmp').innerText), null, { timeout: 10000 });
    const rows = await page.$$eval('#sigTgtCmp > div > table tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    // costs 0.0826R; SL = -1 - 0.99*0.05 - 0.0826 = -1.1321; B time exit = 0.3 - 0.0826 = 0.2174
    const want = ['Scanner 2 50% -0.10R -0.05R 0.90 -0.10%', '1R 2 100% +1.13R +0.57R ∞ +1.13%', '1.5R 2 100% +1.63R +0.82R ∞ +1.63%', '2R best 2 100% +2.13R +1.07R ∞ +2.13%', '3R 2 50% -0.91R -0.46R 0.19 -0.91%', '1% 2 100% +1.13R +0.57R ∞ +1.13%', '2% 2 100% +2.13R +1.07R ∞ +2.13%', '3% 2 50% -0.91R -0.46R 0.19 -0.91%'];
    check(JSON.stringify(rows) === JSON.stringify(want), 'compare rows:\n       ' + rows.join('\n       '));
    check(calls === 2, 'one candle read per crypto alert, none for NSE: ' + calls);
    // Pick 2R: the whole tab re-scores, and By outcome speaks in targets.
    await page.click('#sigTgtBar button[data-tgt="2R"]');
    const v = await page.evaluate(() => ({ strip: document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '), out: document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '),
      on: document.querySelector('#sigTgtCmp tr[data-tgt="2R"]').className, kept: Object.keys(tgtCache()).length, keptLocal: localStorage.getItem('tapeAndTarget.sigTgt'),
      // Pure: a candle that touches both the target and the stop counts as the stop.
      both: tgtScore({ side: 'long', entry: 100, stop: 99, timeframe: '4H', date: '2026-10-01', time: '10:00' }, tgtWalk({ side: 'long', entry: 100, stop: 99, timeframe: '4H', date: '2026-10-01', time: '10:00' }, [{ time: 1790829000, high: 100.1, low: 99.95, close: 100 }, { time: 1790829900, high: 102.5, low: 98.5, close: 100 }], 15), { r: 2 }),
      analysisSame: (() => { tgtScope = false; const o = outcomeOf({ signal: state.signals[0] }); return o.r; })() }));
    check(/What if every alert exited at 2R/.test(v.strip) && /\+2\.13R/.test(v.strip) && /100%/.test(v.strip), '2R strip: ' + v.strip);
    check(/Target 1/.test(v.out) && /Time exit 1/.test(v.out) && !/\+1R 1/.test(v.out), 'By outcome at 2R: ' + v.out);
    check(/text-amber-300/.test(v.on), 'picked row marked');
    check(v.kept === 2, 'finished candles kept on the device: ' + v.kept);
    check(v.both && v.both.label === 'SL', 'both in one candle = stop: ' + JSON.stringify(v.both));
    check(v.analysisSame === 0.9, 'outside Signals the scanner result stands: ' + v.analysisSame);
    // Without fees: each result gets its 0.0826% round trip back (NSE 0.1063%), in R = fee % / stop %.
    await page.click('#sigFeeBar button[data-nofee="1"]');
    await page.waitForFunction(() => /no fees/.test(document.getElementById('sigEdgeStrip').innerText));
    const rowsNf = await page.$$eval('#sigTgtCmp > div > table tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    const wantNf = ['Scanner 2 50% +0.07R +0.03R 1.07 +0.07%', '1R 2 100% +1.30R +0.65R ∞ +1.30%', '1.5R 2 100% +1.80R +0.90R ∞ +1.80%', '2R best 2 100% +2.30R +1.15R ∞ +2.30%', '3R 2 50% -0.75R -0.37R 0.29 -0.75%', '1% 2 100% +1.30R +0.65R ∞ +1.30%', '2% 2 100% +2.30R +1.15R ∞ +2.30%', '3% 2 50% -0.75R -0.37R 0.29 -0.75%'];
    check(JSON.stringify(rowsNf) === JSON.stringify(wantNf), 'compare rows without fees:\n       ' + rowsNf.join('\n       '));
    const nf = await page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
    check(/Total R \+2\.30R/.test(nf), '2R strip without fees: ' + nf);
    await page.click('#sigTgtNote button:last-child');
    const nfScan = await page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
    // 0.9826 - 0.9174 + 1.0063 (the NSE alert, 0.1063% fee) = 1.0715
    check(/Total R \+1\.07R/.test(nfScan) && /No fees/.test(nfScan), 'scanner results without fees: ' + nfScan);
    await page.click('#sigFeeBar button[data-nofee="0"]');
    const back = await page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
    check(!/What if/.test(back) && /Total R \+0\.80R/.test(back), 'back to scanner: ' + back);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals exit at a fixed target: re-scored by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('exit target: ' + e); });
}
// "Move SL": breakeven or a stop shift on top of a fixed Exit at, re-scored by hand.
// A: long 100, stop 99 (1%): fill close 100.1, +1.6R (low 100 = entry), +2.1R (low 101
// = +1R), then stopped at 98.9. B: short 200, stop 202: best +0.75R (high 200.5), then
// sits with highs at 200 (= entry) and closes 20 4H candles later at 199.4 (+0.3R).
async function stopMoveRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  const bars = { AUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101.6, 100, 101.5], [t0 + 2 * Q, 102.1, 101, 101.2], [t0 + 3 * Q, 101, 98.9, 99]], BUSD: [] };
  for (let i = 0; i < 320; i++) bars.BUSD.push(i === 0 ? [t0, 200.1, 199.8, 199.9] : i === 1 ? [t0 + Q, 200.5, 198.5, 199] : [t0 + i * Q, 200, 199, 199.4]);
  let calls = 0;
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const b = bars[new URL(route.request().url()).searchParams.get('symbol')];
    if (!b) return route.abort();
    calls++;
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  // A was read before Move SL (no path kept): it must be read again, once.
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.sigTgt', JSON.stringify({ 'ka|long|100|99': { m: 0.021, sl: 1, e: 0, done: 1 } })); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop, r) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('a', 'A', 'long', 100, 99, 0.9), sg('b', 'B', 'short', 200, 202, -1)];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '3R', sigNoFee: false, sigStop: { mode: 'be', beAt: 1 }, sigHold: '20' });
      // A and B are made-up coins (BUSD's real contract is $20,000), so the demo sizes them at any size
      state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false });
      switchTab('signals'); renderAll();
    });
    await page.waitForFunction(() => /2 of 2 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText) && !/reading/.test(document.getElementById('sigTgtCmp').innerText) && document.getElementById('sigStopGrid'), null, { timeout: 10000 });
    check(calls === 2, 'the old summary without a path is read again, and B once: ' + calls);
    // 3R, BE at 1R. A: armed at +1.6R, stopped at entry: 0 - 0.05 - 0.0826 = -0.1326.
    // B: never reached +1R, so as before: time exit 0.3 - 0.0826 = +0.2174. Total +0.0848.
    let st = await strip();
    check(/exited at 3R \(BE at 1R, closed after 20 candles\)/.test(st) && /Total R \+0\.08R/.test(st), '3R + BE at 1R strip: ' + st);
    const rows = await page.$$eval('#sigTgtCmp > div > table tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    // 1R: both as before (A hits 1R before the move matters; B never reaches 1R). 2R: A at +2.1R (low +1R, above entry) = +1.9174.
    const want = ['Scanner 2 50% -0.10R -0.05R 0.90 -0.10%', '1R 2 100% +1.13R +0.57R ∞ +1.13%', '1.5R 2 100% +1.63R +0.82R ∞ +1.63%', '2R best 2 100% +2.13R +1.07R ∞ +2.13%', '3R 2 50% +0.08R +0.04R 1.64 +0.08%', '1% 2 100% +1.13R +0.57R ∞ +1.13%', '2% 2 100% +2.13R +1.07R ∞ +2.13%', '3% 2 50% +0.08R +0.04R 1.64 +0.08%'];
    check(JSON.stringify(rows) === JSON.stringify(want), 'compare rows with BE at 1R:\n       ' + rows.join('\n       '));
    const out = await page.evaluate(() => document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '));
    check(/BE 1/.test(out) && /Time exit 1/.test(out), 'By outcome shows the BE exit: ' + out);
    // The grid: No move vs BE vs shifts, total R on the same alerts.
    const grid = await page.$$eval('#sigStopGrid tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    const cell = (rule, tgt) => page.$eval(`#sigStopGrid td[data-cell="${tgt}~${rule}"]`, td => td.innerText.trim()).catch(() => null);
    check(grid[0] === 'No move +1.13R +1.63R +2.13R -0.91R', 'no-move row = fixed stop (R targets with an R target): ' + grid[0]);
    // shift 1R -> +0.75R at 3R: A 0.75 - 1.0075*0.05 - 0.0826 = +0.6170; B never armed +0.2174 => +0.83R
    check(await cell('shift|1|0.75', '3R') === '+0.83R', 'shift 1R -> +0.75R at 3R: ' + await cell('shift|1|0.75', '3R'));
    // shift 1.5R -> +1R at 2R: the +2.1R candle's low is exactly +1R, so the moved stop
    // and the target share a candle: the stop. A 1 - 1.01*0.05 - 0.0826 = +0.8669; B +0.2174 => +1.08R
    check(await cell('shift|1.5|1', '2R') === '+1.08R', 'stop and target in one candle = stop: ' + await cell('shift|1.5|1', '2R'));
    // BE at 0.5R at 1R: A hits 1R first (+0.9174); B armed at +0.75R, back to entry: -0.1326 => +0.78R
    check(await cell('be|0.5', '1R') === '+0.78R', 'BE at 0.5R, 1R: ' + await cell('be|0.5', '1R'));
    // Pick SL shift 1R -> +0.75R from the bar; the whole tab follows, demo account too.
    await page.click('#sigStopBar button[data-stop="shift"]');
    const sel = await page.evaluate(() => ({ at: document.getElementById('sigStopAt').value, to: document.getElementById('sigStopTo').value, off: [...document.querySelectorAll('#sigStopTo option')].filter(o => o.disabled).map(o => o.value).join(',') }));
    check(sel.at === '1' && sel.to === '0.75' && sel.off === '1,1.25,1.5,2,2.5', 'shift defaults to 1R -> +0.75R, levels at or past the trigger off: ' + JSON.stringify(sel));
    st = await strip();
    check(/SL to \+0\.75R at 1R/.test(st) && /Total R \+0\.83R/.test(st), 'shift strip: ' + st);
    await page.evaluate(() => setSigSec('demo'));
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/i.test(document.getElementById('sigDemoOut').innerText));
    // $100 at 1%: A +0.6170R -> 100.617; B 1.00617 x 0.2174 = +0.2187 -> 100.84
    const demo = await page.evaluate(() => document.getElementById('sigDemoOut').innerText.replace(/\s+/g, ' '));
    check(/\$100\.84/.test(demo), 'demo account follows Move SL: ' + demo.slice(0, 300));
    // Raising the trigger to 0.75R keeps the level under it (0.5R).
    await page.evaluate(() => { setSigSec('edge'); setSigStop('shAt', '0.75'); });
    const raw = await page.evaluate(() => JSON.stringify(stopRaw()));
    check(raw === '{"mode":"shift","beAt":1,"shAt":0.75,"shTo":0.5,"beAtP":1,"shAtP":1,"shToP":0.5}', 'level kept under the trigger: ' + raw);
    // Scanner keeps its own rules and says so.
    await page.evaluate(() => setSigTgt(''));
    st = await strip();
    check(/Total R -0\.10R/.test(st) && /Move SL \(SL to \+0\.5R at 0\.75R\) works with a fixed Exit at/.test(st), 'scanner + Move SL note: ' + st);
    // Click a grid cell: target and stop move together.
    await page.click('#sigStopGrid td[data-cell="2R~be|1"]');
    const picked = await page.evaluate(() => ({ t: state.ui.sigTgt, s: JSON.stringify(stopRaw()) }));
    check(picked.t === '2R' && /"mode":"be","beAt":1/.test(picked.s), 'grid click sets both: ' + JSON.stringify(picked));
    // A trigger at or past an R target never fires: greyed out, warned, and in the grid the No move number in grey.
    await page.evaluate(() => setSigTgt('1.5R'));
    const offAt = await page.evaluate(() => [...document.querySelectorAll('#sigStopAt option')].filter(o => o.disabled).map(o => o.value).join(','));
    check(offAt === '1.5,2,2.5,3', 'at 1.5R, triggers from +1.5R are off: ' + offAt);
    check(!(await page.$('#sigStopWarn')), 'no warning while the trigger is under the target');
    await page.evaluate(() => setSigStop('beAt', '2'));
    const warn = await page.evaluate(() => (document.getElementById('sigStopWarn') || {}).innerText || '');
    check(/below your 1\.5R target/.test(warn), 'trigger past the target is warned: ' + warn);
    // BE at 1R / 1.5R / 2R at the 1R exit: the stop never moves, so the No move number (+1.13R), grey, not clickable.
    const nm = await page.evaluate(() => [...document.querySelectorAll('#sigStopGrid td[data-cell^="1R~"]')].map(td => ({ k: td.dataset.cell, t: td.innerText.trim(), grey: td.dataset.nomove === '1' && td.classList.contains('text-slate-500'), click: !!td.getAttribute('onclick'), tip: td.title })));
    const nmOf = k => nm.find(x => x.k === '1R~' + k) || {};
    check(nmOf('').t === '+1.13R' && ['be|1', 'be|1.5', 'be|2', 'shift|1|0.5', 'shift|2|1.5'].every(k => nmOf(k).t === '+1.13R' && nmOf(k).grey && !nmOf(k).click) && /BE at 1R starts at or past the 1R exit/.test(nmOf('be|1').tip) && /Same result as No move/.test(nmOf('be|1').tip), 'grid: a trigger at or past the target shows No move\'s number in grey: ' + JSON.stringify(nm));
    check(nmOf('be|0.5').t === '+0.78R' && !nmOf('be|0.5').grey && nmOf('be|0.5').click, 'a trigger under the target keeps its own number and click: ' + JSON.stringify(nmOf('be|0.5')));
    check(!(await page.$$eval('#sigStopGrid td', tds => tds.some(td => td.innerText.trim() === 'same'))), 'no cell reads "same" any more');
    const note = await page.$eval('#sigStopGrid', t => t.closest('div').parentElement.innerText);
    check(/Grey numbers: the move starts at or past that exit/.test(note) && /Every cell scores the same 2 alerts/.test(note), 'grid note explains the grey numbers: ' + note.slice(-400));
    // Each grey number is what the engine scores with that rule too (the trigger never fires).
    const eq = await page.evaluate(() => inSigScope(() => sigView.pairs.every(pr => { const w = tgtPath(pr.signal); if (!w) return true; return ['1R', '1.5R', '2R'].every(k => { const tg = SIG_TGTS.find(x => x.k === k), base = tgtScore(pr.signal, w, tg, false, null, null); return [stopMove('be', 2), stopMove('be', 3), stopMove('shift', 2, 1.5)].every(m => { const o = tgtScore(pr.signal, w, tg, false, m, null); return !!o === !!base && (!o || Math.abs(o.r - base.r) < 1e-12); }); }); })));
    check(eq, 'a trigger at or past the target scores exactly as No move');
    // A % target: the trigger and level are in % too, greyed out from the target up.
    await page.evaluate(() => setSigTgt('2%'));
    const pctBar = await page.evaluate(() => ({ unit: document.getElementById('sigStopAt').dataset.unit, off: [...document.querySelectorAll('#sigStopAt option')].filter(o => o.disabled).map(o => o.value).join(','), txt: document.getElementById('sigStopAt').selectedOptions[0].innerText }));
    check(pctBar.unit === '%' && pctBar.off === '2,2.5,3' && pctBar.txt === '+1%' && !(await page.$('#sigStopWarn')), '% target: trigger in %, from +2% off: ' + JSON.stringify(pctBar));
    // Pure: the path kept for a long, and outside Signals the scanner result stands.
    const pure = await page.evaluate(() => {
      const sig = { side: 'long', entry: 100, stop: 99, timeframe: '4H', date: '2026-10-01', time: '10:00' };
      const w = tgtWalk(sig, [{ time: 1790829000, high: 100.1, low: 99.95, close: 100.05 }, { time: 1790829900, high: 100.505, low: 99.8, close: 100.4 }, { time: 1790830800, high: 100.508, low: 99.9, close: 100.4 }, { time: 1790831700, high: 101.2, low: 100.3, close: 101 }, { time: 1790832600, high: 101, low: 98.5, close: 99 }], 15);
      tgtScope = false; const o = outcomeOf({ signal: state.signals[0] }).r; tgtScope = true;
      // The stop moves from the candle after the trigger: the trigger candle's own dip (-0.3R) doesn't stop it.
      const sc = tgtScore(sig, { m: 0.025, sl: 0, e: 0.02, done: 1, p: [[1.2, -0.3], [2.5, 0.4]], ta: 0.5 }, { r: 2 }, true, { at: 1, to: 0 });
      return { p: w.p, ta: w.ta, o, sc };
    });
    check(pure.sc && pure.sc.label === 'Target' && pure.sc.r === 2, 'stop moves from the next candle: ' + JSON.stringify(pure.sc));
    // fill close +0.05R; then each new best with the dip since the last (its own candle's included): +0.505R (-0.2R),
    // +0.508R (-0.1R; until v.210 merged into the next point, 0.01R steps), +1.2R (+0.3R); then stopped (-1.5R)
    check(JSON.stringify(pure.p) === '[[0.05,0.05],[0.505,-0.2],[0.508,-0.1],[1.2,0.3]]' && pure.ta === -1.5, 'path kept: ' + JSON.stringify(pure));
    check(pure.o === 0.9, 'outside Signals the scanner result stands: ' + pure.o);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals Move SL (BE / SL shift): re-scored by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('move sl: ' + e); });
}
// "Partial" (lakky, 2026-11-13: "half quantity exit and also in break even when it hit
// specific r or % it booked some sort of quantity"): a share closed at a level, or where
// Move SL fires, the rest on to the TP / stop. Same two coins as Move SL, re-scored by hand.
async function partialRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  // A long 100 / 99 (1R = 1%): fill, close +0.1R; +1.6R (low 0R); +2.1R (low +1R); stopped.
  // B short 200 / 202 (1R = 1%): fill, close +0.05R; +0.75R (high -0.25R); then +0.5R / 0R, last close +0.3R.
  const bars = { AUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101.6, 100, 101.5], [t0 + 2 * Q, 102.1, 101, 101.2], [t0 + 3 * Q, 101, 98.9, 99]], BUSD: [] };
  for (let i = 0; i < 320; i++) bars.BUSD.push(i === 0 ? [t0, 200.1, 199.8, 199.9] : i === 1 ? [t0 + Q, 200.5, 198.5, 199] : [t0 + i * Q, 200, 199, 199.4]);
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const b = bars[new URL(route.request().url()).searchParams.get('symbol')];
    if (!b) return route.abort();
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  const tot = async () => ((await strip()).match(/Total R\s*([+-]?[\d.]+R)/) || [])[1];
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop, r) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('a', 'A', 'long', 100, 99, 0.9), sg('b', 'B', 'short', 200, 202, -1)];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '2R', sigNoFee: false, sigStop: { mode: 'off' }, sigTrail: { on: false }, sigPart: {}, sigHold: '20' });
      state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false });
      switchTab('signals'); renderAll();
    });
    await page.waitForFunction(() => /2 of 2 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText) && !/reading/.test(document.getElementById('sigTgtCmp').innerText), null, { timeout: 10000 });
    // Off: 2R as before. A +2R - 0.0826 = 1.9174; B time exit 0.3 - 0.0826 = 0.2174.
    check(await tot() === '+2.13R' && !(await page.$('#sigPartAt')), 'partial off = plain 2R: ' + await tot());
    // 50% at 1R (the default level): A half at +1R, half at +2R: 1.5 - 0.0826 = 1.4174; B never reaches 1R: 0.2174.
    await page.click('#sigPartBar button[data-part="50"]');
    let st = await strip();
    check(/50% off at \+1R/.test(st) && await tot() === '+1.63R', '50% at 1R strip: ' + st);
    const sel = await page.evaluate(() => ({ at: document.getElementById('sigPartAt').value, off: [...document.querySelectorAll('#sigPartAt option')].filter(o => o.disabled).map(o => o.value).join(','), raw: JSON.stringify(partRaw()) }));
    check(sel.at === '1' && sel.off === '2,2.5,3' && sel.raw === '{"q":50,"at":1,"atP":0.5,"beQ":0}', 'levels from the 2R target up are off: ' + JSON.stringify(sel));
    const out = await page.evaluate(() => document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '));
    check(/Part \+ Target 1/.test(out) && /Time exit 1/.test(out), 'By outcome names the partial: ' + out);
    // The compare table, every target with the same partial. 1R: the level is not under it, so plain 1R: A 0.9174, B 0.2174.
    // 3R: A half at +1R, half stopped: 0.5 + 0.5 x (-1 - 0.99 x 0.05) - 0.0826 = -0.1074; B 0.2174 => +0.11R.
    const rows = await page.$$eval('#sigTgtCmp > div > table tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
    check(rows[1] === '1R 2 100% +1.13R +0.57R ∞ +1.13%' && /^3R 2 50% \+0\.11R \+0\.06R 2\.03/.test(rows[4]) && /50% off at \+1R/.test(await page.evaluate(() => document.getElementById('sigTgtCmp').innerText)), 'compare rows with 50% at 1R:\n       ' + rows.join('\n       '));
    // Level at the target without Trail TP: warned; with Trail TP it books on the way up.
    await page.evaluate(() => setSigPart('at', '2'));
    check(/below your 2R target/.test(await page.evaluate(() => (document.getElementById('sigPartWarn') || {}).innerText || '')) && await tot() === '+2.13R', 'level at the target: warned, books nothing: ' + await tot());
    await page.evaluate(() => setSigTrail('on', true));
    check(!(await page.$('#sigPartWarn')), 'with Trail TP the level is fine');
    // BE at 1R, book 50% (partial row off), 3R: A half at +1R, then the stop at entry: 0.5 + 0.5 x (0 - 0.05) - 0.0826 = 0.3924; B 0.2174.
    await page.evaluate(() => { setSigTrail('on', false); setSigPart('q', 0); setSigTgt('3R'); setSigStop('mode', 'be'); });
    check(await page.$('#sigStopBook') && !(await page.$('#anStopBook')), 'book picker in Signals\' Move SL row');
    const plainBe = await tot();
    await page.selectOption('#sigStopBook', '50');
    st = await strip();
    check(plainBe === '+0.08R' && /BE at 1R/.test(st) && /50% off at the BE trigger/.test(st) && await tot() === '+0.61R', 'BE at 1R book 50%: ' + plainBe + ' -> ' + st);
    const out2 = await page.evaluate(() => document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '));
    check(/Part \+ BE 1/.test(out2), 'By outcome: Part + BE: ' + out2);
    // Both: 75% at 0.5R, then 25% (all that is left) at the BE trigger: A closed in full, 0.375 + 0.25 - 0.0826 = 0.5424;
    // B: 75% at 0.5R, the rest a time exit: 0.375 + 0.25 x 0.3 - 0.0826 = 0.3674. Total 0.9098.
    await page.evaluate(() => { setSigPart('q', 75); setSigPart('at', 0.5); });
    check(await tot() === '+0.91R', 'never more than the whole position: ' + await tot());
    const pure = await page.evaluate(() => {
      const sig = { side: 'long', entry: 100, stop: 99 };
      const w = { m: 0.021, sl: 1, e: 0, done: 1, p: [[0.1, 0.1], [1.6, 0], [2.1, 1]], ta: -1.1 };
      const px = q => ({ q, at: 0.5, unit: 'R', beQ: 0.5 });
      return { full: tgtScore(sig, w, { r: 3 }, true, { at: 1, to: 0 }, null, px(0.75)), be: tgtScore(sig, w, { r: 3 }, true, { at: 1, to: 0 }, null, px(0)), sl: tgtScore(sig, w, { r: 3 }, true, null, null, px(0.5)),
        none: tgtScore(sig, w, { r: 3 }, true, null, null, null) };
    });
    // No fees: Partial 0.375 + 0.25; BE book: 0.5 x 1 + 0.5 x -0.05; 50% at 0.5R then stopped: 0.25 + 0.5 x -1.0495.
    check(pure.full.label === 'Partial' && Math.abs(pure.full.r - 0.625) < 1e-9 && pure.be.label === 'Part + BE' && Math.abs(pure.be.r - 0.475) < 1e-9
      && pure.sl.label === 'Part + SL' && Math.abs(pure.sl.r - (0.25 + 0.5 * (-1 - 0.99 * 0.05))) < 1e-9 && pure.none.label === 'SL', 'pure scores: ' + JSON.stringify(pure));
    // The demo account and CSV follow; Reset turns it off.
    await page.evaluate(() => { setSigPart('q', 50); setSigPart('at', 1); setSigPart('beQ', 0); setSigStop('mode', 'off'); setSigTgt('2R'); setSigSec('demo'); });
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/i.test(document.getElementById('sigDemoOut').innerText));
    // $100 at 1%: A +1.4174R -> 101.4174; B 1.014174 x 0.2174 -> 101.64
    const demo = await page.evaluate(() => document.getElementById('sigDemoOut').innerText.replace(/\s+/g, ' '));
    check(/\$101\.64/.test(demo), 'demo account follows the partial: ' + demo.slice(0, 300));
    await page.evaluate(() => setSigSec('report'));
    await page.waitForFunction(() => btLast.length > 0, null, { timeout: 10000 });
    const csv = await page.evaluate(() => { let out = null; const real = URL.createObjectURL; URL.createObjectURL = b => { out = b; return 'blob:x'; }; try { exportSigBacktestCsv(); } finally { URL.createObjectURL = real; } return out ? out.text() : ''; });
    check(/50% off at \+1R/.test(csv) && /1\.417,/.test(csv) && /Part \+ Target/.test(csv), 'CSV has the rule, R and exit: ' + csv.split('\r\n').slice(0, 3).join(' / ').slice(0, 500));
    const sum = await page.evaluate(() => document.getElementById('sigRulesSum').innerText);
    check(/50% off at \+1R/.test(sum), 'folded panel line: ' + sum);
    await page.evaluate(() => resetSigRules());
    check(await page.evaluate(() => JSON.stringify(partRaw())) === '{"q":0,"at":1,"atP":0.5,"beQ":0}', 'Reset turns Partial off');
    // % target: the level is in %.
    await page.evaluate(() => { setSigTgt('2%'); setSigPart('q', 25); });
    const pc = await page.evaluate(() => ({ unit: document.getElementById('sigPartAt').dataset.unit, txt: document.getElementById('sigPartAt').selectedOptions[0].innerText, off: [...document.querySelectorAll('#sigPartAt option')].filter(o => o.disabled).map(o => o.value).join(',') }));
    check(pc.unit === '%' && pc.txt === '+0.5%' && pc.off === '2,2.5,3', '% target: level in %: ' + JSON.stringify(pc));
    // Analysis keeps its own rules: no Partial there.
    await page.evaluate(() => { switchTab('analysis'); setAnTgt('1R'); setAnStop('mode', 'be'); });
    check(!(await page.$('#anStopBook')) && !(await page.$('#anPartBar')), 'Analysis has no partial controls');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals Partial (a share at a level / at the Move SL trigger): re-scored by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('partial: ' + e); });
}
// "Early entry" (lakky, 2026-11-15: "sometimes price just go our side just below or above our
// entry ... give little space for early entry like 0.01% to 0.2%"). Only the fill moves: the stop
// and the 2R target stay at the alert's prices. Five 4H trendline alerts at 10:00 IST on 1 Oct,
// Exit at 2R, 20 candles, fees on, re-scored by hand:
//   A long 100 / 99 (2R = 102): low 100.015 (0.015% short), then high 102.3. Fills from 0.02% (100.02).
//   B short 200 / 202 (2R = 196): high 199.95 (0.025% short), then low 195.5. Fills from 0.05% (199.9).
//   C a TL BROKEN long 50 / 49 (market entry): low 50.01, never 50. Never moved, never fills.
//   D a rebuilt long 100 / 99: low 100.9, then 100.15, then 100.6+. Its band (0.75%) is from the
//     alert's own 100 (100.75): the band candle is the 100.15 one, fills only after it: never, even
//     at 0.2% (100.2). From the early entry (100.95) it would fill on the 100.15 candle.
//   E long 100 / 99: fills (low 99.95), then 98.8: SL, a little more R with an early entry.
// Counted from the fill (adv % nearer the stop): (R x 1 - adv) / (1 + adv) - 0.0826 / the fill's stop %,
// R = 2 (Target) or -1 - 0.99 x 0.05 (SL, 0.05% slippage). A at 0.02%: 1.98 / 1.02 - 0.0826 / 1.0198 = 1.8602.
async function earlyEntryRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900, N = 330;
  const series = (first, rest) => Array.from({ length: N }, (_, i) => [t0 + i * Q].concat(i < first.length ? first[i] : rest));
  const bars = {
    AUSD: series([[100.3, 100.015, 100.2], [101.2, 100.1, 101.1], [102.3, 101, 102.2]], [102.3, 101.9, 102.1]),
    BUSD: series([[199.95, 199, 199.2], [199.5, 197.5, 197.6], [197.8, 195.5, 195.6]], [196, 195.4, 195.6]),
    CUSD: series([], [50.5, 50.01, 50.2]),
    DUSD: series([[101.2, 100.9, 101], [100.8, 100.15, 100.5]], [101, 100.6, 100.8]),
    EUSD: series([[100.5, 99.95, 100.3], [100.4, 98.8, 98.9]], [99, 98.5, 98.8])
  };
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const q = new URL(route.request().url()).searchParams, b = bars[q.get('symbol')];
    if (!b) return route.abort();
    const a = +q.get('start'), z = +q.get('end');
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.filter(x => x[0] >= a && x[0] <= z).map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  const tot = async () => ((await strip()).match(/Total R\s*([+-]?[\d.]+R)/) || [])[1];
  // Until the walks for this setting are read and drawn.
  const settle = async () => {
    for (let i = 0; i < 80; i++) {
      await page.waitForTimeout(100);
      if (!(await page.evaluate(() => tgtBusy || tgtQ.length > 0 || !!document.getElementById('sigNotFinal')))) { await page.evaluate(() => renderSignalsTable()); await page.waitForTimeout(150); if (!(await page.evaluate(() => tgtBusy || tgtQ.length > 0))) return; }
    }
  };
  const rows = () => page.evaluate(() => withOutcomeCache(() => inSigScope(() => Object.fromEntries(sigView.pairs.map(pr => { const o = outcomeOf(pr); return [pr.signal.symbol, [tgtFilled(pr), o ? +o.r.toFixed(4) : null, signalEntry(pr.signal)]]; })))));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, side, entry, stop, more) => Object.assign({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: id, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: false, outcome: '', hasReportR: true, price: entry, stop, entry }, more || {});
      state.signals = [sg('A', 'long', 100, 99), sg('B', 'short', 200, 202), sg('C', 'long', 50, 49, { key: 'tl|CUSD|4h|0|1|2|br' }), sg('D', 'long', 100, 99, { rb: true }),
        sg('E', 'long', 100, 99, { filled: true, outcome: 'SL', resultR: -1 })];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '', sigNoFee: false, sigStop: { mode: 'off' }, sigTrail: { on: false }, sigPart: {}, sigSl: {}, sigHold: '20', sigEarly: 0 });
      switchTab('signals'); renderAll();
    });
    // Picked on Scanner exits: an early entry needs a fixed target, so it sets 1R (like SL).
    await page.click('#sigEarlyBar button[data-early="0.05"]');
    check(await page.evaluate(() => state.ui.sigTgt === '1R' && earlyRaw() === 0.05), 'early entry on Scanner sets Exit at 1R');
    await page.evaluate(() => { setSigTgt('2R'); setSigEarly(0); });
    await settle();
    let r = await rows();
    check(await tot() === '-1.13R' && r.A[0] === false && r.B[0] === false && r.E[1] === -1.1321, 'off: only E fills, -1.1321: ' + await tot() + ' ' + JSON.stringify(r));
    await page.evaluate(() => setSigEarly(0.01));
    await settle();
    r = await rows();
    check(r.A[0] === false && r.B[0] === false && r.E[1] === -1.1308 && Math.abs(r.E[2] - 100.01) < 1e-9, '0.01%: A and B still short, E -1.1308 from 100.01: ' + JSON.stringify(r));
    await page.click('#sigEarlyBar button[data-early="0.02"]');
    await settle();
    r = await rows();
    check(await tot() === '+0.73R' && r.A[1] === 1.8602 && r.B[0] === false && r.E[1] === -1.1295, '0.02%: A fills at 100.02 (+1.8602), B still short: ' + await tot() + ' ' + JSON.stringify(r));
    await page.click('#sigEarlyBar button[data-early="0.05"]');
    await settle();
    r = await rows();
    check(await tot() === '+2.43R' && r.A[1] === 1.7784 && r.B[1] === 1.7785 && Math.abs(r.B[2] - 199.9) < 1e-9 && r.E[1] === -1.1258, '0.05%: A, B targets, E -1.1258: ' + await tot() + ' ' + JSON.stringify(r));
    // C (market entry) and D (band from its own entry) never fill, even at 0.2%; C keeps its entry.
    check(r.C[0] === false && r.C[2] === 50 && r.D[0] === false, 'break and rebuilt alerts at 0.05%: ' + JSON.stringify([r.C, r.D]));
    const st = await strip();
    check(/entry 0\.05% early/.test(st), 'strip names the early entry: ' + st);
    check(/entry 0\.05% early/.test(await page.evaluate(() => document.getElementById('sigRulesSum').innerText)), 'folded panel line');
    await page.evaluate(() => setSigSec('alerts'));
    const tb = await page.evaluate(() => document.getElementById('signalsTableBody').innerText.replace(/\s+/g, ' '));
    check((tb.match(/early 0\.05%/g) || []).length === 4, 'table rows tag the 4 early entries (not the break): ' + tb.slice(0, 400));
    await page.evaluate(() => setSigSec('edge'));
    await page.evaluate(() => setSigEarly(0.2));
    await settle();
    r = await rows();
    check(r.A[1] === 1.431 && r.B[1] === 1.4313 && r.E[1] === -1.1102 && r.C[0] === false && r.D[0] === false && Math.abs(r.D[2] - 100.2) < 1e-9, '0.2%: A, B still at the 2R prices (1.8 / 1.2); C, D never: ' + JSON.stringify(r));
    // The pure score: the plan walked at the alert's entry, counted on the fill. No fees: 2R at 0.05% on a 1% stop = 1.95 / 1.05.
    const pure = await page.evaluate(() => { const w = { m: 0.021, sl: 0, e: 0.021, done: 1, p: [[2.1, 0.1]], ta: 1 };
      return [tgtScore({ side: 'long', entry: 100.05, eeBase: 100, eePct: 0.05, stop: 99 }, w, { r: 2 }, true), tgtScore({ side: 'long', entry: 100, stop: 99 }, w, { r: 2 }, true)]; });
    check(pure[0] && Math.abs(pure[0].r - 1.95 / 1.05) < 1e-12 && pure[0].label === 'Target' && pure[1].r === 2, 'pure score: ' + JSON.stringify(pure));
    // CSV names the rule; Reset turns it off.
    await page.evaluate(() => setSigSec('report'));
    await page.waitForFunction(() => btLast.length > 0, null, { timeout: 10000 });
    const csv = await page.evaluate(() => { let out = null; const real = URL.createObjectURL; URL.createObjectURL = b => { out = b; return 'blob:x'; }; try { exportSigBacktestCsv(); } finally { URL.createObjectURL = real; } return out ? out.text() : ''; });
    check(/entry 0\.2% early/.test(csv), 'CSV has the rule: ' + csv.split('\r\n').slice(0, 2).join(' / ').slice(0, 300));
    check(await page.evaluate(() => bsSnap().sigEarly === 0.2 && BS_DIMS.some(d => d.id === 'early' && d.opts().length === 7)), 'Best settings tries every early entry');
    await page.evaluate(() => resetSigRules());
    check(await page.evaluate(() => earlyRaw() === 0 && sigRulesDefault()), 'Reset turns Early entry off');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals Early entry (0.01-0.2% before the level): re-scored by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('early entry: ' + e); });
}
// "SL" (lakky, 2026-11-10: "so many ways to see sl ... below or above candle, wick"):
// each alert played with another stop, re-scored by hand. Two 4H trendline alerts at
// 10:00 IST (04:30 UTC) on 1 Oct. 4H candles before it (newest first; the 04:00 UTC one
// is still forming and must be ignored):
//   A long 100 (alert SL 99, 1%): 00:00 low 99.6 body 100.4 · 20:00 low 98.8 body 99.8 ·
//     16:00 low 98.6 body 99.2. At 0.75%+ (99.25): wick 98.8 (1.2%), body 99.2 (0.8%).
//   B short 200 (alert SL 202, 1%): 00:00 high 201 body 199.8 · 20:00 high 201.8 body 201 ·
//     16:00 high 202.4 body 201.6. At 0.75%+ (201.5): wick 201.8 (0.9%), body 201.6 (0.8%).
// 15m walk: A fills, +1.6% (high 101.6), +2.1% (high 102.1), then low 98.5 (every stop).
// B fills, -1.25% (low 197.5), then high 202.5 (every stop).
// Wick / body SL look at the 300 candles closed before the alert (lakky, 2026-11-23 audit: an alert in the middle
// of a candle got 299, so AVAX's body 300 candles back was missed and the trade had no stop). A lookup kept by an
// older build ("slc|") is dropped and read again.
async function slcLookbackRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const H4 = 14400, c0 = Date.parse('2026-10-01T00:00:00Z') / 1000; // the alert: 10:00 IST = 04:30 UTC, in the 04:00 candle
  // Closed candles c0 (1st back) ... c0 - 309 H4; lows 101 except the 300th back (95) and the 301st (90); the forming one 80.
  const rows = [[c0 + H4, 100, 102, 80, 100]];
  for (let i = 0; i < 310; i++) rows.push([c0 - i * H4, 102, 103, i === 299 ? 95 : i === 300 ? 90 : 101, 102]);
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), a = +u.searchParams.get('start'), b = +u.searchParams.get('end');
    const body = u.searchParams.get('resolution') === '4h' ? rows.filter(x => x[0] >= a && x[0] <= b).map(([time, open, high, low, close]) => ({ time, open, high, low, close })) : [];
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: body }) });
  });
  await ctx.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.sigTgt', JSON.stringify({ 'slc|kz|long|4H': { n: 299, w: [101], b: [102] } })); sessionStorage.setItem('seeded', '1'); } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady, null, { timeout: 15000 });
    const r = await page.evaluate(async () => {
      const g = { key: 'kz', symbol: 'ZUSD', side: 'long', timeframe: '4H', date: '2026-10-01', time: '10:00' };
      const old = Object.keys(tgtCache()).filter(k => k.indexOf('slc|') === 0);
      return { old, key: slcKey(g), st: await slcOne(g) };
    });
    check(!r.old.length, 'an older build\'s lookup is dropped: ' + JSON.stringify(r.old));
    check(r.key === 'slc2|kz|long|4H', 'kept under the new key: ' + r.key);
    check(r.st.n === 300 && JSON.stringify(r.st.w) === '[101,95]', '300 closed candles, the 300th back in, the 301st and the forming one out: ' + JSON.stringify(r.st));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n')[0]);
  }
  await ctx.close();
  const label = 'Wick / body SL: the 300 candles closed before the alert; old lookups read again';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

async function slTypeRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900, H4 = 14400, c0 = Date.parse('2026-10-01T00:00:00Z') / 1000;
  const pre = {
    // [time, open, high, low, close]
    AUSD: [[c0 + H4, 100, 100.2, 95, 100], [c0, 100.5, 101, 99.6, 100.4], [c0 - H4, 99.8, 100.6, 98.8, 100.5], [c0 - 2 * H4, 99.4, 99.9, 98.6, 99.2]],
    BUSD: [[c0 + H4, 200, 210, 199, 200], [c0, 199.5, 201, 199, 199.8], [c0 - H4, 200.2, 201.8, 199.5, 201], [c0 - 2 * H4, 201.6, 202.4, 200.5, 200.9]]
  };
  for (let i = 3; i < 10; i++) { pre.AUSD.push([c0 - i * H4, 101, 101.5, 101, 101.2]); pre.BUSD.push([c0 - i * H4, 199, 199.2, 198.5, 199]); }
  const walk = { AUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101.6, 100, 101.5], [t0 + 2 * Q, 102.1, 101, 101.2], [t0 + 3 * Q, 101, 98.5, 98.6]],
    BUSD: [[t0, 200.1, 199.8, 199.9], [t0 + Q, 200.2, 197.5, 198], [t0 + 2 * Q, 202.5, 199, 202.4]] };
  const reads = { '4h': 0, '15m': 0 };
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), sym = u.searchParams.get('symbol'), res = u.searchParams.get('resolution');
    if (!pre[sym]) return route.abort();
    reads[res] = (reads[res] || 0) + 1;
    const body = res === '4h' ? pre[sym].map(([time, open, high, low, close]) => ({ time, open, high, low, close }))
      : walk[sym].map(([time, high, low, close]) => ({ time, open: close, high, low, close }));
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: body }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  const cell = (tgt, sl) => page.$eval(`#sigSlGrid td[data-cell="${tgt}~${sl}"]`, td => td.innerText.trim()).catch(() => null);
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop, r, mkt) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: mkt || 'CRYPTO', timeframe: '4H', channel: (mkt || 'CRYPTO') + ' 4H',
        filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('a', 'A', 'long', 100, 99, 0.9), sg('b', 'B', 'short', 200, 202, -1), sg('c', 'RELIANCE', 'long', 100, 99, 0.9, 'NSE')];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '', sigHold: '20', sigNoFee: false, sigStop: { mode: 'off' }, sigTrail: { on: false } });
      state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false });
      switchTab('signals'); renderAll();
    });
    // Picking an SL with the Scanner exit moves to 1R (a new stop needs a fixed target).
    await page.click('#sigSlBar button[data-sl="wick"]');
    check(await page.evaluate(() => state.ui.sigTgt) === '1R', 'an SL with no target picks 1R: ' + await page.evaluate(() => state.ui.sigTgt));
    await page.waitForFunction(n => { const t = (document.getElementById('sigTgtNote') || {}).innerText || ''; return /2 of 2 graded alerts have price data/.test(t) && !/reading|waiting for candles/.test(t); }, null, { timeout: 15000 });
    // 1R on the wick: A 1 - 0.0826/1.2 = +0.9312; B 1 - 0.0826/0.9 = +0.9082 => +1.84R
    let st = await strip();
    check(/exited at 1R \(SL at the last candle wick 0\.75%\+ past entry, no breakeven, closed after 20 candles\)/.test(st) && /Total R \+1\.84R/.test(st), 'wick 0.75% at 1R: ' + st);
    // NSE candles come from the sync repo (v.190): with sync off the line says so, not "no candle".
    check(/1 NSE without prices: turn on GitHub sync/.test(st) && !/with no candle/.test(st), 'the NSE alert (no sync) says how to get prices: ' + st);
    // Candles come in fixed blocks shared by a coin's alerts: one or two per coin here.
    const slcReads = reads['4h'];
    check(slcReads >= 2 && slcReads <= 4, '4H blocks read per crypto coin, none for NSE: ' + slcReads);
    const kept = await page.evaluate(() => ({ a: tgtCache()['slc2|ka|long|4H'], b: tgtCache()['slc2|kb|short|4H'], stops: sigView.pairs.map(pr => pr.signal.stop) }));
    // The forming 04:00 candle (low 95 / high 210) is left out; older flat candles add no new step.
    check(JSON.stringify(kept.a && kept.a.w) === '[99.6,98.8,98.6]' && JSON.stringify(kept.a && kept.a.b) === '[100.4,99.8,99.2]', 'A steps: ' + JSON.stringify(kept.a));
    check(JSON.stringify(kept.b && kept.b.w) === '[201,201.8,202.4]' && JSON.stringify(kept.b && kept.b.b) === '[199.8,201,201.6]', 'B steps: ' + JSON.stringify(kept.b));
    check(JSON.stringify(kept.stops) === '[98.8,201.8,null]', 'stops in play: ' + JSON.stringify(kept.stops));
    // The table says which SL the numbers use.
    const tag = await page.evaluate(() => [...document.querySelectorAll('#signalsTableBody tr')].map(tr => tr.innerText).join(' | '));
    check(/SL Wick 0\.75%/.test(tag), 'alert rows tagged with the SL: ' + tag.slice(0, 200));
    // Body: no new candle read. A 1 - 0.0826/0.8 = +0.8968; B the same => +1.79R
    await page.click('#sigSlBar button[data-sl="body"]');
    await page.waitForFunction(() => /Total R\s+\+1\.79R/.test(document.getElementById('sigEdgeStrip').innerText) && !/reading/.test((document.getElementById('sigTgtNote') || {}).innerText || ''), null, { timeout: 10000 });
    check(reads['4h'] === slcReads, 'the kept candles serve every SL type: ' + reads['4h']);
    // Wick at 0.25%+: A 99.6 (0.4%) 1 - 0.2065 = +0.7935; B 201 (0.5%) 1 - 0.1652 = +0.8348 => +1.63R
    await page.click('#sigSlBar button[data-sl="wick"]');
    await page.selectOption('#sigSlGap', '0.25');
    await page.waitForFunction(() => /Total R\s+\+1\.63R/.test(document.getElementById('sigEdgeStrip').innerText) && !/reading/.test((document.getElementById('sigTgtNote') || {}).innerText || ''), null, { timeout: 10000 });
    check(reads['4h'] === slcReads, 'a new gap needs no new read either: ' + reads['4h']);
    await page.selectOption('#sigSlGap', '0.75');
    // The grid: every SL type at every target on the same alerts, once asked.
    check(/Read prices for every SL/.test(await page.evaluate(() => document.getElementById('sigTgtCmp').innerText)), 'the grid waits to be asked');
    // A device that never read the alerts on their own SL (no Scanner visit) reads them for the Alert row too.
    // Fixed 0.5% (A 99.5, B 201), so no other row shares the alerts' own stops.
    await page.evaluate(() => { setSigSl('pct', 0.5); ['ka|long|100|99', 'kb|short|200|202'].forEach(k => { delete tgtCache()[k]; delete tgtTried[k]; }); });
    await page.click('#sigSlCmpRead');
    await page.waitForFunction(() => document.getElementById('sigSlGrid') && !/reading|still need/.test(document.getElementById('sigTgtCmp').innerText.split('SL compared')[1] || 'reading'), null, { timeout: 15000 });
    // Avg SL and 1R: Alert 1.00% +1.83R; Wick (1.2 + 0.9) / 2; Body / Wick or body 0.8%; 1% = the alert's stop.
    const rows = await page.$$eval('#sigSlGrid tbody tr', trs => trs.map(tr => tr.dataset.sl + ':' + tr.children[1].innerText.trim()));
    check(JSON.stringify(rows) === '[":1.00%","wick:1.05%","body:0.80%","near:0.80%","pct:0.50%"]', 'grid rows and avg SL: ' + JSON.stringify(rows));
    // 3R (nothing reaches it): every stop hit. Alert -1.1321 - 1.1331; Wick A -1 - 0.988*0.05/1.2 - 0.0826/1.2 = -1.11,
    // B -1 - 1.009*0.05/0.9 - 0.0826/0.9 = -1.14783 => -2.26R; Body A -1.16525, B -1 - 1.008*0.05/0.8 - 0.10325 = -1.16625 => -2.33R
    // 2R: Alert A +1.9174 (102.1), B SL -1.1331 => +0.78R; Body A 101.6 = 2R +1.89675, B 2R = 196.8 not reached, SL -1.16625 => +0.73R
    // Fixed 0.5%: 1R both reached, 1 - 0.0826/0.5 = +0.8348 each => +1.67R; 3R: A 101.5 reached +2.8348, B stopped at 201:
    // -1 - 1.005*0.05/0.5 - 0.1652 = -1.2657 => +1.57R
    const want = { '1R~': '+1.83R', '1R~wick': '+1.84R', '1R~body': '+1.79R', '1R~near': '+1.79R', '1R~pct': '+1.67R', '3R~pct': '+1.57R', '3R~': '-2.27R', '3R~wick': '-2.26R', '3R~body': '-2.33R', '2R~': '+0.78R', '2R~body': '+0.73R' };
    for (const [k, v] of Object.entries(want)) { const [t, s] = k.split('~'); const got = await cell(t, s); check(got === v, 'grid ' + k + ': ' + got + ' (want ' + v + ')'); }
    check(!(await page.$('#sigSlGrid tr[data-sl="next"]')), 'fib-only types are not offered on trendline alerts');
    // Click a cell: SL type and target together; the demo account follows.
    await page.click('#sigSlGrid td[data-cell="2R~body"]');
    const picked = await page.evaluate(() => ({ t: state.ui.sigTgt, s: state.ui.sigSl.mode }));
    check(picked.t === '2R' && picked.s === 'body', 'grid click sets both: ' + JSON.stringify(picked));
    st = await strip();
    check(/Total R \+0\.73R/.test(st), 'body at 2R strip: ' + st);
    await page.evaluate(() => setSigSec('demo'));
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/i.test(document.getElementById('sigDemoOut').innerText));
    // $100 at 1% risk: A +1.89675R -> 101.89675; B 1.0189675 x -1.16625 => 100.71
    const demo = await page.evaluate(() => document.getElementById('sigDemoOut').innerText.replace(/\s+/g, ' '));
    check(/\$100\.71/.test(demo), 'demo account follows the SL: ' + demo.slice(0, 200));
    await page.evaluate(() => setSigSec('edge'));
    // Back to Scanner: the alert's own SL and result, and a note on the SL picked.
    await page.evaluate(() => setSigTgt(''));
    st = await strip();
    check(/Total R \+0\.80R/.test(st) && /SL \(SL at the last candle body 0\.75%\+ past entry\) works with a fixed Exit at/.test(st), 'scanner keeps the alert SL: ' + st);
    check(/candle body/.test(await page.evaluate(() => document.getElementById('sigRulesSum').innerText)) === false, 'folded rules line names no SL without a target');
    await page.evaluate(() => setSigTgt('1R'));
    check(/SL at the last candle body/.test(await page.evaluate(() => document.getElementById('sigRulesSum').innerText)), 'folded rules line names the SL');
    // Reset puts the alert's own SL back.
    await page.click('#sigRulesResetBtn');
    check(await page.evaluate(() => slRaw().mode) === '' && await page.evaluate(() => state.ui.sigTgt) === '', 'Reset clears the SL');
    // Pure checks.
    const pure = await page.evaluate(() => {
      const fib = (key, entry, side, lvl) => Object.assign({ key, kind: 'fib', side: side || 'long', entry, stop: 1 }, lvl ? { lvlWhatIf: lvl } : {});
      const at = (sig, m) => { const v = slStopFor(sig, slRuleOf(m, {})); return v == null ? v : +v.toFixed(6); };
      // Buy fib top 110, base 10 (range 100): L1 76, L2 65, L3 55, L4 44; pad = 25% of a box (11) = 2.75.
      const L3 = fib('fib|X|1d|1|1000|110|2', 55), L1 = fib('fib|X|1d|1|1000|110|1|L1', 76), L4 = fib('fib|X|1d|1|1000|110|2|L4', 44), L2c = fib('fib|X|1d|1|1000|110|2', 65, 'long', 'L2');
      // Sell fib top 10 (low), base 110: L3 at 65, next = 10 + 0.6875 x 100 = 78.75.
      const S3 = fib('fib|X|4h|-1|1000|10|2', 65, 'short');
      const out = { L3: [at(L3, 'next'), at(L3, 'box')], L1: [at(L1, 'next'), at(L1, 'box')], L4: [at(L4, 'next'), at(L4, 'box')], L2c: at(L2c, 'next'), S3: at(S3, 'next'),
        pct: [at({ entry: 100, side: 'long' }, 'pct'), at({ entry: 200, side: 'short' }, 'pct')], tl: at({ key: 'tl|1', kind: 'trendline', entry: 100, side: 'long' }, 'next') };
      // Built candles: 1M from days (calendar months, UTC), the forming month and a partial oldest one left out;
      // 1W from Monday. Days from 15 Jul to 10 Oct 2026, alert on 10 Oct.
      const D = 86400, rows = [];
      for (let t = Date.UTC(2026, 6, 15) / 1000; t <= Date.UTC(2026, 9, 10) / 1000; t += D) rows.push({ time: t, open: 10, high: 11 + (t === Date.UTC(2026, 7, 20) / 1000 ? 5 : 0), low: 9, close: 10.5 });
      const mo = slcBars(rows, 43200, 1440, Date.UTC(2026, 9, 10, 6));
      const wk = slcBars(rows, 10080, 1440, Date.UTC(2026, 9, 10, 6));
      out.months = mo.map(k => new Date(k.t).toISOString().slice(0, 10) + ':' + k.h);
      out.weeks = [wk.length, new Date(wk[0].t).toISOString().slice(0, 10), new Date(wk[wk.length - 1].t).getUTCDay(), new Date(wk[wk.length - 1].t).toISOString().slice(0, 10)];
      // Random candles: the kept steps pick the same stop as walking back candle by candle (the scanner's candle_stop).
      let bad = 0, seed = 7;
      const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
      for (let n = 0; n < 400; n++) {
        const s = rnd() < 0.5 ? 1 : -1, bars = [];
        let p = 100;
        for (let i = 0; i < 60; i++) { const o = p, c = p * (1 + (rnd() - 0.5) * 0.04); bars.push({ o, c, h: Math.max(o, c) * (1 + rnd() * 0.01), l: Math.min(o, c) * (1 - rnd() * 0.01) }); p = c; }
        const e = p * (1 + (rnd() - 0.5) * 0.02), gap = [0.25, 0.5, 0.75, 1, 1.5][n % 5], st = slcStairs(bars, s), T = e * (1 - s * gap / 100);
        let w = null, b = null;
        for (let j = bars.length - 1; j >= 0; j--) {
          const k = bars[j], wv = s > 0 ? k.l : k.h, bv = s > 0 ? Math.min(k.o, k.c) : Math.max(k.o, k.c);
          if (w == null && (s > 0 ? wv <= T : wv >= T)) w = wv;
          if (b == null && (s > 0 ? bv <= T : bv >= T)) b = bv;
        }
        const near = w == null ? b : b == null ? w : s > 0 ? Math.max(w, b) : Math.min(w, b), sig = { entry: e, side: s > 0 ? 'long' : 'short' };
        const got = ['wick', 'body', 'near'].map(m => slStopFor(sig, { mode: m, v: gap }, st));
        if (got[0] !== w || got[1] !== b || got[2] !== near) bad++;
      }
      out.bad = bad;
      return out;
    });
    check(JSON.stringify(pure.L3) === '[41.25,41.25]', 'fib L3: next = L4 box = L4 - pad: ' + JSON.stringify(pure.L3));
    check(JSON.stringify(pure.L1) === '[62.25,41.25]' && JSON.stringify(pure.L4) === '[30.25,41.25]' && pure.L2c === 52.25, 'fib L1 / L4 / L2 what-if: ' + JSON.stringify(pure));
    check(pure.S3 === 78.75, 'sell fib next level: ' + pure.S3);
    check(JSON.stringify(pure.pct) === '[99,202]' && pure.tl === null, 'fixed 1% both ways; a trendline has no fib level: ' + JSON.stringify([pure.pct, pure.tl]));
    check(JSON.stringify(pure.months) === '["2026-08-01:16","2026-09-01:11"]', '1M candles from days: ' + JSON.stringify(pure.months));
    check(pure.weeks[2] === 1 && pure.weeks[3] === '2026-09-28' && pure.weeks[1] === '2026-07-20', '1W candles start on Monday, forming week out: ' + JSON.stringify(pure.weeks));
    check(pure.bad === 0, 'steps pick the same stop as walking back: ' + pure.bad + ' of 400 differ');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals SL types (wick / body / fixed % / fib levels) + SL compared: re-scored by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('sl types: ' + e); });
}
// Hold and % Move SL. C: long 100, stop 99 (1%): flat for 330 15m candles (past its
// 20 4H candles = 320), then +2.2R. D: short 200, stop 202: flat, never stopped, never 2R.
async function holdPctRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  const bars = { CUSD: [[t0, 100.2, 99.9, 100.1]], DUSD: [] };
  for (let i = 1; i <= 330; i++) bars.CUSD.push([t0 + i * Q, 100.5, 99.8, 100.2]);
  bars.CUSD.push([t0 + 331 * Q, 102.2, 100.1, 102]);
  for (let i = 0; i < 400; i++) bars.DUSD.push(i === 0 ? [t0, 200.1, 199.8, 200] : [t0 + i * Q, 200.5, 199.5, 200]);
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const b = bars[new URL(route.request().url()).searchParams.get('symbol')];
    if (!b) return route.abort();
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      const sg = (id, sym, side, entry, stop) => ({ id, key: 'k' + id, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: sym, side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: '+1R', resultR: 0.9, hasReportR: true, price: entry, stop, entry });
      state.signals = [sg('c', 'C', 'long', 100, 99), sg('d', 'D', 'short', 200, 202)];
      delete state.ui.sigHold;
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '2R', sigNoFee: false, sigStop: { mode: 'off' } });
      switchTab('signals'); renderAll();
    });
    // Default hold: till TP / SL. C hits 2R after its 20 candles: +2 - 0.0826; D is still open.
    await page.waitForFunction(() => /2 of 2 graded alerts have price data/.test(document.getElementById('sigEdgeStrip').innerText) && !/reading/.test(document.getElementById('sigEdgeStrip').innerText), null, { timeout: 10000 });
    let st = await strip();
    check(/held till TP or SL/.test(st) && /1 still open \(no TP or SL yet\)/.test(st) && /Total R \+1\.92R/.test(st), 'till TP / SL strip: ' + st);
    // The open trade is on the cards, not only in the line under them (2026-12-04 audit: "Filled 54 · 0 no fill ·
    // 1 waiting" hid 12 open trades): D, short 200 with its last close 200, is 0R less the 0.0826R fee now.
    const cards = await page.evaluate(() => [...document.querySelectorAll('#sigEdgeStrip > div')].map(d => d.innerText.replace(/\s+/g, ' ')).join(' | '));
    check(/Filled 2 0 no fill · 0 waiting · 1 open/.test(cards) && /Total R \+1\.92R \(\+1\.92% price move\) closed trades · 1 open: -0\.08R now/.test(cards), 'open trade on the Filled and Total R cards: ' + cards);
    const holdOn = await page.evaluate(() => document.querySelector('#sigHoldBar button[data-hold="tp"]').className);
    check(/text-amber-400/.test(holdOn), 'Till TP / SL is the default');
    // 20 candles: C closes at its 20th 4H candle (+0.2R - 0.0826), D too (0 - 0.0826) = +0.03R.
    await page.click('#sigHoldBar button[data-hold="20"]');
    await page.waitForFunction(() => /closed after 20 candles/.test(document.getElementById('sigEdgeStrip').innerText) && /2 of 2 graded/.test(document.getElementById('sigEdgeStrip').innerText) && !/reading/.test(document.getElementById('sigEdgeStrip').innerText), null, { timeout: 10000 });
    st = await strip();
    check(/Total R \+0\.03R/.test(st) && !/still open/.test(st), '20 candles strip: ' + st);
    const out = await page.evaluate(() => document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '));
    check(/Time exit\s*2\s*50%/.test(out), 'By outcome shows the time exits: ' + out);
    // % target with % Move SL: the bar and the grid switch to % (20 candles, so every alert has a result).
    await page.evaluate(() => { setSigTgt('2%'); setSigStop('mode', 'shift'); });
    st = await strip();
    const g = await page.evaluate(() => ({ head: [...document.querySelectorAll('#sigStopGrid thead th')].map(t => t.innerText).join(','), rows: [...document.querySelectorAll('#sigStopGrid tbody tr td:first-child')].map(t => t.innerText).slice(0, 3).join(','), title: document.getElementById('sigTgtCmp').innerText.includes('(in %)') }));
    check(/SL to \+0\.5% at 1%/.test(st), '% shift in the strip: ' + st);
    check(g.head === 'Move SL,1%,2%,3%' && g.rows === 'No move,BE at 0.5%,BE at 1%' && g.title, '% grid: ' + JSON.stringify(g));
    // Pure: % moves are % of entry. Long 100, stop 98 (2%): +1% = 0.5R, +0.5% = 0.25R.
    // Path: +0.6R, then +1.2R with a dip to +0.1R (under +0.25R) => out at +0.25R - 1.005 x 0.05 / 2.
    const pure = await page.evaluate(() => {
      const sig = { side: 'long', entry: 100, stop: 98 }, w = { m: 0.024, sl: 1, e: 0, done: 1, p: [[0.6, 0.6], [1.2, 0.1]], ta: -2 };
      return { p: tgtScore(sig, w, { p: 3 }, true, stopMove('pshift', 1, 0.5)), r: tgtScore(sig, w, { p: 3 }, true, stopMove('shift', 1, 0.5)) };
    });
    check(pure.p && pure.p.label === 'SL shift' && Math.abs(pure.p.r - 0.224875) < 1e-9, '% shift: ' + JSON.stringify(pure.p));
    // The same numbers in R: armed only at +1.2R, then the fall to -2R stops it at +0.5R - 1.01 x 0.05 / 2.
    check(pure.r && Math.abs(pure.r.r - 0.47475) < 1e-9, 'R shift on the same path: ' + JSON.stringify(pure.r));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals hold (till TP / SL or 20 candles) and Move SL in %: by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('hold / % move: ' + e); });
}
// Trail TP (lakky, 2026-11-07): each target reached moves the target up a step and the
// stop to the gap behind it. One long alert E, 100 / stop 99 (1% = 1R), 15m candles:
// fill (close +0.1R), 1R (low +0.5R), 1.3R (low +0.9R), a low of +0.95R, then 1.6R,
// 2.4R, 3.3R and a fall to +0.9R.
async function trailRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const t0 = Date.parse('2026-10-01T10:00:00+05:30') / 1000, Q = 900;
  const bars = { EUSD: [[t0, 100.2, 99.9, 100.1], [t0 + Q, 101, 100.5, 100.8], [t0 + 2 * Q, 101.3, 100.9, 101.2], [t0 + 3 * Q, 101.2, 100.95, 101], [t0 + 4 * Q, 101.6, 101.1, 101.5], [t0 + 5 * Q, 102.4, 101.5, 102.3], [t0 + 6 * Q, 103.3, 102.2, 103.2], [t0 + 7 * Q, 103.2, 100.9, 101]] };
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const b = bars[new URL(route.request().url()).searchParams.get('symbol')];
    if (!b) return route.abort();
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: b.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  const ready = () => page.waitForFunction(() => /1 of 1 graded alerts have price data/.test(document.getElementById('sigEdgeStrip').innerText) && !/reading/.test(document.getElementById('sigEdgeStrip').innerText), null, { timeout: 10000 });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => {
      state.signals = [{ id: 'e', key: 'ke', kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: 'E', side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: '+1R', resultR: 0.9, hasReportR: true, price: 100, stop: 99, entry: 100 }];
      delete state.ui.sigTrail; delete state.ui.sigHold;
      state.ui.sigDemo = Object.assign({}, state.ui.sigDemo || {}, { real: false });
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '1R', sigNoFee: false, sigStop: { mode: 'off' } });
      switchTab('signals'); renderAll();
    });
    await ready();
    let st = await strip();
    // Off (the default): the 1R target, +1 - 0.0826.
    const off = await page.evaluate(() => ({ cls: document.querySelector('#sigTrailBar button[data-trail="false"]').className, sel: !!document.getElementById('sigTrailStep') }));
    check(/text-amber-400/.test(off.cls) && !off.sel && /Total R \+0\.92R/.test(st) && !/Trail TP/.test(st), 'Trail TP off by default: ' + st);
    // On, +0.25R, SL 0.25R behind: 1R -> target 1.25R, stop +0.75R; 1.25R -> 1.5R, +1R;
    // the +0.95R low stops it at +1R: 1 - 1.01 x 0.05 - 0.0826 = +0.8669R.
    await page.click('#sigTrailBar button[data-trail="true"]');
    st = await strip();
    const on = await page.evaluate(() => ({ step: document.getElementById('sigTrailStep').value, gap: document.getElementById('sigTrailGap').value, unit: document.getElementById('sigTrailStep').dataset.unit, r: inSigScope(() => outcomeNow(sigView.pairs[0])) }));
    check(on.step === '0.25' && on.gap === '0.25' && on.unit === 'R', 'Trail TP selects: ' + JSON.stringify(on));
    check(/Trail TP \+0\.25R, SL 0\.25R behind/.test(st) && /Total R \+0\.87R/.test(st), 'Trail TP strip: ' + st);
    check(on.r && on.r.label === 'Trail TP' && Math.abs(on.r.r - 0.8669) < 1e-9, 'Trail TP result: ' + JSON.stringify(on.r));
    const out = await page.evaluate(() => document.getElementById('sigByOutcome').innerText.replace(/\s+/g, ' '));
    check(/Trail TP\s*1\s*100%/.test(out), 'By outcome shows Trail TP: ' + out);
    // Move SL works up to the target: triggers at or past 1R stay greyed out with Trail TP on (lakky); the grid shows No move's number in grey.
    await page.evaluate(() => setSigStop('mode', 'shift'));
    const mv = await page.evaluate(() => ({ dis: [...document.querySelectorAll('#sigStopAt option[disabled]')].map(o => o.value).join(','), warn: (document.getElementById('sigStopWarn') || {}).innerText || '', same: [...document.querySelectorAll('#sigStopGrid td[data-nomove="1"]')].filter(t => /^[+-]\d+\.\d\dR$/.test(t.innerText.trim())).length, head: document.getElementById('sigTgtCmp').innerText.includes('Trail TP +0.25R'), r: inSigScope(() => outcomeNow(sigView.pairs[0])) }));
    check(mv.dis === '1,1.25,1.5,2,2.5,3' && /Trail TP moves it/.test(mv.warn) && mv.same > 0 && mv.head && mv.r && Math.abs(mv.r.r - 0.8669) < 1e-9, 'Move SL with Trail TP: ' + JSON.stringify(mv));
    await page.evaluate(() => setSigStop('mode', 'off'));
    // SL 0.5R behind: the TP is locked once hit (lakky), so at 1R the stop goes to +1R (not +0.5R) and the
    // +0.9R low ends it there: +0.87R again. (Without the lock it would ride to +2.75R: +2.62R.)
    await page.selectOption('#sigTrailGap', '0.5');
    st = await strip();
    check(!/still open/.test(st) && /SL 0\.5R behind, TP locked/.test(st) && /Total R \+0\.87R/.test(st), 'TP locked under a wider gap: ' + st);
    await page.selectOption('#sigTrailGap', '0.25');
    // Demo account follows: $100, 1% risk, one trade at +0.8669R after Delta's fee = $100.87.
    await page.evaluate(() => setSigSec('demo'));
    await page.waitForFunction(() => document.getElementById('sigDemoOut') && /Final balance/i.test(document.getElementById('sigDemoOut').innerText));
    const demo = await page.evaluate(() => document.getElementById('sigDemoOut').innerText.replace(/\s+/g, ' '));
    check(/\$100\.87/.test(demo), 'demo account follows Trail TP: ' + demo.slice(0, 300));
    // % target: the steps turn into %.
    await page.evaluate(() => setSigTgt('1%'));
    const pc = await page.evaluate(() => ({ unit: document.getElementById('sigTrailStep').dataset.unit, txt: document.getElementById('sigTrailStep').selectedOptions[0].innerText, strip: document.getElementById('sigEdgeStrip').innerText }));
    check(pc.unit === '%' && pc.txt === '+0.25%' && /Trail TP \+0\.25%, SL 0\.25% behind/.test(pc.strip), '% trail: ' + JSON.stringify(pc));
    // Pure checks.
    const pure = await page.evaluate(() => {
      const L = { side: 'long', entry: 100, stop: 98 }, L1 = { side: 'long', entry: 100, stop: 99 };
      // % trail on a 2% stop: 1% target = 0.5R, +0.5% = 0.25R, 0.25% = 0.125R. 0.6R -> stop 0.375R, 0.8R -> 0.625R;
      // the fall to 0.6R hits it: 0.625 - 1.0125 x 0.05 / 2 (no fees).
      const a = tgtScore(L, { m: 0.016, sl: 0, e: 0.012, done: 0, p: [[0.6, 0.6], [0.8, 0.55]], ta: 0.6 }, { p: 1 }, true, null, trailMove('%', 0.5, 0.25));
      // lakky's example: 1.5R target, +0.25R, SL 0.5R behind. 1.5R -> SL 1.5R (locked), 1.75R and 2R -> still 1.5R,
      // 2.25R -> 1.75R; the dips to 1.6R / 1.8R / 1.76R miss it, the fall to 1.7R ends it at 1.75 - 1.0175 x 0.05.
      const e = tgtScore(L1, { m: 0.023, sl: 0, e: 0.017, done: 0, p: [[1.5, 1.5], [1.75, 1.6], [2, 1.6], [2.25, 1.8], [2.3, 1.76]], ta: 1.7 }, { r: 1.5 }, true, null, trailMove('R', 0.25, 0.5));
      // Same path one step earlier: at 2R the stop is still 1.5R, so a dip to 1.55R doesn't end it.
      const e2 = tgtScore(L1, { m: 0.02, sl: 0, e: 0.017, done: 0, p: [[1.5, 1.5], [1.75, 1.6], [2, 1.6]], ta: 1.55 }, { r: 1.5 }, true, null, trailMove('R', 0.25, 0.5));
      // One candle through several steps: 3R target, best 4R -> stop 3.75R; the next low (1.9R) hits it.
      const b = tgtScore(L1, { m: 0.04, sl: 0, e: 0.02, done: 1, tr: 1, p: [[0.1, 0.1], [4, 1]], ta: 1.9 }, { r: 3 }, true, null, trailMove('R', 0.25, 0.25));
      // BE at 0.5R with Trail TP: BE is the higher stop until the target, then the stop to -1R hits BE.
      const c = tgtScore(L, { m: 0.018, sl: 1, e: 0, done: 1, p: [[0.6, 0.6], [0.9, 0.2]], ta: -1 }, { r: 1 }, true, stopMove('be', 0.5), trailMove('R', 0.25, 0.5));
      // SL shift at 1.5R (past the 1R target) never fires: 1.6R -> trail stop +1R, then the 0.9R dip ends it there.
      const d = tgtScore(L1, { m: 0.016, sl: 0, e: 0.012, done: 0, p: [[1, 1], [1.6, 0.8]], ta: 0.9 }, { r: 1 }, true, stopMove('shift', 1.5, 1.25), trailMove('R', 0.25, 0.5));
      // The walk: past 3R it goes on until a 2R fall back on a later candle.
      const sig = { side: 'long', entry: 100, stop: 99, date: '2026-10-01', time: '10:00', timeframe: '4H' }, t = Date.parse('2026-10-01T10:00:00+05:30') / 1000;
      const cs = [[0, 100.2, 99.9, 100.1], [1, 104, 101, 103.5], [2, 103.8, 102.5, 103], [3, 103, 101.9, 102]].map(([i, high, low, close]) => ({ time: t + i * 900, high, low, close }));
      const w3 = tgtWalk(sig, cs.slice(0, 3), 15, 'tp'), w4 = tgtWalk(sig, cs, 15, 'tp'), w20 = tgtWalk(sig, cs, 15, '20');
      // The path: every new best is a point, with the dip since the last one; moves kept to 1e-9R, so
      // 2.2496R stays 2.2496 (until v.210 it read 2.249 and a % level at 2.2493R read as missed).
      const r1 = tgtRec(0.01, 0); r1.bar(0.01, 0.005); r1.bar(0.01005, 0.009); r1.bar(0.0095, 0.0075); r1.bar(0.0102, 0.0099);
      const r2 = tgtRec(0.01, 0); r2.bar(0.022496, 0.019996);
      return { a, b, c, d, e, e2, w3: [w3.done, w3.tr], w4: [w4.done, w4.tr, w4.ta], w20: [w20.done, w20.tr], rec: JSON.stringify(r1.end()), rnd: JSON.stringify(r2.end()) };
    });
    check(pure.a && pure.a.label === 'Trail TP' && Math.abs(pure.a.r - 0.5996875) < 1e-9, '% trail: ' + JSON.stringify(pure.a));
    check(pure.e && pure.e.label === 'Trail TP' && Math.abs(pure.e.r - (1.75 - 1.0175 * 0.05)) < 1e-9 && pure.e2 === null, 'TP locked, then 0.5R behind: ' + JSON.stringify([pure.e, pure.e2]));
    check(pure.b && pure.b.label === 'Trail TP' && Math.abs(pure.b.r - 3.698125) < 1e-9, 'several steps in one candle: ' + JSON.stringify(pure.b));
    check(pure.c && pure.c.label === 'BE' && Math.abs(pure.c.r + 0.025) < 1e-9, 'BE under Trail TP: ' + JSON.stringify(pure.c));
    check(pure.d && pure.d.label === 'Trail TP' && Math.abs(pure.d.r - (1 - 1.01 * 0.05)) < 1e-9, 'SL shift past the target never fires with Trail TP: ' + JSON.stringify(pure.d));
    // Exit at: the walk's own 20-candle fill window decides, not the scanner's "no fill"
    // (lakky, 2026-11-08: BTC L4 1D of 15 Oct filled 30 Oct, the scanner said no fill).
    const fw = await page.evaluate(() => {
      const sig = { side: 'long', entry: 100, stop: 98, timeframe: '1D', date: '2026-10-15', time: '17:30', market: 'crypto', symbol: 'BTCUSD', filled: false };
      const t = Date.parse('2026-10-15T17:30:00+05:30') / 1000, d = 86400;
      const early = tgtWalk(sig, [{ time: t, high: 101, low: 100.5, close: 100.8 }], 1440, 'tp');
      const over = tgtWalk(sig, Array.from({ length: 21 }, (_, i) => ({ time: t + i * d, high: 102, low: 100.5, close: 101 })), 1440, 'tp');
      const late = tgtWalk(sig, [{ time: t, high: 101, low: 100.5, close: 100.8 }, { time: t + 15 * d, high: 100.5, low: 97, close: 97.5 }], 1440, 'tp');
      const was = state.ui.sigTgt; state.ui.sigTgt = '1.5R';
      const base = !!tgtBase({ signal: sig }), nse = !!tgtBase({ signal: Object.assign({}, sig, { market: 'NSE' }) });
      state.ui.sigTgt = ''; const off = !!tgtBase({ signal: sig }); state.ui.sigTgt = was;
      return { early, over, late: [late.sl, late.none], base, nse, off };
    });
    check(fw.early.none && fw.early.wait === 1 && fw.over.none && !fw.over.wait && fw.late[0] === 1 && !fw.late[1], 'fill window: wait while open, filled on day 15: ' + JSON.stringify(fw));
    check(fw.base && !fw.nse && !fw.off, 'Exit at walks a scanner "no fill" crypto alert, not NSE, not with Scanner: ' + JSON.stringify(fw));
    check(pure.rec === '{"p":[[1,0.5],[1.005,0.9],[1.02,0.75]],"ta":null}' && pure.rnd === '{"p":[[2.2496,1.9996]],"ta":null}', 'path kept for Trail TP: ' + pure.rec + ' ' + pure.rnd);
    check(JSON.stringify(pure.w3) === '[0,1]' && JSON.stringify(pure.w4) === '[1,1,1.9]' && pure.w20[1] === undefined, 'till TP / SL walk past 3R: ' + JSON.stringify(pure));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Signals Trail TP (target steps up, stop follows) in R and %: by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push('trail TP: ' + e); });
}
// Old alerts read 15m candles for their first ~18 days (backtest 2026-11-09: on 1h-1d
// candles the pullbacks inside a candle are invisible and Trail TP read far better than
// it was). A long 100 / 99, 40 days old: 1.1R, a dip to +0.4R and 2.6R all inside one
// hour, then the stop. 15m: Trail TP (+0.25R, 0R behind) locks 1R and the dip ends it at
// +1R - 1.01 x 0.05 = +0.9495R. The same hour as one 1h candle hides the dip: +2.44875R.
async function tgtHeadRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const day = new Date(Date.now() - 40 * 86400e3).toISOString().slice(0, 10);
  const t0 = Date.parse(day + 'T10:00:00+05:30') / 1000, Q = 900, H = 3600, h0 = t0 - 1800;
  const q = [[t0, 100.3, 99.9, 100.1], [t0 + Q, 100.3, 99.95, 100.1], [t0 + 2 * Q, 101.1, 100.6, 101], [t0 + 3 * Q, 101.05, 100.4, 100.5], [t0 + 4 * Q, 102.6, 100.5, 102.5], [t0 + 5 * Q, 102.6, 102.3, 102.5], [t0 + 6 * Q, 102.5, 98.9, 99]];
  const hr = [[h0, 100.3, 99.9, 100.1], [h0 + H, 102.6, 100.4, 102.5], [h0 + 2 * H, 102.5, 98.9, 99]];
  const reads = [];
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), res = u.searchParams.get('resolution'), a = +u.searchParams.get('start'), b = +u.searchParams.get('end');
    if (u.searchParams.get('symbol') === 'HEADUSD') reads.push([res, a, b]);
    const rows = (res === '15m' ? q : res === '1h' ? hr : []).filter(x => x[0] >= a && x[0] <= b);
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows.map(([time, high, low, close]) => ({ time, open: close, high, low, close })) }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const sigOf = d => ({ id: 'h', key: 'kh', kind: 'trendline', date: d, time: '10:00', symbol: 'HEAD', side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
    filled: true, outcome: '+1R', resultR: 0.9, hasReportR: true, price: 100, stop: 99, entry: 100 });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady);
    const r = await page.evaluate(async ([sig, hr]) => {
      const tr = trailMove('R', 0.25, 0), sc = w => { const o = tgtScore(sig, w, { r: 1 }, true, null, tr); return o && [o.label, +o.r.toFixed(5)]; };
      const w = await tgtOne(sig, 'tp');
      const coarse = tgtWalk(sig, hr.map(([time, high, low, close]) => ({ time, high, low, close })), 60, 'tp');
      // A walk kept by an older build (no v: 1h candles for an old alert) is walked again on 15m.
      state.signals = [sig];
      Object.assign(state.ui, { sigKind: 'trendline', sigTgt: '1R', sigHold: 'tp' });
      const k = tgtHoldKey(sig, 'tp');
      tgtCache()[k] = Object.assign({}, coarse, { fh: 1 });
      await tgtLoad([{ signal: sig, trade: null }]);
      const again = tgtCache()[k];
      return { v: w.v, head: sc(w), coarse: sc(coarse), again: again && again.v === TGT_WALK_V && sc(again) };
    }, [sigOf(day), hr]);
    check(r.v === 4 && JSON.stringify(r.head) === '["Trail TP",0.9495]', '15m: Trail TP ends at +1R on the dip: ' + JSON.stringify(r));
    check(JSON.stringify(r.coarse) === '["Trail TP",2.44875]', 'one 1h candle hides the dip: ' + JSON.stringify(r.coarse));
    check(JSON.stringify(r.again) === '["Trail TP",0.9495]', 'a walk kept by an older build is walked again on 15m: ' + JSON.stringify(r.again));
    // Reads: only 15m, whole blocks of 1800 candles, each once, and only the block(s) the
    // walk needs (it ends on the 7th candle): not every block from the alert to now.
    const size = 1800 * 900, whole = reads.every(x => x[0] === '15m' && x[1] % size === 0 && x[2] <= x[1] + size - 1), once = new Set(reads.map(x => x[0] + x[1])).size === reads.length;
    const first = Math.floor((t0 - Q) / size) * size;
    check(whole && once && reads.length >= 1 && reads.length <= 2 && reads[0][1] === first, 'one 15m block read once, not the 40 days: ' + JSON.stringify(reads) + ' t0 ' + t0);
    // A fresh alert reads 15m too (it used to take 1m / 5m candles: a different answer).
    const n0 = reads.length, today = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
    await page.evaluate(async sig => { await tgtOne(sig, 'tp'); }, sigOf(today));
    check(reads.length > n0 && reads.slice(n0).every(x => x[0] === '15m'), 'a fresh alert reads 15m too: ' + JSON.stringify(reads.slice(n0)));
    // An ended block is kept on the device: after a reload the same walk reads nothing from Delta.
    await page.waitForTimeout(500);
    await page.evaluate(() => tgtSave());
    await page.waitForTimeout(500);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady);
    const n1 = reads.length;
    const re = await page.evaluate(async sig => { const w = await tgtOne(sig, 'tp'); return w.v === TGT_WALK_V && w.sl === 1 && Object.keys(tgtChunks).length; }, sigOf(day));
    check(re && reads.length === n1, 'kept block read from the device after a reload: Delta reads ' + (reads.length - n1) + ' ' + re);
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Exit at: every walk on 15m candles (any alert age), only the blocks it needs, kept on the device';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// NSE (lakky, 2026-11-13: "fix this": NSE 1D trendlines all dashes, "0 of 0 graded alerts
// have price data"). The sync repo's job (tools/nse-candles.mjs) reads Yahoo (a fake one
// here) and writes each symbol's candles; the journal reads them from the nse-candles
// branch with its sync token and plays NSE alerts like crypto ones, every SL type included.
async function nseCandlesRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const IST = 5.5 * 3600e3, f = Math.fround;
  const at = s => Date.parse(s + '+05:30');
  const tradingDays = (from, to) => { const out = []; for (let d = at(from + 'T00:00:00'); d <= at(to + 'T00:00:00'); d += 864e5) { const w = new Date(d + IST).getUTCDay(); if (w && w !== 6) out.push(d); } return out; };
  // ABC: 60m candles 13 Oct - 6 Nov, 7 a day from 09:15 IST, [o, h, l, c] = 100 / 100.5 / 99.5 / 100 but:
  const special = {
    '2026-10-16T13:15': [100, 100.4, 99.6, 100], '2026-10-16T14:15': [100, 100.3, 98.5, 99.5], '2026-10-16T15:15': [99.5, 99.8, 98.9, 99.0], // 4H 13:15: low 98.5, body down to 99
    '2026-10-20T09:15': [100.1, 100.5, 99.5, 100.2], // holds the alert (10:00): fills, closes 100.2
    '2026-10-22T11:15': [100.5, 103.1, 100.5, 102], // best +3.1%
    '2026-10-27T14:15': [99, 100, 97.9, 98.5] // under the alert's stop (98)
  };
  const h1 = [];
  tradingDays('2026-10-13', '2026-11-06').forEach(d => { for (let i = 0; i < 7; i++) { const t = d + (555 + 60 * i) * 60000, k = new Date(t + IST).toISOString().slice(0, 16); h1.push([t / 1000, ...(special[k] || [100, 100.5, 99.5, 100])]); } });
  const d1 = tradingDays('2026-09-01', '2026-11-06').map(d => [(d + 555 * 60000) / 1000, 100, d === at('2026-09-30T00:00:00') ? 107 : 100.5, 99.5, 100]);
  const files = { 'fibtl_rebuild_records.jsonl': [{ market: 'nse', symbol: 'ABC.NS' }, { market: 'nse', symbol: 'M&M.NS' }, { market: 'crypto', symbol: 'BTCUSD' }].map(x => JSON.stringify(x)).join('\n') };
  let mode = 'all', asks = [];
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/scanner/')) { const t = files[u.pathname.slice(9)]; res.writeHead(t ? 200 : 404); return res.end(t || ''); }
    const s = decodeURIComponent(u.pathname.slice(18)), iv = u.searchParams.get('interval'), p1 = +u.searchParams.get('period1'), p2 = +u.searchParams.get('period2');
    asks.push(s + ' ' + iv);
    if (mode === 'later' && s === 'M&M.NS') { res.writeHead(403); return res.end('no'); }
    const from = mode === 'later' ? at('2026-11-02T00:00:00') / 1000 : 0;
    const list = (iv === '60m' ? h1 : d1).filter(b => b[0] >= Math.max(p1, from) && b[0] <= p2);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ chart: { result: [{ timestamp: list.map(b => b[0]), indicators: { quote: [{ open: list.map(b => f(b[1])), high: list.map(b => f(b[2])), low: list.map(b => f(b[3])), close: list.map(b => f(b[4])) }] } }] } }));
  });
  await new Promise(r => fake.listen(0, r));
  const fb = 'http://127.0.0.1:' + fake.address().port, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsec-'));
  Object.assign(process.env, { SCANNER_BASE: fb + '/scanner', YAHOO_BASE: fb, NSE_CANDLES_DIR: dir });
  const read = n => fs.readFileSync(path.join(dir, n), 'utf8');
  let tool = null, out = {};
  try {
    tool = await import('../tools/nse-candles.mjs?' + Date.now());
    const now = Date.parse('2026-11-09T12:00:00Z'), quiet = async () => { const log = console.log; console.log = () => {}; try { return await tool.main(now); } finally { console.log = log; } };
    await quiet();
    const names = fs.readdirSync(dir).sort();
    check(JSON.stringify(names) === '["ABC.a.json","ABC.b.json","M&M.a.json","M&M.b.json","NIFTY50.a.json","NIFTY50.b.json","index.json"]', 'NSE symbols only + the Nifty 50, two files each + index: ' + JSON.stringify(names));
    // The Nifty 50 (Nifty day row): Yahoo's ^NSEI, daily candles only.
    const nf = tool.decode(read('NIFTY50.a.json')), nfb = tool.decode(read('NIFTY50.b.json'));
    check(asks.filter(x => /NSEI/.test(x)).join() === '^NSEI 1d' && nf['60'].length + nfb['60'].length === 0 && nf['1D'].length + nfb['1D'].length > 40, 'Nifty 50 read as ^NSEI, 1d only: ' + JSON.stringify(asks.filter(x => /NSEI/.test(x))) + ' ' + (nf['1D'].length + nfb['1D'].length));
    const a = JSON.parse(read('ABC.a.json')), b = JSON.parse(read('ABC.b.json')), all = {};
    tool.KEYS.forEach(k => { all[k] = tool.decode(read('ABC.a.json'))[k].concat(tool.decode(read('ABC.b.json'))[k]); });
    const ist = t => new Date(t * 1000 + IST).toISOString().slice(0, 16);
    // 4H: 09:15-13:15 and 13:15-15:30. 16 Oct afternoon = its three 60m candles.
    const pm = all['4H'].find(r => ist(r[0]) === '2026-10-16T13:15');
    check(all['4H'].length === 2 * 19 && pm && JSON.stringify(pm.slice(1)) === '[100,100.4000015258789,98.5,99]', '4H from 60m at 09:15 / 13:15 (16 Oct pm o/h/l/c by hand): ' + JSON.stringify(pm));
    check(all['60'].length === 7 * 19 && all['60'].every(r => Math.fround(r[1]) === r[1]) && a.f32 === 1 && b.f32 === 1 && /,100\.4,/.test(read('ABC.b.json')), '60m kept as Yahoo gave them, float32 written short: ' + read('ABC.b.json').slice(0, 120));
    check(all['1W'].every(r => new Date(r[0] * 1000 + IST).getUTCDay() === 1 && ist(r[0]).endsWith('09:15')) && all['1W'].length === 10, 'weeks open Monday 09:15 IST: ' + all['1W'].map(r => ist(r[0])).join(' '));
    check(JSON.stringify(all['1M'].map(r => [ist(r[0]), r[2]])) === '[["2026-09-01T09:15",107],["2026-10-01T09:15",100.5],["2026-11-01T09:15",100.5]]', 'months open the 1st 09:15 IST, Sep high = its 30th: ' + JSON.stringify(all['1M'].map(r => [ist(r[0]), r[2]])));
    // a = before the previous month (1 Oct IST), b = the rest.
    const cut = at('2026-10-01T00:00:00') / 1000;
    check(tool.KEYS.every(k => a.s[k].every(r => r[0] < cut) && b.s[k].every(r => r[0] >= cut)) && a.s['1M'].length === 1 && b.s['1M'].length === 2 && JSON.parse(read('index.json')).cut === cut, 'split at 1 Oct: a ' + a.s['1M'].length + ' month(s), b ' + b.s['1M'].length);
    // Next run: Yahoo has only 2 Nov on, and M&M's read fails: nothing is lost, nothing changes.
    const before = names.filter(n => n !== 'index.json').map(read);
    mode = 'later'; asks = [];
    await quiet();
    check(JSON.stringify(names.filter(n => n !== 'index.json').map(read)) === JSON.stringify(before), 'a later run keeps candles Yahoo no longer gives and a failed read keeps the last files, byte for byte');
    check(asks.filter(x => /^ABC/.test(x)).sort().join() === 'ABC.NS 1d,ABC.NS 60m', 'two Yahoo reads a symbol: ' + JSON.stringify(asks));
    mode = 'all';
    names.forEach(n => { out[n] = read(n); });
  } catch (e) { errs.push('tool threw: ' + e.message); }
  fake.close();

  // The journal side: the same files from the sync repo's nse-candles branch.
  const blobs = {};
  Object.entries(out).forEach(([p, text]) => { blobs[crypto.createHash('sha1').update(text).digest('hex')] = { p, text }; });
  let treeReads = 0, blobReads = 0, branch = true;
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', route => {
    const u = route.request().url(), h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
    if (/\/repos\/victus\/sync\/git\/trees\/nse-candles$/.test(u)) { treeReads++; return branch ? route.fulfill({ status: 200, headers: h, body: JSON.stringify({ tree: Object.keys(blobs).map(sha => ({ path: blobs[sha].p, type: 'blob', sha })) }) }) : route.fulfill({ status: 404, headers: h, body: '{"message":"Not Found"}' }); }
    const m = u.match(/\/repos\/victus\/sync\/git\/blobs\/([0-9a-f]+)$/);
    if (m && blobs[m[1]]) { blobReads++; return route.fulfill({ status: 200, headers: h, body: blobs[m[1]].text }); }
    return route.fulfill({ status: 404, headers: h, body: '{}' });
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  // A 4H NSE trendline alert, long 100, stop 98 (2%), Tue 20 Oct 2026 10:00 IST.
  const sigA = { id: 'n1', key: 'tl|ABC.NS|4h|0|1|2', kind: 'trendline', scoredDaily: true, date: '2026-10-20', time: '10:00', symbol: 'ABC', side: 'long', score: '', market: 'NSE', timeframe: '4H', channel: 'NSE 4H', filled: true, outcome: 'SL', resultR: -1.1, hasReportR: true, price: 100.3, stop: 98, entry: 100 };
  const rowsOf = () => page.$$eval('#sigTgtCmp > div > table tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  const settle = () => page.waitForFunction(() => !tgtBusy && !slcBusy && !tgtQ.length && !slcQ.length, null, { timeout: 10000 }).then(() => page.waitForTimeout(300));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined');
    await page.evaluate(async sig => {
      await signalsReady;
      state.signals = [sig];
      state.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigCoins: '', sigSec: 'edge', mktFilter: '', sigTgt: '1R', sigHold: 'tp', sigNoFee: false, sigSl: { mode: '', gap: 0.75, pct: 1 }, sigStop: { mode: 'off' }, sigTrail: { on: false }, sigPart: { q: 0 } });
      save(); switchTab('signals'); renderAll();
    }, sigA);
    await page.waitForFunction(() => /1 of 1 graded alerts have price data/.test(document.getElementById('sigTgtCmp').innerText), null, { timeout: 10000 });
    await settle();
    // NSE fee 0.1063% on a 2% stop = 0.0532R; stop = -1 - 0.98 x 0.05 / 2 - 0.0532 = -1.0777R
    const rows = await rowsOf(), has = (rs, k, t) => check(rs.some(r => r.startsWith(k + ' ') && r.includes(t)), k + ' row should show ' + t + ': ' + JSON.stringify(rs));
    has(rows, '1R', '+0.95R'); has(rows, '1.5R', '+1.45R'); has(rows, '2R', '-1.08R'); has(rows, '3R', '-1.08R'); has(rows, '1%', '+0.45R'); has(rows, '3%', '+1.45R');
    // BE at 1R: armed at +1.55R, back through entry before 2R: 0 - 0.05 / 2 - 0.0532 = -0.08R.
    await page.evaluate(() => { state.ui.sigStop = { mode: 'be', beAt: 1 }; renderSignalsTable(); });
    await settle();
    const rowsBe = await rowsOf();
    has(rowsBe, '2R', '-0.08R'); has(rowsBe, '1R', '+0.95R');
    // The screenshot's case: Wick or body 0.75%. The last closed NSE 4H candle before the
    // alert at least 0.75% under 100 is 16 Oct 13:15-15:30: wick 98.5, body 99 -> SL 99 (1%).
    // 1R = 101: +1R - 0.1063 = +0.89R; 2R = 102: +1.89R; 3R = 103 (best 103.1): +2.89R.
    await page.evaluate(() => { state.ui.sigStop = { mode: 'off' }; state.ui.sigSl = { mode: 'near', gap: 0.75, pct: 1 }; renderSignalsTable(); });
    await page.waitForFunction(() => /Total R \+0\.89R/.test(document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' ')), null, { timeout: 10000 }).catch(() => {});
    await settle();
    const near = await page.evaluate(() => { const g = sigSlPairs(sigView.pairs)[0].signal; return { stop: g.stop, wait: !!g.slWait, none: !!g.slNone, s: document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '), note: document.getElementById('sigTgtCmp').innerText.replace(/\s+/g, ' ') }; });
    check(near.stop === 99 && /Total R \+0\.89R/.test(near.s) && !/no candle/.test(near.note), 'NSE wick or body 0.75%: SL 99, +0.89R at 1R: ' + JSON.stringify(near).slice(0, 600));
    const sls = await page.evaluate(() => ['wick', 'body'].map(m => slStopFor(sigView.pairs[0].signal.slFrom || sigView.pairs[0].signal, { mode: m, v: 0.75 }, tgtCache()[slcKey(sigView.pairs[0].signal.slFrom || sigView.pairs[0].signal)])));
    check(JSON.stringify(sls) === '[98.5,99]', 'NSE wick SL 98.5, body SL 99: ' + JSON.stringify(sls));
    await page.evaluate(() => { state.ui.sigTgt = '3R'; renderSignalsTable(); });
    await settle();
    check(/Total R \+2\.89R/.test(await strip()), 'NSE body SL at 3R: ' + await strip());
    check(treeReads === 1 && blobReads === 4, 'branch list read once, ABC\'s and the Nifty 50\'s two files once: ' + treeReads + ' / ' + blobReads);
    // Nifty day (v.238): the BTC day's rule on the Nifty 50, Indian alerts only, row shown with only Indian alerts in view.
    const nifty = await page.evaluate(() => {
      const day = 864e5, rows = (from, to, step) => { const out = []; let c = 20000; for (let t = Date.parse(from + 'T09:15:00+05:30'); t <= Date.parse(to + 'T09:15:00+05:30'); t += day) { const w = new Date(t + 330 * 60000).getUTCDay(); if (w === 0 || w === 6) continue; c *= 1 + step; out.push({ time: t / 1000, open: c / (1 + step), high: c * 1.002, low: c / (1 + step) * 0.998, close: c }); } return out; };
      const up = niftyTrendRows(rows('2026-07-01', '2026-10-19', 0.004), '2026-10-20'), down = niftyTrendRows(rows('2026-07-01', '2026-10-19', -0.004), '2026-10-20');
      const flat = niftyTrendRows(rows('2026-07-01', '2026-10-19', 0), '2026-10-20');
      // Today's candle (still forming) judges nothing; a Monday reads Friday's close; over 5 days after the last day: unknown.
      const forming = niftyTrendRows(rows('2026-07-01', '2026-10-19', 0.004), '2026-10-19');
      const r = { rowShown: !document.querySelector('#view-signals .sig-row[data-k="nifty"]').classList.contains('hidden'),
        up: up[up.length - 1], down: down[down.length - 1].bias, flat: flat[flat.length - 1].bias, firstDay: up[0].d, formingLast: forming[forming.length - 1].d,
        mon: niftyBiasIn([{ d: '2026-10-16', bias: 'bull' }], '2026-10-19'), sameDay: niftyBiasIn([{ d: '2026-10-19', bias: 'bull' }], '2026-10-19'), stale: niftyBiasIn([{ d: '2026-10-01', bias: 'bull' }], '2026-10-19') };
      niftyRows = up; niftyAt = Date.now();
      const view = f => { state.ui.niftyFilter = f; renderSignalsTable(); return { n: sigView.pairs.length, why: sigView.empty && sigView.empty.why, bar: document.getElementById('sigNiftyBar').innerText.replace(/\s+/g, ' '), sum: document.getElementById('sigWhichSum').innerText }; };
      r.bull = view('bull'); r.wtr = view('wtr'); r.atr = view('atr'); r.bear = view('bear');
      niftyRows = down; r.atrDown = view('atr');
      // The crypto market: row hidden and off (a crypto alert never passes).
      state.ui.sigMarket = 'crypto'; r.crypto = view('wtr'); r.cryptoHidden = document.querySelector('#view-signals .sig-row[data-k="nifty"]').classList.contains('hidden');
      state.ui.sigMarket = ''; niftyRows = up; view('');
      return r;
    });
    check(nifty.rowShown && nifty.up.bias === 'bull' && nifty.down === 'bear' && nifty.flat === 'side' && nifty.firstDay > '2026-08-20' && nifty.formingLast === '2026-10-16', 'Nifty trend by hand (rising bull, falling bear, flat sideways, 40 days to warm up, today left out): ' + JSON.stringify(nifty).slice(0, 400));
    check(nifty.mon === 'bull' && nifty.sameDay === null && nifty.stale === null, 'Nifty day going in: Monday reads Friday, never the same day, unknown after 5 days: ' + JSON.stringify([nifty.mon, nifty.sameDay, nifty.stale]));
    check(nifty.bull.n === 1 && nifty.wtr.n === 1 && nifty.atr.n === 0 && nifty.atr.why === 'nifty' && nifty.bear.n === 0 && nifty.atrDown.n === 1 && /With trend\s*1/.test(nifty.wtr.bar) && /Against trend\s*0/.test(nifty.wtr.bar) && /with the Nifty trend/.test(nifty.wtr.sum),
      'Nifty day filter: a long on a bull day is With trend, Against empties the view and says why, a falling Nifty flips it: ' + JSON.stringify([nifty.bull.n, nifty.wtr.n, nifty.atr, nifty.bear.n, nifty.atrDown.n]));
    check(nifty.cryptoHidden, 'Nifty day row hidden with the crypto market');
    // Pure walk: "20 candles" count NSE 4H candles (2 a day), not 80 hours.
    const walk = await page.evaluate(() => {
      const day = d => Date.parse(d + 'T00:00:00+05:30'), rows = [];
      for (let d = day('2026-10-20'); d <= day('2026-11-13'); d += 864e5) {
        const w = new Date(d + 5.5 * 3600e3).getUTCDay(); if (!w || w === 6) continue;
        for (let i = 0; i < 7; i++) { const t = d + (555 + 60 * i) * 60000; rows.push({ time: t / 1000, open: 50.5, high: 51, low: 50.2, close: 50.5 }); }
      }
      const put = (s, o) => { const r = rows.find(x => x.time === Date.parse(s + '+05:30') / 1000); Object.assign(r, o); };
      const sig = { market: 'NSE', timeframe: '4H', date: '2026-10-20', time: '10:00', side: 'long', entry: 50, price: 50.3, stop: 49, symbol: 'XYZ' };
      // Reached on the 9th trading day (NSE 4H candle 17 < 20): a fill. 80 hours would say no fill.
      put('2026-10-30T10:15', { low: 49.9, close: 50.1 });
      const fill = tgtWalkNse(sig, rows, '20'), crypto = tgtWalk(Object.assign({}, sig, { market: 'CRYPTO' }), rows, 60, '20');
      // Stopped on the 10th trading day after the fill (candle 20 after it): outside 20 candles, inside Till TP / SL.
      put('2026-11-13T14:15', { low: 48.5 });
      const hold20 = tgtWalkNse(sig, rows, '20'), tillTp = tgtWalkNse(sig, rows, 'tp');
      put('2026-11-12T14:15', { low: 48.5 });
      const inside = tgtWalkNse(sig, rows, '20');
      return { fill: !fill.none, crypto: crypto.none || '', hold: [hold20.sl, hold20.done], tp: [tillTp.sl, tillTp.done], inside: [inside.sl, inside.done] };
    });
    check(walk.fill && walk.crypto === 'entry not reached', 'fill window counts NSE 4H candles: ' + JSON.stringify(walk));
    check(JSON.stringify(walk.hold) === '[0,1]' && JSON.stringify(walk.tp) === '[1,1]' && JSON.stringify(walk.inside) === '[1,1]', '20-candle hold counts NSE candles (stop on the 21st outside, on the 20th inside): ' + JSON.stringify(walk));
    // Kept on the device: after a reload the files come from IndexedDB, only the list is read.
    await page.waitForTimeout(400);
    await page.evaluate(() => tgtSave());
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady);
    const b0 = blobReads, t0r = treeReads;
    const again = await page.evaluate(async sig => { const w = await tgtOne(sig, 'tp'); return [w.sl, w.v]; }, sigA);
    check(JSON.stringify(again) === '[1,4]' && blobReads === b0 && treeReads === t0r + 1, 'after a reload: list read, files from the device: ' + JSON.stringify(again) + ' blobs ' + (blobReads - b0));
    // No branch yet: says so. No sync: says how.
    branch = false;
    await page.evaluate(sig => { nseIdx = null; Object.keys(nseSer).forEach(k => delete nseSer[k]); tgtRetry(); state.signals = [Object.assign({}, sig, { id: 'n2', key: 'tl|ABC.NS|4h|0|1|3', date: '2026-10-21' })]; Object.assign(state.ui, { sigKind: 'trendline', sigChan: '', sigPeriod: { mode: 'all', from: '', to: '' }, sigTgt: '1R', sigSl: { mode: '', gap: 0.75, pct: 1 } }); save(); switchTab('signals'); renderAll(); }, sigA);
    await page.waitForFunction(() => /NSE price job hasn't run yet/.test(document.getElementById('sigEdgeStrip').innerText), null, { timeout: 8000 }).catch(() => {});
    check(/NSE prices: the NSE price job hasn't run yet/.test(await strip()), 'no branch note: ' + await strip());
    await page.evaluate(() => { state.sync = null; renderSignalsTable(); });
    check(/1 NSE without prices: turn on GitHub sync/.test(await strip()), 'no-sync note: ' + await strip());
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const label = 'NSE: Yahoo job writes candles, journal plays NSE alerts on them (every SL type, NSE candle counts), by hand';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('nse candles: ' + e); });
}
// Alerts live in IndexedDB. An older build's alerts in localStorage (4.2 MB,
// enough to trip the 80% warning) move across on first open, leave
// localStorage, clear the warning and survive a reload and a new alert.
async function sigStoreRun(seed) {
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const sigs = [];
  for (let i = 0; i < 2600; i++) sigs.push({ id: 'old' + i, date: '2026-10-' + String(1 + i % 28).padStart(2, '0'), time: '10:00', side: i % 2 ? 'long' : 'short', symbol: 'BTC', price: 60000 + i, stop: 59000, channel: 'fib', kind: 'fib', note: 'x'.repeat(1500) });
  await ctx.addInitScript(([s, g]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.signals', g); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(seed), JSON.stringify(sigs)]);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForTimeout(3500);
  const idbCount = () => page.evaluate(() => idbGet(SIG_KEY).then(v => JSON.parse(v || '[]').length));
  const a = await page.evaluate(() => ({ n: state.signals.length, ls: localStorage.getItem(SIG_KEY), warn: !document.getElementById('storageWarn').classList.contains('hidden'), line: document.getElementById('storageUsage').innerText, trades: state.trades.length }));
  if (a.n !== sigs.length) errs.push('expected ' + sigs.length + ' alerts after migration, found ' + a.n);
  if (a.ls !== null) errs.push('old localStorage alerts copy should be removed after the move');
  if (a.warn) errs.push('storage warning should clear once alerts are in IndexedDB');
  if (!/separate, much larger store/.test(a.line)) errs.push('storage line should say alerts are kept separately: ' + a.line);
  if (a.trades !== seed.trades.length) errs.push('trades changed during the move: ' + a.trades);
  if (await idbCount() !== sigs.length) errs.push('IndexedDB should hold every alert');
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1500);
  const b = await page.evaluate(() => state.signals.length);
  if (b !== sigs.length) errs.push('after reload expected ' + sigs.length + ' alerts, found ' + b);
  await page.evaluate(() => { state.signals = state.signals.concat([{ id: 'new1', date: '2026-10-31', time: '11:00', side: 'long', symbol: 'ETH', price: 3000, stop: 2950, channel: 'fib', kind: 'fib' }]); save(); });
  await page.waitForTimeout(800);
  if (await idbCount() !== sigs.length + 1) errs.push('a new alert should be saved to IndexedDB');
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(1500);
  const c = await page.evaluate(() => ({ n: state.signals.length, has: state.signals.some(g => g.id === 'new1'), ls: localStorage.getItem(SIG_KEY) }));
  if (c.n !== sigs.length + 1 || !c.has) errs.push('new alert lost after reload: ' + JSON.stringify({ n: c.n, has: c.has }));
  if (c.ls !== null) errs.push('alerts were written back to localStorage');
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'alerts stored in IndexedDB');
  errs.forEach(e => { console.log('     ' + e); failures.push('alert store: ' + e); });
}
function thinkingShown(s) { return /(^|\n)thinking/.test(s); }

// Weekly audit, 2026-11-01: typos and odd input are turned away with a reason
// instead of breaking totals, the layout or the goal.
async function badInputRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  let confirms = 0;
  page.on('dialog', d => { confirms++; d.dismiss(); });
  const lastToast = () => page.evaluate(() => { const c = document.getElementById('toastContainer'); return c && c.lastElementChild ? c.lastElementChild.innerText : ''; });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(() => state.accounts.forEach(a => { a.maxTradesPerDay = 0; a.dailyLossLimit = 0; }));
    const log = async f => {
      await page.evaluate(() => openTrade(null));
      await page.waitForSelector('#modalSheet:not(.hidden)');
      for (const [k, v] of Object.entries(f)) await page.fill('#' + k, v);
      const n0 = await page.evaluate(() => state.trades.length);
      await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
      const r = { saved: await page.evaluate(n0 => state.trades.length > n0, n0), toast: await lastToast() };
      await page.evaluate(() => closeModalSheet());
      return r;
    };
    const huge = await log({ mSymbol: 'ETHUSD', mEntry: '1e300', mExit: '1e301', mQty: '1e10' });
    check(!huge.saved && /too big/.test(huge.toast), 'huge numbers saved: ' + JSON.stringify(huge));
    const future = await log({ mSymbol: 'ETHUSD', mDate: '2099-01-01', mEntry: '100', mExit: '110', mQty: '1' });
    check(!future.saved && /between 2000 and today/.test(future.toast), '2099 trade saved: ' + JSON.stringify(future));
    const old = await log({ mSymbol: 'ETHUSD', mDate: '1970-01-01', mEntry: '100', mExit: '110', mQty: '1' });
    check(!old.saved, '1970 trade saved');
    const long = await log({ mSymbol: 'X'.repeat(500), mEntry: '100', mExit: '110', mQty: '1' });
    const sym = await page.evaluate(() => Math.max(...state.trades.map(t => t.symbol.length)));
    check(long.saved && sym <= 30, 'long symbol: ' + JSON.stringify({ long, sym }));
    await page.evaluate(() => { switchTab('analysis'); renderAnalysis(); });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(wide <= 1, 'long symbol widens Analysis by ' + wide);
    // A record from a backup or GitHub that would overflow is dropped on load.
    const dropped = await page.evaluate(() => sanitizeState({ trades: [{ id: 'big', date: '2026-10-01', direction: 'long', entry: 1e300, exit: 1e301, qty: 1e10 }] }).trades.length);
    check(dropped === 0, 'overflowing trade kept by the loader');
    // Withdrawals: dated today's trading day, no future dates, more than the balance asks first.
    await page.evaluate(() => { switchTab('dashboard'); openWithdraw(); });
    const def = await page.evaluate(() => [document.getElementById('wdDate').value, todayDay()]);
    check(def[0] === def[1], 'withdrawal date not the trading day: ' + def);
    await page.selectOption('#wdAcc', 'acc_cry'); await page.fill('#wdAmt', '10'); await page.fill('#wdDate', '2099-05-05');
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
    check(await page.evaluate(() => (state.withdrawals || []).length) === 0 && /between 2000 and today/.test(await lastToast()), 'future withdrawal saved');
    await page.fill('#wdDate', def[1]); await page.fill('#wdAmt', '99999999');
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
    check(confirms === 1 && await page.evaluate(() => (state.withdrawals || []).length) === 0, 'withdrawal over the balance not questioned: ' + confirms);
    await page.evaluate(() => closeModalSheet());
    // Signals: a custom range picked backwards shows the same alerts as forwards.
    const rng = await page.evaluate(() => { state.ui.sigPeriod = { mode: 'custom', from: '2026-10-30', to: '2026-10-01' }; const a = sigPeriodRange(); state.ui.sigPeriod = { mode: 'custom', from: '2026-10-01', to: '2026-10-30' }; return [a, sigPeriodRange()]; });
    check(JSON.stringify(rng[0]) === JSON.stringify(rng[1]), 'backwards custom range: ' + JSON.stringify(rng));
    // Goal: a ticked target left empty is pointed out, not silently dropped.
    await page.evaluate(() => openGoal('new'));
    await page.waitForSelector('#modalSheet:not(.hidden)');
    await page.fill('#gv_net_pnl', '');
    const g0 = await page.evaluate(() => state.goals.length);
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
    check(await page.evaluate(() => state.goals.length) === g0 && /Profit: enter a number above 0/.test(await lastToast()), 'empty goal target accepted');
    await page.evaluate(() => closeModalSheet());
    // Book rules: risk is a % of the balance, so 500% is a typo.
    await page.evaluate(() => { switchTab('data'); openBookEditor('acc_cry'); });
    await page.waitForSelector('#modalSheet:not(.hidden)');
    await page.fill('#bkRisk', '500');
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
    check(await page.evaluate(() => acct('acc_cry').maxRiskPct) === 1.5 && /100 at most/.test(await lastToast()), 'risk 500% saved');
    await page.fill('#bkRisk', '2'); await page.fill('#bkTrades', '0.4');
    await page.click('#modalSheetSaveBtn'); await page.waitForTimeout(100);
    check(await page.evaluate(() => acct('acc_cry').maxTradesPerDay) === 0 && /1 or more/.test(await lastToast()), '0.4 trades a day saved');
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'bad input: huge numbers, odd dates, long symbols, withdrawals, ranges, goals, book rules';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Signals breakdown cards: they stack in balanced columns with no hole under a short
// one, every group is one row, a long symbol list keeps its best and worst rows, a
// one-group breakdown folds into a line, and the numbers are checked by hand.
async function sigBreakdownRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  // 1920px: from 1440px the left sidebar takes 224px, so 1920 gives the room 1600 had before v.260.
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1000 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const open = sigs => page.evaluate(list => {
    state.signals = list;
    Object.assign(state.ui, { sigKind: 'zone', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'edge', mktFilter: '', sigTgt: '', sigNoFee: false, sigSkipTiny: false });
    switchTab('signals'); renderAll();
  }, sigs);
  const look = () => page.evaluate(() => {
    const grid = document.getElementById('sigBdGrid');
    const cols = Array.from(grid.querySelectorAll(':scope > .bd-col'));
    const shown = Array.from(grid.querySelectorAll('.bd-card')).filter(c => !c.classList.contains('hidden'));
    const rowsOf = id => Array.from(document.querySelectorAll('#' + id + ' .sb-row:not(.hd)')).map(r => r.innerText.replace(/\s+/g, ' ').trim());
    return {
      cols: cols.length, colH: cols.map(c => Math.round(c.getBoundingClientRect().height)),
      first: cols.map(c => { const k = c.querySelector('.bd-card:not(.hidden) h3'); return k ? k.innerText : ''; }),
      shown: shown.map(c => c.querySelector('h3').innerText),
      top: document.getElementById('sigBdTop').innerText.replace(/\s+/g, ' ').trim(),
      rowH: Math.max(...Array.from(document.querySelectorAll('#sigBdGrid .sb-row')).map(r => r.getBoundingClientRect().height)),
      sym: rowsOf('sigBySymbol'), score: rowsOf('sigByScore'), more: (document.querySelector('#sigBySymbol .sb-more') || {}).innerText || '',
      note: document.querySelector('#sigBySymbol').parentElement.querySelector('.bd-note').innerText,
      totShown: getComputedStyle(document.querySelector('#sigByOutcome .sb-row:not(.hd) .sb-tot')).display !== 'none',
      barShown: getComputedStyle(document.querySelector('#sigByOutcome .sb-row:not(.hd) .sb-bar')).display !== 'none',
      tip: (document.querySelector('#sigBySymbol .sb-row:not(.hd)') || {}).title || '',
      wide: Math.max(...shown.map(c => c.scrollWidth - c.clientWidth)),
      pageWide: document.documentElement.scrollWidth - document.documentElement.clientWidth
    };
  });
  try {
    await page.goto(base, { waitUntil: 'load' });
    // 18 symbols, two channels, one timeframe, scores 6-8. AAAUSD: +1.9R and -1.08R on
    // 1% stops = 2 alerts, 50% won, total +0.82R, average +0.41R and +0.41%.
    const sigs = [];
    const add = (i, sym, r, score, chan) => sigs.push({ id: 'b' + i, key: 'kb' + i, kind: 'zone', date: '2026-10-' + String(1 + i % 28).padStart(2, '0'), time: String(9 + i % 12).padStart(2, '0') + ':15',
      symbol: sym, side: 'long', score: String(score), market: 'CRYPTO', timeframe: '4H', channel: chan, filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, entry: 100, stop: 99 });
    add(0, 'AAAUSD', 1.9, 8, 'CRYPTO 4H'); add(1, 'AAAUSD', -1.08, 8, 'CRYPTO 4H');
    for (let i = 2; i < 36; i++) add(i, 'S' + String((i % 17) + 1).padStart(2, '0') + 'USD', [1.9, -1.08, -1.08, 0.9][i % 4] * (1 + (i % 5) / 10), 6 + i % 3, i % 3 ? 'CRYPTO 4H' : 'CRYPTO 1D');
    await open(sigs);
    await page.waitForTimeout(150);
    let v = await look();
    check(v.cols === 3, 'three columns at 1920px: ' + v.cols);
    // The mark legend shows once in Edge & breakdowns: under Best and worst setups it used to show twice in a row.
    const leg = await page.evaluate(() => ({ n: [...document.querySelectorAll('[data-sigsec="edge"] .luck-legend')].filter(e => e.getClientRects().length).length, rows: document.querySelectorAll('#sigSetups tr').length, setups: document.getElementById('sigSetups').innerText }));
    check(leg.n === 1 && leg.rows > 0 && !/holds up · /.test(leg.setups), 'luck legend once in Edge & breakdowns: ' + JSON.stringify({ n: leg.n, rows: leg.rows }));
    check(v.first[0] === 'By outcome', 'first card starts the first column: ' + JSON.stringify(v.first));
    const tallest = Math.max(...v.colH), shortest = Math.min(...v.colH);
    check(tallest - shortest < 140, 'columns end close together: ' + JSON.stringify(v.colH));
    check(!v.shown.includes('By timeframe') && /Same for all 36 graded alerts/.test(v.top) && /Timeframe 4H/.test(v.top), 'one-group timeframe folds into the line: ' + v.top + ' / ' + v.shown.join(', '));
    check(v.shown.includes('By signal score') && v.score.map(r => r.split(' ').slice(0, 2).join(' ')).join(',') === 'Score 8,Score 7,Score 6', 'scores in order: ' + JSON.stringify(v.score));
    check(v.rowH < 36, 'each group is one short row: ' + v.rowH);
    check(v.totShown && v.barShown, 'a wide card shows the total and the bar');
    check(v.sym.length === 12 && v.more === 'Show 6 more' && v.note === '18 symbols', 'long symbol list cut to 12: ' + v.sym.length + ' ' + v.more + ' ' + v.note);
    const tot = r => parseFloat(r.split(' ')[3]);
    check(/alerts · \d+% won · total [+-]\d+\.\d+R \([+-]\d+\.\d+%\) · average/.test(v.tip), 'row tooltip has the full figures: ' + v.tip);
    check(v.wide <= 0, 'nothing spills out of a card: ' + v.wide);
    // Show all, then back: the cards are laid out again.
    const cut = v.sym.map(tot);
    await page.click('#sigBySymbol .sb-more');
    v = await look();
    check(v.sym.length === 18 && v.more === 'Show less' && v.cols === 3, 'show all symbols: ' + v.sym.length + ' ' + v.more);
    const all = v.sym.map(tot);
    check(all.every((x, i) => !i || all[i - 1] >= x) && JSON.stringify(cut) === JSON.stringify(all.slice(0, 6).concat(all.slice(12))), 'the cut list is the 6 best and 6 worst: ' + cut.join(',') + ' / ' + all.join(','));
    const aaa = v.sym.find(r => r.startsWith('AAAUSD'));
    check(aaa === 'AAAUSD 2 50% +0.82R +0.41R +0.41%', 'AAAUSD by hand: ' + aaa);
    await page.click('#sigBySymbol .sb-more');
    v = await look();
    check(v.sym.length === 12 && v.more === 'Show 6 more', 'back to 12: ' + v.sym.length);
    // Laptop and phone widths: fewer columns, the bar and then the total drop out.
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.waitForTimeout(150);
    v = await look();
    check(v.cols === 3 && v.totShown && !v.barShown, '1366px: 3 columns, total kept, bar dropped: ' + JSON.stringify([v.cols, v.totShown, v.barShown]));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    v = await look();
    check(v.cols === 1 && !v.totShown && !v.barShown && v.wide <= 0 && v.pageWide <= 0, 'phone: one column, no sideways scroll: ' + JSON.stringify([v.cols, v.totShown, v.wide, v.pageWide]));
    await page.click('#sigBySymbol .sb-more');
    v = await look();
    check(v.sym.includes('AAAUSD 2 50% +0.41R +0.41%'), 'phone row: ' + v.sym.find(r => r.startsWith('AAA')));
    // Drawn while the tab is hidden, laid out once it shows.
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.evaluate(() => { switchTab('dashboard'); renderAll(); });
    await page.evaluate(() => switchTab('signals'));
    await page.waitForTimeout(150);
    v = await look();
    check(v.cols === 3 && v.colH.every(h => h > 100), 'laid out after the tab shows again: ' + JSON.stringify(v.colH));
    // No graded alert: one note, not eight empty cards.
    await open(sigs.map(g => Object.assign({}, g, { filled: undefined, resultR: undefined, hasReportR: false, outcome: '' })));
    await page.waitForTimeout(100);
    v = await page.evaluate(() => ({ shown: document.querySelectorAll('#sigBdGrid .bd-card:not(.hidden)').length, top: document.getElementById('sigBdTop').innerText }));
    check(v.shown === 0 && /can be measured/.test(v.top), 'no graded alert: one note: ' + JSON.stringify(v));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Signals breakdowns: balanced columns, one row per group, best and worst symbols, by hand';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Nifty options: a Nifty entry and stop turn into the CALL or PUT to buy, its strike,
// expiry and lots. Every premium, lot count and loss is worked out again here by hand,
// with a Black-Scholes written separately (its normal curve integrated numerically).
async function optionsRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const pdf = x => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  const cdf = x => { const n = 4000, a = 0, h = (x - a) / n; let t = pdf(a) + pdf(x); for (let i = 1; i < n; i++) t += (i % 2 ? 4 : 2) * pdf(a + i * h); return 0.5 + t * h / 3; };
  const bs = (call, S, K, T, v, r = 0.065) => { const d1 = (Math.log(S / K) + (r + v * v / 2) * T) / (v * Math.sqrt(T)), d2 = d1 - v * Math.sqrt(T); return call ? S * cdf(d1) - K * Math.exp(-r * T) * cdf(d2) : K * Math.exp(-r * T) * cdf(-d2) - S * cdf(-d1); };
  const buyCost = (q, b, brok = 20) => { const t = q * b, x = t * (0.0003553 + 1e-6); return t + brok + x + t * 0.00003 + 0.18 * (brok + x); };
  const delta = (S, K, T, v, r = 0.065) => cdf((Math.log(S / K) + (r + v * v / 2) * T) / (v * Math.sqrt(T)));
  const fees = (q, b, sl, brok = 20) => { const buy = q * b, sell = q * sl, txn = (buy + sell) * 0.0003553, sebi = (buy + sell) * 1e-6; return 2 * brok + sell * 0.0015 + txn + sebi + buy * 0.00003 + 0.18 * (2 * brok + txn + sebi); };
  const rupees = t => Number(String(t).replace(/[^\d.-]/g, ''));
  // Friday 6 Nov 2026, 11:43 IST. Tue 10 Nov and Tue 24 Nov are NSE holidays.
  const NOW = Date.parse('2026-11-06T06:13:00Z');
  const YR = 365 * 864e5;
  for (const vp of [{ width: 1366, height: 900 }, { width: 390, height: 844 }]) {
    const ctx = await browser.newContext({ viewport: vp });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(vp.width + 'px page error: ' + (e.stack || e.message)));
    await page.clock.setFixedTime(new Date(NOW));
    const w = vp.width + 'px ';
    try {
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(300);
      await page.click('#accountsBar button[data-cur="INR"]');
      await page.evaluate(() => switchTab('calculator'));
      await page.locator('#calcViewSeg button', { hasText: 'Nifty options' }).click();
      check(await page.isVisible('#optCard') && !(await page.isVisible('#quickSizeCard')), w + 'Nifty options tab did not open its card');
      // Before any level: it says what CE and PE mean.
      check(/CALL \(CE\)/.test(await page.innerText('#optOut')) && /PUT \(PE\)/.test(await page.innerText('#optOut')), w + 'empty card does not explain CE / PE');
      // The expiry list: Tuesdays, holiday weeks a day early, monthlies marked.
      const exps = await page.$$eval('#optExp option', o => o.map(x => x.value + '|' + x.textContent));
      check(exps.some(x => x.startsWith('2026-11-09|') && /Tue holiday/.test(x)) && exps.some(x => x.startsWith('2026-11-17|'))
        && exps.some(x => x.startsWith('2026-11-23|') && /monthly/.test(x) && /Tue holiday/.test(x)) && exps.some(x => x.startsWith('2026-12-29|') && /monthly/.test(x))
        && !exps.some(x => /^2026-11-(10|24)\|/.test(x)), w + 'expiries: ' + JSON.stringify(exps));
      // A 4H long from the test NSE book's balance: 25,600 entry, 25,450 stop, ₹10,000 risk.
      await page.fill('#optEntry', '25600'); await page.fill('#optSl', '25450'); await page.fill('#optRisk', '10000');
      await page.waitForTimeout(100);
      const T = (Date.parse('2026-11-17T10:00:00Z') - NOW) / YR, Th = T - 1 / 365;
      const buy = await page.innerText('#optBuy');
      check(/^BUY NIFTY 25,600 CE · Tue 17 Nov$/.test(buy), w + '4H long picks ' + buy + ' (want 25,600 CE, 17 Nov: the first expiry 5+ days out)');
      // By hand: premium at entry, at the stop (now) and at the target (after a day), lots inside ₹10,000.
      const p0 = bs(true, 25600, 25600, T, 0.14), pSl = bs(true, 25450, 25600, T, 0.14), pT = bs(true, 25750, 25600, Th, 0.14);
      const loss = n => n * 65 * (p0 - pSl) + fees(n * 65, p0, pSl);
      let lots = 0; while (loss(lots + 1) <= 10000) lots++;
      const gain = lots * 65 * (pT - p0) - fees(lots * 65, p0, pT);
      const shown = await page.evaluate(() => ({ cost: document.getElementById('optCost').innerText, loss: document.getElementById('optLoss').innerText, gain: document.getElementById('optGain').innerText, out: document.getElementById('optOut').innerText }));
      const prem = rupees(/premium about (₹[\d,.]+)/.exec(shown.out)[1]);
      check(Math.abs(prem - p0) < 0.01 && lots === 2 && new RegExp('\\b' + lots + ' lots = 130 qty').test(shown.out), w + 'premium ' + prem + ' vs ' + p0.toFixed(2) + ' by hand, lots ' + lots + ': ' + shown.out.slice(0, 200));
      check(Math.abs(rupees(shown.cost) - buyCost(lots * 65, p0)) <= 0.5 && Math.abs(rupees(shown.loss) + loss(lots)) <= 0.5 && Math.abs(rupees(shown.gain) - gain) <= 0.5,
        w + 'cost/loss/gain ' + JSON.stringify([shown.cost, shown.loss, shown.gain]) + ' vs ' + [buyCost(lots * 65, p0), -loss(lots), gain].map(x => x.toFixed(0)));
      // Account size: a bought option costs its whole premium, so the lots are also capped by what
      // the account pays for. ₹30,000 buys 1 lot of the ATM (₹17,969 a lot), though the risk allows 2.
      await page.fill('#optCap', '30000');
      const capAtm = Math.floor(30000 / buyCost(65, p0));
      const a30 = await page.evaluate(() => ({ out: document.getElementById('optOut').innerText, rows: [...document.querySelectorAll('#optTable tbody tr')].map(r => ({ k: r.cells[0].innerText.split('\n')[0].replace(/ pick$/, ''), lots: r.cells[3].innerText.replace(/\s+/g, ' ') })) }));
      const atmRow = a30.rows.find(r => r.k === '25,600 CE');
      check(capAtm === 1 && atmRow && atmRow.lots === '1 acct 1' && /Account ₹30,000: 1 lot of 25,\d{3} CE costs ₹[\d,]+, so it pays for \d+ lots?; your risk allows \d+\./.test(a30.out),
        w + 'account ₹30,000: ' + JSON.stringify(atmRow) + ' ' + a30.out.slice(0, 300));
      // The pick's lots, by hand: the smaller of what ₹30,000 pays for and what ₹10,000 of risk allows.
      const pk30 = Number(/NIFTY ([\d,]+) CE/.exec(await page.innerText('#optBuy'))[1].replace(/,/g, ''));
      const q0 = bs(true, 25600, pk30, T, 0.14), qSl = bs(true, 25450, pk30, T, 0.14);
      let capL = 0; while (buyCost((capL + 1) * 65, q0) <= 30000) capL++;
      let riskL = 0; while ((riskL + 1) * 65 * (q0 - qSl) + fees((riskL + 1) * 65, q0, qSl) <= 10000) riskL++;
      const want30 = Math.min(capL, riskL), pickCost = rupees(await page.innerText('#optCost'));
      check(want30 >= 1 && new RegExp('\\b' + want30 + (want30 === 1 ? ' lot' : ' lots') + ' = ' + want30 * 65 + ' qty').test(a30.out) && Math.abs(pickCost - buyCost(want30 * 65, q0)) <= 0.5 && pickCost <= 30000,
        w + pk30 + ' CE with ₹30,000: want ' + want30 + ' lots (account ' + capL + ', risk ' + riskL + '), cost ' + pickCost);
      // ₹5,000 can't pay for a lot near the money: the nearest strike it can (delta 0.15+), by hand.
      await page.fill('#optCap', '5000');
      let far = null;
      for (let o = 4; o <= 40 && !far; o++) { const K = 25600 + 50 * o; if (delta(25600, K, T, 0.14) < 0.15) break; if (buyCost(65, bs(true, 25600, K, T, 0.14)) <= 5000) far = K; }
      const o5 = await page.innerText('#optOut');
      check(far && (await page.innerText('#optBuy')).includes(far.toLocaleString('en-IN') + ' CE') && /Strikes nearer the money cost more than your account/.test(o5),
        w + 'account ₹5,000 should point to ' + far + ' CE: ' + await page.innerText('#optBuy'));
      // ₹500 pays for nothing worth buying: says so, no BUY.
      await page.fill('#optCap', '500');
      check(!/^BUY/.test(await page.innerText('#optBuy')) && /Your ₹500 account can't pay for 1 lot/.test(await page.innerText('#optOut')), w + 'account ₹500 not flagged: ' + (await page.innerText('#optOut')).slice(0, 160));
      // Risk from the account: 2% of ₹2,00,000 = ₹4,000 when no amount is typed.
      await page.fill('#optRisk', ''); await page.fill('#optCap', '200000'); await page.selectOption('#optRiskPct', '2');
      check(await page.getAttribute('#optRisk', 'placeholder') === 'auto ₹4,000' && /Risk ₹4,000: 2% of the account\./.test(await page.innerText('#optOut')), w + 'risk % of account: ' + await page.getAttribute('#optRisk', 'placeholder'));
      await page.fill('#optCap', '-5');
      check(/Account size -5 looks wrong; not used/.test(await page.innerText('#optOut')), w + 'negative account not refused');
      await page.fill('#optCap', ''); await page.selectOption('#optRiskPct', '1'); await page.fill('#optRisk', '10000');
      check(loss(lots) <= 10000 && loss(lots + 1) > 10000, w + 'lots do not fill the risk');
      // A 2R target moves the target price and the profit; a typed level wins over R.
      await page.selectOption('#optTgtR', '2');
      check((await page.innerText('#optGain')) !== shown.gain && /Nifty 25,900, 2R/.test(await page.innerText('#optOut')), w + '2R target not used');
      await page.fill('#optTarget', '25800');
      check(/Nifty 25,800\)/.test(await page.innerText('#optOut')), w + 'typed target not used');
      // Tap another strike, then back to auto.
      await page.click('#optTable tr[data-off="1"]');
      check(/^BUY NIFTY 25,650 CE/.test(await page.innerText('#optBuy')) && /Picked by you/.test(await page.innerText('#optOut')), w + 'tapping OTM 1 did not pick it');
      await page.locator('#optOut button', { hasText: 'Back to auto' }).click();
      check(/^BUY NIFTY 25,600 CE/.test(await page.innerText('#optBuy')), w + 'back to auto did not restore the pick');
      // A stop above the entry is a PUT; the strikes run down from the money.
      await page.fill('#optTarget', ''); await page.selectOption('#optTgtR', '1');
      await page.fill('#optSl', '25700');
      check(/^BUY NIFTY 25,\d{3} PE · Tue 17 Nov$/.test(await page.innerText('#optBuy')) && /Nifty down: buy a PUT/.test(await page.innerText('#optOut')), w + 'short did not give a PUT: ' + await page.innerText('#optBuy'));
      const peRows = await page.$$eval('#optTable tbody tr', r => r.map(x => x.cells[0].innerText.split('\n')[0].replace(/ pick$/, '')));
      check(peRows[0] === '25,700 PE' && peRows[2] === '25,600 PE' && peRows[5] === '25,450 PE', w + 'PE strikes: ' + JSON.stringify(peRows));
      // The app's price for the shown strike sets the volatility: that strike then shows exactly that price.
      const lbl = await page.innerText('#optCalLbl');
      await page.fill('#optCalPrem', '250');
      await page.waitForTimeout(100);
      const k = /^([\d,]+) PE/.exec(lbl)[1];
      const row = await page.$$eval('#optTable tbody tr', (r, k) => { const x = r.find(y => y.cells[0].innerText.startsWith(k + ' PE')); return x ? x.cells[1].innerText.split('\n')[0] : null; }, k);
      check(rupees(row) === 250 && /Volatility read from your price/.test(await page.innerText('#optCalNote')) && !/\(estimate\)/.test(await page.innerText('#optOut')), w + 'calibrated ' + lbl + ' shows ' + row);
      // Nifty at another level when the price was read: the entry premium moves by about delta x the gap.
      await page.fill('#optCalSpot', '25650');
      const row2 = rupees(await page.$$eval('#optTable tbody tr', (r, k) => r.find(y => y.cells[0].innerText.startsWith(k + ' PE')).cells[1].innerText.split('\n')[0], k));
      check(row2 > 250 && row2 < 250 + 50, w + 'price read at 25,650 should put the 25,600 premium a little above ₹250: ' + row2);
      await page.click('#optCalClear');
      check(await page.inputValue('#optCalPrem') === '' && /\(estimate\)/.test(await page.innerText('#optOut')), w + 'Clear did not go back to VIX');
      // Too little risk for one lot: no BUY, and says so.
      await page.fill('#optRisk', '500');
      check(!/^BUY/.test(await page.innerText('#optBuy')) && /Over your ₹500 risk/.test(await page.innerText('#optOut')) && /Raise the risk, move the stop closer, or skip/.test(await page.innerText('#optOut')), w + 'over-risk not flagged: ' + (await page.innerText('#optOut')).slice(0, 160));
      // No account typed: the NSE book's balance is the account, and the risk its max risk %.
      await page.fill('#optRisk', '');
      const auto = await page.evaluate(() => { const a = state.accounts.find(x => x.market === 'nse'), b = bookBalance(a); return { bal: money(b, 'INR', 0), want: money(b * a.maxRiskPct / 100, 'INR', 0), ph: document.getElementById('optRisk').placeholder, cph: document.getElementById('optCap').placeholder, out: document.getElementById('optOut').innerText }; });
      check(auto.ph === 'auto ' + auto.want && auto.cph === 'Test NSE ' + auto.bal && auto.out.includes('Risk ' + auto.want + ': 1% of the account.') && auto.out.includes('Account ' + auto.bal + ' (Test NSE balance)'), w + 'auto account / risk: ' + JSON.stringify({ ph: auto.ph, cph: auto.cph, want: auto.want }));
      // Mistakes: a typo'd level, a stop on the entry, a target the wrong side, odd VIX / lot / brokerage.
      await page.fill('#optEntry', '256000000');
      check(/does not look like a Nifty level/.test(await page.innerText('#optOut')) && !(await page.$('#optBuy')), w + 'huge entry not refused');
      await page.fill('#optEntry', '-25600');
      check(/Type the Nifty level/.test(await page.innerText('#optOut')), w + 'negative entry not refused');
      await page.fill('#optEntry', '25600'); await page.fill('#optSl', '25600');
      check(/same as the entry/.test(await page.innerText('#optOut')), w + 'stop on the entry not refused');
      await page.fill('#optSl', '25450'); await page.fill('#optTarget', '25500'); await page.fill('#optVix', '900'); await page.click('#optMore summary'); await page.fill('#optLot', '-5'); await page.fill('#optBrok', '99999');
      const odd = await page.innerText('#optOut');
      check(/wrong side of the entry/.test(odd) && /India VIX 900 looks wrong; using 14/.test(odd) && /Lot size -5 looks wrong; using 65/.test(odd) && /Brokerage ₹99999 an order looks wrong; using ₹20/.test(odd) && /Nifty 25,750, 1R/.test(odd) && /\b65 qty|130 qty|195 qty/.test(odd), w + 'odd inputs: ' + odd.slice(0, 400));
      await page.fill('#optVix', '14'); await page.fill('#optLot', '65'); await page.fill('#optBrok', '20'); await page.fill('#optTarget', '');
      // A risk bigger than the whole account says so (the account caps the lots).
      await page.fill('#optCap', '50000'); await page.fill('#optRisk', '999999');
      check(/Risk ₹9,99,999 is more than the whole account \(₹50,000\)/.test(await page.innerText('#optOut')), w + 'risk over the account not flagged');
      await page.fill('#optRisk', '400');
      check(!/more than the whole account/.test(await page.innerText('#optOut')), w + 'risk under the account flagged');
      await page.fill('#optCap', ''); await page.fill('#optRisk', '');
      // Kept after a reload.
      await page.fill('#optRisk', '10000');
      await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(300);
      await page.evaluate(() => switchTab('calculator'));
      check(await page.inputValue('#optEntry') === '25600' && await page.inputValue('#optSl') === '25450' && /^BUY NIFTY 25,600 CE/.test(await page.innerText('#optBuy')), w + 'not kept after reload');
      // In dollars on the header, the money also shows in $ (option prices stay in ₹).
      await page.click('#accountsBar button[data-cur="USD"]');
      await page.evaluate(() => switchTab('calculator'));
      check(/In dollars \(₹85 a \$\): pay ≈ \$/.test(await page.innerText('#optOut')) && /₹/.test(await page.innerText('#optCost')), w + 'dollar line missing');
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(wide <= 1, w + 'page scrolls sideways by ' + wide);
      // Intraday on Monday 9 Nov (expiry day, Tue 10 Nov a holiday): skip today's expiry for next week's.
      await page.clock.setFixedTime(new Date('2026-11-09T04:00:00Z'));
      await page.selectOption('#optTf', 'intra');
      check(/· Tue 17 Nov$/.test(await page.innerText('#optBuy')) && /Auto \(Tue 17 Nov\)/.test(await page.$eval('#optExp option', o => o.textContent)), w + 'intraday on expiry day: ' + await page.innerText('#optBuy'));
      // Picking today's expiry by hand warns about its last day.
      await page.selectOption('#optExp', '2026-11-09');
      check(/loses value fastest on its last day/.test(await page.innerText('#optOut')), w + 'last-day warning missing');
      // A 1W setup reaches into 2027, whose holidays are not known yet.
      await page.selectOption('#optTf', '1w');
      check(/· Tue 29 Dec$/.test(await page.innerText('#optBuy')), w + '1W expiry: ' + await page.innerText('#optBuy'));
      await page.clock.setFixedTime(new Date('2026-12-20T04:00:00Z'));
      await page.fill('#optEntry', '25601');
      check(/holidays after 2026 are not in yet/.test(await page.innerText('#optOut')), w + '2027 holiday warning missing');
    } catch (e) {
      errs.push(w + 'threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
    }
    await ctx.close();
  }
  // The NSE futures fee preset carries Budget 2026's STT (0.05% on the sell) and NSE's 0.00183%.
  {
    const ctx = await browser.newContext();
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    const got = await page.evaluate(() => calcPresetPercent('nse-futures'));
    const b = 2 * 20 / 500000 * 100, x = 2 * 0.00183, sebi = 2 * 0.0001;
    const want = +(b + 0.05 + x + sebi + 0.002 + 0.18 * (b + x + sebi)).toFixed(3);
    check(got === want, 'NSE futures preset ' + got + '% vs ' + want + '% by hand');
    await ctx.close();
  }
  const label = 'Nifty options: CE / PE, strike, expiry and lots, re-priced by hand';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Weekly audit, 2026-11-08: the candle summaries behind "Exit at" live in IndexedDB,
// not in the ~5 MB of localStorage the trades need; an old copy moves across. Offline
// (or with Delta unreachable) the price reads stop instead of firing one per alert.
async function tgtStoreRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  let calls = 0, deltaUp = false;
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  await ctx.route('https://api.india.delta.exchange/**', route => {
    if (!/history\/candles.*symbol=C\d/.test(route.request().url())) return route.abort(); // the alerts' candles only (not the BTC day)
    calls++;
    if (!deltaUp) return route.abort();
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: [] }) });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.sigTgt', JSON.stringify({ 'old|long|100|99': { m: 0.021, sl: 1, e: 0, done: 1 } })); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => tgtReady, null, { timeout: 5000 });
    await page.waitForTimeout(300);
    const moved = await page.evaluate(async () => ({ local: localStorage.getItem('tapeAndTarget.sigTgt'), idb: Object.keys(JSON.parse(await idbGet('tapeAndTarget.sigTgt') || '{}')), mem: Object.keys(tgtCache()) }));
    check(moved.local === null && moved.idb.indexOf('old|long|100|99') !== -1 && moved.mem.indexOf('old|long|100|99') !== -1, 'old copy not moved to IndexedDB: ' + JSON.stringify(moved));
    // Over two megabytes of summaries: the trades still save, and nothing lands in localStorage.
    const big = await page.evaluate(async () => {
      for (let i = 0; i < 12000; i++) tgtCache()['big' + i + '|long|100|99'] = { m: 0.02, sl: 0, e: 0.01, done: 1, p: Array.from({ length: 12 }, (_, j) => [j / 10, -j / 20]), ta: 0.5 };
      tgtSave(); await new Promise(r => setTimeout(r, 800));
      state.trades.push(Object.assign({}, state.trades[0], { id: 'after-big', symbol: 'AFTERBIG' })); const ok = save();
      return { ok, local: localStorage.getItem('tapeAndTarget.sigTgt'), size: JSON.stringify(tgtCache()).length, broken: storageBroken };
    });
    check(big.ok && big.local === null && big.size > 2e6 && !big.broken, 'big candle cache vs trades: ' + JSON.stringify(Object.assign({}, big, { local: big.local && big.local.length })));
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => tgtReady, null, { timeout: 5000 });
    const back = await page.evaluate(() => ({ n: Object.keys(tgtCache()).length, trade: state.trades.some(t => t.symbol === 'AFTERBIG') }));
    check(back.n >= 12001 && back.trade, 'after reload: ' + JSON.stringify(back));
    // 40 graded alerts, Exit at 1R. Offline: no reads at all, and the strip says why.
    await page.evaluate(() => { tgtMem = {}; });
    await ctx.setOffline(true);
    await page.evaluate(() => {
      const sg = i => ({ id: 'o' + i, key: 'ko' + i, kind: 'trendline', date: '2026-10-01', time: '10:00', symbol: 'C' + i, side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H',
        filled: true, outcome: 'SL', resultR: -1, hasReportR: true, price: 100, stop: 99, entry: 100 });
      state.signals = Array.from({ length: 40 }, (_, i) => sg(i));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigTgt: '1R', sigHold: '20', sigCoins: '' });
      switchTab('signals'); renderAll();
    });
    await page.waitForTimeout(1500);
    const off = await page.evaluate(() => document.getElementById('view-signals').innerText);
    check(calls === 0 && /offline: prices load once the connection is back/.test(off), 'offline reads: ' + calls + ' ' + (off.match(/What if[^\n]*/) || [''])[0]);
    // Online but Delta unreachable: it gives up after a dozen failed reads, not 40.
    await ctx.setOffline(false);
    await page.waitForFunction(() => !tgtBusy && tgtFail > 0, null, { timeout: 10000 });
    await page.waitForTimeout(500);
    const failed = calls;
    check(failed >= 12 && failed <= 16, 'reads with Delta down: ' + failed);
    // Delta back, Retry reads the rest.
    deltaUp = true;
    await page.evaluate(() => tgtRetry());
    await page.waitForFunction(() => !tgtBusy && !tgtProg, null, { timeout: 10000 });
    await page.waitForTimeout(500);
    check(calls - failed === 40, 'Retry read every alert: ' + (calls - failed));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Exit at prices: kept in IndexedDB, none read offline, stop when Delta is down';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Parity (lakky, 2026-11-12: "i told you to recheck backtest result of journal and most of the
// times its differ ... make sure it wont happen again"). Real scanner alerts (195, 10-25 Oct)
// and Delta's real candles (tests/fixtures/signals-parity.json.gz) go through the Signals tab
// as lakky uses it, under several Exit at / SL / Move SL / Trail TP / Hold / Fees settings,
// and every trade's R must equal tools/signals-retest.py's, an independent retest written
// from the rules (candle by candle on 15m, no path summary). A rule changed on one side only
// fails here.
const PARITY_COMBOS = [
  { name: 'fib 1R', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1R' },
  { name: 'TL 4H 2R, BE at 1R, 20 candles', kind: 'trendline', chan: 'CRYPTO 4H', from: '2026-10-10', to: '2026-10-25', tgt: '2R', stop: { mode: 'be', beAt: 1 }, hold: '20' },
  { name: 'fib setup: 1.5R, wick or body SL, shift 1R to 0.75R, trail', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', sl: { mode: 'near', gap: 0.75 }, stop: { mode: 'shift', shAt: 1, shTo: 0.75 }, trail: { on: true, step: 0.25, gap: 0.5 } },
  { name: 'TL 3R, wick SL, trail, no fees', kind: 'trendline', from: '2026-10-10', to: '2026-10-25', tgt: '3R', sl: { mode: 'wick', gap: 0.75 }, trail: { on: true, step: 0.25, gap: 0.5 }, nofee: true },
  { name: 'fib L3 2%, SL to +0.5% at 1%', kind: 'fib', lvl: 'L3', from: '2026-10-10', to: '2026-10-25', tgt: '2%', stop: { mode: 'shift', shAtP: 1, shToP: 0.5 } },
  { name: 'support TL 1.5R, body SL 1%', kind: 'trendline', tl: 'support', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', sl: { mode: 'body', gap: 1 } },
  { name: 'TL 1D 2%, 1% SL, trail in %', kind: 'trendline', chan: 'CRYPTO 1D', from: '2026-10-10', to: '2026-10-25', tgt: '2%', sl: { mode: 'pct', pct: 1 }, trail: { on: true, stepP: 0.25, gapP: 0.25 } },
  // Partial (lakky, 2026-11-13): a share closed at a level, or where Move SL fires.
  { name: 'fib 2R, 50% off at 1R', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '2R', part: { q: 50, at: 1 } },
  { name: 'TL 4H 1.5R, BE at 0.75R book 50%, 25% at 0.5R, 20 candles', kind: 'trendline', chan: 'CRYPTO 4H', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', stop: { mode: 'be', beAt: 0.75 }, part: { q: 25, at: 0.5, beQ: 50 }, hold: '20' },
  { name: 'fib 1%, 75% off at 0.5%, SL to +0.25% at 0.75% book 50%, trail', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1%', stop: { mode: 'shift', shAtP: 0.75, shToP: 0.25 }, part: { q: 75, atP: 0.5, beQ: 50 }, trail: { on: true, stepP: 0.25, gapP: 0.25 } },
  { name: 'TL 1R, wick SL, trail, 50% at 2.5R past the target', kind: 'trendline', from: '2026-10-10', to: '2026-10-25', tgt: '1R', sl: { mode: 'wick', gap: 0.75 }, part: { q: 50, at: 2.5 }, trail: { on: true, step: 0.5, gap: 0.5 } },
  // NSE (lakky, 2026-11-13: NSE 1D trendlines all dashes): on the NSE job's Yahoo candles.
  // The combos above with no channel take the 5 NSE stocks' alerts too.
  { name: 'NSE 1D TL 1.5R, wick or body SL, shift 0.5R to 0.25R, trail', kind: 'trendline', chan: 'NSE 1D', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', sl: { mode: 'near', gap: 0.75 }, stop: { mode: 'shift', shAt: 0.5, shTo: 0.25 }, trail: { on: true, step: 0.5, gap: 0.5 } },
  { name: 'NSE 4H fib 2R, 20 candles', kind: 'fib', chan: 'NSE 4H', from: '2026-10-10', to: '2026-10-25', tgt: '2R', hold: '20' },
  { name: 'NSE 4H TL 1%, body SL 1%, BE at 0.5%, 20 candles', kind: 'trendline', chan: 'NSE 4H', from: '2026-10-10', to: '2026-10-25', tgt: '1%', sl: { mode: 'body', gap: 1 }, stop: { mode: 'be', beAtP: 0.5 }, hold: '20' },
  // Early entry (lakky, 2026-11-15): the limit a little before the level; breaks keep their entry.
  { name: 'fib 1.5R, entry 0.1% early', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', early: 0.1 },
  { name: 'TL 2R, wick SL, BE at 1R, entry 0.05% early', kind: 'trendline', from: '2026-10-10', to: '2026-10-25', tgt: '2R', sl: { mode: 'wick', gap: 0.75 }, stop: { mode: 'be', beAt: 1 }, early: 0.05 },
  { name: 'fib 2%, 1% SL, trail, entry 0.2% early, 20 candles', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '2%', sl: { mode: 'pct', pct: 1 }, trail: { on: true, stepP: 0.25, gapP: 0.25 }, early: 0.2, hold: '20' },
  // Every condition (lakky, 2026-11-23: "do a backtest of all the alerts and make sure it matches with the
  // backtest of journal with all conditions"): the scanner's own results, fib Next level / L4 box SL, Levels on,
  // touches / breaks, tiny stops; every alert's fill and the strip's numbers are compared too.
  { name: 'fib scanner', kind: 'fib', from: '2026-10-10', to: '2026-10-25' },
  { name: 'TL scanner, no fees, breaks', kind: 'trendline', from: '2026-10-10', to: '2026-10-25', tl: 'br', nofee: true },
  { name: 'fib 1R, Next level SL, L1 off', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1R', sl: { mode: 'next' }, lvlOff: ['L1'] },
  { name: 'fib 1.5R, L4 box SL, tiny stops out', kind: 'fib', from: '2026-10-10', to: '2026-10-25', tgt: '1.5R', sl: { mode: 'box' }, skipTiny: true },
  { name: 'TL touches 2R, BE at 0.5R, crypto', kind: 'trendline', market: 'crypto', from: '2026-10-10', to: '2026-10-25', tgt: '2R', tl: 'touch', stop: { mode: 'be', beAt: 0.5 } },
];
async function parityRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const fxFile = path.join(ROOT, 'tests', 'fixtures', 'signals-parity.json.gz');
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(fxFile)).toString('utf8'));
  const files = {
    'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n',
    'fibtl_rebuild_results.json': JSON.stringify(fx.results),
    'fibtl_rebuild_meta.json': JSON.stringify(fx.meta),
  };
  const nseBlobs = {};
  Object.entries(fx.nse || {}).forEach(([p, text]) => { nseBlobs[crypto.createHash('sha1').update(text).digest('hex')] = { path: p, text }; });
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  let reads = 0;
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    // NSE: the sync repo's nse-candles branch (tools/nse-candles.mjs's files).
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/trees/nse-candles')) {
      reads++;
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ tree: Object.keys(nseBlobs).map(sha => ({ path: nseBlobs[sha].path, type: 'blob', sha })) }) });
    }
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/blobs/')) {
      const b = nseBlobs[u.split('/').pop()];
      reads++;
      return r.fulfill({ status: b ? 200 : 404, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' }, body: b ? b.text : '{}' });
    }
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end');
      const ser = fx.candles[q.get('symbol') + '_' + q.get('resolution')];
      if (ser) reads++; // (the BTC days behind Market days are not the walks')
      const rows = (ser || []).filter(x => x[0] >= a && x[0] <= b);
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }) });
    }
    return r.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  const app = {}, shown = {};
  try {
    await page.clock.install({ time: new Date(fx.now * 1000) });
    await page.clock.resume();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined', null, { timeout: 20000 });
    await page.evaluate(async () => {
      await signalsReady; while (sigAutoBusy) await new Promise(r => setTimeout(r, 100));
      // Both markets; NSE candles read with the sync token.
      state.ui.sigMkt = 'all';
      state.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
      await autoRefreshAlerts(true); switchTab('signals');
    });
    for (const c of PARITY_COMBOS) {
      await page.evaluate(c => {
        const u = state.ui;
        Object.assign(u, { sigKind: c.kind, sigChan: c.chan || '', sigMkt: 'all', sigMarket: c.market || '', sigAsset: '', sigPeriod: { mode: 'custom', from: c.from, to: c.to }, sigDay: '', sigCoins: '', mktFilter: '', mvFilter: '', sigSkipTiny: !!c.skipTiny,
          sigTgt: c.tgt || '', sigHold: c.hold || 'tp', sigNoFee: !!c.nofee, sigLvl: c.lvl || '', sigLvlOff: c.lvlOff || [], sigTlType: c.tl || '', sigSec: 'edge', sigEarly: c.early || 0 });
        u.sigSl = Object.assign({ mode: '', gap: 0.75, pct: 1 }, c.sl || {});
        u.sigStop = Object.assign({ mode: 'off', beAt: 1, shAt: 1, shTo: 0.75, beAtP: 1, shAtP: 1, shToP: 0.5 }, c.stop || {});
        u.sigTrail = Object.assign({ on: false, step: 0.25, gap: 0.25, stepP: 0.25, gapP: 0.25 }, c.trail || {});
        u.sigPart = Object.assign({ q: 0, at: 1, atP: 0.5, beQ: 0 }, c.part || {});
        save(); renderSignalsTable();
      }, c);
      // Until the tab's own reads settle and a redraw asks for nothing more.
      for (let i = 0, quiet = 0; i < 400; i++) {
        await page.waitForTimeout(150);
        if (await page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0)) { quiet = 0; continue; }
        if (++quiet < 2) continue;
        const r0 = reads;
        await page.evaluate(() => renderSignalsTable());
        await page.waitForTimeout(250);
        if (reads === r0 && !(await page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0))) break;
        quiet = 0;
      }
      // Each alert's R, whether it filled and the strip as shown (tools/signals-audit.mjs reads the same).
      const d = await page.evaluate(() => withOutcomeCache(() => inSigScope(() => {
        const strip = {};
        document.querySelectorAll('#sigEdgeStrip > div').forEach(card => {
          const lab = card.querySelector('span'), val = card.querySelector('.mono-num'), sub = card.querySelector('.my-0\\.5 > .text-\\[10px\\]');
          if (lab && val) strip[lab.innerText.trim()] = { val: val.innerText.trim(), sub: sub ? sub.innerText.trim() : '' };
        });
        return { rows: Object.fromEntries(sigView.pairs.map(pr => { const o = outcomeOf(pr); return [pr.signal.key, [o ? o.r : null, tgtFilled(pr), o ? (o.label || pr.signal.outcome || '') : '']]; })),
          strip, empty: sigView.empty ? sigView.empty.why : '', banner: (document.getElementById('sigNotFinal') || {}).innerText || '' };
      })));
      app[c.name] = { rows: d.rows, strip: d.strip, empty: d.empty };
      shown[c.name] = d;
      check(!d.banner, c.name + ': numbers left "not final": ' + d.banner);
    }
    // CSV export = what the tab shows (it exported the scanner's R under an Exit at).
    await page.evaluate(() => setSigSec('report'));
    await page.waitForFunction(() => btLast.length > 0, null, { timeout: 10000 });
    const csv = await page.evaluate(() => { let out = null; const real = URL.createObjectURL; URL.createObjectURL = b => { out = b; return 'blob:x'; }; try { exportSigBacktestCsv(); } finally { URL.createObjectURL = real; } return out ? out.text() : ''; });
    // (Quoted cells may hold commas.)
    const cells = l => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    const lines = csv.replace(/^\uFEFF/, '').split('\r\n'), head = cells(lines[0]), ri = head.indexOf('signal_r');
    const last = PARITY_COMBOS[PARITY_COMBOS.length - 1].name, sumCsv = lines.slice(1).reduce((t, l) => { const v = cells(l)[ri]; return t + (v ? +v : 0); }, 0);
    const sumApp = Object.values(app[last].rows).reduce((t, v) => t + (v[0] == null ? 0 : v[0]), 0);
    check(head.includes('what_if') && head.includes('exit') && Math.abs(sumCsv - sumApp) < 0.01 * Math.max(1, lines.length), 'CSV signal_r = the what-if shown: ' + sumCsv.toFixed(3) + ' vs ' + sumApp.toFixed(3) + ' (' + (lines.length - 1) + ' rows) ' + lines.slice(0, 2).join(' / ').slice(0, 400));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  // The independent retest on the same alerts and candles.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.writeFileSync(path.join(dir, 'combos.json'), JSON.stringify(PARITY_COMBOS));
  fs.writeFileSync(path.join(dir, 'app.json'), JSON.stringify(app));
  const py = await new Promise(done => execFile('python3', [path.join(ROOT, 'tools', 'signals-retest.py'), fxFile, path.join(dir, 'combos.json'), path.join(dir, 'retest.json'), '--app', path.join(dir, 'app.json')], { timeout: 120000 }, (err, out, er) => done({ err, out: String(out || '') + String(er || '') })));
  check(!py.err, 'journal vs independent retest:\n       ' + py.out.trim().split('\n').join('\n       '));
  const n = Object.values(app).reduce((t, x) => t + Object.values(x.rows).filter(v => v[0] != null).length, 0);
  check(n >= 400, 'trades compared: ' + n);
  fs.rmSync(dir, { recursive: true, force: true });
  const nNse = Object.entries(app).filter(([k]) => /^NSE /.test(k)).reduce((t, [, x]) => t + Object.values(x.rows).filter(v => v[0] != null).length, 0);
  check(nNse >= 40, 'NSE trades compared: ' + nNse);
  const label = `Signals parity: journal = independent retest on real alerts + Delta / NSE candles (${PARITY_COMBOS.length} settings, ${n} trades, ${nNse} in NSE-only settings)`;
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('parity: ' + e); });
}

// Auto trade tab and saved settings 1 / 2 / 3 (lakky, 2026-12-05: "In signals add one more option beside zone fib trend
// where we select strategies which is currently in use in auto trade ... also in trend and fib add an option to save
// strategy settings like 1,2,3 so i can test where i left on what strategy"). On the parity fixture's real alerts and
// Delta candles (BTC made up: a slow wave, so trend and flat days both happen): the bot's config.py and rules line are
// read, each setup's trades = its Fib / Trendline tab with the same settings (Open in), the limits work out by hand, and
// the slots save, load, clear, merge, sync and come back after a reload.
const BOT_CONFIG_PY = `
COINDCX_DEMO_TARGET_R = 1.5
COINDCX_DEMO_TRAIL_STEP_R = 0.25
COINDCX_DEMO_TRAIL_GAP_R = 0.5
COINDCX_DEMO_SHIFT_AT_R = 1.0
COINDCX_DEMO_SHIFT_TO_R = 0.75
COINDCX_DEMO_FILL_DAYS = 20
COINDCX_LIVE_MAX_OPEN = int(env_float("VICTUS_COINDCX_LIVE_MAX_OPEN", 0))
COINDCX_LIVE_MAX_DRAWDOWN_R = env_float("VICTUS_COINDCX_LIVE_MAX_DRAWDOWN_R", 12.0)   # from the best point
COINDCX_LIVE_TOUCHES = env_flag("VICTUS_COINDCX_LIVE_TOUCHES", False)
COINDCX_LIVE_BREAK_SL = os.getenv("VICTUS_COINDCX_LIVE_BREAK_SL", "wick_body") or "wick_body"
COINDCX_LIVE_SL_GAP_PCT = env_float("VICTUS_COINDCX_LIVE_SL_GAP_PCT", 0.75)
COINDCX_LIVE_FIB = env_flag("VICTUS_COINDCX_LIVE_FIB", True)
COINDCX_LIVE_FIB_LEVELS = tuple(
    level.strip() for level in os.getenv("VICTUS_COINDCX_LIVE_FIB_LEVELS", "L3,L4").split(",") if level.strip())
COINDCX_LIVE_FIB_BTC_FLAT_PCT = 1.5
COINDCX_LIVE_FIB_SL_GAP_PCT = 1.0
COINDCX_LIVE_FIB_EARLY_PCT = 0.05
COINDCX_LIVE_FIB_TARGET_R = 3.0     # # in a comment
COINDCX_LIVE_FIB_TRAIL_STEP_R = 1.0
COINDCX_LIVE_FIB_TRAIL_GAP_R = 1.0
COINDCX_LIVE_FIB_SHIFT_AT_R = 1.0
COINDCX_LIVE_FIB_SHIFT_TO_R = 0.25
COINDCX_LIVE_FIB_HOLD_DAYS = 20
COINDCX_LIVE_TREND_TL = env_flag("VICTUS_COINDCX_LIVE_TREND_TL", True)
COINDCX_LIVE_TREND_TF = "1d" if os.environ.get("VICTUS_COINDCX_LIVE_TREND_TF", "4h").strip().lower() == "1d" else "4h"
COINDCX_LIVE_TREND_COINS = tuple(s + "USD" for s in (
    "BTC ETH ZEC SOL HYPE XRP NEAR 1000PEPE BNB DOGE ENA WLD UNI SUI ADA LINK AVAX INJ FIL AAVE TAO "
    "TRUMP ARB PENGU ONDO TRX ASTER ETHFI ETC OP").split())
COINDCX_LIVE_TREND_EARLY_PCT = 0.2
COINDCX_LIVE_TREND_TARGET_R = 1.5
COINDCX_LIVE_TREND_TRAIL_STEP_R = 0.5
COINDCX_LIVE_TREND_TRAIL_GAP_R = 0.5
COINDCX_LIVE_TREND_SHIFT_AT_R = 1.0
COINDCX_LIVE_TREND_SHIFT_TO_R = 0.5
`;
async function autoTradeRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'signals-parity.json.gz'))).toString('utf8'));
  const files = {
    'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n',
    'fibtl_rebuild_results.json': JSON.stringify(fx.results),
    'fibtl_rebuild_meta.json': JSON.stringify(fx.meta),
  };
  const btc = step => { const out = []; for (let t = Math.floor((fx.now - 420 * 86400) / step) * step; t <= fx.now; t += step) { const p = 100000 * (1 + 0.12 * Math.sin(t / (86400 * 9))); out.push([t, p, p * 1.004, p * 0.996, p * (1 + 0.002 * Math.sin(t / 7000))]); } return out; };
  const candles = Object.assign({}, fx.candles, { BTCUSD_15m: btc(900), BTCUSD_4h: btc(14400), BTCUSD_1d: btc(86400) });
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  let reads = 0;
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end');
      reads++;
      const rows = (candles[q.get('symbol') + '_' + q.get('resolution')] || []).filter(x => x[0] >= a && x[0] <= b);
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }) });
    }
    return r.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')));
  page.on('dialog', d => d.dismiss());
  const settle = async () => {
    for (let i = 0, quiet = 0; i < 400; i++) {
      await page.waitForTimeout(150);
      if (await page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0 || mvLoading || mktLoading)) { quiet = 0; continue; }
      if (++quiet < 2) continue;
      const r0 = reads;
      await page.evaluate(() => renderSignalsTable());
      await page.waitForTimeout(250);
      if (reads === r0 && !(await page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0 || mvLoading || mktLoading))) return;
      quiet = 0;
    }
  };
  try {
    await page.clock.install({ time: new Date(fx.now * 1000) });
    await page.clock.resume();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined', null, { timeout: 20000 });
    // config.py -> the bot's rules (a changed fib target and levels, a 12R kill switch), the rules line on top.
    const cfg = await page.evaluate(text => {
      const p = parseBotCfg(text), junk = parseBotCfg('WATCHLIST = ["BTCUSD"]\nFOO = 1\n');
      botCfgTake(text); botSetMemo = null;
      const c = botCfg(), S = botSetups().S, fib = S.find(s => s.k === 'fib');
      state.ui.botOrders = Object.assign({}, state.ui.botOrders, { rules: "1D TL breaks only, wick/body SL on breaks, kill switch 9R from the best point; 1D TL with BTC trend, top 30: touches 0.2% early + breaks, wick/body SL, 1.5R + trail 0.5R, SL shift +1R -> +0.5R" });
      botSetMemo = null;
      const c2 = botCfg();
      state.ui.botOrders = Object.assign({}, state.ui.botOrders, { rules: "" }); state.ui.botCfg = null; botSetMemo = null;
      return { p, junk, coins: c.trendCoins.length, usd: c.trendCoins.filter(x => /USD$/.test(x)), lv: c.fibLevels, tgt: fib.cfg.sigTgt, off: fib.cfg.sigLvlOff, kill: c.killR, tf: c.trendTf,
        kill2: c2.killR, fib2: c2.fib, trend2: c2.trend, def: botCfg().killR };
    }, BOT_CONFIG_PY);
    check(cfg.p && Object.keys(cfg.p).length >= 30 && cfg.junk === null, 'config.py read: ' + JSON.stringify(cfg.p).slice(0, 300) + ' / not the bot\'s file: ' + JSON.stringify(cfg.junk));
    check(cfg.coins === 30 && !cfg.usd.length && cfg.tf === '4h', 'with-trend coins / timeframe: ' + cfg.coins + ' ' + cfg.usd.join(',') + ' ' + cfg.tf);
    check(cfg.lv.join() === 'L3,L4' && cfg.off.join() === 'L1,L2' && cfg.tgt === '3R' && cfg.kill === 12, 'fib levels, target, kill switch from config.py: ' + JSON.stringify(cfg));
    check(cfg.kill2 === 9 && cfg.fib2 === false && cfg.trend2 === true && cfg.def === 15, 'the bot\'s rules line wins on / off and the kill switch: ' + JSON.stringify(cfg));
    // The account limits by hand: coin busy (a working order until filled or cancelled, an open trade for good),
    // the kill switch from the best point of the closed trades, nothing placed for what has no result yet.
    const sim = await page.evaluate(() => {
      const d = 864e5, it = (key, coin, t, st, xt, r) => ({ key, coin, t: t * d, st, xt: xt == null ? undefined : xt * d, o: st === 'closed' ? { r } : null, s: 'brk' });
      const items = [it('a', 'BTC', 0, 'closed', 10, -1), it('j', 'LINK', 0, 'nofill'), it('b', 'BTC', 1, 'closed', 2, 1), it('h', 'DOGE', 1, 'open'), it('c', 'ETH', 2, 'closed', 3, -1),
        it('d', 'SOL', 4, 'closed', 5, -1.5), it('e', 'XRP', 6, 'closed', 7, -1), it('f', 'ADA', 8, 'closed', 9, 2), it('g', 'BTC', 11, 'closed', 12, 2), it('k', 'LINK', 19, 'closed', 21, 1),
        it('i', 'DOGE', 30, 'closed', 31, 1), it('l', 'UNI', 3, 'wait'), it('m', 'TAO', 3, 'none')];
      const c = { fillDays: 20, killR: 3, maxOpen: 0 };
      const on = botSim(items, c, { coin: true, kill: true }), off = botSim(items, c, { coin: false, kill: false });
      const cap = botSim(items, Object.assign({}, c, { maxOpen: 2 }), { coin: true, kill: false });
      return { taken: on.taken.map(x => x.key).join(''), skip: on.skip, kill: on.killFrom && on.killFrom.key, offN: off.taken.length, capSkip: cap.skip.open };
    });
    check(sim.taken === 'ajhcde' && sim.skip.coin === 3 && sim.skip.kill === 2 && sim.kill === 'f' && sim.offN === 11, 'limits by hand: taken ' + sim.taken + ' (want ajhcde), ' + JSON.stringify(sim));
    check(sim.capSkip > 0, 'a cap on open trades skips: ' + JSON.stringify(sim));
    // The tab.
    await page.evaluate(async () => {
      await signalsReady; while (sigAutoBusy) await new Promise(r => setTimeout(r, 100));
      state.ui.sigMkt = 'all'; await autoRefreshAlerts(true); switchTab('signals');
      state.ui.sigPeriod = { mode: 'all', from: '', to: '' }; setSigKind('auto');
    });
    await settle();
    const tab = await page.evaluate(() => {
      const vis = el => !!el && el.getClientRects().length > 0;
      const s = botLast.sim, closed = s.taken.filter(it => it.o), tot = closed.reduce((t, it) => t + it.o.r, 0);
      const card = l => { const c = document.querySelector('#botStrip [data-botcard="' + l + '"] .mono-num'); return c ? c.textContent.trim() : ''; };
      return { btn: (document.querySelector('#sigKindBar [data-kind="auto"]') || {}).textContent || '', bot: vis(document.getElementById('sigBot')), panels: vis(document.querySelector('#view-signals .sig-panels')),
        strip: vis(document.getElementById('sigEdgeStrip')), slots: vis(document.getElementById('sigSlotBar')), cards: document.querySelectorAll('#botStrip [data-botcard]').length,
        setups: [...document.querySelectorAll('#botSetups [data-botset]')].map(x => x.dataset.botset).join(), n: botLast.st.n, closed: closed.length, tot, fmtTot: rfmt(tot), stTot: botLast.st.tot, trades: card('Trades'), totR: card('Total R'),
        per: botLast.sets.map(x => x.s.k + ':' + x.items.length + '/' + x.items.filter(i => i.o).length).join(' '), waiting: botLast.sets.reduce((t, x) => t + x.items.filter(i => i.need).length, 0),
        open: s.taken.filter(it => it.st === 'open').map(it => it.key), noneTaken: s.taken.filter(it => it.st === 'none' || it.st === 'wait').length,
        busy: (() => { const by = {}; let bad = 0; s.taken.slice().sort((a, b) => a.t - b.t).forEach(it => { if (by[it.coin] > it.t) bad++; by[it.coin] = it.end; }); return bad; })() };
    });
    check(/^Auto/.test(tab.btn.trim()) && tab.bot && !tab.panels && !tab.strip && !tab.slots, 'Auto trade tab shows its card alone: ' + JSON.stringify(tab).slice(0, 300));
    check(tab.cards === 8 && tab.setups === 'brk,fib,trend', 'numbers and the three setups: ' + tab.cards + ' / ' + tab.setups);
    check(tab.n === tab.closed && tab.closed >= 5 && Math.abs(tab.tot - tab.stTot) < 1e-9 && tab.trades === String(tab.n) && tab.totR === tab.fmtTot, 'total = the closed trades taken: ' + JSON.stringify(tab));
    check(!tab.waiting && !tab.noneTaken && !tab.busy, 'every price read, nothing unplaced taken, one trade per coin: ' + JSON.stringify(tab));
    check(tab.per.split(' ').every(x => +x.split(':')[1].split('/')[1] > 0), 'every setup has graded alerts on the fixture: ' + tab.per);
    // Account manager: worst cases recomputed by hand from the same trades; the suggestion lands in the draft only.
    const am = await page.evaluate(() => {
      const c = botSetups().c, rows = botLast.rows.slice().sort((x, y) => (isFinite(x.xt) ? x.xt : x.t) - (isFinite(y.xt) ? y.xt : y.t));
      const usd = rows.map(it => it.o.r * botStratRisk(c, it.s)), mon = {};
      rows.forEach((it, i) => { const k = new Date(isFinite(it.xt) ? it.xt : it.t).toISOString().slice(0, 7); mon[k] = (mon[k] || 0) + usd[i]; });
      let e = 0, pk = 0, dd = 0; usd.forEach(v => { e += v; pk = Math.max(pk, e); dd = Math.max(dd, pk - e); });
      const a = botAcctLast.a, out = { open: !!document.getElementById('botAcct'), cards: document.querySelectorAll('#botAcctCards [data-botacctcard]').length, n: a.n, nWant: rows.length,
        total: Math.abs(a.total - usd.reduce((t, v) => t + v, 0)) < 1e-9, dd: Math.abs(a.dd - dd) < 1e-9, month: Math.abs(a.worstMonth.v - Math.min(...Object.values(mon))) < 1e-9,
        strat: a.strat.length === 3 && Math.abs(a.strat.reduce((t, x) => t + x.total, 0) - a.total) < 1e-9, proj: a.proj.length === 3 && a.proj.every(p => p.bad <= p.avg && p.avg <= p.good), noRec: !a.rec && !a.plans.length && !botAcctDraft(null, c),
        kill: a.killProb >= 0 && a.killProb <= 1, margin: a.margin.peak > 0 && a.margin.most >= 1 };
      // capital + a target: every plan's bad-case dip scales with its risk, the suggestion keeps inside the limit, Apply writes a draft only
      state.ui.botAcct = { cap: 1000, target: 60, dd: 20 }; renderSignalsTable();
      const b = botAcctLast.a, r = b.rec, pl = b.plans, d = botAcctDraft(r, c);
      out.plans = pl.length === 4 && pl.every(x => Math.abs(x.dip - b.ddRef * x.f) < 1e-9 && Math.abs(x.avg - b.avgMonth * x.f) < 1e-9) && !!r;
      out.rec = r.k === 'limit' ? r.dip <= 200 + 1e-6 : r.k === 'target' && !r.over;
      out.careful = pl.find(x => x.k === 'careful').risk <= pl.find(x => x.k === 'limit').risk && pl.find(x => x.k === 'limit').risk <= pl.find(x => x.k === 'bold').risk;
      out.btn = !!document.getElementById('botAcctPlans') && document.querySelectorAll('[data-botplanapply]').length === 4 && /Save to bot/.test(document.getElementById('botAcctRec').textContent);
      botAcctApply(pl.indexOf(r)); out.draft = botDraftSet().risk === d.risk && !state.ui.botSaved;
      // the dip as an amount: no capital needed, the limit is the amount
      state.ui.botAcct = { cap: 0, target: 0, dd: 20, ddAmt: 150, mode: 'amt' }; renderSignalsTable();
      const am2 = botAcctLast.a; out.amt = am2.limit === 150 && am2.plans.length === 3 && am2.plans.every(x => x.k === 'bold' || x.k === 'limit' || x.k === 'careful') && am2.plans.find(x => x.k === 'careful').risk <= am2.plans.find(x => x.k === 'limit').risk;
      state.ui.botAcct = { cap: 1, target: 0, dd: 20 }; renderSignalsTable(); out.tiny = !!botAcctLast.a.plans.find(x => x.k === 'limit').tooSmall;
      // stops and exits test: the row that is "now" is the setup's own result
      botSweepOn = true; botSweepMemo = null; renderSignalsTable();
      const sw = botSweepMemo && botSweepMemo.res || [];
      out.sweep = sw.length === 3 && sw.every(x => x.sl.rows.length >= 5 && x.tgt.rows.length >= 3);
      out.sweepNow = sw.every(x => { const row = x.tgt.rows.find(y => Math.abs(y.v - x.tgt.now) < 1e-9), own = botSim(botLast.sets.find(y => y.s.k === x.k).items, botSetups().c, { coin: true, kill: false }).taken.filter(it => it.o).reduce((t, it) => t + it.o.r, 0); return !!row && Math.abs(row.tot - own) < 1e-6; });
      out.sweepHtml = !!document.querySelector('[data-botsweep]');
      botSweepOn = false; botSweepMemo = null;
      delete state.ui.botAcct; delete state.ui.botDraft; botSetMemo = null; save(); renderSignalsTable();
      return out;
    });
    // Trade caps (hour / 4 hours / day, and one side a UTC day): worked out by hand on made-up alerts.
    const caps = await page.evaluate(() => {
      const M = 6e4, base = 864e5 * 20000, mk = (key, at, side) => ({ key, t: base + at, st: 'closed', o: { r: 1 }, coin: key, pr: { signal: { side } } });
      const c = { fillDays: 20, maxOpen: 0, killR: 0, maxPerHour: 2, maxPer4h: 3, maxPerDay: 5, maxSidePerDay: 0 };
      const rows = [['a', 0], ['b', 10], ['c', 20], ['d', 70], ['e', 80], ['f', 300], ['g', 360], ['h', 420]].map(([k, m]) => mk(k, m * M, 'long'));
      const r1 = botSim(rows, c, { coin: true, kill: false }), r2 = botSim(rows, c, { coin: true, kill: false, rate: false });
      const c2 = Object.assign({}, c, { maxPerHour: 0, maxPer4h: 0, maxPerDay: 0, maxSidePerDay: 2 });
      const side = [mk('s1', 0, 'short'), mk('s2', 5 * M, 'short'), mk('s3', 10 * M, 'short'), mk('l1', 15 * M, 'long'), mk('s4', 24 * 60 * M + 5 * M, 'short')];
      const r3 = botSim(side, c2, { coin: true, kill: false });
      return { t1: r1.taken.map(x => x.key).join(), s1: r1.skip.rate, t2: r2.taken.length, t3: r3.taken.map(x => x.key).join(), s3: r3.skip.rate, off: botSim(rows, Object.assign({}, c, { maxPerHour: 0, maxPer4h: 0, maxPerDay: 0 }), { coin: true, kill: false }).taken.length };
    });
    check(caps.t1 === 'a,b,d,f,g' && caps.s1 === 3 && caps.t2 === 8 && caps.off === 8 && caps.t3 === 's1,s2,l1,s4' && caps.s3 === 1, 'trade caps by hand: ' + JSON.stringify(caps));
    const amBad = Object.entries(am).filter(([k, v]) => v !== true && !['cards', 'n', 'nWant'].includes(k)).map(([k]) => k);
    check(am.cards === 6 && am.n === am.nWant && !amBad.length, 'Account manager checks failed: ' + amBad.join() + ' ' + JSON.stringify(am));
    // A setup Out leaves the account; the coin limit off takes every graded alert.
    const tog = await page.evaluate(() => {
      botSetOpt('set', 'fib'); const outFib = botLast.sim.taken.some(it => it.s === 'fib'), cls = document.querySelector('#botSetups [data-botset="fib"]').classList.contains('off');
      botSetOpt('set', 'fib'); botSetOpt('coin'); botSetOpt('kill');
      const all = botLast.sets.reduce((t, x) => t + x.items.filter(i => i.st !== 'wait' && i.st !== 'none').length, 0), n = botLast.sim.taken.length, sk = botLast.sim.skip.coin;
      botSetOpt('coin'); botSetOpt('kill');
      return { outFib, cls, all, n, sk, back: botOpt() };
    });
    check(!tog.outFib && tog.cls && tog.all === tog.n && tog.sk === 0 && tog.back.coin && tog.back.kill && !tog.back.off.length, 'In / Out and the limits switch: ' + JSON.stringify(tog));
    // Each setup = its own tab with the same settings (Open in ...): the same R alert by alert, and the trend setup the
    // very same alerts (Picks = the bot's coins, BTC day With trend on the 4h).
    for (const k of ['brk', 'fib', 'trend']) {
      const want = await page.evaluate(k => Object.fromEntries(botLast.sets.find(x => x.s.k === k).items.filter(i => i.o).map(i => [i.key, i.o.r])), k);
      await page.evaluate(k => botOpenIn(k), k);
      await settle();
      const got = await page.evaluate(() => withOutcomeCache(() => inSigScope(() => ({ kind: sigKind(), rows: Object.fromEntries(sigView.pairs.map(pr => { const o = outcomeOf(pr); return [String(pr.signal.key || pr.signal.id), o ? o.r : null]; })) }))));
      const keys = Object.keys(want), diff = keys.filter(x => got.rows[x] === undefined || got.rows[x] === null || Math.abs(got.rows[x] - want[x]) > 1e-9);
      check(keys.length > 0 && !diff.length, k + ': ' + diff.length + ' of ' + keys.length + ' trades differ from the ' + got.kind + ' tab: ' + diff.slice(0, 3).map(x => x + ' ' + want[x] + ' vs ' + got.rows[x]).join('; '));
      if (k === 'trend') { const tabN = Object.values(got.rows).filter(v => v != null).length; check(tabN === keys.length, 'trend: the Trendline tab has ' + tabN + ' trades, the setup ' + keys.length); }
    }
    // Saved 1 / 2 / 3 on the Fib tab (botOpenIn left the Trendline tab on the trend setup).
    const sl = await page.evaluate(() => {
      const out = {}, note = () => (document.getElementById('sigSlotNote') || {}).textContent || '', btn = () => document.getElementById('sigSlotSave');
      state.sigSlots = null; state.ui.sigSlotOn = {};
      setSigKind('trendline'); const tlTgt = state.ui.sigTgt; document.getElementById('sigSlotSave').click(); out.tl = slotPicked('trendline') === 1 && state.sigSlots.trendline[0].cfg.sigTgt === tlTgt && state.sigSlots.trendline[0].cfg.mktFilter === 'wtr';
      setSigKind('fib'); out.bar = document.getElementById('sigSlotBar').getClientRects().length > 0; out.fibEmpty = slotPicked('fib') === 0 && !document.querySelector('#sigSlotSeg .sl-dot.on, #sigSlotSeg button.on');
      state.ui.sigTgt = '2R'; renderSignalsTable(); btn().click();
      out.s1 = slotPicked('fib') === 1 && btn().disabled && /Slot 1 · saved/.test(note()) && !/changed since/.test(note());
      state.ui.sigTgt = '1R'; renderSignalsTable(); out.changed = /changed since/.test(note()) && btn().textContent === 'Save changes';
      document.querySelector('#sigSlotSeg [data-slot="2"]').click(); out.empty2 = state.ui.sigTgt === '1R' && btn().textContent === 'Save here';
      btn().click(); out.s2 = state.sigSlots.fib[1].cfg.sigTgt === '1R';
      document.querySelector('#sigSlotSeg [data-slot="1"]').click(); out.back = state.ui.sigTgt === '2R' && !/changed since/.test(note());
      out.dots = [...document.querySelectorAll('#sigSlotSeg [data-slot]')].map(b => b.querySelector('.sl-dot') ? 1 : 0).join('');
      setSigKind('trendline'); out.tlOwn = slotPicked('trendline') === 1 && state.ui.mktFilter === 'wtr';
      setSigKind('zone'); out.zoneHidden = !document.getElementById('sigSlotBar').getClientRects().length;
      setSigKind('fib'); document.getElementById('sigSlotClear').click(); out.ask = document.getElementById('sigSlotClear').textContent === 'Sure? Clear' && !!slotsOf('fib')[0];
      document.getElementById('sigSlotClear').click(); out.cleared = !slotsOf('fib')[0] && state.sigSlots.fib[0].cfg === null;
      const p = syncPayload(state); out.sync = !!p.sigSlots && p.sigSlots.fib[0].cfg === null && p.sigSlots.fib[1].cfg.sigTgt === '1R';
      const old = { fib: [{ at: '2020-01-01T00:00:00Z', cfg: { sigTgt: '3R' } }, { at: '2099-01-01T00:00:00Z', cfg: { sigTgt: '3R' } }, null], trendline: [null, null, { at: '2020-01-01T00:00:00Z', cfg: { sigTgt: '1.5R' } }] };
      const m = mergeSlots(state.sigSlots, old), m2 = mergeState(state, Object.assign(JSON.parse(JSON.stringify(syncPayload(state))), { sigSlots: old }));
      out.merge = m.fib[0].cfg === null && m.fib[1].cfg.sigTgt === '3R' && m.trendline[2].cfg.sigTgt === '1.5R' && m.trendline[0].cfg.mktFilter === 'wtr';
      out.mergeState = !!m2.sigSlots && m2.sigSlots.fib[1].cfg.sigTgt === '3R';
      out.junk = JSON.stringify(cleanSlots({ fib: [{ at: 5 }, { at: 'x', cfg: 'no' }, { at: 'y', cfg: { evil: 1, sigTgt: '2R' } }] }));
      save();
      return out;
    });
    const bad = Object.entries(sl).filter(([k, v]) => k !== 'dots' && k !== 'junk' && v !== true).map(([k]) => k);
    check(!bad.length && sl.dots === '110' && sl.junk === '{"fib":[null,null,{"at":"y","cfg":{"sigTgt":"2R"}}],"trendline":[null,null,null]}', 'saved settings: ' + bad.join(', ') + ' ' + JSON.stringify(sl));
    // Where the slots stand (v.238, lakky: "Slot not showing in ipad i saved in iPhone"): the other tab's slots, not synced yet, last sync.
    const where = await page.evaluate(() => {
      const keep = { slots: state.sigSlots, on: state.ui.sigSlotOn, sync: state.sync }, note = () => document.getElementById('sigSlotNote').textContent, out = {};
      state.sigSlots = { fib: [null, null, null], trendline: [{ at: '2026-12-05T17:29:00Z', cfg: { sigTgt: '2R' } }, null, null] }; state.ui.sigSlotOn = { fib: 1 };
      state.sync = { token: '', repo: '', branch: 'main', auto: false, lastAt: '', lastSha: '' };
      setSigKind('fib'); renderSignalsTable(); out.other = note();
      state.sync = Object.assign({}, state.sync, { token: 't', repo: 'v/r', lastAt: '2026-12-06T10:00:00Z' }); renderSignalsTable(); out.last = note();
      state.sigSlots.fib[0] = { at: '2026-12-06T11:00:00Z', cfg: { sigTgt: '2R' } }; renderSignalsTable(); out.newer = note();
      state.sync.lastAt = '2026-12-06T12:00:00Z'; renderSignalsTable(); out.synced = note();
      state.sigSlots = keep.slots; state.ui.sigSlotOn = keep.on; state.sync = keep.sync; renderSignalsTable();
      return out;
    });
    check(/Slot 1 is empty.*Trendline tab has slot 1 saved$/.test(where.other) && /synced 6 Dec/.test(where.last) && /not synced yet$/.test(where.newer) && !/not synced|Trendline tab/.test(where.synced), 'slot sync line: ' + JSON.stringify(where));
    // Kept on the device: back after a reload (read before the slot code's constants).
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady, null, { timeout: 20000 });
    const re = await page.evaluate(() => { switchTab('signals'); setSigKind('fib'); return { fib2: slotsOf('fib')[1] && slotsOf('fib')[1].cfg.sigTgt, tl1: !!slotsOf('trendline')[0], picked: slotPicked('fib'), bar: document.querySelectorAll('#sigSlotSeg [data-slot]').length }; });
    check(re.fib2 === '1R' && re.tl1 && re.picked === 1 && re.bar === 3, 'slots after a reload: ' + JSON.stringify(re));
    // A slot synced from another device with values of the wrong shape: picking it must not break the tab, and a
    // device that already took such a value (before v.228) gets the tab back after a reload (weekly audit 2026-12-06).
    const junk = await page.evaluate(() => {
      const out = [];
      const vals = [42, true, {}, [], ['x'], 'zz', { mode: 7 }];
      SLOT_KEYS.forEach(k => vals.forEach(v => {
        try {
          state.sigSlots = cleanSlots({ fib: [], trendline: [{ at: '2026-12-01T00:00:00Z', cfg: { [k]: v, sigTgt: '2R' } }] });
          setSigKind('trendline'); slotPick(1);
          const t = document.getElementById('view-signals').innerText, m = t.match(/\bNaN\b|\bundefined\b|\[object /);
          if (m) out.push(k + '=' + JSON.stringify(v) + ': ' + m[0]);
        } catch (e) { out.push(k + '=' + JSON.stringify(v) + ' threw ' + e.message); }
      }));
      const kept = cleanSlots({ fib: [], trendline: [{ at: 'z', cfg: { sigChan: 5, sigTgt: '2R', sigCoins: {}, sigPeriod: { mode: 'all' } } }] }).trendline[0].cfg;
      state.ui.sigChan = 42; state.ui.sigTgt = {}; state.ui.sigCoinPicks = 'BTC'; save();
      return { out, kept: JSON.stringify(kept), trades: state.trades.length };
    });
    check(!junk.out.length && junk.kept === '{"sigTgt":"2R","sigPeriod":{"mode":"all"}}', 'bad slot values: ' + junk.out.slice(0, 5).join(' / ') + ' kept ' + junk.kept);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady, null, { timeout: 20000 });
    const healed = await page.evaluate(() => { try { switchTab('signals'); setSigKind('trendline'); return { ok: true, chan: state.ui.sigChan, tgt: state.ui.sigTgt, picks: state.ui.sigCoinPicks, trades: state.trades.length }; } catch (e) { return { ok: false, why: e.message }; } });
    check(healed.ok && healed.chan === undefined && healed.tgt === undefined && healed.picks === undefined && healed.trades === junk.trades, 'bad settings healed on load: ' + JSON.stringify(healed));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Auto trade tab (the bot\'s config, its setups = their own tabs, limits by hand) and saved settings 1 / 2 / 3';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('auto trade: ' + e); });
}

// Dropped coins are deleted, Top 10 / 20 / 30 by volume on both brokers (lakky, 2026-11-14: "remove all those unnecessary
// alerts ... do not put hidden or show ... make sure top30 cryptos are available in coindcx and delta"). An older build's
// device (alerts on every symbol, Dropped "Shown") opens this one: alerts on symbols off the scanner's list go from memory
// and from IndexedDB, a real trade keeps its alert (as a trade copy), the scanner's config.py list is followed when it
// changes, and Top 10 / 20 / 30 count only coins CoinDCX and Delta both list.
async function droppedCoinsRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const cfgOf = crypto => 'CRYPTO_WATCHLIST: list[str] = [\n    # 2026-11-08: removed\n    # "QNTUSD",\n' + crypto.map(c => '    "' + c + 'USD",  # ' + c).join('\n') + '\n]\n\nOTHER_WATCHLIST = [\n    "SLVONUSD",\n    "XAUTUSD",\n]\n\nXSTOCK_WATCHLIST = [\n    "TSLAXUSD",\n    "SNDKBUSD",\n    "QQQXUSD",\n    # "SOXLBUSD",\n]\n';
  const NOV14 = ['BTC', 'ETH', 'ZEC', 'SOL', 'XRP', 'NEAR', 'HYPE', 'DOGE', 'SUI', 'UNI', 'BNB', 'ENA', '1000PEPE', 'WLD', 'ADA', 'LINK', 'AVAX', 'INJ', 'FIL', 'AAVE', 'TAO', 'ARB'];
  let cfg = cfgOf(NOV14);
  // The scanner's live trendline file: BTC (kept), QNT (dropped, one of your trades is on it), STRK (dropped, no trade).
  const sent = Date.parse('2026-10-15T09:30:00+05:30') / 1000;
  const tl = sym => JSON.stringify({ id: 'tl|' + sym + '|4h|0|1790236800|1790596800@' + sent, key: 'tl|' + sym + '|4h|0|1790236800|1790596800', kind: 'trendline', line: 0, market: 'crypto', plan: { entry: 100, side: 'long', sl: 98, target_r: 1 }, price: 100.5, sent_ts: sent, symbol: sym, tf: '4h' });
  const files = { 'fib_trendline_alert_records.jsonl': ['BTCUSD', 'QNTUSD', 'STRKUSD'].map(tl).join('\n') + '\n' };
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    if (u.endsWith('/victus-indicator-strategy/main/config.py')) return r.fulfill({ status: 200, contentType: 'text/plain', body: cfg });
    return r.abort();
  });
  // 12 live coins (+2 / -1 R by index), AAVE (back on 14 Nov, +3), 4 dropped (STRK, QNT, MRVL, META), a live xStock, gold, NSE.
  const live = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'LINK', 'SUI', 'UNI', 'ENA', 'WLD', 'NEAR'];
  const plan = live.map((c, i) => [c + 'USD', i % 2 ? -1 : 2]).concat([['AAVEUSD', 3], ['STRKUSD', -1], ['QNTUSD', -1], ['MRVLBUSD', -1], ['METAXUSD', -1], ['TSLAXUSD', 2], ['XAUTUSD', 1], ['RELIANCE', -1]]);
  const sigs = plan.map(([sym, r], i) => ({ id: 'dc' + i, key: 'dc' + i, kind: 'fib', date: '2026-10-' + String(i + 1).padStart(2, '0'), time: '10:00', symbol: sym, side: 'long', score: '',
    market: sym === 'RELIANCE' ? 'NSE' : 'CRYPTO', timeframe: '1D', channel: (sym === 'RELIANCE' ? 'NSE' : 'CRYPTO') + ' 1D', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 98, entry: 100 }));
  const t0 = seed.trades.find(t => t.accountId === 'acc_cry');
  const qnt = Object.assign({}, t0, { id: 'trq', date: '2026-10-15', exitDate: '2026-10-15', time: '10:30', exitTime: '12:00', symbol: 'QNTUSD', direction: 'long', entry: 100, stop: 98, exit: 102, setup: '', playRules: undefined });
  const st = Object.assign({}, seed, { trades: seed.trades.concat([qnt]), ui: { sigDropped: 'show', sigMkt: 'crypto', sigKind: 'fib' } });
  await ctx.addInitScript(([s, g]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.signals', g); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(st), JSON.stringify(sigs)]);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  const settle = () => page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded && state.ui.sigAutoAt && !sigAutoBusy, null, { timeout: 10000 });
  const stored = () => page.evaluate(async () => { const v = JSON.parse(await idbGet(SIG_KEY) || '[]'), c = JSON.parse(await idbGet('tapeAndTarget.sentSigs') || '[]'); return { n: v.length, syms: v.map(g => g.symbol).sort().join(','), copies: c.filter(g => /^trade:/.test(g.id)).map(g => g.key).sort().join(',') }; });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await settle();
    await page.waitForTimeout(400);
    const v = await page.evaluate(() => {
      const text = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ');
      Object.assign(state.ui, { sigKind: 'fib', sigMkt: 'crypto', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'alerts', mktFilter: '', sigTgt: '', sigNoFee: false, sigCoins: '', sigAsset: '', sigMarket: '', sigFold: {}, sigLvl: '' });
      switchTab('signals'); renderAll();
      const strip = () => { const t = text('sigEdgeStrip'); return [(t.match(/Alerts (\d+)/) || [])[1], (t.match(/Total R ([+-][\d.]+R)/) || [])[1]]; };
      const out = { def: strip(), syms: state.signals.map(g => g.symbol).sort().join(','), left: state.signals.filter(g => sigDropped(g)).length, row: !!document.getElementById('sigDropWrap') || !!document.getElementById('sigDropBar'),
        uiDropped: state.ui.sigDropped === undefined ? 'gone' : state.ui.sigDropped, list: (state.ui.sigLive || {}).list, tlKeys: state.signals.filter(g => g.kind === 'trendline').map(g => g.symbol).join(','),
        copies: sentSigs.filter(isTradeCopy).map(g => g.key).sort().join(','), qntAlert: ((tradeAlertMap().trq || {}).sig || {}).symbol || '' };
      const coins = k => document.querySelector('#sigCoinBar button[data-coins="' + k + '"]').click();
      state.ui.coinNames = true; renderSignalsTable();
      coins('top10'); out.t10 = [strip()[0], text('sigCoinVol')];
      coins('top20'); out.t20 = [strip()[0], text('sigCoinVol')];
      coins('top30'); out.t30 = [strip()[0], text('sigCoinVol')];
      coins('top3'); out.rankOpts = [...document.querySelectorAll('#sigCoinRank option')].map(o => o.value).join();
      document.getElementById('sigCoinRank').value = 'vol'; document.getElementById('sigCoinRank').dispatchEvent(new Event('change'));
      out.t3vol = text('sigCoinList');
      coins('');
      setSigSec('report'); out.cmp = [...document.querySelectorAll('#sigCoinCmp tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ').trim()).filter(x => /^Top (10|20|30)/.test(x));
      setSigSec('alerts');
      // What counts as dropped: a symbol off the list, any market but NSE.
      out.rule = ['BTCUSD', 'BTCUSDT', 'btc/usdt', '1000PEPEUSD', 'AAVEUSD', 'AVAXUSD', 'ARBUSD', 'MRVLBUSD', 'SOXLBUSD', 'METAXUSD', 'TSLAXUSD', 'SNDKBUSD', 'QQQXUSD', 'XAUTUSD', 'SLVONUSD', 'PAXGUSD', 'QNTUSD', 'STRKUSD'].map(sym => sym + ':' + (sigDropped({ symbol: sym, market: 'CRYPTO' }) ? 'x' : '-')).join(' ')
        + ' RELIANCE:' + (sigDropped({ symbol: 'RELIANCE', market: 'NSE' }) ? 'x' : '-') + ' QNT-in-NSE:' + (sigDropped({ symbol: 'QNT', market: 'NSE' }) ? 'x' : '-');
      return out;
    });
    const s1 = await stored();
    // 21 fib alerts: 12 live + AAVE + TSLAX + XAUT + RELIANCE = 16 kept; STRK, QNT, MRVL, META deleted.
    // R: live coins 2,-1,... = +6, AAVE +3, TSLAX +2, XAUT +1, RELIANCE -1 = +11.
    check(v.def[0] === '16' && v.def[1] === '+11.00R', 'fib strip after the purge (16 alerts, +11R): ' + JSON.stringify(v.def));
    check(v.left === 0 && !/STRK|QNT|MRVL|METAX/.test(v.syms) && /AAVEUSD/.test(v.syms) && /RELIANCE/.test(v.syms), 'dropped symbols deleted from memory: ' + v.syms);
    check(s1.n === 17 && !/STRK|QNT|MRVL|METAX/.test(s1.syms), 'IndexedDB holds the shorter list (16 fib + BTC TL): ' + JSON.stringify(s1));
    check(!v.row && v.uiDropped === 'gone', 'no Hidden / Shown row, old setting cleared: ' + JSON.stringify([v.row, v.uiDropped]));
    check(v.tlKeys === 'BTCUSD', 'scanner read takes BTC, never QNT or STRK: ' + v.tlKeys);
    check(v.copies === 'dc14,tl|QNTUSD|4h|0|1790236800|1790596800@1792036800' && s1.copies === v.copies, 'your QNT trade keeps its alerts as trade copies (STRK has none): ' + JSON.stringify([v.copies, s1.copies]));
    check(v.qntAlert === 'QNTUSD', 'the QNT trade still matches its alert: ' + v.qntAlert);
    check(Array.isArray(v.list) && v.list.length === 30 && v.list.indexOf('AAVE') !== -1 && v.list.indexOf('TSLA') !== -1 && v.list.indexOf('QNT') === -1, 'watchlist read from config.py (22 crypto + gold, silver, 3 xStocks + Bitunix names): ' + JSON.stringify(v.list));
    // Volume order of the 13 coins (9 Dec): BTC 17280, ETH 9251, SOL 1793, XRP 746, NEAR 392, DOGE 330, ENA 170, SUI 151, UNI 150, ADA 147, LINK 121, WLD 96, AAVE 92.
    check(v.t10[0] === '10' && /BTC, ETH, SOL, XRP, NEAR, DOGE, ENA, SUI, UNI, ADA/.test(v.t10[1]) && /on CoinDCX/.test(v.t10[1]) && !/LINK|WLD|AAVE/.test(v.t10[1].split(':')[1] || ''), 'Top 10 by volume: ' + JSON.stringify(v.t10));
    check(v.t20[0] === '13' && /every coin with alerts here \(13\)/.test(v.t20[1]) && v.t30[0] === '13' && /every coin with alerts here \(13\)/.test(v.t30[1]) && !/not on both/.test(v.t30[1]), 'Top 20 / Top 30 = all 13: ' + JSON.stringify([v.t20, v.t30]));
    check(v.rankOpts === 'cap,vol,alerts' && /BTC, ETH, SOL/.test(v.t3vol), 'Top 3 by volume: ' + JSON.stringify([v.rankOpts, v.t3vol]));
    check(v.cmp.length === 3 && /^Top 10 by volume/.test(v.cmp[0]) && /every coin here on CoinDCX \(13\)/.test(v.cmp[1]), 'report compare rows: ' + JSON.stringify(v.cmp));
    check(v.rule === 'BTCUSD:- BTCUSDT:- btc/usdt:- 1000PEPEUSD:- AAVEUSD:- AVAXUSD:- ARBUSD:- MRVLBUSD:x SOXLBUSD:x METAXUSD:x TSLAXUSD:- SNDKBUSD:- QQQXUSD:- XAUTUSD:- SLVONUSD:- PAXGUSD:x QNTUSD:x STRKUSD:x RELIANCE:- QNT-in-NSE:-', 'what counts as dropped: ' + v.rule);
    // config.py read: comments and type hints skipped; a file that is not the scanner's config changes nothing.
    const p = await page.evaluate(cfgs => cfgs.map(t => { const r = parseScannerWatchlist(t); return r ? r.join(',') : 'null'; }), [cfgOf(['BTC', 'ETH', '1000PEPE']), cfgOf(['ETH', 'SOL', 'XRP', 'DOGE']), 'CRYPTO_WATCHLIST = [\n "BTCUSD",\n]\n', '']);
    check(p[0] === '1000PEPE,BTC,ETH,QQQ,QQQX,SLVON,SNDK,SNDKB,TSLA,TSLAX,XAUT' && p.slice(1).every(x => x === 'null'), 'parseScannerWatchlist: ' + JSON.stringify(p));
    // The scanner drops WLD and adds ATOM (CoinDCX lists it, Delta does not): WLD goes at the next read; ATOM is kept
    // and, since 10 Dec (Delta left out), counts in Top 10 / 20 / 30 like any CoinDCX coin.
    cfg = cfgOf(NOV14.filter(c => c !== 'WLD').concat(['ATOM']));
    const w = await page.evaluate(async () => {
      const text = id => ((document.getElementById(id) || {}).innerText || '').replace(/\s+/g, ' ');
      state.ui.sigAutoAt = 0; await autoRefreshAlerts(true);
      const out = { syms: state.signals.filter(g => g.kind === 'fib').map(g => g.symbol).sort().join(','), list: state.ui.sigLive.list.join(',') };
      state.signals = state.signals.concat([{ id: 'dcatom', key: 'dcatom', kind: 'fib', date: '2026-10-25', time: '10:00', symbol: 'ATOMUSD', side: 'long', market: 'CRYPTO', timeframe: '1D', channel: 'CRYPTO 1D', filled: true, outcome: 'SL', resultR: -1, hasReportR: true, price: 100, stop: 98, entry: 100 }]);
      out.kept = purgeDropped(); save();
      state.ui.coinNames = true; renderSignalsTable();
      document.querySelector('#sigCoinBar button[data-coins="top30"]').click(); out.t30 = text('sigCoinVol');
      document.querySelector('#sigCoinBar button[data-coins=""]').click();
      return out;
    });
    check(!/WLD/.test(w.syms) && /AAVE/.test(w.syms) && /ATOM/.test(w.list) && !/WLD/.test(w.list) && w.kept === 0, 'scanner list change followed: ' + JSON.stringify(w));
    check(/13 coins/.test(w.t30) && /every coin with alerts here \(13\)/.test(w.t30) && !/not on CoinDCX/.test(w.t30), 'Top 30 counts a coin Delta does not list (CoinDCX does): ' + w.t30);
    // Reopened: the shorter list and the trade copies stay. The store write is async: wait until IndexedDB has ATOM.
    for (let i = 0; i < 50 && !/ATOMUSD/.test((await stored()).syms); i++) await page.waitForTimeout(100);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => signalsLoaded, null, { timeout: 10000 });
    await page.waitForTimeout(600);
    const r = await page.evaluate(() => ({ n: state.signals.filter(g => g.kind === 'fib').length, left: state.signals.filter(g => sigDropped(g)).length, copies: sentSigs.filter(isTradeCopy).length, qnt: ((tradeAlertMap().trq || {}).sig || {}).symbol || '' }));
    check(r.n === 16 && r.left === 0 && r.copies === 2 && r.qnt === 'QNTUSD', 'after reopening: ' + JSON.stringify(r));
  } catch (e) { errs.push('threw: ' + String(e.message).split('\n').slice(0, 2).join(' | ')); }
  await ctx.close();
  const label = 'Signals: dropped coins deleted (store, scanner reads, config.py list), trades keep their alert, Top 10 / 20 / 30 on both brokers';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// NSE alerts start on 1 Sep 2026 (lakky, 2026-11-14): older NSE alerts are deleted from the store and never taken
// from the scanner's files; crypto keeps 1 Jun; an NSE trade keeps the old alert it came from as a trade copy.
async function nseSinceRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const ts = d => Date.parse(d + 'T10:00:00+05:30') / 1000;
  const tl = (sym, mkt, d) => JSON.stringify({ id: 'tl|' + sym + '|1d|0|1|2@' + ts(d) + '|rb', key: 'tl|' + sym + '|1d|0|1|2', kind: 'trendline', line: 0, market: mkt, plan: { entry: 100, side: 'long', sl: 98, target_r: 1 }, price: 100.5, sent_ts: ts(d), symbol: sym, tf: '1d', rebuild: true });
  // The rebuilt history (from 1 Jun): INFY in August (not taken), WIPRO in September (taken), BTC in August (crypto, taken).
  const files = { 'fibtl_rebuild_records.jsonl': [tl('INFY.NS', 'nse', '2026-08-20'), tl('WIPRO.NS', 'nse', '2026-09-02'), tl('BTCUSD', 'crypto', '2026-08-20')].join('\n') + '\n',
    'fibtl_rebuild_meta.json': JSON.stringify({ since: '2026-05-31T18:30:00Z', cutoff: '2026-11-10T00:00:00Z', built_at: '2026-11-10T00:00:00Z' }) };
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) { const f = u.split('/').pop().split('?')[0]; return r.fulfill({ status: 200, contentType: 'text/plain', body: files[f] || (f.endsWith('.json') ? '{}' : '') }); }
    return r.abort(); // config.py unreadable: the built-in coin list
  });
  const row = (id, sym, date, r) => ({ id, key: id, kind: 'fib', date, time: '10:00', symbol: sym, side: 'long', score: '', market: /USD$/.test(sym) ? 'CRYPTO' : 'NSE',
    timeframe: '1D', channel: (/USD$/.test(sym) ? 'CRYPTO' : 'NSE') + ' 1D', filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 98, entry: 100, rb: true });
  const sigs = [row('ns1', 'RELIANCE', '2026-08-10', 2), row('ns2', 'TCS', '2026-08-31', -1), row('ns3', 'HDFCBANK', '2026-09-01', 2), row('ns4', 'INFY', '2026-10-05', -1),
    row('ns5', 'ITC', '2026-08-12', 2), row('ns6', 'BTCUSD', '2026-08-10', 2)];
  const t0 = seed.trades.find(t => t.accountId === 'acc_nse') || seed.trades[0];
  const itc = Object.assign({}, t0, { id: 'tritc', accountId: 'acc_nse', date: '2026-08-12', exitDate: '2026-08-12', time: '10:30', exitTime: '12:00', symbol: 'ITC', direction: 'long', entry: 100, stop: 98, exit: 102, setup: '', playRules: undefined });
  const st = Object.assign({}, seed, { trades: seed.trades.concat([itc]), ui: { sigMkt: 'all', sigKind: 'fib' } });
  await ctx.addInitScript(([s, g]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.signals', g); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(st), JSON.stringify(sigs)]);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  const stored = () => page.evaluate(async () => { const v = JSON.parse(await idbGet(SIG_KEY) || '[]'); return v.map(g => g.symbol).sort().join(','); });
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded && state.ui.sigAutoAt && !sigAutoBusy, null, { timeout: 10000 });
    await page.waitForTimeout(400);
    const v = await page.evaluate(() => (switchTab('signals'), {
      fib: state.signals.filter(g => g.kind === 'fib').map(g => g.symbol).sort().join(','),
      tl: state.signals.filter(g => g.kind === 'trendline').map(g => g.symbol + '@' + g.date).sort().join(','),
      copies: sentSigs.filter(isTradeCopy).map(g => g.symbol + '@' + g.date).sort().join(','),
      itc: ((tradeAlertMap().tritc || {}).sig || {}).symbol || '',
      edge: ['2026-08-31', '2026-09-01'].map(d => sigOld({ market: 'NSE', date: d }) ? 'x' : '-').join('') + (sigOld({ market: 'CRYPTO', date: '2026-06-01', symbol: 'BTCUSD' }) ? 'x' : '-') + (sigOld({ market: 'NSE' }) ? 'x' : '-'),
      tip: (document.querySelector('#sigMarketBar [title]') || {}).title || ''
    }));
    check(v.fib === 'BTCUSD,HDFCBANK,INFY', 'NSE fib alerts before 1 Sep deleted, crypto August kept: ' + v.fib);
    check(v.tl === 'BTCUSD@2026-08-20,WIPRO@2026-09-02', 'scanner read skips NSE before 1 Sep, takes crypto August: ' + v.tl);
    check(v.copies === 'ITC@2026-08-12' && v.itc === 'ITC', 'your August ITC trade keeps its alert as a trade copy: ' + JSON.stringify([v.copies, v.itc]));
    check(v.edge === 'x---', '31 Aug goes, 1 Sep stays, crypto and undated NSE never cut: ' + v.edge);
    check(/200 NSE stocks \(alerts from 1 Sep\)/.test(v.tip), 'Market row says when NSE starts: ' + v.tip);
    for (let i = 0; i < 50 && (await stored()).indexOf('RELIANCE') !== -1; i++) await page.waitForTimeout(100);
    const s1 = await stored();
    check(!/RELIANCE|TCS|ITC/.test(s1) && /HDFCBANK/.test(s1) && /WIPRO/.test(s1), 'IndexedDB holds no NSE before 1 Sep: ' + s1);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => signalsLoaded, null, { timeout: 10000 });
    await page.waitForTimeout(600);
    const r = await page.evaluate(() => ({ old: state.signals.filter(g => sigOld(g)).length, n: state.signals.length, itc: ((tradeAlertMap().tritc || {}).sig || {}).symbol || '' }));
    check(r.old === 0 && r.n === 5 && r.itc === 'ITC', 'after reopening: ' + JSON.stringify(r));
  } catch (e) { errs.push('threw: ' + String(e.message).split('\n').slice(0, 2).join(' | ')); }
  await ctx.close();
  const label = 'Signals: NSE alerts from 1 Sep (store, scanner reads), crypto from 1 Jun, an old NSE trade keeps its alert';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Best settings (its own section since v.215): every number is what the tab shows once "Use" is pressed. Real fixture alerts
// and Delta candles, the same as parityRun, through the whole search.
// Lighter Signals (lakky, 2026-11-16: "make signals more optimize and clear and sharp ... its getting bulk"):
// tighter filter rows, a dot on every row set away from its default, a Reset for Which alerts, phones open
// with both panels folded, no empty Score column on fib / trendline alerts, prices without trailing zeros,
// a calendar whose numbers fit, breakdown columns kept between redraws, and redraws while prices load
// spaced to how long a draw takes. Nothing here may change a number: the strip is compared before and after.
async function sigLightRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  // 30 alerts over 10 days in October, zone and fib, wins of +1.9R and losses of -1.08R, a few with big prices.
  const sigs = [];
  for (let i = 0; i < 30; i++) {
    const r = [1.9, -1.08, -1.08][i % 3], big = i % 5 === 4;
    sigs.push({ id: 'lt' + i, key: 'klt' + i, kind: i % 2 ? 'fib' : undefined, date: '2026-10-' + String(10 + i % 10).padStart(2, '0'), time: String(8 + i % 12).padStart(2, '0') + ':30',
      symbol: ['BTCUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD'][i % 4], side: i % 3 ? 'long' : 'short', score: i % 2 ? '' : '8/10', market: 'CRYPTO', timeframe: i % 4 ? '4H' : '1D',
      channel: i % 4 ? 'CRYPTO 4H' : 'CRYPTO 1D', level: i % 2 ? 'L3' : undefined, filled: true, outcome: r > 0 ? '+2R' : 'SL', resultR: r, hasReportR: true,
      price: big ? 64699.8 : 100, entry: big ? 64699.8 : 100, stop: big ? (i % 3 ? 64000 : 65400) : (i % 3 ? 99 : 101) });
  }
  const strip = () => page.evaluate(() => document.getElementById('sigEdgeStrip').innerText.replace(/\s+/g, ' '));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(list => {
      state.signals = list;
      Object.assign(state.ui, { sigKind: 'zone', sigPeriod: { mode: 'custom', from: '2026-10-01', to: '2026-10-31' }, sigChan: '', sigDay: '', sigCalMonth: '2026-10', sigSec: 'alerts', mktFilter: '', sigTgt: '', sigNoFee: false, sigSkipTiny: false, sigCoins: '', sigAsset: '', sigMarket: '' });
      switchTab('signals'); renderAll();
    }, sigs);
    // Compact filters (v.253): by default only Period / Exit at and changed rows show; All filters shows the rest.
    let cp = await page.evaluate(() => { window.__sigAllRows = false; state.ui.sigAllRows = false; renderSignalsTable(); const vis = id => Array.from(document.querySelectorAll('#' + id + ' .sig-row')).filter(r => r.offsetHeight).map(r => r.dataset.k || 'period');
      const o = { which: vis('sigWhichPanel'), rules: vis('sigRulesPanel'), btn: document.querySelector('#sigRulesPanel .sig-more').innerText }; toggleSigRows();
      o.allRules = vis('sigRulesPanel').length; o.btnAll = document.querySelector('#sigRulesPanel .sig-more').innerText; toggleSigRows(); window.__sigAllRows = true; state.ui.sigAllRows = false; renderSignalsTable(); return o; });
    check(cp.which.join() === 'period' && cp.rules.join() === 'tgt' && /^All filters \(7 more\)$/.test(cp.btn) && cp.allRules === 8 && /fewer/.test(cp.btnAll), 'compact filters: ' + JSON.stringify(cp));
    const before = await strip();
    let v = await page.evaluate(() => ({
      rows: Array.from(document.querySelectorAll('#sigRulesPanel .sig-row')).filter(r => r.offsetHeight).map(r => r.offsetHeight),
      chg: Array.from(document.querySelectorAll('#view-signals .sig-row.chg')).map(r => r.dataset.k),
      reset: document.getElementById('sigWhichReset').innerText, score: getComputedStyle(document.querySelector('#sigTable th.c-score')).display,
      px: Array.from(document.querySelectorAll('#signalsTableBody tr')).map(tr => tr.cells[5] && tr.cells[5].innerText).filter(Boolean)
    }));
    check(v.rows.length >= 6 && Math.max(...v.rows) <= 40, 'rule rows are one tight line each: ' + JSON.stringify(v.rows));
    check(!v.chg.length && !v.reset, 'nothing set: no dot, no Reset: ' + JSON.stringify(v));
    check(v.score !== 'none', 'zone alerts keep their Score column');
    check(v.px.includes('64699.8') && v.px.includes('100') && !v.px.some(x => /\.\d*0$/.test(x)), 'prices without trailing zeros: ' + JSON.stringify(v.px));
    // A rule and two filters set: their rows get the dot, Which alerts gets a Reset that clears only its own rows.
    await page.evaluate(() => { state.ui.sigTgt = '1.5R'; state.ui.sigChan = 'CRYPTO 4H'; state.ui.mktFilter = 'bull'; save(); renderSignalsTable(); });
    v = await page.evaluate(() => ({ chg: Array.from(document.querySelectorAll('#view-signals .sig-row.chg')).map(r => r.dataset.k).sort().join(','),
      dot: getComputedStyle(document.querySelector('.sig-row.chg .sig-lab'), '::before').content, btn: !!document.getElementById('sigWhichResetBtn') }));
    check(v.chg === 'btc,chan,tgt' && v.dot !== 'none' && v.btn, 'changed rows marked, Reset shown: ' + JSON.stringify(v));
    await page.click('#sigWhichResetBtn');
    v = await page.evaluate(() => ({ chan: state.ui.sigChan, mf: state.ui.mktFilter, tgt: state.ui.sigTgt, per: state.ui.sigPeriod.mode, open: document.getElementById('sigWhichPanel').open,
      chg: Array.from(document.querySelectorAll('#view-signals .sig-row.chg')).map(r => r.dataset.k).join(','), btn: !!document.getElementById('sigWhichResetBtn') }));
    check(v.chan === '' && v.mf === '' && v.tgt === '1.5R' && v.per === 'custom' && v.open && v.chg === 'tgt' && !v.btn, 'Which Reset clears its filters only, panel stays open: ' + JSON.stringify(v));
    await page.evaluate(() => { state.ui.sigTgt = ''; save(); renderSignalsTable(); });
    check(await strip() === before, 'numbers unchanged after the round trip: ' + before + ' / ' + await strip());
    // Fib alerts: no score, so no Score column; the cells are still there (hidden), the row has its 14 cells.
    await page.evaluate(() => setSigKind('fib'));
    v = await page.evaluate(() => ({ th: getComputedStyle(document.querySelector('#sigTable th.c-score')).display, td: getComputedStyle(document.querySelector('#signalsTableBody td.c-score')).display,
      cells: document.querySelector('#signalsTableBody tr').cells.length, kind: Array.from(document.querySelectorAll('#sigKindBar button')).map(b => b.innerText).join('|') }));
    check(v.th === 'none' && v.td === 'none' && v.cells === 14, 'fib table leaves out Score: ' + JSON.stringify(v));
    check(/^Zone alerts 15\|Fib alerts 15\|Trendline alerts 0\|Auto trade \d+$/.test(v.kind), 'kind bar reads the same on a laptop: ' + v.kind);
    // Calendar: every day's numbers fit its cell.
    const clip = () => page.evaluate(() => Array.from(document.querySelectorAll('#sigCalGrid .cal-cell')).filter(c => Array.from(c.querySelectorAll('span')).some(sp => sp.offsetWidth && sp.scrollWidth > c.clientWidth)).map(c => c.dataset.day));
    let cut = await clip();
    check(!cut.length, 'laptop calendar: nothing cut off: ' + cut.join(','));
    // Breakdown columns stay the same elements across a redraw (only cards that change column move).
    await page.evaluate(() => setSigSec('edge'));
    await page.waitForTimeout(100);
    v = await page.evaluate(() => { const a = Array.from(document.querySelectorAll('#sigBdGrid > .bd-col')); a.forEach((c, i) => { c._mark = 'c' + i; }); renderSignalsTable();
      const b = Array.from(document.querySelectorAll('#sigBdGrid > .bd-col')); return { n: a.length, same: b.length === a.length && b.every((c, i) => c._mark === 'c' + i), cards: document.querySelectorAll('#sigBdGrid .bd-card').length }; });
    check(v.n === 3 && v.same && v.cards === 8, 'breakdown columns kept on a redraw: ' + JSON.stringify(v));
    // Redraws while prices load: every 1.5 s for a quick draw, longer for a slow one, never past 6 s.
    v = await page.evaluate(() => { const was = sigDrawMs, now = Date.now(), out = [];
      [[20, 1600], [20, 1400], [500, 3900], [500, 4100], [5000, 5900], [5000, 6100]].forEach(([ms, ago]) => { sigDrawMs = ms; out.push(sigRedrawDue(now - ago)); });
      sigDrawMs = was; return out.join(','); });
    check(v === 'true,false,false,true,false,true', 'redraw spacing follows the draw time: ' + v);
    // Phone, first visit: both panels folded, their summaries readable; a tap opens one and is kept.
    await page.evaluate(() => { setSigSec('alerts'); delete state.ui.sigFold; save(); });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(list => { state.signals = list; state.ui.sigKind = 'fib'; switchTab('signals'); renderAll(); }, sigs);
    await page.waitForTimeout(150);
    v = await page.evaluate(() => ({ which: document.getElementById('sigWhichPanel').open, rules: document.getElementById('sigRulesPanel').open, sum: document.getElementById('sigWhichSum').innerText,
      stripTop: Math.round(document.getElementById('sigEdgeStrip').getBoundingClientRect().top + scrollY), wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      kindW: document.getElementById('sigKindBar').scrollWidth - document.getElementById('sigKindBar').clientWidth }));
    check(!v.which && !v.rules && /Fib alerts/.test(v.sum), 'phone opens with the filters folded: ' + JSON.stringify(v));
    check(v.stripTop < 700 && v.wide <= 0 && v.kindW <= 0, 'phone: numbers on the first screen, nothing wider than the screen: ' + JSON.stringify(v));
    cut = await clip();
    check(!cut.length, 'phone calendar: nothing cut off: ' + cut.join(','));
    await page.click('#sigRulesPanel > summary');
    await page.waitForTimeout(100);
    v = await page.evaluate(() => ({ open: document.getElementById('sigRulesPanel').open, fold: state.ui.sigFold }));
    check(v.open && v.fold && v.fold.rules === false && v.fold.which === true, 'a tap opens it and is kept: ' + JSON.stringify(v));
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(list => { state.signals = list; switchTab('signals'); renderAll(); }, sigs);
    v = await page.evaluate(() => [document.getElementById('sigWhichPanel').open, document.getElementById('sigRulesPanel').open]);
    check(JSON.stringify(v) === '[false,true]', 'kept after a reload: ' + JSON.stringify(v));
  } catch (e) {
    errs.push('threw: ' + e.message.split('\n').slice(0, 4).join(' | '));
  }
  await ctx.close();
  const label = 'Signals lighter: tight rows, changed-row dots, Which Reset, phone folded, no empty Score column, calendar fits, same numbers';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push(label + ': ' + e); });
}

// Longer periods, Safety and the biggest fall (lakky, 2026-12-09), worked out by hand.
async function fallRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    const o = await page.evaluate(() => {
      const bad = [], near = (a, b) => Math.abs(a - b) < 1e-6;
      // Period: N months back, labels, the picker's modes.
      [['3m', 3], ['6m', 6], ['9m', 9], ['12m', 12], ['5m', 5]].forEach(([m, n]) => {
        state.ui.sigDay = ''; state.ui.sigPeriod = { mode: m, from: '', to: '' };
        const d = new Date(); d.setMonth(d.getMonth() - n); const r = sigPeriodRange();
        if (r.from !== iso(d) || r.to !== iso(new Date())) bad.push('range ' + m + ' ' + JSON.stringify(r));
        if (sigPeriodLabel(m) !== n + ' Months') bad.push('label ' + m + ' ' + sigPeriodLabel(m));
      });
      if (sigMonthsOf('13m') || sigMonthsOf('0m') || sigMonthsOf('x') || sigPeriodLabel('1m') !== '1 Month' || sigPeriodLabel('all') !== 'All') bad.push('month parse');
      // Fall by hand: f 10%, +1 -1 -1 +1 -> 1.1, .99, .891, .9801: peak 1.1, low .891 = 19%.
      if (!near(fallPct([1, -1, -1, 1], 0.1), 100 * (1 - 0.891 / 1.1))) bad.push('fallPct ' + fallPct([1, -1, -1, 1], 0.1));
      const m = bsMonths(['2026-01-02', '2026-01-09', '2026-02-01', '2026-03-01', '2026-03-05'], [1, -0.5, -1, 2, -1]);
      if (m.mn !== 3 || m.mneg !== 1) bad.push('months ' + JSON.stringify(m));
      // Safety re-rank: a limit pushes a deeper fall below a shallower one however much it made; months likewise.
      const R = bsRankOf('tot'), A = { n: 50, tot: 20, ddp: 70, mneg: 0 }, B = { n: 50, tot: 5, ddp: 20, mneg: 2 };
      BS_SAFE.lim = 0; BS_SAFE.mpos = false;
      if (!(R.v(A) > R.v(B))) bad.push('no limit: more R first');
      BS_SAFE.lim = 50; if (!(R.v(B) > R.v(A))) bad.push('fall limit');
      BS_SAFE.lim = 0; BS_SAFE.mpos = true; if (!(R.v(A) > R.v(B))) bad.push('months');
      BS_SAFE.mpos = false;
      // The biggest fall: 12 wins, then 20 SELL losses on ETH, then wins again.
      const rows = []; let day = 0;
      const dstr = n => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
      const g = (side, sym) => ({ symbol: sym, side, kind: 'trendline', date: '', time: '10:00', channel: 'crypto_1d', key: 'k' });
      for (let i = 0; i < 12; i++) rows.push({ d: dstr(day++), r: 1, g: g('long', 'BTCUSDT'), ex: '+1R', coin: 'BTC' });
      for (let i = 0; i < 20; i++) rows.push({ d: dstr(day++), r: -1, g: i < 15 ? g('short', 'ETHUSDT') : g('long', 'BTCUSDT'), ex: 'SL', coin: i < 15 ? 'ETH' : 'BTC' });
      for (let i = 0; i < 30; i++) rows.push({ d: dstr(day++), r: 1, g: g('long', 'BTCUSDT'), ex: '+1R', coin: 'BTC' });
      rows.forEach(x => { x.g.date = x.d; });
      const a = fallAnalyse(rows, 0.1);
      if (!a || a.few || a.none) bad.push('analyse ' + JSON.stringify(a)); else {
        if (a.peakDate !== dstr(11) || a.lowDate !== dstr(31)) bad.push('dates ' + a.peakDate + ' ' + a.lowDate);
        if (!near(a.dd, fallPct(rows.map(x => x.r), 0.1))) bad.push('dd ' + a.dd);
        if (a.inS.n !== 20 || a.inS.win !== 0 || a.maxRun !== 20) bad.push('stretch ' + JSON.stringify(a.inS) + a.maxRun);
        if (!a.reasons.some(x => x.dim === 'Coin' && x.label === 'ETH') || !a.reasons.some(x => x.dim === 'Side' && x.label === 'Sell')) bad.push('reasons ' + JSON.stringify(a.reasons.map(x => x.dim + x.label)));
        if (!a.recDate) bad.push('recovery');
        const p = a.odds.rows.find(r => r.label.startsWith('same length')).p;
        if (!(p[0] >= 0 && p[0] <= 100)) bad.push('odds ' + p);
        // Good vs bad phase: the 30 wins after the low are all BTC longs; the fall was 15 ETH sells + 5 BTC buys.
        if (!a.regime || a.regime.bad.n !== 20 || a.regime.good.n !== 30 || a.regime.good.win !== 100) bad.push('regime ' + JSON.stringify(a.regime && [a.regime.bad, a.regime.good]));
        else if (!a.regime.mix.some(m => m.k === 'side' && m.items.some(x => x.label === 'Sell' && Math.round(x.pb) === 75 && x.pg === 0))) bad.push('regime side mix ' + JSON.stringify(a.regime.mix));
        const html = fallHtml(a, 'sigFall');
        if (!/Why the losses kept coming/.test(html) || !/Chance it happens again/.test(html) || !/Coin: ETH/.test(html) || !/Why good periods and bad periods/.test(html)) bad.push('html');
      }
      // Odds: only wins never falls; only losses always fall >= 30% over a long run.
      const up = Array.from({ length: 40 }, (_, i) => ({ d: dstr(i), r: 1 })), dn = Array.from({ length: 40 }, (_, i) => ({ d: dstr(i), r: -1 }));
      const ou = fallOdds(up, 0.1, 10), od = fallOdds(dn, 0.1, 10);
      if (ou.rows.some(r => r.p[0] !== 0)) bad.push('odds up ' + JSON.stringify(ou.rows.map(r => r.p)));
      if (od.rows[od.rows.length - 1].p[0] !== 100) bad.push('odds down ' + JSON.stringify(od.rows.map(r => r.p)));
      if (!fallAnalyse(rows.slice(0, 5), 0.1).few) bad.push('few');
      return bad;
    });
    check(!o.length, 'Longer periods, Safety and biggest fall by hand: ' + JSON.stringify(o));
    // The section opens on its own tab, and the coin names hide behind a button.
    const sec = await page.evaluate(() => { switchTab('signals'); return SIG_SECS.some(x => x.k === 'fall') && !!document.getElementById('sigFall') && typeof toggleCoinNames === 'function'; });
    check(sec, 'Losing stretch section and coin names toggle exist');
  } catch (e) { errs.push('error: ' + e.message); }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Periods 3-12 months, Safety re-rank, biggest fall and chance of it again, by hand');
  errs.forEach(e => { console.log('     ' + e); failures.push(e); });
}
// Multi-pick filters and Best settings "Compare my picks" (lakky, 2026-12-09).
async function multiPickRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'signals-parity.json.gz'))).toString('utf8'));
  const files = { 'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n', 'fibtl_rebuild_results.json': JSON.stringify(fx.results), 'fibtl_rebuild_meta.json': JSON.stringify(fx.meta) };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end'), ser = fx.candles[q.get('symbol') + '_' + q.get('resolution')];
      const rows = (ser || []).filter(x => x[0] >= a && x[0] <= b);
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }) });
    }
    return r.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  try {
    await page.clock.install({ time: new Date(fx.now * 1000) });
    await page.clock.resume();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined', null, { timeout: 20000 });
    await page.evaluate(async () => {
      await signalsReady; while (sigAutoBusy) await new Promise(r => setTimeout(r, 100));
      state.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
      await autoRefreshAlerts(true); switchTab('signals');
      Object.assign(state.ui, { sigKind: 'fib', sigPeriod: { mode: 'custom', from: '2026-10-10', to: '2026-10-25' }, sigDay: '', sigChan: '', sigMarket: '', sigCoins: '', mktFilter: '', mvFilter: '', sigTgt: '', sigHold: 'tp', sigNoFee: false, sigLvl: '' });
      renderSignalsTable();
    });
    // 1) The helpers by hand: pick order, toggling, old single values, junk.
    const h = await page.evaluate(() => {
      const bad = [], eq = (a, b, m) => { if (a !== b) bad.push(m + ': ' + JSON.stringify(a) + ' not ' + JSON.stringify(b)); };
      state.ui.mktFilter = 'bear'; eq(mktFilter(), 'bear', 'old single value');
      state.ui.mktFilter = 'wtr,bull,junk,bull'; eq(mktFilter(), 'bull,wtr', 'order, junk, repeat');
      eq(toggleSel('bull', 'side', MKT_ORDER), 'bull,side', 'toggle on'); eq(toggleSel('bull,side', 'bull', MKT_ORDER), 'side', 'toggle off'); eq(toggleSel('bull', 'bull', MKT_ORDER), '', 'toggle last off');
      eq(mktDayPass('bull,side', 'side', 'long'), true, 'any of two'); eq(mktDayPass('bull,side', 'bear', 'long'), false, 'none of two');
      eq(mktDayPass('wtr,side', 'side', 'long'), true, 'kind + relation'); eq(mktDayPass('wtr,side', 'bear', 'short'), true, 'with trend short on bear'); eq(mktDayPass('wtr,side', 'bear', 'long'), false, 'against');
      eq(mktFilterLabel('bull,side'), 'Bullish + Sideways', 'label'); eq(mktOnTxt('bull,side'), 'on BTC bullish days or on BTC sideways days', 'text');
      state.ui.mvFilter = 'flat,with,x'; eq(mvFilter(), 'with,flat', 'move order'); eq(mvLabel('with,flat'), 'With BTC or BTC flat', 'move label');
      state.ui.mktFilter = ''; state.ui.mvFilter = '';
      setMktFilter('mktCalSignals', 'bull'); setMktFilter('mktCalSignals', 'side'); eq(mktFilter(), 'bull,side', 'tap two');
      setMktFilter('mktCalSignals', 'bull'); eq(mktFilter(), 'side', 'tap one off'); setMktFilter('mktCalSignals', ''); eq(mktFilter(), '', 'All clears');
      setMvFilter('mktCalSignals', 'with'); setMvFilter('mktCalSignals', 'flat'); eq(mvFilter(), 'with,flat', 'tap two moves'); setMvFilter('mktCalSignals', '');
      return bad;
    });
    check(!h.length, 'helpers: ' + h.join(' | '));
    // 2) On the real alerts: two BTC days at once = the two on their own added up; two moves too; the bars show both on.
    const d = await page.evaluate(() => {
      const bad = [], real = mktBiasOn, realMv = mvOfSig, kinds = ['bull', 'bear', 'side'], moves = ['with', 'against', 'flat'];
      let i = 0; const memo = {};
      mktBiasOn = (date, time) => kinds[(memo[date + time] ??= i++) % 3];
      mvOfSig = sig => moves[(String(sig.id || sig.key || sig.date + sig.time + sig.symbol).length + String(sig.symbol).charCodeAt(0)) % 3];
      try {
        const n = () => { sigVisible = SIG_PAGE; renderSignalsTable(); return sigView.pairs.length; };
        const set = (a, b) => { state.ui.mktFilter = a; state.ui.mvFilter = b; return n(); };
        const all = set('', ''), b = set('bull', ''), r = set('bear', ''), s = set('side', ''), br = set('bull,bear', ''), all3 = set('bull,bear,side', '');
        if (!(b && r && s)) bad.push('each kind has alerts ' + [b, r, s]);
        if (br !== b + r) bad.push('bull+bear ' + br + ' not ' + (b + r));
        if (all3 !== all) bad.push('all three kinds ' + all3 + ' not ' + all);
        const w = set('', 'with'), a = set('', 'against'), wa = set('', 'with,against');
        if (wa !== w + a || !w || !a) bad.push('with+against ' + wa + ' not ' + (w + a));
        const both = set('bull,side', 'with,flat'), one = set('bull', 'with') + set('bull', 'flat') + set('side', 'with') + set('side', 'flat');
        if (both !== one) bad.push('two x two ' + both + ' not ' + one);
        // The bars: both picked buttons are on, All is off; the count under All is the whole view.
        set('bull,side', 'with,flat');
        const on = [...document.querySelectorAll('#sigMktBar button[data-btcday]')].filter(x => /amber|emerald|rose|sky|violet|slate-2/.test(x.className) && x.dataset.btcday).map(x => x.dataset.btcday).join();
        if (document.querySelectorAll('#sigMktBar button[data-btcday]').length < 6) bad.push('btc day bar missing');
        const hint = document.getElementById('sigWhichSum').innerText;
        if (!/bullish days or .*sideways days/i.test(hint)) bad.push('summary line: ' + hint);
        // A pick that keeps nothing still says why.
        set('side', 'with'); state.ui.mktFilter = 'side'; state.ui.mvFilter = 'with';
        return bad.concat(on ? [] : ['no picked button looked on']);
      } finally { mktBiasOn = real; mvOfSig = realMv; state.ui.mktFilter = ''; state.ui.mvFilter = ''; }
    });
    check(!d.length, 'on alerts: ' + d.join(' | '));
    // 2b) Type: two trendline types at once = each on its own added up; the bar shows both on.
    const ty = await page.evaluate(() => {
      const bad = [];
      Object.assign(state.ui, { sigKind: 'trendline', sigTlType: '' }); sigVisible = SIG_PAGE; renderSignalsTable();
      const n = k => { state.ui.sigTlType = k; sigVisible = SIG_PAGE; renderSignalsTable(); return sigView.pairs.length; };
      const all = n(''), kinds = ['support', 'resistance', 'spbr', 'rsbr'], each = kinds.map(n);
      if (!each.some(x => x > 0)) bad.push('no type has alerts ' + each);
      const sr = n('support,resistance'); if (sr !== each[0] + each[1]) bad.push('support+resistance ' + sr + ' not ' + (each[0] + each[1]));
      const tb = n('touch,br'); if (tb !== all) bad.push('touch+br ' + tb + ' not ' + all);
      if (sigTlKey() !== 'touch,br') bad.push('key ' + sigTlKey());
      state.ui.sigTlType = 'br,support,junk'; if (sigTlKey() !== 'support,br') bad.push('order ' + sigTlKey());
      state.ui.sigTlType = ''; setSigTlType('support'); setSigTlType('spbr'); if (sigTlKey() !== 'support,spbr') bad.push('tap two ' + sigTlKey());
      renderSignalsTable();
      const on = [...document.querySelectorAll('#sigTlBar button')].filter(b => /amber/.test(b.className)).map(b => b.dataset.tltype).join();
      if (on !== 'support,spbr') bad.push('bar on ' + on);
      setSigTlType('support'); setSigTlType('spbr'); if (sigTlKey() !== '') bad.push('untick both ' + sigTlKey());
      state.ui.sigKind = 'fib'; state.ui.sigTlType = ''; renderSignalsTable();
      return bad;
    });
    check(!ty.length, 'type multi: ' + ty.join(' | '));
    // 3) Compare my picks: only ticked options are tried, every other setting stays, ranked with the same rules.
    const c = await page.evaluate(async () => {
      const bad = [];
      state.ui.bsOpt = { v: 2, mode: 'deep', rank: 'steady', off: [], cmp: true, pick: { tgt: ['1R', '1.5R'], sl: [] } };
      let o = bsOpt();
      if (!o.cmp || JSON.stringify(o.pick) !== '{"tgt":["1R","1.5R"]}') bad.push('pick kept/cleaned ' + JSON.stringify(o.pick));
      if (o.off.indexOf('tgt') !== -1 || o.off.indexOf('sl') === -1 || o.off.length !== bsDimsFor('fib').length + BS_DIMS.filter(x => x.tl).length - 1 + 0 && o.off.length < 5) bad.push('off = unticked settings ' + o.off.join());
      const cur = bsSnap(), start = bsCmpStart(cur, o);
      if (start.sigTgt !== '1R') bad.push('start on first tick ' + start.sigTgt);
      const ctx = bsCtx(start), tgt = BS_DIMS.find(x => x.id === 'tgt');
      const keys = bsOptions(tgt, start, ctx).map(x => x.key).sort().join();
      if (keys !== '1.5R,1R') bad.push('tgt options ' + keys);
      // Off: the whole list is back.
      BS.noPick = true; const full = bsOptions(tgt, start, ctx).length; BS.noPick = false;
      if (full < 4) bad.push('unfiltered tgt options ' + full);
      // Two rules ticked together: Exit 1R/2R x SL Wick/Body = at most 4 ways, only those.
      const sl = BS_DIMS.find(x => x.id === 'sl'), slKeys = bsOptions(sl, start, ctx).map(x => x.key);
      const want = slKeys.slice(0, 2);
      state.ui.bsOpt = { v: 2, mode: 'every', rank: 'steady', off: [], cmp: true, pick: { tgt: ['1R', '2R'], sl: want } };
      o = bsOpt();
      const c2 = bsCountNow();
      if (c2.rules > 4 || c2.rules < 1 || c2.sets !== 1) bad.push('compare count ' + JSON.stringify([c2.rules, c2.sets]));
      // The card draws the lists; ticks toggle; Any settings brings the normal rows back.
      renderBestCard();
      const rows = [...document.querySelectorAll('#sigBestPicks [data-bspickrow]')].map(x => x.dataset.bspickrow).join();
      if (rows.indexOf('tgt') === -1 || rows.indexOf('sl') === -1) bad.push('pick rows ' + rows);
      if (document.querySelector('#sigBestCtl [data-bsinc]')) bad.push('May change rows should be hidden in compare mode');
      const chip = document.querySelector('#sigBestPicks button[data-d="tgt"][data-k="2R"]');
      if (!chip || chip.dataset.on !== '1') bad.push('2R chip on');
      chip.click(); if (bsOpt().pick.tgt.join() !== '1R') bad.push('untick 2R ' + JSON.stringify(bsOpt().pick));
      bsSetOpt({ cmp: false });
      if (!document.querySelector('#sigBestCtl [data-bsinc]')) bad.push('May change rows are back');
      if (bsOpt().off.join() !== '') bad.push('off restored ' + bsOpt().off.join());
      return bad;
    });
    check(!c.length, 'compare setup: ' + c.join(' | '));
    // 4) The search itself tries only the ticked mixes, and the best is one of them.
    const run = await page.evaluate(async () => {
      const bad = [];
      state.ui.bsOpt = { v: 2, mode: 'all', rank: 'steady', off: [], cmp: true, pick: { tgt: ['1R', '2R'], sl: [] } };
      state.ui.sigTgt = '';
      await bsRun();
      const r = BS.res;
      if (!r) return ['no result'];
      if (r.tooFew) return bad;
      if (!r.inc || r.inc.join() !== 'tgt') bad.push('only Exit at searched: ' + (r.inc || []).join());
      const tried = r.every ? r.every.mixes : null;
      if (tried != null && tried > 2) bad.push('mixes tried ' + tried);
      (r.top || []).forEach((t, i) => { if (['1R', '2R'].indexOf(t.cfg.sigTgt) === -1) bad.push('top row ' + i + ' outside the ticks: ' + t.cfg.sigTgt); });
      if (!r.combo || ['1R', '2R'].indexOf(r.combo.cfg.sigTgt) === -1) bad.push('best outside the ticks ' + (r.combo && r.combo.cfg.sigTgt));
      return bad;
    });
    check(!run.length, 'compare search: ' + run.join(' | '));
  } catch (e) { errs.push('exception: ' + e.message); }
  await ctx.close();
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Multi-pick BTC filters and Best settings Compare my picks');
  errs.forEach(e => { console.log('     ' + e); failures.push(e); });
}
async function bestSettingsRun() {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'signals-parity.json.gz'))).toString('utf8'));
  const files = { 'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n', 'fibtl_rebuild_results.json': JSON.stringify(fx.results), 'fibtl_rebuild_meta.json': JSON.stringify(fx.meta) };
  const nseBlobs = {};
  Object.entries(fx.nse || {}).forEach(([p, text]) => { nseBlobs[crypto.createHash('sha1').update(text).digest('hex')] = { path: p, text }; });
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => {
    const u = r.request().url();
    if (u.includes('/scanner-runtime-state/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: files[u.split('/').pop().split('?')[0]] || '' });
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/trees/nse-candles')) return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ tree: Object.keys(nseBlobs).map(sha => ({ path: nseBlobs[sha].path, type: 'blob', sha })) }) });
    if (u.startsWith('https://api.github.com/repos/victus/sync/git/blobs/')) { const b = nseBlobs[u.split('/').pop()]; return r.fulfill({ status: b ? 200 : 404, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' }, body: b ? b.text : '{}' }); }
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) {
      const q = new URL(u).searchParams, a = +q.get('start'), b = +q.get('end'), ser = fx.candles[q.get('symbol') + '_' + q.get('resolution')];
      const rows = (ser || []).filter(x => x[0] >= a && x[0] <= b);
      return r.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows.map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) }) });
    }
    return r.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.dismiss());
  try {
    await page.clock.install({ time: new Date(fx.now * 1000) });
    await page.clock.resume();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && typeof signalsReady !== 'undefined', null, { timeout: 20000 });
    await page.evaluate(async () => {
      await signalsReady; while (sigAutoBusy) await new Promise(r => setTimeout(r, 100));
      state.ui.sigMkt = 'all';
      state.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
      await autoRefreshAlerts(true); switchTab('signals');
      Object.assign(state.ui, { sigCap: 0, sigOne: false, sigCapWin: '1d', sigKind: 'fib', sigPeriod: { mode: 'custom', from: '2026-10-10', to: '2026-10-25' }, sigDay: '', sigChan: '', sigMarket: '', sigCoins: '', mktFilter: '', sigTgt: '', sigHold: 'tp', sigNoFee: false, sigLvl: '', sigLvlOff: [], sigTlType: '', sigSec: 'best' });
      // Every setting may change here (Channel and Market too), so the search's channel paths are checked; the default
      // (Channel and Market stay) is checked in 4b.
      state.ui.bsOpt = { v: 2, mode: 'deep', rank: 'steady', off: ['cap', 'one'] }; save(); renderSignalsTable();   // Max trades stays here; its own checks are the capped mixes in the fast = exact loop
    });
    const settle = async () => {
      for (let i = 0, quiet = 0; i < 400 && quiet < 3; i++) {
        await page.waitForTimeout(150);
        if (await page.evaluate(() => tgtBusy || slcBusy || tgtQ.length > 0 || slcQ.length > 0)) { quiet = 0; continue; }
        quiet++; await page.evaluate(() => renderSignalsTable());
      }
    };
    await settle();
    // 0) Holds up / likely luck across Signals (lakky, 2026-12-03: "I liked this likely luck addon i want it more in other
    // results and also expand it over the signals"). The verdict by hand on made-up results, then the marks on the tab.
    const lk = await page.evaluate(() => {
      const bad = [], cut = '2026-01-15', mk = (a, b) => a.map(r => ({ d: '2026-01-01', r })).concat(b.map(r => ({ d: '2026-02-01', r })));
      const rep = (n, v, w) => Array.from({ length: n }, (_, i) => v + (i % 2 ? w || 0.5 : -(w || 0.5)));
      const cases = [['ok', mk(rep(30, 1), rep(20, 0.8))], ['weak', mk(rep(30, 1), rep(20, 0.3))], ['weak', mk(rep(30, 0.2, 3), rep(20, 0.2, 3))], ['luck', mk(rep(30, 1), rep(20, -0.2))],
        ['lose', mk(rep(30, -0.2), rep(20, 0.1))], ['few', mk(rep(20, 1), rep(6, 1))], ['few', mk(rep(40, 1), rep(6, 1))]];
      cases.forEach(([want, rows], i) => { const o = luckOf(rows, cut); if (o.k !== want) bad.push('case ' + i + ': ' + o.k + ' not ' + want + ' (' + o.why + ')'); });
      const o = luckOf(mk(rep(30, 1), rep(20, 0.8)), cut);
      if (o.a.n !== 30 || o.b.n !== 20 || Math.abs(o.a.avg - 1) > 1e-9 || Math.abs(o.b.avg - 0.8) > 1e-9 || !(o.mr.lo > 0)) bad.push('parts ' + JSON.stringify([o.a, o.b, o.mr]));
      return bad;
    });
    check(!lk.length, 'holds up / likely luck worked out by hand: ' + JSON.stringify(lk));
    await page.evaluate(() => { Object.assign(state.ui, { sigSec: 'edge', sigTgt: '2R' }); save(); renderSignalsTable(); });
    await settle();
    const lm = await page.evaluate(() => {
      const out = { bad: [] }, pairs = sigView.pairs, gr = withOutcomeCache(() => inSigScope(() => sigGraded(pairs)));
      const ds = pairs.map(p => p.signal.date).sort(), cut = ds[Math.floor(ds.length * 0.6) - 1], mean = v => v.reduce((a, b) => a + b, 0) / v.length;
      const a = gr.filter(x => x.pr.signal.date <= cut).map(x => x.o.r), b = gr.filter(x => x.pr.signal.date > cut).map(x => x.o.r);
      out.strip = (document.getElementById('sigLuck') || {}).innerText || '';
      out.want = 'older 60% ' + rfmt(mean(a)) + ' a trade (' + a.length + ') · newest 40% ' + rfmt(mean(b)) + ' (' + b.length + ')';
      // Exit targets compared: a mark on every row, over the same trades as the row.
      [...document.querySelectorAll('#sigTgtCmp tr[data-tgt]')].forEach(tr => {
        const m = tr.querySelector('.luck-m'), n = +tr.cells[1].innerText, p = m ? m.title.match(/\((\d+)\) · newest 40% [^(]*\((\d+)\)/) : null;
        if (!m) out.bad.push('exit ' + tr.dataset.tgt + ': no mark'); else if (n && (!p || +p[1] + +p[2] !== n)) out.bad.push('exit ' + tr.dataset.tgt + ': ' + m.title + ' vs ' + n + ' alerts');
      });
      out.tgtRows = document.querySelectorAll('#sigTgtCmp tr[data-tgt]').length;
      out.chan = [document.querySelectorAll('#sigByChannel .sb-row:not(.hd)').length, document.querySelectorAll('#sigByChannel .luck-m').length];
      out.outcome = document.querySelectorAll('#sigByOutcome .luck-m').length;
      out.setups = document.querySelectorAll('#sigSetups .luck-m').length;
      out.legend = document.querySelectorAll('#sigTgtCmp .luck-legend, #sigBdTop .luck-legend').length;
      return out;
    });
    check(lm.strip.includes(lm.want) && /^(✅|⚠️|❌|⛔|❔)/.test(lm.strip), 'the numbers on top say if they hold up, from the older 60% and newest 40% by hand: ' + JSON.stringify([lm.strip.slice(0, 160), lm.want]));
    check(lm.tgtRows >= 8 && !lm.bad.length && lm.chan[0] > 0 && lm.chan[0] === lm.chan[1] && lm.outcome === 0 && lm.legend === 2, 'a mark on each Exit at row (its own trades), each Channel row, none on Outcome; legends: ' + JSON.stringify([lm.tgtRows, lm.chan, lm.outcome, lm.legend, lm.bad.slice(0, 3)]));
    // A tap on a mark says why, and does not press the row under it.
    await page.click('#sigTgtCmp tr[data-tgt="1R"] .luck-m');
    const tap = await page.evaluate(() => ({ tip: (document.getElementById('luckTip') || {}).textContent || '', tgt: state.ui.sigTgt }));
    await page.click('#sigEdgeStrip');
    const tap2 = await page.evaluate(() => !!document.getElementById('luckTip'));
    check(/older 60%/.test(tap.tip) && tap.tgt === '2R' && !tap2, 'a tap on a mark opens why, keeps Exit at, and another tap closes it: ' + JSON.stringify([tap, tap2]));
    // The Demo account and the Estimator say it too.
    const de = await page.evaluate(async () => {
      const o = {};
      for (const k of ['demo', 'est']) { state.ui.sigSec = k; renderSignalsTable(); await new Promise(r => setTimeout(r, 300)); o[k] = (document.getElementById(k === 'demo' ? 'sigDemoLuck' : 'sigEstLuck') || {}).innerText || ''; }
      Object.assign(state.ui, { sigSec: 'best', sigTgt: '' }); save(); renderSignalsTable();
      return o;
    });
    check(/older 60%/.test(de.demo) && /older 60%/.test(de.est), 'Demo account and Estimator say if their history holds up: ' + JSON.stringify(de));
    await settle();
    // Before the search: the card is there, with the warning, and nothing is claimed.
    const pre = await page.evaluate(() => ({ btn: !!document.getElementById('sigBestRun'), warn: (document.getElementById('sigBestWarn') || {}).innerText || '', table: !!document.getElementById('sigBestTable') }));
    check(pre.btn && /partly luck/.test(pre.warn) && !pre.table, 'card before the search: ' + JSON.stringify(pre));
    const out = await page.evaluate(async () => {
      await bsRun();
      const r = BS.res;
      if (!r || r.err) return { err: r && r.err || 'no result' };
      const res = { universe: r.universe, split: r.split, evals: r.evals, minN: r.minN, ids: r.dims.map(d => d.id).join(), rnd: r.rnd, verdict: (document.getElementById('sigBestVerdict') || {}).textContent || '', warn: (document.getElementById('sigBestWarn') || {}).innerText || '',
        rows: document.querySelectorAll('#sigBestTable tbody tr[data-bs]').length, hasCombo: !!document.getElementById('sigBestCombo'), hasOos: !!document.getElementById('sigBestOos'), luck: (document.getElementById('sigBestLuck') || {}).textContent || '',
        full: document.querySelectorAll('#sigBestFull .grid > div').length, nowOk: r.dims.every(d => d.opts.some(o => o.now)), bestIn: r.dims.every(d => !d.bestTot || d.opts.indexOf(d.bestTot) !== -1),
        ptoo: r.dims.every(d => !d.bestTot || d.bestTot.st.n >= r.minN), comboOpts: r.combo.lines.map(x => x.label).join(), oosTrainMin: r.minTrain, cur: r.cur };
      // 1) Each config's numbers = the tab with it set (every setting's best, the best combination).
      const cfgs = [['combo', r.combo.cfg, r.combo.st]];
      r.top.slice(1, 4).forEach((t, i) => cfgs.push(['top ' + (i + 2), t.cfg, t.st]));
      r.dims.forEach(d => { if (d.bestTot) cfgs.push([d.id + ': ' + d.bestTot.label, d.bestTot.cfg, d.bestTot.st]); });
      res.configs = cfgs.map(c => c[0]);
      window.__bsCfgs = cfgs;
      return res;
    });
    check(!out.err, 'search failed: ' + out.err);
    if (!out.err) {
      check(out.universe >= 60 && out.split.nTrain + out.split.nTest === out.universe && out.split.nTrain >= out.universe * 0.5 && out.split.nTrain <= out.universe * 0.7, 'universe and the 60 / 40 split: ' + JSON.stringify([out.universe, out.split]));
      check(out.ids === 'tgt,sl,early,stop,part,trail,hold,chan,mkt,asset,coins,lvls,lvl,btc,cap,one,btcmv', 'a row for every setting a fib tab has: ' + out.ids);
      check(out.rows === 17 && out.hasCombo && out.hasOos && out.full >= 20, 'the card draws: ' + JSON.stringify([out.rows, out.hasCombo, out.hasOos, out.full]));
      check(out.nowOk && out.bestIn && out.ptoo && out.minN >= 30, 'now / best rows: ' + JSON.stringify([out.nowOk, out.bestIn, out.ptoo, out.minN]));
      check(/partly luck/.test(out.warn) && /out-of-sample/.test(out.warn) && out.verdict.length > 20 && /Luck check: /.test(out.luck), 'warning, verdict and luck check: ' + JSON.stringify([out.warn.slice(0, 40), out.verdict, out.luck.slice(0, 60)]));
      check(out.rnd && out.rnd.k >= 0, 'random settings tried: ' + JSON.stringify(out.rnd));
      // Fixed, same-run numbers.
      const par = await page.evaluate(async () => {
        const bad = [];
        for (const [name, cfg, st] of window.__bsCfgs) {
          BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(JSON.stringify(cfg[k])); });
          sigFixCoins = true; renderSignalsTable();
          for (let i = 0, quiet = 0; i < 400 && quiet < 3; i++) { await new Promise(r => setTimeout(r, 150)); if (tgtBusy || slcBusy || tgtQ.length || slcQ.length) { quiet = 0; continue; } quiet++; renderSignalsTable(); }
          const rows = withOutcomeCache(() => inSigScope(() => sigGraded(sigView.pairs)));
          const tot = rows.reduce((t, x) => t + x.o.r, 0);
          const wins = rows.filter(x => x.o.r > 0).length;
          const strip = (document.getElementById('sigEdgeStrip').innerText.match(/Total R\s*([+-]?[\d.]+)R/) || [])[1];
          if (rows.length !== st.n || Math.abs(tot - st.tot) > 1e-6 || wins !== st.wins || Math.abs(+strip - tot) > 0.006) bad.push([name, rows.length, st.n, tot, st.tot, strip]);
        }
        return { n: window.__bsCfgs.length, bad };
      });
      check(par.n >= 8 && par.bad.length === 0, 'numbers on the card = the tab once Use is pressed (' + par.n + ' settings): ' + JSON.stringify(par.bad.slice(0, 3)));
      // 1b) Its own section (lakky, 2026-12-02: "add specific section for it with deep data and analysis reports"): the
      // answer, the top list (one row per mix, best first, each with enough trades), the report on any row, and the
      // fast way the search scores a mix (results kept per alert) = the exact way (the whole filter chain again).
      const deep = await page.evaluate(async () => {
        const r = BS.res, ctx = BS.ctx, J = JSON.stringify, sec = document.querySelector('section[data-sigsec="best"]');
        const out = { mode: r.mode, inSec: !!(sec && sec.querySelector('#sigBest')), inEdge: !!document.querySelector('section[data-sigsec="edge"] #sigBest'), shown: !!(sec && !sec.classList.contains('hidden')),
          bar: [...document.querySelectorAll('#sigSecBar button')].map(b => b.innerText.trim()), answer: (document.getElementById('sigBestAnswer') || {}).innerText || '',
          topRows: document.querySelectorAll('#sigBestTop [data-bstop]').length, top: r.top.length, minN: r.minN, rank: r.opt.rank, badge: (document.getElementById('sigBestBadge') || {}).innerText || '',
          repFold: !!document.querySelector('details[data-fold="rep"]'), report0: !!document.getElementById('sigBestReport'), optsOpen: !!(document.querySelector('details[data-fold="opts"]') || {}).open, bad: [] };
        const R = bsRankOf(r.opt.rank);
        if (J(r.top[0].cfg) !== J(r.combo.cfg) || Math.abs(r.top[0].st.tot - r.combo.st.tot) > 1e-9) out.bad.push('the answer is not the first of the top list');
        const seen = {};
        r.top.forEach((t, i) => {
          if (t.st.n < r.minN) out.bad.push('#' + (i + 1) + ' has ' + t.st.n + ' trades');
          if (t.tr.n < BS_HALF_MIN || t.te.n < BS_HALF_MIN) out.bad.push('#' + (i + 1) + ' has ' + t.tr.n + ' / ' + t.te.n + ' trades in the older / newest part');
          if (i && bsRv(R, t) > bsRv(R, r.top[i - 1]) + 1e-9) out.bad.push('#' + (i + 1) + ' beats #' + i + ' on ' + R.label);
          // Steady = trades x the weaker half's R a trade: worked out again here from the two halves.
          if (R.k === 'steady' && Math.abs(bsRv(R, t) - t.st.n * Math.min(t.tr.tot / t.tr.n, t.te.tot / t.te.n)) > 1e-9) out.bad.push('#' + (i + 1) + ' Steady value');
          const k = BS_DIMS.map(d => String(d.key(t.cfg))).join('|') + ':' + t.st.tot.toFixed(6);
          if (seen[k]) out.bad.push('#' + (i + 1) + ' is #' + seen[k] + ' again'); seen[k] = i + 1;
          // Mixes with the very same trades are one row, saying how many and which settings changed nothing.
          const sg = [t.st.n, t.st.wins, t.st.tot.toFixed(6), t.tr.n, t.tr.tot.toFixed(6), t.te.n, t.te.tot.toFixed(6)].join('|');
          if (seen[sg]) out.bad.push('#' + (i + 1) + ' has the same trades as #' + seen[sg]); seen[sg] = i + 1;
          if (t.same && !t.vary.length) out.bad.push('#' + (i + 1) + ': ' + t.same + ' same-trade mixes but no setting named');
          if (t.same) out.same = (out.same || 0) + 1;
        });
        // Close mixes (v.226, lakky: "more accurate and clearer and cleaner"): no row is close to another; each close mix
        // is close to its row, ranks under it, differs from it in something, and is not a row of its own.
        const rowsAt = new Set(r.top.map(t => J(t.cfg)));
        r.top.forEach((t, i) => {
          r.top.forEach((u, j) => { if (j > i && bsClose(t.st, u.st)) out.bad.push('#' + (j + 1) + ' is close to #' + (i + 1) + ' but has a row of its own'); });
          if (t.close.length !== Math.min(t.closeN, BS_CLOSE_SHOW) || t.closeMixes < t.closeN) out.bad.push('#' + (i + 1) + ' close counts ' + J([t.close.length, t.closeN, t.closeMixes]));
          t.close.forEach((c, j) => {
            if (!bsClose(t.st, c.st)) out.bad.push('close mix ' + (j + 1) + ' of #' + (i + 1) + ' is not close: ' + J([t.st.n, t.st.tot, c.st.n, c.st.tot]));
            if (bsRv(R, c) > bsRv(R, t) + 1e-9) out.bad.push('close mix ' + (j + 1) + ' beats #' + (i + 1) + ' on ' + R.label);
            if (rowsAt.has(J(c.cfg))) out.bad.push('close mix ' + (j + 1) + ' of #' + (i + 1) + ' has a row too');
            if (!c.diff.length) out.bad.push('close mix ' + (j + 1) + ' of #' + (i + 1) + ' differs in nothing');
            if (c.st.tot - t.st.tot < t.closeLo - 1e-9 || c.st.tot - t.st.tot > t.closeHi + 1e-9) out.bad.push('close range of #' + (i + 1));
          });
          if (t.closeN) out.closeRows = (out.closeRows || 0) + 1;
        });
        out.closeDom = document.querySelectorAll('#sigBestTop details[data-bsclose]').length;
        out.closeUse = document.querySelectorAll('#sigBestTop [data-bscloseuse]').length;
        out.closeWant = r.top.reduce((n, t) => n + t.close.length, 0);
        out.closeAns = (document.getElementById('sigBestClose') || {}).innerText || '';
        out.closeHead = r.combo.closeMixes;
        // bsClose by hand: within 0.02R a trade and 2% of the trades (2 at least).
        out.closeFn = [bsClose({ n: 100, tot: 10 }, { n: 100, tot: 12 }), bsClose({ n: 100, tot: 10 }, { n: 100, tot: 12.01 }), bsClose({ n: 100, tot: 10 }, { n: 102, tot: 10 }), bsClose({ n: 100, tot: 10 }, { n: 103, tot: 10 }), bsClose({ n: 30, tot: 5 }, { n: 32, tot: 5.6 }), bsClose({ n: 0, tot: 0 }, { n: 0, tot: 0 })].join();
        // Report on row 2: the report reads that mix.
        const btn = document.querySelector('#sigBestTop [data-bsreport="1"]');
        if (btn) { btn.click(); out.pick = BS.pick; out.report = !!document.getElementById('sigBestReport'); out.rep2 = (document.getElementById('sigBestReport') || {}).innerText || ''; out.want2 = rfmt(r.top[1].st.tot); }
        // Fast == exact on every mix the search scored (up to 300).
        const base0 = Object.values(ctx.memo).map(s => s.cfg), cfgs = base0.slice(0, 300).concat(base0.slice(0, 3).reduce((l, c) => l.concat([[1, '1h'], [2, '4h'], [3, '1d']].map(([n, w]) => Object.assign({}, c, { sigCap: n, sigCapWin: w }))), [])), fresh = bsCtx(bsSnap());
        fresh.cut = ctx.cut; fresh.cut2 = ctx.cut2; let n = 0;
        for (const c of cfgs) {
          const f = bsFast(c, fresh), e = bsEval(c, fresh);
          if (!f) { out.bad.push('the fast way could not score ' + J(c).slice(0, 80)); continue; }
          n++;
          for (const k of ['n', 'wins', 'tot', 'avg', 'pf', 'dd', 'ls', 'totPct', 'alerts']) { const a = f.st[k], b = e.st[k]; if (!(a === b || (a != null && b != null && Math.abs(a - b) < 1e-9))) { out.bad.push('fast ' + k + ' ' + a + ' vs exact ' + b); break; } }
          for (const h of ['tr', 'te', 't1', 't2']) if (!f[h] || !e[h] || f[h].n !== e[h].n || Math.abs(f[h].tot - e[h].tot) > 1e-9) out.bad.push('fast ' + h + ' ' + J(f[h]) + ' vs exact ' + J(e[h]));
        }
        out.parity = n;
        return out;
      });
      check(deep.inSec && !deep.inEdge && deep.shown && deep.bar.indexOf('Best settings') === deep.bar.indexOf('Estimator') + 1, 'Best settings has its own section, after Estimator: ' + JSON.stringify([deep.inSec, deep.inEdge, deep.shown, deep.bar]));
      check(deep.mode === 'deep' && deep.rank === 'steady' && /Best result/i.test(deep.answer) && /Fair test:/.test(deep.answer) && /Holds up|Likely luck|Cannot check/.test(deep.badge), 'Deep and Steady by default; the answer opens with the verdict, says the best result and the fair test: ' + JSON.stringify([deep.mode, deep.rank, deep.badge, deep.answer.slice(0, 160)]));
      check(deep.repFold && !deep.report0 && deep.report && !deep.optsOpen, 'the report waits in its fold until asked for; the options fold away once there is a result: ' + JSON.stringify([deep.repFold, deep.report0, deep.report, deep.optsOpen]));
      check(deep.top >= 5 && deep.topRows === deep.top && deep.pick === 1 && deep.rep2 && deep.rep2.includes(deep.want2), 'top list drawn, Report on row 2 opens the report on row 2: ' + JSON.stringify([deep.top, deep.topRows, deep.pick, deep.want2, (deep.rep2 || '').slice(0, 120)]));
      check(deep.same >= 1, 'same-trade mixes are folded into one row (rows with others: ' + deep.same + ')');
      check(deep.closeRows >= 1 && deep.closeDom === deep.closeRows && deep.closeUse === deep.closeWant && (deep.closeHead ? /close mix(es)? (is|are) within 0\.02R a trade of it/.test(deep.closeAns) : !deep.closeAns) && deep.closeFn === 'true,false,true,false,true,false',
        'close mixes fold under their row, each with Use, and the answer says how many: ' + JSON.stringify([deep.closeRows, deep.closeDom, deep.closeUse, deep.closeWant, deep.closeHead, deep.closeAns, deep.closeFn]));
      check(deep.parity >= 200 && !deep.bad.length, 'top list in order, one row per mix, fast way = exact way (' + deep.parity + ' mixes): ' + JSON.stringify(deep.bad.slice(0, 5)));
      // 2) bsPairs = the tab's own filter chain, on every option of every setting.
      const chain = await page.evaluate(async () => {
        const r = BS.res, bad = []; let n = 0;
        for (const d of r.dims) for (const o of d.opts) {
          BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(JSON.stringify(o.cfg[k])); });
          sigFixCoins = true; renderSignalsTable();
          // A Coins option that keeps nothing here is put back to All by the tab (and says why): not comparable.
          if (state.ui.sigCoins !== o.cfg.sigCoins) continue;
          const a = sigView.pairs.map(pr => pr.signal.key).sort().join('|');
          const b = bsWith(o.cfg, () => inSigScope(() => bsPairs(matchSignals(sigKind()), sigPeriodRange()).pairs.map(pr => pr.signal.key).sort().join('|')));
          n++; if (a !== b) bad.push(d.id + ':' + o.label);
        }
        return { n, bad };
      });
      check(chain.n > 80 && chain.bad.length === 0, 'search filter chain = the tab (' + chain.n + ' options): ' + JSON.stringify(chain.bad.slice(0, 5)));
      // 3) The tab is left exactly as it was before the search (nothing leaks out of bsEval).
      const left = await page.evaluate(() => {
        const was = JSON.stringify(bsSnap());
        const r = bsEval(Object.assign(bsSnap(), { sigTgt: '2R', sigHold: '20', sigChan: 'CRYPTO 1D' }), { raw: matchSignals(sigKind()), range: sigPeriodRange(), memo: {} });
        return { same: was === JSON.stringify(bsSnap()), n: r.st.n };
      });
      check(left.same, 'bsEval leaves state.ui as it found it');
      // 4) Use buttons: the combination, and one option.
      const use = await page.evaluate(async () => {
        const r = BS.res; renderBestCard();
        document.getElementById('sigBestUse').click();
        const a = JSON.stringify(bsSnap()) === JSON.stringify(Object.assign(bsSnap(), r.combo.cfg, {}));
        const set = bsSnap(), want = r.combo.cfg;
        // Settings found by the search: the numbers on top carry the search's fair test verdict, not their own split.
        renderSignalsTable();
        const lkEl = document.getElementById('sigLuck'), v = bsVerdict(r);
        const picked = { k: lkEl ? lkEl.dataset.luck : '', want: v.k === 'none' ? 'few' : v.k, txt: lkEl ? lkEl.innerText : '' };
        state.ui.sigHold = state.ui.sigHold === '20' ? 'tp' : '20'; renderSignalsTable();
        picked.after = (document.getElementById('sigLuck') || {}).innerText || '';
        state.ui.sigHold = want.sigHold; renderSignalsTable();
        picked.back = (document.getElementById('sigLuck') || {}).innerText || '';
        return { tgt: set.sigTgt === want.sigTgt, stop: JSON.stringify(set.sigStop) === JSON.stringify(stopRaw(want.sigStop)), trail: JSON.stringify(set.sigTrail) === JSON.stringify(trailRaw(want.sigTrail)), hold: set.sigHold === want.sigHold, chan: set.sigChan === want.sigChan, a, picked };
      });
      check(use.tgt && use.stop && use.trail && use.hold && use.chan, 'Use puts the best combination on the tab: ' + JSON.stringify(use));
      const useClose = await page.evaluate(() => {
        const r = BS.res, i = r.top.findIndex(t => t.close.length);
        if (i < 0) return { none: true };
        renderBestCard();
        const want = r.top[i].close[0].cfg, b = document.querySelector('#sigBestTop [data-bscloseuse="' + i + ':0"]');
        if (!b) return { btn: false };
        b.click();
        const set = bsSnap();
        const J = JSON.stringify, bad = [];
        if (set.sigTgt !== want.sigTgt) bad.push('tgt'); if (set.sigHold !== want.sigHold) bad.push('hold'); if (Number(set.sigEarly || 0) !== Number(want.sigEarly || 0)) bad.push('early');
        if (J(set.sigStop) !== J(stopRaw(want.sigStop))) bad.push('stop'); if (J(set.sigTrail) !== J(trailRaw(want.sigTrail))) bad.push('trail'); if (J(slRaw(set.sigSl)) !== J(slRaw(want.sigSl))) bad.push('sl');
        if (set.sigChan !== want.sigChan || set.mktFilter !== want.mktFilter || set.sigCoins !== want.sigCoins) bad.push('filters');
        return { btn: true, same: bad.length ? bad : true };
      });
      check(useClose.btn && useClose.same === true, 'Use on a close mix puts that mix on the tab: ' + JSON.stringify(useClose));
      check(use.picked.k === use.picked.want && /picked by Best settings/.test(use.picked.txt) && !/picked by Best settings/.test(use.picked.after) && /picked by Best settings/.test(use.picked.back), 'after Use the numbers on top say the fair test verdict, until a setting moves: ' + JSON.stringify(use.picked).slice(0, 300));
      // 4b) Search options: the settings it may change (crossed out = kept as they are), Every mix (each mix tried:
      // nothing may beat it, Deep included), Quick, and what "best" means.
      const modes = await page.evaluate(async () => {
        const J = JSON.stringify, out = { bad: [] };
        Object.assign(state.ui, { sigKind: 'fib', sigPeriod: { mode: 'custom', from: '2026-10-10', to: '2026-10-25' }, sigDay: '', sigChan: '', sigMarket: '', sigAsset: '', sigCoins: '', mktFilter: '', mvFilter: '', sigTgt: '', sigHold: 'tp', sigSl: { mode: '' }, sigEarly: 0, sigStop: { mode: 'off' }, sigPart: { q: 0, beQ: 0 }, sigTrail: { on: false }, sigLvl: '', sigLvlOff: [], sigTlType: '' });
        delete state.ui.bsOpt; sigFixCoins = true; renderSignalsTable();
        // One row per setting with what you have now and Stays / May change (lakky, 2026-12-03: "more simple like what
        // will change and what not ... test on 1d and but do not fix with specific type"): Channel, Market and Type stay by
        // default (fib has no Type), the rest may change.
        out.chips = [...document.querySelectorAll('#sigBestCtl [data-bsinc]')].map(b => b.dataset.bsinc).join();
        out.keep0 = [...document.querySelectorAll('#sigBestCtl [data-bsinc]')].filter(b => b.dataset.keep === '1').map(b => b.dataset.bsinc + '=' + b.textContent).join(' | ');
        out.sum0 = (document.getElementById('sigBestKeepSum') || {}).textContent || '';
        // Options saved before this (no v): Channel and Market stay once, the rest as saved.
        const old = JSON.parse(JSON.stringify(state)); old.ui.bsOpt = { mode: 'all', rank: 'tot', off: ['sl', 'chan'] };
        out.mig = JSON.stringify(sanitizeState(old).ui.bsOpt);
        const again = JSON.parse(JSON.stringify(state)); again.ui.bsOpt = { v: 2, mode: 'all', rank: 'tot', off: [] };
        out.mig2 = JSON.stringify(sanitizeState(again).ui.bsOpt.off);
        // Trendlines: Type stays too (all types, not one picked for you).
        state.ui.sigKind = 'trendline'; renderSignalsTable();
        out.keepTl = [...document.querySelectorAll('#sigBestCtl [data-bsinc]')].filter(b => b.dataset.keep === '1').map(b => b.dataset.bsinc).join();
        state.ui.sigKind = 'fib'; renderSignalsTable();
        document.querySelector('#sigBestCtl [data-bsinc="part"]').click(); out.off1 = bsOpt().off.join();
        document.querySelector('#sigBestCtl [data-bsinc="part"]').click(); out.off2 = bsOpt().off.join();
        document.querySelector('#sigBestCtl [data-bsgrp="filters"][data-on="0"]').click(); out.offRules = bsOpt().off.join();
        out.grpTxt = (document.getElementById('sigBestCtl') || {}).textContent || '';
        document.querySelector('#sigBestCtl [data-bsgrp="filters"][data-on="1"]').click(); out.offBack = bsOpt().off.join();
        document.querySelector('#sigBestCtl [data-bsgrp="rules"][data-on="0"]').click(); out.offRules2 = bsOpt().off.join();
        document.querySelector('#sigBestCtl [data-bsgrp="rules"][data-on="1"]').click();
        out.sum1 = (document.getElementById('sigBestKeepSum') || {}).textContent || '';
        const off = ['sl', 'early', 'part', 'stop', 'chan', 'coins', 'lvl', 'btcmv', 'asset', 'cap', 'one'], base = bsSnap();
        state.ui.bsOpt = { mode: 'all', rank: 'tot', off }; BS.count = null; renderBestCard();
        // The count is filled in just after the card is drawn (a redraw never waits for it).
        out.counting = (document.getElementById('sigBestCount') || {}).textContent || '';
        for (let i = 0; i < 100 && /Counting/.test((document.getElementById('sigBestCount') || {}).textContent || 'Counting'); i++) await new Promise(r => setTimeout(r, 50));
        const cnt = bsCountNow();
        out.countTxt = (document.getElementById('sigBestCount') || {}).textContent || '';
        await bsRun(); const a = BS.res;
        out.all = { mode: a.mode, every: a.every, tot: a.combo.st.tot, n: a.combo.st.n, rules: cnt.rules };
        out.kept = (document.getElementById('sigBestKept') || {}).textContent || ''; out.optLine = bsOptLine();
        // Nothing crossed out moved, in the answer or anywhere in the top list.
        a.top.forEach((t, i) => off.forEach(id => { const d = BS_DIMS.find(x => x.id === id); if (String(d.key(t.cfg)) !== String(d.key(base))) out.bad.push('#' + (i + 1) + ' changed ' + id + ' (crossed out)'); }));
        // By hand: every way to play x every set of alerts, each scored; none with enough trades beats the answer.
        const ctx = bsCtx(base); ctx.cut = BS.ctx.cut; ctx.cut2 = BS.ctx.cut2;
        const ref = bsFix(bsPick(base, { sigTgt: '1R' }), ctx), inc = BS_DIMS.filter(d => off.indexOf(d.id) === -1 && ctx.dims.indexOf(d) !== -1);
        const { rules, sets } = bsAllCount(inc, ref, ctx);
        // Steady by hand: trades x the weaker half's R a trade (3+ trades in each half). The fair test does the
        // same on the older 60% alone, split again at its own 60%, so it never reads the newest 40%.
        const steady = (n, a, b) => a.n < 3 || b.n < 3 ? -Infinity : n * Math.min(a.tot / a.n, b.tot / b.n);
        let best = -Infinity, tried = 0, stBest = -Infinity, trBest = -Infinity;
        for (const rc of rules) for (const sc of sets) {
          const c = Object.assign(JSON.parse(J(rc)), JSON.parse(J(BS_KEYS.filter(k => !BS_RULE_KEYS.includes(k)).reduce((o, k) => (o[k] = sc[k], o), {}))));
          const f = bsFast(c, ctx); if (!f) continue; tried++;
          if (f.st.n >= a.minN && f.tr.n >= BS_HALF_MIN && f.te.n >= BS_HALF_MIN && f.st.tot > best) best = f.st.tot;
          if (f.st.n >= a.minN && f.tr.n >= BS_HALF_MIN && f.te.n >= BS_HALF_MIN) stBest = Math.max(stBest, steady(f.st.n, f.tr, f.te));
          if (f.tr.n >= a.minTrain) trBest = Math.max(trBest, steady(f.tr.n, f.t1, f.t2));
        }
        out.byHand = { tried, best };
        state.ui.bsOpt = { mode: 'all', rank: 'steady', off }; await bsRun(); const sv = BS.res, so = bsFast(sv.oos.cfg, ctx);
        out.steady = { byHand: stBest, got: steady(sv.combo.st.n, sv.combo.tr, sv.combo.te), trByHand: trBest, trGot: steady(so.tr.n, so.t1, so.t2), cut2: ctx.cut2 < ctx.cut, totOfTot: a.combo.st.tot, tot: sv.combo.st.tot };
        state.ui.bsOpt = { mode: 'deep', rank: 'tot', off }; await bsRun(); out.deep = BS.res.combo.st.tot;
        state.ui.bsOpt = { mode: 'quick', rank: 'tot', off }; await bsRun(); out.quick = [BS.res.mode, BS.res.combo.st.tot];
        // Best = average R a trade: the top list goes by it, and its first beats the Total R answer on it.
        state.ui.bsOpt = { mode: 'all', rank: 'avg', off }; await bsRun(); const v = BS.res;
        out.avg = { first: v.combo.st.avg, totFirst: a.combo.st.avg, head: (document.getElementById('sigBestAnswer') || {}).innerText || '' };
        v.top.forEach((t, i) => { if (i && t.st.avg > v.top[i - 1].st.avg + 1e-9) out.bad.push('avg: #' + (i + 1) + ' beats #' + i); });
        delete state.ui.bsOpt; BS.count = null; save();
        return out;
      });
      check(modes.keep0 === 'chan=ChannelAll channels🔒 Stays | mkt=MarketAll🔒 Stays | cap=Max tradesOff🔒 Stays | one=One trade per coinOff🔒 Stays' && /🔒 Stays as now:\s*Channel All channels · Market All · Max trades Off · One trade per coin Off\s*↻ May change: Exit at, SL, Early entry, Move SL, Partial, Trail TP, Hold, Assets, Coins, Levels, Level, BTC day, BTC move$/.test(modes.sum0)
        && /Stays as now:\s*nothing, every setting may change/.test(modes.sum1)
        && modes.mig === JSON.stringify({ mode: 'all', rank: 'tot', off: ['sl', 'chan', 'mkt', 'type'], v: 2 }) && modes.mig2 === '[]' && modes.keepTl === 'chan,mkt,type,cap,one',
        'Channel and Market stay by default, rows and the two lists say what changes and what not, old options get them once: ' + JSON.stringify([modes.keep0, modes.sum0, modes.sum1, modes.mig, modes.mig2, modes.keepTl]));
      check(/^🔒 Stayed as you have it: SL .+ · Early entry .+ · Move SL .+ · Partial .+ · Channel All channels · Assets .+ · Coins .+ · Level .+ · Max trades .+ · BTC move .+$/.test(modes.kept) && /may change · stays: SL, Early entry, Move SL, Partial, Channel, Assets, Coins, Level, Max trades, One trade per coin, BTC move$/.test(modes.optLine),
        'the answer names what stayed, with its value: ' + modes.kept + ' / ' + modes.optLine);
      check(modes.chips === 'tgt,sl,early,stop,part,trail,hold,chan,mkt,asset,coins,lvls,lvl,btc,cap,one,btcmv' && modes.off1 === 'chan,mkt,type,cap,one,part' && modes.off2 === 'chan,mkt,type,cap,one' && modes.offRules === 'type,chan,mkt,asset,coins,lvls,lvl,btc,cap,one,btcmv' && modes.offBack === 'type' && modes.offRules2 === 'type,tgt,sl,early,stop,part,trail,hold' && /Which alerts\s*0 of 10/.test(modes.grpTxt), 'a chip per setting turns it off and back; each group has All / None: ' + JSON.stringify([modes.chips, modes.off1, modes.off2, modes.offRules, modes.offBack, modes.offRules2]));
      check(modes.all.mode === 'all' && !modes.all.every.over && modes.all.every.mixes === modes.all.every.nRules * modes.all.every.nSets && modes.all.every.nRules === modes.all.rules && new RegExp(modes.all.rules + ' ways to play').test(modes.countTxt) && /Counting the mixes/.test(modes.counting), 'Every mix tries every mix, counted before it runs: ' + JSON.stringify([modes.all, modes.counting, modes.countTxt.slice(0, 120)]));
      check(modes.byHand.tried === modes.all.every.mixes && Math.abs(modes.byHand.best - modes.all.tot) < 1e-9 && modes.deep <= modes.all.tot + 1e-9 && modes.quick[0] === 'quick' && modes.quick[1] <= modes.all.tot + 1e-9, 'Every mix = the best of each mix scored by hand; Deep and Quick never beat it: ' + JSON.stringify([modes.byHand, modes.all.tot, modes.deep, modes.quick]));
      check(isFinite(modes.steady.byHand) && Math.abs(modes.steady.got - modes.steady.byHand) < 1e-9 && Math.abs(modes.steady.trGot - modes.steady.trByHand) < 1e-9 && modes.steady.cut2 && modes.steady.tot <= modes.steady.totOfTot + 1e-9, 'Every mix on Steady = the steadiest mix by hand, on all alerts and in the fair test (older 60% only): ' + JSON.stringify(modes.steady));
      check(modes.avg.first >= modes.avg.totFirst - 1e-9 && /best = Avg R/.test(modes.avg.head) && !modes.bad.length, 'crossed out settings kept, Best means Avg R: ' + JSON.stringify([modes.avg.first, modes.avg.totFirst, modes.avg.head.slice(0, 120), modes.bad.slice(0, 4)]));
      // 5) The search reads all dates (lakky, 2026-12-04: "if i choose 1month then it gives me results based on that
      // period"): a new Period does not make it stale, and its "In your Period" line follows the Period, = the tab with
      // the best mix put on it in that Period.
      const per = await page.evaluate(async () => {
        const r = BS.res, o = {};
        state.ui.sigPeriod = { mode: 'custom', from: '2026-10-18', to: '2026-10-25' }; renderSignalsTable();
        // Prices the search did not need are read first ("reading prices…"), then the line is drawn again.
        o.reading = !!document.querySelector('#sigBestPer[data-reading]');
        for (let i = 0; i < 300 && document.querySelector('#sigBestPer[data-reading]'); i++) await new Promise(res => setTimeout(res, 100));
        o.stale = !!document.getElementById('sigBestStale'); o.line = (document.getElementById('sigBestPer') || {}).innerText || '';
        const was = {}; BS_KEYS.forEach(k => { was[k] = state.ui[k]; state.ui[k] = JSON.parse(JSON.stringify(r.combo.cfg[k])); });
        sigFixCoins = true; renderSignalsTable();
        for (let i = 0, quiet = 0; i < 400 && quiet < 3; i++) { await new Promise(res => setTimeout(res, 150)); if (tgtBusy || slcBusy || tgtQ.length || slcQ.length) { quiet = 0; continue; } quiet++; renderSignalsTable(); }
        const rows = withOutcomeCache(() => inSigScope(() => sigGraded(sigView.pairs)));
        o.want = 'best mix ' + (rows.length ? rfmt(rows.reduce((t, x) => t + x.o.r, 0)) + ' on ' + rows.length + ' trade' + (rows.length === 1 ? '' : 's') : 'no trades');
        BS_KEYS.forEach(k => { if (was[k] === undefined) delete state.ui[k]; else state.ui[k] = was[k]; });
        state.ui.sigPeriod = { mode: 'all', from: '', to: '' }; renderSignalsTable();
        o.stale2 = !!document.getElementById('sigBestStale'); o.line2 = !!document.getElementById('sigBestPer');
        o.view = (document.getElementById('sigBestView') || {}).innerText || ''; o.how = (document.querySelector('#sigBest [data-fold="how"]') || {}).textContent || '';
        return o;
      });
      check(!per.stale && !per.stale2 && per.line.includes('In your Period 2026-10-18 to 2026-10-25 only: ' + per.want) && /the search itself reads all dates/.test(per.line) && !per.line2, 'a new Period keeps the search, its line = the tab in that Period, none on All: ' + JSON.stringify(per));
      check(/all dates \(2026-10-1\d to 2026-10-2\d\)/.test(per.view), 'the card says it read all dates: ' + per.view.slice(0, 160));
      // 6) Only possible settings (lakky, 2026-11-14: "it still shows things which is not possible"): from many views,
      // every option of every filter is put on the tab the way Use does. The tab must keep every setting (nothing
      // reset or greyed), show exactly the alerts the search counted, and never an empty view; no two options of a
      // setting may show the same alerts, and exactly one is "now".
      const audit = await page.evaluate(async () => {
        const bad = [], n = { bases: 0, opts: 0, only: {} }, J = JSON.stringify, snapOf = cfg => J(BS_KEYS.map(k => cfg[k]));
        const put = cfg => { BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(J(cfg[k])); }); sigFixCoins = true; renderSignalsTable(); };
        const fpTab = () => { const ids = sigView.pairs.map(pr => pr.signal.id + (pr.signal.lvlWhatIf ? '@' + pr.signal.lvlWhatIf : '')).sort(); return ids.length + ':' + bsHash(ids.join('|')); };
        state.ui.sigPeriod = { mode: 'custom', from: '2026-10-10', to: '2026-10-25' }; state.ui.sigDay = '';
        const done = {}, shape = {};
        for (const kind of ['fib', 'trendline']) for (const asset of kind === 'fib' ? ['', 'crypto'] : ['']) for (const mkt of ['', 'crypto', 'nse']) for (const chan of ['', 'CRYPTO 4H', 'NSE 4H'])
          for (const coins of ['', 'top3', 'dcx']) for (const lv of kind === 'fib' ? [[[], ''], [['L1'], 'L3']] : [[[], '']]) {
            if (asset && (lv[0].length || chan === 'NSE 4H')) continue;
            Object.assign(state.ui, { sigKind: kind, sigAsset: asset, sigMarket: mkt, sigChan: chan, sigCoins: coins, sigLvlOff: lv[0], sigLvl: lv[1], sigTlType: '', mktFilter: '', sigTgt: '1R', sigSl: { mode: '' }, sigStop: { mode: 'off' }, sigPart: { q: 0, beQ: 0 }, sigTrail: { on: false }, sigHold: 'tp' });
            sigFixCoins = true; renderSignalsTable();
            const base = bsSnap(), tag = kind + '|' + asset + '|' + snapOf(base);
            if (done[tag]) continue;
            done[tag] = 1; n.bases++;
            const ctx = bsCtx(base), name = [kind, asset || 'both', base.sigMarket || 'all', base.sigChan || 'all ch', base.sigCoins || 'all coins', base.sigLvlOff.join('+'), base.sigLvl].join(' / ');
            for (const dim of ctx.dims.filter(d => !d.rule)) {
              const opts = bsOptions(dim, base, ctx), fps = {};
              if (opts.filter(o => o.now).length !== 1) bad.push(name + ' ' + dim.id + ': now x' + opts.filter(o => o.now).length);
              if (opts.length < 2) n.only[dim.id] = (n.only[dim.id] || 0) + 1;
              if (kind === 'fib' && !asset && !lv[0].length) shape[[base.sigMarket, base.sigChan, base.sigCoins, dim.id].join('|')] = opts.map(o => (o.now ? '*' : '') + o.label).join(', ');
              for (const o of opts) {
                n.opts++;
                const v = bsView(o.cfg, ctx), c = o.cfg, where = name + ' -> ' + dim.id + ' ' + o.label;
                if (J(bsFix(c, ctx)) !== J(c)) bad.push(where + ': not as the tab keeps it');
                if (!o.now && !v.n) bad.push(where + ': no alerts');
                if (fps[v.fp]) bad.push(where + ': same alerts as ' + fps[v.fp]); fps[v.fp] = o.label;
                if (c.sigChan && c.sigMarket && ctx.chanMkt[c.sigChan] !== c.sigMarket) bad.push(where + ': channel of another market');
                if (dim.id === 'coins' && !v.cryptoHere && opts.length > 1) bad.push(where + ': Coins offered with no crypto in view');
                put(c);
                if (snapOf(bsSnap()) !== snapOf(c)) bad.push(where + ': the tab changed it to ' + snapOf(bsSnap()));
                if (fpTab() !== v.fp) bad.push(where + ': tab shows ' + fpTab() + ', search ' + v.fp);
              }
            }
          }
        return { bad: bad.slice(0, 8), nBad: bad.length, n, shape };
      });
      check(audit.n.bases >= 40 && audit.n.opts >= 600 && audit.nBad === 0, 'every filter option is possible on the tab (' + audit.n.bases + ' views, ' + audit.n.opts + ' options): ' + audit.nBad + ' bad ' + JSON.stringify(audit.bad));
      const sh = audit.shape;
      // The screenshot's view: Indian market on an NSE channel, Coins left on CoinDCX.
      check(sh['nse|NSE 4H|dcx|mkt'] === '*Indian' && sh['nse|NSE 4H|dcx|coins'] === '*CoinDCX', 'NSE channel: no other Market, no Coins to try: ' + JSON.stringify([sh['nse|NSE 4H|dcx|mkt'], sh['nse|NSE 4H|dcx|coins']]));
      check(/^All Indian channels, \*NSE 4h/.test(sh['nse|NSE 4H|dcx|chan']) && !/CRYPTO/.test(sh['nse|NSE 4H|dcx|chan']), 'Indian market: Indian channels only: ' + sh['nse|NSE 4H|dcx|chan']);
      check(sh['nse|NSE 4H|dcx|lvls'] && !/L1/.test(sh['nse|NSE 4H|dcx|lvls']), 'no level set with a level that has no alerts (NSE 4H has no L1): ' + sh['nse|NSE 4H|dcx|lvls']);
      check(/^Crypto \(Coins CoinDCX\), \*Indian$/.test(sh['nse||dcx|mkt']), 'Indian, all channels: Crypto says the Coins pick comes back on, All folds into it: ' + sh['nse||dcx|mkt']);
      check(sh['crypto|CRYPTO 4H||mkt'] === '*Crypto' && !/NSE/.test(sh['crypto|CRYPTO 4H||chan']) && /Top 3/.test(sh['crypto|CRYPTO 4H||coins']), 'crypto channel: its own market, its own channels, Coins to try: ' + JSON.stringify([sh['crypto|CRYPTO 4H||mkt'], sh['crypto|CRYPTO 4H||chan'], sh['crypto|CRYPTO 4H||coins']]));
      // 7) Rules: no option the tab greys or warns about (Move SL at or past the target, a Partial that never books).
      const rules = await page.evaluate(() => {
        const bad = [], J = JSON.stringify; let n = 0;
        Object.assign(state.ui, { sigKind: 'fib', sigAsset: '', sigMarket: '', sigChan: '', sigCoins: '', sigLvlOff: [], sigLvl: '', mktFilter: '' }); renderSignalsTable();
        const ctx = bsCtx(bsSnap());
        for (const tgt of ['1R', '1.5R', '3R', '1%', '3%']) for (const trail of [false, true]) for (const stop of [{ mode: 'off' }, { mode: 'be', beAt: 1, beAtP: 1 }, { mode: 'shift', shAt: 2, shTo: 1, shAtP: 2, shToP: 1 }])
          for (const part of [{ q: 0, beQ: 0 }, { q: 50, at: 2, atP: 2, beQ: 0 }, { q: 0, beQ: 50 }]) {
            Object.assign(state.ui, { sigTgt: tgt, sigTrail: { on: trail, step: 0.5, gap: 0.5, stepP: 0.5, gapP: 0.5 }, sigStop: stop, sigPart: part });
            const base = bsSnap();
            for (const dim of ctx.dims.filter(d => d.rule)) {
              const opts = bsOptions(dim, base, ctx), keys = {};
              if (opts.filter(o => o.now).length !== 1) bad.push([tgt, trail, stop.mode, J(part), dim.id, 'now x' + opts.filter(o => o.now).length].join(' '));
              for (const o of opts) {
                n++;
                const c = o.cfg, where = [tgt, trail, stop.mode, J(part), '->', dim.id, o.label].join(' ');
                if (keys[o.key]) bad.push(where + ': twice'); keys[o.key] = 1;
                if (J(bsFix(c, ctx)) !== J(c)) bad.push(where + ': not as the tab keeps it');
                BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(J(c[k])); });
                renderSigStopBar(); renderSigPartBar();
                if (document.getElementById('sigStopWarn') || document.getElementById('sigPartWarn')) bad.push(where + ': the tab warns it never fires');
                if (document.querySelector('#sigStopAt option:checked:disabled, #sigStopTo option:checked:disabled, #sigPartAt option:checked:disabled')) bad.push(where + ': a greyed pick');
                if (c.sigTgt && partRaw(c.sigPart).beQ && stopRaw(c.sigStop).mode === 'off') bad.push(where + ': books at a Move SL that is off');
              }
              BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(J(base[k])); });
            }
          }
        // Picked on the tab but never fires: Now says off and why; the Trail TP option reads like the Now column.
        Object.assign(state.ui, { sigTgt: '1%', sigStop: { mode: 'be', beAtP: 1 }, sigPart: { q: 0, beQ: 0 }, sigTrail: { on: true, step: 0.25, gap: 0, stepP: 0.25, gapP: 0 } });
        const c = bsSnap(), stop = BS_DIMS.find(d => d.id === 'stop'), trail = BS_DIMS.find(d => d.id === 'trail');
        const out = { bad: bad.slice(0, 8), nBad: bad.length, n, stopKey: stop.key(c), stopNow: stop.nowText(c), trailNow: trail.text(c), trailOpt: (bsOptions(trail, c, ctx).find(o => o.now) || {}).label };
        Object.assign(state.ui, { sigStop: { mode: 'off' }, sigTrail: { on: false } }); renderSignalsTable();
        return out;
      });
      check(rules.n > 3000 && rules.nBad === 0, 'every rule option can act on the tab (' + rules.n + ' options): ' + rules.nBad + ' bad ' + JSON.stringify(rules.bad));
      check(rules.stopKey === 'off' && /^off \(BE at 1% never fires/.test(rules.stopNow) && rules.trailNow === rules.trailOpt && /SL at the TP reached/.test(rules.trailNow), 'a Move SL that cannot fire reads off, Trail TP reads the same in Now and Best: ' + JSON.stringify(rules));
      // 8) A whole search from the screenshot's kind of view: Indian market, Coins left on CoinDCX, a Move SL that cannot fire.
      await page.evaluate(() => { Object.assign(state.ui, { sigKind: 'trendline', sigAsset: 'crypto', sigMarket: 'nse', sigChan: '', sigCoins: 'dcx', sigTgt: '1%', sigSl: { mode: '' }, sigStop: { mode: 'be', beAtP: 1 }, sigPart: { q: 0, beQ: 0 }, sigTrail: { on: true, step: 0.25, gap: 0, stepP: 0.25, gapP: 0 }, sigHold: 'tp', sigTlType: '', mktFilter: '' }); sigFixCoins = true; save(); renderSignalsTable(); });
      await settle();
      const ind = await page.evaluate(async () => {
        const J = JSON.stringify, snapOf = cfg => J(BS_KEYS.map(k => cfg[k])), inView = sigView.pairs.length;
        await bsRun();
        const r = BS.res;
        if (!r || r.err || r.tooFew) return { err: r ? r.err || 'too few: ' + r.universe : 'no result' };
        const row = id => document.querySelector('#sigBestTable tr[data-bs="' + id + '"]'), txt = id => row(id).textContent.replace(/\s+/g, ' ');
        const out = { inView, universe: r.universe, head: document.getElementById('sigBestView').innerText, coins: txt('coins'), coinsUse: !!row('coins').querySelector('button'), coinsOnly: row('coins').dataset.only === '1',
          mkt: r.dims.find(d => d.id === 'mkt').opts.map(o => o.label).join(', '), chan: r.dims.find(d => d.id === 'chan').opts.map(o => o.label).join(', '), stop: txt('stop'), comboCoins: r.combo.lines.some(x => x.id === 'coins'),
          avgNowUse: [...document.querySelectorAll('#sigBestTable tr[data-bsavg]')].filter(tr => /\(now\)/.test(tr.textContent) && tr.querySelector('button')).length, stale0: !!document.getElementById('sigBestStale'), bad: [] };
        // Every Use on the card (each row's best, best Avg R, the combination) and the out-of-sample settings.
        const cfgs = [['combination', r.combo.cfg, r.combo.st.n], ['out of sample', r.oos.cfg, null]];
        r.dims.forEach(d => { [d.bestTot, d.bestAvg].forEach(b => { if (b && !b.now && !d.only) cfgs.push([d.label + ': ' + b.label, b.cfg, b.st.n]); }); });
        const ctx = bsCtx(bsSnap());
        for (const [name, cfg, trades] of cfgs) {
          if (J(bsFix(cfg, ctx)) !== J(cfg)) out.bad.push(name + ': not as the tab keeps it');
          if (cfg.sigChan && cfg.sigMarket && ctx.chanMkt[cfg.sigChan] !== cfg.sigMarket) out.bad.push(name + ': channel of another market');
          BS_KEYS.forEach(k => { state.ui[k] = JSON.parse(J(cfg[k])); }); sigFixCoins = true; renderSignalsTable();
          if (snapOf(bsSnap()) !== snapOf(cfg)) out.bad.push(name + ': the tab changed it');
          if (!sigView.pairs.length || sigView.empty) out.bad.push(name + ': empty view');
          if (document.getElementById('sigStopWarn') || document.getElementById('sigPartWarn')) out.bad.push(name + ': the tab warns a rule never fires');
        }
        out.uses = cfgs.length; out.stale1 = !!document.getElementById('sigBestStale');
        return out;
      });
      check(!ind.err, 'Indian trendline search: ' + ind.err);
      if (!ind.err) {
        check(ind.universe === ind.inView && ind.universe >= 60 && new RegExp('^' + ind.universe + ' trendline alerts in view \\(Channel All Indian channels · Market Indian').test(ind.head) && !/Coins/.test(ind.head), 'the search starts from the alerts in view and says which: ' + JSON.stringify([ind.inView, ind.universe, ind.head.slice(0, 110)]));
        check(ind.coinsOnly && !ind.coinsUse && /not used: no crypto alerts in this view/.test(ind.coins) && !ind.comboCoins, 'Indian market: Coins has nothing to try, no Use, and is left out of the combination: ' + JSON.stringify([ind.coins.slice(0, 70), ind.coinsUse, ind.comboCoins]));
        check(/Crypto \(Crypto only, Coins CoinDCX\)/.test(ind.mkt) && !/CRYPTO/.test(ind.chan) && /^All Indian channels/.test(ind.chan), 'Market and Channel options: ' + JSON.stringify([ind.mkt, ind.chan]));
        check(/off \(BE at 1% never fires/.test(ind.stop) && ind.avgNowUse === 0, 'Now says the Move SL cannot fire; no Use on the settings you already have: ' + JSON.stringify([ind.stop.slice(0, 80), ind.avgNowUse]));
        check(ind.uses >= 4 && ind.bad.length === 0, 'every Use lands on settings the tab keeps, with alerts (' + ind.uses + '): ' + JSON.stringify(ind.bad.slice(0, 5)));
        check(!ind.stale0 && ind.stale1, 'the card says so once the settings moved (after Use): ' + JSON.stringify([ind.stale0, ind.stale1]));
      }
      // 9) A view too thin to search (under 20 alerts, all dates) says so, with what it is.
      const few = await page.evaluate(async () => {
        Object.assign(state.ui, { sigKind: 'fib', sigAsset: '', sigMarket: 'crypto', sigChan: 'CRYPTO 1D', sigCoins: 'dcx', sigTgt: '1R', sigStop: { mode: 'off' }, sigTrail: { on: false }, sigLvlOff: [], sigLvl: '', sigPeriod: { mode: 'custom', from: '2026-10-10', to: '2026-10-25' }, sigDay: '' }); sigFixCoins = true; renderSignalsTable();
        await bsRun();
        return { few: !!(BS.res && BS.res.tooFew), n: BS.res && BS.res.universe, view: sigView.pairs.length, txt: (document.getElementById('sigBestFew') || {}).innerText || '' };
      });
      check(few.few && few.n === few.view && few.n > 0 && few.n < 20 && /CRYPTO 1D/i.test(few.txt) && /all dates \(2026-10-\d\d to 2026-10-\d\d\)/.test(few.txt) && /too few to search \(20 needed\), even over all dates/.test(few.txt), 'a thin view is not searched: ' + JSON.stringify(few));
      // 10) A small view (20-59 alerts) is searched (lakky, 2026-11-27: CRYPTO 1D fib, Coins CoinDCX, Period 1 Month = 34
      // alerts said "too few to search (60 needed)"), with the bars scaled to it and a small-sample note. Over all dates:
      // the Period (10-19 Oct) lists fewer. His rules: entry 0.15% early, Trail TP, 75% off at +2R.
      await page.evaluate(() => { Object.assign(state.ui, { sigKind: 'fib', sigAsset: '', sigMarket: 'crypto', sigChan: 'CRYPTO 4H', sigCoins: 'dcx', sigTgt: '1R', sigHold: 'tp', sigSl: { mode: '' }, sigEarly: 0.15, sigStop: { mode: 'off' }, sigTrail: { on: true, step: 0.25, gap: 0, stepP: 0.25, gapP: 0 }, sigPart: { q: 75, at: 2, atP: 2, beQ: 0 }, sigLvlOff: ['L4'], sigLvl: '', sigTlType: '', mktFilter: '', mvFilter: '', sigPeriod: { mode: 'all', from: '', to: '' }, sigDay: '' }); sigFixCoins = true; save(); renderSignalsTable(); });
      await settle();
      const small = await page.evaluate(async () => {
        const allN = sigView.pairs.length;
        state.ui.sigPeriod = { mode: 'custom', from: '2026-10-10', to: '2026-10-19' }; renderSignalsTable();
        const inView = sigView.pairs.length;
        await bsRun();
        const r = BS.res;
        if (!r || r.err || r.tooFew) return { err: r ? r.err || 'too few: ' + r.universe : 'no result' };
        return { inView, universe: r.universe, small: !!r.small, minN: r.minN, minTrain: r.minTrain, luckMin: r.luckMin, allN, split: r.split, rows: document.querySelectorAll('#sigBestTable tbody tr[data-bs]').length,
          picks: r.dims.filter(d => d.bestTot).length, under: r.dims.filter(d => d.bestTot && d.bestTot.st.n < r.minN).map(d => d.id), combo: r.combo.st.n, hasOos: !!document.getElementById('sigBestOos'),
          note: (document.getElementById('sigBestSmall') || {}).innerText || '', widen: !!document.getElementById('sigBestWiden') };
      });
      check(!small.err, 'small view search: ' + small.err);
      if (!small.err) {
        const half = Math.max(8, Math.round(small.universe / 2));
        check(small.universe === small.allN && small.inView < small.universe && small.universe >= 20 && small.universe < 60 && small.small && !small.widen, 'a 20-59 alert view is searched, over all dates (not the Period\'s ' + small.inView + '): ' + JSON.stringify([small.inView, small.allN, small.universe, small.small]));
        check(small.minN === half && small.minTrain === Math.max(8, Math.round(small.split.nTrain / 2)) && small.luckMin === Math.min(15, Math.max(5, Math.round(Math.min(small.split.nTrain, small.split.nTest) / 2))), 'bars scaled to the view (half the alerts): ' + JSON.stringify([small.minN, half, small.minTrain, small.luckMin, small.split]));
        check(small.rows === 17 && small.picks >= 3 && !small.under.length && small.combo >= small.minN && small.hasOos, 'the card draws picks, each with enough trades: ' + JSON.stringify([small.rows, small.picks, small.under, small.combo, small.hasOos]));
        check(new RegExp('Small sample: ' + small.universe + ' alerts').test(small.note) && new RegExp('only ' + small.minN + '\\+ trades').test(small.note) && /all dates \(2026-10-\d\d to 2026-10-\d\d\)/.test(small.note), 'small-sample note: ' + small.note);
        // The Scanner row of Exit targets compared with Early entry on: the scanner's own results (it read 0 alerts,
        // "no scanner result for these alerts", because the early copies have none). Expected from the raw alerts.
        const scan = await page.evaluate(() => {
          setSigSec('edge');
          const row = document.querySelector('#sigTgtCmp tr[data-tgt=""]'), cells = row ? [...row.cells].map(c => c.innerText.trim()) : [];
          setSigSec('best');
          const td = trailRaw(), trOf = tg => sigTrailRule() ? (tg.p != null ? trailMove('%', td.stepP, td.gapP) : trailMove('R', td.step, td.gap)) : null;
          const want = sigView.pairs.filter(pr => tgtBase(pr) && SIG_TGTS.filter(x => x.k).every(tg => tgtScore(pr.signal, tgtPath(pr.signal), tg, false, sigStopRule(), trOf(tg), sigPartRule())))
            .map(pr => sigOrig(pr.signal)).filter(g => g.filled !== false && typeof g.resultR === 'number');
          return { cells, early: sigView.pairs.filter(pr => pr.signal.eePct).length, n: want.length, tot: want.reduce((t, g) => t + g.resultR, 0) };
        });
        check(scan.early > 0 && scan.n > 0 && +scan.cells[1] === scan.n && Math.abs(parseFloat(scan.cells[3]) - scan.tot) < 0.006 && !/no scanner result/.test(scan.cells.join(' ')), 'Scanner row with Early entry on = the scanner\'s own results: ' + JSON.stringify(scan));
      }
      // 11) Bull, bear and sideways days (lakky, 2026-12-04: "on bull runs what gives better results and on the bear it
      // gives this much and also in sideways"), and the data under the answer. The kind of day is BTC's trend going into
      // it; the fixture's days all read Sideways on real candles, so here it is set by date (bull to 15 Oct, bear to
      // 20 Oct, sideways after) to have all three. The rest is the tab's own: every number below is read off the tab
      // with the settings put on it.
      const ph = await page.evaluate(async () => {
        const real = mktBiasOn, kindOf = d => d <= '2026-10-15' ? 'bull' : d <= '2026-10-20' ? 'bear' : 'side';
        mktBiasOn = date => kindOf(date);
        const wait = async () => { for (let i = 0, quiet = 0; i < 400 && quiet < 3; i++) { await new Promise(res => setTimeout(res, 150)); if (tgtBusy || slcBusy || tgtQ.length || slcQ.length) { quiet = 0; continue; } quiet++; renderSignalsTable(); } };
        const put = async cfg => { BS_KEYS.filter(k => k !== 'bsPhase').forEach(k => { if (cfg[k] === undefined) delete state.ui[k]; else state.ui[k] = JSON.parse(JSON.stringify(cfg[k])); }); sigFixCoins = true; renderSignalsTable(); await wait(); return withOutcomeCache(() => inSigScope(() => sigGraded(sigView.pairs))); };
        const sm = l => l.reduce((t, x) => t + x.o.r, 0), near = (a, b) => Math.abs(a - b) < 1e-6;
        try {
          Object.assign(state.ui, { sigCap: 0, sigOne: false, sigCapWin: '1d', sigKind: 'trendline', sigAsset: '', sigMarket: 'crypto', sigChan: '', sigCoins: '', sigTgt: '1R', sigHold: 'tp', sigSl: { mode: '' }, sigEarly: 0, sigStop: { mode: 'off' }, sigTrail: { on: false }, sigPart: { q: 0, beQ: 0 }, sigLvlOff: [], sigLvl: '', sigTlType: '', mktFilter: '', mvFilter: '', sigPeriod: { mode: 'all', from: '', to: '' }, sigDay: '' });
          state.ui.bsOpt = { v: 2, mode: 'quick', rank: 'steady', off: ['chan', 'mkt', 'type', 'cap', 'one'] };
          sigFixCoins = true; save(); renderSignalsTable(); await wait();
          const cur0 = bsSnap();
          // The answer shows before the bull / bear / sideways searches are done (v.226): caught while they run.
          // Read at the draw that shows the answer: polling on a timer missed it whenever the phase searches ran from
          // cache without giving the timer a turn (CI, PR journal#150).
          let mid = null; const draw = renderBestCard;
          renderBestCard = function () { const out = draw.apply(this, arguments); const x = BS.res;
            if (!mid && x && x.phases && x.phases.pending) mid = { busy: BS.busy, answer: !!document.getElementById('sigBestAnswer'), top: document.querySelectorAll('#sigBestTop [data-bstop]').length, pend: !!document.querySelector('#sigBestPhases[data-pending]'), stop: !!document.getElementById('sigBestStop'), prog: !!document.getElementById('sigBestProg') };
            return out; };
          try { await bsRun(); } finally { renderBestCard = draw; }
          const r = BS.res, P = r && r.phases, ctx = BS.ctx, o = { bad: [], mid, done: !!(P && !P.pending) && !document.querySelector('#sigBestPhases[data-pending]') };
          if (!r || r.err || !P || P.why || P.rows.length !== 3) return { err: JSON.stringify(r && r.err || P && { why: P.why, n: P.rows.length }) };
          o.kinds = P.rows.map(x => x.k).join();
          o.html = document.querySelectorAll('#sigBestPhases [data-bsphase]').length; o.text = (document.getElementById('sigBestPhases') || {}).innerText || '';
          o.sw = (document.getElementById('sigBestSwitch') || {}).innerText || ''; o.fold = (document.querySelector('#sigBest [data-fold="phase"]') || {}).textContent || '';
          o.data = r.data; o.dataTxt = (document.getElementById('sigBestData') || {}).innerText || ''; o.combo = r.combo.st.n;
          const sumN = P.rows.reduce((t, x) => t + x.best.n, 0), sumT = P.rows.reduce((t, x) => t + (x.best.n ? x.best.tot : 0), 0);
          if (sumN !== r.combo.st.n || !near(sumT, r.combo.st.tot)) o.bad.push('kinds do not add up to the best mix: ' + [sumN, r.combo.st.n, sumT, r.combo.st.tot]);
          // The best mix and your settings on the tab, split by the kind of day.
          const best = await put(r.combo.cfg), mine = await put(cur0);
          P.rows.forEach(x => {
            const b = best.filter(y => kindOf(y.pr.signal.date) === x.k), c = mine.filter(y => kindOf(y.pr.signal.date) === x.k);
            if (b.length !== x.best.n || !near(sm(b), x.best.n ? x.best.tot : 0)) o.bad.push(x.k + ' best mix ' + [b.length, x.best.n, sm(b), x.best.tot]);
            if (c.length !== x.cur.n || !near(sm(c), x.cur.n ? x.cur.tot : 0)) o.bad.push(x.k + ' yours ' + [c.length, x.cur.n, sm(c), x.cur.tot]);
          });
          // Each kind's own search, held to its days (BTC day free in it): its alerts (= the tab with BTC day set to it),
          // its pick (Use puts it on the tab) and its fair test, read off the tab on those days.
          for (const x of P.rows) {
            await put(Object.assign({}, cur0, { mktFilter: x.k }));
            if (sigView.pairs.length !== x.alerts) o.bad.push(x.k + ' alerts ' + [sigView.pairs.length, x.alerts]);
            if (x.few || x.none) { o.bad.push(x.k + ' not searched'); continue; }
            if (x.fair.cfg.bsPhase !== x.k) o.bad.push(x.k + ' fair test on ' + x.fair.cfg.bsPhase);
            const f = (await put(x.fair.cfg)).filter(y => kindOf(y.pr.signal.date) === x.k), tr = f.filter(y => y.pr.signal.date <= ctx.cut), te = f.filter(y => y.pr.signal.date > ctx.cut);
            if (tr.length !== x.fair.train.n || !near(sm(tr), x.fair.train.n ? x.fair.train.tot : 0) || te.length !== x.fair.test.n || !near(sm(te), x.fair.test.n ? x.fair.test.tot : 0)) o.bad.push(x.k + ' fair ' + [tr.length, x.fair.train.n, te.length, x.fair.test.n]);
            if (!x.pick) continue;
            if (x.pick.cfg.bsPhase !== x.k) o.bad.push(x.k + ' pick ' + x.pick.cfg.bsPhase);
            o.picks = (o.picks || '') + x.k + ':' + (x.pick.cfg.mktFilter || 'all') + ' ';
            const btn = document.querySelector('#sigBestPhases button[data-bsphaseuse="' + x.k + '"]');
            if (btn) btn.click(); else bsUsePhase(x.k);
            await wait();
            const u = withOutcomeCache(() => inSigScope(() => sigGraded(sigView.pairs))).filter(y => kindOf(y.pr.signal.date) === x.k), used = state.ui.bsUsed, mf = x.pick.cfg.mktFilter;
            if (state.ui.mktFilter !== (mf || x.k) || state.ui.bsPhase !== undefined || u.length !== x.pick.st.n || !near(sm(u), x.pick.st.tot)) o.bad.push(x.k + ' Use ' + [state.ui.mktFilter, state.ui.bsPhase, u.length, x.pick.st.n, sm(u), x.pick.st.tot]);
            if (!used || used.k !== (x.v.k === 'none' ? 'few' : x.v.k)) o.bad.push(x.k + ' verdict after Use ' + JSON.stringify(used) + ' vs ' + x.v.k);
          }
          // Switching by the kind of day vs one setting: both on the newest 40%, the same kinds.
          if (P.sw) {
            const used = P.rows.filter(x => P.sw.kinds.indexOf(x.k) !== -1), one = (await put(r.oos.cfg)).filter(y => y.pr.signal.date > ctx.cut && P.sw.kinds.indexOf(kindOf(y.pr.signal.date)) !== -1);
            if (!near(P.sw.tot, used.reduce((t, x) => t + x.fair.test.tot, 0)) || P.sw.n !== used.reduce((t, x) => t + x.fair.test.n, 0)) o.bad.push('switch ' + [P.sw.tot, P.sw.n]);
            if (one.length !== P.sw.one.n || !near(sm(one), P.sw.one.n ? P.sw.one.tot : 0)) o.bad.push('one setting ' + [one.length, P.sw.one.n, sm(one), P.sw.one.tot]);
            o.better = P.sw.better;
          }
          // The report splits the best mix by the kind of day.
          await put(cur0); BS.pick = 0; BS.fold.rep = true; renderBestCard();
          o.rep = [...document.querySelectorAll('#sigBestByMkt tbody tr')].map(tr => tr.cells[0].innerText.trim() + '=' + tr.cells[1].innerText.trim()).join();
          o.repWant = P.rows.filter(x => x.best.n).map(x => BS_PHASE_ICON[x.k] + ' ' + MKT_LABEL[x.k] + '=' + x.best.n).join();
          // A stop on the wrong side is no trade, and the Data line counts it (one real alert, its stop moved past entry).
          const g = ctx.raw.map(pr => pr.signal).find(s => !isNseSig(s) && s.side !== 'short' && s.entry > 0 && s.stop < s.entry && withOutcomeCache(() => inSigScope(() => bsWith(cur0, () => outcomeOf({ signal: s })))));
          const d0 = bsDataOf(cur0, ctx), keep = g.stop;
          g.stop = g.entry * 1.01;
          const d1 = bsDataOf(cur0, ctx), why = tgtWhy(g), out1 = withOutcomeCache(() => inSigScope(() => bsWith(cur0, () => outcomeOf({ signal: g }))));
          g.stop = keep;
          o.badStop = { why, out1: !!out1, d0: [d0.trades, d0.badStop], d1: [d1.trades, d1.badStop], short: badStop({ side: 'short', entry: 100, stop: 99 }), ok: badStop({ side: 'short', entry: 100, stop: 101 }), eq: tgtWhy(Object.assign({}, g, { stop: g.entry })) };
          return o;
        } finally { mktBiasOn = real; }
      });
      check(!ph.err, 'bull / bear / sideways search: ' + ph.err);
      if (!ph.err) {
        check(ph.kinds === 'bull,bear,side' && ph.html === 3 && /📈 Bullish days/.test(ph.text) && /📉 Bearish days/.test(ph.text) && /↔️ Sideways days/.test(ph.text) && /Best for bullish days:/.test(ph.text) && /Fair test:/.test(ph.text) && /Bull, bear & sideways days/.test(ph.fold), 'a block for each kind of day: ' + JSON.stringify([ph.kinds, ph.html, ph.text.slice(0, 200), ph.fold.slice(0, 80)]));
        check(ph.done && ph.mid && ph.mid.busy && ph.mid.answer && ph.mid.top >= 1 && ph.mid.pend && ph.mid.stop && ph.mid.prog, 'the answer and top list show while the bull / bear / sideways searches still run, then that block fills in: ' + JSON.stringify([ph.mid, ph.done]));
        check(!ph.bad.length, 'each kind of day = the tab with its settings put on it (best mix, yours, its own pick via Use, its fair test, the switch): ' + JSON.stringify(ph.bad.slice(0, 6)) + ' picks ' + ph.picks);
        check(ph.better == null || /Switch settings by the kind of day\?/.test(ph.sw), 'the switch line: ' + ph.sw);
        check(ph.rep === ph.repWant && ph.rep.length > 0, 'the report has a By BTC day table: ' + JSON.stringify([ph.rep, ph.repWant]));
        const d = ph.data;
        check(d && d.trades === ph.combo && d.alerts === d.trades + d.tiny + d.noFill + d.open + d.badStop + d.noData + d.unread && d.dup === 0 && new RegExp(d.trades + ' trades with a result').test(ph.dataTxt) && /no alert twice/.test(ph.dataTxt), 'the Data line adds up: ' + JSON.stringify([d, ph.dataTxt]));
        const b = ph.badStop;
        check(b.why === 'bad stop' && !b.out1 && b.d1[0] === b.d0[0] - 1 && b.d1[1] === b.d0[1] + 1 && b.short && !b.ok && b.eq === 'no data', 'a stop on the wrong side of the entry makes no trade and is counted: ' + JSON.stringify(b));
      }
      // Indian alerts only: no kind of day (BTC says nothing about them).
      const nse = await page.evaluate(async () => {
        Object.assign(state.ui, { sigKind: 'trendline', sigMarket: 'nse', sigChan: '', sigCoins: '', sigAsset: '', mktFilter: '', mvFilter: '', sigTgt: '1R', sigPeriod: { mode: 'all', from: '', to: '' } }); sigFixCoins = true; renderSignalsTable();
        state.ui.bsOpt = { v: 2, mode: 'quick', rank: 'steady', off: ['chan', 'mkt', 'type', 'cap', 'one'] };
        await bsRun();
        return { why: BS.res && BS.res.phases && BS.res.phases.why, err: BS.res && (BS.res.err || BS.res.tooFew), txt: (document.getElementById('sigBestPhases') || {}).innerText || '' };
      });
      check(!nse.err && nse.why === 'nse' && /crypto alerts only/.test(nse.txt), 'Indian view: bull / bear / sideways is crypto only: ' + JSON.stringify(nse));
    }
  } catch (e) { errs.push('threw: ' + String(e.message).split('\n').slice(0, 2).join(' | ')); }
  await ctx.close();
  const label = 'Signals best settings: every setting tried, best combination, out-of-sample check, numbers = the tab';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('best settings: ' + e); });
}

// Auto / Manual (lakky, 2026-11-21): the journal reads the live bot's order log from the sync repo
// (coindcx_live_state.json) and tags each trade the bot placed AUTO, every other one MANUAL, past
// trades too. Orders and trades are lakky's real ones of 14-20 Nov (bot times, Delta trades, CoinDCX
// rows and fills), plus hand trades the rules must leave Manual: same coin before the fill, wrong side,
// other broker, other size on a long limit, NSE. Analysis' Placed by row and the Dashboard list filter
// on it; the inspector changes a tag and the change is kept through a save and read back.
async function botTagRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ts = s => Date.parse(s + '+05:30') / 1000;
  const order = o => Object.assign({ broken: false, status: 'closed', exchange_id: 'x' + o.id.length }, o);
  const orders = [
    order({ id: 'tl|HYPEUSD|1d|0|1|2@1794627173', pair: 'B-HYPE_USDT', symbol: 'HYPEUSD', side: 'long', qty: 0.1, placed_ts: 1794633203, sent_ts: 1794627173, fill_ts: 1794660376, exit_ts: 1794674820, fill_price: 67.946, exit_why: 'SL' }),
    order({ id: 'tlbreak|XRPUSD|1d|0|1|2@1794709973', pair: 'B-XRP_USDT', symbol: 'XRPUSD', side: 'short', qty: 15.8, placed_ts: 1794710474, sent_ts: 1794709973, fill_ts: 1794710606, exit_ts: 1794783627, broken: true }),
    order({ id: 'tlbreak|INJUSD|1d|0|1|2@1794709973', pair: 'B-INJ_USDT', symbol: 'INJUSD', side: 'short', qty: 0.9, placed_ts: 1794710474, sent_ts: 1794709973, fill_ts: 1794710606, status: 'open', broken: true }),
    order({ id: 'tlbreak|BTCUSD|1d|0|1|2@1794709973', pair: 'B-BTC_USDT', symbol: 'BTCUSD', side: 'short', placed_ts: 1794710474, sent_ts: 1794709973, status: 'skipped', reason: 'min order' }),
    order({ id: 'tl|AVAXUSD|1d|0|1|2@1794930501', pair: 'DELTA:AVAXUSD', symbol: 'AVAXUSD', side: 'long', qty: 5, placed_ts: 1794930759, sent_ts: 1794930501, fill_ts: 1795017846, exit_ts: 1795100291, exchange_id: '14830:1693453227' }),
    order({ id: 'tl|ENAUSD|1d|0|1|2@1795124000', pair: 'DELTA:ENAUSD', symbol: 'ENAUSD', side: 'long', qty: 85, placed_ts: 1795124255, sent_ts: 1795124000, fill_ts: 1795129385, exit_ts: 1795232057 }),
    // A limit that sat a day before it filled: a hand trade of another size inside that day is not it.
    order({ id: 'tl|SOLUSD|1d|0|1|2@1', pair: 'DELTA:SOLUSD', symbol: 'SOLUSD', side: 'long', qty: 10, placed_ts: ts('2026-11-18T09:00:00'), sent_ts: ts('2026-11-18T08:59:00'), fill_ts: ts('2026-11-19T15:00:00'), exit_ts: ts('2026-11-19T18:00:00') }),
    order({ id: 'tl|DOGEUSD|1d|0|1|2@1', pair: 'DELTA:DOGEUSD', symbol: 'DOGEUSD', side: 'long', placed_ts: ts('2026-11-20T09:00:00'), sent_ts: ts('2026-11-20T09:00:00'), status: 'waiting' })
  ];
  const stateFile = drop => JSON.stringify({ version: 1, realized: -4.3, started_ts: 1794560717, until_ts: 0, events: [], orders: Object.fromEntries(orders.filter(o => o.symbol !== drop).map(o => [o.id, o])) });
  const now = new Date().toISOString();
  const dx = { id: 'acc_dx', name: 'Delta', market: 'crypto', currency: 'USD', startBalance: 50, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now };
  const tr = (id, symbol, direction, date, time, exitDate, exitTime, qty, entry, exit, src) => ({ id, accountId: 'acc_dx', date, time, exitDate, exitTime, symbol, direction, entry, exit, stop: 0, qty, fees: 0.01, leverage: 10, setup: '', rules: [false, false, false, false, false], notes: '', updatedAt: now, ...(src ? { src } : {}) });
  const mine = [
    tr('b1', 'AVAXUSD', 'long', '2026-11-18', '21:32', '2026-11-19', '20:23', 5, 6.968, 7.106, 'delta:1696157497'), // the bot's
    tr('b2', 'ENAUSD', 'long', '2026-11-20', '04:30', '2026-11-21', '09:01', 85, 0.10519, 0.0932, 'delta:1697457829'), // the bot's
    tr('b3', 'XRPUSD', 'long', '2026-11-16', '16:21', '2026-11-16', '16:21', 1, 0.9522, 0.952, 'delta:1686286326'), // the bot's order test
    tr('m1', 'AVAXUSD', 'long', '2026-11-18', '10:00', '2026-11-18', '11:00', 5, 6.9, 6.95, 'delta:m1'), // inside AVAX's wait, same size: b1 fits better
    tr('m2', 'ENAUSD', 'short', '2026-11-20', '04:31', '2026-11-20', '04:40', 85, 0.105, 0.104, 'delta:m2'), // wrong side
    tr('m3', 'HYPEUSD', 'short', '2026-11-15', '08:12', '2026-11-15', '09:00', 0.18, 66, 65, 'delta:m3'), // the bot's HYPE short was on CoinDCX
    tr('m4', 'SOLUSD', 'long', '2026-11-19', '10:00', '2026-11-19', '11:00', 3, 140, 141, 'delta:m4'), // 3 vs the bot's 10, hours before its fill
    tr('m5', 'SOLUSD', 'long', '2026-11-19', '14:58', '2026-11-20', '10:00', 10, 140, 141, 'delta:m5') // the bot's size at its fill, but still open long after the bot saw its trade close
  ];
  const row = (id, at, sym, gross, fee) => ({ id, file: 'cdx-api', sym, at, kind: 'order', type: 'By Order', gross, settle: 0, fee, net: gross - fee, cur: 'INR' });
  const fill = (id, at, sym, side, price, qty) => ({ id, at, sym, side, price, qty, cur: 'INR' });
  const backtest = {
    files: [{ id: 'cdx-api', name: 'CoinDCX API', sheet: 'Futures transactions', broker: 'CoinDCX', importedAt: '2026-10-18T18:44:48.596Z', updatedAt: now, rows: 9, added: 0, net: 0, cur: 'INR', checked: true,
      fills: [fill('f1', '2026-11-14 18:14:54', 'B-HYPE_USDT', 'buy', 67.946, 0.1), fill('f2', '2026-11-14 22:15:42', 'B-HYPE_USDT', 'sell', 65.564, 0.1),
        fill('f3', '2026-11-15 08:11:17', 'B-XRP_USDT', 'sell', 0.9477, 15.8), fill('f4', '2026-11-16 04:30:07', 'B-XRP_USDT', 'buy', 0.972, 15.8),
        fill('f5', '2026-11-15 08:11:22', 'B-INJ_USDT', 'sell', 6.877, 0.9),
        fill('f6', '2026-11-17 10:00:04', 'B-ETH_USDT', 'buy', 3000, 0.01), fill('f7', '2026-11-17 12:00:09', 'B-ETH_USDT', 'sell', 3050, 0.01),
        fill('f8', '2026-11-14 12:00:00', 'B-HYPE_USDT', 'buy', 60, 0.3), fill('f9', '2026-11-14 13:00:00', 'B-HYPE_USDT', 'sell', 61, 0.3)] }],
    rows: [row('c1', '2026-11-14 18:14:55', 'B-HYPE_USDT', 0, 0.164), row('c2', '2026-11-14 22:15:43', 'B-HYPE_USDT', -24.296, 10.396),
      row('c3', '2026-11-15 08:11:18', 'B-XRP_USDT', 0, 0.901), row('c4', '2026-11-16 04:30:07', 'B-XRP_USDT', -39.162, 0.924),
      row('c5', '2026-11-15 08:11:22', 'B-INJ_USDT', 0, 0.372),
      row('c6', '2026-11-17 10:00:05', 'B-ETH_USDT', 0, 0.5), row('c7', '2026-11-17 12:00:10', 'B-ETH_USDT', 50, 0.5),
      row('c8', '2026-11-14 12:00:01', 'B-HYPE_USDT', 0, 0.1), row('c9', '2026-11-14 13:00:01', 'B-HYPE_USDT', 5, 0.1)]
  };
  const seeded = JSON.parse(JSON.stringify(seed));
  seeded.accounts.push(dx);
  seeded.trades = seeded.trades.concat(mine);
  seeded.backtest = backtest;
  seeded.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
  seeded.ui = Object.assign({}, seeded.ui, { anPeriod: 'all', account: 'all' });
  let reads = 0, drop = '', status = 200;
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', route => {
    const u = route.request().url(), h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
    if (/\/repos\/victus\/sync\/contents\/coindcx_live_state\.json\?ref=main$/.test(u)) {
      reads++;
      if (!/raw/.test(route.request().headers()['accept'] || '')) return route.fulfill({ status: 400, headers: h, body: '{"message":"ask for the raw file"}' });
      return route.fulfill({ status, headers: h, body: status === 200 ? stateFile(drop) : '{"message":"Not Found"}' });
    }
    return route.fulfill({ status: 404, headers: h, body: '{"message":"Not Found"}' });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  // Every trade's tag: journal trades by id, report trades by coin and open time.
  const tags = () => page.evaluate(() => {
    const o = {};
    state.trades.forEach(t => { o[t.id] = tradeBy(t); });
    reportTrades().forEach(t => { o[t.symbol + ' ' + t.openAt] = tradeBy(t); });
    reportBooks().open.forEach(t => { o['open ' + t.sym] = repIdBy(t.id); });
    return o;
  });
  try {
    await page.goto(base, { waitUntil: 'load' });
    // Read by itself a few seconds after opening (with the sync token, the raw file).
    await page.waitForFunction(() => state.ui.botOrders && state.ui.botOrders.list.length > 0, null, { timeout: 15000 });
    const kept = await page.evaluate(() => state.ui.botOrders.list.map(o => o.pair).join(' '));
    check(reads === 1 && kept === 'B-HYPE_USDT B-XRP_USDT B-INJ_USDT DELTA:AVAXUSD DELTA:SOLUSD DELTA:ENAUSD', 'read once, only orders that traded are kept (skipped / waiting left out): ' + reads + ' read(s), ' + kept);
    const want = { b1: 'auto', b2: 'auto', b3: 'auto', m1: 'manual', m2: 'manual', m3: 'manual', m4: 'manual', m5: 'manual', tr0: 'manual', tr1: 'manual',
      'HYPE/USDT 2026-11-14 18:14:55': 'auto', 'XRP/USDT 2026-11-15 08:11:18': 'auto', 'ETH/USDT 2026-11-17 10:00:05': 'manual', 'HYPE/USDT 2026-11-14 12:00:01': 'manual', 'open B-INJ_USDT': 'auto' };
    let got = await tags();
    const diff = g => Object.keys(want).filter(k => g[k] !== want[k]).map(k => k + '=' + g[k]);
    check(!diff(got).length, 'tags by hand (bot trades Auto, hand trades Manual): ' + diff(got).join(', '));
    check(Object.keys(got).filter(k => got[k] === 'auto').length === 6, 'exactly 6 Auto (AVAX, ENA, order test, CoinDCX HYPE, XRP, open INJ): ' + JSON.stringify(got));
    const why = await page.evaluate(() => [tradeByWhy(state.trades.find(t => t.id === 'b1')), tradeByWhy(state.trades.find(t => t.id === 'm4')), tradeByWhy(state.trades.find(t => t.id === 'b3'))]);
    check(/live bot \(TL BUY\) on Delta: in 17 Nov 21:22, filled by 18 Nov 21:34, qty 5/.test(why[0]) && /no order of the live bot/.test(why[1]) && /order test/.test(why[2]), 'the tag says why: ' + JSON.stringify(why));
    // Not read again inside 10 minutes; a forced read is.
    await page.evaluate(() => botOrdersKick());
    await page.waitForTimeout(200);
    check(reads === 1, 'no second read inside 10 minutes: ' + reads);
    // The bot drops AVAX from its file (a reset): this device still knows it.
    drop = 'AVAXUSD';
    await page.evaluate(() => botOrdersKick(true));
    await page.waitForFunction(() => !botReadBusy);
    got = await tags();
    check(reads === 2 && got.b1 === 'auto' && !diff(got).length, 'an order once read is kept when the file drops it: ' + reads + ' ' + diff(got).join(', '));
    // GitHub refuses: the orders already read stay, the reason is kept.
    status = 500;
    await page.evaluate(() => botOrdersKick(true));
    await page.waitForFunction(() => !botReadBusy);
    got = await tags();
    check(!diff(got).length && await page.evaluate(() => state.ui.botOrders.err) === 'GitHub 500', 'a failed read keeps the tags: ' + diff(got).join(', '));
    status = 200; drop = '';

    // Analysis: Placed by row, counts, filter, Clear.
    await page.evaluate(() => { switchTab('analysis'); renderAll(); });
    const bar = () => page.$$eval('#anByBar [data-anby]', bs => bs.map(b => b.innerText.replace(/\s+/g, ' ').trim()));
    const total = await page.evaluate(() => statScoped().length);
    let b = await bar();
    check(JSON.stringify(b) === JSON.stringify(['All ' + total, 'Auto 5', 'Manual ' + (total - 5)]), 'Placed by counts (5 closed Auto): ' + JSON.stringify(b));
    await page.click('#anByBar [data-anby="auto"]');
    const pills = () => page.$$eval('#anBody tr', trs => trs.map(tr => { const p = tr.querySelector('[data-by]'); return (tr.children[1] || {}).innerText + ':' + (p ? p.getAttribute('data-by') : '-'); }));
    let ps = await pills();
    check(ps.length === 5 && ps.every(x => /:auto$/.test(x)), 'Auto: the 5 bot trades, each with an AUTO tag: ' + JSON.stringify(ps));
    const hint = await page.evaluate(() => document.getElementById('anFilterHint').innerText + ' | ' + !document.getElementById('anReset').classList.contains('hidden'));
    check(/Auto \(bot\) trades/.test(hint) && /true$/.test(hint), 'the panel says Auto and offers Clear: ' + hint);
    await page.click('#anByBar [data-anby="manual"]');
    ps = await pills();
    check(ps.length > 0 && ps.every(x => /:manual$/.test(x)), 'Manual: no AUTO tag left: ' + JSON.stringify(ps.slice(0, 12)));
    const strip = await page.evaluate(() => { const r = analyzeTrades(statScoped()).filter(x => anPassBy(x.t)); return r.length; });
    check(strip === total - 5, 'Manual narrows the analysis to the ' + (total - 5) + ' hand trades: ' + strip);
    await page.click('#anReset');
    check(await page.evaluate(() => anByMode()) === '' && (await bar())[0] === 'All ' + total, 'Clear puts Placed by back to All');
    // The CoinDCX report book's own table: open INJ is the bot's too.
    await page.evaluate(() => { anBrokerPick('acct:rep-coindcx-inr'); setAnBy('auto'); });
    const btRows = () => page.$$eval('#btBody tr[data-bttrade]', trs => trs.map(tr => tr.children[1].innerText + ':' + tr.querySelector('[data-by]').getAttribute('data-by')).sort());
    let bt = await btRows();
    check(JSON.stringify(bt) === '["HYPE/USDT:auto","INJ/USDT:auto","XRP/USDT:auto"]', 'report table, Auto: HYPE, XRP and the open INJ: ' + JSON.stringify(bt));
    await page.evaluate(() => setAnBy('manual'));
    bt = await btRows();
    check(JSON.stringify(bt) === '["ETH/USDT:manual","HYPE/USDT:manual"]', 'report table, Manual: ETH and the hand HYPE: ' + JSON.stringify(bt));
    // Nothing of a kind: says so, with the way back.
    await page.evaluate(() => { anBrokerPick('all'); state.ui.anPeriod = 'custom'; state.ui.anCustom = { from: '2026-11-17', to: '2026-11-17' }; setAnBy('auto'); });
    const empty = await page.evaluate(() => { const e = document.getElementById('anEmpty'); return e ? e.getAttribute('data-why') + ' | ' + e.innerText : ''; });
    check(/^by \| No Auto \(bot\) trades in this period\.[\s\S]*Placed by: All \(\d+\)/.test(empty), 'an empty Auto view says why: ' + empty);
    await page.evaluate(() => { state.ui.anPeriod = 'all'; anResetFilters(); });

    // Dashboard trade list: 18 Nov has the bot's AVAX and the hand one.
    await page.evaluate(() => { switchTab('dashboard'); activeLedgerDate = '2026-11-18'; activeLedgerFocus = null; renderLedgerView(); });
    // (the sample journal's trades move with today's date: only AVAX is looked at)
    const ledger = () => page.$$eval('#tradeLedgerTableBody tr', trs => trs.map(tr => { const p = tr.querySelector('[data-by]'); return p ? tr.children[2].innerText.trim() + ' ' + tr.children[0].innerText.trim() + ' ' + p.getAttribute('data-by') : ''; }).filter(x => /^AVAXUSD /.test(x)).sort());
    const pickBy = v => page.evaluate(v => { document.getElementById('filterBySelect').value = v; document.getElementById('filterBySelect').dispatchEvent(new Event('change')); }, v);
    let led = await ledger();
    check(JSON.stringify(led) === '["AVAXUSD 10:00 manual","AVAXUSD 21:32 auto"]', 'Dashboard list tags each: ' + JSON.stringify(led));
    await pickBy('auto');
    led = await ledger();
    check(JSON.stringify(led) === '["AVAXUSD 21:32 auto"]', 'Dashboard filter Auto: ' + JSON.stringify(led));
    await pickBy('manual');
    led = await ledger();
    check(JSON.stringify(led) === '["AVAXUSD 10:00 manual"]', 'Dashboard filter Manual: ' + JSON.stringify(led));
    await page.evaluate(() => resetLedgerFilters());
    check(await page.$eval('#filterBySelect', s => s.value) === 'ALL', 'reset puts the Dashboard filter back');

    // Inspector: change a tag by hand, both ways, journal and report trade; kept through a save and read back.
    await page.evaluate(() => openInspector(hydrate(state.trades.find(t => t.id === 'm1'))));
    await page.click('#inspByRow [data-inspby="auto"]');
    let one = await page.evaluate(() => { const t = state.trades.find(x => x.id === 'm1'); return [t.by, tradeBy(t), document.getElementById('inspBy').innerText, document.getElementById('inspByWhy').innerText].join(' | '); });
    check(/^auto \| auto \| AUTO\* \| Set by you/.test(one), 'tap Auto on a hand trade: ' + one);
    const back = await page.evaluate(() => { const s = sanitizeState(JSON.parse(JSON.stringify(state))); return [s.trades.find(x => x.id === 'm1').by, cleanTrade(Object.assign({}, s.trades[0], { by: 'robot' })).by === undefined].join(' '); });
    check(back === 'auto true', 'the pick survives a save and read back, a bad value does not: ' + back);
    await page.click('#inspByRow [data-inspby="manual"]');
    one = await page.evaluate(() => { const t = state.trades.find(x => x.id === 'm1'); return [String(t.by), tradeBy(t)].join(' '); });
    check(one === 'undefined manual', 'tapping what the log says clears the pick: ' + one);
    const repId = await page.evaluate(() => reportTrades().find(t => t.symbol === 'ETH/USDT').id);
    await page.evaluate(id => openInspector(reportTrades().find(t => t.id === id)), repId);
    await page.click('#inspByRow [data-inspby="auto"]');
    one = await page.evaluate(id => { const r = state.repReviews[id]; const s = sanitizeState(JSON.parse(JSON.stringify(state))); return [r && r.by, tradeBy(reportTrades().find(t => t.id === id)), s.repReviews[id].by, isReviewed(s.repReviews[id])].join(' '); }, repId);
    check(one === 'auto auto auto false', 'a report trade keeps its pick in its review (synced), not marking it reviewed: ' + one);
    // A bot trade is its order's own alert (lakky, 6 Dec: "it traded on 4h and 1d"): the 4H break sent the same
    // minute a hair closer in price used to win, so XMR / SOL / ENA / UNI read CRYPTO 4H. Report trades are shorts
    // on the BTC day / move rows too (they have no top-level direction, and counted as longs: "Against trend").
    const chan = await page.evaluate(() => {
      const keep = state.signals, mk = (tf, entry, stop) => ({ id: 'x' + tf, kind: 'trendline', key: 'tlbreak|XRPUSD|' + tf.toLowerCase() + '|0|1|2@1794709973', symbol: 'XRPUSD', side: 'short', entry, stop,
        timeframe: tf, channel: 'CRYPTO ' + tf, market: 'crypto', date: '2026-11-15', time: '08:02' });
      state.signals = keep.concat([mk('4H', 0.948, 0.97), mk('1D', 0.95, 0.98)]);
      const t = signalTrades().find(x => x.symbol === 'XRP/USDT'), map = tradeAlertMap(), c = map[t.id], s = anTradeSetup(reportTrades().find(x => x.id === t.id), map);
      const auto = botOrders().length && botMatches()[t.id] ? 'auto' : 'manual';
      const off = (() => { const o = state.ui.botOrders; state.ui.botOrders = { list: [] }; botMatchMemo = null; const r = chanKey(tradeAlertMap()[t.id].sig); state.ui.botOrders = o; botMatchMemo = null; return r; })();
      state.signals = keep;
      // On a bearish BTC day the report short is With trend (BTC's day stubbed for the check).
      const rt = reportTrades().find(x => x.id === t.id), keepBias = mktBiasOfTrade, keepMf = state.ui.mktFilter;
      mktBiasOfTrade = () => 'bear';
      const pass = ['wtr', 'atr'].map(f => { state.ui.mktFilter = f; return mktPassTrade(rt); });
      mktBiasOfTrade = keepBias; state.ui.mktFilter = keepMf;
      return [auto, chanKey(c.sig), s.chan, s.level, off, tradeSide(rt), pass.join('/'), String(mktDayRel('bear', ''))].join(' ');
    });
    check(chan === 'auto CRYPTO 1D CRYPTO 1D spbr CRYPTO 4H short true/false null', 'a bot trade is its own 1D alert, not the 4H one sent with it; a report short is a short on the BTC rows: ' + chan);
    // No sync repo: nothing is read, every trade is Manual unless the device read the log before.
    const noSync = await page.evaluate(async () => { const keep = state.sync; state.sync = { token: '', repo: '' }; const c = state.ui.botOrders; state.ui.botOrders = undefined; botMatchMemo = null; await botOrdersKick(true); const r = [tradeBy(state.trades.find(t => t.id === 'b1')), tradeBy(state.trades.find(t => t.id === 'b3'))].join(' '); state.sync = keep; state.ui.botOrders = c; botMatchMemo = null; return r; });
    check(noSync === 'manual auto', 'no bot log on the device: Manual (the order test stays Auto): ' + noSync);
  } catch (e) { errs.push('threw: ' + String(e.message).split('\n').slice(0, 2).join(' | ')); }
  await ctx.close();
  const label = 'Auto / Manual: bot trades found from its order log (past ones too), Placed by filter, inspector pick';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('auto / manual: ' + e); });
}

// Settings → Auto trade (v.233, lakky 2026-12-06: "add an option in settings to change the auto trade settings from
// journal itself ... increase or decrease amount size or sometimes i want it to increase sl ... right now I don't know
// on what basis it will trade with how much capital it will use"). The bot's report in its state file is shown as it
// is (risk, open trades, kill switch, sizing); the form keeps a draft the Auto trade tab plays, refuses what the bot
// would refuse, and Save writes bot_settings.json (only what differs from the bot's own) after one confirm; the bot's
// answer (used / refused) shows next read; Restart kill switch and Back to bot defaults write the file as the bot reads it.
async function botSettingsRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const NOW = Math.floor(Date.now() / 1000);
  const own = { risk: 1, maxLev: 20, minOrderX: 5, maxOpen: 0, killR: 15, killFrom: 0, breaks: true, touches: false, fib: true, trend: true, brSl: 'wick_body', slGap: 0.75,
    tgt: 1.5, step: 0.25, gap: 0.5, shAt: 1, shTo: 0.75, fillDays: 20, fibLevels: ['L2', 'L4'], fibFlat: 1.5, fibSlGap: 1, fibEarly: 0.05, fibTgt: 2, fibStep: 1, fibGap: 1, fibShAt: 1,
    fibShTo: 0.25, fibHold: 20, trendTf: '4h', trendEarly: 0.2, trendTgt: 1.5, trendStep: 0.5, trendGap: 0.5, trendShAt: 1, trendShTo: 0.5 };
  // Two open trades (stops 4% and 8%), one waiting, closed ones for the median stop; the 5 Dec mis-booking tripped the kill switch.
  const ord = (id, o) => [id, Object.assign({ id, pair: 'B-' + id + '_USDT', side: 'short', placed_ts: NOW - 86400, sent_ts: NOW - 86400 }, o)];
  let report = { config: own, settings: null, kill: { down: 23.77, limit: 15, from: 0, tripped: true } };
  const stateFile = () => JSON.stringify(Object.assign({ version: 1, realized: -23.7657, started_ts: NOW - 30 * 86400, until_ts: 0, events: [],
    rules: '1D TL breaks only, wick/body SL on breaks, kill switch 15R from the best point; 1D fib L2+L4 when BTC flat, body 1% SL, 2R + trail, 20d hold; 1D TL with BTC trend, top 30: touches 0.2% early + breaks, wick/body SL, 1.5R + trail 0.5R, SL shift +1R -> +0.5R',
    orders: Object.fromEntries([
      ord('SOL', { status: 'open', qty: 0.5, entry: 200, leverage: 10, risk: 1, stop_pct: 4, fill_ts: NOW - 80000 }),
      ord('LINK', { status: 'open', qty: 1, entry: 12.5, leverage: 8, risk: 1, stop_pct: 8, fill_ts: NOW - 80000, exchange_id: 'x1' }),
      ord('ADA', { status: 'pending', qty: 30, entry: 0.5, leverage: 10, risk: 1, stop_pct: 6.67 }),
      ord('ETH', { status: 'closed', kind: 'fib', qty: 0.01, entry: 3000, sl: 3150, leverage: 15, risk: 1, stop_pct: 5, fill_ts: NOW - 70000, exit_ts: NOW - 60000, exchange_id: 'x2', r: 1.2, pnl: 1.2 }),
      ord('HYPE', { status: 'skipped', kind: 'fib', level: 'L2', symbol: 'HYPEUSD', sent_ts: NOW - 3600, placed_ts: undefined, reason: 'BTC not flat at the alert (+4.09% since 05:30 IST)' }),
      ord('BNB', { status: 'closed', setup: 'trend', qty: 0.1, entry: 600, sl: 636, leverage: 12, risk: 1, stop_pct: 6, fill_ts: NOW - 70000, exit_ts: NOW - 60000, exchange_id: 'x3', r: -1.009, pnl: -1.009 })
    ]) }, report));
  let file = null, sha = 0, puts = [], gets = 0, conflictOnce = false;
  let botRun = { created_at: new Date(Date.now() - 600e3).toISOString(), updated_at: new Date(Date.now() - 60e3).toISOString(), status: 'in_progress', conclusion: null, html_url: 'https://github.com/victus/sync/actions/runs/1' };
  const seeded = JSON.parse(JSON.stringify(seed));
  seeded.sync = { token: 'tok', repo: 'victus/sync', branch: 'main', auto: false, lastAt: '', lastSha: '' };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/'), r => r.abort());
  await ctx.route('https://api.github.com/**', route => {
    const req = route.request(), u = req.url(), h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
    if (/\/repos\/victus\/sync\/contents\/coindcx_live_state\.json\?ref=main$/.test(u)) return route.fulfill({ status: 200, headers: h, body: stateFile() });
    if (/\/repos\/victus\/sync\/actions\/workflows\/coindcx-live\.yml\/runs\?per_page=1$/.test(u)) return route.fulfill({ status: 200, headers: h, body: JSON.stringify({ workflow_runs: [botRun] }) });
    if (/\/repos\/victus\/sync\/contents\/bot_settings\.json\?ref=main$/.test(u) && req.method() === 'GET') {
      gets++;
      return file ? route.fulfill({ status: 200, headers: h, body: JSON.stringify({ sha: 'sha' + sha, content: Buffer.from(file).toString('base64') }) }) : route.fulfill({ status: 404, headers: h, body: '{"message":"Not Found"}' });
    }
    if (/\/repos\/victus\/sync\/contents\/bot_settings\.json$/.test(u) && req.method() === 'PUT') {
      const b = JSON.parse(req.postData());
      if (conflictOnce) { conflictOnce = false; return route.fulfill({ status: 409, headers: h, body: '{"message":"sha does not match"}' }); }
      if ((file ? 'sha' + sha : undefined) !== b.sha || b.branch !== 'main') return route.fulfill({ status: 422, headers: h, body: '{"message":"wrong sha"}' });
      file = Buffer.from(b.content, 'base64').toString('utf8'); sha++; puts.push(JSON.parse(file));
      return route.fulfill({ status: 200, headers: h, body: JSON.stringify({ content: { sha: 'sha' + sha } }) });
    }
    return route.fulfill({ status: 404, headers: h, body: '{"message":"Not Found"}' });
  });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  let dialogs = [], answer = true;
  page.on('dialog', d => { dialogs.push(d.message()); answer ? d.accept() : d.dismiss(); });
  const txt = sel => page.$eval(sel, e => e.innerText.replace(/\s+/g, ' ').trim()).catch(() => '');
  const setNum = async (k, v) => { await page.fill('#botSetCard [data-botfield="' + k + '"]', String(v)); await page.dispatchEvent('#botSetCard [data-botfield="' + k + '"]', 'change'); };
  const saveOn = () => page.$eval('#botSaveBtn', b => !b.disabled);
  const putsNow = async n => { await page.waitForFunction(() => !document.querySelector('#botSetCard button[disabled]:not(#botSaveBtn)'), null, { timeout: 5000 }).catch(() => {}); for (let i = 0; i < 50 && puts.length < n; i++) await page.waitForTimeout(100); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(() => openSettings('bot'));
    await page.waitForFunction(() => state.ui.botLive && state.ui.botLive.config && document.querySelector('#botNow'), null, { timeout: 15000 });
    await page.waitForFunction(() => state.ui.botSaved && state.ui.botSaved.read, null, { timeout: 5000 });
    // 1. What it trades with now, as the bot said.
    const bar = await page.$$eval('#setSecBar button', b => b.map(x => x.innerText.trim() + (x.classList.contains('on') ? '*' : '')).join(' | '));
    check(bar === 'Books & rules | Auto trade* | Connections | Backup', 'Settings has an Auto trade section, open: ' + bar);
    const cards = await page.$$eval('#botNow [data-botnow]', c => c.map(x => x.innerText.replace(/\s+/g, ' ').trim()).join(' || '));
    check(/Risk a trade \$1\.00 account default · up to 5x/.test(cards), 'risk a trade in dollars (the ₹ / $ switch is on $): ' + cards);
    check(/Open trades 2 \+ 1 waiting margin ≈ \$13\.06 · at risk \$3\.00/.test(cards), 'open trades with margin (0.5 x 200 / 10 + 12.5 / 8 + 15 / 10) and risk: ' + cards);
    check(/Kill switch \$23\.77 \/ \$15 down from the best point/.test(cards), 'kill switch as the bot counts it: ' + cards);
    check(/Realized -\$23\.77 2 closed · 1W 1L · all strategies/.test(cards), 'realized: ' + cards);
    check(!/USDT/.test(await txt('#botSetCard')), 'no USDT left on the card in dollars');
    check(/New trades are stopped\. The bot's closed trades are \$23\.77 under their best point, past its kill switch \(\$15\.00 = 15R x \$1\.00\)/.test(await txt('#botKillStop')) && (await txt('#botSetBadge')) === 'Stopped: kill switch', 'a tripped kill switch says so with a Restart: ' + await txt('#botKillStop'));
    // Each strategy its own card: on / off, results from the bot's trades, its risk and what a trade uses, its rules.
    const strats = await page.$$eval('#botStrats [data-botstrat]', c => c.map(x => x.dataset.botstrat).join(' '));
    check(strats === 'tl fib trend', 'a card per strategy: ' + strats);
    const res = await page.$$eval('#botStrats [data-botres]', c => c.map(x => x.innerText.replace(/\s+/g, ' ').trim()).join(' || '));
    check(/0 \+2 open closed — wins — total R — realized/i.test(res) && /1 closed 1W 0L wins \+1\.20R total R \+\$1\.20 realized/i.test(res) && /1 closed 0W 1L wins -1\.01R total R -\$1\.01 realized/i.test(res), 'results by strategy (TL: 2 open; fib +1.2R; trend -1.009R): ' + res);
    const lasts = await page.$$eval('#botStrats [data-botlast]', c => c.map(x => x.innerText.trim()));
    const lastWant = await page.evaluate(n => [balTimeText((n - 80000) * 1000), balTimeText((n - 70000) * 1000)], NOW);
    check(lasts.length === 3 && lasts[0] === 'Last trade: ' + lastWant[0] + ' · SOL short' && lasts[1] === 'Last trade: ' + lastWant[1] + ' · ETH short' && lasts[2] === 'Last trade: ' + lastWant[1] + ' · BNB short' && /^\d{1,2} [A-Z][a-z]{2}, \d{1,2}:\d\d [AP]M$/.test(lastWant[0]), 'each strategy ends with its last trade (fill, IST): ' + lasts.join(' | '));
    check(await page.$$eval('#botSetForm [data-botgroup="money"] .bs-sub', c => c.map(x => x.textContent).join('|')) === 'Trade size|Safety|New trades at most' && /Kill switch now: 15R × \$1\.00 = \$15\.00/.test(await txt('#botSizing')), 'account in Trade size / Safety with the kill switch in money: ' + await txt('#botSizing'));
    const sizing = await txt('#botStrats [data-botsize="tl"]'), fibSize = await txt('#botStrats [data-botsize="fib"]');
    check(/Risk \$1\.00 a trade \(the account's\)\. At its typical stop of 6%: a position of ≈ \$16\.67 at 11x, margin ≈ \$1\.52/.test(sizing), 'TL sizing at the median stop of all orders (6%: 1/0.06 = 16.67, 70/6 = 11x): ' + sizing);
    check(/typical stop of 5%: a position of ≈ \$20\.00 at 14x/.test(fibSize), 'fib sizing at its own stop (3000 → 3150 = 5%): ' + fibSize);
    check(await page.$$eval('#botStrats [data-botstrat="fib"] [data-botrow]', r => r.map(x => x.dataset.botrow).join(' ')) === 'fib fibRisk fibLevels fibFlat fibSlGap fibEarly fibTgt fibStep fibGap fibShAt fibShTo fibHold', 'the fib card holds its on / off, risk and rules');
    check(/No settings from the journal/.test(await txt('#botSetStatus')), 'no file yet: ' + await txt('#botSetStatus'));
    check(!(await saveOn()), 'nothing changed: Save is off');
    // Online: the bot's run on the server is going, and what it did with the last alert it saw.
    await page.waitForFunction(() => state.ui.botRun && state.ui.botRun.read && document.querySelector('#botOnline[data-botonline="on"]'), null, { timeout: 5000 }).catch(() => {});
    const online = await txt('#botSetCard [data-botonlinewrap]');
    check(/^Online Scanning new alerts every ~2 min · this run since \d\d:\d\d · not taking new trades: kill switch/.test(online) && /Last alert .*: HYPE fib L2 → BTC not flat at the alert \(\+4\.09% since 05:30 IST\) · 1 alert in 24h, 0 traded/.test(online), 'online light and the last alert: ' + online);
    const tones = await page.evaluate(() => {
      const keep = state.ui.botRun, now = Date.now(), out = [];
      [[{ status: 'queued', at: now - 60e3 }, 'wait Starting'], [{ status: 'completed', conclusion: 'success', at: now - 1800e3, done: now - 120e3 }, 'on Online'],
       [{ status: 'completed', conclusion: 'success', at: now - 7200e3, done: now - 5400e3 }, 'off Offline'], [{ status: 'completed', conclusion: 'skipped', at: now - 60e3, done: now - 60e3 }, 'off Off'], [{ err: '403' }, 'unknown Status unknown']]
        .forEach(([r, want]) => { state.ui.botRun = Object.assign({ read: now, err: '' }, r); const o = botOnline(); out.push(o.tone + ' ' + o.label === want ? 'ok' : want + ' got ' + o.tone + ' ' + o.label + ': ' + o.why); });
      state.ui.botRun = keep; return out.join(' | ');
    });
    check(/^(ok \| ){4}ok$/.test(tones), 'online light states: ' + tones);
    // 2. A draft: risk 2 and a wider SL. The Auto trade tab plays it before it is saved.
    await setNum('risk', 2); await setNum('slGap', 1.25);
    let ch = await txt('#botSetChanges');
    check(/Risk a trade: \$1\.00 → \$2\.00/.test(ch) && /SL at least: 0\.75 % past entry → 1\.25 % past entry/.test(ch) && await saveOn(), 'the draft is listed, Save on: ' + ch);
    let cfg = await page.evaluate(() => { const c = botCfg(); return [c.risk, c.slGap, botSetups().S[0].chips[1]].join(' '); });
    check(cfg === '2 1.25 Wick/body SL 1.25%', 'the Auto trade backtest plays the draft: ' + cfg);
    // Out of the bot's limits, or exits that do not fit: shown, not saved, not played.
    await setNum('risk', 30);
    check(/Risk a trade: \$0\.10 to \$25\.00/.test(await txt('#botSetErrs')) && !(await saveOn()), 'risk over 25 is refused: ' + await txt('#botSetErrs'));
    check(await page.evaluate(() => botCfg().risk) === 1, 'a refused value plays the saved one');
    await setNum('risk', 2); await setNum('shAt', 2);
    check(/TL trades: SL shift to \+0\.75R at \+2R needs shift-to < shift-at < exit \(1\.5R\)/.test(await txt('#botSetErrs')) && !(await saveOn()), 'a shift past the target is refused: ' + await txt('#botSetErrs'));
    check(await page.evaluate(() => botCfg().shAt) === 1, 'the bad exits play the saved ones');
    await page.click('#botSetCard [data-botrow="shAt"] button[title]');
    check(!(await txt('#botSetErrs')) && await saveOn(), '↺ puts the bot\'s own value back');
    // Simple controls (v.246): leverage dropdown, caps as Off/On + N + window, kill switch / open trades as Off/On + dropdown
    await page.selectOption('#botSetCard [data-botfield="maxLev"]', '5');
    check(/Leverage up to: 20x → 5x/.test(await txt('#botSetChanges')) && await page.$('#botSetCard [data-botrow="maxLev"].bot-draft'), 'leverage dropdown marks the row changed: ' + await txt('#botSetChanges'));
    await page.click('#botSetCard [data-botrow="maxLev"] button[title]');
    await page.click('#botSetCard [data-botrow="cap"] [data-botcap="on"]');
    await page.selectOption('#botSetCard [data-botfield="capN"]', '3');
    await page.click('#botSetCard [data-botrow="cap"] [data-botcapwin="maxPer4h"]');
    check(await page.evaluate(() => { const c = botCfg(); return [c.maxPerHour, c.maxPer4h, c.maxPerDay].join(); }) === '0,3,0' && await page.$('#botSetCard [data-botrow="cap"].bot-draft'), 'cap: 3 per 4 hours, other windows 0');
    await page.click('#botSetCard [data-botrow="cap"] [data-botcap="off"]');
    check(await page.evaluate(() => { const c = botCfg(); return [c.maxPerHour, c.maxPer4h, c.maxPerDay].join(); }) === '0,0,0', 'cap Off = 0 in all three');
    await page.click('#botSetCard [data-boton="maxOpen"]');
    check(await page.evaluate(() => botCfg().maxOpen) === 5, 'open trades On = 5');
    await page.click('#botSetCard [data-botoff="maxOpen"]');
    check(await page.evaluate(() => botCfg().maxOpen) === 0, 'open trades Off = 0');
    await page.click('#botSetCard [data-botfield="breaks"]');
    await page.click('#botSetCard [data-botlv="L3"]');
    await setNum('fibRisk', 3);
    ch = await txt('#botSetChanges');
    check(/TL breaks: on → off/.test(ch) && /Fib levels: L2 \+ L4 → L2 \+ L3 \+ L4/.test(ch) && /Fib risk a trade: the account's → \$3\.00/.test(ch), 'on / off, levels and a strategy\'s own risk in the draft: ' + ch);
    check(/Risk \$3\.00 a trade\. At its typical stop of 5%: a position of ≈ \$60\.00/.test(await txt('#botStrats [data-botsize="fib"]')) && /Risk \$2\.00 a trade \(the account's\)/.test(await txt('#botStrats [data-botsize="trend"]')), 'each card sizes on its own risk: ' + await txt('#botStrats [data-botsize="fib"]'));
    check(await page.evaluate(() => [botStratRisk(botCfg(), 'fib'), botStratRisk(botCfg(), 'brk'), botStratRisk(botCfg(), 'trend')].join(' ')) === '3 2 2', 'the Auto trade tab plays each strategy at its own risk');
    // The Auto trade tab says it plays a draft, with money at the draft's risk.
    await page.evaluate(() => { switchTab('signals'); setSigKind('auto'); });
    await page.waitForSelector('#botDraftNote', { timeout: 5000 });
    check(/^Online /.test(await txt('#sigBot [data-botonlinewrap]')), 'the Auto trade tab shows the online light: ' + await txt('#sigBot [data-botonlinewrap]'));
    const note = await txt('#botDraftNote'), brk = await page.evaluate(() => botSetups().S[0].on);
    check(/Playing your changes not saved to the bot yet: .*Risk a trade: \$1\.00 → \$2\.00/.test(note) && brk === false, 'Auto trade tab plays and names the draft: ' + note);
    check(/at each strategy's risk|fees in$/.test(await txt('#botStrip [data-botcard="Total R"]')) && !/USDT/.test(await txt('#botStrip')), 'Total R in money at each strategy\'s risk: ' + await txt('#botStrip [data-botcard="Total R"]'));
    // A reload keeps the draft (this device only).
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => openSettings('bot'));
    await page.waitForSelector('#botSetChanges', { timeout: 10000 });
    check(/Risk a trade: \$1\.00 → \$2\.00/.test(await txt('#botSetChanges')), 'the draft survives a reload');
    // 3. Save: one confirm listing every change; Cancel sends nothing; OK writes only what differs from the bot's own.
    answer = false; dialogs = [];
    await page.click('#botSaveBtn');
    await page.waitForTimeout(300);
    check(dialogs.length === 1 && /Send these to the LIVE bot \(real money\)\?/.test(dialogs[0]) && /Risk a trade: \$1\.00 → \$2\.00/.test(dialogs[0]) && /Open trades keep their own stops and exits/.test(dialogs[0]) && !puts.length, 'Cancel sends nothing: ' + dialogs.join(' / ').slice(0, 200));
    answer = true; dialogs = []; conflictOnce = true;
    await page.click('#botSaveBtn');
    await putsNow(1);
    const doc = puts[0] || {};
    check(puts.length === 1 && JSON.stringify(doc.settings) === JSON.stringify({ risk: 2, slGap: 1.25, breaks: false, fibLevels: ['L2', 'L3', 'L4'], fibRisk: 3 }) && doc.version === 1 && /^journal 2026-/.test(doc.by) && Date.parse(doc.at) > 0,
      'saved once (after a 409, read again), only the changes: ' + JSON.stringify(doc));
    check(await page.evaluate(() => !state.ui.botDraft && !document.querySelector('#botSetChanges')), 'saved: no draft left');
    // Each part's own change time: risk -> account, slGap + breaks -> TL breaks, fibLevels + fibRisk -> 1D fib; the trend one was not touched.
    check(JSON.stringify(Object.keys(doc.changed || {}).sort()) === '["account","fib","tl"]' && Object.values(doc.changed).every(v => v === doc.at), 'changed times per part: ' + JSON.stringify(doc.changed));
    const chg = await page.evaluate(() => ['tl', 'fib', 'trend', 'account'].map(k => document.querySelector('[data-botchanged="' + k + '"]').textContent).join(' | '));
    check(/Settings changed: \d+ \w{3}, \d+:\d\d [AP]M \| Settings changed: .* \| .*(last file save|never).* \| Settings changed: /.test(chg) || /\|.*\|.*\|/.test(chg) && /changed: \d/.test(chg.split(' | ')[0]) && !/changed: \d/.test(chg.split(' | ')[2]), 'the cards show when each part changed: ' + chg);
    check(/waiting for the bot to read them/.test(await txt('#botSetStatus')), 'waits for the bot: ' + await txt('#botSetStatus'));
    // 4. The bot read it: it runs with them, and names what it refused.
    report = { config: Object.assign({}, own, doc.settings), settings: { at: doc.at, used: ['breaks', 'fibLevels', 'risk', 'slGap'], bad: ['maxOpen 99: outside 0 to 50'], own: { risk: 1, slGap: 0.75, breaks: true, fibLevels: ['L2', 'L4'] } }, kill: { down: 23.77, limit: 30, from: 0, tripped: false } };
    await page.evaluate(() => botOrdersKick(true));
    await page.waitForFunction(() => state.ui.botLive && state.ui.botLive.settings && state.ui.botLive.settings.used.length === 4, null, { timeout: 5000 });
    const st = await txt('#botSetStatus');
    check(/the bot runs with them/.test(st) && /Not used by the bot: maxOpen 99: outside 0 to 50/.test(st), 'the bot\'s answer: ' + st);
    const shown = await page.evaluate(() => [document.querySelector('[data-botfield="risk"]').value, (document.querySelector('[data-botrow="risk"]').innerText.match(/bot's own [^↺]*/) || [''])[0].trim(), !document.querySelector('#botKillStop')].join(' | '));
    check(shown === '2 | bot\'s own $1.00 | true', 'the form shows your value and the bot\'s own: ' + shown);
    check(/Risk a trade \$2\.00/.test(await txt('#botNow [data-botnow="Risk a trade"]')), 'the card shows what it runs with now');
    // 5. Restart kill switch keeps your settings; Back to bot defaults keeps the restart.
    dialogs = [];
    await page.click('#botKillBtn2');
    await putsNow(2);
    const k = puts[1] || {};
    check(/Restart the LIVE bot's kill switch from now\?/.test(dialogs[0] || '') && k.settings && k.settings.risk === 2 && Math.abs(k.settings.killFrom - Math.floor(Date.now() / 1000)) < 30, 'restart writes killFrom = now, settings kept: ' + JSON.stringify(k.settings));
    check(k.changed && k.changed.tl === doc.at && k.changed.fib === doc.at && k.changed.account === k.at && k.at !== doc.at && !k.changed.trend, 'a later save moves only its own part: ' + JSON.stringify(k.changed));
    dialogs = [];
    await page.click('#botDefaultsBtn');
    await putsNow(3);
    const d = puts[2] || {};
    check(/back on its own settings/.test(dialogs[0] || '') && /The kill switch restart is kept/.test(dialogs[0] || '') && JSON.stringify(Object.keys(d.settings || {})) === '["killFrom"]', 'defaults: only the restart stays: ' + JSON.stringify(d.settings));
    // 5b. Rupees: the card's ₹ / $ switch (the top bar's) puts every amount in ₹ at the CoinDCX rate; a risk is typed in ₹, kept in USDT.
    await page.click('#botCurSwitch [data-botcur="INR"]');
    const fx = await page.evaluate(() => botFxInr()), inr = await txt('#botSetCard');
    check(await page.evaluate(() => viewCur()) === 'INR' && inr.indexOf('Realized -₹' + Math.round(23.7657 * fx).toLocaleString('en-IN')) !== -1 && !/\$|USDT/.test(inr.replace(/\$ USD|a USDT/g, '')), 'rupees everywhere on the card (-23.7657 x ' + fx + '): ' + inr.slice(0, 200));
    const riskNow = await page.evaluate(() => botWanted(true).cfg.risk), riskBox = await page.$eval('#botSetCard [data-botfield="risk"]', e => e.value);
    check(riskBox === String(+(riskNow * fx).toFixed(2)), 'the risk box in rupees (' + riskNow + ' x ' + fx + '): ' + riskBox);
    await setNum('trendRisk', 300);
    check(await page.evaluate(() => botDraftSet().trendRisk) === +(300 / fx).toFixed(4) && /With trend risk a trade: the account's → ₹300/.test(await txt('#botSetChanges')), '₹300 typed = USDT kept: ' + await page.evaluate(() => botDraftSet().trendRisk));
    await page.evaluate(() => { botSetDiscard(); botSetCur('USD'); });
    // 6. A device copy that went bad is cleaned on load; no sync = nothing can be saved.
    const clean = await page.evaluate(() => { const s = JSON.parse(JSON.stringify(state)); s.ui.botDraft = { settings: { risk: 'lots', maxLev: 5, evil: 1, fibLevels: ['L9'] } }; s.ui.botLive = { config: { risk: -3, maxLev: 10 }, active: 'x', read: 'y' }; s.ui.botSaved = 7; const t = sanitizeState(s); return JSON.stringify([t.ui.botDraft, t.ui.botLive.config, t.ui.botLive.active, t.ui.botSaved]); });
    check(clean === '[{"settings":{"maxLev":5}},{"maxLev":10},[],null]', 'bad device copies cleaned: ' + clean);
    const noSync = await page.evaluate(() => { const keep = state.sync; state.sync = { token: '', repo: '' }; botDraftPut('risk', 3); const r = [document.querySelector('#botSaveBtn').disabled, /Connect GitHub sync first/.test(document.querySelector('#botSetCard').innerText)].join(' '); state.sync = keep; botSetDiscard(); return r; });
    check(noSync === 'true true', 'no sync: Save is off and says why: ' + noSync);
    // 7. Phone: the card fits.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => renderBotSettings());
    const fit = await page.evaluate(() => { const c = document.querySelector('#botSetCard'); return [document.documentElement.scrollWidth <= window.innerWidth + 1, c.scrollWidth <= c.clientWidth + 1].join(' '); });
    check(fit === 'true true', 'fits a phone: ' + fit);
  } catch (e) { errs.push('threw: ' + String(e.message).split('\n').slice(0, 2).join(' | ')); }
  await ctx.close();
  const label = 'Settings → Auto trade: what the bot trades with, a draft the backtest plays, limits, Save / kill restart / defaults to bot_settings.json';
  console.log((errs.length ? 'FAIL ' : 'ok   ') + label);
  errs.forEach(e => { console.log('     ' + e); failures.push('bot settings: ' + e); });
}

const data = fixture();
// BTC market day (lakky, 2026-11-21: "fix the sideways market, it should be accurate and logical"):
// each day is BTC's market going into it, from closed Delta daily candles only (20-day EMA, ATR 14),
// never the day's own close. Real candles (Feb - Oct 2026) against a reference worked out here from
// the rule, no hindsight, the 05:30 IST edge, the calendar, the filter and a clicked day's hours.
async function marketDayRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const days = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/btc-1d-delta-2026.json'), 'utf8')).days;
  // The rule, written again from its words: EMA 20 from the first close, ATR 14 = mean true range,
  // Bullish when the last close is 0.75+ ATR above an EMA higher than 5 days before, Bearish the mirror.
  const ref = {};
  { const a = 2 / 21, rows = []; let ema = null;
    days.forEach(([d, o, h, l, c], i) => { const pc = i ? days[i - 1][4] : o; ema = ema == null ? c : c * a + ema * (1 - a); rows.push({ d, c, ema, tr: Math.max(h, pc) - Math.min(l, pc) }); });
    for (let i = 39; i < rows.length; i++) {
      const atr = rows.slice(i - 13, i + 1).reduce((x, r) => x + r.tr, 0) / 14, dist = (rows[i].c - rows[i].ema) / atr, slope = rows[i].ema - rows[i - 5].ema;
      const next = new Date(Date.parse(rows[i].d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);
      ref[next] = dist >= 0.75 && slope > 0 ? 'bull' : dist <= -0.75 && slope < 0 ? 'bear' : 'side';
    } }
  const seeded = JSON.parse(JSON.stringify(seed));
  const byDate = {}; days.forEach(([d, o, h, l, c]) => { byDate[d] = { o, c, h, l, pct: +((c - o) / o * 100).toFixed(2) }; });
  seeded.mktCandles = { symbol: 'BTCUSD', byDate, fetchedAt: Date.now() };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    const got = await page.evaluate(() => { const m = mktTrend(), o = {}; Object.keys(m).forEach(k => { o[k] = m[k].bias; }); return o; });
    const keys = Object.keys(ref), off = keys.filter(k => got[k] !== ref[k]);
    check(keys.length === 210 && Object.keys(got).length === 210 && !off.length, 'every day = the rule worked out here (210 days): ' + Object.keys(got).length + ' days, off: ' + off.slice(0, 5).map(k => k + ' ' + got[k] + '/' + ref[k]).join(', '));
    // What the chart shows: the 62-65k chop of 4-14 Jul is sideways, the run of 20 Aug - 8 Sep bullish, 28 Mar - 1 Apr bearish.
    const run = (a, b) => keys.filter(k => k >= a && k <= b).map(k => got[k]).join(',');
    check(/^(side,){10}side$/.test(run('2026-07-04', '2026-07-14')), '4-14 Jul sideways: ' + run('2026-07-04', '2026-07-14'));
    check(/^(bull,){19}bull$/.test(run('2026-08-20', '2026-09-08')), '20 Aug - 8 Sep bullish: ' + run('2026-08-20', '2026-09-08'));
    check(run('2026-03-28', '2026-03-31') === 'bear,bear,bear,bear', '28-31 Mar bearish: ' + run('2026-03-28', '2026-03-31'));
    // No hindsight: a day's own candle never changes the market its alerts and trades are filed under.
    const hs = await page.evaluate(() => {
      const k = mktCache().byDate['2026-09-18'], keep = { c: k.c, l: k.l }, before = [mktBiasOn('2026-09-18', '10:00'), mktBiasOn('2026-09-19', '10:00')];
      k.c = k.c * 0.8; k.l = Math.min(k.l, k.c); mktCache().fetchedAt++;
      const after = [mktBiasOn('2026-09-18', '10:00'), mktBiasOn('2026-09-19', '10:00')];
      Object.assign(k, keep); mktCache().fetchedAt--; mktTrendMemo = null;
      return { before, after, old: (k.c - k.o) / k.o * 100 };
    });
    check(hs.before[0] === 'side' && hs.after[0] === 'side' && hs.old > 1.5, '18 Sep (+5.9%, Bullish by the old same-day rule) stays Sideways when its own close moves: ' + JSON.stringify(hs));
    check(hs.before[1] === 'bull' && hs.after[1] === 'bear', 'the next day reads the close that moved: ' + JSON.stringify(hs));
    // The day starts at 05:30 IST (00:00 UTC), like Delta's candle and the journal's day.
    const edge = await page.evaluate(() => [mktBiasOn('2026-09-19', '05:29'), mktBiasOn('2026-09-19', '05:30'), mktBiasOfTrade({ rep: true, date: '2026-09-19', time: '10:00', openDate: '2026-09-18', openTime: '23:00' }), mktBiasOfTrade({ date: '2026-09-19', time: '10:00' })]);
    check(JSON.stringify(edge) === '["side","bull","side","bull"]', '05:29 IST is the day before, 05:30 the day; a report trade goes by when it opened: ' + JSON.stringify(edge));
    // The calendar: colour = market going in, the % = what BTC then did, counts and the month.
    await page.evaluate(() => {
      const sg = (id, date, time, r) => ({ id, key: 'k' + id, kind: 'trendline', date, time, symbol: 'ETHUSD', side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: 99, entry: 100 });
      state.signals = [sg('s1', '2026-09-18', '10:00', -1), sg('s2', '2026-09-19', '05:00', 1), sg('s3', '2026-09-19', '10:00', 1), sg('s4', '2026-09-20', '10:00', 1)];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'market', mktFilter: '', mktMonth: '2026-09', mktDay: '', sigTgt: '', sigCoins: '', sigMarket: '', sigAsset: '' });
      save(); switchTab('signals'); renderAll(); setSigSec('market');
    });
    await page.waitForSelector('#mktCalSignals [data-mkt]');
    const cal = await page.evaluate(() => ({
      cells: [...document.querySelectorAll('#mktCalSignals [data-mkt]')].map(c => c.getAttribute('data-mkt')),
      d18: (document.querySelectorAll('#mktCalSignals [data-mkt]')[17] || {}).innerText, t18: (document.querySelectorAll('#mktCalSignals [data-mkt]')[17] || { title: '' }).title,
      sum: document.getElementById('mktCalSignalsSum').innerText.replace(/\s+/g, ' '),
      rows: [...document.querySelectorAll('#mktCalSignals tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ').trim()) }));
    const want = keys.filter(k => k.startsWith('2026-09')).map(k => ref[k]);
    check(JSON.stringify(cal.cells) === JSON.stringify(want), 'Sep cells = the rule: ' + cal.cells.join(','));
    check(/\+5\.9%/.test(cal.d18) && /^Sideways going into the day: BTC closed 0\.\d\d ATR (above|below) its 20-day EMA on 17 Sep/.test(cal.t18), '18 Sep: sideways going in, then +5.9%: ' + cal.d18 + ' | ' + cal.t18);
    check(/^Mostly bullish 20 bullish 0 bearish 10 sideways days out of 30 known BTC \+6\.4% this month$/.test(cal.sum), 'month line: ' + cal.sum);
    check(/^Bullish 2 · 100% won/.test(cal.rows[0]) && /^Sideways 2 · 50% won/.test(cal.rows[2]), 'alerts filed by the market going in (05:00 on the 19th = the 18th): ' + JSON.stringify(cal.rows));
    // The filter: Sideways keeps the 18th's alert and the 05:00 one.
    await page.evaluate(() => setMktFilter('mktCalSignals', 'side'));
    const kept = await page.evaluate(() => (sigView && sigView.pairs || []).map(p => p.signal.id).sort().join(','));
    check(kept === 's1,s2', 'Sideways filter: ' + kept);
    await page.evaluate(() => setMktFilter('mktCalSignals', ''));
    // A clicked day's hours are its candle's: 05:30 to 04:30 IST, the next morning's alert included.
    await page.evaluate(() => {
      const bars = {}, t0 = Date.parse('2026-09-18T00:00:00Z') / 1000;
      for (let h = -2; h < 26; h++) bars[t0 + h * 3600] = [100, 101, 99, 100.5];
      mktHr = { fetchedAt: Date.now(), bars }; mktHrFailedAt = 0;
      mktPickDay('mktCalSignals', '2026-09-18');
    });
    const hr = await page.evaluate(() => { const el = document.getElementById('mktCalSignalsHourly'); return { head: el.innerText.split('\n').slice(0, 3).join(' | '), hours: [...el.querySelectorAll('tbody tr')].map(tr => tr.children[0].innerText.slice(0, 5)) }; });
    check(hr.hours.length === 24 && hr.hours[0] === '05:30' && hr.hours[23] === '04:30', 'a day\'s hours run 05:30 to 04:30: ' + hr.hours.join(','));
    check(/05:30 IST to 05:30 IST next day/.test(hr.head) && /Market going in: Sideways/.test(hr.head + (await page.evaluate(() => document.getElementById('mktCalSignalsHourly').innerText))) , 'the day says its window and market: ' + hr.head);
    const an = await page.evaluate(() => { const t = document.getElementById('mktCalSignalsHourly').innerText; const m = /Alerts: (\d+)/.exec(t); return m ? +m[1] : -1; });
    check(an === 2, 'the 18th\'s alerts: 10:00 that day and 05:00 the next morning: ' + an);
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('BTC market day:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'BTC market day: going into the day from closed candles (no hindsight), = rule on 210 real days, calendar, filter, 05:30 day');
}

// lakky, 2026-11-25: "in btc days its not showing data". His view was 7 Days + CRYPTO 1D, which had no
// alerts at all (the last 1D fib was 17 Nov), yet the BTC day row looked like the cause. Now the BTC
// day / BTC move buttons count what each keeps, and an empty view names the filter that emptied it,
// on Signals and on Analysis, with a button to an option that has some.
async function btcDayCountsRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const days = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/btc-1d-delta-2026.json'), 'utf8')).days;
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/btc-15m-delta-2026-09.json'), 'utf8'));
  // The BTC day rule, written again here (as marketDayRun does).
  const ref = {};
  { const a = 2 / 21, rows = []; let ema = null;
    days.forEach(([d, o, h, l, c], i) => { const pc = i ? days[i - 1][4] : o; ema = ema == null ? c : c * a + ema * (1 - a); rows.push({ d, c, ema, tr: Math.max(h, pc) - Math.min(l, pc) }); });
    for (let i = 39; i < rows.length; i++) {
      const atr = rows.slice(i - 13, i + 1).reduce((x, r) => x + r.tr, 0) / 14, dist = (rows[i].c - rows[i].ema) / atr, slope = rows[i].ema - rows[i - 5].ema;
      ref[new Date(Date.parse(rows[i].d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10)] = dist >= 0.75 && slope > 0 ? 'bull' : dist <= -0.75 && slope < 0 ? 'bear' : 'side';
    } }
  // [id, IST date, time, channel]: the UTC day is the IST date, except before 05:30 (the day before).
  const AL = [['s1', '2026-09-18', '10:00', 'CRYPTO 4H'], ['s2', '2026-09-19', '05:00', 'CRYPTO 4H'], ['s3', '2026-09-19', '10:00', 'CRYPTO 4H'], ['s4', '2026-09-20', '10:00', 'CRYPTO 4H'], ['d1', '2026-09-05', '10:00', 'CRYPTO 1D']];
  const dayOfAl = ([, d, t]) => t < '05:30' ? new Date(Date.parse(d + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10) : d;
  // All of these are longs: With trend = the bullish days, Against trend = the bearish ones.
  const cnt = list => { const n = { all: list.length, bull: 0, bear: 0, side: 0, wtr: 0, atr: 0 }; list.forEach(a => { const b = ref[dayOfAl(a)]; n[b]++; if (b !== 'side') n[b === 'bull' ? 'wtr' : 'atr']++; }); return n; };
  const seeded = JSON.parse(JSON.stringify(seed));
  const byDate = {}; days.forEach(([d, o, h, l, c]) => { byDate[d] = { o, c, h, l, pct: +((c - o) / o * 100).toFixed(2) }; });
  seeded.mktCandles = { symbol: 'BTCUSD', byDate, fetchedAt: Date.now() };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(([s, mv]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.btcMove15m', mv); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(seeded), JSON.stringify({ t0: fx.t0, c: fx.c, fetchedAt: Date.now() })]);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 5000 });
    await page.evaluate(AL => {
      state.signals = AL.map(([id, date, time, ch]) => ({ id, key: 'k' + id, kind: 'trendline', date, time, symbol: 'ETHUSD', side: 'long', score: '', market: 'CRYPTO', timeframe: ch.split(' ')[1], channel: ch, filled: true, outcome: '+1R', resultR: 1, hasReportR: true, price: 100, stop: 99, entry: 100 }));
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigMarket: '', sigAsset: '', sigDay: '', sigSec: 'alerts', mktFilter: '', mvFilter: '', sigTgt: '', sigNoFee: false,
        sigStop: { mode: 'off' }, sigTrail: { on: false }, sigHold: 'tp', sigCoins: '', sigFold: {}, sigLvl: '', sigTlType: '', sigSkipTiny: false });
      save(); switchTab('signals'); renderAll();
    }, AL);
    const read = (bar = 'sigMktBar', attr = 'data-btcday', emptyId = 'sigEmpty') => page.evaluate(([bar, attr, emptyId]) => {
      const e = document.getElementById(emptyId), n = {};
      // textContent: the rows sit in a folded panel on a phone.
      document.querySelectorAll('#' + bar + ' button[' + attr + ']').forEach(b => { const c = b.querySelector('span'); n[b.getAttribute(attr) || 'all'] = b.childNodes[0].textContent.trim() + (c ? ' ' + c.textContent : ''); });
      return { n, why: e ? e.dataset.why : '', txt: e ? e.innerText.replace(/\s+/g, ' ') : '', ids: (sigView.pairs || []).map(p => p.signal.id).sort().join(','), mf: state.ui.mktFilter, mv: state.ui.mvFilter };
    }, [bar, attr, emptyId]);
    const lbl = { all: 'All days', bull: 'Bullish', bear: 'Bearish', side: 'Sideways', wtr: 'With trend', atr: 'Against trend' };
    const want = n => { const o = {}; Object.keys(lbl).forEach(k => { o[k] = lbl[k] + ' ' + n[k]; }); return JSON.stringify(o); };
    // 1. Every button counts what it keeps (worked out here from the rule).
    const all = await read(), wAll = cnt(AL);
    check(JSON.stringify(all.n) === want(wAll) && wAll.bull >= 2 && wAll.side >= 2 && wAll.bear === 0, 'BTC day buttons count their alerts: ' + JSON.stringify(all.n) + ' want ' + want(wAll));
    // 2. A BTC day with none here says which days they fell on, and a button takes you there.
    await page.evaluate(() => setMktFilter('mktCalSignals', 'bear'));
    const bear = await read();
    check(bear.why === 'btcday' && bear.txt.includes('No alerts here on BTC bearish days: the 5 here fell on bullish (' + wAll.bull + ') and sideways (' + wAll.side + ') days.')
      // one kind of day only: "all N here fell on bullish days"
      && await page.evaluate(() => mktSplitTxt({ all: 196, bull: 0, bear: 196, side: 0, none: 0 }, ['bull', 'bear', 'side'], 'bull')) === 'all 196 here fell on bearish days'
      && await page.evaluate(() => mktSplitTxt({ all: 1, with: 0, against: 0, flat: 1, none: 0 }, ['with', 'against', 'flat'], 'with', true)) === 'the 1 here was BTC flat'
      && bear.txt.includes('Bullish (' + wAll.bull + ')') && bear.txt.includes('Sideways (' + wAll.side + ')') && bear.txt.includes('All days (5)'), 'empty Bearish names the days: ' + bear.txt);
    await page.evaluate(() => [...document.querySelectorAll('#sigEmpty button')].find(b => /^Bullish/.test(b.innerText)).click());
    const bull = await read(), wBull = AL.filter(a => ref[dayOfAl(a)] === 'bull').map(a => a[0]).sort().join(',');
    check(bull.mf === 'bull' && bull.ids === wBull && !bull.why, 'its Bullish button keeps the bullish days: ' + bull.ids + ' want ' + wBull);
    // 3. lakky's view: a channel with no alerts in the period. The period is named, with the last alert's day, and it says the BTC day is not the cause.
    await page.evaluate(() => { state.ui.sigChan = 'CRYPTO 1D'; state.ui.sigPeriod = { mode: 'custom', from: '2026-09-19', to: '2026-09-20' }; save(); renderSignalsTable(); });
    const per = await read(), dd = await page.evaluate(() => ['2026-09-19', '2026-09-20', '2026-09-05'].map(fmtDay)); // "19 Sep" or "19 Sept", by the browser
    check(per.why === 'period' && per.txt.includes('No trendline alerts on CRYPTO 1D from ' + dd[0] + ' to ' + dd[1] + ' (the last was on ' + dd[2] + '). The period empties it, not the BTC day row.') && /All history/.test(per.txt)
      && JSON.stringify(per.n) === want({ all: 0, bull: 0, bear: 0, side: 0, wtr: 0, atr: 0 }), 'period empties it, said so: ' + JSON.stringify(per));
    await page.evaluate(() => setSigPeriod('7d'));
    const p7 = await read();
    check(p7.why === 'period' && p7.txt.includes('on CRYPTO 1D in the last 7 days (the last was on ' + dd[2] + ')'), '7 Days names itself: ' + p7.txt);
    await page.evaluate(() => [...document.querySelectorAll('#sigEmpty button')].find(b => /All history/.test(b.innerText)).click());
    const back = await read();
    check(back.ids === 'd1' && ref['2026-09-05'] === 'bull', 'All history brings the 1D alert back on its bullish day: ' + JSON.stringify(back));
    // 4. BTC move: counts once the 15m prices are in, and the same kind of empty note.
    await page.evaluate(() => { Object.assign(state.ui, { sigChan: '', mktFilter: '', sigPeriod: { mode: 'all', from: '', to: '' } }); save(); renderSignalsTable(); });
    const mv = await read('sigMvBar', 'data-mv');
    const mvRef = await page.evaluate(() => { const n = { all: 0, with: 0, against: 0, flat: 0 }; state.signals.forEach(s => { const r = mvOfSig(s); n.all++; if (r) n[r]++; }); return n; });
    const mvLbl = { all: 'All', with: 'With BTC', against: 'Against BTC', flat: 'BTC flat' };
    check(Object.keys(mvLbl).every(k => mv.n[k] === mvLbl[k] + ' ' + mvRef[k]), 'BTC move buttons count their alerts: ' + JSON.stringify(mv.n) + ' ' + JSON.stringify(mvRef));
    const none = ['with', 'against', 'flat'].find(k => !mvRef[k]);
    if (none) {
      await page.evaluate(k => setMvFilter('mktCalSignals', k), none);
      const e = await read();
      check(e.why === 'btcmove' && e.txt.includes('No alerts here were ' + mvLbl[none] + ' at entry: ') && /All \(\d+\)/.test(e.txt), 'empty BTC move says what the alerts were: ' + e.txt);
      await page.evaluate(() => setMvFilter('mktCalSignals', ''));
    }
    // 5. Analysis: the same counts on its rows, and the same note when a BTC day empties it.
    await page.evaluate(() => {
      const tr = (id, date, time) => ({ id, accountId: 'acc_cry', date, time, symbol: 'ETHUSD', direction: 'long', entry: 100, exit: 101, qty: 1, fees: 0, stop: 99, setup: '', rules: [], notes: '' });
      state.trades = [tr('t1', '2026-09-18', '10:00'), tr('t2', '2026-09-19', '10:00'), tr('t3', '2026-09-20', '10:00')];
      Object.assign(state.ui, { account: 'acc_cry', allCur: 'USD', anSec: 'overview', anKind: '', anChan: '', anLvl: '', anTlType: '', anCoins: '', anAsset: '', anMarket: '', anBy: '', anNoFee: false, anPeriod: 'all', anPair: '', mktFilter: '', mvFilter: '' });
      save(); switchTab('analysis'); renderAnalysis();
    });
    const TR = [['t1', '2026-09-18', '10:00'], ['t2', '2026-09-19', '10:00'], ['t3', '2026-09-20', '10:00']], wT = cnt(TR);
    const an = await read('anMktBar', 'data-btcday', 'anEmpty');
    check(JSON.stringify(an.n) === want(wT), 'Analysis BTC day buttons count trades: ' + JSON.stringify(an.n) + ' want ' + want(wT));
    await page.evaluate(() => setMktFilter('mktCalAnalysis', 'bear'));
    const anB = await read('anMktBar', 'data-btcday', 'anEmpty');
    check(anB.why === 'btcday' && anB.txt.includes('No trades here opened on BTC bearish days: the 3 here opened on bullish (' + wT.bull + ') and sideways (' + wT.side + ') days.') && anB.txt.includes('All days (3)'), 'Analysis empty Bearish names the days: ' + anB.txt);
    await page.evaluate(() => [...document.querySelectorAll('#anEmpty button')].find(b => /^All days/.test(b.innerText)).click());
    check(!(await read('anMktBar', 'data-btcday', 'anEmpty')).why && await page.evaluate(() => state.ui.mktFilter) === '', 'All days brings the trades back');
    // 6. With trend / Against trend (lakky, 2026-12-03): the alert's side against the day. A short on a bullish day is
    // against it; an Indian alert is left out by every BTC option, and with only Indian alerts in view both rows hide.
    const bullDay = AL.map(dayOfAl).find(d => ref[d] === 'bull'), bullAl = AL.find(a => dayOfAl(a) === bullDay);
    await page.evaluate(([d, t]) => {
      const mk = (id, extra) => Object.assign({ id, key: 'k' + id, kind: 'trendline', date: d, time: t, symbol: 'ETHUSD', side: 'long', score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: '+1R', resultR: 1, hasReportR: true, price: 100, stop: 99, entry: 100 }, extra);
      state.signals.push(mk('x1', { side: 'short', stop: 101 }), mk('n1', { symbol: 'TCS', market: 'NSE', channel: 'NSE 4H' }));
      Object.assign(state.ui, { sigMarket: '', sigChan: '', mktFilter: '', mvFilter: '', sigPeriod: { mode: 'all', from: '', to: '' } });
      save(); switchTab('signals'); renderAll();
    }, [bullAl[1], bullAl[2]]);
    const w6 = cnt(AL), t6 = await read();
    check(t6.n.wtr === 'With trend ' + w6.wtr && t6.n.atr === 'Against trend ' + (w6.atr + 1) && t6.n.bull === 'Bullish ' + (w6.bull + 1) && t6.n.all === 'All days ' + (AL.length + 2),
      'With / Against trend count by side, the Indian alert only under All: ' + JSON.stringify(t6.n) + ' want ' + JSON.stringify(w6));
    await page.evaluate(() => setMktFilter('mktCalSignals', 'wtr'));
    const wtr = await read(), wantW = AL.filter(a => ref[dayOfAl(a)] === 'bull').map(a => a[0]).sort().join(',');
    check(wtr.mf === 'wtr' && wtr.ids === wantW, 'With trend keeps longs on bullish days, not the short or the Indian alert: ' + wtr.ids + ' want ' + wantW);
    check(await page.evaluate(() => /with the BTC day trend only/.test(document.getElementById('sigPeriodHint').innerText) && /with the BTC day trend/.test(document.getElementById('sigWhichSum').textContent)), 'hint and folded line say With trend');
    await page.evaluate(() => { setMktFilter('mktCalSignals', 'wtr'); setMktFilter('mktCalSignals', 'atr'); });
    check((await read()).ids === 'x1', 'Against trend keeps the short on the bullish day');
    await page.evaluate(() => setMktFilter('mktCalSignals', 'bull'));
    check(!(await read()).ids.split(',').includes('n1'), 'Bullish leaves the Indian alert out');
    // Indian market: both BTC rows hidden and off (the pick stays for crypto), no dot, no hint.
    await page.evaluate(() => { state.ui.mktFilter = 'wtr'; state.ui.mvFilter = 'with'; setSigMarket('nse'); });
    const ind = await page.evaluate(() => ({ ids: (sigView.pairs || []).map(p => p.signal.id).join(','), hid: [...document.querySelectorAll('#view-signals .sig-row[data-k="btc"], #view-signals .sig-row[data-k="btcmv"]')].map(r => r.classList.contains('hidden')).join(),
      dot: !!document.querySelector('#view-signals .sig-row[data-k="btc"].chg'), hint: document.getElementById('sigPeriodHint').innerText, mf: state.ui.mktFilter }));
    check(ind.ids === 'n1' && ind.hid === 'true,true' && !ind.dot && !/BTC/.test(ind.hint) && ind.mf === 'wtr', 'Indian market: BTC rows hidden and off: ' + JSON.stringify(ind));
    await page.evaluate(() => setSigMarket(''));
    check(await page.evaluate(() => !document.querySelector('#view-signals .sig-row[data-k="btc"]').classList.contains('hidden') && (sigView.pairs || []).every(p => p.signal.id !== 'n1')), 'All markets: rows back, the pick acts again');
    // Analysis: an Indian book hides both rows there too.
    await page.evaluate(() => {
      state.trades.push({ id: 'tn', accountId: 'acc_nse', date: '2026-09-19', time: '10:00', symbol: 'TCS', direction: 'long', entry: 100, exit: 101, qty: 1, fees: 0, stop: 99, setup: '', rules: [], notes: '' });
      Object.assign(state.ui, { account: 'acc_nse', mktFilter: 'wtr', mvFilter: '' }); save(); switchTab('analysis'); renderAnalysis();
    });
    const anI = await page.evaluate(() => ({ hid: ['anMktRow', 'anMvRow'].map(id => document.getElementById(id).classList.contains('hidden')).join(), empty: (document.getElementById('anEmpty') || {}).dataset ? document.getElementById('anEmpty').dataset.why : '' }));
    check(anI.hid === 'true,true' && anI.empty !== 'btcday', 'Analysis Indian book: BTC rows hidden and off: ' + JSON.stringify(anI));
    await page.evaluate(() => { Object.assign(state.ui, { account: 'acc_cry', mktFilter: 'wtr' }); save(); renderAnalysis(); });
    const anW = await read('anMktBar', 'data-btcday', 'anEmpty');
    check(await page.evaluate(() => !document.getElementById('anMktRow').classList.contains('hidden')) && anW.n.wtr === 'With trend ' + wT.wtr, 'Analysis crypto book: With trend counts the long trades on bullish days: ' + JSON.stringify(anW.n));
    await page.evaluate(() => { state.ui.mktFilter = ''; save(); });
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('BTC day counts:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'BTC day / move rows count each option; empty view names the filter (period vs BTC day), Signals + Analysis');
}

// lakky's BTC move rule (2026-11-21): BTC at the alert / trade open (last 15m close by then) against its
// 05:30 IST open, +-1.5% = a move, else flat; With / Against = the trade's side vs that move.
async function btcMoveRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const days = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/btc-1d-delta-2026.json'), 'utf8')).days;
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/btc-15m-delta-2026-09.json'), 'utf8'));
  const open = {}; days.forEach(([d, o]) => { open[d] = o; });
  // The rule, written again here (v.221): the close of the candle that closed by then, against the one closed 24 hours
  // earlier (96 candles back). Until v.221 it was against the UTC day's open, blind in the first hours of a day.
  const ref = ms => { const i = Math.floor((ms / 1000 - fx.t0) / 900) - 1, p = fx.c[i], o = fx.c[i - 96]; const pct = (p - o) / o * 100; return { pct, bias: pct >= 1.5 ? 'bull' : pct <= -1.5 ? 'bear' : 'side' }; };
  const seeded = JSON.parse(JSON.stringify(seed));
  const byDate = {}; days.forEach(([d, o, h, l, c]) => { byDate[d] = { o, c, h, l, pct: +((c - o) / o * 100).toFixed(2) }; });
  seeded.mktCandles = { symbol: 'BTCUSD', byDate, fetchedAt: Date.now() };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  const asks = [];
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.india.delta.exchange/'), r => r.abort());
  // A Delta that serves 15m BTC candles for the last two days only (100000 + candle number).
  await ctx.route('https://api.india.delta.exchange/**', route => {
    const u = new URL(route.request().url()), q = u.searchParams;
    if (!u.pathname.startsWith('/v2/history/candles') || q.get('resolution') !== '15m') return route.abort();
    const a = +q.get('start'), b = +q.get('end'), from = Math.floor(Date.now() / 1000 / 900) * 900 - 2 * 86400, rows = [];
    asks.push([a, b]);
    for (let t = Math.ceil(Math.max(a, from) / 900) * 900; t <= b; t += 900) rows.push({ time: t, open: 1, high: 1, low: 1, close: 100000 + (t - from) / 900, volume: 1 });
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, result: rows }) });
  });
  await ctx.addInitScript(([s, mv]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); localStorage.setItem('tapeAndTarget.btcMove15m', mv); sessionStorage.setItem('seeded', '1'); } }, [JSON.stringify(seeded), JSON.stringify({ t0: fx.t0, c: fx.c, fetchedAt: Date.now() })]);
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    // Every 15 minutes of 17-20 Sep (each with 24 hours of candles before it) = the rule worked out here.
    const times = []; for (let k = 97; k < fx.c.length; k++) times.push((fx.t0 + k * 900) * 1000 + 7 * 60000);
    const got = await page.evaluate(ts => ts.map(ms => { const m = mvAt(ms); return m ? [m.bias, m.pct] : null; }), times);
    const off = times.filter((ms, k) => { const r = ref(ms); return !got[k] || got[k][0] !== r.bias || Math.abs(got[k][1] - r.pct) > 1e-9; });
    const bulls = got.filter(g => g && g[0] === 'bull').length;
    check(!off.length && bulls > 20, 'every 15 min of 17-20 Sep = the rule (' + times.length + ' times, ' + bulls + ' up): off ' + off.slice(0, 3).map(ms => new Date(ms).toISOString()).join(', '));
    // By hand: 18 Sep 15:00 IST reads the 09:15-09:30 UTC close 78131 on 17 Sep's 76656 = +1.924%.
    const h = await page.evaluate(() => { const m = mvAt(Date.parse('2026-09-18T15:00:00+05:30')); return [m.bias, +m.pct.toFixed(3)]; });
    check(JSON.stringify(h) === '["bull",1.924]', '18 Sep 15:00 = +1.924% by hand: ' + JSON.stringify(h));
    // The 05:30 IST day start no longer resets it: 05:00 and 05:35 on the 19th are both the run-up (+5.89%, +5.86%; the
    // old rule read 05:35 as flat on the new open), 18 Sep 10:00 is +1.40%, flat. 16 Sep has no day before it: no data.
    const edge = await page.evaluate(() => [mvAt(Date.parse('2026-09-19T05:00:00+05:30')).bias, mvAt(Date.parse('2026-09-19T05:35:00+05:30')).bias, mvAt(Date.parse('2026-09-18T10:00:00+05:30')).bias, mvAt(Date.parse('2026-09-16T12:00:00+05:30'))]);
    check(JSON.stringify(edge) === '["bull","bull","side",null]', '05:00 and 05:35 on the 19th up, 18 Sep 10:00 +1.40% flat, 16 Sep none: ' + JSON.stringify(edge));
    // No hindsight: candles after the entry do not change it.
    const hs = await page.evaluate(() => {
      const ms = Date.parse('2026-09-18T15:00:00+05:30'), c = mvCache(), i = Math.floor((ms / 1000 - c.t0) / 900), keep = c.c.slice();
      const before = mvAt(ms).pct; for (let j = i; j < c.c.length; j++) c.c[j] = 1; const after = mvAt(ms).pct; c.c = keep; return before === after;
    });
    check(hs, 'candles after the entry change nothing');
    // The 1.5% line both ways (17 Sep 12:00 IST against 16 Sep 12:00: 75893.5).
    const line = await page.evaluate(() => {
      const c = mvCache(), keep = c.c.slice(), ms = Date.parse('2026-09-17T12:00:00+05:30'), i = Math.floor((ms / 1000 - c.t0) / 900) - 1, o = 75893.5;
      const at = p => { c.c[i] = p; return mvAt(ms).bias; };
      const out = [at(o * 1.0151), at(o * 1.0149), at(o * 0.9851), at(o * 0.9849)];
      c.c = keep; return out;
    });
    check(JSON.stringify(line) === '["bull","side","side","bear"]', '+1.51% up, +1.49% flat, -1.49% flat, -1.51% down: ' + JSON.stringify(line));
    // With / against for each side, and trades by when they opened.
    const rel = await page.evaluate(() => [
      mvOfSig({ date: '2026-09-18', time: '15:00', side: 'long' }), mvOfSig({ date: '2026-09-18', time: '15:00', side: 'short' }), mvOfSig({ date: '2026-09-17', time: '12:00', side: 'short' }),
      mvOfTrade({ date: '2026-09-18', time: '15:00', direction: 'short' }),
      mvOfTrade({ rep: true, date: '2026-09-20', time: '12:00', direction: 'long', orig: { date: '2026-09-20', time: '12:00:41', openDate: '2026-09-18', openTime: '15:00:12', direction: 'long' } }),
      mvOfSig({ date: '2026-11-01', time: '10:00', side: 'long' })]);
    check(JSON.stringify(rel) === '["with","against","flat","against","with",null]', 'long up = with, short up = against, flat, a report trade by its open, no data = none: ' + JSON.stringify(rel));
    // Signals: the row, the filter, the hint, Results by and the Market days table.
    await page.evaluate(() => {
      const sg = (id, date, time, side, r) => ({ id, key: 'k' + id, kind: 'trendline', date, time, symbol: 'ETHUSD', side, score: '', market: 'CRYPTO', timeframe: '4H', channel: 'CRYPTO 4H', filled: true, outcome: r > 0 ? '+1R' : 'SL', resultR: r, hasReportR: true, price: 100, stop: side === 'short' ? 101 : 99, entry: 100 });
      state.signals = [sg('a', '2026-09-18', '15:00', 'long', 1), sg('b', '2026-09-18', '18:00', 'short', -1), sg('c', '2026-09-17', '12:00', 'long', 1), sg('d', '2026-09-19', '05:00', 'short', -1), sg('e', '2026-09-20', '12:00', 'short', 1)];
      Object.assign(state.ui, { sigKind: 'trendline', sigPeriod: { mode: 'all', from: '', to: '' }, sigChan: '', sigDay: '', sigSec: 'market', mktFilter: '', mvFilter: '', mktMonth: '2026-09', mktDay: '', sigTgt: '', sigCoins: '', sigMarket: '', sigAsset: '' });
      save(); switchTab('signals'); renderAll(); setSigSec('market');
    });
    await page.waitForSelector('#mktCalSignalsMv');
    const tab = await page.evaluate(() => ({ btns: [...document.querySelectorAll('#sigMvBar [data-mv]')].map(b => b.childNodes[0].textContent + ((b.querySelector('span') || {}).textContent || '')).join('|'),
      rows: [...document.querySelectorAll('#mktCalSignalsMv tbody tr')].map(tr => tr.getAttribute('data-mvrow') + ' ' + tr.children[1].innerText.replace(/\s+/g, ' ').trim()) }));
    // a 18 Sep 15:00 long +1.92% (with), b 18 Sep 18:00 short +1.31% (flat), c 17 Sep 12:00 long +0.70% (flat),
    // d 19 Sep 05:00 short +5.89% (against), e 20 Sep 12:00 short -0.63% (flat).
    check(tab.btns === 'All5|With BTC1|Against BTC1|BTC flat3', 'Signals row, with what each keeps (= the table below): ' + tab.btns);
    check(JSON.stringify(tab.rows.slice(0, 3)) === JSON.stringify(['with 1 · 100% won', 'against 1 · 0% won', 'flat 3 · 67% won']), 'Market days table by BTC move (sample trades of other months: No BTC data): ' + JSON.stringify(tab.rows));
    await page.evaluate(() => setMvFilter('mktCalSignals', 'against'));
    const f = await page.evaluate(() => ({ kept: (sigView && sigView.pairs || []).map(p => p.signal.id).sort().join(','), hint: document.getElementById('sigWhichSum').innerText, dot: document.querySelector('#view-signals .sig-row[data-k="btcmv"]').classList.contains('chg'), on: (document.querySelector('#sigMvBar [data-mv="against"]') || {}).className }));
    check(f.kept === 'd' && /Against BTC at entry/.test(f.hint) && f.dot && /rose/.test(f.on), 'Against BTC keeps the short into the run-up: ' + JSON.stringify(f));
    // Both BTC rows at once: BTC flat (b, c, e) on a Bullish day (20 Sep; 17 and 18 Sep were Sideways) keeps only e.
    await page.evaluate(() => { setMvFilter('mktCalSignals', 'flat'); setMktFilter('mktCalSignals', 'bull'); });
    const both = await page.evaluate(() => (sigView && sigView.pairs || []).map(p => p.signal.id).sort().join(','));
    check(both === 'e', 'BTC day Bullish + BTC move flat: ' + both);
    await page.evaluate(() => { resetSigWhich(); });
    const rs = await page.evaluate(() => [state.ui.mvFilter, state.ui.mktFilter, (sigView.pairs || []).length]);
    check(JSON.stringify(rs) === '["","",5]', 'Reset clears both rows: ' + JSON.stringify(rs));
    const split = await page.evaluate(() => { const d = BT_DIMS.find(x => x.k === 'btcmv'); return state.signals.map(g => d.fn(g)).join(','); });
    check(split === 'With BTC,BTC flat,BTC flat,Against BTC,BTC flat', 'Results by BTC move: ' + split);
    check(await page.evaluate(() => BS_DIMS.some(d => d.id === 'btcmv') && BS_KEYS.includes('mvFilter')), 'Best settings can try it');
    // Analysis has the row too and filters your trades.
    const an = await page.evaluate(() => {
      state.ui.mvFilter = 'with'; save(); switchTab('analysis'); renderAll();
      return { btns: document.querySelectorAll('#anMvBar [data-mv]').length, hint: document.getElementById('anFilterHint').innerText, reset: !document.getElementById('anReset').classList.contains('hidden') };
    });
    check(an.btns === 4 && /With BTC at entry/.test(an.hint) && an.reset, 'Analysis row: ' + JSON.stringify(an));
    await page.evaluate(() => { anResetFilters(); });
    check(await page.evaluate(() => state.ui.mvFilter === ''), 'Analysis Reset clears it');
    // Loading: from the last candle kept, pages of at most 1800 candles, back as far as the daily candles.
    check(asks.length === 0, 'nothing read before asked: ' + asks.length);
    const ld = await page.evaluate(async () => {
      localStorage.removeItem('tapeAndTarget.btcMove15m'); mvC = null; mvFailedAt = 0;
      // With no prices the Market days card offers to load them (nothing is read until asked).
      switchTab('signals'); renderAll(); setSigSec('market');
      const btn = document.querySelector('#mktCalSignalsMvLoad button');
      if (!btn) return { noBtn: true };
      btn.click();
      while (mvLoading) await new Promise(r => setTimeout(r, 50));
      const c = mvCache(), now = Date.now(), from = Math.floor(now / 1000 / 900) * 900 - 2 * 86400;
      const ms = (from + 40 * 900 + 60) * 1000, kept = JSON.parse(localStorage.getItem('tapeAndTarget.btcMove15m'));
      return { n: c.c.length, span: (now / 1000 - c.t0) / 86400, p: mvPriceAt(ms), saved: kept && kept.c.length === c.c.length, err: mvErr };
    });
    check(!ld.noBtn && ld.p === 100039 && ld.saved && !ld.err && ld.span > 399 && ld.span < 401, 'a fresh load: ' + JSON.stringify(ld));
    check(asks.length >= 21 && asks.every(([a, b]) => b - a <= 1800 * 900) && asks.every((x, k) => !k || x[0] > asks[k - 1][1]), 'paged ' + asks.length + ' times, 1800 candles a page, in order');
    const n0 = asks.length;
    await page.evaluate(async () => { mvCache().fetchedAt = 0; await mvFetch(); });
    check(asks.length === n0 + 1, 'a refresh asks once, from the last candle: ' + (asks.length - n0));
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('BTC move:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'BTC move: ±1.5% over the 24h before entry (15m, no hindsight), With / Against / flat in Signals, Analysis, Market days, Results by');
}

// lakky (9 Dec): "one trade per coin filter in signals". A coin with an open trade takes no new alert (the Auto trade
// rule); the trade is open from its alert to its exit; an alert with no result blocks nothing; it shares one pass with Max trades.
async function onePerCoinRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seed));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  try {
    await page.goto(base, { waitUntil: 'load' });
    const r = await page.evaluate(() => {
      const mk = (sym, hhmm, endHhmm, graded) => {
        const sig = { key: sym + hhmm, symbol: sym + 'USDT', date: '2026-12-01', time: hhmm, side: 'long' };
        const t = tgtAlertMs(sig);
        if (graded) { sig.fillTs = t / 1000; sig.endTs = (t + endHhmm * 60000) / 1000; }
        return { signal: sig, graded };
      };
      const A = mk('BTC', '10:00', 120, true), B = mk('ETH', '10:30', 30, true), C = mk('BTC', '11:00', 30, true), D = mk('BTC', '12:30', 30, true), E = mk('BTC', '13:00', 0, false), F = mk('BTC', '12:00', 30, true);
      const real = window.outcomeOf;
      window.outcomeOf = pr => pr.graded ? { r: 1, source: 'scanner' } : null;
      const names = ps => ps.map(p => p.signal.key).join();
      const all = [A, B, C, D, E];
      state.ui.sigCap = 0; state.ui.sigOne = false;
      const off = names(sigCapPairs(all));
      state.ui.sigOne = true;
      const one = names(sigCapPairs(all)), exact = names(sigCapPairs([A, F, D]));
      state.ui.sigCap = 2; state.ui.sigCapWin = '1d';
      const both = names(sigCapPairs(all));
      state.ui.sigCap = 0; state.ui.sigOne = false;
      window.outcomeOf = real;
      return { off, one, exact, both };
    });
    check(r.off === 'BTC10:00,ETH10:30,BTC11:00,BTC12:30,BTC13:00', 'off keeps every alert: ' + r.off);
    check(r.one === 'BTC10:00,ETH10:30,BTC12:30,BTC13:00', 'BTC 11:00 is inside the 10:00 trade (open to 12:00): dropped; ETH, the later BTC and the one with no result stay: ' + r.one);
    check(r.exact === 'BTC10:00,BTC12:00,BTC12:30', 'a trade closing at 12:00 frees the coin for a 12:00 alert: ' + r.exact);
    check(r.both === 'BTC10:00,ETH10:30', 'with Max 2 a day: the coin-skipped alert does not use up a slot, the cap then stops the rest: ' + r.both);
    // The row: On / Off, the dot, Reset, the saved slot.
    await page.evaluate(() => { state.ui.sigKind = 'fib'; switchTab('signals'); }); await page.waitForTimeout(500);
    const ui = await page.evaluate(() => {
      document.querySelector('#sigOneBar [data-one="on"]').click();
      const on = state.ui.sigOne === true, dot = document.querySelector('#view-signals .sig-row[data-k="one"]').classList.contains('chg');
      const snap = slotSnap('fib').sigOne;
      resetSigWhich();
      return { on, dot, snap, after: state.ui.sigOne };
    });
    check(ui.on && ui.dot && ui.snap === true && ui.after === false, 'row turns it on, marks the row changed, slot keeps it, Which alerts Reset clears it: ' + JSON.stringify(ui));
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('One trade per coin:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'One trade per coin: Signals row, rule shared with Max trades, Reset, slot');
}

// lakky (21 Nov): "make the wallet balance main". The wallet is the balance; Delta's own deposits and
// withdrawals (the import brings them) and ones logged by hand date its changes, so Return, past
// balances and the books line stay right without logging anything.
async function walletMainRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const now = new Date().toISOString();
  const seeded = JSON.parse(JSON.stringify(seed));
  seeded.accounts = [{ id: 'dx', name: 'Delta', market: 'crypto', currency: 'USD', startBalance: 100, maxRiskPct: 1, dailyLossLimit: 0, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now }];
  const tr = (id, date, exit) => ({ id, accountId: 'dx', date, time: '12:00', exitDate: date, exitTime: '13:00', symbol: 'BTCUSD', direction: 'long', entry: 100, exit, stop: 99, qty: 1, fees: 0, leverage: 1, setup: '', rules: [false, false, false, false, false], notes: '', updatedAt: now });
  seeded.trades = [tr('t1', '2026-10-10', 110), tr('t2', '2026-10-20', 95), tr('t3', '2026-11-05', 102)];
  seeded.withdrawals = [
    { id: 'dtx1', accountId: 'dx', date: '2026-10-15', amount: 50, kind: 'deposit', note: 'Delta deposit', src: 'delta:tx:1', updatedAt: now },
    { id: 'dtx2', accountId: 'dx', date: '2026-11-02', amount: 30, note: 'Delta withdrawal', src: 'delta:tx:2', updatedAt: now },
    { id: 'w3', accountId: 'dx', date: '2026-11-03', amount: 20, kind: 'deposit', note: '', updatedAt: now },
    { id: 'w4', accountId: 'dx', date: '2026-11-10', amount: 5, note: '', updatedAt: now }];
  seeded.goals = []; seeded.signals = [];
  seeded.delta = { liveBalance: { value: 140, field: 'net equity', at: Date.now() } };
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.accept());
  try {
    await page.goto(base, { waitUntil: 'load' });
    // By hand: 100 + 10 - 5 + 2 trades, +50 in, -30 out, +20 in, -5 out = 142; the wallet says 140.
    const b = await page.evaluate(() => { const a = acct('dx'); return [bookWithdrawn('dx'), bookComputedBalance(a), bookBalance(a), deltaAccountId()]; });
    check(JSON.stringify(b) === '[-35,142,140,"dx"]', 'money out net, trades + moves, wallet: ' + JSON.stringify(b));
    // Return: October opened at 98 (100, less the 2 the wallet is short) and 50 went in; November opened at 153 and 20 went in.
    const ret = await page.evaluate(() => {
      const out = {};
      ['2026-10', '2026-11'].forEach(m => { Object.assign(state.ui, { account: 'dx', month: m, kpiGreenDays: false }); switchTab('dashboard'); renderAll();
        const t = document.getElementById('kpiRibbon').innerText.replace(/\s+/g, ' '), i = t.indexOf('Return'); out[m] = t.slice(i, i + 60); });
      return out;
    });
    check(/^Return \+3\.38% \+\$5\.00 on \$98\.00 \+ \$50\.00 put in/.test(ret['2026-10']), 'October: +5 on 98 + 50 = +3.38%: ' + ret['2026-10']);
    check(/^Return \+1\.16% \+\$2\.00 on \$153\.00 \+ \$20\.00 put in/.test(ret['2026-11']), 'November: +2 on 153 + 20 = +1.16%: ' + ret['2026-11']);
    // The balance each trade was entered with: money moves count from their day (it was 98 / 108 / 103 with them all at the start).
    const bef = await page.evaluate(() => analyzeTrades(state.trades.map(hydrate)).map(x => x.before).join(','));
    check(bef === '98,158,143', 'balance before each trade: ' + bef);
    // Trading Books: the wallet is the balance, what the journal adds up to is the check.
    const bk = await page.evaluate(() => { openSettings('books'); renderAll(); const el = document.querySelector('#booksList [data-gap="dx"]'); return { gap: el ? el.innerText : '', bal: document.getElementById('booksList').innerText.replace(/\s+/g, ' ') }; });
    check(/Balance \$140\.00/.test(bk.bal) && /add up to \$142\.00: the wallet has \$2\.00 less/.test(bk.gap), 'Trading Books: ' + JSON.stringify(bk));
    // A few cents of funding is not a gap worth a line (under $0.50); a book that would open October at -1 opens at 0 (5 on 149 put in).
    const small = await page.evaluate(() => {
      const keep = liveDeltaBalance.value; liveDeltaBalance.value = 141.7; openSettings('books'); renderAll();
      const line = !!document.querySelector('#booksList [data-gap="dx"]'); liveDeltaBalance.value = keep;
      state.withdrawals.push({ id: 'empty', accountId: 'dx', date: '2026-10-16', amount: 99, kind: 'deposit' }); // the wallet then held 99 less on 1 Oct: -1
      Object.assign(state.ui, { account: 'dx', month: '2026-10', kpiGreenDays: false }); switchTab('dashboard'); renderAll();
      const t = document.getElementById('kpiRibbon').innerText.replace(/\s+/g, ' '), i = t.indexOf('Return');
      state.withdrawals = state.withdrawals.filter(w => w.id !== 'empty'); renderAll();
      return { line, ret: t.slice(i, i + 60) };
    });
    check(!small.line && /^Return \+3\.36% \+\$5\.00 on \$0\.00 \+ \$149\.00 put in/.test(small.ret), 'small gap hidden, emptied book opens at 0: ' + JSON.stringify(small));
    // A goal's "Money withdrawn" counts money out only.
    const gl = await page.evaluate(() => {
      const g = { id: 'gw', title: 'Bank it', target: 1000, metric: 'withdraw', targets: { withdraw: 1000 }, period: 'month', accountId: 'dx' };
      const w0 = goalWithdrawn(g, 'USD');
      state.withdrawals.push({ id: 'gin', accountId: 'dx', date: todayDay(), amount: 7, kind: 'deposit' }); const w1 = goalWithdrawn(g, 'USD');
      state.withdrawals.push({ id: 'gout', accountId: 'dx', date: todayDay(), amount: 4 }); const w2 = goalWithdrawn(g, 'USD');
      state.withdrawals = state.withdrawals.filter(w => w.id !== 'gin' && w.id !== 'gout');
      return [w1 - w0, w2 - w1];
    });
    check(JSON.stringify(gl) === '[0,4]', 'goal withdrawn: a deposit adds 0, a withdrawal 4: ' + JSON.stringify(gl));
    // Money in / out: log a deposit by hand; the list marks deposits and Delta's own.
    await page.evaluate(() => { switchTab('dashboard'); renderAll(); openWithdraw(); });
    await page.waitForSelector('#modalSheet:not(.hidden)');
    const list = await page.evaluate(() => [...document.querySelectorAll('#wdList > div')].map(d => d.innerText.replace(/\s+/g, ' ').replace(' ✕', '')));
    check(list.some(x => /^2026-10-15 · Delta · from Delta · Delta deposit \+\$50\.00 in$/.test(x)) && list.some(x => /^2026-11-10 · Delta \$5\.00 out$/.test(x)), 'list: ' + JSON.stringify(list));
    await page.selectOption('#wdKind', 'in');
    await page.selectOption('#wdAcc', 'dx');
    await page.fill('#wdDate', '2026-11-12');
    await page.fill('#wdAmt', '25');
    await page.click('#modalSheetSaveBtn');
    const dep = await page.evaluate(() => { const w = state.withdrawals.find(x => x.date === '2026-11-12'); return { kind: w && w.kind, amt: w && w.amount, comp: bookComputedBalance(acct('dx')) }; });
    check(dep.kind === 'deposit' && dep.amt === 25 && dep.comp === 167, 'a deposit logged by hand: ' + JSON.stringify(dep));
    // Kept through a reload and a sync round trip (kind and Delta id).
    await page.reload({ waitUntil: 'load' });
    const kept = await page.evaluate(() => { const back = sanitizeState(JSON.parse(JSON.stringify(syncPayload(state)))); return [state.withdrawals, back.withdrawals].map(l => l.map(w => w.id + ':' + (w.kind || 'out') + ':' + (w.src || '')).sort().join(',')); });
    check(kept[0] === kept[1] && /dtx1:deposit:delta:tx:1/.test(kept[0]) && /dtx2:out:delta:tx:2/.test(kept[0]) && (kept[0].match(/:deposit:/g) || []).length === 3, 'kept: ' + JSON.stringify(kept));
    // Typing the balance in the book editor: trades and money in / out add up to it (logged moves used to count twice), and the day is kept.
    await page.evaluate(() => { openSettings('books'); renderAll(); openBookEditor('dx'); });
    await page.waitForSelector('#modalSheet:not(.hidden)');
    await page.fill('#bkBalance', '150');
    await page.click('#modalSheetSaveBtn');
    const ed = await page.evaluate(() => { const a = acct('dx'); return { comp: +bookComputedBalance(a).toFixed(2), start: a.startBalance, at: !!a.startAt && Date.now() - Date.parse(a.startAt) < 60000 }; });
    check(ed.comp === 150 && ed.start === 83 && ed.at, 'book editor: ' + JSON.stringify(ed));
  } catch (e) { errs.push('threw: ' + e.message.split('\n').slice(0, 3).join(' | ')); }
  await ctx.close();
  if (errs.length) failures.push('Wallet main:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Wallet main: wallet is the balance, Delta / logged deposits and withdrawals dated, Return and past balances, books check line');
}

// A trade the live bot placed takes the stop the bot put on the exchange (lakky's AVAX of 18 Nov read
// +13R on an alert stop 0.14% under entry); a typed stop or a trade set to Manual keeps its own.
async function botStopRun(seed) {
  const errs = [];
  const check = (ok, msg) => { if (!ok) errs.push(msg); };
  const now = new Date().toISOString();
  const order = o => Object.assign({ broken: false, status: 'closed', exchange_id: 'x' }, o);
  const orders = [
    order({ id: 'tl|AVAXUSD|1d|0|1|2@1794930501', pair: 'DELTA:AVAXUSD', symbol: 'AVAXUSD', side: 'long', qty: 5, placed_ts: 1794930759, sent_ts: 1794930501, fill_ts: 1795017846, exit_ts: 1795100291, entry: 6.968, sl: 6.778, risk: 0.95 }),
    order({ id: 'tl|ENAUSD|1d|0|1|2@1795124000', pair: 'DELTA:ENAUSD', symbol: 'ENAUSD', side: 'long', qty: 85, placed_ts: 1795124255, sent_ts: 1795124000, fill_ts: 1795129385, exit_ts: 1795232057, entry: 0.10519, sl: 0.09329 }),
    order({ id: 'tl|SUIUSD|1d|0|1|2@1795124000', pair: 'DELTA:SUIUSD', symbol: 'SUIUSD', side: 'long', qty: 10, placed_ts: 1795124255, sent_ts: 1795124000, fill_ts: 1795129385, exit_ts: 1795232057, entry: 0.7, sl: 0.65 }),
    order({ id: 'tl|DOGEUSD|1d|0|1|2@1795124000', pair: 'DELTA:DOGEUSD', symbol: 'DOGEUSD', side: 'long', qty: 100, placed_ts: 1795124255, sent_ts: 1795124000, fill_ts: 1795129385, exit_ts: 1795232057, entry: 0.2, sl: 0.19 })
  ];
  const dx = { id: 'acc_dx', name: 'Delta', market: 'crypto', currency: 'USD', startBalance: 50, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: now };
  const tr = (id, symbol, date, time, exitDate, exitTime, qty, entry, exit, stop, extra) => Object.assign({ id, accountId: 'acc_dx', date, time, exitDate, exitTime, symbol, direction: 'long', entry, exit, stop, qty, fees: 0.041518, leverage: 10, setup: '', rules: [false, false, false, false, false], notes: '', updatedAt: now }, extra || {});
  const seeded = JSON.parse(JSON.stringify(seed));
  seeded.accounts.push(dx);
  seeded.trades = seeded.trades.concat([
    tr('avax', 'AVAXUSD', '2026-11-18', '21:32', '2026-11-19', '20:23', 5, 6.968, 7.106, 6.9580275, { stopSrc: 'alert' }), // alert stop, 0.14% under entry
    tr('ena', 'ENAUSD', '2026-11-20', '04:30', '2026-11-21', '09:01', 85, 0.10519, 0.0932, 0), // no stop
    tr('sui', 'SUIUSD', '2026-11-20', '04:30', '2026-11-21', '09:01', 10, 0.7, 0.72, 0.68), // a stop typed by hand
    tr('doge', 'DOGEUSD', '2026-11-20', '04:30', '2026-11-21', '09:01', 100, 0.2, 0.21, 0, { by: 'manual' }) // set to Manual
  ]);
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' });
  await ctx.route(url => !url.href.startsWith(base), r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  const read = () => page.evaluate(() => Object.fromEntries(state.trades.filter(t => ['avax', 'ena', 'sui', 'doge'].includes(t.id)).map(t => [t.id, { stop: t.stop, src: t.stopSrc || '', r: derive(t).r, by: tradeBy(t) }])));
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.evaluate(file => { botOrdersTake(file); renderAll(); }, JSON.stringify({ version: 1, orders: Object.fromEntries(orders.map(o => [o.id, o])) }));
    const g = await read();
    // By hand: AVAX (7.106 - 6.968) x 5 - 0.041518 = 0.648482 on (6.968 - 6.778) x 5 = 0.95 -> +0.6826R.
    check(g.avax.stop === 6.778 && g.avax.src === 'bot' && Math.abs(g.avax.r - 0.648482 / 0.95) < 1e-9, 'AVAX: the bot\'s stop, +0.68R: ' + JSON.stringify(g.avax));
    // ENA (0.0932 - 0.10519) x 85 - 0.041518 = -1.060668 on (0.10519 - 0.09329) x 85 = 1.0115 -> -1.0486R.
    check(g.ena.stop === 0.09329 && g.ena.src === 'bot' && Math.abs(g.ena.r - (-1.060668 / 1.0115)) < 1e-6, 'ENA: gets an R from the bot\'s stop: ' + JSON.stringify(g.ena));
    check(g.sui.stop === 0.68 && g.sui.src === '' && g.sui.by === 'auto', 'a typed stop is kept: ' + JSON.stringify(g.sui));
    check(g.doge.stop === 0 && g.doge.r === null && g.doge.by === 'manual', 'a trade set to Manual is left alone: ' + JSON.stringify(g.doge));
    // Kept through a reload (the sanitizer keeps the source), and the inspector says where the stop came from.
    await page.reload({ waitUntil: 'load' });
    const g2 = await read();
    check(g2.avax.src === 'bot' && g2.avax.stop === 6.778, 'kept after a reload: ' + JSON.stringify(g2.avax));
    const insp = await page.evaluate(() => { openInspector(state.trades.find(t => t.id === 'avax')); return document.getElementById('inspR').innerText; });
    check(/\+0\.68R/.test(insp) && /stop the bot placed/.test(insp), 'inspector: ' + insp);
  } catch (e) { errs.push('threw: ' + e.message); }
  await ctx.close();
  if (errs.length) failures.push('Bot stops:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Bot stops: Auto trades take the stop the bot placed (AVAX +13R -> +0.68R), typed stops and Manual kept');
}

// Phone alerts (v.208): the Delta and CoinDCX imports read `push` from journal.json
// and send to a fake ntfy once they saved; the Settings card makes the topic, sends a
// test straight to ntfy and syncs the picks; what the imports remember (`pushSent`)
// rides through the journal's sync untouched.
async function pushRun(seed) {
  const REPO = 'victus/sync', TOPIC = 'victus-abcdefghij0123456789';
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  const ntfy = { posts: [], status: 200 };
  const dx = { fills: [], txs: [], refuse: false };
  const cdx = { inr: [], wallet: '5000', refuse: false };
  const gh = { files: {}, puts: [] };
  const CV = { BTCUSD: 0.001, ETHUSD: 0.01, SOLUSD: 1 };
  const fill = (id, sym, side, size, price, at, order) => ({ id, product_symbol: sym, side, size, price: String(price), commission: '0.05', created_at: at, order_id: order });
  const dtx = (id, type, amount, at) => ({ uuid: 'aa00bb11-' + id, transaction_type: type, amount: String(amount), balance: '0', asset_symbol: 'USD', created_at: at, meta_data: {} });
  let txn = 0;
  const ctx_ = (pair, stage, amount, fee, at) => ({ id: 'tx' + (++txn), pair, stage, amount, fee_amount: fee, margin_currency_short_name: 'INR', position_id: 'pos-' + pair, created_at: Date.parse(at) });
  function delta(u) {
    const p = u.pathname.replace(/^\/dx/, '');
    if (p === '/v2/products') return [200, { result: Object.keys(CV).map(k => ({ symbol: k, contract_value: String(CV[k]) })) }];
    if (dx.refuse) return [401, { success: false, error: { code: 'ip_not_whitelisted_for_api_key', context: { client_ip: '198.51.100.4' } } }];
    if (p === '/v2/wallet/balances') return [200, { meta: { net_equity: '150.5' }, result: [] }];
    if (p === '/v2/fills') {
      const start = Number(u.searchParams.get('start_time') || 0);
      return [200, { result: dx.fills.filter(f => Date.parse(f.created_at) * 1000 >= start).sort((a, b) => a.created_at < b.created_at ? 1 : -1), meta: { after: null } }];
    }
    if (p === '/v2/wallet/transactions') return [200, { result: dx.txs.slice().sort((a, b) => a.created_at < b.created_at ? 1 : -1), meta: { after: null } }];
    return [404, {}];
  }
  function coindcx(u, method, body) {
    const p = u.pathname.replace(/^\/cdx/, '');
    if (cdx.refuse) return [401, { code: 401, message: 'Invalid credentials', status: 'error' }];
    let b = {}; try { b = JSON.parse(body); } catch (e) {}
    if (p === '/exchange/v1/derivatives/futures/wallets') return [200, [{ currency_short_name: 'INR', balance: cdx.wallet, locked_balance: '0', cross_order_margin: '0', cross_user_margin: '0' }]];
    if (p === '/exchange/v1/derivatives/futures/trades') return [200, []];
    if (p === '/exchange/v1/derivatives/futures/positions/transactions') return [200, b.page === '1' && b.margin_currency_short_name && b.margin_currency_short_name[0] === 'INR' ? cdx.inr : []];
    return [404, { message: 'Not found' }];
  }
  function github(method, url, headers, body) {
    const u = new URL(url), m = u.pathname.match(/^(?:\/gh)?\/repos\/([^/]+\/[^/]+)\/contents\/journal\.json$/);
    if (!m || headers.authorization !== 'Bearer gh-token') return [404, { message: 'Not Found' }];
    const f = gh.files[m[1]];
    if (method === 'GET') return f ? [200, { sha: f.sha, size: f.text.length, encoding: 'base64', content: Buffer.from(f.text).toString('base64') }] : [404, { message: 'Not Found' }];
    if (method === 'PUT') {
      const p = JSON.parse(body || '{}');
      if (f ? p.sha !== f.sha : !!p.sha) return [409, { message: 'conflict' }];
      const text = Buffer.from(String(p.content || ''), 'base64').toString('utf8'), sha = crypto.createHash('sha1').update(text).digest('hex');
      gh.files[m[1]] = { text, sha }; gh.puts.push(p.message);
      return [f ? 200 : 201, { content: { sha } }];
    }
    return [405, {}];
  }
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      let out;
      if (u.pathname === '/ip') out = [200, '203.0.113.9'];
      else if (u.pathname.startsWith('/ntfy')) { let j = null; try { j = JSON.parse(body); } catch (e) {} ntfy.posts.push({ path: u.pathname, method: req.method, type: req.headers['content-type'], j }); out = [ntfy.status, { id: 'x' }]; }
      else if (u.pathname.startsWith('/dx/')) out = delta(u);
      else if (u.pathname.startsWith('/cdx/')) out = coindcx(u, req.method, body);
      else out = github(req.method, 'http://x' + req.url, req.headers, body);
      res.writeHead(out[0], { 'Content-Type': 'application/json' });
      res.end(typeof out[1] === 'string' ? out[1] : JSON.stringify(out[1]));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const fb = 'http://127.0.0.1:' + fake.address().port;
  const run = (tool, extra = {}) => new Promise(resolve => {
    const before = gh.puts.length, sent = ntfy.posts.length;
    execFile(process.execPath, [path.join(ROOT, 'tools', tool)], {
      env: Object.assign({ PATH: process.env.PATH, TZ: 'UTC', DELTA_API_KEY: 'k', DELTA_API_SECRET: 's', COINDCX_API_KEY: 'k', COINDCX_API_SECRET: 's', GITHUB_TOKEN: 'gh-token', GITHUB_REPOSITORY: REPO,
        GITHUB_API_URL: fb + '/gh', DELTA_BASE: fb + '/dx', COINDCX_BASE: fb + '/cdx', IP_URL: fb + '/ip', NTFY_URL: fb + '/ntfy' }, extra),
      timeout: 60000
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: (stdout + stderr).trim(), puts: gh.puts.slice(before), sent: ntfy.posts.slice(sent).map(x => x.j) }));
  });
  const stored = () => JSON.parse(gh.files[REPO].text);
  const edit = fn => { const j = stored(); fn(j); const t = JSON.stringify(j); gh.files[REPO] = { text: t, sha: crypto.createHash('sha1').update(t).digest('hex') }; };
  const titles = r => JSON.stringify(r.sent.map(x => x && x.title));

  // ---- the imports ----
  gh.files[REPO] = (() => { const t = JSON.stringify({ version: 1, savedAt: '2026-11-22T10:00:00.000Z', accounts: [{ id: 'acc_dx', name: 'Delta', market: 'crypto', currency: 'USD', startBalance: 100, startAt: '2026-10-01T00:00:00.000Z' }], trades: [], tombstones: {}, push: { topic: TOPIC, on: true, trades: true, money: true, problems: true, updatedAt: '2026-11-22T10:00:00.000Z' } }); return { text: t, sha: crypto.createHash('sha1').update(t).digest('hex') }; })();
  try {
    // Delta, first run: the whole history is no news.
    dx.fills = [fill(1, 'BTCUSD', 'buy', 10, 60000, '2026-11-01T04:00:00Z', 'o1'), fill(2, 'BTCUSD', 'sell', 10, 61000, '2026-11-01T06:00:00Z', 'o2')];
    dx.txs = [dtx(1, 'deposit', 20, '2026-10-05T10:00:00Z')];
    let r = await run('delta-import.mjs');
    check(r.code === 0 && r.puts.length === 1 && !r.sent.length && stored().pushSent === undefined, 'delta first run sent alerts: ' + JSON.stringify(r));
    // Two trades close and money comes in: one alert each, sent after the save.
    dx.fills.push(fill(3, 'ETHUSD', 'buy', 100, 2500, '2026-11-20T04:00:00Z', 'o3'), fill(4, 'ETHUSD', 'sell', 100, 2550, '2026-11-20T05:00:00Z', 'o4'),
      fill(5, 'SOLUSD', 'sell', 2, 150, '2026-11-20T06:00:00Z', 'o5'), fill(6, 'SOLUSD', 'buy', 2, 152, '2026-11-20T07:00:00Z', 'o6'));
    dx.txs.push(dtx(2, 'deposit', 50, '2026-11-20T08:00:00Z'), dtx(3, 'withdrawal', -12.5, '2026-11-21T08:00:00Z'));
    r = await run('delta-import.mjs');
    const [ta, ma] = r.sent;
    check(r.code === 0 && r.sent.length === 2 && /Delta: 2 trades closed, \+\$45\.80/.test(ta && ta.title) && /ETHUSD long \+\$49\.90/.test(ta.message) && /SOLUSD short −\$4\.10/.test(ta.message)
      && ta.topic === TOPIC && !('click' in ta) && ta.tags[0] === 'chart_with_upwards_trend', 'delta trades alert: ' + JSON.stringify(r));
    check(ma && ma.title === 'Delta: 2 deposits / withdrawals' && /Deposit \+\$50\.00 · 20 Nov/.test(ma.message) && /Withdrawal −\$12\.50 · 21 Nov/.test(ma.message) && /Money in \/ out/.test(ma.message), 'delta money alert: ' + JSON.stringify(ma));
    check(ntfy.posts.slice(-2).every(x => x.method === 'POST' && x.path === '/ntfy/' && x.type === 'application/json'), 'ntfy request: ' + JSON.stringify(ntfy.posts.slice(-2)));
    check(/phone alert sent: Delta: 2 trades closed/.test(r.out), 'run log: ' + r.out);
    // Refused: the first failing run only notes it; the second alerts once; the third is quiet; then works again.
    dx.refuse = true;
    r = await run('delta-import.mjs');
    check(r.code === 1 && !r.sent.length && JSON.stringify(r.puts) === '["Delta import failed"]', 'delta first failure: ' + JSON.stringify(r));
    r = await run('delta-import.mjs');
    check(r.code === 1 && titles(r) === '["Delta import is failing"]' && r.sent[0].priority === 4 && /198\.51\.100\.4/.test(r.sent[0].message) && stored().pushSent.delta.down === true && JSON.stringify(r.puts) === '["Delta: phone alert"]', 'delta second failure: ' + JSON.stringify(r));
    r = await run('delta-import.mjs');
    check(r.code === 1 && !r.sent.length && !r.puts.length, 'delta third failure not quiet: ' + JSON.stringify(r));
    dx.refuse = false;
    r = await run('delta-import.mjs');
    let ps = stored().pushSent;
    check(r.code === 0 && titles(r) === '["Delta import works again"]' && ps && !ps.delta && typeof ps.updatedAt === 'string', 'delta works again: ' + JSON.stringify(r) + ' ' + JSON.stringify(ps));
    // Switches: trades off sends no trade alert; ntfy down never fails the import.
    edit(j => { j.push.trades = false; });
    dx.fills.push(fill(7, 'BTCUSD', 'buy', 10, 60000, '2026-11-21T04:00:00Z', 'o7'), fill(8, 'BTCUSD', 'sell', 10, 59000, '2026-11-21T05:00:00Z', 'o8'));
    ntfy.status = 500;
    r = await run('delta-import.mjs');
    check(r.code === 0 && !r.sent.length && JSON.stringify(r.puts) === '["Delta: 1 new trade"]', 'trades off: ' + JSON.stringify(r));
    edit(j => { j.push.trades = true; });
    dx.fills.push(fill(9, 'BTCUSD', 'buy', 10, 60000, '2026-11-21T06:00:00Z', 'o9'), fill(10, 'BTCUSD', 'sell', 10, 60500, '2026-11-21T07:00:00Z', 'o10'));
    r = await run('delta-import.mjs');
    check(r.code === 0 && r.sent.length === 1 && /not sent: ntfy answered 500/.test(r.out) && /Imported 1 new trade/.test(r.out), 'ntfy down: ' + JSON.stringify(r));
    ntfy.status = 200;
    // Turned off (empty topic, as the journal leaves it): nothing sent, nothing remembered.
    edit(j => { j.push = { topic: '', on: false, trades: true, money: true, problems: true, updatedAt: '2026-11-22T11:00:00.000Z' }; });
    dx.refuse = true; await run('delta-import.mjs'); r = await run('delta-import.mjs'); dx.refuse = false;
    check(!r.sent.length && !stored().pushSent.delta, 'off still alerts: ' + JSON.stringify(r));
    r = await run('delta-import.mjs');
    check(r.code === 0 && !r.sent.length, 'off, works again still alerts: ' + JSON.stringify(r));
    edit(j => { j.push = PUSH_ON(); });

    // ---- CoinDCX ----
    cdx.inr = [ctx_('B-ETH_USDT', 'default', 0, 2, '2026-11-01T04:00:00Z'), ctx_('B-ETH_USDT', 'exit', 120, 2.5, '2026-11-01T05:00:00Z'), ctx_('B-ETH_USDT', 'funding', -1, 0, '2026-11-01T08:00:00Z')];
    r = await run('coindcx-import.mjs');
    check(r.code === 0 && !r.sent.length && stored().backtest.files[0].wallet.INR === 5000, 'cdx first run: ' + JSON.stringify(r));
    // A loss closes (entry fee, exit, funding): the wallet moves by exactly that.
    cdx.inr.push(ctx_('B-BTC_USDT', 'default', 0, 3, '2026-11-20T04:00:00Z'), ctx_('B-BTC_USDT', 'tpsl_exit', -60, 3, '2026-11-20T05:00:00Z'), ctx_('B-BTC_USDT', 'funding', -0.5, 0, '2026-11-20T08:00:00Z'));
    cdx.wallet = '4933.5';
    r = await run('coindcx-import.mjs');
    check(r.code === 0 && titles(r) === '["CoinDCX: 1 trade closed, −₹63.00"]' && r.sent[0].message === 'BTC/USDT −₹63.00' && r.sent[0].tags[0] === 'chart_with_downwards_trend' && !(stored().pushSent.cdx), 'cdx trade alert: ' + JSON.stringify(r) + ' ' + JSON.stringify(stored().pushSent));
    // Money in with no transaction: waits one run, then alerts once and starts again.
    cdx.wallet = '5933.5';
    r = await run('coindcx-import.mjs');
    ps = stored().pushSent.cdx;
    check(!r.sent.length && ps && ps.carry.INR === 1000 && ps.wait.INR === 1, 'cdx deposit first look: ' + JSON.stringify(r) + ' ' + JSON.stringify(ps));
    r = await run('coindcx-import.mjs');
    check(titles(r) === '["CoinDCX: wallet ₹1,000.00 more than trades explain"]' && /Money in \/ out/.test(r.sent[0].message) && !stored().pushSent.cdx && JSON.stringify(r.puts) === '["CoinDCX: phone alert"]', 'cdx deposit alert: ' + JSON.stringify(r) + ' ' + JSON.stringify(stored().pushSent));
    r = await run('coindcx-import.mjs');
    check(!r.sent.length && !r.puts.length, 'cdx quiet run: ' + JSON.stringify(r));
    // A trade's transaction listed a run after the wallet moved: no money alert, just the trade.
    cdx.wallet = '5853.5';
    r = await run('coindcx-import.mjs');
    check(!r.sent.length && stored().pushSent.cdx.carry.INR === -80, 'cdx late transaction, first run: ' + JSON.stringify(r));
    cdx.inr.push(ctx_('B-SOL_USDT', 'exit', -78, 2, '2026-11-21T05:00:00Z'));
    r = await run('coindcx-import.mjs');
    check(titles(r) === '["CoinDCX: 1 trade closed, −₹80.00"]' && !stored().pushSent.cdx, 'cdx late transaction evened out: ' + JSON.stringify(r) + ' ' + JSON.stringify(stored().pushSent));
    // Refused twice in a row: one alert; works again: one more.
    cdx.refuse = true;
    r = await run('coindcx-import.mjs');
    check(r.code === 1 && !r.sent.length, 'cdx first failure: ' + JSON.stringify(r));
    r = await run('coindcx-import.mjs');
    check(titles(r) === '["CoinDCX import is failing"]' && /401/.test(r.sent[0].message), 'cdx second failure: ' + JSON.stringify(r));
    cdx.refuse = false;
    r = await run('coindcx-import.mjs');
    check(titles(r) === '["CoinDCX import works again"]' && stored().pushSent.delta === undefined && !stored().pushSent.cdx, 'cdx works again: ' + JSON.stringify(r));
    // Both imports kept the other's part and the journal's own fields.
    check(stored().push.topic === TOPIC && stored().accounts.length === 1, 'fields lost: ' + gh.files[REPO].text.slice(0, 300));
  } catch (e) { errs.push('imports threw: ' + e.message); }
  function PUSH_ON() { return { topic: TOPIC, on: true, trades: true, money: true, problems: true, updatedAt: '2026-11-22T12:00:00.000Z' }; }

  // ---- the Settings card ----
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata' });
  const tests = [];
  await ctx.route(url => !url.href.startsWith(base) && !url.href.startsWith('https://api.github.com/') && !url.href.startsWith('https://ntfy.sh/'), r => r.abort());
  await ctx.route(url => url.href.startsWith('https://ntfy.sh/'), async route => { const req = route.request(); tests.push({ method: req.method(), url: req.url(), j: JSON.parse(req.postData() || 'null') }); return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' }); });
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request(), u = req.url();
    if (/\/actions\//.test(u)) return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' });
    const [status, d] = github(req.method(), u, await req.allHeaders(), req.postData() || '');
    return route.fulfill({ status, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }, body: JSON.stringify(d) });
  });
  const REPO2 = 'victus/sync2';
  const seeded = Object.assign({}, seed, { sync: { token: 'gh-token', repo: REPO2, branch: 'main', auto: false, lastAt: '', lastSha: '' } });
  await ctx.addInitScript(s => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('tapeAndTarget.v2', s); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(seeded));
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push('page error: ' + e.message));
  page.on('dialog', d => d.accept());
  const remote = () => JSON.parse(gh.files[REPO2].text);
  const card = () => page.evaluate(() => { openSettings('connect'); renderDataView(); const b = document.getElementById('pushBox'); return { badge: document.getElementById('pushBadge').innerText, text: b.innerText, wide: b.scrollWidth > b.clientWidth + 1, topic: (document.getElementById('pushTopic') || {}).innerText || '', status: document.getElementById('pushStatus').innerText }; });
  const settle = async () => { for (let i = 0; i < 40; i++) { if (await page.evaluate(() => !syncBusy)) break; await page.waitForTimeout(100); } await page.waitForTimeout(200); };
  try {
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.evaluate(() => syncNow({ quiet: true }));
    let c = await card();
    check(c.badge === 'Off' && /Turn on/.test(c.text) && !/Connect GitHub sync first/.test(c.text), 'card off: ' + JSON.stringify(c));
    await page.click('#pushOnBtn');
    await settle();
    c = await card();
    const r1 = remote().push;
    check(c.badge === 'On' && /^victus-[a-z0-9]{18}$/.test(c.topic) && /Install ntfy/.test(c.text) && /New trades/.test(c.text) && !c.wide, 'card on: ' + JSON.stringify(c));
    check(r1 && r1.topic === c.topic && r1.on === true && r1.trades && r1.money && r1.problems && typeof r1.updatedAt === 'string', 'synced picks: ' + JSON.stringify(r1));
    // Each switch syncs at once (auto sync is off here: the server reads the file).
    await page.click('input[data-push="money"]');
    await settle();
    check(remote().push.money === false && remote().push.trades === true, 'money switch not synced: ' + JSON.stringify(remote().push));
    // Send test goes straight to ntfy from the device.
    await page.click('#pushTestBtn');
    await page.waitForTimeout(300);
    c = await card();
    check(tests.length === 1 && tests[0].method === 'POST' && tests[0].url === 'https://ntfy.sh/' && tests[0].j.topic === c.topic && /Test alert/.test(tests[0].j.message) && /Test sent/.test(c.status), 'send test: ' + JSON.stringify(tests) + ' ' + c.status);
  } catch (e) { errs.push('card threw: ' + e.message); }
  try {
    // What the server's imports remember comes in and goes back out untouched.
    const t = JSON.parse(gh.files[REPO2].text); t.pushSent = { cdx: { carry: { INR: -12.5 } }, updatedAt: '2099-01-01T00:00:00.000Z' };
    const tt = JSON.stringify(t); gh.files[REPO2] = { text: tt, sha: crypto.createHash('sha1').update(tt).digest('hex') };
    await page.evaluate(() => syncNow({ quiet: true }));
    await settle();
    const local = await page.evaluate(() => JSON.stringify(state.pushSent));
    check(local === JSON.stringify(t.pushSent) && JSON.stringify(remote().pushSent) === JSON.stringify(t.pushSent), 'pushSent not carried: ' + local);
    // New topic, then off: an older copy from another device can't turn it back on.
    const before = (await card()).topic;
    await page.evaluate(() => pushNewTopic());
    await settle();
    let c = await card();
    check(c.topic && c.topic !== before && remote().push.topic === c.topic, 'new topic: ' + JSON.stringify(c));
    await page.evaluate(() => pushTurnOff());
    await settle();
    c = await card();
    check(c.badge === 'Off' && remote().push.topic === '' && remote().push.on === false, 'turn off: ' + JSON.stringify(remote().push));
    const t2 = remote(); t2.push = { topic: TOPIC, on: true, trades: true, money: true, problems: true, updatedAt: '2026-01-01T00:00:00.000Z' };
    const tt2 = JSON.stringify(t2); gh.files[REPO2] = { text: tt2, sha: crypto.createHash('sha1').update(tt2).digest('hex') };
    await page.evaluate(() => syncNow({ quiet: true }));
    await settle();
    check((await card()).badge === 'Off' && remote().push.topic === '', 'older copy turned it back on: ' + JSON.stringify(remote().push));
    // A bad topic in the file (typed by hand) is not used; without sync the card says so.
    const bad = await page.evaluate(() => [cleanPush({ topic: 'short' }).topic, cleanPush({ topic: 'x'.repeat(20) + '<b>' }).topic, cleanPush('junk'), cleanPushSent({ a: 1 })]);
    check(JSON.stringify(bad) === '["","",null,null]', 'bad push records kept: ' + JSON.stringify(bad));
    await page.evaluate(() => { state.sync.token = ''; renderDataView(); });
    c = await card();
    check(/Connect GitHub sync first/.test(c.text), 'no-sync warning: ' + JSON.stringify(c));
  } catch (e) { errs.push('card threw: ' + e.message); }
  await ctx.close();
  fake.close();
  if (errs.length) failures.push('Phone alerts:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Phone alerts: imports push closed trades / money moves / outages to ntfy once saved (2-run rule, carry), Settings card topic, switches, test, sync');
}

// Fixes from an outside (Gemini) check, 2026-12-06: an empty journal's Dashboard and Analysis say "no trades"
// instead of a 0.00 profit factor and blank charts, the theme button is a drawn icon, and a short last row of
// number cards fills its row.
async function auditFixRun(seed) {
  const errs = [];
  const check = (ok, what) => { if (!ok) errs.push(what); };
  for (const [name, vp, cols] of [['desktop', { width: 1366, height: 900 }, 4], ['wide', { width: 1600, height: 900 }, 8], ['phone', { width: 390, height: 844 }, 2]]) {
    const ctx = await browser.newContext({ viewport: vp, timezoneId: 'Asia/Kolkata' });
    await ctx.route(url => !url.href.startsWith(base), r => r.abort());
    const page = await ctx.newPage();
    page.on('pageerror', e => errs.push(name + ' page error: ' + (e.stack || e.message)));
    try {
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(200);
      // Empty journal: Profit factor has nothing to divide.
      const pf = await page.evaluate(() => { const c = [...document.getElementById('kpiRibbon').children].find(x => /^profit factor/i.test(x.innerText.trim())); return c ? c.innerText.replace(/\s+/g, ' ').trim() : ''; });
      check(/^Profit factor — no trades yet/i.test(pf) && !/losses outweigh/.test(pf), name + ': empty profit factor: ' + pf);
      // Only break-even trades: still no verdict. One loss: 0.00, losses outweigh.
      const pf2 = await page.evaluate(() => { const s = { n: 2, wins: 0, losses: 0, pf: 0, net: 0, winRate: 0, rCount: 0, expectancy: 0 }; renderKPIRibbon(s, [], 'USD'); const a = [...document.getElementById('kpiRibbon').children].find(x => /^profit factor/i.test(x.innerText.trim())).innerText.replace(/\s+/g, ' ').trim();
        Object.assign(s, { n: 1, losses: 1, net: -5 }); renderKPIRibbon(s, [], 'USD'); const b = [...document.getElementById('kpiRibbon').children].find(x => /^profit factor/i.test(x.innerText.trim())).innerText.replace(/\s+/g, ' ').trim(); renderAll(); return [a, b]; });
      check(/— no wins or losses yet/i.test(pf2[0]) && /0\.00 losses outweigh/i.test(pf2[1]), name + ': profit factor with break-evens / a loss: ' + JSON.stringify(pf2));
      // The theme button: a drawn sun in dark, a drawn moon in light, dark ink on the light header.
      const th = () => page.evaluate(() => { const b = document.getElementById('themeBtn'), svg = b.querySelector('svg'); return { icon: b.dataset.icon, svg: !!svg, w: svg ? svg.getBoundingClientRect().width : 0, ink: getComputedStyle(b).color, label: b.getAttribute('aria-label'), text: b.innerText.trim() }; });
      let t = await th();
      check(t.icon === 'sun' && t.svg && t.w >= 12 && t.text === '', name + ': dark theme button: ' + JSON.stringify(t));
      await page.click('#themeBtn');
      t = await th();
      check(t.icon === 'moon' && t.svg && t.label === 'Switch to dark' && /^rgb\((\d+), (\d+), (\d+)\)$/.test(t.ink) && t.ink.match(/\d+/g).slice(0, 3).every(n => +n < 80), name + ': light theme button: ' + JSON.stringify(t));
      await page.click('#themeBtn');
      // Analysis with no trades: the report's chart, pairs and days say so.
      await page.evaluate(() => { state.ui.anSec = 'report'; save(); switchTab('analysis'); });
      await page.waitForTimeout(100);
      const an = await page.evaluate(() => { const n = document.getElementById('btEquityNone'); return { none: !!n && !n.classList.contains('hidden') && n.getClientRects().length > 0, text: n ? n.innerText : '', pairs: document.getElementById('btPairs').innerText.trim(), days: document.getElementById('btDays').innerText.trim() }; });
      check(an.none && /No closed trades here/.test(an.text) && an.pairs === 'No closed trades here.' && an.days === 'No closed trades here.', name + ': empty Analysis report: ' + JSON.stringify(an));
      // With trades the note goes and the chart draws (no Chart.js here: only the note is checked).
      await page.evaluate(s => { const p = JSON.parse(s); state.trades = p.trades; state.accounts = p.accounts; state.ui.account = 'all'; state.ui.anPeriod = 'all'; save(); renderAll(); switchTab('analysis'); }, JSON.stringify(seed));
      await page.waitForTimeout(100);
      const an2 = await page.evaluate(() => ({ hidden: document.getElementById('btEquityNone').classList.contains('hidden'), pairs: document.getElementById('btPairs').innerText }));
      check(an2.hidden && !/No closed trades/.test(an2.pairs), name + ': Analysis report with trades still says none: ' + JSON.stringify(an2));
      // A number row of 10 / 11 / 3 cards: the last row's cards share its width (no hole), full rows untouched.
      const fill = await page.evaluate(() => {
        const out = {};
        for (const n of [8, 10, 11, 3]) {
          const row = document.createElement('div');
          row.className = 'statrow grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8';
          for (let i = 0; i < n; i++) { const c = document.createElement('div'); c.innerHTML = '<span>Card ' + i + '</span><div class="mono-num">1.00R</div>'; row.appendChild(c); }
          const note = document.createElement('details'); note.className = 'col-span-full'; note.innerHTML = '<summary>note</summary>'; row.appendChild(note);
          document.getElementById('view-analysis').appendChild(row);
          fitStatRow(row);
          const kids = [...row.children].filter(k => k.tagName !== 'DETAILS'), cols = getComputedStyle(row).gridTemplateColumns.split(' ').length;
          const lastTop = kids[kids.length - 1].getBoundingClientRect().top, lastRow = kids.filter(k => Math.abs(k.getBoundingClientRect().top - lastTop) < 2);
          out[n] = { cols, spans: kids.map(k => k.style.gridColumn || ''), lastW: Math.round(lastRow.reduce((a, k) => a + k.getBoundingClientRect().width, 0)), rowW: Math.round(row.clientWidth), noteSpan: note.style.gridColumn || '' };
          row.remove();
        }
        return out;
      });
      const want = { 2: { 8: [], 10: [], 11: ['span 2'], 3: ['span 2'] }, 4: { 8: [], 10: ['span 2', 'span 2'], 11: ['', '', 'span 2'], 3: ['', '', 'span 2'] }, 8: { 8: [], 10: ['span 4', 'span 4'], 11: ['span 2', 'span 3', 'span 3'], 3: ['span 2', 'span 3', 'span 3'] } }[cols];
      for (const n of [8, 10, 11, 3]) {
        const f = fill[n], tail = want[n].length ? f.spans.slice(-want[n].length) : [];
        check(f.cols === cols && JSON.stringify(tail) === JSON.stringify(want[n]) && f.spans.slice(0, f.spans.length - want[n].length).every(x => x === '') && f.noteSpan === '', name + ': ' + n + ' cards in ' + cols + ' columns: ' + JSON.stringify(f));
        // The last row reaches the row's right edge (1px lines between cards).
        check(f.rowW - f.lastW <= cols + 2, name + ': ' + n + ' cards: last row ' + f.lastW + 'px of ' + f.rowW + 'px');
      }
      // Money in / out wording.
      const wd = await page.evaluate(() => document.body.innerHTML.includes("Both date the balance") ? 'old' : 'new');
      check(wd === 'new', name + ': Money in / out wording still old');
    } catch (e) { errs.push(name + ' threw: ' + e.message); }
    await ctx.close();
  }
  if (errs.length) failures.push('Outside-check fixes:\n     ' + errs.join('\n     '));
  console.log((errs.length ? 'FAIL ' : 'ok   ') + 'Outside-check fixes: empty profit factor, drawn theme icon, empty Analysis charts, short last card row fills, legend once');
}

for (const [name, vp] of [['desktop', { width: 1366, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
  await run(name + ', empty journal', vp, null);
  await run(name + ', sample journal', vp, data);
}
await run('desktop, storage nearly full', { width: 1366, height: 900 }, data, 4300000);
await sigStoreRun(data);
await currencyRun(data);
await backtestRun(data);
await coindcxRun(data);
await fixesRun(data);
await cdxSizeRun(data);
await reviewRun(data);
await withdrawRun(data);
await tradingDayRun(data);
await goalPlannerRun(data);
await optionsRun(data);
await goalPctRun(data);
await deltaShareRun(data);
await alertRefreshRun(data);
await zoneRebuildRun(data);
await autoKeepRun(data);
await importNowRun(data);
await deltaImportRun(data);
await fibTlRun(data);
await sigBacktestRun(data);
await worstSpanRun(data);
await sigRedesignRun(data);
await demoAccountRun(data);
await demoRealRun(data);
await demoWithdrawRun(data);
await estimatorRun(data);
await coinVenueRun(data);
await marketFilterRun(data);
await demoDeepRun(data);
await cleanupRun(data);
await behaviourRun(data);
await setupLevelRun(data);
await analysisFiltersRun(data);
await anDemoRun(data);
await statRowsRun(data);
await auditFixRun(data);
await chartsRun(data);
await alertPriceMatchRun(data);
await aiReviewRun(data);
await layoutRun(data);
await cleanRun(data);
await whatsNewRun(data);
await syncSettingsRun(data);
await keysLockRun(data);
await exitTargetRun(data);
await stopMoveRun(data);
await partialRun(data);
await earlyEntryRun(data);
await slTypeRun(data);
await slcLookbackRun();
await holdPctRun(data);
await trailRun(data);
await tgtHeadRun(data);
await sigBreakdownRun(data);
await nseCandlesRun();
await badInputRun(data);
await tgtStoreRun(data);
await parityRun();
await droppedCoinsRun(data);
await nseSinceRun(data);
await fallRun();
await multiPickRun();
await bestSettingsRun();
await autoTradeRun();
await sigLightRun(data);
await botTagRun(data);
await botSettingsRun(data);
await marketDayRun(data);
await btcMoveRun(data);
await onePerCoinRun(data);
await btcDayCountsRun(data);
await botStopRun(data);
await walletMainRun(data);
await pushRun(data);
await backupRestoreRun(data);
await iphoneRun(data);
await lockedRun();

await browser.close();
server.close();
if (failures.length) { console.log('\n' + failures.length + ' problem(s) found'); process.exit(1); }
console.log('\nAll checks passed');
