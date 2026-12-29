// Temporary (goes before any merge): runs before the app, gives it sample data and measures where the page stands.
(() => {
  const by = __FXNOW__ * 1000 - Date.now(), Real = Date, at = () => Real.now() + by;
  window.__scannerOpen = true; window.__oldLook = false; window.__sigAllRows = false;
  try { localStorage.setItem('tapeAndTarget.theme', 'dark'); } catch (e) {}
  window.Date = new Proxy(Real, { construct: (D, a, n) => Reflect.construct(D, a.length ? a : [at()], n), apply: () => new Real(at()).toString(), get: (D, k) => k === 'now' ? at : Reflect.get(D, k) });
  const f0 = window.fetch.bind(window);
  window.fetch = (u, o) => { u = String(u && u.url || u);
    if (u.includes('/scanner-runtime-state/')) return f0('/fx/' + u.split('/').pop().split('?')[0]);
    if (u.startsWith('https://api.india.delta.exchange/v2/history/candles')) return f0('/candles?' + u.split('?')[1]);
    return /^https?:/.test(u) && !u.startsWith(location.origin) ? Promise.reject(new TypeError('off')) : f0(u, o); };
  window.__m = tag => {
    const D = document.documentElement, B = document.body, r = q => { const e = document.querySelector(q); if (!e || !e.getClientRects().length) return null; const x = e.getBoundingClientRect(); return [Math.round(x.left), Math.round(x.right)]; }, W = D.clientWidth, v = window.visualViewport || {};
    const clipped = e => { for (let p = e.parentElement; p && p !== B; p = p.parentElement) { const c = getComputedStyle(p); if (c.position === 'fixed' || c.overflowX !== 'visible' && p.getBoundingClientRect().right <= W + 1 && p.tagName !== 'MAIN') return true; } return getComputedStyle(e).position === 'fixed'; };
    const over = [...B.querySelectorAll('*')].filter(e => { const x = e.getBoundingClientRect(); return x.width && x.height && (x.right > W + 1 || x.left < -1) && !e.closest('svg') && !clipped(e) && !e.closest('.pl-botm-l'); }).filter((e, i, L) => !L.some(x => x !== e && e.contains(x))).slice(0, 5).map(e => e.tagName + '#' + e.id + '.' + String(e.className).slice(0, 40) + ' ' + Math.round(e.getBoundingClientRect().left) + '..' + Math.round(e.getBoundingClientRect().right));
    return { tag, iw: innerWidth, ow: outerWidth, cw: W, mq: matchMedia('(max-width:639.98px)').matches, sw: D.scrollWidth, bsw: B.scrollWidth, sx: Math.round(scrollX), vv: [v.width, v.offsetLeft, v.pageLeft, v.scale].map(x => Math.round(x * 100) / 100), cls: [...B.classList].filter(c => /^(c2|side)/.test(c)).join(' '), pad: getComputedStyle(B).paddingLeft, top: r('#c2Top'), main: r('main'), nav: r('#mobileNav'), over };
  };
  window.__sample = async () => {
    await signalsReady; try { await autoRefreshAlerts(true); } catch (e) {}
    const at = new Date().toISOString(), G = state.signals.filter(g => g.kind === 'trendline' && g.stop > 0 && g.filled);
    state.accounts.push({ id: 'acc_ph', name: 'CoinDCX', hidden: false, market: 'crypto', currency: 'USD', startBalance: 500, maxRiskPct: 1.5, dailyLossLimit: 2.5, maxTradesPerDay: 5, defaultLeverage: 10, updatedAt: at });
    state.trades = Array.from({ length: 40 }, (_, i) => { const g = G[Math.floor(i * G.length / 40)], long = g.side === 'long', e = +(signalEntry(g) * 1.001).toPrecision(6), up = i % 5 < 3 ? 1.014 : 0.991; return { id: 'ph' + i, accountId: 'acc_ph', date: g.date, time: g.time || '09:45', exitDate: g.date, exitTime: '23:59', symbol: g.symbol, direction: g.side, entry: e, exit: +(e * (long ? up : 2 - up)).toPrecision(6), stop: i % 6 ? g.stop : 0, qty: +(120 / e).toPrecision(3), fees: 0.123, leverage: 10, setup: 'Resistance TL', rules: [true, false, true, true, true], notes: '', updatedAt: at }; });
    Object.assign(state.ui, { account: 'all', month: '2026-10', sigKind: 'trendline', sigSec: 'best', bsCols: 'main', sigPeriod: { mode: 'all', from: '', to: '' }, bsOpt: { v: 2, mode: 'quick', rank: 'steady', off: ['cap', 'one'], every: 2, wait: 14 } });
    renderAll(); switchTab('signals'); setSigSec('best'); renderSignalsTable(); await bsRun();
    for (let i = 0; i < 100 && !document.querySelector('#sigBest .bs-hero'); i++) await new Promise(r => setTimeout(r, 300));
    scrollTo(0, 0);
  };
})();
