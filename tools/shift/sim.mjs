// Temporary: real Safari in an iPhone simulator. The page reports what it measures; the Mac turns the phone.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { start, logs, ROOT } from './server.mjs';
const OUT = path.join(ROOT, 'shift-out/sim'); fs.mkdirSync(OUT, { recursive: true });
const auto = `;(()=>{const say=(t,x)=>fetch('/log',{method:'POST',body:JSON.stringify(Object.assign({t:Math.round(performance.now()),v:location.search},__m(t),x||{}))}).catch(()=>{});
['resize','orientationchange','pageshow','visibilitychange'].forEach(n=>addEventListener(n,()=>{if(document.body)say('event '+n)},true));visualViewport.addEventListener('resize',()=>say('event vv'));
addEventListener('load',async()=>{try{for(let i=0;i<100&&typeof signalsReady==='undefined';i++)await new Promise(r=>setTimeout(r,100));say('loaded');await __sample();say('READY')}catch(e){say('ERR '+e.message)}setInterval(()=>say('tick'),1500)});})();`;
const s = await start(8123, auto), nap = ms => new Promise(r => setTimeout(r, ms)), notes = [];
const sh = (...a) => { try { return execFileSync(a[0], a.slice(1), { encoding: 'utf8', timeout: 240000 }); } catch (e) { notes.push(a.join(' ').slice(0, 120) + ' -> ' + String(e.stderr || e.message).slice(0, 300)); return ''; } };
const L = JSON.parse(sh('xcrun', 'simctl', 'list', 'devices', 'available', '-j') || '{"devices":{}}').devices, all = Object.entries(L).flatMap(([k, v]) => v.map(d => ({ ...d, os: k.split('.').pop() }))).filter(d => /^iPhone 1[5-7]( Pro)?$/.test(d.name)), dev = all[all.length - 1];
notes.push('device ' + JSON.stringify(dev && [dev.name, dev.os]));
sh('xcrun', 'simctl', 'boot', dev.udid); sh('xcrun', 'simctl', 'bootstatus', dev.udid, '-b'); sh('open', '-a', 'Simulator'); await nap(8000);
const mark = t => logs.push({ mark: t }), shot = n => sh('xcrun', 'simctl', 'io', dev.udid, 'screenshot', path.join(OUT, n + '.png'));
const turn = k => { sh('osascript', '-e', 'tell application "Simulator" to activate', '-e', 'delay 0.5', '-e', 'tell application "System Events" to key code ' + k + ' using command down'); };
for (const v of fs.existsSync(path.join(ROOT, 'old.html')) ? ['old', 'new'] : ['old']) {
  mark('== ' + v); const from = logs.length; sh('xcrun', 'simctl', 'openurl', dev.udid, 'http://127.0.0.1:8123/?v=' + v);
  for (let i = 0; i < 120 && !logs.slice(from).some(x => /^(READY|ERR)/.test(x.tag || '')); i++) await nap(1000);
  await nap(1500); shot(v + '-1-opened');
  mark('turn left'); turn(123); await nap(5000); shot(v + '-2-sideways'); mark('turn back'); turn(124); await nap(5000); shot(v + '-3-back');
  mark('turn right'); turn(124); await nap(1200); mark('turn back'); turn(123); await nap(5000); shot(v + '-4-back-again');
  mark('leave'); sh('xcrun', 'simctl', 'launch', dev.udid, 'com.apple.Preferences'); await nap(5000); mark('return'); sh('xcrun', 'simctl', 'launch', dev.udid, 'com.apple.mobilesafari'); await nap(5000); shot(v + '-5-returned');
  mark('leave sideways'); turn(123); await nap(3000); sh('xcrun', 'simctl', 'launch', dev.udid, 'com.apple.Preferences'); await nap(3000); turn(124); await nap(3000); mark('return upright'); sh('xcrun', 'simctl', 'launch', dev.udid, 'com.apple.mobilesafari'); await nap(5000); shot(v + '-6-returned-upright');
}
fs.writeFileSync(path.join(OUT, 'sim.json'), notes.map(x => JSON.stringify({ note: x })).concat(logs.map(x => JSON.stringify(x))).join('\n')); s.close(); process.exit(0);
