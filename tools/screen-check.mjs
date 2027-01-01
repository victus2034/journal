// The weekly screen check (lakky, 2026-12-31): opens every page of the journal on the real data the way it is
// opened on a laptop in dark mode, a laptop in light mode and a phone, taps what can be tapped, and warns the
// phone about what a person would trip over. Started after a white-on-white list and an empty Day's trades page
// were found by hand: both only show on a fresh open or on a page nobody had looked at.
//
// Runs in the sync repo (its .github/workflows/screen-check.yml, Sundays). Reads only: openLive refuses every
// request that is not a GET, and the page it taps on is thrown away afterwards.
//
//   node tools/screen-check.mjs journal.json [--prev screen_check.json] [--out screen_check.json] [--send] [--only dark] [--part home]
//        (GITHUB_TOKEN, SYNC_DIR = clone of the sync repo: reading it off GitHub's API uses up the live bot's allowance)
//
// What it looks for (kind):
//   error   the page stopped on an error           bad    broken text (NaN, undefined ...)
//   empty   a page that opens to nothing           dead   a button that changes nothing
//   list    a drop-down with unreadable options    dim    text too close to its background
//   cut     text cut off or outside the screen     wide   the page scrolls sideways
//   name    a control with no name for a screen reader
// screen_check.json is { at, checks }, the shape of number_check.json, so Settings shows both in one card.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openLive, settled } from './live-page.mjs';
import { ODD } from './number-check-page.mjs';
import { openClone } from './sync-clone.mjs';
import { pushConfig, sendPush } from './push.mjs';

// Tapped on a laptop and on the phone (its menus and folds are its own); light is only looked at, on a 13-14 inch laptop's width:
// there the bars of a table had no room and vanished, which a wide screen never showed (Jan 2027).
export const SCREENS = {
  dark: { name: 'laptop, dark', dark: true, viewport: { width: 1520, height: 800 } },
  light: { name: 'small laptop, light', taps: false, viewport: { width: 1366, height: 768 } },
  phone: { name: 'phone, dark', taps: true, dark: true, phone: true, viewport: { width: 390, height: 800 } },
  // Held upright, looked at only: wider than a phone, narrower than the laptop layout (Jan 2027: no check had opened one).
  tablet: { name: 'iPad, light', taps: false, tablet: true, viewport: { width: 820, height: 1180 } }
};
export const PARTS = ['home', 'analysis', 'calculator', 'settings', 'zone', 'fib', 'trendline', 'auto'];
export const KINDS = [['error', 'Pages open without an error'], ['empty', 'Every page has something on it'], ['dead', 'Every button does something'], ['bad', 'No broken text'], ['list', 'Drop-down lists can be read'],
  ['dim', 'Text can be read on its background'], ['cut', 'No text cut off'], ['wide', 'No page scrolls sideways'], ['clock', 'Nothing under the phone\'s clock'], ['zoom', 'Boxes the iPhone does not zoom in on'], ['name', 'Every button has a name']];

// One look at what is on the screen now: [{ kind, what }].
function look(odd) {
  const out = [], seen = new Set(), W = innerWidth, memo = {}, cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const put = (kind, what) => { const k = kind + what; if (!seen.has(k)) { seen.add(k); out.push({ kind, what }); } };
  const rgb = s => memo[s] || (cv.clearRect(0, 0, 1, 1), cv.fillStyle = '#000', cv.fillStyle = s, cv.fillRect(0, 0, 1, 1), memo[s] = cv.getImageData(0, 0, 1, 1).data);
  const lum = c => { const f = [0, 1, 2].map(i => { const x = c[i] / 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }); return .2126 * f[0] + .7152 * f[1] + .0722 * f[2]; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const over = (c, a, b) => [0, 1, 2].map(i => c[i] * a + b[i] * (1 - a));
  const back = e => {   // the colour behind an element, null on a gradient or picture
    const L = [];
    for (; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage !== 'none') return null; const c = rgb(s.backgroundColor); if (c[3]) L.push(c); if (c[3] === 255) break; }
    return L.reverse().reduce((b, c) => over(c, c[3] / 255, b), [255, 255, 255]);
  };
  const re = new RegExp(odd), walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walk.nextNode())) {
    const t = n.textContent.replace(/\s+/g, ' ').trim(), e = n.parentElement;
    if (!t || /^(SCRIPT|STYLE|OPTION|NOSCRIPT|TITLE)$/.test(e.tagName) || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const g = document.createRange(); g.selectNodeContents(n);
    const r = g.getBoundingClientRect();
    if (r.width < 3) continue;
    const say = t.slice(0, 50), s = getComputedStyle(e);
    if (re.test(t) || /\$\{/.test(t)) put('bad', say);
    const b = back(e);
    if (b && /[A-Za-z0-9]/.test(t) && !e.closest(':disabled,[aria-disabled="true"]')) {
      const c = rgb(s.color); let a = c[3] / 255;
      for (let q = e; q; q = q.parentElement) a *= +getComputedStyle(q).opacity;
      if (ratio(over(c, a, b), b) < 2.5) put('dim', say);
    }
    let box = null;
    for (let q = e; q && q !== document.body; q = q.parentElement) { const o = getComputedStyle(q); if (o.overflowX !== 'visible') { box = [q, o]; break; } if (o.position === 'fixed') break; }
    if (box) { const q = box[0].getBoundingClientRect(); if (/hidden|clip/.test(box[1].overflowX) && box[1].textOverflow !== 'ellipsis' && q.width > 5 && (r.right > q.right + 3 || r.left < q.left - 3)) put('cut', say); }
    else if (r.right > W + 3 && r.left < W) put('cut', say);
  }
  // A bar with no room: its figure stands over the next column.
  document.querySelectorAll('.bk-b b').forEach(b => { const c = b.closest('td'); if (c && b.checkVisibility() && (b.getBoundingClientRect().right > c.getBoundingClientRect().right + 3 || b.parentElement.clientWidth < 24)) put('cut', 'the bar of ' + b.textContent.trim()); });
  // A control in lakky's words, never its name in the code: the words beside it on the page.
  const beside = q => {
    const own = q.labels && q.labels[0] && q.labels[0].innerText;
    let near = own || '';
    for (let e = q, i = 0; !near && e && i < 4; e = e.parentElement, i++) for (let b = e.previousElementSibling; b && !near; b = b.previousElementSibling) if (b.tagName !== 'SELECT' && b.checkVisibility()) near = b.innerText || '';
    near = near.replace(/\s+/g, ' ').trim().slice(0, 40);
    return (({ BUTTON: 'a button', A: 'a link', SELECT: 'the list' })[q.tagName] || 'the box') + (near ? ' beside "' + near + '"' : '');
  };
  if (document.documentElement.scrollWidth > W + 1) put('wide', 'the page');
  // An iPhone: the strip under its clock (the home-screen app runs under it), and boxes under 16px, which zoom the page in when tapped.
  if (W < 640 && matchMedia('(pointer: coarse)').matches) {
    const p = document.createElement('div'); p.style.cssText = 'position:fixed;top:0;visibility:hidden;height:env(safe-area-inset-top)'; document.body.append(p); const top = p.getBoundingClientRect().height; p.remove();
    for (const q of document.querySelectorAll('button,a,select,input,h1,h2,h3,p,b')) { const r = q.getBoundingClientRect(); if (r.width && q.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && r.top + scrollY < top - 2 && r.bottom + scrollY > 0) put('clock', (q.innerText || q.getAttribute('aria-label') || 'a button').trim().slice(0, 40)); }
    for (const q of document.querySelectorAll('input,select,textarea')) if (!/checkbox|radio|range|color|file|button|submit|hidden/.test(q.type) && q.checkVisibility() && parseFloat(getComputedStyle(q).fontSize) < 16) put('zoom', beside(q));
  }
  for (const q of document.querySelectorAll('select')) {
    if (!q.checkVisibility()) continue;
    const name = q.getAttribute('aria-label') || beside(q), o = q.options[0];
    if (!o) { put('list', name + ': nothing in it'); continue; }
    // An open list is drawn by the system and never shows in a picture: read the option's own colours. A clear
    // background means the system's own, white unless the list says it is dark.
    // What a closed list shows can be cut off too.
    const on = q.options[q.selectedIndex], z = getComputedStyle(q); cv.font = `${z.fontWeight} ${z.fontSize} ${z.fontFamily}`;
    if (on && z.textOverflow !== 'ellipsis' && cv.measureText(on.text).width + (parseFloat(z.letterSpacing) || 0) * on.text.length > q.clientWidth - parseFloat(z.paddingLeft) - parseFloat(z.paddingRight) + 4) put('cut', on.text.slice(0, 50));
    const s = getComputedStyle(o), c = rgb(s.backgroundColor), b = c[3] ? over(c, c[3] / 255, [255, 255, 255]) : /dark/.test(s.colorScheme) ? [40, 40, 40] : [255, 255, 255];
    if (ratio(rgb(s.color), b) < 3) put('list', name + ': its options cannot be read');
  }
  for (const q of document.querySelectorAll('button,a[href],select,input')) {
    if (q.type === 'hidden' || !q.checkVisibility({ visibilityProperty: true }) || !q.getBoundingClientRect().width) continue;
    if (!(q.innerText || q.getAttribute('aria-label') || q.getAttribute('aria-labelledby') || q.title || (q.labels && q.labels[0] && q.labels[0].innerText) || q.placeholder || '').trim()) put('name', beside(q));
  }
  return out;
}

// The buttons that open a page inside a page: one mark per part of the journal (Backtest report, Breakdowns and Trade frequency have their own;
// until v.489 only the first was known, so the pages behind the others were never opened).
const PAGES = '[data-vwb],[data-cx],[data-bkb],[data-fq]';

// Settings of the page itself, which show nothing but their own mark: how many processor cores a search uses.
const QUIET = /^bsLanesSet\(/;

// Walks one part of the journal on an open page. out: [{ kind, where, what }]. until: stop at this time (ms).
export async function walkPart(h, part, { until = Infinity, taps = true, patience = 20000 } = {}) {
  const { page } = h, out = [], seen = new Set();
  let pages = 0, tapped = 0, late = false, errs = h.errors.length;
  const put = (kind, where, what) => { const k = kind + '|' + what; if (!seen.has(k)) { seen.add(k); out.push({ kind, where, what }); } };
  // A price that never comes (a source is down) keeps the page reading: wait for that once, not at every tap.
  const rest = async () => { await page.waitForTimeout(100); if (!(await settled(page, patience, 60))) patience = Math.min(patience, 1200); };
  const over = () => (Date.now() > until ? late = true : false);
  const errors = where => { for (; errs < h.errors.length; errs++) put('error', where, h.errors[errs]); };
  const main = { home: '#view-dashboard', analysis: '#view-analysis', calculator: '#view-calculator', settings: '#view-data' }[part] || '#view-signals';
  // What a page shows, to see whether a tap changed anything: its words, its charts and what is pressed.
  const shown = () => page.evaluate(r => { const v = document.querySelector(r); return v.innerText + [...v.querySelectorAll('svg path')].map(p => p.getAttribute('d')).join() + [...v.querySelectorAll('canvas')].filter(c => c.checkVisibility()).map(c => c.toDataURL().length).join() + [...v.querySelectorAll('input,select')].map(i => i.value + i.checked).join(); }, main);
  const look1 = async where => { for (const x of await page.evaluate(look, ODD.source).catch(e => [{ kind: 'error', what: e.message.slice(0, 120) }])) put(x.kind, where, x.what); };
  const see = async where => {
    pages++; await look1(where);
    // Under the row of page buttons there has to be something.
    const under = await page.evaluate(([r, P]) => {
      const v = document.querySelector(r), bar = [...v.querySelectorAll(P)].filter(b => b.checkVisibility()).pop(), top = bar ? bar.getBoundingClientRect().bottom : v.getBoundingClientRect().top;
      if ([...v.querySelectorAll('canvas,svg')].some(c => c.checkVisibility() && c.getBoundingClientRect().height > 60)) return 999;
      let n = 0, t; const w = document.createTreeWalker(v, 4);
      while (n < 60 && (t = w.nextNode())) { if (!t.textContent.trim() || !t.parentElement.checkVisibility()) continue; const g = document.createRange(); g.selectNodeContents(t); if (g.getBoundingClientRect().top >= top) n += t.textContent.trim().length; }
      return n;
    }, [main, PAGES]);
    if (under < 25) put('empty', where, 'opens to nothing');
    errors(where);
  };
  // Every switch on the page: tap one of its other choices, look for a change, and put it back.
  const press = async where => {
    if (!taps) return;
    const L = await page.evaluate(([r, P]) => {
      // A button is known by what it does: its onclick, or its data- mark.
      window.__scKey = b => b.getAttribute('onclick') || [...b.attributes].filter(a => a.name.startsWith('data-')).map(a => a.name + '=' + a.value).join();
      const key = window.__scKey, on = b => b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-selected') === 'true' || b.classList.contains('on'), sets = new Map();
      for (const b of document.querySelectorAll(r + ' button')) if (b.checkVisibility() && !b.disabled && key(b) && !b.matches(P) && !b.closest('.sig-panel') && (b.hasAttribute('aria-pressed') || b.closest('.pl-seg')) && !/save|remove|delete|clear|search|find|send|import|publish|to bot|\b0$/i.test(b.innerText.trim())) { const p = b.parentElement; sets.set(p, (sets.get(p) || []).concat(b)); }
      return [...sets.values()].map(S => ({ was: key(S.find(on) || S[0]), n: ((S.find(on) || S[0]).innerText.match(/ (\d+)$/) || [])[1], one: S.filter(on).length === 1, go: S.filter(b => !on(b)).map(b => ({ c: key(b), t: (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 30) })) }));
    }, [main, PAGES]);
    const hit = c => page.evaluate(([r, c]) => { const b = [...document.querySelectorAll(r + ' button')].find(b => b.checkVisibility() && window.__scKey(b) === c); if (b) b.click(); return !!b; }, [main, c]);
    for (const s of L) {
      if (!s.one) continue;   // several at once, or none: a filter, not a switch
      for (const b of s.go.slice(0, 8)) {
        if (over() || pressed.has(b.c)) continue;
        pressed.add(b.c);
        const a = await shown();
        if (!(await hit(b.c))) continue;
        tapped++; await rest();
        // "Not checked 27" beside "All 27": the same rows, so nothing has to change.
        const same = s.n !== undefined && (b.t.match(/ (\d+)$/) || [])[1] === s.n;
        if (!same && await shown() === a && !QUIET.test(b.c)) put('dead', where, b.t);
        await look1(where + ' > ' + b.t);   // what the choice shows is looked at too, not only that something changed
        errors(where + ' > ' + b.t);
      }
      await hit(s.was); await rest();
    }
  };
  const pressed = new Set();
  // The folded lines of a page, opened.
  const folds = async at => {
    const opened = await page.evaluate(r => {
      let n = 0;
      for (; n < 30; n++) { const x = [...document.querySelectorAll(r + ' [data-vwf][aria-expanded="false"]')].find(b => b.checkVisibility() && !b.__seen); if (!x) break; x.__seen = 1; x.click(); }
      for (const d of document.querySelectorAll(r + ' details:not([open])')) if (d.checkVisibility() && !d.matches('.c2-dd,.menu')) { d.open = true; n++; }
      return n;
    }, main);
    if (opened) { await rest(); await see(at); }
  };
  // The page buttons of a section, one after the other, each with its folded lines opened.
  const views = async where => {
    const buttons = () => page.evaluate(([r, P]) => [...document.querySelectorAll(r + ' :is(' + P + ')')].filter(b => b.checkVisibility()).map(b => { const a = [...b.attributes].find(a => P.includes('[' + a.name + ']')); return { q: `[${a.name}="${a.value}"]`, t: b.innerText.replace(/\s+/g, ' ').trim().slice(0, 30) }; }), [main, PAGES]);
    const V = await buttons(), done = new Set();
    if (!V.length) { await see(where); await press(where); await folds(where); return; }
    // A button can bring a second row of them (Backtest report > When > By year): those are opened next.
    for (let v; (v = V.shift());) {
      if (over()) return;
      if (done.has(v.q)) continue;
      done.add(v.q);
      const at = v.at || where + ' > ' + v.t;
      await page.evaluate(([r, q]) => { const b = [...document.querySelectorAll(r + ' ' + q)].find(b => b.checkVisibility()); if (b) b.click(); }, [main, v.q]);
      await rest(); await see(at); await press(at);
      for (const n of (await buttons()).reverse()) if (!done.has(n.q) && !V.some(x => x.q === n.q)) V.unshift({ ...n, at: at + ' > ' + n.t });
      await folds(at);
    }
  };
  const each = async (get, set, name) => { for (const x of await page.evaluate(get)) { if (over()) return; await page.evaluate(set, x.k); await rest(); await views(name + ' > ' + x.t); } };

  if (part === 'home') {
    // As it opens, before anything is tapped: this is where the last bugs were.
    await rest(); await see('Home, just opened');
    await page.evaluate(() => switchTab('dashboard')); await rest(); await views('Home');
  } else if (part === 'analysis') {
    await page.evaluate(() => switchTab('analysis')); await rest();
    await each(() => AN_SECS.map(x => ({ k: x.k, t: x.label })), k => setAnSec(k), 'Analysis');
  } else if (part === 'settings') {
    await page.evaluate(() => switchTab('data')); await rest();
    await each(() => SET_SECS.map(x => ({ k: x.k, t: x.label })), k => { setSetSec(k); document.querySelectorAll('#view-data details').forEach(d => { d.open = true; }); }, 'Settings');
  } else if (part === 'calculator') {
    await page.evaluate(() => switchTab('calculator')); await rest(); await views('Calculator');
  } else {
    await page.evaluate(k => { switchTab('signals'); setSigKind(k); }, part); await rest();
    if (part === 'auto') await each(() => [0, 1, 2].map(k => ({ k, t: ['Now', 'Results', 'Setup'][k] })), k => c2BotGrp(k), 'Auto trade');
    else await each(() => sigSecList().map(x => ({ k: x.k, t: x.label })), k => setSigSec(k), { zone: 'S/R', fib: 'Fib', trendline: 'Trendline' }[part]);
  }
  return { out, pages, tapped, late };
}

// found: [{ screen, part, out, pages, tapped, late }] -> the file. The same trouble on two screens is one line. A trouble keeps
// its first day, so one that was reported is not reported again until it has been gone for a week.
const bare = s => s.replace(/\d[\d,.]*/g, '#');
// What is wrong, in words (lakky's coordinator, 2026-12-31: the first message named boxes as the code does and never said what was wrong).
const SAY = { error: () => 'gives an error', empty: () => 'opens empty', dead: w => `the button "${w}" does nothing`, bad: w => `broken text: "${w}"`, list: w => w, dim: w => `"${w}" is too faint to read`,
  cut: w => `"${w}" is cut off`, wide: () => 'the page slides sideways', clock: w => `"${w}" is under the phone's clock`, zoom: w => `tapping ${w} makes the iPhone zoom in`, name: w => `${w} has no name for a screen reader (nothing you can see)` };
// S/R, Fib and Trendline are one page with three lists of alerts: the same trouble on them is one line.
const TABS = ['S/R', 'Fib', 'Trendline'], split = w => { const a = w.split(' > '); return TABS.includes(a[0]) ? [a[0], a.slice(1).join(' > ')] : ['', w]; };
export function report(found, prev, now) {
  const was = {}, by = {};
  for (const c of (prev && prev.checks) || []) for (const k of c.keys || []) was[k.id] = k.since;
  for (const f of found) for (const x of f.out) {
    const [tab, page] = split(x.where), id = x.kind + '|' + bare(page) + '|' + bare(x.what), o = by[id] || (by[id] = { id, kind: x.kind, page, what: x.what, tabs: [], on: [], since: was[id] || now });
    if (tab && !o.tabs.includes(tab)) o.tabs.push(tab);
    if (!o.on.includes(f.screen)) o.on.push(f.screen);
  }
  const all = new Set(found.map(f => f.screen)).size;
  const L = Object.values(by), pages = found.reduce((s, f) => s + f.pages, 0), tapped = found.reduce((s, f) => s + f.tapped, 0);
  // Page: what is wrong (where, when not on all).
  const say = x => (x.tabs.length ? TABS.filter(t => x.tabs.includes(t)).join(', ') + (x.page ? ' > ' : '') : '') + x.page + ': ' + SAY[x.kind](x.what) + (x.on.length < all ? ' (' + x.on.join('; ') + ')' : '');
  const checks = KINDS.map(([k, title]) => { const T = L.filter(x => x.kind === k); return { group: 'Screens', title, n: pages, bad: T.map(say), since: T.length ? Math.min(...T.map(x => x.since)) : null, keys: T.map(x => ({ id: x.id, since: x.since })) }; });
  const left = found.filter(f => f.late || !f.pages).map(f => f.part + ' (' + f.screen + ')');
  checks.push({ group: 'Screens', title: 'Every page was looked at', n: pages, bad: left.length ? ['not finished: ' + left.join(', ')] : [], since: left.length ? now : null, keys: [] });
  // The error's own text is for the run's log; a missing name can't be seen, so it stays on the card and off the phone.
  return { at: new Date(now * 1000).toISOString(), pages, tapped, checks, fresh: L.filter(x => !was[x.id] && x.kind !== 'name').map(say), errors: L.filter(x => x.kind === 'error').map(x => x.page + ': ' + x.what) };
}
export function screenMessage(r) {
  if (!r.fresh.length) return null;
  const n = r.fresh.length, L = r.fresh.slice(0, 6).map(x => '• ' + x); if (n > 6) L.push(`+ ${n - 6} more`);
  return { title: `Journal check: ${n} small fault${n === 1 ? '' : 's'} on the pages`, message: 'Nothing for you to do: Claude fixes these in the next Sunday audit.\n' + L.join('\n') + '\nFull list: Settings → Connections → Number check.', tags: ['mag'] };
}

// Opens the journal afresh for every screen and part, `lanes` at a time.
export async function checkScreens(open, { screens = Object.keys(SCREENS), parts = PARTS, lanes = 2, minutes = 12, say = () => {}, taps = true } = {}) {
  const jobs = parts.flatMap(p => screens.map(s => ({ s, p }))), found = [];
  await Promise.all(Array.from({ length: lanes }, async () => {
    for (let j; (j = jobs.shift());) {
      const f = { screen: SCREENS[j.s].name, part: j.p, out: [], pages: 0, tapped: 0, late: false }, t = Date.now();
      let h = null;
      try { h = await open(SCREENS[j.s]); Object.assign(f, await walkPart(h, j.p, { until: t + minutes * 60e3, taps: taps && SCREENS[j.s].taps !== false })); }
      catch (e) { f.late = true; say(`${j.p}, ${f.screen}: ${String(e.message).slice(0, 200)}`); }
      finally { if (h) await h.close(); }
      say(`${j.p}, ${f.screen}: ${f.pages} pages, ${f.tapped} buttons, ${f.out.length} found, ${Math.round((Date.now() - t) / 1000)}s${f.late ? ', NOT FINISHED' : ''}`);
      found.push(f);
    }
  }));
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ''; }, file = process.argv[2], list = v => v ? v.split(',') : undefined;
  let prev = null; try { prev = JSON.parse(fs.readFileSync(arg('--prev'), 'utf8')); } catch (e) { /* the first run */ }
  const repo = process.env.GITHUB_REPOSITORY || 'victus2034/trading-journal', answer = process.env.SYNC_DIR ? openClone(process.env.SYNC_DIR, repo).answer : null;
  const found = await checkScreens(({ name, taps, ...o }) => openLive({ file, token: process.env.GITHUB_TOKEN, repo, answer, ...o }), { screens: list(arg('--only')), parts: list(arg('--part')), say: console.log });
  const r = report(found, prev, Math.floor(Date.now() / 1000));
  if (!r.pages) { console.log('::error::The journal did not open: nothing was checked'); process.exit(1); }
  console.log(`${r.pages} pages, ${r.tapped} buttons`); r.checks.forEach(c => { console.log((c.bad.length ? 'LOOK ' : 'ok   ') + c.title); c.bad.forEach(b => console.log('     ' + b)); });
  r.errors.forEach(e => console.log('error: ' + e)); delete r.errors;
  if (arg('--out')) fs.writeFileSync(arg('--out'), JSON.stringify(r));
  const m = screenMessage(r), cfg = pushConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (m) console.log(m.title + '\n' + m.message);
  if (m && cfg && cfg.problems && process.argv.includes('--send')) { const why = await sendPush(cfg, m); console.log(why ? '::warning::Not sent: ' + why : 'Sent.'); }
}
