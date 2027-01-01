import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { estimate, annotate, buildJob, TimingHistory } from './rules.mjs';

const sample = JSON.parse(readFileSync(new URL('./example.json', import.meta.url)));
function turn(weights, reasoningTokens = 1000) {
  return { completed: true, hasNativeSummary: false, outputTokens: reasoningTokens + 10, reasoningTokens,
    phases: weights.map((waitMs, i) => ({ id: `p${i}`, waitMs, baseMs: 0, action: `step-${i}` })) };
}
const ids = t => estimate(t).map(x => x.index);

test('worked example: two isolated peaks, one turn budget', () => {
  assert.deepEqual(estimate(sample), [
    { source: 'inferred_gap', scope: 'phase', index: 3, anchor: 'delta', estimatedTokens: 630 },
    { source: 'inferred_gap', scope: 'phase', index: 5, anchor: 'reply', estimatedTokens: 378 },
  ]);
});

test('native notes, failed turns and unknown or contradictory counters never invoke the writer', async () => {
  for (const patch of [{ completed: false }, { completed: undefined }, { hasNativeSummary: true },
    { hasNativeSummary: undefined }, { reasoningTokens: 0 }, { reasoningTokens: -1 },
    { reasoningTokens: undefined }, { reasoningTokens: 1.1 }, { outputTokens: 120 }, { outputTokens: NaN }]) {
    assert.deepEqual(await annotate({ ...sample, ...patch }, () => assert.fail('must not call')), []);
  }
});

test('compares exact thresholds, not rounded estimates', () => {
  assert.deepEqual(ids(turn([3, 1, 3, 1], 256)), [0, 2]);
  assert.equal(estimate(turn([3, 1, 3, 1], 255))[0].scope, 'turn');
  assert.deepEqual(ids(turn([299, 100, 301, 100], 8000)), [2]);
});

test('absence of timing evidence is represented at turn scope; low isolated peaks fall back once', () => {
  assert.deepEqual(estimate(turn([0, 0], 2)), [{ source: 'inferred_gap', scope: 'turn', index: 1, anchor: 'p1', estimatedTokens: 2 }]);
  assert.equal(estimate(turn([4, 4], 99))[0].scope, 'turn');
  assert.deepEqual(estimate(turn([4, 2, 1], 1)), [{ source: 'inferred_gap', scope: 'phase', index: 0, anchor: 'p0', estimatedTokens: 1 }]);
  assert.equal(estimate(turn([1], 1024))[0].estimatedTokens, 1024);
});

test('repeat labels are contiguous only; failures open a new group; equal maxima keep the first', () => {
  const t = turn([15, 1, 15, 1, 15, 1, 1, 1]);
  for (const p of t.phases) p.group = 'report';
  assert.deepEqual(ids(t), [0]);
  t.phases[1].split = true;
  assert.deepEqual(ids(t), [0, 2]);
  delete t.phases[3].group;
  assert.deepEqual(ids(t), [0, 2, 4]);
});

test('large visible arguments do not automatically win; streamed text is not deducted twice', () => {
  const t = turn([1500, 750], 600);
  t.outputTokens = 720;
  Object.assign(t.phases[0], { visibleBytes: 80, preBytes: 80 });
  Object.assign(t.phases[1], { visibleBytes: 40, preBytes: 0, streamMs: 15000 });
  assert.deepEqual(ids(t), [1]);
  t.phases[0].generationMs = 0;
  assert.deepEqual(ids(t), [0]);
});

test('only prior samples affect a turn; use distinct histories per route', () => {
  const a = new TimingHistory(), b = new TimingHistory();
  const t = turn([420, 190], 200);
  t.outputTokens = 248;
  Object.assign(t.phases[1], { visibleBytes: 99, streamMs: 300 });
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(a.snapshot(), b.snapshot());
    estimate(t, a);
  }
  assert.deepEqual(a.snapshot(), { initialMs: 420, followMs: 190, msPerThousand: 6250 });
  for (let i = 0; i < 64; i++) estimate(turn([600, 500], 0), a);
  assert.equal(a.snapshot().initialMs, 600);
  assert.equal(b.snapshot().initialMs, 250);
});

test('no fixed top-k or per-action insertion', () => {
  const many = turn(Array.from({length:100}, (_, i) => i % 10 === 0 ? 10 : 1), 12000);
  assert.equal(ids(many).length, 10);
  many.reasoningTokens = 1200;
  assert.equal(estimate(many)[0].scope, 'turn');
});

test('writer sees only allowed prior events and target action; no cross-job feedback', async () => {
  const t = structuredClone(sample);
  t.privateField = 'never-send';
  t.phases[0].exclude = true;
  t.phases[0].result = 'redacted';
  const snapshot = structuredClone(t);
  let count = 0;
  const notes = await annotate(t, async ({ input }) => {
    const text = JSON.stringify(input);
    assert.doesNotMatch(text, /earlier-note|never-send|redacted/);
    if (++count === 1) {
      assert.doesNotMatch(text, /\+45|checked units|count orders|improved the most, with/);
      assert.match(text, /West: 205/);
      input.action = 'isolated';
      return 'earlier-note';
    }
    assert.match(text, /\+45/);
    return 'Reviewed regional figures.';
  });
  assert.equal(notes.length, 2);
  assert.deepEqual(t, snapshot);
  const ticket = estimate(t)[0];
  assert.equal(buildJob(t, { ...ticket, anchor: 'changed' }), null);
});

test('bounded inputs, invalid outputs, skipped actions and cancellation', async () => {
  const t = turn([10]);
  t.phases[0].action = '🟦'.repeat(3000);
  assert.equal(Array.from(buildJob(t, estimate(t)[0]).action).length, 1601);
  for (const bad of ['  ', '""', 'a\nb', '<tag>', '```', 'x'.repeat(241), '["q"]', null]) {
    assert.deepEqual(await annotate(t, () => bad), []);
  }
  const ctl = new AbortController();
  await assert.rejects(annotate(t, () => { ctl.abort(); return 'too late'; }, { signal: ctl.signal }), { name: 'AbortError' });
  t.phases[0].exclude = true;
  assert.deepEqual(await annotate(t, () => assert.fail('excluded')), []);
});

test('bad clocks and duplicate anchors are rejected', () => {
  assert.throws(() => estimate(turn([])), /nonempty/);
  assert.throws(() => estimate(turn([-1])), /waitMs/);
  const t = turn([1, 2]);
  t.phases[1].id = t.phases[0].id;
  assert.throws(() => estimate(t), /duplicate/);
  assert.throws(() => estimate({ ...t, phases: [{ id: 'x', waitMs: 1, preBytes: 30, visibleBytes: 20 }] }), /preBytes/);
});

test('deterministic sweep: ordered, unique, positive, never double-spent', () => {
  let seed = 37;
  const random = limit => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  for (let i = 0; i < 1000; i++) {
    const t = turn(Array.from({ length: 1 + random(100) }, () => random(50000)), 1 + random(50000));
    const picks = estimate(t);
    assert(picks.length >= 1);
    assert(picks.every((p, j) => p.estimatedTokens > 0 && (!j || p.index > picks[j-1].index)));
    assert(picks.reduce((a,p) => a + p.estimatedTokens, 0) <= t.reasoningTokens);
  }
});
