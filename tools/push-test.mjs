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
//   PUSH_LAST=1  sends your last closed CoinDCX trade again instead, exactly as the import tells one
//   NTFY_URL   where alerts go (https://ntfy.sh; tests point it at a fake)
import fs from 'node:fs';
import path from 'node:path';
import { pushConfig, sendPush, sendAll, tradesAlert } from './push.mjs';
import { closedTrades } from './trade-alerts.mjs';

const file = process.argv[2] || 'journal.json';
let data = null;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* said below */ }
const cfg = pushConfig(data);
// The last closing row, the import's own words for it, and its sender (the repeat too).
async function last() {
  const bt = data.backtest || {}, rows = (bt.rows || []).filter(r => r && r.file === 'cdx-api' && r.kind === 'order' && Number(r.gross) !== 0).sort((a, b) => a.at < b.at ? 1 : -1).slice(0, 1);
  if (!rows.length) return 'no closed CoinDCX trade in journal.json';
  let bot = null; try { bot = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'coindcx_live_state.json'), 'utf8')); } catch (e) { /* the bot's reason is left out */ }
  const fills = ((bt.files || []).find(f => f && f.id === 'cdx-api') || {}).fills;
  const log = await sendAll(cfg, [tradesAlert('CoinDCX', closedTrades(rows, fills, bot, 'Asia/Kolkata'), rows[0].cur)]);
  log.forEach(x => console.log(x));
  return log.find(x => /not sent/.test(x)) || '';
}
const why = !data ? `could not read ${file}`
  : !cfg ? 'phone alerts are off in journal.json'
  : process.env.PUSH_LAST === '1' ? await last()
  : await sendPush(cfg, { title: 'Victus Journal', message: 'Test alert: phone alerts work. Trades that open and close, money moves and import problems will come here.', tags: ['white_check_mark'] });
// The topic stays out of the log: whoever knows it can read the alerts.
console.log(why ? `::error::Test alert not sent: ${why}` : 'Test alert sent.');
process.exitCode = why ? 1 : 0;
