// CoinDCX candles for the Signals tab, run by GitHub Actions in the journal's sync repo
// (.github/workflows/dcx-candles.yml there, every hour).
//
// lakky, 2026-12-10: "delta makes some random candles so avoid for now". A 30-day check of
// 45 coins (victus-indicator-strategy research/candle_source_compare.py, part
// candle-compare) found Delta's 15m candles with 32.6 bad wicks and 328 flat candles per
// 1,000; CoinDCX, Bitunix and OKX agree with each other (~0.02% close gap, <0.25 bad wicks
// per 1,000). He picked CoinDCX. CoinDCX doesn't answer web pages (no CORS), so this job
// reads its candles and publishes them as the sync repo's "dcx-candles" branch (one commit,
// no history). The journal reads them there with its sync token, like the NSE candles.
//
// Files (flat, so the branch's top tree lists them all):
//   BASE.15m.YYYY-MM.json  that UTC month's closed 15m candles (a past month never changes)
//   BASE.1d.json           every closed UTC day since CoinDCX's first (2021)
//   index.json             { v, builtAt, starts, coins: { BASE: { pair, from, first, last, d1First, d1Last } } }
// BASE is the scanner's name without "USD" (BTC, 1000PEPE); the pair is B-BASE_USDT.
// Each data file: { v, sym, res, s: [[open time (s), open, high, low, close], ...] }, oldest first.
// first / last: open times (s) of the first / last 15m candle kept; last + 900 is the
// moment the coin's candles reach (the journal reads nothing past it).
//
// Each run starts from the last run's files (the workflow checks out index.json, the 1d
// files and the two newest months) and asks CoinDCX only from each coin's last candle on;
// a failed read keeps what was there. A coin new to the list is read from STARTS on.
//
// Environment:
//   DCX_CANDLES_DIR            where the files go (default ./dcx-candles)
//   DCX_BASE, SCANNER_BASE     tests point these at fakes
//   DCX_ONLY                   comma list of bases (a test run)
// Before CoinDCX (lakky, 2026-12-26: "increase the size from 3years to 6 years start from 2020 jan"): CoinDCX's futures candles
// start in 2023, so each coin's older months come once from Binance's public spot archive (its S3 bucket): 15m from STARTS.old15,
// daily from the coin's first day there. index.json's per-coin `bn` = the open time (s) of the first CoinDCX candle: everything
// before it is Binance's. The month the two meet in is one file, Binance's candles up to `bn`, CoinDCX's from it.
//
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const env = process.env;
const DCX_BASE = (env.DCX_BASE || 'https://public.coindcx.com').replace(/\/+$/, '');
const SCANNER_BASE = (env.SCANNER_BASE || 'https://raw.githubusercontent.com/victus2034/victus-indicator-strategy').replace(/\/+$/, '');
const BN_BASE = (env.BN_BASE || 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision').replace(/\/+$/, '');
const DAY = 86400, M15 = 900;
// 15m: two months before the first alert the journal has (1 Apr 2023 since v.299, lakky 2026-12-13:
// "increase the backtest data from 2 years to 4 years"; CoinDCX's 15m start ~Apr 2023): the BTC 4h
// trend warms up on 40 candles and a 4H candle SL looks back 300 candles (50 days).
// 1d: from CoinDCX's first day (a 1W candle SL looks back 300 weeks).
export const STARTS = { '15m': '2023-02-01', '1d': '2021-01-01' };
// Coins first read before STARTS moved back were read from here: their older months are read once
// (backfill), and index.json's per-coin `from` then says how far back a coin was asked.
const OLD_15M_START = '2024-11-01';
// Binance's 15m from here (BTC's 4h trend and a 1D candle SL warm up before the first alert, 1 Jan 2020).
const BN_15M_START = '2019-11';
// Names that were another coin before (LIT was Litentry until Jan 2025, PUMP another token until Jul 2025): only candles from
// the present coin's first CoinDCX day count, and nothing is fetched from before it. The scanner's COINDCX_CANDLE_STARTS.
export const COIN_STARTS = { LIT: '2026-03-17', PUMP: '2025-11-05' };
const sec = d => Date.parse(d + 'T00:00:00Z') / 1000;
export const monthOf = t => new Date(t * 1000).toISOString().slice(0, 7);

// ---- the coins: the scanner's crypto list plus every crypto symbol it has alerted on ----
export function baseOf(sym) {
  const s = String(sym || '').toUpperCase().split(/[\/:]/)[0].replace(/^B-/, '').replace(/_?USDT?$/, '');
  return /^[A-Z0-9]+$/.test(s) ? s : '';
}
export function configCoins(py) {
  const m = String(py || '').match(/^CRYPTO_WATCHLIST\s*(?::[^=\n]*)?=\s*\[([\s\S]*?)^\]/m);
  return m ? [...m[1].matchAll(/^\s*"([A-Z0-9]+)"/gm)].map(x => baseOf(x[1])).filter(Boolean) : [];
}
export function recordCoins(texts) {
  const out = new Set();
  texts.forEach(t => String(t || '').split(/\r?\n/).forEach(l => {
    if (!l.includes('"crypto"')) return;
    try { const r = JSON.parse(l); if (/^crypto$/i.test(r.market || '')) { const b = baseOf(r.symbol); if (b) out.add(b); } } catch (e) {}
  }));
  return [...out];
}

// ---- CoinDCX ----
// One read: rows [t (s), o, h, l, c] oldest first, closed candles only (CoinDCX also sends
// the one forming now). Busy / server error: asked again, twice.
async function dcx(pair, res, from, to, now) {
  const url = DCX_BASE + '/market_data/candlesticks?pair=' + encodeURIComponent(pair) + '&from=' + from + '&to=' + to + '&resolution=' + (res === '1d' ? '1D' : '15') + '&pcode=f';
  const size = res === '1d' ? DAY : M15;
  for (let i = 0; ; i++) {
    const r = await fetch(url);
    if ((r.status === 429 || r.status >= 500) && i < 2) { await new Promise(go => setTimeout(go, 2000 * (i + 1))); continue; }
    if (!r.ok) throw new Error('CoinDCX ' + r.status + ' for ' + pair + ' ' + res);
    const j = await r.json().catch(() => null), rows = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : null);
    if (!rows) throw new Error('CoinDCX: bad reply for ' + pair + ' ' + res);
    return clean(rows.map(k => {
      let t = +k.time; if (t > 1e11) t = Math.floor(t / 1000);
      return [t, +k.open, +k.high, +k.low, +k.close];
    }).filter(r => r[0] % size === 0 && r[0] + size <= now));
  }
}
// Pure: good prices only, high/low widened over open/close, one row per time, oldest first.
export function clean(rows) {
  const m = new Map();
  rows.forEach(r => { if (r.length === 5 && r.every(v => isFinite(v)) && r.slice(1).every(v => v > 0)) m.set(r[0], [r[0], r[1], Math.max(r[1], r[2], r[3], r[4]), Math.min(r[1], r[2], r[3], r[4]), r[4]]); });
  return [...m.values()].sort((a, b) => a[0] - b[0]);
}
// Everything from `from` to now, CHUNK candles a read.
const CHUNK = 2000;
async function readAll(pair, res, from, now) {
  const size = res === '1d' ? DAY : M15, out = [];
  for (let t = from; t + size <= now; t += CHUNK * size) out.push(...await dcx(pair, res, t, Math.min(now, t + CHUNK * size), now));
  return clean(out);
}

// ---- Binance's archive, for the years before CoinDCX ----
// One small zip holds one CSV. Pure: the zip's bytes -> its text.
export function unzipOne(buf) {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip');
  const c = buf.readUInt32LE(e + 16), how = buf.readUInt16LE(c + 10), size = buf.readUInt32LE(c + 20), at = buf.readUInt32LE(c + 42);
  const from = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28), part = buf.subarray(from, from + size);
  return (how === 0 ? part : zlib.inflateRawSync(part)).toString('utf8');
}
// 1000PEPE is 1,000 PEPE there: the name and what its prices are multiplied by.
export function bnName(base) { const m = /^(1000)([A-Z]+)$/.exec(base); return m ? [m[2] + 'USDT', 1000] : [base + 'USDT', 1]; }
// Pure: the CSV -> rows [t (s), o, h, l, c]. Binance writes the time in ms (us since 2025).
export function bnRows(csv, x) {
  return clean(csv.split('\n').filter(l => /^\d/.test(l)).map(l => { const v = l.split(','), t = +v[0]; return [t > 1e14 ? t / 1e6 : t / 1e3, +(v[1] * x).toPrecision(12), +(v[2] * x).toPrecision(12), +(v[3] * x).toPrecision(12), +(v[4] * x).toPrecision(12)]; }));
}
async function bnGet(url) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (i >= 2 || (r.status < 500 && r.status !== 429)) throw new Error('Binance ' + r.status + ' for ' + url.replace(BN_BASE, ''));
    } catch (e) { if (i >= 2 || /^Binance 4/.test(e.message)) throw e; }
    await new Promise(go => setTimeout(go, 1000 * (i + 1)));
  }
}
// Every candle Binance has of a coin from month `from` on, before `until` (s).
async function bnAll(base, res, from, until) {
  const [sym, x] = bnName(base), pre = 'data/spot/monthly/klines/' + sym + '/' + res + '/';
  const keys = [...(await bnGet(BN_BASE + '?prefix=' + pre + '&max-keys=1000')).toString('utf8').matchAll(/<Key>([^<]+-(\d{4}-\d{2})\.zip)<\/Key>/g)]
    .filter(m => m[2] >= from && m[2] <= monthOf(until - 1)).map(m => m[1]), out = [];
  for (let i = 0; i < keys.length; i += 6) (await Promise.all(keys.slice(i, i + 6).map(k => bnGet(BN_BASE + '/' + k)))).forEach(b => { for (const r of bnRows(unzipOne(b), x)) out.push(r); });
  return clean(out).filter(r => r[0] < until);
}
// A coin's older months, once. c: its index entry (changed here only when all of it came in).
export async function backfill(dir, b, c) {
  const first = c.first, d1 = c.d1First || first, f1 = b + '.15m.' + monthOf(first) + '.json', fd = b + '.1d.json';
  const [m15, days] = await Promise.all([bnAll(b, '15m', BN_15M_START, first), bnAll(b, '1d', '2017-01', d1)]);
  const months = byMonth(m15), meet = months[monthOf(first)];
  if (meet && !fs.existsSync(file(dir, f1))) throw new Error(f1 + ' not checked out');
  if (days.length && !fs.existsSync(file(dir, fd))) throw new Error(fd + ' not checked out');
  Object.keys(months).forEach(m => { const f = b + '.15m.' + m + '.json'; write(dir, f, b, '15m', clean(months[m].concat(rowsOf(readJson(dir, f))))); });
  if (days.length) { write(dir, fd, b, '1d', clean(days.concat(rowsOf(readJson(dir, fd))))); c.d1First = Math.min(d1, days[0][0]); }
  if (m15.length) c.first = m15[0][0];
  c.bn = first;
  return m15.length;
}

// ---- files ----
const file = (dir, f) => path.join(dir, f);
function readJson(dir, f) { try { return JSON.parse(fs.readFileSync(file(dir, f), 'utf8')); } catch (e) { return null; } }
export const rowsOf = j => (j && Array.isArray(j.s) ? j.s.filter(r => Array.isArray(r) && r.length === 5) : []);
export const write = (dir, f, sym, res, s) => fs.writeFileSync(file(dir, f), JSON.stringify({ v: 1, sym, res, s }));
// Pure: rows split by UTC month.
export function byMonth(rows) {
  const out = {};
  rows.forEach(r => { (out[monthOf(r[0])] = out[monthOf(r[0])] || []).push(r); });
  return out;
}

export async function main(nowMs = Date.now()) {
  const dir = path.resolve(env.DCX_CANDLES_DIR || 'dcx-candles'), now = Math.floor(nowMs / 1000);
  fs.mkdirSync(dir, { recursive: true });
  const get = async f => { const r = await fetch(SCANNER_BASE + '/' + f); return r.ok ? r.text() : ''; };
  const [py, ...texts] = await Promise.all(['main/config.py', 'scanner-runtime-state/fib_trendline_alert_records.jsonl', 'scanner-runtime-state/fibtl_rebuild_records.jsonl', 'scanner-runtime-state/fibtl_rebuild_2025_records.jsonl', 'scanner-runtime-state/fibtl_rebuild_2023_records.jsonl'].map(get));
  let coins = [...new Set(['BTC', ...configCoins(py), ...recordCoins(texts)])].sort();
  if (env.DCX_ONLY) coins = env.DCX_ONLY.split(',').map(baseOf).filter(Boolean);
  const old = readJson(dir, 'index.json'), idx = { v: 1, builtAt: '', starts: STARTS, coins: Object.assign({}, old && old.coins) };
  const todo = coins.slice();
  let read = 0, none = 0, failed = 0;
  const worker = async () => {
    while (todo.length) {
      const b = todo.shift(), pair = 'B-' + b + '_USDT', was = idx.coins[b] || {};
      try {
        // 15m: from the last candle kept (asked again, laid over it) or STARTS.
        const born = COIN_STARTS[b] ? sec(COIN_STARTS[b]) : 0;
        const from15 = was.last ? was.last : Math.max(born, sec(STARTS['15m']));
        const rows = await readAll(pair, '15m', from15, now);
        // Backfill: a coin asked only from a later start gets the months before it, once. Those
        // months are new files (never checked out), and the backfill ends where the kept ones start.
        const asked = was.last ? (was.from || sec(OLD_15M_START)) : sec(STARTS['15m']);
        const older = was.last && asked > sec(STARTS['15m']) ? (await readAll(pair, '15m', sec(STARTS['15m']), asked)).filter(r => r[0] < asked) : [];
        const d1From = was.d1Last ? was.d1Last : Math.max(born, sec(STARTS['1d']));
        const days = await readAll(pair, '1d', d1From, now);
        if (!rows.length && !days.length && !was.last) { none++; continue; }
        const months = byMonth(rows);
        Object.entries(byMonth(older)).forEach(([m, r]) => {
          const f = b + '.15m.' + m + '.json';
          if (!fs.existsSync(file(dir, f))) write(dir, f, b, '15m', clean(r));
        });
        // The month of the last candle kept must be here to add to (the workflow checks it
        // out): writing it from the new candles alone would drop the older ones.
        if (was.last && months[monthOf(was.last)] && !fs.existsSync(file(dir, b + '.15m.' + monthOf(was.last) + '.json'))) throw new Error(b + '.15m.' + monthOf(was.last) + '.json not checked out');
        if (was.d1Last && days.length && !fs.existsSync(file(dir, b + '.1d.json'))) throw new Error(b + '.1d.json not checked out');
        Object.keys(months).forEach(m => {
          const f = b + '.15m.' + m + '.json', kept = rowsOf(readJson(dir, f));
          write(dir, f, b, '15m', clean(kept.concat(months[m])));
        });
        if (days.length) write(dir, b + '.1d.json', b, '1d', clean(rowsOf(readJson(dir, b + '.1d.json')).concat(days)));
        const c = Object.assign({ pair }, was);
        c.from = sec(STARTS['15m']);
        if (older.length) c.first = Math.min(c.first || Infinity, older[0][0]);
        if (rows.length) { c.first = Math.min(c.first || Infinity, rows[0][0]); c.last = Math.max(c.last || 0, rows[rows.length - 1][0]); }
        if (days.length) { c.d1First = Math.min(c.d1First || Infinity, days[0][0]); c.d1Last = Math.max(c.d1Last || 0, days[days.length - 1][0]); }
        if (born && c.first && c.bn == null) c.bn = c.first;
        idx.coins[b] = c;
        read++;
      } catch (e) { failed++; console.log('skip ' + b + ': ' + e.message); }
    }
  };
  await Promise.all([1, 2, 3, 4].map(worker));
  // The years before CoinDCX, once a coin (`bn` says it was done). A failed one is tried again next run.
  const older = coins.filter(b => idx.coins[b] && idx.coins[b].first && idx.coins[b].bn == null); let filled = 0;
  const fill = async () => { while (older.length) { const b = older.shift(); try { if (await backfill(dir, b, idx.coins[b])) filled++; } catch (e) { console.log('no older candles for ' + b + ' yet: ' + e.message); } } };
  await Promise.all([1, 2, 3].map(fill));
  if (filled) console.log(filled + ' coins got their candles from before CoinDCX');
  idx.builtAt = new Date(nowMs).toISOString();
  fs.writeFileSync(file(dir, 'index.json'), JSON.stringify(idx));
  console.log(`${coins.length} coins: ${read} read from CoinDCX, ${none} not on CoinDCX, ${failed} failed (last run's files kept)`);
  if (!read && failed) throw new Error('every CoinDCX read failed');
  return { coins, read, none, failed, dir, idx };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().catch(e => { console.error(e.message || e); process.exit(1); });
}
