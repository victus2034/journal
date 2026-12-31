// What the phone is told about CoinDCX trades: which ones opened and closed in the rows an import just found.
// Used by coindcx-import.mjs, and by push-test.mjs to send your last closed trade again.
//
//   fresh   the new transaction rows (coindcx-import.mjs, cdxRow): an order row with a P&L closes, one without opens
//   fills   the fills kept in journal.json: side, size and price
//   bot     the live bot's log (coindcx_live_state.json) or null: its stop, why it closed a trade, the R
const sum = a => a.reduce((s, x) => s + x, 0), round8 = v => Math.round(v * 1e8) / 1e8;
// "B-BTC_USDT" -> "BTC/USDT"
export const pairName = sym => String(sym).replace(/^B-/, '').replace('_', '/');
const wallMs = at => Date.parse(String(at).replace(' ', 'T') + 'Z'), MIN = 60e3;
// "2026-12-31 20:26:02" on the clock the rows use, as a moment.
const clocks = {};
function epochMs(at, tz) {
  const f = clocks[tz] = clocks[tz] || new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const t = wallMs(at), p = {}; f.formatToParts(new Date(t)).forEach(x => { p[x.type] = x.value; });
  return t - (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t);
}
// The new order rows, one entry per pair, currency and kind (opening / closing), with their fills.
function groups(fresh, fills) {
  const by = {};
  fresh.filter(r => r.kind === 'order').forEach(r => {
    const all = (fills || []).filter(x => x.sym === r.sym && x.cur === r.cur), F = all.filter(x => Math.abs(wallMs(x.at) - wallMs(r.at)) <= MIN);
    let exit = Number(r.gross) !== 0;
    if (!exit && F.length) {
      // Closed at exactly the entry price: no P&L on that row either. The fills before it say it was held the other way.
      const buy = F[0].side === 'buy', held = sum(all.filter(x => x.at < r.at && !F.includes(x)).map(x => x.side === 'buy' ? x.qty : -x.qty));
      exit = F.every(x => x.side === F[0].side) && (buy ? -held : held) >= sum(F.map(x => x.qty)) * 0.999;
    }
    const k = [r.cur, r.sym, exit].join('|'), g = by[k] = by[k] || { sym: r.sym, cur: r.cur, exit, rows: [], all, F: [] };
    g.rows.push(r); F.forEach(x => { if (!g.F.includes(x)) g.F.push(x); });
  });
  return Object.values(by).map(g => {
    // Opened and closed within a minute: only the closing side belongs to the exit, and the other way round.
    const sides = [...new Set(g.F.map(x => x.side))]; if (sides.length > 1) g.F = [];
    return Object.assign(g, { side: g.F.length ? g.F[0].side : '', qty: round8(sum(g.F.map(x => x.qty))), price: g.F.length ? sum(g.F.map(x => x.qty * x.price)) / sum(g.F.map(x => x.qty)) : 0, last: g.rows.map(r => r.at).sort().pop() });
  });
}
const orders = (bot, sym) => Object.values((bot && bot.orders) || {}).filter(o => o && o.pair === sym && o.fill_ts);

// Opened trades (lakky, 2026-12-31: two trades went in and the phone said nothing). A pair that also closed in this run
// is told once, as closed. Fills missing = the pair alone, never no alert.
export function openedTrades(fresh, fills, bot, tz) {
  const G = groups(fresh, fills);
  return G.filter(g => !g.exit && !G.some(x => x.exit && x.sym === g.sym && x.cur === g.cur && x.last >= g.last)).map(g => {
    const o = orders(bot, g.sym).find(x => x.status === 'open' && (!g.side || (x.side === 'short') === (g.side === 'sell')) && g.rows.some(r => Math.abs(x.fill_ts * 1000 - epochMs(r.at, tz)) <= 10 * MIN));
    return { label: pairName(g.sym), side: g.side, qty: g.qty, price: g.price, sl: o ? Number(o.stop_sent || o.sl) || 0 : 0, auto: !!o };
  });
}
// The bot's own word for why it closed a trade, as a person says it.
function whyText(w) {
  w = String(w || '');
  return !w ? '' : /^Trail TP/.test(w) ? 'Trail TP hit' : /^SL shift/.test(w) ? 'SL shift hit' : /^Target/.test(w) ? 'TP hit' : /^Time exit/.test(w) ? 'time exit' : /^closed outside/.test(w) ? 'closed by hand' : /^(SL|stop)/.test(w) ? 'SL hit' : '';
}
// Closed trades, one line per pair, the fee taken off: price, why (the bot's trades), R, and whether it was only a part.
export function closedTrades(fresh, fills, bot, tz) {
  return groups(fresh, fills).filter(g => g.exit).map(g => {
    const at = epochMs(g.last, tz), fit = orders(bot, g.sym).filter(o => o.fill_ts * 1000 <= at + MIN && (!g.side || (o.side === 'short') === (g.side === 'buy')));
    const done = fit.find(o => o.status === 'closed' && o.exit_ts && Math.abs(o.exit_ts * 1000 - at) <= 30 * MIN), o = done || fit.find(x => x.status === 'open');
    // Still held after it = a Partial. Only fills can tell; an entry older than the fills kept reads as a whole close.
    const held = Math.abs(sum(g.all.filter(x => x.at <= g.last && !g.F.includes(x)).map(x => x.side === 'buy' ? x.qty : -x.qty)));
    const part = !!g.side && !done && held - g.qty > held * 0.01;
    let why = g.rows.some(r => r.type === 'Liquidation') ? 'liquidated' : '';
    if (!why && part) why = o && o.part && !o.part.none ? 'Partial' : 'part closed';
    if (!why && o) {
      why = whyText(done ? o.exit_why : o.exit_sent ? o.stop_why : '');
      // The bot has not booked it yet: at (or past) the stop on the exchange it was that stop.
      const stop = Number(o.stop_sent || o.sl);
      if (!why && g.price && stop) why = (o.side === 'short' ? g.price >= stop * 0.997 : g.price <= stop * 1.003) ? whyText(o.stop_r == null ? 'SL' : o.stop_why || 'SL shift') : 'closed by hand';
    }
    return { cur: g.cur, label: pairName(g.sym), pnl: sum(g.rows.map(r => Number(r.net) || 0)), price: g.price, why, r: done && typeof o.r === 'number' ? o.r : null, auto: !!o, part };
  });
}
