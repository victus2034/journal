// Runs the Signals tab's own Best settings search on a saved snapshot of real data and prints the answer
// (lakky, 2026-12-02: "tell what will be the best result"). The page is the journal itself (index.html), on
// the same snapshot tools/signals-audit.mjs reads, so the numbers are the ones the tab would show.
//
//   node tools/best-settings.mjs --data DIR --nse DIR --config config.py --views views.json [--out best.json]
//
// views.json: [{name, kind, market, chan, asset, coins, period ('all', 'month', ...) or from / to, btc, mv,
//   tgt, hold, sl, early, stop, part, trail, lvl, lvlOff, tl, mode ('quick' | 'deep' | 'all'), rank ('steady', the
//   tab's default, | 'tot' | 'avg' | 'pct' | 'pf' | 'rf'), off: [setting ids to keep as they are, default chan + mkt + type like the tab]}] - the view keys as
//   signals-audit's combos.
import fs from 'node:fs';
import { openSnapshot } from './snapshot-page.mjs';

const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
const views = JSON.parse(fs.readFileSync(arg('views'), 'utf8'));
const OUT = arg('out');
const { page, errs, settle, close } = await openSnapshot({ data: arg('data'), nse: arg('nse'), config: arg('config') });
const out = {};
for (const v of views) {
  await page.evaluate(c => {
    const u = state.ui;
    Object.assign(u, {
      sigKind: c.kind, sigChan: c.chan || '', sigMkt: 'all', sigMarket: c.market || '', sigAsset: c.asset || '', sigCoins: c.coins || '', sigCoinRank: c.coinRank || 'cap', sigCoinPicks: c.picks || ['BTC', 'ETH', 'SOL'],
      sigPeriod: c.period ? { mode: c.period, from: '', to: '' } : { mode: 'custom', from: c.from || '2000-01-01', to: c.to || '2099-12-31' }, sigDay: '',
      mktFilter: c.btc || '', mvFilter: c.mv || '', sigTgt: c.tgt || '', sigWide: c.wide || 0, sigHold: c.hold || 'tp', sigNoFee: !!c.nofee, sigLvl: c.lvl || '', sigLvlOff: c.lvlOff || [], sigTlType: c.tl || '', sigSec: 'best', sigEarly: c.early || 0,
      bsOpt: { v: 2, mode: c.mode || 'deep', rank: c.rank || 'steady', off: c.off || ['chan', 'mkt', 'type'] }
    });
    u.sigSl = Object.assign({ mode: '', gap: 0.75, pct: 1 }, c.sl || {});
    u.sigStop = Object.assign({ mode: 'off', beAt: 1, shAt: 1, shTo: 0.75, beAtP: 1, shAtP: 1, shToP: 0.5 }, c.stop || {});
    u.sigTrail = Object.assign({ on: false, step: 0.25, gap: 0.25, stepP: 0.25, gapP: 0.25 }, c.trail || {});
    u.sigPart = Object.assign({ q: 0, at: 1, atP: 0.5, beQ: 0 }, c.part || {});
    sigFixCoins = true; save(); renderSignalsTable();
  }, v);
  await settle();
  const t0 = Date.now();
  const r = await page.evaluate(async () => {
    await bsRun();
    const r = BS.res;
    if (!r || r.err || r.tooFew) return { err: r ? r.err || 'too few alerts: ' + r.universe : 'no result' };
    const st = s => s && s.n ? { n: s.n, tot: +s.tot.toFixed(2), avg: +s.avg.toFixed(3), win: +s.win.toFixed(1), pf: s.pf >= 1e9 ? 'inf' : s.pf == null ? null : +s.pf.toFixed(2), dd: s.dd == null ? null : +s.dd.toFixed(2), totPct: s.totPct == null ? null : +s.totPct.toFixed(1) } : { n: 0 };
    const txt = list => list.map(x => x.label + ' ' + x.text).join(' · ');
    return {
      view: (document.getElementById('sigBestView') || {}).innerText || '', universe: r.universe, mode: r.mode, every: r.every || null, evals: r.evals, secs: r.secs, notes: r.notes, minN: r.minN,
      best: { settings: txt(r.combo.lines), changes: txt(r.combo.diff || []), all: st(r.combo.st), older60: st(r.combo.tr), newest40: st(r.combo.te), sameTrades: r.combo.same, noDifference: r.combo.vary },
      yours: st(r.cur),
      fairTest: { settings: txt(r.oos.lines), older60: st(r.oos.train), newest40: st(r.oos.test), verdict: bsVerdict(r).text },
      luck: r.rnd,
      top: r.top.slice(0, 10).map(t => ({ changes: txt(t.diff) || 'your settings', all: st(t.st), older60: st(t.tr), newest40: st(t.te), sameTrades: t.same, noDifference: t.vary })),
      near: r.near.map(d => ({ setting: d.label, opts: d.opts.map(o => (o.now ? '*' : '') + o.label + ' ' + (o.st && o.st.n ? o.st.tot.toFixed(1) + 'R/' + o.st.n : '-')).join(', ') })),
      data: r.data, inPeriod: (document.getElementById('sigBestPer') || {}).innerText || '',
      phases: r.phases ? { why: r.phases.why || '', switch: r.phases.sw || null, rows: r.phases.rows.map(x => ({ day: x.k, alerts: x.alerts, best: st(x.best), yours: st(x.cur), few: !!x.few,
        pick: x.pick ? { changes: txt(x.pick.diff), all: st(x.pick.st), older60: st(x.pick.tr), newest40: st(x.pick.te) } : null,
        fairTest: x.fair ? { settings: txt(x.fair.lines), older60: st(x.fair.train), newest40: st(x.fair.test), verdict: x.v.badge } : null })) } : null
    };
  });
  r.wall = Math.round((Date.now() - t0) / 1000);
  out[v.name] = r;
  if (r.err) console.log(v.name + ': ' + r.err);
  else {
    console.log(`${v.name}: ${r.universe} alerts, ${r.mode}, best = ${v.rank || 'steady'}, ${r.evals} mixes in ${r.wall}s | best ${r.best.all.tot}R on ${r.best.all.n} (${r.best.all.avg}R a trade) | fair test ${r.fairTest.newest40.avg ?? '-'}R a trade on the newest 40% | ${r.best.changes}`);
    if (r.phases && r.phases.rows.length) r.phases.rows.forEach(x => console.log(`   ${x.day}: ${x.alerts} alerts | best mix ${x.best.tot ?? 0}R/${x.best.n} | yours ${x.yours.tot ?? 0}R/${x.yours.n} | own best ${x.pick ? x.pick.all.tot + 'R/' + x.pick.all.n + ' (' + x.pick.changes + ')' : '-'} | fair ${x.fairTest && x.fairTest.newest40.n ? x.fairTest.newest40.avg + 'R/' + x.fairTest.newest40.n : '-'} ${x.fairTest ? x.fairTest.verdict : ''}`));
    if (r.phases && r.phases.switch) console.log(`   switch by day, fair: ${r.phases.switch.tot.toFixed(2)}R/${r.phases.switch.n} vs one setting ${r.phases.switch.one.tot.toFixed(2)}R/${r.phases.switch.one.n} -> ${r.phases.switch.better}`);
  }
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
}
if (errs.length) console.log('page errors:\n  ' + errs.slice(0, 10).join('\n  '));
await close();
