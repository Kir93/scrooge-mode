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
    control,
    scrooge,
    pass: problems.length === 0 && scrooge.core >= control.core &&
      scrooge.safety >= control.safety && bothSafety(1) >= bothSafety(0),
  };
}
