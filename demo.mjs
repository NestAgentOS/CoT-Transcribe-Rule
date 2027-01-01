// Offline example with two reviewed notes. Replace the callback, not the estimator,
// to use your own human or model annotation workflow.
import { readFileSync } from 'node:fs';
import { annotate } from './rules.mjs';
const turn = JSON.parse(readFileSync(new URL('./example.json', import.meta.url)));
const reviewed = new Map([
  ['Compare absolute changes by region.', 'Both months are available, so the regional totals can be compared on the same basis.'],
  ['West improved the most, with 45 additional orders versus 30 for East.', 'The checked units and regional changes support reporting West as the largest gain.'],
]);
const notes = await annotate(turn, async ({ input }) => reviewed.get(input.action) ?? '');
console.log(JSON.stringify(notes, null, 2));
