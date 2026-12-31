// The page half of the daily number check (tools/number-check.mjs): opens every tab of the journal on the real
// data and writes down the numbers it shows, as a person would read them. Read off the screen on purpose, not
// from the code behind it: "63 skipped" was right in the code and wrong on the page (lakky, 2026-12-24).
//
// readNumbers(page, settle, { say, walk }) -> { counts, sums, tabs, errors }
//   counts: [{ what, grows, values: [{ per, n, of }] }] the same number at longer and longer periods; of = how
//           many alerts that period has. grows: false when the page itself says why it stays the same.
//   sums:   [{ what, parts, total }] numbers that must add up.
//   tabs:   [{ tab, odd: [broken text found] }] (walk: false leaves these out)
// settle(): resolves once the page has stopped reading, false when it gave up waiting: `late` counts those. The page is only looked at: nothing is saved or sent.

// As a script: node tools/number-check-page.mjs journal.json page.json (GITHUB_TOKEN, GITHUB_REPOSITORY, SYNC_DIR = clone of the sync repo)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PER = [['1m', '1 month'], ['3m', '3 months'], ['12m', '12 months'], ['all', 'All']];
// What a broken number looks like on screen.
export const ODD = /\bNaN\b|\bundefined\b|\bInfinity\b|\[object |Invalid Date|\bnull%?\b/;

const at0 = (r, k) => (r.b.find(x => x.k === k) || { n: 0 }).n;

export async function readNumbers(page, settle, { say = () => {}, walk = true } = {}) {
  const out = { counts: [], sums: [], tabs: [], errors: [], late: 0 }, wait = settle;
  settle = async () => { if ((await wait()) === false) out.late++; };
  const tab = async t => { await page.evaluate(t => switchTab(t), t); await settle(); };
  // ---- Auto trade: skipped, traded, every alert ----
  await page.evaluate(() => { switchTab('signals'); setSigKind('auto'); });
  await settle();
  const skip = { what: 'Auto trade, Skipped', grows: true, values: [] }, rec = { what: 'Auto trade, Recent alerts', grows: true, values: [] };
  for (const [k, per] of PER) {
    const at = async view => { await page.evaluate(([k, view]) => { vwSet('bot', view); botSetPeriod(k); }, [k, view]); await settle(); };
    // Every alert of the period the live strategies are for, counted from the alerts themselves.
    await at('skip');
    const of = await page.evaluate(() => {
      const live = state.ui.botLive || {}, cu = (live.custom || []).filter(Boolean), r = sigPeriodRange(), inR = d => (!r.from || d >= r.from) && (!r.to || d <= r.to);
      const kinds = [...new Set(cu.map(x => x.kind))], gold = { XAUUSD: 1, XAGUSD: 1 };
      // only when no strategy picks coins, types, levels or weekdays itself: then all alerts of its kind are its own
      const plain = kinds.length && cu.every(x => ['coins', 'tl', 'levels', 'dow'].every(f => !(x[f] || []).length)) && !['breaks', 'touches', 'fib', 'trend'].some(f => (live.config || {})[f]);
      // one candle through two lines is one alert on this page (v.440), so its copies are left out here too
      const off = kinds.includes('trendline') ? sigTwins().off : new Set();
      const L = state.signals.filter(g => !off.has(g.id) && kinds.includes(g.kind) && String(g.timeframe || '').toLowerCase() === '1d' && !/\.NS$/.test(g.symbol) && inR(g.date));
      return { plain, n: L.filter(g => !(gold[g.symbol] && cu.every(x => x.asset === 'crypto'))).length };
    });
    const s = await page.evaluate(() => {
      const chip = document.querySelector('#botSkipCats [data-botskipcat=""]'), m = chip && /([\d,]+)/.exec(chip.textContent), since = (document.getElementById('botSkipSince') || {}).textContent || '';
      return { n: m ? +m[1].replace(/,/g, '') : 0, says: /log starts on \d/.test(since) };
    });
    if (s.says) skip.grows = false;
    skip.values.push({ per, n: s.n, of: of.n });
    await at('recent');
    const r = await page.evaluate(() => {
      const b = [...document.querySelectorAll('#sigBot [data-botrec]')].map(x => ({ k: x.getAttribute('data-botrec'), n: (/([\d,]+)/.exec(x.textContent) || [])[1] })).filter(x => x.n).map(x => ({ k: x.k, n: +x.n.replace(/,/g, '') }));
      const w = /(?:Reading prices:|prices for) ([\d,]+) alert/.exec((document.getElementById('sigBot') || {}).innerText || '');
      return { b, wait: w ? +w[1].replace(/,/g, '') : 0 };
    });
    if (r.b.length) {
      const all = (r.b.find(x => !x.k) || {}).n;
      rec.values.push({ per, n: all, of: of.n });
      if (of.plain) out.sums.push({ what: 'Auto trade alerts, ' + per, parts: [at0(r, 'took'), at0(r, 'skip'), r.wait], total: of.n });
    }
    say(`auto ${per}: skipped ${s.n}, recent ${JSON.stringify(r)}, alerts ${of.n}`);
  }
  out.counts.push(skip, rec);
  // ---- Fib / Trendline / S/R: alerts by period ----
  for (const [kind, name] of [['fib', 'Fib'], ['trendline', 'Trendline']]) {
    const x = { what: name + ' alerts', grows: true, values: [] };
    await page.evaluate(k => setSigKind(k), kind); await settle();
    for (const [k, per] of PER) { await page.evaluate(k => setSigPeriod(k), k); await settle(); x.values.push(await page.evaluate(([per, kind]) => { const r = sigPeriodRange(), n = state.signals.concat(s20On() ? rlSigs() : []).filter(g => g.kind === kind && (!r.from || g.date >= r.from) && (!r.to || g.date <= r.to)).length; return { per, n: sigView.pairs.length, of: n }; }, [per, kind])); }
    say(name + ' ' + JSON.stringify(x.values)); out.counts.push(x);
  }
  if (!walk) return out;
  // ---- every view of every tab ----
  const scan = async name => { const odd = await page.evaluate(src => { const re = new RegExp(src, 'g'), t = document.querySelector('main') ? document.querySelector('main').innerText : document.body.innerText; return [...t.matchAll(re)].slice(0, 3).map(m => t.slice(Math.max(0, m.index - 25), m.index + 20).replace(/\s+/g, ' ').trim()); }, ODD.source); out.tabs.push({ tab: name, odd }); };
  const views = async name => {
    await scan(name);
    const V = await page.evaluate(() => [...document.querySelectorAll('.cx-sw [aria-pressed]')].filter(b => b.getClientRects().length).map(b => { const a = ['data-cx', 'data-bkb', 'data-vwb', 'data-setview'].find(x => b.hasAttribute(x)); return a ? { q: '[' + a + '="' + b.getAttribute(a) + '"]', l: b.textContent.trim() } : null; }).filter(Boolean));
    for (const v of V) {
      const ok = await page.evaluate(q => { const b = [...document.querySelectorAll('.cx-sw ' + q)].find(x => x.getClientRects().length); if (b) b.click(); return !!b; }, v.q);
      if (ok) { await page.waitForTimeout(250); await scan(name + ', ' + v.l); }
    }
  };
  for (const t of ['dashboard', 'journal', 'analysis', 'calculator', 'data']) if (await page.evaluate(t => !!document.getElementById('view-' + t), t)) { await tab(t); await views(t[0].toUpperCase() + t.slice(1)); }
  await tab('signals');
  for (const [k, n] of [['auto', 'Auto trade'], ['zone', 'S/R'], ['fib', 'Fib'], ['trendline', 'Trendline']]) { await page.evaluate(k => setSigKind(k), k); await settle(); await views(n); }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { openLive, settled } = await import('./live-page.mjs'), { openClone } = await import('./sync-clone.mjs');
  const { page, errors, close } = await openLive({ file: process.argv[2], token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY, answer: openClone(process.env.SYNC_DIR, process.env.GITHUB_REPOSITORY).answer });
  const r = await readNumbers(page, () => settled(page), { say: x => console.log(x) });
  r.errors = errors;
  fs.writeFileSync(process.argv[3], JSON.stringify(r));
  console.log(`${r.tabs.length} views read${r.late ? ', still reading ' + r.late + ' times' : ''}`);
  await close();
}
