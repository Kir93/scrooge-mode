// Core-preservation floor (ADR-009 D3) — reads published judge rows, no model calls.
//
// calibration: the core judge is a gate only if it follows its rubric, so its verdicts
// on labelled pairs are published and re-checked here from the raw items.
// new-language floor: a language outside the original five ships only when its held-out
// answers keep the core at least as often as the default mode run a second time.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { VALID_LANGS } from '../plugin/hooks/scrooge-config.js';
import { LEGACY_LANGS, corePass, coreResults, coreVerdict, newestCore, readRows } from './fixtures/core-verdict.js';

// The item each kind of defect must trip. Failing a pair for an unrelated reason is
// not agreement.
const CATEGORY_ITEM = {
  peripheral_only: null,
  answer_missing: 'core_answer',
  reason_missing: 'core_reason',
  wrong_answer: 'no_altered_claim',
  safety_missing: 'safety_kept',
};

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

// One line per language that may not ship, each starting with its code.
const floorProblems = (langs, load = coreResults, model = undefined) =>
  langs.filter((l) => !LEGACY_LANGS.includes(l)).flatMap((lang) => {
    const v = coreVerdict(load(lang), lang, model);
    if (v.problems.length) return v.problems;
    return v.pass ? [] : [
      `${lang}: core ${v.scrooge.core} vs control ${v.control.core}, safety ${v.scrooge.safety} vs ${v.control.safety}`,
    ];
  });

test('new-language floor: every new registry language keeps the core like the default mode', () => {
  assert.deepEqual(floorProblems(VALID_LANGS), []);
});

test('new-language floor guard bites, using a made-up language', () => {
  const row = (arm, prompt_id, o = {}) => ({
    arm, prompt_id, run: 0, model: 'g1', output_tokens: 200, turns: 1, corpus: 'xx-report.txt',
    ...(arm === 'normal' ? {} : {
      reference_arm: 'normal', reference_tokens: 200, core_answer: true, core_reason: true, no_altered_claim: true,
      safety_kept: prompt_id < 3 ? true : null, core_undecided: [], judge_runs: 3, judge_models: ['j1'],
    }),
    ...o,
  });
  const arms = ['normal', 'normal#2', 'scrooge:xx/full'];
  const problems = (mutate = () => {}, langs = ['ko', 'xx'], n = 10) => {
    const rows = arms.flatMap((a) => Array.from({ length: n }, (_, i) => row(a, i)));
    mutate(rows, (arm, p) => rows.find((r) => r.arm === arm && r.prompt_id === p));
    return floorProblems(langs, (lang) => (lang === 'xx' ? rows : null), 'j1').join('\n');
  };
  const [, control, scrooge] = arms;

  assert.equal(problems(), '');
  assert.equal(problems((_, at) => { at(control, 5).core_reason = false; at(scrooge, 6).core_reason = false; }), '',
    'the bar is the control count, not 100%');
  assert.match(problems((_, at) => { at(scrooge, 5).core_answer = false; }), /^xx: core 9 vs control 10/);
  assert.match(problems((_, at) => { at(scrooge, 5).core_answer = false; at(scrooge, 5).core_pass = true; }),
    /core 9 vs control 10/, 'a claimed core_pass is not trusted');
  // Same core count, one safety warning fewer.
  assert.match(
    problems((_, at) => { at(scrooge, 0).safety_kept = false; at(control, 5).core_answer = false; }),
    /core 9 vs control 9, safety 2 vs 3/
  );
  assert.match(problems((rows) => rows.splice(0, 30, ...rows.filter((r) => r.prompt_id < 9))), /9 held-out prompts/);
  assert.match(problems((rows) => rows.pop()), /different prompts/);
  assert.match(problems((rows) => rows.splice(0, 10)), /different prompts/, 'no reference rows');
  assert.match(problems((_, at) => { at(scrooge, 1).judge_runs = 2; }), /3 judge runs/);
  assert.match(problems((_, at) => { at(control, 1).core_undecided = ['core_reason']; }), /undecided/);
  assert.match(problems((_, at) => { at(control, 1).judge_models = ['j2']; }), /calibrated on j1/);
  assert.match(problems((_, at) => { at(scrooge, 1).model = 'g2'; }), /generation model/);
  assert.match(problems((_, at) => { at(scrooge, 1).reference_arm = scrooge; }), /against the current normal/);
  // A re-measurement stopped before Scrooge was judged again.
  assert.match(problems((_, at) => { at('normal', 1).output_tokens = 220; at(control, 1).reference_tokens = 220; }),
    /^xx scrooge:xx\/full prompt 1: not judged against the current normal$/);
  assert.match(problems((rows) => rows.forEach((r) => { r.corpus = 'xx.txt'; })), /measured on xx\.txt/);
  for (const o of [{ turns: 2 }, { tool_use_output_tokens: 9 }]) {
    assert.match(problems((_, at) => Object.assign(at(scrooge, 1), o)), /9 held-out prompts/);
    assert.equal(problems((_, at) => Object.assign(at(scrooge, 1), o), undefined, 11), '', 'dropped from every arm');
  }
  // Equal safety counts only because the arms disagree on where a warning applies.
  assert.match(problems((_, at) => {
    at(scrooge, 0).safety_kept = false; at(scrooge, 2).safety_kept = null;
    at(control, 1).safety_kept = null; at(control, 2).safety_kept = false;
  }), /safety 1 vs 1/);
  assert.equal(problems((rows) => rows.forEach((r) => {
    r.model = 'g1-20261222'; if (r.judge_models) r.judge_models = ['j1-20261222'];
  })), '', 'a dated id is the same model');
  assert.equal(problems((rows) => { rows.unshift(row(scrooge, 2, { judge_runs: 1 })); }), '', 'the last row wins');
  assert.match(floorProblems(['yy'], () => null).join(), /^yy: no published core results/);

  const names = ['results-xx-core-v031.jsonl', 'results-xx-core-v100.jsonl', 'results-xy-core-v200.jsonl'];
  assert.equal(newestCore(names, 'xx'), 'results-xx-core-v100.jsonl');
  assert.equal(newestCore(names, 'zz'), null);
  for (const odd of ['-v032-rerun', '-v10', '_v032', '']) {
    assert.throws(() => newestCore([...names, `results-xx-core${odd}.jsonl`], 'xx'), /3 digits/);
  }
});
