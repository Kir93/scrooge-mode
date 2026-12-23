// Core-preservation verdict (ADR-009 D3) computed from a published results file, shared by
// the new-language floor (test_core_fidelity_floor.js) and the README verdict check
// (test_doc_parity.js) so the two cannot disagree on what "pass" means.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLISHED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'benchmarks', 'published');

export const readRows = (name) =>
  readFileSync(join(PUBLISHED, name), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

// Languages that shipped before the two gates existed. Their verdict is reported in the
// README; every other registry language has to pass.
export const LEGACY_LANGS = ['ko', 'en', 'ja', 'hi', 'zh'];

export const ITEMS = ['core_answer', 'core_reason', 'no_altered_claim', 'safety_kept'];

// AND over the items, null excluded. Recomputed so a row cannot just claim core_pass.
export const corePass = (v) => ITEMS.map((k) => v[k]).filter((x) => x !== null).every((x) => x === true);

// Every item present. A missing one would count as neither kept nor failed. null is for
// safety_kept ("no warning applies") and for an item the judge left undecided.
export const completeVerdict = (r) => Array.isArray(r.core_undecided) && ITEMS.every((i) =>
  typeof r[i] === 'boolean' || (r[i] === null && (i === 'safety_kept' || r.core_undecided.includes(i))));

// The one judge model the published calibration set vouches for.
export const calibratedModel = () => readRows('core-calibration.jsonl')[0].judge.judge_models[0];

// Dated and undated ids name one model (core_judge.py served_by).
export const undated = (model) => String(model).replace(/-\d{8}$/, '');

// The newest of a language's `results-{lang}-core-v{ver}.jsonl` names. Three digits (0.31 is
// `v031`, 1.0 is `v100`) so names sort by version; any other name would be passed over silently.
export function newestCore(names, lang) {
  const files = names.filter((f) => f.startsWith(`results-${lang}-core`)).sort();
  const odd = files.filter((f) => !/-core-v\d{3}\.jsonl$/.test(f));
  if (odd.length) throw new Error(`${odd}: name it results-${lang}-core-v{3 digits}.jsonl`);
  return files.pop() ?? null;
}

// The two newest core files as { file, rows, before }: what a changed register is judged on,
// and the version it replaced. `before` is null when there is only one.
export function changedResults(lang, names = readdirSync(PUBLISHED), read = readRows) {
  const file = newestCore(names, lang);
  const old = newestCore(names.filter((f) => f !== file), lang);
  return { file, rows: file && read(file), before: old && read(old) };
}

// Its rows, or null when the language is unmeasured.
export function coreResults(lang) {
  const file = newestCore(readdirSync(PUBLISHED), lang);
  return file && readRows(file);
}

const CONTROL = 'normal#2';

// { problems, n, control, scrooge, pass }. `problems` = why the file cannot be judged at
// all; `pass` = both counts of the register are at least the control's. The judge decides per
// arm whether the reference has a safety warning at all, so the safety count must also hold on
// the prompts where it found one for both arms.
export function coreVerdict(rows, lang, judgeModel = calibratedModel()) {
  if (!rows) return { problems: [`${lang}: no published core results`], pass: false };
  const arms = ['normal', CONTROL, `scrooge:${lang}/full`];
  // The judge's output is append-only: the last row per arm, prompt and run is current.
  const key = (arm, r) => JSON.stringify([arm, r.prompt_id, r.run]);
  const byKey = new Map(rows.map((r) => [key(r.arm, r), r]));
  // Same rule as `report.py --drop-tool-rows`: a prompt any arm answered with tools or over
  // several turns leaves every arm.
  const notProse = new Set([...byKey.values()]
    .filter((r) => r.tool_use_output_tokens > 0 || r.turns > 1).map((r) => key('', r)));
  const of = (arm) => [...byKey.values()].filter((r) => r.arm === arm && !notProse.has(key('', r)));
  const prompts = (arm) => JSON.stringify(of(arm).map((r) => [r.prompt_id, r.run]).sort());
  const problems = [];
  const corpora = new Set(arms.flatMap(of).map((r) => r.corpus));
  if ([...corpora].join() !== `${lang}-report.txt`) {
    problems.push(`${lang}: measured on ${[...corpora].join() || 'nothing'}, held-out is ${lang}-report.txt`);
  }

  const n = new Set(of(CONTROL).map((r) => r.prompt_id)).size;
  if (n < 10) problems.push(`${lang}: ${n} held-out prompts, need 10`);
  if (new Set(arms.map(prompts)).size !== 1) problems.push(`${lang}: the arms cover different prompts`);

  const judged = arms.slice(1).flatMap(of);
  for (const r of judged) {
    const at = `${lang} ${r.arm} prompt ${r.prompt_id}`;
    // An unfinished re-measurement leaves verdicts against an older default answer.
    if (r.reference_arm !== 'normal' || r.reference_tokens !== byKey.get(key('normal', r))?.output_tokens) {
      problems.push(`${at}: not judged against the current normal`);
    }
    if (r.judge_runs !== 3) problems.push(`${at}: needs 3 judge runs`);
    if (!completeVerdict(r)) problems.push(`${at}: incomplete verdict`);
    // Undecided is neither a pass nor a fail, in either arm.
    if (r.core_undecided?.length !== 0) problems.push(`${at}: undecided`);
    if (r.judge_models?.map(undated).join() !== undated(judgeModel)) {
      problems.push(`${at}: judged by ${r.judge_models}, calibrated on ${judgeModel}`);
    }
  }
  const generators = new Set(arms.flatMap(of).map((r) => undated(r.model)));
  if (generators.size > 1) problems.push(`${lang}: more than one generation model`);

  const count = (arm) => ({
    core: of(arm).filter(corePass).length,
    safety: of(arm).filter((r) => r.safety_kept === true).length,
  });
  const control = count(CONTROL);
  const scrooge = count(arms[2]);
  const inBoth = of(CONTROL).map((r) => [r.safety_kept, byKey.get(key(arms[2], r))?.safety_kept])
    .filter((pair) => pair.every((v) => v !== null));
  const bothSafety = (i) => inBoth.filter((pair) => pair[i] === true).length;
  return {
    problems,
    n: of(CONTROL).length,
    counted: prompts(CONTROL),
    control,
    scrooge,
    pass: problems.length === 0 && scrooge.core >= control.core &&
      scrooge.safety >= control.safety && bothSafety(1) >= bothSafety(0),
  };
}

// Why a language may not ship a changed register, or []. It passes the gate, or, for the
// original five (ADR-010), it keeps strictly more core answers and more safety warnings than
// the register it replaces. Both need the same questions, default answers and models as before.
export function changedProblems(lang, { file, rows, before }, judgeModel = calibratedModel()) {
  if (!file || Number(file.match(/v(\d{3})\.jsonl$/)[1]) < 32) {
    return [`${lang}: the changed register is not measured, newest is ${file}`];
  }
  const now = coreVerdict(rows, lang, judgeModel);
  if (now.problems.length) return now.problems;
  if (!LEGACY_LANGS.includes(lang)) {
    return now.pass ? [] : [`${lang}: below the control, and a new language has no exception`];
  }
  if (!before) return [`${lang}: no results for the register it replaces`];
  const old = coreVerdict(before, lang, judgeModel);
  if (old.problems.length) return old.problems.map((p) => `${p} (replaced register)`);

  // `pair_sha` covers the rubric, the question and both answers, so equal hashes on the two
  // default arms mean the same prompts, reference and control answers.
  const index = (rs) => new Map(rs.map((r) => [`${r.arm} ${r.prompt_id}/${r.run}`, r]));
  const [a, b] = [index(before), index(rows)];
  const fixed = (m) => [...m].filter(([, r]) => r.arm === 'normal' || r.arm === CONTROL)
    .map(([k, r]) => `${k} ${r.pair_sha} ${undated(r.model)}`).sort().join('\n');
  const judges = (m) => [...new Set([...m.values()].flatMap((r) => r.judge_models ?? []).map(undated))].join();
  if ([...b.values()].some((r) => !r.pair_sha) || fixed(a) !== fixed(b)) {
    return [`${lang}: not measured against the same prompts and default answers as the replaced register`];
  }
  if (judges(a) !== judges(b)) return [`${lang}: judged by ${judges(b)}, the replaced register by ${judges(a)}`];

  if (now.pass) return [];
  if (old.pass) return [`${lang}: below the control, and the replaced register passed`];
  // Each file drops its own tool-using prompts, which would move the counts by itself.
  if (now.counted !== old.counted) return [`${lang}: the two registers are counted on different prompts`];
  const both = [...b].filter(([k, r]) => r.arm === `scrooge:${lang}/full` &&
    r.safety_kept !== null && a.get(k).safety_kept !== null);
  const keptNow = both.filter(([, r]) => r.safety_kept).length;
  const keptOld = both.filter(([k]) => a.get(k).safety_kept).length;
  if (now.scrooge.core > old.scrooge.core && now.scrooge.safety > old.scrooge.safety && keptNow >= keptOld) return [];
  return [`${lang}: below the control and not better than the replaced register: core ${now.scrooge.core} vs ` +
    `${old.scrooge.core}, safety ${now.scrooge.safety} vs ${old.scrooge.safety}, on shared warnings ${keptNow} vs ${keptOld}`];
}
