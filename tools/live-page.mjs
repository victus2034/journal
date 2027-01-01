// Opens the journal (index.html of this checkout) in headless Chromium on your real data, the way
// your own device would: signed in to the sync repo, reading GitHub itself. For jobs that need the
// journal's own numbers without a person at the screen (tools/weekly-summary.mjs).
//
// It can only read: automatic sync is off and every request that is not a GET is refused here,
// so nothing this page does can change journal.json or the bot's settings.
//
//   token         a GitHub token that can read the sync repo (in an Action: github.token)
//   file          journal.json from the sync repo
//   answer        for a test with no GitHub: (url) => { status, contentType, body } or null to let it through
//   now           for a test: the page's clock starts here (ms)
//   viewport, phone, tablet, dark   the screen: its size, a phone or tablet (touch) instead of a laptop, dark mode (else light)
//   CHROMIUM_PATH the browser, when Playwright's own is not installed
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

export async function openLive({ file, token, repo, branch = 'main', answer = null, now = 0, viewport = { width: 1440, height: 900 }, phone = false, tablet = false, dark = false, env = process.env }) {
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The page sets its own look; only the money's currency matters here (the wallet is in rupees).
  journal.ui = { allCur: 'INR' };
  journal.sync = { token, repo, branch, auto: false, lastAt: '', lastSha: '' };

  const base = 'http://127.0.0.1:8123/';   // no server: the page is handed over below
  const proxy = env.HTTPS_PROXY || env.https_proxy;
  const browser = await chromium.launch({ executablePath: env.CHROMIUM_PATH || undefined, proxy: proxy ? { server: proxy } : undefined });
  const close = () => browser.close();
  try {
    // The journal counts days in lakky's time.
    const ctx = await browser.newContext({ timezoneId: 'Asia/Kolkata', viewport, isMobile: phone || tablet, hasTouch: phone || tablet });
    await ctx.route('**/*', r => {
      const u = r.request().url();
      if (u.startsWith(base)) return u === base ? r.fulfill({ contentType: 'text/html; charset=utf-8', path: path.join(ROOT, 'index.html') }) : r.fulfill({ status: 404, body: '' });
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET' };
      if (answer && r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      if (!/^(GET|HEAD|OPTIONS)$/.test(r.request().method())) return r.abort();
      const a = answer && answer(new URL(u), r.request().headers());
      return a ? r.fulfill({ status: a.status || 200, headers: { ...cors, 'content-type': a.contentType || 'text/plain; charset=utf-8' }, body: a.body }) : r.continue();
    });
    await ctx.addInitScript(([own, s, dark]) => {
      if (location.origin + '/' === own && !localStorage.getItem('tapeAndTarget.v2')) localStorage.setItem('tapeAndTarget.v2', s);
      if (location.origin + '/' === own && dark) localStorage.setItem('tapeAndTarget.theme', 'dark');
    }, [base, JSON.stringify(journal), dark]);
    if (now) await ctx.addInitScript(by => {
      const Real = Date, at = () => Real.now() + by;
      window.Date = new Proxy(Real, { construct: (D, args, target) => Reflect.construct(D, args.length ? args : [at()], target), apply: () => new Real(at()).toString(), get: (D, key) => key === 'now' ? at : Reflect.get(D, key) });
    }, now - Date.now());
    const page = await ctx.newPage(), errors = [];
    // The home-screen app on an iPhone runs under the clock and the bar at the bottom.
    if (phone) await (await ctx.newCDPSession(page)).send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
    page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
    page.on('dialog', d => d.dismiss());
    await page.goto(base, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => typeof tgtReady !== 'undefined' && tgtReady && signalsLoaded, null, { timeout: 60000 });
    return { page, errors, close };
  } catch (e) { await close(); throw e; }
}

// Waits until the page has nothing left to read (alerts, BTC prices, candles, results), three looks in
// a row. false when it is still reading after `ms`: say so rather than trust the numbers.
export async function settled(page, ms = 240000, every = 700) {
  const end = Date.now() + ms;
  let quiet = 0;
  while (Date.now() < end) {
    const busy = await page.evaluate(() => !!(tgtBusy || slcBusy || mktLoading || mvLoading || dcxPending() || botReadBusy || botHistBusy || botSetBusy || /^Loading/.test(oldNote())));
    quiet = busy ? 0 : quiet + 1;
    if (quiet >= 3) return true;
    await page.waitForTimeout(every);
  }
  return false;
}
