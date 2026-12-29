// Temporary: real Safari in an iPhone simulator, dragged by a test's finger (ui/DragTests.swift). The page reports where it stands.
import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { start, logs, hook, ROOT } from './server.mjs';
const OUT = path.join(ROOT, 'shift-out/' + (process.env.SIM_OUT || 'sim')); fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
const t0 = Date.now(), nap = ms => new Promise(r => setTimeout(r, ms)), put = x => logs.push({ at: Date.now() - t0, ...x });
const sh = (cmd, ...a) => new Promise(ok => { const p = spawn(cmd, a, { cwd: path.join(ROOT, 'tools/shift/ui') }); let o = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => o += d); p.on('close', c => { if (c) put({ note: cmd + ' ' + a.slice(0, 3).join(' ') + ' exit ' + c + ' ' + o.slice(-1500) }); ok(o); }); p.on('error', e => ok('')); });
const auto = `;(()=>{const C=new URLSearchParams(location.search).get('c')||'',say=(t,x)=>fetch('/log',{method:'POST',body:JSON.stringify(Object.assign({c:location.search},__m(t),x||{}))}).catch(()=>{});
['resize','orientationchange','pageshow'].forEach(n=>addEventListener(n,()=>{if(document.body)say('event '+n)},true));
addEventListener('load',async()=>{try{for(let i=0;i<100&&typeof signalsReady==='undefined';i++)await new Promise(r=>setTimeout(r,100));
if(C==='home'||C==='alerts'){const b=window.bsRun;window.bsRun=async()=>{};await __sample();}else await __sample();
if(C==='home')switchTab('dashboard');if(C==='alerts')setSigSec('alerts');
if(C==='big'){state.accounts.forEach(a=>{a.name='CoinDCX Futures main account of the year';a.currency='INR';a.startBalance=123456789});renderAll();}
await new Promise(r=>setTimeout(r,500));if(C==='menu')document.getElementById('c2SlotD').open=true;scrollTo(0,0);say('READY')}catch(e){say('READY',{err:e.message})}
let was='';setInterval(()=>{const D=document.documentElement,v=visualViewport,q=s=>{const e=document.querySelector(s);return e&&e.getClientRects().length?Math.round(e.getBoundingClientRect().left):null},k=[scrollX,scrollY,v.pageLeft,v.offsetLeft,v.scale,D.scrollWidth,innerWidth,q('#c2Top'),q('main'),q('#mobileNav')].map(x=>x==null?x:Math.round(x*100)/100),j=k.join();if(j!==was){was=j;fetch('/log',{method:'POST',body:JSON.stringify({c:location.search,k})}).catch(()=>{})}},120)});})();`;
const VS = fs.existsSync(path.join(ROOT, 'old.html')) ? ['old', 'new'] : ['old'], CASES = VS.flatMap(v => ['plain-turn', 'big', 'menu', 'home', 'alerts'].map(c => 'v=' + v + '&c=' + c));
let dev = null, cur = '', from = 0;
hook.fn = (u, send) => {
  if (u.pathname === '/cases') { send(CASES.join('\n')); return true; }
  if (u.pathname === '/ready') { (async () => { for (let i = 0; i < 180 && !logs.slice(from).some(x => x.tag === 'READY'); i++) await nap(500); send('ok'); })(); return true; }
  if (u.pathname === '/mark') { const m = u.searchParams.get('m'); put({ mark: m }); if (m.startsWith('CASE ')) { cur = m.slice(5).replace(/v=|c=/g, '').replace('&', '-'); from = logs.length; }
    if (/^(drag|sideways|upright)/.test(m) && dev) setTimeout(() => sh('xcrun', 'simctl', 'io', dev.udid, 'screenshot', '--type=jpeg', path.join(OUT, cur + '-' + m.replace('drag ', '') + '.jpg')), 1500);
    send('ok'); return true; }
};
const s = await start(8123, auto);
const L = JSON.parse(await sh('xcrun', 'simctl', 'list', 'devices', 'available', '-j') || '{"devices":{}}').devices, all = Object.entries(L).flatMap(([k, v]) => v.map(d => ({ ...d, os: k.split('.').pop() }))).filter(d => /^iPhone 1[5-7]( Pro)?$/.test(d.name));
dev = all[all.length - 1]; put({ note: 'device ' + dev.name + ' ' + dev.os });
const save = () => fs.writeFileSync(path.join(OUT, 'sim.json'), logs.map(x => JSON.stringify(x)).join('\n'));
await Promise.all([sh('xcrun', 'simctl', 'boot', dev.udid), sh('brew', 'list', 'xcodegen').then(o => /xcodegen/.test(o) ? 0 : sh('brew', 'install', 'xcodegen')).then(() => sh('xcodegen', 'generate'))]);
await sh('xcrun', 'simctl', 'bootstatus', dev.udid, '-b'); put({ note: 'booted' });
const kill = setTimeout(() => { put({ note: 'out of time' }); save(); process.exit(0); }, 14 * 60e3);
const o = await sh('xcodebuild', 'test', '-project', 'Shift.xcodeproj', '-scheme', 'DragTests', '-destination', 'id=' + dev.udid); put({ note: 'xcodebuild ' + o.slice(-1200) });
clearTimeout(kill); save(); s.close(); process.exit(0);
