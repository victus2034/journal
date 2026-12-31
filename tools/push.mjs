// Phone alerts, sent by the Delta and CoinDCX imports (lakky, 22 Nov: "phone push alerts").
//
// The journal's Settings → Connections → Phone alerts card turns them on: it
// makes a long random topic for ntfy (a free push service, no account), which
// the ntfy app on the phone subscribes to, and saves it in journal.json as
// `push` with the alert types picked there. The imports read it and, after
// they saved what they found, send one alert per kind:
//   trades    trades that opened (CoinDCX) and closed (Delta trades, CoinDCX transactions with a P&L)
//   money     Delta deposits / withdrawals the import logged; CoinDCX wallet
//             money no trade explains, two runs in a row
//   problems  an import failing two runs in a row, then once when it works again
//   updates   a new version of the journal is live on its page (the CoinDCX import looks, about every 15 minutes)
//   searches  a Best settings search in the journal starting and ending (search-alert.mjs, not the imports)
// ntfy.sh passes them to Apple's push service, so an iPhone gets them with the
// app closed. Anyone who knows the topic could read them, so it is long and
// random, and the journal can make a new one.
//
// What each import remembers between runs (an outage already reported, CoinDCX
// wallet money not explained yet, the newest journal version told) is `pushSent` in journal.json, which the
// journal carries as it is. Without `push` nothing here sends or writes anything.
//
//   NTFY_URL       where alerts go (https://ntfy.sh; tests point it at a fake)
//   JOURNAL_PAGE   the journal's page (tests point it at a fake)

const TOPIC_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function pushConfig(data, env = process.env) {
  const p = data && data.push;
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.on === false || !TOPIC_RE.test(String(p.topic || ''))) return null;
  return {
    topic: String(p.topic), base: String(env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, ''),
    trades: p.trades !== false, money: p.money !== false, problems: p.problems !== false, searches: p.searches !== false, updates: p.updates !== false
  };
}

// One alert. Never throws: an alert that can't go out must not fail the import.
// Returns '' when sent, else why not.
export async function sendPush(cfg, msg) {
  const body = { topic: cfg.topic, title: String(msg.title).slice(0, 120), message: String(msg.message || msg.title).slice(0, 1500), priority: msg.priority || 3 };
  if (msg.tags && msg.tags.length) body.tags = msg.tags;
  if (msg.delay) body.delay = msg.delay;       // delivered later ("15m") ...
  if (msg.seq) body.sequence_id = msg.seq;     // ... unless one with the same id replaces it, or dropPush takes it back
  // ntfy busy or not reached: asked twice more. The rows are saved by now, so no later run would tell it.
  let why = '';
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(r => setTimeout(r, i * RETRY_MS));
    why = await postPush(cfg, body);
    if (!why || /answered 4(?!29|08)/.test(why)) break;
  }
  return why;
}
const RETRY_MS = Number(process.env.PUSH_RETRY_MS) || 3000;
async function postPush(cfg, body) {
  try {
    const r = await fetch(cfg.base + '/', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'victus-journal-import' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    return r.ok ? '' : `ntfy answered ${r.status}`;
  } catch (e) { return `could not reach ntfy (${String((e && e.message) || e).slice(0, 80)})`; }
}
// Takes back a message that is still waiting (sent with seq and delay).
export async function dropPush(cfg, seq) {
  try {
    const r = await fetch(`${cfg.base}/${cfg.topic}/${seq}`, { method: 'DELETE', headers: { 'User-Agent': 'victus-journal-import' }, signal: AbortSignal.timeout(10000) });
    return r.ok ? '' : `ntfy answered ${r.status}`;
  } catch (e) { return `could not reach ntfy (${String((e && e.message) || e).slice(0, 80)})`; }
}
export async function sendAll(cfg, alerts) {
  const out = [];
  for (const a of alerts) {
    const why = await sendPush(cfg, a);
    // A closed trade comes a second time 10 minutes later (ntfy holds it): on 31 Dec ntfy took a stop hit at 20:30 and the
    // iPhone never showed it. Nothing tells a sender whether the phone got it, so the money ones are not left to one try.
    const late = a.repeat ? await sendPush(cfg, { ...a, title: 'Again: ' + a.title, delay: '10m' }) : '';
    if (a.repeat) out.push(late ? `its repeat was not set: ${late}` : 'its repeat comes in 10 minutes');
    out.push(why ? `phone alert "${a.title}" not sent: ${why}` : `phone alert sent: ${a.title}`);
  }
  return out;
}

// ---- what each import remembers ----
export function sentOf(data, key) {
  const s = data && data.pushSent && typeof data.pushSent === 'object' && !Array.isArray(data.pushSent) ? data.pushSent[key] : null;
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
}
// Saves this import's part; true when it changed. `updatedAt` stays even when
// nothing is left, so a device's older copy never wins a merge and brings it back.
export function setSent(data, key, next) {
  const tidy = {};
  Object.keys(next).forEach(k => {
    const v = next[k];
    if (v && typeof v === 'object') { if (Object.keys(v).length) tidy[k] = v; } else if (v) tidy[k] = v;
  });
  if (JSON.stringify(tidy) === JSON.stringify(sentOf(data, key))) return false;
  const o = {};
  const cur = data.pushSent && typeof data.pushSent === 'object' && !Array.isArray(data.pushSent) ? data.pushSent : {};
  Object.keys(cur).forEach(k => { if (k !== key && k !== 'updatedAt') o[k] = cur[k]; });
  if (Object.keys(tidy).length) o[key] = tidy;
  o.updatedAt = new Date().toISOString();
  data.pushSent = o;
  return true;
}

// ---- the alerts ----
const SYM = { USD: '$', INR: '₹' };
// "+$1.20" / "−₹63.00"; unsigned: "₹63.00".
export function money(v, cur, unsigned) {
  const a = Math.abs(v), d = a > 0 && a < 0.01 ? 4 : 2;
  return (unsigned ? '' : v < 0 ? '−' : '+') + (SYM[cur] || '') + a.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
const num6 = v => String(Number(Number(v).toPrecision(6)));
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }

// lines: [{ label, pnl }] in one currency; CoinDCX's also { price, why, r, auto, part } (trade-alerts.mjs).
export function tradesAlert(name, lines, cur) {
  if (!lines.length) return null;
  const total = lines.reduce((s, x) => s + x.pnl, 0), shown = lines.slice(0, 6).map(x => [`${x.label} ${money(x.pnl, cur)}`, [x.why, x.price ? 'at ' + num6(x.price) : ''].filter(Boolean).join(' '), typeof x.r === 'number' ? `${x.r < 0 ? '−' : '+'}${Math.abs(x.r).toFixed(2)}R` : '', x.auto ? 'Auto' : ''].filter(Boolean).join(' · '));
  if (lines.length > 6) shown.push(`+ ${lines.length - 6} more`);
  const what = lines.every(x => x.part) ? (lines.length === 1 ? 'part of a trade' : `part of ${lines.length} trades`) : plural(lines.length, 'trade');
  return { title: `${name}: ${what} closed, ${money(total, cur)}`, message: shown.join('\n'), repeat: true, tags: [total >= 0 ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'] };
}
// lines: [{ label, side 'buy' | 'sell' | '', qty, price, sl, auto }]
export function openedAlert(name, lines) {
  if (!lines.length) return null;
  const shown = lines.slice(0, 6).map(x => [x.label + (x.side ? ` ${x.side === 'buy' ? 'Buy' : 'Sell'} ${num6(x.qty)} at ${num6(x.price)}` : ''), x.sl ? 'SL ' + num6(x.sl) : '', x.auto ? 'Auto' : ''].filter(Boolean).join(' · '));
  if (lines.length > 6) shown.push(`+ ${lines.length - 6} more`);
  return { title: `${name}: ${plural(lines.length, 'trade')} opened`, message: shown.join('\n'), tags: ['inbox_tray'] };
}
// moves: [{ amount (+ in, − out), date 'YYYY-MM-DD' }]
export function movesAlert(name, moves, cur) {
  if (!moves.length) return null;
  const day = d => { const t = new Date(d + 'T00:00:00Z'); return isFinite(t) ? t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : d; };
  const one = m => `${m.amount >= 0 ? 'Deposit' : 'Withdrawal'} ${money(m.amount, cur)} · ${day(m.date)}`;
  const shown = moves.slice(0, 6).map(one);
  if (moves.length > 6) shown.push(`+ ${moves.length - 6} more`);
  return {
    title: moves.length === 1 ? `${name}: ${one(moves[0]).replace(/ · .*$/, '').toLowerCase()}` : `${name}: ${plural(moves.length, 'deposit / withdrawal', 'deposits / withdrawals')}`,
    message: shown.join('\n') + '\nAdded to Money in / out in the journal.', tags: ['moneybag']
  };
}
// An import failing two runs in a row is one alert; the first run that works after it is another.
// prevNote: the reason the last run left in journal.json; note: this run's (or '').
export function outageStep(cfg, was, prevNote, note, name) {
  const down = !!(was && was.down);
  if (note && prevNote && !down && cfg.problems) {
    return { down: true, alert: { title: `${name} import is failing`, message: `${note}\nNew trades and the wallet don't come in until this is fixed.`, tags: ['warning'], priority: 4 } };
  }
  if (!note && down) {
    return { down: false, alert: cfg.problems ? { title: `${name} import works again`, message: 'New trades and the wallet are coming in again.', tags: ['white_check_mark'] } : null };
  }
  return { down: down && cfg.problems, alert: null };
}

// ---- a new version of the journal (lakky, 31 Dec: "also alert when new update is pushed") ----
// Read from the page itself, not from GitHub's merges, so the alert means the new version really opens.
// The last version told is looked up in the page's own What's new list, by number or else by pull request, so it doesn't
// matter how versions are numbered, and an older page coming back tells nothing.
const pageVersion = html => (html.match(/<meta name="app-version" content="([\w.-]{1,40})"/) || [])[1] || '';
const shortVer = v => v.replace(/^\d{4}-\d\d-\d\d(?=\.\d+$)/, '');   // "2026-12-31.486" is v.486
// { v, pr, titles of the updates since `seen` { v, pr }, newest first }; null when there is nothing to note or the page
// can't be read (the next run looks again). The page is 4 MB: the rest is read only when its first bytes say a new version.
export async function readLiveVersion(seen, env = process.env) {
  const url = env.JOURNAL_PAGE || 'https://victus2034.github.io/journal/';
  const get = async headers => { const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) }); return r.ok ? r.text() : ''; };
  try {
    const head = pageVersion(await get({ Range: 'bytes=0-4095', 'Accept-Encoding': 'identity' }));
    if (!head || head === seen.v) return null;
    const html = await get({}), v = pageVersion(html);
    const list = [...html.matchAll(/^\s*\{ v: '([\w.-]+)', pr: (\d+), title: '((?:[^'\\]|\\.)*)'/gm)].map(m => ({ v: m[1], pr: Number(m[2]), title: m[3].replace(/\\(.)/g, '$1') }));
    if (!list.length || list[0].v !== v) return null;
    let at = 0;
    if (seen.v) { at = list.findIndex(x => x.v === seen.v); if (at < 0) at = list.findIndex(x => x.pr === seen.pr); }
    return at < 0 ? null : { v, pr: list[0].pr, titles: list.slice(0, at).map(x => x.title) };
  } catch (e) { return null; }
}
// Notes the version in journal.json; { moved, alert }. The first look, a new number alone, and a look with the switch off only note it.
export function updateStep(data, cfg, live) {
  if (!live) return { moved: false, alert: null };
  const moved = setSent(data, 'app', { v: live.v, pr: live.pr }), T = live.titles;
  if (!moved || !T.length || !cfg.updates) return { moved, alert: null };
  const shown = T.slice(0, 6).map(t => T.length > 1 ? '• ' + t : t);
  if (T.length > 6) shown.push(`+ ${T.length - 6} more`);
  return { moved, alert: { title: `Journal updated to v${shortVer(live.v)}`, message: shown.concat('It is live: close the journal and open it again to get it.').join('\n'), tags: ['sparkles'] } };
}
