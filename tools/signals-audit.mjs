// Runs the journal's own Signals tab on a saved snapshot of real data and writes what it shows,
// for tools/signals-retest.py to check alert by alert (lakky, 2026-11-23: "do a backtest of all the
// alerts and make sure it matches with the backtest of journal with all conditions").
//
// The snapshot: the scanner's alert files and the Delta candles the tab reads, taken at one moment
// (victus-indicator-strategy research/signals_parity_data.py, part signals-parity of
// bitunix_research.yml), the NSE job's candle files (the sync repo's nse-candles branch) and the
// scanner's config.py (its watchlist). Every request the page makes is answered from those files,
// with the page's clock at the snapshot's moment, so the tab sees exactly what the retest sees.
//
//   node tools/signals-audit.mjs --data DIR --nse DIR --config config.py --combos combos.json --out app.json
//
// DIR: state/<file>.gz, candles/<SYM>_<res>.json.gz, products.json, meta.json ({end}).
// combos.json: [{name, kind, ...}] as tools/signals-retest.py reads them.
// app.json: {combo name: {rows: {alert key: [R or null, filled true/false/null]}, strip: {...}}}.
import fs from 'node:fs';
import { openSnapshot } from './snapshot-page.mjs';

const arg = k => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
const OUT = arg('out');
const combos = JSON.parse(fs.readFileSync(arg('combos'), 'utf8'));
const only = arg('only');
const { page, errs, busy, reads, close } = await openSnapshot({ data: arg('data'), nse: arg('nse'), config: arg('config'), from: arg('from'), dcx: process.argv.includes('--dcx') });
const out = fs.existsSync(OUT) && arg('resume') ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
let done = 0;
for (const c of combos) {
  if (only && !new RegExp(only).test(c.name)) continue;
  if (out[c.name]) { done++; continue; }
  const t0 = Date.now();
  await page.evaluate(c => {
    const u = state.ui;
    Object.assign(u, {
      sigKind: c.kind, sigChan: c.chan || '', sigMkt: 'all', sigMarket: c.market || '', sigAsset: c.asset || '', sigCoins: c.coins || '', sigCoinRank: c.coinRank || 'cap', sigCoinPicks: c.picks || ['BTC', 'ETH', 'SOL'],
      sigPeriod: c.period ? { mode: c.period, from: '', to: '' } : { mode: 'custom', from: c.from || '2000-01-01', to: c.to || '2099-12-31' }, sigDay: '',
      mktFilter: c.btc || '', mvFilter: c.mv || '', mktTf: c.btcTf || '1d', sigCap: c.cap || 0, sigCapWin: c.capWin || '1d', sigOne: !!c.one, sigSkipTiny: !!c.skipTiny,
      sigTgt: c.tgt || '', sigWide: c.wide || 0, sigHold: c.hold || 'tp', sigNoFee: !!c.nofee, sigLvl: c.lvl || '', sigLvlOff: c.lvlOff || [], sigTlType: c.tl || '', sigSec: 'edge', sigEarly: c.early || 0
    });
    u.sigSl = Object.assign({ mode: '', gap: 0.75, pct: 1 }, c.sl || {});
    u.sigStop = Object.assign({ mode: 'off', beAt: 1, shAt: 1, shTo: 0.75, beAtP: 1, shAtP: 1, shToP: 0.5 }, c.stop || {});
    u.sigTrail = Object.assign({ on: false, step: 0.25, gap: 0.25, stepP: 0.25, gapP: 0.25 }, c.trail || {});
    u.sigPart = Object.assign({ q: 0, at: 1, atP: 0.5, beQ: 0 }, c.part || {});
    save(); renderSignalsTable();
  }, c);
  // Until the tab's own reads settle and a redraw asks for nothing more.
  for (let i = 0, quiet = 0; i < 4000; i++) {
    await page.waitForTimeout(150);
    if (await busy()) { quiet = 0; continue; }
    if (++quiet < 2) continue;
    const r0 = reads();
    await page.evaluate(() => renderSignalsTable());
    await page.waitForTimeout(250);
    if (reads() === r0 && !(await busy())) break;
    quiet = 0;
  }
  const d = await page.evaluate(() => withOutcomeCache(() => inSigScope(() => {
    const strip = {};
    const one = e => e ? e.textContent.replace(/\u2212/g, '-').replace(/\s+/g, ' ').trim() : '', T = {}, S = {};
    document.querySelectorAll('#plHead .pl-kpi>div').forEach(d => { T[one(d.querySelector('.pl-l'))] = [one(d.querySelector('b')), one(d.querySelector('.pl-s'))]; });
    if (T.Trades) {
      // The Summary view holds the fills and the price move.
      state.ui.plCx = 'sum'; state.ui.sigSec = 'report'; renderAll();
      document.querySelectorAll('#plSumT tbody tr').forEach(r => { S[one(r.cells[0])] = [one(r.cells[1]), one(r.cells[2])]; });
      const f = (S['Fill rate'] || ['', ''])[1].replace(/,/g, '').match(/^(\d+) filled (\d+) not$/) || (S['Fill rate'] || ['', ''])[1].match(/(\d+)\D+(\d+)/) || [];
      const w = (T['Win rate'] || ['', ''])[1].match(/^(\d+) W · (\d+) L/) || [], put = (k, val, sub) => { strip[k] = { val, sub: sub || '' }; };
      put('Alerts', (T.Trades[1].match(/^of (\d+) alert/) || ['', T.Trades[0]])[1]);
      put('Filled', f[1], f[2] + ' no fill');
      put('Win rate', T['Win rate'][0], w[1] + 'W / ' + w[2] + 'L');
      put('Total R', T['Net result'][0] + (S['Price move'] && /%/.test(S['Price move'][0]) ? ' (' + S['Price move'][0] + ')' : ''));
      put('Average R', T['Avg trade'][0]);
      put('Profit factor', T['Profit factor'][0]);
      put('Max drawdown', T['Max drawdown'][0], 'worst run: ' + (parseInt(T['Losing streak'][0], 10) || 0) + ' loss');
    }
    const rows = {};
    sigView.pairs.forEach(pr => { const o = outcomeOf(pr), k = pr.signal.key; rows[k] = [o ? o.r : null, tgtFilled(pr), o ? (o.label || pr.signal.outcome || '') : '']; });
    return { n: sigView.pairs.length, dup: sigView.pairs.length - Object.keys(rows).length, rows, strip,
      banner: (document.getElementById('sigNotFinal') || {}).innerText || '', empty: sigView.empty ? sigView.empty.why : '',
      ui: { coins: state.ui.sigCoins, chan: state.ui.sigChan, market: state.ui.sigMarket, tgt: state.ui.sigTgt } };
  })));
  out[c.name] = d;
  done++;
  console.log(`${done}/${combos.length} ${c.name}: ${d.n} alerts${d.dup ? ', ' + d.dup + ' DUPLICATE KEYS' : ''}, ${((Date.now() - t0) / 1000).toFixed(1)}s${d.banner ? ' | ' + d.banner : ''}`);
  if (done % 10 === 0) fs.writeFileSync(OUT, JSON.stringify(out));
}
fs.writeFileSync(OUT, JSON.stringify(out));
if (errs.length) console.log('page errors:\n  ' + errs.slice(0, 10).join('\n  '));
await close();
