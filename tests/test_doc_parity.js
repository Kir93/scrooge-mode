// Doc language-roster parity guard (release pre-flight — runs under `npm test`).
//
// When a new language ships (registry + LANG_META + rule files) it must also be
// reflected in the user-facing docs. Two gap classes slipped through when `hi`
// shipped, and this guards both so `/my-release`'s `npm test` pre-flight (and CI)
// catches them before publish:
//   (A) a registry language missing from a README language roster, and
//   (B) a stale brand count word ("trilingual (KO/EN/JA)") after the count changed.
// It also checks the savings headline reflects every *benchmarked* language, the
// SKILL register table has a row per language, and no stale two-language phrasing
// survives. It asserts presence, not exact wording — low false-positive, and it
// fires the moment a language is added without its doc updates.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VALID_LANGS, VALID_DIALS } from '../plugin/hooks/scrooge-config.js';
import { deriveEstimate } from '../plugin/hooks/scrooge-stats.js';
import { savingsMeta } from '../plugin/hooks/lang-meta.js';
import { changedResults, coreResults, coreVerdict } from './fixtures/core-verdict.js';
import { KEEP_WARNING } from './fixtures/register-rules.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const lineMatching = (body, re) => body.split('\n').find((l) => re.test(l));

// Languages that carry a measured savings ratio — probed through the public stats
// estimator instead of importing the private SAVINGS_RATIO constant. These MUST
// appear in the savings headline; an unbenchmarked language (in VALID_LANGS but
// with no ratio, which now says so explicitly) is intentionally NOT required there.
const benchmarkedLangs = VALID_LANGS.filter((l) => deriveEstimate(1000, l, 'full') != null);

// English count word for a roster of n languages; past the common ladder a brand
// may fall back to the count-agnostic "multilingual", which the check also accepts.
const LINGUAL = { 1: 'monolingual', 2: 'bilingual', 3: 'trilingual', 4: 'quadrilingual', 5: 'pentalingual', 6: 'hexalingual' };

// (A) Every registry language appears in each README's register-axis roster.
for (const f of ['README.md', 'README.ko.md']) {
  test(`${f} axis roster lists every registry language`, () => {
    const axis = lineMatching(read(f), /`\/scrooge \[lang\] \[dial\]`/);
    assert.ok(axis, `${f}: register axis line (\`/scrooge [lang] [dial]\` row) not found`);
    for (const lang of VALID_LANGS) {
      assert.ok(
        axis.includes(`\`${lang}\``),
        `${f}: axis roster missing \`${lang}\` — add it to the "two axes" line`
      );
    }
  });
}

// (B) The savings headline lists every benchmarked language (uppercase code).
for (const f of ['README.md', 'README.ko.md']) {
  test(`${f} savings headline lists every benchmarked language`, () => {
    const headline = lineMatching(read(f), /~\d+% KO/);
    assert.ok(headline, `${f}: savings headline line (~NN% KO …) not found`);
    for (const lang of benchmarkedLangs) {
      assert.ok(
        headline.includes(lang.toUpperCase()),
        `${f}: headline missing ${lang.toUpperCase()} — SAVINGS_RATIO.${lang} is set but the headline omits it`
      );
    }
  });
}

// (C) The SKILL register table carries a row for every language × shipped dial.
test('skills/scrooge/SKILL.md register table covers every language × dial', () => {
  const body = read('plugin/skills/scrooge/SKILL.md');
  for (const lang of VALID_LANGS) {
    for (const dial of VALID_DIALS) {
      const re = new RegExp('\\|\\s*' + lang.toUpperCase() + '\\s*·\\s*' + dial + '\\s*\\|');
      assert.match(body, re, `SKILL.md Registers table missing a "${lang.toUpperCase()} · ${dial}" row`);
    }
  }
});

// (D) The brand count word matches the language count (catches a stale
// "trilingual (KO/EN/JA)" after a 4th language shipped). README.ko.md uses the
// count-agnostic "다중언어", so only the English brand surfaces are checked.
const expectedLingual = LINGUAL[VALID_LANGS.length];
for (const f of ['README.md', 'README.ja.md']) {
  test(`${f} brand count word matches ${VALID_LANGS.length} languages`, () => {
    const body = read(f);
    const ok =
      (expectedLingual && new RegExp(`\\b${expectedLingual}\\b`, 'i').test(body)) ||
      /\bmultilingual\b/i.test(body);
    assert.ok(
      ok,
      `${f}: brand should say "${expectedLingual || 'multilingual'}" for ${VALID_LANGS.length} languages (or "multilingual")`
    );
  });
}

// (E) No stale two-language phrasing survives a multi-language product.
test('READMEs carry no stale "two languages" phrasing', () => {
  const stale = [
    ['README.md', /both languages/i],
    ['README.ko.md', /양\s*언어/],
  ];
  for (const [f, re] of stale) {
    assert.ok(
      !re.test(read(f)),
      `${f}: stale two-language phrase ${re} — use language-agnostic wording (covers ${VALID_LANGS.join('/')})`
    );
  }
});

// (F) No "measurement pending" claim survives for a language that already carries a
// measured section. The ZH self-contradiction (a "measurement is pending" sentence
// sitting above ZH's own measured fidelity/savings table) is the exact pattern this
// catches. Scoped to benchmarked languages (a set SAVINGS_RATIO membership defines),
// so a dial that publishes no ratio (lite — measured, NO-GO) never trips it.
const pendingPattern = {
  'README.md': (lang) => new RegExp(lang.toUpperCase() + '[^.\\n]*measurement is pending', 'i'),
  'README.ko.md': (lang) => new RegExp(lang.toUpperCase() + '[^.\\n]*측정[^.\\n]{0,6}대기'),
};
for (const [f, mk] of Object.entries(pendingPattern)) {
  test(`${f} carries no "measurement pending" for a benchmarked language`, () => {
    const body = read(f);
    for (const lang of benchmarkedLangs) {
      assert.ok(
        !mk(lang).test(body),
        `${f}: "${lang.toUpperCase()} … measurement pending" contradicts its measured section — remove the stale pending sentence`
      );
    }
  });
}

// (G) Every benchmarked (lang, full) carries complete savings provenance in
// LANG_META — ratio + results + n + model — so each headline ratio is traceable to
// its backing benchmark (results file(s), sample size, model). Presence-only, per
// field: `results` may be a multi-file array and `n` a per-file count, so no single
// fabricated n is ever required to pass. This is the G4 traceability guard: a ratio
// present but missing its provenance fails.
test('every benchmarked savings ratio carries results + n + model provenance', () => {
  for (const lang of benchmarkedLangs) {
    const meta = savingsMeta(lang, 'full');
    assert.ok(meta, `${lang}/full: benchmarked but no LANG_META savings entry`);
    assert.equal(typeof meta.ratio, 'number', `${lang}/full: ratio must be a number`);
    const results = meta.results;
    assert.ok(
      (Array.isArray(results) && results.length > 0) ||
        (typeof results === 'string' && results.length > 0),
      `${lang}/full: results provenance missing (backing benchmark file trail)`
    );
    assert.ok(meta.n != null, `${lang}/full: n (sample size) provenance missing`);
    assert.ok(
      typeof meta.model === 'string' && meta.model.length > 0,
      `${lang}/full: model provenance missing`
    );
  }
});

// (H) The LANG_META ratio a user sees in /scrooge-stats and the README table a
// reader recomputes from published rows must be the SAME measurement. They are two
// hand-maintained surfaces over one dataset, so they drift silently: before this
// guard ko carried an opus-4-7 ratio against an opus-4-8 table (2.5pp off) and the
// hi/zh ratios were transposed (3pp each, in opposite directions).
//
// Derivation, matching how the published tables are computed:
//   ratio = 1 − median(scrooge) / median(normal), rounded to 2 decimals.
// The README medians are the assertion's input, so a table edit that changes a
// number without updating LANG_META fails here rather than shipping.
function readmeMedians(body, lang) {
  // Number-only cells, in order. A savings cell like `~64% (per-prompt 69.6%)`
  // is not number-only, so it never masquerades as a median. A median may be a
  // half-integer (an even-N arm averages its two middle rows, e.g. ZH 1771.5).
  const numbers = (line) =>
    line
      .replace(/\*\*/g, '')
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim())
      .filter((c) => /^\d[\d,]*(?:\.\d+)?$/.test(c))
      .map((c) => Number(c.replace(/,/g, '')));

  const lines = body.split('\n');
  const armIdx = lines.findIndex((l) => l.includes(`\`scrooge:${lang}/full\``) && l.trim().startsWith('|'));
  if (armIdx === -1) return null;
  const armNums = numbers(lines[armIdx]);

  // Two README table shapes carry the same measurement:
  //   per-language — one median per row, with a `normal` row above in the table
  //   combined     — `| arm | normal | scrooge | savings | fidelity |` on one row
  if (armNums.length >= 2) return { normal: armNums[0], scrooge: armNums[1] };
  for (let i = armIdx; i >= 0 && lines[i].trim().startsWith('|'); i--) {
    if (/\|\s*`normal`\s*\|/.test(lines[i])) {
      const n = numbers(lines[i])[0];
      return n && armNums[0] ? { normal: n, scrooge: armNums[0] } : null;
    }
  }
  return null;
}

// (J) A register-drift note's version must stop being provisional once the release
// it names has actually shipped. RELEASE.md §1a requires the note to NAME a version,
// but the version is unknowable while the bump is still undecided — /my-release picks
// the level from Conventional Commit types, so the note is written with a provisional
// value and corrected in the release commit. Nothing forced that correction: a stale
// `(provisional` marker reads exactly like a real disposition to the next reader, and
// §1's pre-flight is human-run prose. This is the same shape as the "measurement
// pending" doc-truth guard above — the moment the version sources reach the version
// the note names, the marker is a lie and `npm test` says so.
test('a shipped register-drift note is no longer marked provisional', () => {
  const body = read('benchmarks/published/README.md');
  const current = JSON.parse(read('package.json')).version;
  const lines = body.split('\n').filter((l) => /\(provisional/i.test(l));
  for (const line of lines) {
    const m = line.match(/v(\d+\.\d+\.\d+)/);
    assert.ok(
      m,
      `drift note marked provisional but names no version — RELEASE.md §1a requires one:\n  ${line.trim()}`
    );
    assert.notEqual(
      m[1],
      current,
      `drift note still says "(provisional" for v${m[1]}, which is the shipped version ` +
        `in package.json — drop the provisional marker (or fix the version) before releasing`
    );
  }
});

test('LANG_META ratios match the README tables they are derived from', () => {
  const body = read('README.md');
  for (const lang of benchmarkedLangs) {
    const medians = readmeMedians(body, lang);
    assert.ok(medians, `README.md: no benchmark table row found for scrooge:${lang}/full`);
    const derived = Number((1 - medians.scrooge / medians.normal).toFixed(2));
    assert.equal(
      savingsMeta(lang, 'full').ratio,
      derived,
      `${lang}/full: LANG_META ratio disagrees with README (normal ${medians.normal} → scrooge ${medians.scrooge} = ${derived})`
    );
  }
});

// (I) The compression-scope contract (`## Boundaries` in the rules) is exposed in
// the product README. Without a row here an installer reads the whole README and
// still cannot tell whether their commit messages get compressed — the contract
// lived only in the rule bodies and `SKILL.md`. Both halves must be on the row:
// the permanent exclusion AND the docs-are-compressed side; stating one alone is
// the doc/behavior mismatch this spec exists to remove.
//
// The row label is the English literal `| Boundaries |` in BOTH READMEs (the KO
// table already labels a row `Safety auto-clarity`), so one anchor finds it in
// each. Scope is the KO/EN canonical pair; `README.ja.md`/`README.zh.md` are
// lightweight landings with no Surface table at all.
//
// Marker provenance differs per language, and only the EN side is a shared string:
// `tests/test_doc_boundaries.js` pins `Docs / prose artifacts` and the English
// exclusion label in all five rule bodies, so the EN row cannot describe a
// boundary the rules do not state. The KO markers are that same contract in
// Korean — `rules/ko/full.md` writes the exclusion label in English, so there is
// no Korean string in the rules to share. They are pinned here alone, which is
// what the row-correspondence check below exists to cover.
const BOUNDARIES_MARKERS = {
  'README.md': {
    heading: '## Surface',
    markers: ['commit messages', 'PR descriptions', 'Docs / prose artifacts'],
  },
  'README.ko.md': {
    heading: '## 표면',
    markers: ['커밋 메시지', 'PR 설명', 'Docs·prose 산출물'],
  },
};

// The lines of one `## ` section's first markdown table, header and separator
// dropped. Bounded by the next `## ` heading so a vanished table fails loudly
// instead of silently measuring whatever table comes next.
function surfaceRows(f, heading) {
  const lines = read(f).split('\n');
  const start = lines.findIndex((l) => l.trim() === heading);
  assert.ok(start !== -1, `${f}: "${heading}" section not found`);
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) {
      if (rows.length > 0) break; // table ended
      continue; // not reached it yet
    }
    if (/^\|[\s|:-]+\|$/.test(line)) continue; // separator
    rows.push(line);
  }
  assert.ok(rows.length > 0, `${f}: no table found under "${heading}"`);
  return rows.slice(1); // drop the header row
}

for (const [f, { heading, markers }] of Object.entries(BOUNDARIES_MARKERS)) {
  test(`${f} Surface table carries the Boundaries row`, () => {
    // Searched inside the section, not the whole file: a row that migrated out of
    // the Surface table would otherwise keep this test green.
    const rows = surfaceRows(f, heading).filter((l) => /^\|\s*Boundaries\s*\|/.test(l));
    // Exactly one: a duplicated row passes a presence check AND the row-count
    // check below when both READMEs duplicate it, so neither would catch it.
    assert.equal(rows.length, 1, `${f}: expected exactly one \`| Boundaries |\` row in ${heading}, found ${rows.length}`);
    const [row] = rows;
    for (const marker of markers) {
      assert.ok(
        row.includes(marker),
        `${f}: Boundaries row does not mention "${marker}" — state both halves of the contract`
      );
    }
  });
}

test('both README Surface tables have the same number of rows', () => {
  // A row added to one README only is the drift class this catches: the two
  // tables are hand-maintained mirrors, and a missing row reads as a contract
  // that does not apply to that language's readers.
  assert.equal(
    surfaceRows('README.md', '## Surface').length,
    surfaceRows('README.ko.md', '## 표면').length,
    'README.md and README.ko.md Surface tables disagree on row count'
  );
});

// (K) The goal sentence sits above the savings headline, and the headline names the
// workload it was measured on (ADR-006 D1) — a goal below or a bare percentage reads as
// a claim about every session.
const GOAL = {
  'README.md': {
    goal: /^\*\*Goal:\*\* .*chat-prose output tokens.*half of the default mode.*core preservation/,
    workload: ['single-turn chat prose', 'output-only'],
  },
  'README.ko.md': {
    goal: /^\*\*목표:\*\* .*chat-prose 출력 토큰.*기본 모드의 절반 이하.*핵심 보존/,
    workload: ['단일턴 chat prose', '출력만 압축'],
  },
};
for (const [f, { goal, workload }] of Object.entries(GOAL)) {
  test(`${f} states the goal above a headline that names its workload`, () => {
    const lines = read(f).split('\n');
    const goalAt = lines.findIndex((l) => goal.test(l));
    const headlineAt = lines.findIndex((l) => /~\d+% KO/.test(l));
    assert.ok(goalAt !== -1, `${f}: goal sentence not found`);
    assert.ok(goalAt < headlineAt, `${f}: the goal sentence must come before the headline`);
    for (const w of workload) assert.ok(lines[headlineAt].includes(w), `${f}: headline does not say "${w}"`);
  });
}

// (L) Claims nothing here measures. Session cost was measured and is not a saving
// (ADR-009 D6), and quality is only ever claimed as core preservation (ADR-009 D3).
const GAP = String.raw`(?:[^.\n]|\.(?! |$))*?`; // to the end of the sentence; "0.9" does not end one
const COST = String.raw`(?:(?:total|session) cost|총\s*비용|세션\s*비용)`;
const COST_CLAIM = new RegExp(String.raw`${COST}${GAP}\d\s*%|\d\s*%${GAP}${COST}`, 'i');
const QUALITY_CLAIM = /100\s*%\s*quality|quality\W*(?:(?:is|of|at|stays)\s+)?100\s*%|same quality|품질[은는이을도]?\W*100\s*%|100\s*%의?\s*품질|같은 품질/i;
// Emphasis and code marks come off first; "vs." and "e.g." do not end a sentence.
const forbiddenClaims = (body) =>
  body.replace(/[*`]/g, '').replace(/\b(vs|e\.g|i\.e)\./gi, '$1').split(/\n|(?<=[.!?])\s/).filter(
    (s) => COST_CLAIM.test(s) || (QUALITY_CLAIM.test(s) && !/core[- ]preservation|핵심 보존/i.test(s))
  );

for (const f of ['README.md', 'README.ko.md']) {
  test(`${f} makes no unmeasured cost or quality claim`, () => {
    assert.deepEqual(forbiddenClaims(read(f)), []);
  });
}

test('forbidden-claim guard bites, and leaves measured wording alone', () => {
  for (const bad of [
    'Cuts total cost by 21–31%.',
    'session cost (0.94×) falls 6%',
    'Saves 30% of your session cost.',
    '세션 총비용 30% 절감',
    '세션 비용을 12.5% 줄임',
    'Half the tokens, 100% quality.',
    'Same quality, fewer tokens.',
    '품질 100% 유지',
    '품질을 **100%** 유지함.',
    '100%의 품질',
    '**100%** quality',
    'Quality is 100%.',
    '총 비용 30% 절감',
    'Cuts total cost vs. the default by 30%.',
    '| Total cost vs. off | 30% |',
  ]) assert.equal(forbiddenClaims(bad).length, 1, bad);
  for (const ok of [
    'cut total billed output by **52%**',
    'Core preservation, not 100% quality in general.',
    '핵심 보존 기준 품질 100%',
    'Total cost was not measured. Output fell 60%.',
  ]) assert.deepEqual(forbiddenClaims(ok), [], ok);
});

// (M) The core-preservation verdict in each README is the one its published rows give.
// A language without rows fails: the original five may fall short, but not go unreported.
const CORE_TABLE = {
  'README.md': { heading: '### Core preservation', pass: 'pass', fail: 'below the default mode' },
  'README.ko.md': { heading: '### 핵심 보존', pass: '통과', fail: '핵심 보존 미달' },
};

// Cells after the register name: N, core control, core scrooge, safety control, safety
// scrooge, verdict.
function verdictProblems(body, { heading, pass, fail }, langs, load = coreResults, model = undefined) {
  const [, section = ''] = body.split(`\n${heading}\n`);
  const rows = section.split(/\n#{2,3} /)[0].split('\n');
  return langs.flatMap((lang) => {
    const v = coreVerdict(load(lang), lang, model);
    if (v.problems.length) return v.problems;
    const row = rows.find((l) => l.startsWith(`| \`scrooge:${lang}/full\` |`));
    if (!row) return [`${lang}: no row under "${heading}"`];
    const got = row.split('|').slice(2, -1).map((c) => c.replace(/\*\*/g, '').trim());
    const want = [v.n, v.control.core, v.scrooge.core, v.control.safety, v.scrooge.safety, v.pass ? pass : fail].map(String);
    return JSON.stringify(got) === JSON.stringify(want) ? [] : [`${lang}: README says ${got}, rows say ${want}`];
  });
}

for (const [f, spec] of Object.entries(CORE_TABLE)) {
  test(`${f} core-preservation verdicts match the published rows`, () => {
    assert.deepEqual(verdictProblems(read(f), spec, VALID_LANGS), []);
  });
}

test('verdict guard bites', () => {
  const spec = CORE_TABLE['README.ko.md'];
  const rows = ['normal', 'normal#2', 'scrooge:xx/full'].flatMap((arm) =>
    Array.from({ length: 10 }, (_, prompt_id) => ({
      arm, prompt_id, run: 0, model: 'g', corpus: 'xx-report.txt', output_tokens: 9, reference_tokens: 9,
      reference_arm: 'normal', core_answer: true, core_reason: true,
      no_altered_claim: !(arm.startsWith('scrooge') && prompt_id === 9), safety_kept: null,
      core_undecided: [], judge_runs: 3, judge_models: ['j'],
    })));
  const doc = (cells, heading = spec.heading) => `## 벤치마크\n\n${heading}\n\n| \`scrooge:xx/full\` | ${cells} |\n\n### 다음\n`;
  const problems = (body, load = () => rows) => verdictProblems(body, spec, ['xx'], load, 'j').join();
  assert.equal(problems(doc('10 | 10 | 9 | 0 | 0 | **핵심 보존 미달**')), '');
  assert.match(problems(doc('10 | 10 | 9 | 0 | 0 | 통과')), /xx: README says .*통과/);
  assert.match(problems(doc('10 | 10 | 10 | 0 | 0 | 핵심 보존 미달')), /rows say 10,10,9/);
  assert.match(problems(doc('10 | 10 | 9 | 0 | 0 | 핵심 보존 미달', '### 다른 절')), /no row under/);
  assert.match(problems(doc('10 | 10 | 9 | 0 | 0 | 핵심 보존 미달'), () => null), /xx: no published core results/);
});

// (N) The goal sentence names exactly the languages whose verdict is a pass.
const MET = {
  'README.md': /the second is (?:met in ([A-Z/ ·,]+?) only so far|not met in any yet)/,
  'README.ko.md': /뒤의 것은 아직 (?:([A-Z/ ·,]+?)만 달성|어느 언어도 미달성)/,
};
function goalProblems(body, re, passing) {
  const m = body.split('\n').find((l) => /^\*\*(?:Goal|목표):\*\*/.test(l))?.match(re);
  if (!m) return ['the goal sentence does not say which languages keep the core'];
  const named = ((m[1] ?? '').match(/[A-Z]{2}/g) ?? []).sort().join();
  const want = passing.map((l) => l.toUpperCase()).sort().join();
  return named === want ? [] : [`goal names ${named || 'none'}, passing: ${want || 'none'}`];
}

for (const [f, re] of Object.entries(MET)) {
  test(`${f} goal sentence names the languages that pass core preservation`, () => {
    const passing = VALID_LANGS.filter((l) => coreVerdict(coreResults(l), l).pass);
    assert.deepEqual(goalProblems(read(f), re, passing), []);
  });
}

test('goal guard bites', () => {
  const goal = (s) =>
    goalProblems(`intro\n**목표:** 앞. 뒤의 것은 아직 ${s}([판정](#x)).`, MET['README.ko.md'], ['zh', 'ko']).join();
  assert.equal(goal('KO·ZH만 달성'), '');
  assert.match(goal('ZH만 달성'), /goal names ZH, passing: KO,ZH/);
  assert.match(goal('KO·JA·ZH만 달성'), /goal names JA,KO,ZH/);
  assert.match(goal('어느 언어도 미달성'), /goal names none/);
  assert.match(goal('모두 달성'), /does not say/);
  assert.deepEqual(goalProblems('**Goal:** the second is not met in any yet', MET['README.md'], []), []);
});

// (O) The one-line headline carries the same ratios as LANG_META.
const headlineRatios = (line) =>
  Object.fromEntries([...line.matchAll(/~(\d+)% ([A-Z]{2})\b/g)].map(([, n, l]) => [l.toLowerCase(), Number(n)]));
for (const f of ['README.md', 'README.ko.md', 'plugin/README.md']) {
  test(`${f} headline percentages are the LANG_META ratios`, () => {
    const want = Object.fromEntries(benchmarkedLangs.map((l) => [l, Math.round(savingsMeta(l, 'full').ratio * 100)]));
    assert.deepEqual(headlineRatios(lineMatching(read(f), /~\d+% KO/)), want);
  });
}

// The chart repeats the KO/EN medians twice more: its alt text in each README, and the image.
for (const f of ['README.md', 'README.ko.md', 'assets/benchmark.svg']) {
  test(`${f} benchmark chart text carries the headline medians`, () => {
    // The image states them twice, drawn and in <desc>; each has to be right by itself.
    const texts = f.endsWith('.svg')
      ? [read(f).replace(/<desc[\s\S]*?<\/desc>/, ''), read(f).match(/<desc[\s\S]*?<\/desc>/)[0].replace(/\(-/g, '(−')]
      : [lineMatching(read(f), /assets\/benchmark\.svg" alt=/)];
    for (const lang of ['ko', 'en']) {
      const { normal, scrooge } = readmeMedians(read('README.md'), lang);
      const { ratio, model } = savingsMeta(lang, 'full');
      for (const want of [model, String(normal), String(scrooge), `−${Math.round(ratio * 100)}%`]) {
        for (const text of texts) assert.ok(text.includes(want), `${f}: chart text for ${lang} lacks ${want}`);
      }
    }
  });
}

// (P) A changed register reports what it cost and what it moved: added injection tokens,
// input and output priced apart, and failures per item before and after. Everything but the
// token count and the prices is recomputed from the published rows.
const CHANGE_HEADING = '### The kept-warning sentence — measured 2026-12-22';
const PRICE = { write: 5, read: 0.2, output: 20 }; // claude-opus-5-6, dollars per million tokens
const dollars = (x) => (Number(x.toFixed(2)) < 0 ? '−' : '+') + '$' + Math.abs(x).toFixed(2);

function changeReportProblems(body, langs, load = changedResults) {
  const [, section = ''] = body.split(`\n${CHANGE_HEADING}\n`);
  const tables = section.split(/\n#{2,3} /)[0].split('\n\n').map((b) => b.split('\n').filter((l) => l.startsWith('|')));
  const cellsOf = (header, lang) => {
    const row = tables.find((t) => t[0]?.includes(header))?.find((l) => l.startsWith(`| \`scrooge:${lang}/full\` |`));
    return row?.split('|').slice(2, -1).map((c) => c.trim());
  };
  return langs.flatMap((lang) => {
    const { rows, before } = load(lang);
    const [old, now] = [before, rows].map((rs) => rs.filter((r) => r.arm === `scrooge:${lang}/full`));
    const problems = [];
    const check = (name, got, want) => {
      if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${lang}: ${name} says ${got}, rows say ${want}`);
    };
    const failed = (rs, k) => rs.filter((r) => r[k] === false).length;
    check('failures', cellsOf('Safety warning lost', lang), [
      String(now.length),
      ...['core_answer', 'core_reason', 'no_altered_claim', 'safety_kept'].map((k) => `${failed(old, k)} → ${failed(now, k)}`),
    ]);

    const cost = cellsOf('Added tokens', lang);
    const added = Number(cost?.[0]);
    if (!Number.isInteger(added) || added <= 0) return [...problems, `${lang}: no added injection tokens`];
    const mean = (rs) => rs.reduce((n, r) => n + r.output_tokens, 0) / rs.length;
    const input = (added * PRICE.write) / 1000;
    const output = ((mean(now) - mean(old)) * PRICE.output) / 1000;
    check('cost', cost.slice(1), [
      dollars(input), dollars((added * PRICE.read) / 1000), `${mean(old).toFixed(0)} → ${mean(now).toFixed(0)}`,
      dollars(output), dollars(input + output),
    ]);
    return problems;
  });
}

test('register change report: the changed registers are priced, with what they still lose', () => {
  const changed = VALID_LANGS.filter((l) => read(`plugin/rules/${l}/full.md`).includes(KEEP_WARNING[l]));
  assert.ok(changed.length > 0, 'no changed register found');
  assert.deepEqual(changeReportProblems(read('benchmarks/README.md'), changed), []);
});

test('register change report guard bites', () => {
  const rows = (tokens, lost) => Array.from({ length: 2 }, (_, i) => ({
    arm: 'scrooge:xx/full', output_tokens: tokens, core_answer: true, core_reason: true, no_altered_claim: true,
    safety_kept: i >= lost,
  }));
  const load = () => ({ before: rows(500, 2), rows: rows(450, 1) });
  const failures = '2 | 0 → 0 | 0 → 0 | 0 → 0 | 2 → 1';
  const cost = '100 | +$0.50 | +$0.02 | 500 → 450 | −$1.00 | −$0.50';
  const problems = ({ f = failures, c = cost, heading = CHANGE_HEADING } = {}) => changeReportProblems([
    `# x\n\n${heading}`,
    `| Register | N | Safety warning lost |\n| - |\n| \`scrooge:xx/full\` | ${f} |`,
    `| Register | Added tokens |\n| - |\n| \`scrooge:xx/full\` | ${c} |`,
    '### next',
  ].join('\n\n'), ['xx'], load).join();
  assert.equal(problems(), '');
  assert.match(problems({ f: failures.replace('2 → 1', '2 → 0') }), /failures says .*2 → 0, rows say .*2 → 1/);
  assert.match(problems({ c: cost.replace('−$0.50', '−$1.50') }), /cost says .*−\$1\.50, rows say .*−\$0\.50/);
  assert.match(problems({ c: cost.replace('100', '120') }), /rows say \+\$0\.60/);
  assert.match(problems({ c: cost.replace('100', 'n/a') }), /no added injection tokens/);
  assert.match(problems({ heading: '### Another section' }), /failures says .*no added injection tokens/);
});
