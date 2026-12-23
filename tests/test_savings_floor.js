// Savings floor: every registry language cuts held-out chat-prose output at least in half,
// recomputed from the published rows its LANG_META entry names. test_doc_parity.js ties
// LANG_META to the README tables; this ties it to the data.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { VALID_LANGS } from '../plugin/hooks/scrooge-config.js';
import { savingsMeta } from '../plugin/hooks/lang-meta.js';
import { LEGACY_LANGS, readRows, undated } from './fixtures/core-verdict.js';

const FLOOR = 0.5;

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Same rows as `report.py --paired --drop-tool-rows`: a prompt that any arm answered with
// tools, or that any arm lost, is dropped from every arm.
function savings(rows, lang) {
  const key = (r) => `${r.prompt_id}/${r.run}`;
  const usedTools = new Set(rows.filter((r) => r.tool_use_output_tokens > 0 || r.turns > 1).map(key));
  const arms = new Map(rows.map((r) => [r.arm, new Map()]));
  for (const r of rows) {
    if (!r.error && Number.isInteger(r.output_tokens) && !usedTools.has(key(r))) {
      arms.get(r.arm).set(key(r), r.output_tokens);
    }
  }
  const [normal, scrooge] = [arms.get('normal'), arms.get(`scrooge:${lang}/full`)];
  if (!normal || !scrooge) return { n: 0, ratio: NaN };
  const paired = [...normal.keys()].filter((k) => [...arms.values()].every((a) => a.has(k)));
  const mid = (arm) => median(paired.map((k) => arm.get(k)));
  return { n: paired.length, ratio: 1 - mid(scrooge) / mid(normal) };
}

function savingsProblems(lang, meta, load) {
  if (!meta) return [`${lang}: no savings entry in LANG_META`];
  const files = [meta.results].flat();
  // Only the original five may use a `-report-` file. A `-core-` file names its corpus on each
  // row, so a run on the tuning corpus cannot pass for the held-out one.
  const kind = files.length === 1 && files[0].match(/^benchmarks\/published\/results-([a-z]+)-(report|core)-v\d+\.jsonl$/);
  if (!kind || kind[1] !== lang || (kind[2] === 'report' && !LEGACY_LANGS.includes(lang))) {
    return [`${lang}: needs one published held-out file, got ${files}`];
  }
  const rows = load(files[0].split('/').pop());
  const { n, ratio } = savings(rows, lang);
  const problems = [];
  if (kind[2] === 'core' && rows.some((r) => r.corpus !== `${lang}-report.txt`)) {
    problems.push(`${lang}: rows are not from ${lang}-report.txt`);
  }
  // A shorter answer from a newer model would read as a saving.
  const models = [...new Set(rows.map((r) => undated(r.model)))];
  if (models.join() !== undated(meta.model)) problems.push(`${lang}: rows ran on ${models}, LANG_META says ${meta.model}`);
  if (!(ratio >= FLOOR)) problems.push(`${lang}: saves ${ratio}, need ${FLOOR}`);
  if (Number(ratio.toFixed(2)) !== meta.ratio) problems.push(`${lang}: LANG_META says ${meta.ratio}, rows say ${ratio}`);
  if (n !== meta.n) problems.push(`${lang}: LANG_META says n=${meta.n}, rows say ${n}`);
  return problems;
}

test('every registry language saves at least half, and LANG_META matches the rows', () => {
  assert.deepEqual(VALID_LANGS.flatMap((l) => savingsProblems(l, savingsMeta(l, 'full'), readRows)), []);
});

test('savings guard bites', () => {
  const file = 'benchmarks/published/results-xx-core-v031.jsonl';
  const base = { run: 0, model: 'm1', corpus: 'xx-report.txt', turns: 1 };
  const problems = (scrooge, meta = {}, extra = [], all = {}) => {
    const rows = [100, 1000, 3000].flatMap((t, i) => [
      { ...base, arm: 'normal', prompt_id: i, output_tokens: t },
      { ...base, arm: 'scrooge:xx/full', prompt_id: i, output_tokens: scrooge[i], ...all },
    ]);
    return savingsProblems('xx', { ratio: 0.6, results: [file], n: 3, model: 'm1', ...meta }, () => [...rows, ...extra]).join('\n');
  };
  assert.equal(problems([10, 400, 900]), '');
  assert.match(problems([10, 510, 900], { ratio: 0.49 }), /^xx: saves 0\.49/);
  assert.match(problems([10, 504, 900], { ratio: 0.5 }), /saves 0\.496/, 'rounding up does not reach the floor');
  assert.match(problems([10, 400, 900], { ratio: 0.61 }), /LANG_META says 0\.61/);
  assert.match(problems([10, 400, 900], { n: 4 }), /n=4/);
  assert.match(problems([10, 400, 900], { results: ['benchmarks/published/results-xx-tuning.jsonl'] }), /held-out/);
  assert.match(problems([10, 400, 900], { results: [file, file] }), /one published/);
  // A tool-using row takes its prompt out of both arms: medians 1000/400 become 1550/455.
  // So does an answer over several turns.
  for (const o of [{ tool_use_output_tokens: 9 }, { turns: 2 }]) {
    assert.match(
      problems([10, 400, 900], {}, [{ ...base, arm: 'scrooge:xx/full', prompt_id: 1, output_tokens: 400, ...o }]),
      /rows say 0\.706[\s\S]*rows say 2/
    );
  }
  assert.match(problems([10, 400, 900], { results: [file.replace('core', 'report')] }), /held-out/, 'no corpus on its rows');
  assert.match(problems([10, 400, 900], { results: [file.replace('xx', 'ko')] }), /held-out/, 'another language');
  assert.match(problems([10, 400, 900], {}, [], { corpus: 'xx.txt' }), /not from xx-report\.txt/);
  assert.match(problems([10, 400, 900], {}, [], { model: 'm2' }), /ran on m1,m2/);
  assert.match(problems([10, 400, 900], { model: 'm2' }), /LANG_META says m2/);
  assert.match(savingsProblems('xx', undefined).join(), /no savings entry/);
});
