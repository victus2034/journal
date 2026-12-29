// The daily number check (lakky, 2026-12-24): looks for numbers that don't make sense in the real data and
// warns the phone before they are found by hand. The two that started it: "63 skipped" both in a month and in
// a year, and TCS / SBIN / TITAN missing from the scanner for months. Unit tests can't see those: the code did
// what it was told, the answer was just not believable. A plain script on GitHub Actions, no AI in it.
//
// Runs in the sync repo (its .github/workflows/number-check.yml). Reads only; changes no trade, alert or bot
// setting. It writes number_check.json (the last result, and what was already reported so one problem is one
// message), which the journal shows in Settings → Connections → Number check.
//
//   node tools/number-check.mjs --fetch DIR         (reads everything it needs into DIR; SYNC_DIR = clone of the sync repo)
//   node tools/number-check.mjs --data DIR [--page page.json] [--prev number_check.json] [--out number_check.json]
//        [--journal journal.json] [--send] [--at ISO]
// DIR holds the files of FILES below. --page: what tools/number-check-page.mjs read off the journal's own page.
// --at: check as of that moment (to try it on past days).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pushConfig, sendPush } from './push.mjs';
import { openClone } from './sync-clone.mjs';

const DAY = 86400, IST = 19800;
export const dayOf = ts => new Date((ts + IST) * 1000).toISOString().slice(0, 10);
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY * 1000).toISOString().slice(0, 10);
const nice = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const median = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0; };
const bare = s => String(s || '').replace(/\.NS$/, '').replace(/USD$/, '');
const some = (a, n = 6) => a.slice(0, n).join(', ') + (a.length > n ? ` and ${a.length - n} more` : '');
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

// Big companies that have been in the Nifty 50 for years. A short list on purpose, kept apart from the scanner's
// own ranking: a ranking can't be checked against itself. The index site's current lists are used as well when read.
export const BIG = ['RELIANCE', 'HDFCBANK', 'BHARTIARTL', 'TCS', 'ICICIBANK', 'SBIN', 'INFY', 'BAJFINANCE', 'HINDUNILVR', 'LT', 'ITC', 'MARUTI', 'M&M', 'KOTAKBANK', 'SUNPHARMA', 'HCLTECH', 'AXISBANK', 'ULTRACEMCO', 'NTPC', 'BAJAJFINSV',
  'TITAN', 'ONGC', 'ADANIPORTS', 'BEL', 'POWERGRID', 'WIPRO', 'COALINDIA', 'JSWSTEEL', 'TATASTEEL', 'NESTLEIND', 'ASIANPAINT', 'GRASIM', 'HINDALCO', 'EICHERMOT', 'SBILIFE', 'HDFCLIFE', 'TECHM', 'CIPLA', 'DRREDDY', 'APOLLOHOSP', 'TATACONSUM'];

// ---- reading ----
const lines = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').reduce((a, l) => { if (l.trim()) try { a.rows.push(JSON.parse(l)); } catch (e) { a.bad++; } return a; }, { rows: [], bad: 0 }) : null;
const json = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const pyList = (text, name) => { const m = new RegExp('^' + name + '\\b[^=\\n]*=\\s*\\[([\\s\\S]*?)^\\]', 'm').exec(text || ''); return m ? [...m[1].replace(/#.*$/gm, '').matchAll(/"([^"]+)"/g)].map(x => x[1]) : []; };
const pyNum = (text, name) => { const m = new RegExp('^' + name + '\\s*=\\s*(\\d+)', 'm').exec(text || ''); return m ? +m[1] : null; };
export const FILES = ['fib_trendline_alert_records.jsonl', 'fib_trendline_results.json', 'fibtl_rebuild_records.jsonl', 'fibtl_rebuild_2025_records.jsonl', 'config.py', 'nse_config.py', 'nse-candles.json', 'dcx-candles.json', 'journal.json', 'coindcx_live_state.json', 'bot_settings.json'];

export function readAll(dir, at) {
  const p = f => path.join(dir, f), now = at || Math.floor(Date.now() / 1000), text = f => fs.existsSync(p(f)) ? fs.readFileSync(p(f), 'utf8') : '';
  const live = lines(p('fib_trendline_alert_records.jsonl')), nse = text('nse_config.py'), hist = {};
  // Only the key facts of the history: day, market, timeframe, symbol (the files are 75 MB).
  let any = false;
  ['fibtl_rebuild_2025_records.jsonl', 'fibtl_rebuild_records.jsonl'].forEach((f, i) => {
    const L = lines(p(f)); if (!L) return; any = true;
    L.rows.forEach(r => { const d = dayOf(r.sent_ts); if (i === 0 && d >= '2026-06-01') return; const h = hist[r.market + '|' + r.tf] || (hist[r.market + '|' + r.tf] = { days: {}, syms: {} }); h.days[d] = (h.days[d] || 0) + 1; h.syms[bare(r.symbol)] = 1; });
  });
  const csv = f => { const L = text(f).split('\n'); return /Symbol/.test(L[0]) ? L.slice(1).map(l => l.split(',')[2]).filter(Boolean).map(s => s.trim()) : null; };
  const ses = json(p('nse_sessions.json'));
  return {
    now, today: dayOf(now), badLines: live ? live.bad : 0, alerts: live ? live.rows.filter(r => r && r.sent_ts <= now) : null, results: json(p('fib_trendline_results.json')), hist: any ? hist : null,
    coins: pyList(text('config.py'), 'CRYPTO_WATCHLIST').map(bare), rank: pyList(nse, 'NSE_MARKET_CAP_RANK').map(bare), rankFrom: pyNum(nse, 'NSE_RANK_START'), rankTo: pyNum(nse, 'NSE_RANK_END'),
    nifty100: csv('nifty100.csv'), sessions: Array.isArray(ses) ? ses : null, nseCandles: json(p('nse-candles.json')), dcxCandles: json(p('dcx-candles.json')),
    journal: json(p('journal.json')), bot: json(p('coindcx_live_state.json')), botSet: json(p('bot_settings.json'))
  };
}

// ---- getting the files (GitHub Actions) ----
// The scanner's are public; the sync repo's own come with its token. One that can't be read is left out and said so:
// the checks that need it then read "nothing to read".
async function fetchAll(dir, env = process.env) {
  fs.mkdirSync(dir, { recursive: true });
  const VAS = 'https://raw.githubusercontent.com/victus2034/victus-indicator-strategy/', sync = openClone(env.SYNC_DIR, env.GITHUB_REPOSITORY);
  const ua = { headers: { 'User-Agent': 'Mozilla/5.0' } };
  const state = f => [f, VAS + 'scanner-runtime-state/' + f];
  const want = [...['fib_trendline_alert_records.jsonl', 'fib_trendline_results.json', 'fibtl_rebuild_records.jsonl', 'fibtl_rebuild_2025_records.jsonl'].map(state),
    ['config.py', VAS + 'main/config.py'], ['nse_config.py', VAS + 'main/nse_config.py'],
    ['nifty100.csv', 'https://www.niftyindices.com/IndexConstituent/ind_nifty100list.csv', ua]];
  [['nse-candles.json', 'nse-candles', 'index.json'], ['dcx-candles.json', 'dcx-candles', 'index.json'], ...['journal.json', 'coindcx_live_state.json', 'bot_settings.json', 'number_check.json'].map(f => [f, 'main', f])].forEach(([f, branch, from]) => {
    const b = sync.read(branch, from); if (b) fs.writeFileSync(path.join(dir, f), b); else console.log('could not read ' + f);
  });
  const get = async (url, opt) => { for (let i = 0; ; i++) { try { const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(90000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return Buffer.from(await r.arrayBuffer()); } catch (e) { if (i >= 2) throw e; await new Promise(r => setTimeout(r, 3000 * (i + 1))); } } };
  await Promise.all(want.map(async ([f, url, opt]) => { try { fs.writeFileSync(path.join(dir, f), await get(url, opt)); } catch (e) { console.log(`could not read ${f}: ${e.message}`); } }));
  // The days the Indian market was open, from the Nifty's own daily candles.
  try {
    const j = JSON.parse(await get('https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=2y&interval=1d', ua)), t = j.chart.result[0].timestamp;
    fs.writeFileSync(path.join(dir, 'nse_sessions.json'), JSON.stringify([...new Set(t.map(dayOf))]));
  } catch (e) { console.log('could not read the Indian market days: ' + e.message); }
}

// ---- the checks ----
// Each returns null when it has nothing to check (its file could not be read), else { bad: [what is wrong, in
// words], n: how many things it looked at, sig: what makes this the same problem as yesterday (default: bad) }.
const need = (...x) => x.every(v => v != null && (!Array.isArray(v) || v.length));
const ftl = r => r.kind === 'fib' || r.kind === 'trendline';
const yday = c => addDays(c.today, -1);

export const CHECKS = [
  { id: 'big-stocks', group: 'Scanner', title: 'Big Indian stocks are scanned', run(c) {
    if (!need(c.rank, c.rankTo)) return null;
    const seen = new Set(c.rank.slice(c.rankFrom || 0, c.rankTo)), want = [...new Set(BIG.concat(c.nifty100 || []))].filter(s => !/^DUMMY/.test(s)), miss = want.filter(s => !seen.has(s));
    return { n: want.length, sig: miss.slice().sort().join(), bad: miss.length ? [`${plural(miss.length, 'big Indian stock is', 'big Indian stocks are')} not scanned: ${some(miss)}`] : [] };
  } },
  { id: 'big-history', group: 'Scanner', title: 'Big Indian stocks have alerts in the history', run(c) {
    if (!need(c.hist) || !c.hist['nse|1d']) return null;
    const syms = {}; Object.keys(c.hist).filter(k => k.startsWith('nse|')).forEach(k => Object.assign(syms, c.hist[k].syms));
    const miss = BIG.filter(s => !syms[s]);
    return { n: BIG.length, sig: miss.join(), bad: miss.length ? [`${plural(miss.length, 'big Indian stock has', 'big Indian stocks have')} no alert in the whole history: ${some(miss)}`] : [] };
  } },
  { id: 'silent', group: 'Scanner', title: 'Every coin still sends alerts', run(c, prev) {
    if (!need(c.alerts, c.coins)) return null;
    // The longest quiet spell of a coin since June was 17 days. A coin added lately gets its 3 weeks first.
    const last = {}; c.alerts.forEach(r => { if (r.market === 'crypto') last[bare(r.symbol)] = Math.max(last[bare(r.symbol)] || 0, r.sent_ts); });
    const miss = c.coins.filter(s => c.now - (last[s] || 0) > 21 * DAY && !(prev && prev.coins && !(c.now - prev.coins[s] > 21 * DAY)));
    return { n: c.coins.length, sig: miss.join(), bad: miss.length ? [`no alert for 3 weeks from ${some(miss)}`] : [] };
  } },
  { id: 'alert-count', group: 'Scanner', title: "Yesterday's number of alerts is normal", run(c) {
    if (!need(c.alerts)) return null;
    const by = {}, d = yday(c), bad = [], sig = []; let n = 0;
    c.alerts.filter(ftl).forEach(r => { const k = r.market + '|' + dayOf(r.sent_ts); by[k] = (by[k] || 0) + 1; });
    [['crypto', 'Crypto', x => true], ['nse', 'Indian', x => c.sessions ? c.sessions.includes(x) : null]].forEach(([m, name, open]) => {
      if (m === 'nse' && !c.sessions) return;   // no list of market days: a holiday would read as a fault
      if (!open(d)) return;
      const past = []; for (let i = 1; past.length < 20 && i < 45; i++) { const x = addDays(d, -i); if (open(x)) past.push(by[m + '|' + x] || 0); }
      const mid = median(past), have = by[m + '|' + d] || 0; if (mid < 5) return;
      n++;
      if (have < mid * 0.2 || have > mid * 4) { bad.push(`${name}: ${plural(have, 'alert')} on ${nice(d)}, normally about ${Math.round(mid)} a day`); sig.push(m + d); }
    });
    return n ? { n, sig: sig.join(), bad } : null;
  } },
  { id: 'plans', group: 'Scanner', title: 'Entry and stop of each alert are possible', run(c) {
    if (!need(c.alerts)) return null;
    const L = c.alerts.filter(r => c.now - r.sent_ts < 7 * DAY), odd = L.filter(r => {
      const p = r.plan || {}, e = +p.entry, s = +p.sl;
      return !(e > 0) || !(s > 0) || (p.side === 'long' ? s >= e : p.side === 'short' ? s <= e : true) || Math.abs(s / e - 1) > 1 || (r.price > 0 && Math.abs(r.price / e - 1) > 0.15);
    }), ids = {}; let dup = 0; L.forEach(r => { if (ids[r.id]) dup++; ids[r.id] = 1; });
    const bad = [];
    if (odd.length) bad.push(`${plural(odd.length, 'alert')} with an impossible entry or stop: ${some([...new Set(odd.map(r => bare(r.symbol) + ' ' + r.tf))])}`);
    if (dup) bad.push(`${plural(dup, 'alert is', 'alerts are')} on file twice`);
    if (c.badLines) bad.push(`${plural(c.badLines, 'alert line')} can't be read`);
    return { n: L.length, sig: [...new Set(odd.map(r => r.symbol + r.tf))].concat(dup ? 'dup' : [], c.badLines ? 'lines' : []).join(), bad };
  } },
  // FET, ICP, CRV ... were graded by nobody for two weeks (found 20 Dec): no result at all while others get theirs.
  { id: 'graded', group: 'Scanner', title: 'Every coin and stock gets its results', run(c) {
    if (!need(c.alerts, c.results)) return null;
    const by = {}; c.alerts.forEach(r => { const age = c.now - r.sent_ts; if (ftl(r) && age > 8 * DAY && age < 40 * DAY && (r.tf === '4h' || r.tf === '1d')) { const b = by[bare(r.symbol)] || (by[bare(r.symbol)] = [0, 0]); b[0]++; if (c.results[r.id]) b[1]++; } });
    const L = Object.keys(by).filter(s => by[s][0] >= 3), miss = L.filter(s => !by[s][1]);
    return { n: L.length, sig: miss.sort().join(), bad: miss.length ? [`no result for any alert older than 8 days from ${some(miss)}`] : [] };
  } },
  { id: 'history-holes', group: 'Backtest', title: 'No missing days in the alert history', run(c) {
    if (!need(c.hist)) return null;
    const holes = []; let n = 0;
    Object.keys(c.hist).filter(k => /\|(4h|1d)$/.test(k)).sort().forEach(k => {
      const by = c.hist[k].days, days = Object.keys(by).sort(); if (days.length < 60) return;
      const nse = k.startsWith('nse'), all = [];
      for (let d = days[0]; d <= days[days.length - 1]; d = addDays(d, 1)) if (!nse || (weekday(d) % 6 && (by[d] || !c.sessions || d < c.sessions[0] || c.sessions.includes(d)))) all.push(d);
      const low = d => { const i = all.indexOf(d), near = all.slice(Math.max(0, i - 10), i).concat(all.slice(i + 1, i + 11)), m = median(near.map(x => by[x] || 0)); return m >= 10 && (by[d] || 0) < m * 0.1; };
      const L = all.filter(low); n += all.length;
      // one quiet day alone is a holiday or luck; two or more in a row is a hole
      const runs = []; L.forEach(d => { const r = runs[runs.length - 1]; if (r && all.indexOf(d) === all.indexOf(r[r.length - 1]) + 1) r.push(d); else runs.push([d]); });
      runs.filter(r => r.length >= 2).forEach(r => holes.push(`${nse ? 'Indian' : 'Crypto'} ${k.split('|')[1].toUpperCase()} ${nice(r[0])} to ${nice(r[r.length - 1])} ${r[0].slice(0, 4)}`));
    });
    return { n, bad: holes.length ? [`almost no alerts in the history on: ${some(holes, 4)}`] : [], sig: holes.join() };
  } },
  { id: 'candles', group: 'Backtest', title: 'Price files are fresh and complete', run(c) {
    if (!need(c.nseCandles) && !need(c.dcxCandles)) return null;
    const bad = [], sig = []; let n = 0; const age = x => (c.now - Date.parse(x.builtAt) / 1000) / DAY;
    if (c.dcxCandles) {
      const co = c.dcxCandles.coins || {}; n += c.coins.length;
      if (!(age(c.dcxCandles) < 2)) { bad.push(`CoinDCX prices last came in ${nice(dayOf(Date.parse(c.dcxCandles.builtAt) / 1000))}`); sig.push('dcx-old'); }
      const miss = c.coins.filter(s => !co[s]), old = c.coins.filter(s => co[s] && Date.parse(c.dcxCandles.builtAt) / 1000 - co[s].last > 2 * DAY);
      if (miss.length) { bad.push(`no CoinDCX prices for ${some(miss)}`); sig.push(...miss); }
      if (old.length) { bad.push(`CoinDCX prices stopped for ${some(old)}`); sig.push(...old); }
    }
    if (c.nseCandles) {
      const have = new Set(c.nseCandles.symbols || []); n += have.size;
      if (!(age(c.nseCandles) < 4)) { bad.push(`Indian prices last came in ${nice(dayOf(Date.parse(c.nseCandles.builtAt) / 1000))}`); sig.push('nse-old'); }
      if (c.alerts) { const miss = [...new Set(c.alerts.filter(r => r.market === 'nse' && c.now - r.sent_ts > 2 * DAY && c.now - r.sent_ts < 30 * DAY).map(r => bare(r.symbol)))].filter(s => !have.has(s)); if (miss.length) { bad.push(`no Indian prices for ${some(miss)}, which had alerts`); sig.push(...miss); } }
    }
    return { n, bad, sig: sig.join() };
  } },
  { id: 'bot-alerts', group: 'Live bot', title: 'The bot answered every alert it should trade', run(c) {
    if (!need(c.alerts, c.bot)) return null;
    const O = c.bot.orders || {}, from = Math.max(c.bot.started_ts || 0, c.now - 7 * DAY);
    const L = c.alerts.filter(r => r.market === 'crypto' && r.tf === '1d' && botWants(c.bot, r) && r.sent_ts > from && c.now - r.sent_ts > 3 * 3600), miss = L.filter(r => !O[r.id]);
    return { n: L.length, sig: miss.map(r => r.id).join(), bad: miss.length ? [`${plural(miss.length, 'alert')} of the last 7 days not in the bot's log, traded or skipped: ${some(miss.map(r => bare(r.symbol) + ' ' + nice(dayOf(r.sent_ts))))}`] : [] };
  } },
  { id: 'bot-zero', group: 'Live bot', title: 'Each live strategy takes some trades', run(c) {
    if (!need(c.alerts, c.bot)) return null;
    const cu = ((c.bot.config || {}).custom || []), O = Object.values(c.bot.orders || {}), bad = [], sig = [];
    cu.forEach(s => {
      const got = O.filter(o => o.custom_id === s.id && o.fill_ts && c.now - o.fill_ts < 30 * DAY).length;
      const all = c.alerts.filter(r => r.market === 'crypto' && r.tf === '1d' && r.kind === s.kind && c.now - r.sent_ts < 30 * DAY && (!(s.levels || []).length || s.levels.includes(r.level)) && (!(s.coins || []).length || s.coins.map(bare).includes(bare(r.symbol)))).length;
      if (!got && all >= 60) { bad.push(`${s.name} took 0 of the last 30 days' ${all} alerts. Its filters may be too strict`); sig.push(s.id); }
    });
    return { n: cu.length, bad, sig: sig.join() };
  } },
  { id: 'bot-money', group: 'Live bot', title: "The bot's results add up", run(c) {
    if (!need(c.bot)) return null;
    const O = Object.values(c.bot.orders || {}), cl = O.filter(o => o.status === 'closed'), bad = [], sig = [];
    const sum = cl.reduce((t, o) => t + (+o.pnl || 0), 0);
    if (Number.isFinite(+c.bot.realized) && Math.abs(sum - c.bot.realized) > 0.05) { bad.push(`the bot's total is ${(+c.bot.realized).toFixed(2)} USDT but its trades add up to ${sum.toFixed(2)}`); sig.push('sum'); }
    const near = o => c.now - (o.exit_ts || o.placed_ts || 0) < 7 * DAY;
    cl.filter(o => near(o) && o.r < -1.5).forEach(o => { bad.push(`${bare(o.symbol)} lost ${Math.abs(o.r).toFixed(1)} times its planned risk`); sig.push(o.id); });
    cl.filter(o => near(o) && o.r == null).forEach(o => { bad.push(`${bare(o.symbol)} closed with no result`); sig.push(o.id); });
    O.filter(o => o.status === 'open' && !(o.stop_sent > 0) && c.now - o.fill_ts > 1800).forEach(o => { bad.push(`${bare(o.symbol)} is open with no stop on the exchange`); sig.push(o.id); });
    const err = O.filter(o => o.status === 'error' && near(o)); if (err.length) { bad.push(`${plural(err.length, 'order')} refused in the last 7 days: ${some(err.map(o => { const w = /"message":"([^"]+)/.exec(o.reason || ''); return bare(o.symbol) + (w ? ` (${w[1]})` : ''); }), 4)}`); sig.push(...err.map(o => o.id)); }
    return { n: O.length, bad, sig: sig.join() };
  } },
  { id: 'bot-settings', group: 'Live bot', title: 'The bot runs with your saved settings', run(c) {
    if (!need(c.bot, c.botSet)) return null;
    const st = c.bot.settings || {}, bad = [], late = Date.parse(c.botSet.at) !== Date.parse(st.at) && c.now - Date.parse(c.botSet.at) / 1000 > 3600;
    if (late) bad.push('the bot has not picked up your last saved settings');
    if ((st.bad || []).length) bad.push(`the bot refused ${plural(st.bad.length, 'setting')}: ${some(st.bad.map(x => typeof x === 'string' ? x : JSON.stringify(x)), 3)}`);
    return { n: (st.used || []).length, bad };
  } },
  { id: 'trades', group: 'Journal', title: 'Profit of each trade matches its prices', run(c) {
    if (!need(c.journal) || !Array.isArray(c.journal.trades)) return null;
    const T = c.journal.trades, odd = [], seen = {}; let dup = 0;
    T.forEach(t => {
      const num = v => v !== '' && v != null && Number.isFinite(+v), k = [t.accountId, t.symbol, t.direction, t.date, t.time, t.entry, t.exit, t.qty].join('|');
      if (seen[k]) dup++; seen[k] = 1;
      if (num(t.entry) && num(t.exit) && num(t.qty) && num(t.pnl)) {
        const g = (t.exit - t.entry) * t.qty * (t.direction === 'short' ? -1 : 1), want = g - (+t.fees || 0);
        if (!(+t.entry > 0) || !(+t.exit > 0) || Math.abs(want - t.pnl) > Math.max(0.02, Math.abs(want) * 0.02, Math.abs(g) * 0.02)) odd.push(t);
      }
      if (t.date > addDays(c.today, 1) || (t.exitDate && t.exitDate < t.date)) odd.push(t);
    });
    const u = [...new Set(odd)], bad = [];
    if (u.length) bad.push(`${plural(u.length, 'trade')} where the profit or dates don't fit: ${some(u.map(t => bare(t.symbol) + ' ' + nice(t.date)))}`);
    if (dup) bad.push(`${plural(dup, 'trade is', 'trades are')} in the journal twice`);
    return { n: T.length, bad, sig: u.map(t => t.id).concat(dup).join() };
  } },
  { id: 'imports', group: 'Journal', title: 'CoinDCX trades keep coming in', run(c) {
    const F = c.journal && c.journal.backtest && (c.journal.backtest.files || []).find(f => f.id === 'cdx-api'); if (!F) return null;
    const R = c.journal.backtest.rows || [], bad = [], sig = [], ids = {}; let dup = 0;
    const h = (c.now - Date.parse(F.updatedAt) / 1000) / 3600;
    if (h > 26) { bad.push(`the last CoinDCX import was ${nice(dayOf(Date.parse(F.updatedAt) / 1000))}`); sig.push('old'); }
    R.forEach(r => { if (ids[r.id]) dup++; ids[r.id] = 1; }); if (dup) { bad.push(`${plural(dup, 'CoinDCX row is', 'CoinDCX rows are')} in twice`); sig.push('dup'); }
    // each trade the bot closed must be among the imported fills
    if (c.bot) {
      const have = (F.fills || []).map(f => [f.sym, Date.parse(f.at.replace(' ', 'T') + '+05:30') / 1000]);
      const miss = Object.values(c.bot.orders || {}).filter(o => o.status === 'closed' && /^B-/.test(o.pair) && c.now - o.exit_ts < 30 * DAY && c.now - o.exit_ts > 1.5 * DAY && !have.some(f => f[0] === o.pair && Math.abs(f[1] - o.exit_ts) < 7200));
      if (miss.length) { bad.push(`${plural(miss.length, 'bot trade is', 'bot trades are')} missing from the journal: ${some(miss.map(o => bare(o.symbol) + ' ' + nice(dayOf(o.exit_ts))))}`); sig.push(...miss.map(o => o.id)); }
    }
    return { n: R.length, bad, sig: sig.join() };
  } },
  { id: 'lost', group: 'Journal', title: 'Nothing disappeared since yesterday', run(c, prev) {
    if (!need(c.journal)) return null;
    const now = counts(c), was = (prev && prev.counts) || {}, L = Object.keys(now).filter(k => was[k] > 20 && now[k] < was[k] * 0.9);
    return { n: Object.keys(now).length, bad: L.map(k => `${k}: ${now[k]}, was ${was[k]} at the last check`), sig: L.join() };
  } },
  // What the journal's own page says (tools/number-check-page.mjs): one entry per tab and period.
  { id: 'periods', group: 'Journal pages', title: 'A longer period shows more, not the same', run(c) {
    if (!c.page) return null;
    const bad = [], sig = []; let n = 0;
    (c.page.counts || []).forEach(x => {
      const v = x.values || []; let same = null, to = null;
      for (let i = 1; i < v.length; i++) {
        const [a, b] = [v[i - 1], v[i]]; if (a.n == null || b.n == null) continue; n++;
        if (b.n < a.n) { bad.push(`${x.what}: ${a.n} in ${a.per}, only ${b.n} in ${b.per}`); sig.push(x.what + i); }
        // the "63 skipped" kind: the longer period has many more alerts to count, the number did not move
        else if (x.grows && a.n >= 10 && a.n === b.n && b.of > a.of * 1.5) { same = same || a; to = b; }
      }
      if (same) { bad.push(`${x.what}: ${same.n} in ${same.per} and still ${same.n} in ${to.per}`); sig.push(x.what); }
    });
    return n && !c.page.late ? { n, bad, sig: sig.join() } : null;
  } },
  { id: 'adds-up', group: 'Journal pages', title: 'Traded and skipped add up to every alert', run(c) {
    if (!c.page || c.page.late || !(c.page.sums || []).length) return null;   // late: the page was still reading, its numbers are not final
    const L = c.page.sums.filter(s => s.parts.reduce((a, b) => a + b, 0) !== s.total);
    return { n: c.page.sums.length, bad: L.map(s => `${s.what}: ${s.parts.join(' + ')} is not ${s.total}`), sig: L.map(s => s.what).join() };
  } },
  { id: 'broken-text', group: 'Journal pages', title: 'No broken numbers on any page', run(c) {
    if (!c.page || !(c.page.tabs || []).length) return null;
    const L = c.page.tabs.filter(t => t.odd && t.odd.length), bad = L.map(t => `${t.tab} shows "${t.odd[0]}"`), E = c.page.errors || [];
    if (E.length) bad.push(`the journal hit ${plural(E.length, 'error')} while opening: ${String(E[0]).slice(0, 90)}`);
    return { n: c.page.tabs.length, bad, sig: L.map(t => t.tab).concat(E.length ? 'err' : []).join() };
  } }
];
function botKinds(bot) {
  const g = bot.config || {}, out = {}; (g.custom || []).forEach(s => { out[s.kind] = 1; });
  if (g.breaks || g.touches || g.trend) out.trendline = 1; if (g.fib) out.fib = 1; return out;
}
// Whether the bot looks at this alert at all. What no live strategy is for (gold and silver, a coin, level or weekday
// it does not pick) the bot passes without a word in its log (coindcx_live.custom_wants); line types picked are not judged.
function botWants(bot, r) {
  const g = bot.config || {}, own = r.kind === 'fib' ? g.fib : r.kind === 'trendline' && (g.breaks || g.touches || g.trend), has = (l, x) => !(l || []).length || l.includes(x);
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(dayOf(r.sent_ts) + 'T00:00:00Z').getUTCDay()];
  return !!own || (g.custom || []).some(s => s.kind === r.kind && !(s.asset === 'crypto' && /^XA[UG]USD$/.test(r.symbol)) && has((s.coins || []).map(bare), bare(r.symbol)) && (r.kind !== 'fib' || has(s.levels, r.level)) && has(s.dow, day) && !(s.tl || []).length);
}
function counts(c) {
  const j = c.journal, o = { 'Your trades': (j.trades || []).length, 'CoinDCX rows': ((j.backtest || {}).rows || []).length, 'Bot orders': Object.keys((c.bot || {}).orders || {}).length };
  if (c.alerts) o['Scanner alerts'] = c.alerts.length; if (c.coins.length) o['Coins scanned'] = c.coins.length; return o;
}

export function runChecks(c, prev, only) {
  return CHECKS.filter(k => !only || only.includes(k.id)).map(k => {
    let r; try { r = k.run(c, prev); } catch (e) { r = { n: 0, bad: ['this check itself failed: ' + String(e && e.message || e).slice(0, 80)], sig: 'crash' }; }
    return r ? { id: k.id, group: k.group, title: k.title, n: r.n, bad: r.bad, sig: r.bad.length ? r.sig || r.bad.join() : '' } : { id: k.id, group: k.group, title: k.title, skipped: true, bad: [], sig: '' };
  });
}

// One problem = one message: reported when it is new or changed, and once a week while it stays.
export function nextState(res, prev, c) {
  const open = {}, news = [];
  res.forEach(r => {
    const was = prev && prev.open && prev.open[r.id];
    if (r.skipped) { if (was) open[r.id] = was; return; }   // not looked at today: neither fixed nor new
    if (!r.bad.length) return;
    // fewer of the same (an old one left the 7 days it looks at) is not news; one more is
    const had = was ? was.sig.split(',') : [], same = was && r.sig.split(',').every(x => had.includes(x)), tell = !same || c.now - was.told >= 7 * DAY - 7200;
    open[r.id] = { sig: r.sig, since: same ? was.since : c.now, told: tell ? c.now : was.told };
    if (tell) news.push(r);
  });
  // left out twice in a row = the check's data can't be read: said once
  const skips = {}; res.filter(r => r.skipped).forEach(r => { skips[r.id] = ((prev && prev.skips && prev.skips[r.id]) || 0) + 1; });
  const blind = res.filter(r => skips[r.id] === 2);
  return { news, blind, state: { v: 1, at: new Date(c.now * 1000).toISOString(), checks: res.map(({ sig, ...r }) => Object.assign(r, open[r.id] && r.bad.length ? { since: open[r.id].since } : {})), open, skips, coins: Object.fromEntries(c.coins.map(s => [s, prev ? (prev.coins || {})[s] || c.now : 1])), counts: Object.assign({}, prev && prev.counts, counts(c)) } };
}
export function message(news, blind, res) {
  const out = []; news.forEach(r => r.bad.forEach(b => out.push('• ' + b[0].toUpperCase() + b.slice(1))));
  if (blind.length) out.push('• Could not check for 2 days: ' + blind.map(r => r.title.toLowerCase()).join(', '));
  if (!out.length) return null;
  const ok = res.filter(r => !r.skipped && !r.bad.length).length;
  return { title: `Journal check: ${plural(out.length, 'number looks', 'numbers look')} wrong`, message: out.slice(0, 8).join('\n') + (out.length > 8 ? `\n+ ${out.length - 8} more` : '') + `\n${ok} other checks are fine. Details: journal, Settings → Number check.`, tags: ['mag'], priority: 4 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
  if (arg('fetch')) { await fetchAll(arg('fetch')); process.exit(0); }
  const c = readAll(arg('data'), arg('at') ? Math.floor(Date.parse(arg('at')) / 1000) : 0);
  c.page = arg('page') ? json(arg('page')) : null;
  if (!c.journal) { console.log('::error::journal.json could not be read'); process.exit(1); }
  const prev = arg('prev') ? json(arg('prev')) : null, res = runChecks(c, prev), { news, blind, state } = nextState(res, prev, c), msg = message(news, blind, res);
  res.forEach(r => console.log(`${r.skipped ? '–' : r.bad.length ? '✗' : '✓'} ${r.group} · ${r.title}${r.skipped ? ' (nothing to read)' : ' (' + r.n + ')'}${r.bad.map(b => '\n    ' + b).join('')}`));
  if (msg && process.argv.includes('--send')) {
    const cfg = pushConfig(c.journal), why = !cfg ? 'phone alerts are off' : !cfg.problems ? 'problem alerts are off' : await sendPush(cfg, msg);
    console.log(why ? `phone message not sent: ${why}` : 'phone message sent');
    // not sent = tell it again tomorrow
    if (why) news.forEach(r => { state.open[r.id].told = 0; });
  } else console.log(msg ? '\n' + msg.title + '\n' + msg.message : '\nNothing new to say.');
  if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify(state) + '\n');
}
