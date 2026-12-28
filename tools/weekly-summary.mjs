// The live bot's week on your phone (lakky, 2026-12-24: "go with all four"): what it traded, what it
// skipped and why, and whether it did better or worse than the backtest. The sync repo's
// .github/workflows/weekly-summary.yml runs this on Sunday morning; the message goes out with the
// imports' own sender (push.mjs), to the ntfy topic in journal.json.
//
// The backtest side is the journal's own: index.html is opened on the real data (live-page.mjs, read
// only) and its Auto trade code plays the week's alerts. Each alert is played with the bot settings
// that were saved when it came, so a strategy changed mid-week is compared with what the bot ran then.
//
//   node tools/weekly-summary.mjs <journal.json> [--to 2026-12-19] [--dry]
//   --to    the week's last day (IST), default: the newest Saturday that is over
//   --dry   print the message, send nothing
//   GITHUB_TOKEN  reads the sync repo; SYNC_REPO  its name
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { openLive, settled } from './live-page.mjs';
import { pushConfig, sendPush } from './push.mjs';

const DAY = 864e5, IST = 5.5 * 36e5;
const LEAD = 30;   // days of alerts read before the week: a trade closed in it can have opened that long ago
// Skips that are the bot doing what you set: the backtest would have passed too, so they are no missed trade.
const RULES = ['news', 'slots', 'coin', 'caps', 'kill'];

// Sunday 00:00 to Sunday 00:00 IST, in ms. to: the last day, 'YYYY-MM-DD'.
export function weekRange(now, to) {
  const last = to ? Date.parse(to + 'T00:00:00Z') : (() => { const d = Math.floor((now + IST) / DAY) * DAY; return d - (new Date(d).getUTCDay() + 1) * DAY; })();
  return { from: last - 6 * DAY - IST, to: last + DAY - IST };
}

// Runs in the page. Every alert the bot's strategies wanted, each with the settings saved when it came, and
// what the backtest makes of it; next to the bot's own trades and skips. Alert by alert, not the backtest's
// whole run: there, one trade that ended differently weeks ago keeps its coin busy and hides later ones.
// `wait` = alerts whose prices are still being read.
function readWeek({ from, to, lead }) {
  const start = from - lead * 864e5, range = { from: iso(new Date(start)), to: iso(new Date(to - 1)) }, own = botOwnCfg();
  const vers = [{ at: 0, cfg: own }].concat(((state.ui.botHist || {}).list || []).map(v => ({ at: v.at, cfg: Object.assign({}, own, v.set) })));
  const items = {}, on = {};
  let wait = 0;
  vers.forEach((v, i) => {
    const a = Math.max(v.at, start), b = Math.min(i + 1 < vers.length ? vers[i + 1].at : Infinity, to);
    if (a >= b) return;
    const { S, c } = botSetups(v.cfg);
    // Added strategies first, as the bot asks them.
    S.filter(s => s.on && !s.gone && (!s.custom || s.bot)).sort((x, y) => (y.custom ? 1 : 0) - (x.custom ? 1 : 0)).forEach(s => {
      on[s.label] = 1;
      botSetItems(s, c, range, true).forEach(it => {
        if (!it.key || it.t < a || it.t >= b) return;
        if (it.need) wait++;
        (items[it.key] || (items[it.key] = [])).push({ k: s.k, label: s.label, raw: s.raw, t: it.t, st: it.st, r: it.o ? it.o.r : null, end: isFinite(it.xt) ? it.xt : null, coin: it.coin, g: it.pr.signal });
      });
    });
  });
  const inWeek = ms => ms >= from && ms < to, coin = p => String(p || '').replace(/^DELTA:/, '').replace(/^B-/, '').replace(/_?USDT?$/, '');
  const what = (kind, lvl) => kind === 'FIB' ? 'fib' + (lvl ? ' ' + lvl : '') : kind === 'TL BR' ? 'break' : 'touch';
  const near = botKeyNear(Object.keys(items)), seen = {};
  const orders = botOrders().filter(o => o.placed * 1000 < to).map(o => {
    const k = near(o.id, seen), L = items[k] || [], mine = { trend: 'trend', fib: 'fib', tl: 'brk' }[botStratOf(o)];
    if (k) seen[k] = 1;
    const b = L.find(x => o.setup === 'custom' ? (o.cid ? x.k === o.cid : x.raw === o.cname) : x.k === mine) || L[0], closed = o.status === 'closed' && o.exit > 0 && o.exit * 1000 < to;
    return { coin: coin(o.pair), side: o.side, what: what(o.kind, o.lvl), t: o.placed * 1000, opened: inWeek(o.placed * 1000), closed: closed && inWeek(o.exit * 1000), open: !closed, end: closed ? o.exit * 1000 : null, r: closed ? o.r : null, pnl: closed ? o.pnl : null, bt: b ? { st: b.st, r: b.r } : null };
  });
  const skips = botSkips().filter(x => inWeek(x.t * 1000)).map(x => ({ id: x.id, coin: coin(x.pair), side: x.side, cat: botSkipCat(x), why: botSkipSay(x.why)[1] }));
  const missed = Object.keys(items).filter(k => !seen[k] && inWeek(items[k][0].t)).map(k => {
    const x = items[k][0], one = botKeyNear([k]), s = skips.find(y => one(y.id));
    return { coin: x.coin, side: x.g.side === 'short' ? 'short' : 'long', what: x.g.kind === 'fib' ? what('FIB', x.g.level) : what(sigIsBreak(x.g) ? 'TL BR' : 'TL'), t: x.t, end: x.end, st: x.st, r: x.r, id: s ? s.id : '', cat: s ? s.cat : '', why: s ? s.why : '',
      busy: orders.some(o => o.coin === x.coin && o.t <= x.t && (o.open || o.end > x.t)) };
  });
  const live = state.ui.botLive || {};
  return { orders, skips, missed, wait, fx: botFx(), kill: !!(live.kill && live.kill.tripped), on: Object.keys(on), alerts: Object.keys(items).length };
}

// Runs in the page. What of the bot could not be read from GitHub, and why; '' = all of it was.
function botUnread() {
  const u = state.ui, say = (c, what) => !c || !c.read ? what + ': no answer' : c.err ? what + ': ' + c.err : '';
  return [say(u.botOrders, 'its trades'), say(u.botSaved, 'its settings'), say(u.botHist, 'its older settings')].filter(Boolean).join(', ');
}
// The bot's files are some 20 reads from GitHub, one after the other. One that failed used to lose the whole message
// (27 Dec 2026, the first Sunday), so they are read again, up to TRIES times, a little later each time.
const TRIES = 4;
async function readBot(page, pause) {
  for (let i = 1; ; i++) {
    await page.evaluate(() => Promise.all([botOrdersKick(true), botSetKick(true), botHistKick(true)]));
    await settled(page, i === 1 ? 240000 : 60000);
    const bad = await page.evaluate(botUnread);
    if (!bad || i >= TRIES) return bad;
    console.log(`Try ${i} of ${TRIES}, not read: ${bad}`);
    await page.waitForTimeout(i * pause);
  }
}

export async function collectWeek({ page }, wk, pause = 10000) {
  await page.evaluate(() => { switchTab('signals'); setSigKind('auto'); });
  const bad = await readBot(page, pause);
  if (bad) return { read: false, bad };
  await page.evaluate(() => mktFetch().then(() => mvFetch()));
  let d = null;
  for (let i = 0; i < 12; i++) {
    d = await page.evaluate(readWeek, { ...wk, lead: LEAD });
    const quiet = await settled(page, 60000);
    if (quiet && !d.wait && i) break;
  }
  return { ...await page.evaluate(readWeek, { ...wk, lead: LEAD }), read: true, bad: '' };
}

// ---- the message ----
const SKIP_SAY = { btc: 'BTC trend not with the trade', ind: 'EMA, volatility or ADX filter', news: 'too close to CPI / PPI / FOMC', slots: 'too many trades open', coin: 'coin already had a trade', caps: 'trade limit reached',
  kill: 'kill switch was on', size: 'order size did not fit', stop: 'no usable stop', lp: 'losing phase rule' };
function skipSay(x) {
  if (/insufficient/i.test(x.why)) return 'not enough money in the wallet';
  if (x.cat === 'error') return 'order refused by CoinDCX';
  return SKIP_SAY[x.cat] || (/\b(is|are) off\b/.test(x.why) ? 'that setup is turned off' : 'another reason');
}
const R = v => { const x = Math.abs(v).toFixed(1); return (x === '0.0' ? '' : v < 0 ? '−' : '+') + x + 'R'; };
const sum = L => L.reduce((t, v) => t + v, 0);
const n = (k, one, many) => k + ' ' + (k === 1 ? one : many || one + 's');
const trade = o => `${o.coin} ${o.side === 'short' ? 'sell' : 'buy'}`;
export function dates(wk) {
  const f = (ms, o) => new Date(ms + IST).toLocaleDateString('en-GB', { timeZone: 'UTC', ...o }), a = wk.from, b = wk.to - DAY, m = { day: 'numeric', month: 'short' };
  return f(a, { month: 'short' }) === f(b, { month: 'short' }) ? `${f(a, { day: 'numeric' })}–${f(b, m)}` : `${f(a, m)}–${f(b, m)}`;
}

// Bot against backtest, on the trades that closed this week and the ones it should have taken.
// A trade whose alert the backtest leaves out counts 0R there; one still open there is not compared.
export function compare(d) {
  const closed = d.orders.filter(o => o.closed && o.r != null), done = closed.filter(o => !o.bt || o.bt.st === 'nofill' || o.bt.st === 'none' || o.bt.r != null);
  // A missed trade would have kept its coin until it closed, so the coin's next alerts are not missed too. One whose
  // entry is not reached yet (wait) is named only when the bot tried and failed: it may never have filled.
  const held = {}, missed = d.missed.slice().sort((a, b) => a.t - b.t).filter(x => {
    if (x.busy || held[x.coin] > x.t || RULES.indexOf(x.cat) !== -1) return false;
    if (x.st !== 'closed' && x.st !== 'open' && !(x.st === 'wait' && x.cat === 'error')) return false;
    held[x.coin] = x.st === 'closed' && x.end ? x.end : Infinity;
    return true;
  });
  const bot = sum(done.map(o => o.r)), bt = sum(done.map(o => o.bt && o.bt.r != null ? o.bt.r : 0)) + sum(missed.map(x => x.r || 0));
  return { n: done.length + missed.filter(x => x.r != null).length, left: closed.length - done.length, bot, bt, gap: bot - bt, missed };
}

export function weekMessage(d, wk) {
  const closed = d.orders.filter(o => o.closed && o.r != null), opened = d.orders.filter(o => o.opened), open = d.orders.filter(o => o.open), c = compare(d);
  const r = sum(closed.map(o => o.r)), usd = sum(closed.map(o => o.pnl || 0)) * d.fx, win = closed.filter(o => o.r > 0).length, L = [];
  const rs = `${usd < 0 ? '−' : '+'}₹${Math.abs(usd).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  const title = `Bot ${dates(wk)}: ` + (closed.length ? `${R(r)} (${rs})` : opened.length ? `${n(opened.length, 'trade')} opened, none closed` : 'no trades');

  // The bot's part is said when it is not the whole week (some trades still open in the backtest).
  const both = `${c.left ? `bot ${R(c.bot)}, ` : ''}backtest ${R(c.bt)}${c.left ? `, on ${n(c.n, 'trade')}` : ''}`;
  if (!c.n) L.push(closed.length ? 'Backtest: these trades are still open there' : 'Backtest: no closed trades either');
  else L.push((Math.abs(c.gap) < 0.3 ? 'Same as the backtest' : `${c.gap < 0 ? 'Worse' : 'Better'} than the backtest by ${R(Math.abs(c.gap)).replace('+', '')}`) + ` (${both})`);
  if (d.wait) L.push(`Backtest not complete: no prices yet for ${n(d.wait, 'alert')}`);

  L.push('', `TRADED: ${opened.length} opened, ${closed.length} closed` + (closed.length ? ` (${win} won, ${closed.length - win} lost)` : ''));
  const max = 8;
  closed.slice().sort((a, b) => a.end - b.end).slice(0, max).forEach(o => L.push(`• ${trade(o)} ${R(o.r)}, ` + (!o.bt || o.bt.st === 'none' || o.bt.st === 'nofill' ? 'backtest skipped it' : o.bt.r != null ? `backtest ${R(o.bt.r)}` : 'backtest still open')));
  if (closed.length > max) L.push(`• and ${closed.length - max} more`);
  if (open.length) L.push(`• Still open: ${open.map(trade).join(', ')}`);

  if (c.missed.length) {
    L.push('', `MISSED: ${n(c.missed.length, 'trade')} the bot should have taken`);
    c.missed.slice(0, 4).forEach(x => L.push(`• ${trade(x)}${x.r != null ? ' ' + R(x.r) : x.st === 'open' ? ' still open' : ''}: ${x.cat ? skipSay(x) : 'no record in the bot'}` + (x.st === 'wait' ? ' (entry not reached yet)' : '')));
    if (c.missed.length > 4) L.push(`• and ${c.missed.length - 4} more`);
  }

  const why = {}, gone = c.missed.map(x => x.id), skips = d.skips.filter(x => gone.indexOf(x.id) === -1); skips.forEach(x => { const k = skipSay(x); why[k] = (why[k] || 0) + 1; });
  L.push('', skips.length ? `SKIPPED: ${n(skips.length, 'alert')}` : 'SKIPPED: none');
  Object.keys(why).sort((a, b) => why[b] - why[a]).forEach(k => L.push(`• ${why[k]} ${k}`));
  if (d.kill) L.push('', 'The kill switch is ON: the bot takes no new trades');
  return { title, message: L.join('\n'), tags: [closed.length ? (r >= 0 ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend') : 'robot'] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ''; }, file = process.argv[2] || 'journal.json', dry = process.argv.includes('--dry');
  const cfg = pushConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!cfg && !dry) { console.log('Phone alerts are off in the journal: nothing to send.'); process.exit(0); }
  const wk = weekRange(Date.now(), arg('--to')), h = await openLive({ file, token: process.env.GITHUB_TOKEN, repo: process.env.SYNC_REPO || 'victus2034/trading-journal' });
  let d;
  try { d = await collectWeek(h, wk); } finally { await h.close(); }
  if (h.errors.length) console.log('Page errors:', h.errors.slice(0, 3).join(' | '));
  // The bot's log not read = no message: "no trades" would be wrong. The next try of the day sends it.
  if (!d.read) { console.log(`::error::Weekly summary not sent: could not read the bot's log (${d.bad})`); process.exit(1); }
  const m = weekMessage(d, wk);
  if (dry) { console.log(m.title + '\n' + m.message); process.exit(0); }
  const why = await sendPush(cfg, m);
  console.log(why ? `::error::Weekly summary not sent: ${why}` : 'Weekly summary sent.');
  process.exitCode = why ? 1 : 0;
}
