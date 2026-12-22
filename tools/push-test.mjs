// "Send test" in the journal (Settings → Connections → Phone Alerts). GitHub runs this in
// the sync repo (its .github/workflows/push-test.yml) when the journal asks for a test.
//
// The page sent the test itself until 17 Dec 2026, when ntfy.sh stopped taking messages from
// web pages (phishing sites used it) and left servers as the way to send:
// https://docs.ntfy.sh/publish/#publishing-from-a-website
// This reads the topic from journal.json and sends with the imports' own sender (push.mjs),
// so a test that arrives proves the saved topic and the phone's side.
//
//   node tools/push-test.mjs journal.json
//   NTFY_URL   where alerts go (https://ntfy.sh; tests point it at a fake)
import fs from 'node:fs';
import { pushConfig, sendPush } from './push.mjs';

const file = process.argv[2] || 'journal.json';
let data = null;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* said below */ }
const cfg = pushConfig(data);
const why = !data ? `could not read ${file}`
  : !cfg ? 'phone alerts are off in journal.json'
  : await sendPush(cfg, { title: 'Victus Journal', message: 'Test alert: phone alerts work. Closed trades, money moves and import problems will come here.', tags: ['white_check_mark'] });
// The topic stays out of the log: whoever knows it can read the alerts.
console.log(why ? `::error::Test alert not sent: ${why}` : 'Test alert sent.');
process.exitCode = why ? 1 : 0;
