// Checks for the v.347 speed-ups: each faster function against a copy of the code it replaced, on random data, so the
// numbers stay the same to the last digit. Runs inside the page (smoke.mjs speedRun: page.evaluate(speedChecks)), so it
// must not use anything from this file's scope. Returns a list of what went wrong (empty = all good).
export function speedChecks() {
  const bad = [];
  let seed = 20261221;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const same = (a, b) => JSON.stringify(a, (k, v) => typeof v === 'number' && !isFinite(v) ? String(v) : Object.is(v, -0) ? '-0' : v)
    === JSON.stringify(b, (k, v) => typeof v === 'number' && !isFinite(v) ? String(v) : Object.is(v, -0) ? '-0' : v);

  // sigRunStats: the six-pass version it replaced.
  const runOld = rs => {
    const n = rs.length, wins = rs.filter(r => r > 0), losses = rs.filter(r => r < 0);
    const gw = sum(wins), gl = -sum(losses), tot = sum(rs), mean = n ? tot / n : null;
    const sd = n > 1 ? Math.sqrt(sum(rs.map(r => (r - mean) * (r - mean))) / (n - 1)) : null;
    let eq = 0, peak = 0, maxDD = 0, under = 0, longest = 0, ws = 0, ls = 0, maxWs = 0, maxLs = 0;
    rs.forEach(r => {
      eq += r;
      if (eq >= peak) { peak = eq; under = 0; } else { under++; longest = Math.max(longest, under); }
      maxDD = Math.max(maxDD, peak - eq);
      if (r > 0) { ws++; ls = 0; } else if (r < 0) { ls++; ws = 0; } else { ws = 0; ls = 0; }
      maxWs = Math.max(maxWs, ws); maxLs = Math.max(maxLs, ls);
    });
    return {
      n, wins: wins.length, losses: losses.length, win: n ? wins.length / n * 100 : null, tot, avg: mean,
      avgWin: wins.length ? gw / wins.length : null, avgLoss: losses.length ? -gl / losses.length : null,
      payoff: wins.length && losses.length ? (gw / wins.length) / (gl / losses.length) : null,
      pf: gl > 0 ? gw / gl : (gw > 0 ? Infinity : null), sd, sqn: sd ? Math.sqrt(n) * mean / sd : null,
      maxDD, longestDD: longest, recovery: maxDD > 0 ? tot / maxDD : null, maxWs, maxLs,
      best: n ? Math.max(...rs) : null, worst: n ? Math.min(...rs) : null
    };
  };
  const lists = [[], [0], [-0], [1], [-1], [0, -0, 0], [2, 2, 2], [-1, -1, 0, 0, 1.5]];
  for (let k = 0; k < 60; k++) lists.push(Array.from({ length: 1 + Math.floor(rnd() * 400) }, () => rnd() < 0.1 ? 0 : +(rnd() * 4 - 1.6).toFixed(rnd() < 0.5 ? 2 : 6)));
  // (se, nd: the error of the average by day, v.440: honestCountRun holds those.)
  const run = rs => { const { se, nd, ...o } = sigRunStats(rs); return o; };
  lists.forEach((rs, i) => { if (!same(run(rs), runOld(rs))) bad.push('sigRunStats list ' + i + ': ' + JSON.stringify(sigRunStats(rs)) + ' vs ' + JSON.stringify(runOld(rs))); });
  // Past the length Math.max(...) can take, it still works.
  const big = Array.from({ length: 300000 }, (_, i) => Math.sin(i) * 2);
  try { const s = sigRunStats(big); if (s.best !== arrMax(big) || s.worst !== arrMin(big) || s.n !== 300000) bad.push('sigRunStats 300k best/worst'); } catch (e) { bad.push('sigRunStats 300k threw ' + e.message); }
  if (arrMin([]) !== Infinity || arrMax([]) !== -Infinity || arrMin([3, -2, 5]) !== -2 || arrMax([3, -2, 5]) !== 5) bad.push('arrMin / arrMax');

  // fallOdds: the version it replaced (every run walks every day it drew).
  const oddsOld = (rows, f, obs) => {
    const t0 = Date.parse(rows[0].d + 'T00:00:00Z'), t1 = Date.parse(rows[rows.length - 1].d + 'T00:00:00Z');
    if (!isFinite(t0) || !isFinite(t1)) return null;
    const D = Math.round((t1 - t0) / 864e5) + 1, by = new Map(); rows.forEach(x => { const a = by.get(x.d) || []; a.push(x.r); by.set(x.d, a); });
    const days = []; for (let i = 0; i < D; i++) days.push(by.get(new Date(t0 + i * 864e5).toISOString().slice(0, 10)) || []);
    const rr = estRng(20261209 + rows.length), hz = FALL_HORIZONS.concat([[D, 'same length as this history (' + D + ' days)']]), th = [30, 50, obs];
    const out = hz.map(([H, label]) => {
      const hit = [0, 0, 0];
      for (let run = 0; run < FALL_RUNS; run++) {
        let q = 1, pk = 1, dd = 0;
        for (let h = 0; h < H; h++) { const a = days[(rr() * D) | 0]; for (let k = 0; k < a.length; k++) { q *= Math.max(0, 1 + f * a[k]); if (q >= pk) pk = q; else if (1 - q / pk > dd) dd = 1 - q / pk; } }
        for (let k = 0; k < 3; k++) if (dd * 100 >= th[k]) hit[k]++;
      }
      return { H, label, p: hit.map(v => v / FALL_RUNS * 100) };
    });
    return { rows: out, th, D };
  };
  const dstr = n => new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10);
  [[0.01, 0.55, 40], [0.02, 0.5, 15], [0.1, 0.35, 60], [0.5, 0.3, 30], [1, 0.2, 25], [0.05, 0.62, 120]].forEach(([f, win, days], i) => {
    const rows = []; for (let d = 0; d < days; d++) { if (rnd() < 0.25) continue; const k = 1 + Math.floor(rnd() * 5); for (let j = 0; j < k; j++) rows.push({ d: dstr(d), r: rnd() < win ? 1 + rnd() : -1 - rnd() * 0.2 }); }
    if (!rows.length) return;
    [10, 45, 100].forEach(obs => { if (!same(fallOdds(rows, f, obs), oddsOld(rows, f, obs))) bad.push('fallOdds case ' + i + ' at ' + obs + '%: ' + JSON.stringify(fallOdds(rows, f, obs)) + ' vs ' + JSON.stringify(oddsOld(rows, f, obs))); });
  });

  // alertsNear: exactly the alerts in the time window classifyTrade can accept, in the list's own order.
  const list = Array.from({ length: 500 }, (_, i) => ({ id: i, ms: Date.UTC(2026, 0, 1) + Math.floor(rnd() * 200) * 864e5 + Math.floor(rnd() * 1440) * 60e3 }));
  const ord = list.map((x, i) => i).sort((i, j) => list[i].ms - list[j].ms || i - j); list.byMs = { ord, ms: ord.map(i => list[i].ms) };
  for (let k = 0; k < 40; k++) {
    const ms = Date.UTC(2026, 0, 1) + Math.floor(rnd() * 260) * 864e5 + Math.floor(rnd() * 1440) * 60e3;
    const want = list.filter(x => !(x.ms > ms + 5 * 60e3) && !(ms - x.ms > ALERT_LOOK_MAX)), got = alertsNear(list, ms);
    if (want.map(x => x.id).join() !== got.map(x => x.id).join()) bad.push('alertsNear at ' + ms);
  }
  if (alertsNear([{ ms: 1 }], 5).length !== 1) bad.push('alertsNear without an index keeps the list');

  // The equity curve draws a long list with fewer points: same first and last point, same lowest and highest.
  try {
    const vals = [0], dd = [0]; let e = 0, pk = 0; for (let i = 0; i < 200000; i++) { e += Math.sin(i / 50) + (i === 123457 ? -400 : 0) + (i === 54321 ? 300 : 0); vals.push(e); pk = Math.max(pk, e); dd.push(e - pk); }
    const h = curveHtml({ id: 'spdT', title: 'T', vals, dd, fmt: v => String(v), startLab: () => '', ddFmt: v => String(v), ddLab: '', date: () => '', tip: () => '' });
    const pts = (/<polyline points="([^"]+)"/.exec(h) || [])[1] || '';
    const xy = pts.split(' ').map(p => p.split(',').map(Number));
    if (xy.length > 8100 || xy.length < 1000) bad.push('curve points ' + xy.length);
    const ys = xy.map(p => p[1]);
    if (xy[0][0] !== 0 || xy[xy.length - 1][0] !== 1000) bad.push('curve ends ' + xy[0] + ' / ' + xy[xy.length - 1]);
    const Y = v => +((curveReg.spdT.ax.hi - v) / (curveReg.spdT.ax.hi - curveReg.spdT.ax.lo) * 200).toFixed(1);
    if (Math.min(...ys) !== Y(arrMax(vals)) || Math.max(...ys) !== Y(arrMin(vals))) bad.push('curve lost its high or low');
    delete curveReg.spdT;
  } catch (e) { bad.push('curve 200k threw ' + e.message); }

  // One draw sorts the graded list once; outside a draw each call works it out.
  const pairs = Array.from({ length: 30 }, (_, i) => ({ signal: { id: 'sp' + i, key: 'k' + i, date: '2026-12-' + String(1 + (i % 20)).padStart(2, '0'), time: '10:00', resultR: i % 3 ? 1 : -1, side: 'long', entry: 100, stop: 99 }, trade: null }));
  withOutcomeCache(() => { const a = sigGraded(pairs), b = sigGraded(pairs); if (a !== b || a.length !== 30) bad.push('sigGraded not kept in a draw'); });
  const c = sigGraded(pairs), d = sigGraded(pairs);
  if (c === d || c.map(x => x.pr.signal.id).join() !== d.map(x => x.pr.signal.id).join()) bad.push('sigGraded outside a draw');

  // v.348: key and market tests without split / regex, the Losing phase bar's types without building every item.
  const tlOld = sig => { const l = parseInt(String(sig.key || '').split('|')[3], 10); return l === 0 || l === 1 ? l : sig.side === 'short' ? 1 : 0; };
  const brOld = sig => /^tlbreak\||\|br(@|$)/.test(String(sig && sig.key || ''));
  const nseOld = sig => /^nse$/i.test(sig.market || '');
  const bits = ['', '|', 'tlbreak', 'tlbreak|', 'br', '|br', '|br@', '@', '0', '1', '2', ' 1', '01', 'BTC', '1d', 'x'];
  const keys = [undefined, null, '', 'tl|BTC|1d|0|5|6', 'tlbreak|SOL|4h|1|2|3', 'a|b|c|1|br', 'a|b|c|0|br@2'];
  for (let k = 0; k < 3000; k++) keys.push(Array.from({ length: 1 + Math.floor(rnd() * 7) }, () => bits[Math.floor(rnd() * bits.length)]).join(rnd() < 0.7 ? '|' : ''));
  keys.forEach(key => ['long', 'short'].forEach(side => {
    const g = { key, side };
    if (sigTlLine(g) !== tlOld(g)) bad.push('sigTlLine ' + JSON.stringify(g));
    if (sigIsBreak(g) !== brOld(g)) bad.push('sigIsBreak ' + JSON.stringify(g));
  }));
  if (sigIsBreak(null) !== brOld(null)) bad.push('sigIsBreak null');
  ['NSE', 'nse', 'Nse', 'nSE', 'crypto', 'CRYPTO', '', undefined, null, 'NSE ', ' nse', 'nse2'].forEach(m => { if (isNseSig({ market: m }) !== nseOld({ market: m })) bad.push('isNseSig ' + JSON.stringify(m)); });
  const kinds = ['trendline', 'fib', 'zone'], lvls = ['|L1', '|L2', '', '|L4'];
  for (let t = 0; t < 40; t++) {
    const ps = Array.from({ length: Math.floor(rnd() * 60) }, (_, i) => ({ signal: { kind: kinds[Math.floor(rnd() * 3)], side: rnd() < 0.5 ? 'short' : 'long', key: rnd() < 0.5 ? 'x|y|1d|' + Math.floor(rnd() * 3) + '|' + i : 'fib|y|1d|1|' + i + '|110|2' + lvls[Math.floor(rnd() * 4)], entry: 60, stop: 40,
      date: rnd() < 0.15 ? 'bad' : '2026-12-' + String(1 + Math.floor(rnd() * 28)).padStart(2, '0'), time: '10:00' } }));
    const want = lpTypesOf(ps.filter(pr => isFinite(tgtAlertMs(pr.signal))).map(pr => ({ pr })));
    if (lpTypesOfPairs(ps).join() !== want.join()) bad.push('lpTypesOfPairs ' + t + ': ' + lpTypesOfPairs(ps).join() + ' vs ' + want.join());
  }

  // v.420: your trades against the alerts, by the day index; the version it replaced went over every alert.
  const wasSig = state.signals, wasTr = state.trades, days = ['2026-10-01', '2026-10-02', '2026-10-03'], syms = ['BTCUSD', 'ETHUSD', 'SOLUSD', 'MRVL', 'IDBI'], pick = a => a[Math.floor(rnd() * a.length)];
  const hm = () => String(Math.floor(rnd() * 24)).padStart(2, '0') + ':' + String(Math.floor(rnd() * 60)).padStart(2, '0');
  const oldMatch = (want, extra, trades) => {
    const sigs = state.signals.concat(extra).filter(g => (g.kind || 'zone') === want), taken = {}, byDay = {};
    sigs.forEach(g => { const k = g.date + '|' + g.side; (byDay[k] || (byDay[k] = [])).push(g); });
    trades.forEach(t => {
      const tm = toMin(t.time), cands = (byDay[t.date + '|' + t.direction] || []).filter(g => !taken[g.id] && symbolsAgree(t.symbol, g.symbol));
      if (!cands.length) return;
      const cost = g => { let c = g.filled === false ? 1000 : 0; const gm = toMin(g.time); if (gm != null && tm != null) { const d = tm - gm; c += d >= 0 ? d : 500 - d; } return c; };
      cands.sort((x, y) => cost(x) - cost(y)); taken[cands[0].id] = t;
    });
    return sigs.map(sig => ({ signal: sig, trade: taken[sig.id] || null }));
  };
  const ids = ps => ps.filter(p => p.trade).map(p => p.signal.id + '>' + p.trade.id).join();
  try {
    for (let k = 0; k < 12; k++) {
      const mk = (id, n) => Array.from({ length: n }, (_, i) => { const kind = pick(['zone', 'fib', 'trendline']), line = i % 7, symbol = pick(syms); return Object.assign({ id: id + i, key: kind === 'trendline' ? 'tl|' + symbol + '|4h|' + (line % 2) + '|' + line + '|9' + (rnd() < 0.3 ? '|br' : '') + '@' + i : kind + '|' + i, date: pick(days), time: hm(), side: pick(['long', 'short']), symbol, entry: 100 + rnd(), stop: 99, timeframe: '4H' }, kind === 'zone' ? {} : { kind }, rnd() < 0.3 ? { filled: false } : {}); });
      state.signals = mk('g', 300); const extra = mk('x', 20);
      state.trades = Array.from({ length: 40 }, (_, i) => ({ id: 't' + i, accountId: state.accounts[0].id, symbol: pick(['BTCUSDT', 'ETHUSD', 'SOL', 'MRVLBUSD', 'IDBI Bank']), direction: pick(['long', 'short']), date: pick(days), time: hm(), entry: 100 + rnd(), qty: 1 }));
      const ts = signalTrades().sort(byWhen);
      ['zone', 'fib', 'trendline'].forEach(kd => {
        if (ids(matchedPairs(kd, extra, ts)) !== ids(oldMatch(kd, extra, ts))) bad.push('matchedPairs ' + kd + ' ' + k);
        const h = hiddenBookIds(), a = matchSignals(kd), b = oldMatch(kd, [], ts.filter(t => !h[t.accountId]));
        if (a.length !== b.length || a.some((p, i) => p.signal !== b[i].signal || p.trade && !b[i].trade || !p.trade && b[i].trade) || ids(a) !== ids(b)) bad.push('matchSignals ' + kd + ' ' + k);
        if (firstSigDate(kd) !== (state.signals.filter(g => (g.kind || 'zone') === kd).map(g => g.date).sort()[0] || null)) bad.push('firstSigDate ' + kd);
      });
      // Only the traded symbols' alerts give each trade the same alert as every symbol's.
      const full = setupAlertIndex(), few = setupAlertIndex(ts.slice(0, 6));
      ts.slice(0, 6).forEach(t => { const a = classifyTrade(t, full), b = classifyTrade(t, few); if ((a && a.sig.id + a.rule) !== (b && b.sig.id + b.rule)) bad.push('setupAlertIndex(trades) ' + t.symbol); });
    }
    // Sorted in place: the kept places start again.
    state.signals = [{ id: 'b', date: days[1], time: '10:00', side: 'long', symbol: 'BTCUSD' }, { id: 'a', date: days[0], time: '10:00', side: 'long', symbol: 'BTCUSD' }];
    matchSignals('zone'); sortSignals();
    if (matchSignals('zone').map(p => p.signal.id).join() !== 'a,b') bad.push('matchSignals after sortSignals');
  } finally { state.signals = wasSig; state.trades = wasTr; }

  // v.420: one filter on the view and on the same view before Coins, each alert asked once.
  const pre = Array.from({ length: 200 }, (_, i) => ({ i })), sub = pre.filter(x => x.i % 3), odd = x => x.i % 2 === 1;
  let asked = 0; const [k1, k2] = keepBoth(sub, pre, x => { asked++; return odd(x); });
  if (!same(k1, sub.filter(odd)) || !same(k2, pre.filter(odd)) || asked !== pre.length) bad.push('keepBoth: ' + k1.length + ' / ' + k2.length + ', asked ' + asked);
  const [k3, k4] = keepBoth(pre, pre, odd); if (k3 !== k4 || !same(k3, pre.filter(odd))) bad.push('keepBoth on one list');
  // The exit rules are read again when a setting behind them changes.
  const uiWas = state.ui.sigTgt; inSigScope(() => { state.ui.sigTgt = '1R'; const a = outRules().tg; state.ui.sigTgt = '2R'; const b = outRules().tg; if (!a || a.k !== '1R' || !b || b.k !== '2R') bad.push('outRules'); }); state.ui.sigTgt = uiWas;
  return bad;
}
