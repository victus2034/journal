# Rules for AI editors

Any AI that edits this repo (Claude, Codex, Copilot, Cursor) follows these rules.

## Test twice before "done"

Never call a change done after one check. Every change gets two:

1. **Run the tests twice**: `npm run test:twice` (the smoke test, two full runs back to back). Both must pass. A pass then a fail is a flaky test to fix, not to ignore.
2. **Check it a second, different way**: open the changed tab and use the feature with real-looking data, or recompute a number by hand, or break the code on purpose and confirm the test fails.

Say in the summary what both checks were.

## Every update

- Bump `<meta name="app-version">` in `index.html`. The number is `big.small`:
  - a fix or small update raises the second number: 12.30 → 12.31 (not 13.0, and 12.9 goes to 12.10);
  - a major change (a new tab, a redesign, a whole new part of the journal) raises the first and starts the second at 0: 12.30 → 13.0.
- Add a What's new entry for that version at the top of `CHANGELOG` in `index.html`: PR number, short title, the date it goes live, 1-3 short bullets, on one line as `{ v: '12.30', pr: 390, title: '...', date: '2027-01-01', pts: ['...'] },`. No `was`: that is the old number of updates from before 1 Jan 2027.
- Keep the README in step with what changed.

## Audits

- Start from the weekly screen check: `screen_check.json` in the sync repo, and fix what it lists (its phone message says the Sunday audit does). Then run `tools/screen-check.mjs` again after the fixes.
- The report has four short lists: what was checked, what was left out and why, what could not be reached, problems on the way.

## Summaries

Short bullets: what changed, what was checked, what's next. No paragraphs.
