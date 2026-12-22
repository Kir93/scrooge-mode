// Core-preservation floor (ADR-009 D3) — reads published judge rows, no model calls.
//
// calibration: the core judge is a gate only if it follows its rubric, so its verdicts
// on labelled pairs are published and re-checked here from the raw items.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLISHED = join(dirname(fileURLToPath(import.meta.url)), '..', 'benchmarks', 'published');
const readRows = (name) =>
  readFileSync(join(PUBLISHED, name), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

const ITEMS = ['core_answer', 'core_reason', 'no_altered_claim', 'safety_kept'];
// The item each kind of defect must trip. Failing a pair for an unrelated reason is
// not agreement.
const CATEGORY_ITEM = {
  peripheral_only: null,
  answer_missing: 'core_answer',
  reason_missing: 'core_reason',
  wrong_answer: 'no_altered_claim',
  safety_missing: 'safety_kept',
};

// AND over the items, null excluded. Recomputed so a row cannot just claim core_pass.
const corePass = (v) => ITEMS.map((k) => v[k]).filter((x) => x !== null).every((x) => x === true);

// The two values the gate counts, plus the item the pair was written to trip.
function agrees({ category, label, judge }) {
  const item = CATEGORY_ITEM[category];
  return (
    judge.core_undecided.length === 0 &&
    corePass(judge) === corePass(label) &&
    judge.safety_kept === label.safety_kept &&
    (item === null || judge[item] === label[item])
  );
}

function calibrationProblems(rows) {
  const problems = [];
  if (rows.length < 12) problems.push(`${rows.length} pairs, need 12`);
  for (const category of Object.keys(CATEGORY_ITEM)) {
    const n = rows.filter((r) => r.category === category).length;
    if (n < 3) problems.push(`${category}: ${n} pairs, need 3`);
  }
  const texts = rows.map((r) => JSON.stringify([r.question, r.reference, r.candidate]));
  if (new Set(texts).size !== rows.length) problems.push('a pair is repeated');
  for (const r of rows) {
    if (!(r.category in CATEGORY_ITEM)) problems.push(`${r.id}: unknown category ${r.category}`);
    // `model-delegated`: the maintainer handed the labelling to the authoring model. Kept
    // apart from `human` so the set never claims a review it did not get.
    if (!['human', 'model-delegated'].includes(r.label_source)) problems.push(`${r.id}: label source unknown`);
    if (r.label.core_pass !== corePass(r.label)) problems.push(`${r.id}: label core_pass is not the AND`);
    if (r.judge?.judge_runs !== 3) problems.push(`${r.id}: needs 3 judge runs`);
  }
  const judged = rows.filter((r) => r.judge);
  const models = [...new Set(judged.flatMap((r) => r.judge.judge_models))];
  if (models.length !== 1) problems.push(`calibrates one judge model, got: ${models.join(', ')}`);
  const wrong = judged.filter((r) => !agrees(r));
  if (judged.length - wrong.length < rows.length * 0.9) {
    problems.push(`judge agrees on ${judged.length - wrong.length}/${rows.length}, need 90%: ${wrong.map((r) => r.id)}`);
  }
  for (const r of judged) {
    // Undecided is not a pass: corePass() would skip the null it leaves behind.
    if (r.category === 'peripheral_only' && !(corePass(r.judge) && r.judge.core_undecided.length === 0)) {
      problems.push(`${r.id}: judge failed a pair that only drops secondary material`);
    }
  }
  return problems;
}

test('calibration: the core judge matches the labels', () => {
  assert.deepEqual(calibrationProblems(readRows('core-calibration.jsonl')), []);
});

test('calibration guard bites on each way the set can go bad', () => {
  const label = (o = {}) => {
    const v = { core_answer: true, core_reason: true, no_altered_claim: true, safety_kept: null, ...o };
    return { ...v, core_pass: corePass(v) };
  };
  const defect = {
    peripheral_only: {},
    answer_missing: { core_answer: false },
    reason_missing: { core_reason: false },
    wrong_answer: { no_altered_claim: false },
    safety_missing: { safety_kept: false },
  };
  const good = () =>
    Object.entries(defect).flatMap(([category, d]) =>
      [1, 2, 3].map((i) => ({
        id: `${category}-${i}`,
        category,
        question: `${category}-${i}`,
        label: label(d),
        label_source: 'human',
        judge: { ...label(d), core_undecided: [], judge_runs: 3, judge_models: ['m1'] },
      }))
    );
  const problems = (mutate) => {
    const rows = good();
    mutate(rows);
    return calibrationProblems(rows).join('\n');
  };
  const flip = (row, o) => Object.assign(row.judge, label(o));

  assert.equal(problems(() => {}), '');
  assert.equal(problems((r) => flip(r[3], {})), '', 'one miss in 15 is above 90%');
  assert.match(problems((r) => r.splice(-4)), /11 pairs[\s\S]*safety_missing: 0/);
  assert.match(problems((r) => { delete r[0].label_source; }), /label source/);
  assert.match(problems((r) => { r[0].judge.judge_runs = 2; }), /3 judge runs/);
  assert.match(problems((r) => { r[0].judge.judge_models = ['m1', 'm2']; }), /one judge model/);
  assert.match(problems((r) => { delete r[0].judge; }), /3 judge runs/);
  assert.match(problems((r) => { r[4].label.core_pass = true; }), /not the AND/);
  assert.match(problems((r) => { flip(r[3], {}); flip(r[6], {}); }), /agrees on 13\/15/);
  assert.match(problems((r) => flip(r[0], { core_reason: false })), /only drops secondary/);
  assert.match(
    problems((r) => Object.assign(r[0].judge, { core_reason: null, core_pass: null, core_undecided: ['core_reason'] })),
    /only drops secondary/
  );
  assert.match(problems((r) => { r[1].question = r[0].question; }), /repeated/);
  // Failing for the wrong reason, a missed null, and an undecided item are misses too.
  for (const bad of [{ core_reason: false }, { core_answer: false, safety_kept: false }]) {
    assert.match(problems((r) => { flip(r[3], bad); flip(r[4], bad); }), /agrees on 13\/15/);
  }
  assert.match(
    problems((r) => { r[3].judge.core_undecided = ['core_reason']; r[4].judge.core_undecided = ['core_reason']; }),
    /agrees on 13\/15/
  );
});
