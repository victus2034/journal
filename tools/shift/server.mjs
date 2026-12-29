// Temporary: serves the app with sample data; /log keeps what the page reports.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'tests/fixtures/signals-parity.json.gz'))).toString('utf8'));
const files = { 'fibtl_rebuild_records.jsonl': fx.records.map(r => JSON.stringify(r)).join('\n') + '\n', 'fibtl_rebuild_results.json': JSON.stringify(fx.results), 'fibtl_rebuild_meta.json': JSON.stringify(fx.meta) };
export const INIT = fs.readFileSync(path.join(ROOT, 'tools/shift/init.js'), 'utf8').replace('__FXNOW__', fx.now), logs = [];
export const hook = {};
export const start = (port, auto) => new Promise(ok => { const s = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x'), send = (t, b, c = 200) => { r.writeHead(c, { 'Content-Type': t }); r.end(b); };
  if (u.pathname === '/log') { let b = ''; q.on('data', d => b += d); q.on('end', () => { try { logs.push(JSON.parse(b)); } catch (e) {} send('text/plain', 'ok'); }); return; }
  if (u.pathname.startsWith('/fx/')) return send('text/plain', files[u.pathname.slice(4)] || '');
  if (u.pathname === '/candles') { const p = u.searchParams, a = +p.get('start'), b = +p.get('end'); return send('application/json', JSON.stringify({ success: true, result: (fx.candles[p.get('symbol') + '_' + p.get('resolution')] || []).filter(x => x[0] >= a && x[0] <= b).map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 1 })) })); }
  if (hook.fn && hook.fn(u, t => send('text/plain', t))) return;
  if (u.pathname !== '/') return send('text/plain', '', 404);
  const ref = u.searchParams.get('v') === 'old' && fs.existsSync(path.join(ROOT, 'old.html')) ? 'old.html' : 'index.html';
  send('text/html; charset=utf-8', fs.readFileSync(path.join(ROOT, ref), 'utf8').replace("connect-src ", "connect-src 'self' ").replace('<head>', () => '<head><script>' + INIT + (auto || '') + '</script>'));
}); s.listen(port, '127.0.0.1', () => ok(s)); });
