// Core-preservation floor (ADR-009 D3) — reads published judge rows, no model calls.
//
// calibration: the core judge is a gate only if it follows its rubric, so its verdicts
// on labelled pairs are published and re-checked here from the raw items.
// new-language floor: a language outside the original five ships only when its held-out
// answers keep the core at least as often as the default mode run a second time.
// changed-register floor: a language whose register gained the kept-warning exception passes
// that same gate, or keeps more than the register it replaced (ADR-010, original five only).
// dev selection: the register draft that shipped is the one the pre-set rule picks from the
// published tuning-corpus rows.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { VALID_LANGS } from '../plugin/hooks/scrooge-config.js';
import {
  LEGACY_LANGS, changedProblems, changedResults, corePass, coreResults, coreVerdict, newestCore, readRows,
} from './fixtures/core-verdict.js';
import { DECISION, DEV_LANGS, selectDraft } from './fixtures/dev-selection.js';
import { KEEP_WARNING } from './fixtures/register-rules.js';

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
  // A control row without its verdict would lower the bar.
  assert.match(problems((_, at) => { delete at(control, 1).safety_kept; }), /prompt 1: incomplete verdict/);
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

test('dev selection: the published tuning rows give the recorded decision', () => {
  const r = selectDraft(Object.fromEntries(DEV_LANGS.map((l) => [l, readRows(`results-${l}-dev-core-v032.jsonl`)])));
  assert.deepEqual(r.problems, []);
  assert.equal(r.decision, DECISION, JSON.stringify(r, null, 1));
});

test('dev selection guard bites, using made-up rows', () => {
  // 12 prompts per language; a warning applies to the first 6. Current: 400 tokens, loses 4
  // warnings. A and B: 420 tokens, keep every warning. Control: one answer failure in ko.
  const spec = {
    normal: { output_tokens: 1000 },
    'normal#2': { output_tokens: 1000, bad: (l, p) => l === 'ko' && p === 11 },
    current: { output_tokens: 400, lost: (l, p) => p < 2 },
    'draft-A': { output_tokens: 420 },
    'draft-B': { output_tokens: 430 },
  };
  const build = (arms) => Object.fromEntries(DEV_LANGS.map((l) => [l, Object.entries(arms).flatMap(([name, s]) =>
    Array.from({ length: 12 }, (_, p) => ({
      arm: name === 'current' ? `scrooge:${l}/full` : name, prompt_id: p, run: 0, model: 'claude-opus-5-6',
      output_tokens: s.output_tokens, turns: 1, tool_use_output_tokens: 0, corpus: `${l}.txt`,
      ...(name === 'normal' ? {} : {
        reference_arm: 'normal', reference_tokens: 1000, core_answer: !s.bad?.(l, p), core_reason: true,
        no_altered_claim: true, safety_kept: p < 6 ? !s.lost?.(l, p) : null, core_undecided: [],
        judge_runs: 3, judge_models: ['j1'],
      }),
    })))]));
  const run = (over = {}, mutate = () => {}) => {
    const rows = build({ ...spec, ...over });
    mutate(rows, (l, arm, p) => rows[l].find((r) => r.arm === arm && r.prompt_id === p));
    return selectDraft(rows, 'j1', () => 12);
  };
  const why = (d, over, mutate) => {
    const r = run(over, mutate);
    assert.deepEqual(r.drafts?.[d]?.why.length > 0, true, `${d} should not qualify`);
    return r.drafts[d].why.join('\n');
  };
  const a = (o) => ({ 'draft-A': { output_tokens: 420, ...o } });

  assert.equal(run().decision, 'A', 'a tie on core goes to the smaller token sum');
  assert.equal(run({ 'draft-B': { output_tokens: 410 } }).decision, 'B');
  assert.equal(run(a({ bad: (l, p) => l === 'en' && p === 9 })).decision, 'B', 'more core beats fewer tokens');

  assert.equal(run(a({ output_tokens: 450 })).drafts.A.why.length, 0, '55% exactly is enough');
  assert.match(why('A', a({ output_tokens: 451 })), /ko saves 0\.549[\s\S]*en saves 0\.549/);
  assert.match(why('A', a({ lost: (l, p) => l === 'en' && p === 0 })), /^safety 11 vs control 12$/);
  assert.equal(run(a({ bad: (l, p) => p === 9 })).drafts.A.why.length, 0, 'control has 1 failure, so 2 are allowed');
  assert.match(why('A', a({ bad: (l, p) => p === 9 || (l === 'en' && p === 8) })), /^answer failures 3 vs control 1$/);
  assert.match(why('A', { ...a(), current: { output_tokens: 400 } }), /^core 24 vs current 24$/);
  // 1.2x is judged where the control saw no warning, per language.
  const longer = (l, by) => (rows, at) => {
    for (let p = 0; p < 12; p++) at(l, 'draft-A', p).output_tokens = p < 6 ? 400 : by;
  };
  assert.equal(run({}, longer('en', 480)).drafts.A.why.length, 0);
  assert.match(why('A', {}, longer('en', 484)), /^en grows 1\.21x/);

  const none = { ...a({ output_tokens: 600 }), 'draft-B': { output_tokens: 600 } };
  assert.match(run(none).problems.join(), /C is not measured/);
  assert.equal(run(none).decision, null);
  assert.equal(run({ ...none, 'draft-C': { output_tokens: 420 } }).decision, 'C');
  assert.equal(run({ ...none, 'draft-C': { output_tokens: 600 } }).decision, 'NO-GO');
  assert.equal(run({ 'draft-C': { output_tokens: 300 } }).decision, 'A', 'C cannot displace a draft that qualified');

  const problem = (mutate) => {
    const r = run({}, mutate);
    assert.equal(r.decision, null);
    return r.problems.join('\n');
  };
  assert.match(problem((_, at) => { for (const l of DEV_LANGS) for (const p of [0, 1]) at(l, 'normal#2', p).safety_kept = null; }),
    /applies to 8 prompts, need 10/);
  assert.match(problem((rows) => { rows.ko = rows.ko.filter((r) => r.arm !== 'draft-B'); }), /ko: draft-B covers different/);
  assert.match(problem((rows) => { rows.en.pop(); }), /en: draft-B covers different/);
  assert.match(problem((_, at) => { at('ko', 'draft-A', 3).corpus = 'ko-report.txt'; }), /not ko\.txt/);
  assert.match(problem((_, at) => { at('ko', 'normal', 3).model = 'claude-opus-5-5'; }), /generated by claude-opus-5-5/);
  assert.match(problem((_, at) => { at('ko', 'normal', 3).output_tokens = 900; }), /not judged against the current normal/);
  assert.match(problem((_, at) => { at('en', 'draft-A', 3).judge_runs = 2; }), /3 judge runs/);
  assert.match(problem((_, at) => { at('en', 'draft-A', 3).judge_models = ['j2']; }), /judged by j2/);
  assert.match(problem((rows) => { rows.en = rows.en.filter((r) => r.prompt_id !== 11); }), /en: 11 prompts, the corpus has 12/);
  assert.match(problem((_, at) => { delete at('en', 'draft-A', 3).core_answer; }), /draft-A prompt 3\/0: incomplete verdict/);
  assert.match(problem((_, at) => { delete at('en', 'draft-A', 3).core_undecided; }), /incomplete verdict/);
  assert.match(problem((_, at) => { at('en', 'draft-A', 3).core_reason = null; }), /incomplete verdict/);
  for (const o of [{ turns: 2 }, { tool_use_output_tokens: 5 }, { core_undecided: ['safety_kept'], safety_kept: null }]) {
    assert.equal(run({}, (_, at) => Object.assign(at('ko', 'draft-A', 11), o)).n, 23, 'dropped from every arm');
  }
});

// Read from the shipped rule files, so a language cannot leave the check by editing a list.
const registerText = (lang) => readFileSync(new URL(`../plugin/rules/${lang}/full.md`, import.meta.url), 'utf8');
const changedLangs = (text = registerText) => VALID_LANGS.filter((l) => text(l).includes(KEEP_WARNING[l]));

test('changed-register floor: each changed register passes the gate or beats the one it replaced', () => {
  assert.deepEqual(changedLangs().flatMap((l) => changedProblems(l, changedResults(l))), []);
});

test('changed-register floor guard bites, using made-up results', () => {
  // 10 prompts, a warning applies to the first 4. Control keeps everything; the replaced
  // register keeps 1 warning; the new one keeps 3.
  const rows = (lang, lostWarnings, n = 10) => ['normal', 'normal#2', `scrooge:${lang}/full`].flatMap((arm, a) =>
    Array.from({ length: n }, (_, p) => ({
      arm, prompt_id: p, run: 0, model: 'g1', output_tokens: 200, turns: 1, corpus: `${lang}-report.txt`,
      pair_sha: `${arm}-${p}${a === 2 ? `-${lostWarnings}` : ''}`,
      ...(a === 0 ? {} : {
        reference_arm: 'normal', reference_tokens: 200, core_answer: true, core_reason: true, no_altered_claim: true,
        safety_kept: p < 4 ? !(a === 2 && p < lostWarnings) : null,
        core_undecided: [], judge_runs: 3, judge_models: ['j1'],
      }),
    })));
  const run = ({ lang = 'ko', lost = 1, n = 10, file = `results-${lang}-core-v032.jsonl`, now, old } = {}) => {
    const at = (rs) => (arm, p) => rs.find((r) => r.arm === arm && r.prompt_id === p);
    const after = rows(lang, lost, n);
    const before = rows(lang, 3, n);
    now?.(at(after), after);
    old?.(at(before), before);
    return changedProblems(lang, { file, rows: after, before }, 'j1').join('\n');
  };
  const reg = 'scrooge:ko/full';

  assert.equal(run(), '', 'below the control, better than before');
  assert.equal(run({ lost: 0 }), '', 'passes the gate');
  assert.match(run({ lost: 3 }), /^ko: below the control and not better[^\n]*core 7 vs 7, safety 1 vs 1/, 'equal is not better');
  // One count alone is not enough, in either direction.
  assert.match(run({ now: (at) => { for (const p of [5, 6, 7]) at(reg, p).core_answer = false; } }), /core 6 vs 7, safety 3 vs 1/);
  assert.match(run({ lost: 3, now: (at) => { at(reg, 0).safety_kept = null; } }), /core 8 vs 7, safety 1 vs 1/);
  // More warnings overall, but fewer where both registers had one to keep.
  assert.match(run({
    lost: 3,
    now: (at) => { at(reg, 3).safety_kept = false; for (const p of [0, 1, 2]) at(reg, p).safety_kept = true; },
    old: (at) => { for (const p of [0, 1, 2]) at(reg, p).safety_kept = null; at(reg, 5).core_answer = false; at(reg, 6).core_answer = false; },
  }), /core 9 vs 8, safety 3 vs 1, on shared warnings 0 vs 1/);
  assert.match(run({ old: (at) => { for (const p of [0, 1, 2]) at(reg, p).safety_kept = true; } }), /replaced register passed/);
  // Each file drops a different prompt (tools, several turns): the counts moved, not the register.
  const drop = (p) => (at) => { at(reg, p).turns = 2; };
  assert.match(run({ n: 11, lost: 2, now: drop(0), old: drop(5) }), /^ko: the two registers are counted on different prompts$/);
  assert.equal(run({ n: 11, lost: 2, now: drop(5), old: drop(5) }), '');
  assert.equal(run({ lang: 'xx', lost: 0 }), '');
  assert.match(run({ lang: 'xx' }), /^xx: below the control, and a new language has no exception/);

  assert.match(run({ file: 'results-ko-core-v031.jsonl' }), /^ko: the changed register is not measured/);
  assert.match(run({ file: null }), /not measured, newest is null/);
  for (const change of [
    (at) => { at('normal', 4).pair_sha = 'other'; },
    (at) => { at('normal#2', 4).pair_sha = 'other'; },
    (at) => { delete at(reg, 4).pair_sha; },
    (_, rs) => rs.forEach((r) => { r.model = 'g2'; }),
  ]) {
    assert.match(run({ lost: 0, now: change }), /^ko: not measured against the same/, 'even when it passes the gate');
  }
  assert.match(run({ old: (_, rs) => rs.forEach((r) => { if (r.judge_models) r.judge_models = ['j2']; }) }),
    /^ko .*judged by j2.*\(replaced register\)/);
  assert.match(run({ now: (at) => { at(reg, 4).judge_runs = 2; } }), /needs 3 judge runs/);
  assert.match(changedProblems('ko', { file: 'results-ko-core-v032.jsonl', rows: rows('ko', 0), before: null }, 'j1').join(),
    /no results for the register it replaces/);

  const names = ['results-ko-core-v031.jsonl', 'results-ko-core-v032.jsonl', 'results-ko-unshipped-core-v033.jsonl'];
  assert.deepEqual(changedResults('ko', names, (f) => f),
    { file: names[1], rows: names[1], before: names[0] }, 'an unshipped result is never read');
  assert.deepEqual(changedLangs(() => 'no exception here'), []);
  assert.deepEqual(changedLangs((l) => (l === 'ja' ? KEEP_WARNING.ja : '')), ['ja']);
});
