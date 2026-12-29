// Temporary: Safari's engine (WebKit) and Chromium at iPhone widths.
import fs from 'node:fs'; import path from 'node:path'; import { webkit, chromium } from 'playwright'; import { start, ROOT } from './server.mjs';
const OUT = path.join(ROOT, 'shift-out/pw'); fs.mkdirSync(OUT, { recursive: true });
const s = await start(0), base = 'http://127.0.0.1:' + s.address().port + '/', res = [], nap = ms => new Promise(r => setTimeout(r, ms));
const SEC = ['overview', 'alerts', 'report', 'demo', 'est', 'real', 'best', 'fall', 'lp', 'edge', 'mix', 'vsme', 'market'];
const P = [['home', "switchTab('dashboard')"], ...SEC.map(k => ['signals ' + k, "state.ui.sigKind='trendline';switchTab('signals');setSigSec('" + k + "')"]), ['auto', "c2Go('auto')"], ...['overview', 'demo', 'size', 'trades', 'market', 'ai', 'report'].map(k => ['analysis ' + k, "c2Go('signals');switchTab('analysis');setAnSec('" + k + "')"]), ...['quick', 'calculator', 'ladder', 'planner'].map(k => ['calc ' + k, "switchTab('calculator');calcUpdate({view:'" + k + "'})"]), ...['books', 'bot', 'connect', 'backup', 'about'].map(k => ['settings ' + k, "openSettings('" + k + "')"])];
async function run(name, type, v, w) {
  const b = await type.launch(), ctx = await b.newContext({ viewport: { width: w, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Asia/Kolkata' }), page = await ctx.newPage(), tag = name + ' ' + v + ' ' + w, errs = [];
  const m = async t => { const x = await page.evaluate(t => __m(t), t); res.push({ run: tag, ...x }); return x; }, shot = n => page.screenshot({ path: path.join(OUT, [name, v, w, n].join('-') + '.png') });
  page.on('pageerror', e => errs.push(e.message)); page.on('dialog', d => d.dismiss());
  // An iPhone can still report the sideways width while it turns back: __stale plays that.
  await page.addInitScript(() => { const g = Object.getOwnPropertyDescriptor(window, 'innerWidth').get; Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => window.__stale || g.call(window) }); });
  try {
    await page.goto(base + '?v=' + v); await page.evaluate(() => __sample()); await nap(400); await m('best, opened'); await shot('1-opened');
    await page.setViewportSize({ width: 852, height: w }); await nap(500); await m('sideways'); await shot('2-sideways');
    await page.setViewportSize({ width: w, height: 852 }); await nap(500); await m('turned back'); await shot('3-turned-back');
    await page.setViewportSize({ width: 852, height: w }); await nap(500);
    await page.evaluate(() => { window.__stale = 852; }); await page.setViewportSize({ width: w, height: 852 }); await nap(60); await page.evaluate(() => { window.__stale = 0; }); await nap(700);
    await m('turned back, late width'); await shot('4-late-width');
    for (const [n, go] of P) { await page.evaluate(go); await nap(200); await page.evaluate(() => { const c = document.getElementById('c2PickSig'); scrollTo(300, 0); }); await nap(30); const a = await m('late width, ' + n); }
    await page.setViewportSize({ width: w, height: 851 }); await nap(500);
    for (const [n, go] of P) { await page.evaluate(go); await nap(200); await page.evaluate(() => scrollTo(300, 0)); await nap(30); await m('swiped, ' + n); }
  } catch (e) { errs.push('stopped: ' + e.message.slice(0, 300)); }
  if (errs.length) res.push({ run: tag, errs }); await b.close();
}
const jobs = []; for (const v of fs.existsSync(path.join(ROOT, 'old.html')) ? ['old', 'new'] : ['old']) for (const [n, t, ws] of [['webkit', webkit, [320, 375, 393, 430]], ['chromium', chromium, [393]]]) ws.forEach(w => jobs.push([n, t, v, w]));
await Promise.all([0, 1, 2, 3].map(async () => { while (jobs.length) await run(...jobs.shift()); }));
fs.writeFileSync(path.join(OUT, 'pw.json'), res.map(x => JSON.stringify(x)).join('\n')); s.close();
