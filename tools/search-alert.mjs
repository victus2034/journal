// Best settings search alerts on the phone (lakky, 31 Dec: "whenever a best settings search is start give
// an alert and same for ... search complete and if something happens that's also alert").
//
// ntfy.sh takes no message from a web page (see push-test.mjs), so the journal starts the sync repo's
// search-alert.yml, which runs this on journal.json:
//   start          "search started", and a message set for WATCH minutes later: "not heard from"
//   beat           the page is still searching: that message is moved WATCH minutes on, nothing is shown
//   done/none/fail/stop/cut   that message is taken back, and how the search ended is sent
// A browser that dies (out of memory, laptop asleep, no battery) sends nothing, so the message comes by itself:
// https://docs.ntfy.sh/publish/#updating-scheduled-notifications
//
//   SEARCH_KIND, SEARCH_ID, SEARCH_WHAT (which search), SEARCH_TEXT (what to say)
//   NTFY_URL   where alerts go (https://ntfy.sh; tests point it at a fake)
import fs from 'node:fs';
import { pushConfig, sendPush, dropPush } from './push.mjs';

const WATCH = 15;   // minutes; the page beats every 8 (index.html, BS_TELL_BEAT)
const KINDS = {
  start: ['Best settings search started', 'mag'],
  beat: null,
  done: ['Best settings search complete', 'white_check_mark'],
  none: ['Best settings search ended with no result', 'grey_question'],
  fail: ['Best settings search failed', 'warning', 4],
  stop: ['Best settings search stopped', 'octagonal_sign'],
  cut: ['Best settings search was cut off', 'warning', 4]
};
const env = process.env, kind = String(env.SEARCH_KIND || ''), id = String(env.SEARCH_ID || '');
const what = String(env.SEARCH_WHAT || '').slice(0, 300), text = String(env.SEARCH_TEXT || '').slice(0, 900);
const file = process.argv[2] || 'journal.json', bad = [];
let data = null, cfg = null;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); cfg = pushConfig(data, env); } catch (e) { /* said below */ }

if (!Object.hasOwn(KINDS, kind) || !/^[a-z0-9]{6,32}$/.test(id)) bad.push('not a search alert');
else if (!data) bad.push(`could not read ${file}`);
else if (!cfg || !cfg.searches) console.log('Search alerts are off in journal.json.');
else {
  const seq = 'search-' + id, live = kind === 'start' || kind === 'beat', x = KINDS[kind];
  if (!live) { const why = await dropPush(cfg, seq); if (why) bad.push(`the waiting message was not taken back: ${why}`); }
  if (x) { const why = await sendPush(cfg, { title: x[0], message: [what, text].filter(Boolean).join('\n'), tags: [x[1]], priority: x[2] }); if (why) bad.push(why); }
  if (live) {
    const why = await sendPush(cfg, { title: 'Best settings search: no sign of life', message: [what, `Nothing heard from it for ${WATCH} minutes: the browser closed it, or the laptop is asleep or offline. Open the journal to check.`].filter(Boolean).join('\n'), tags: ['warning'], priority: 4, seq, delay: WATCH + 'm' });
    if (why) bad.push(`no message is waiting in case it is cut off: ${why}`);
  }
}
// Neither the topic nor the words go in the log.
console.log(bad.length ? `::error::Search alert (${kind.replace(/[^a-z]/g, '').slice(0, 10)}): ${bad.join('; ')}` : 'Done.');
process.exitCode = bad.length ? 1 : 0;
