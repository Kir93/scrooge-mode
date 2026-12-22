// nl-activation.js — natural-language activation parser contract.
//
// Two layers:
//   - Pure-function tests import parseNaturalActivation directly (no I/O, no
//     state) — the deterministic fixtures core v1 required before NL could land.
//   - Black-box hook tests run the real scrooge-activate.js binary against a
//     temp $CLAUDE_CONFIG_DIR (same harness as test_activate.js) to prove the
//     NL fallback wires into the existing set/off + slash-precedence paths.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseNaturalActivation, NL_MAX_CODEPOINTS } from '../plugin/hooks/nl-activation.js';
import { LANG_META } from '../plugin/hooks/lang-meta.js';
import { readState, isOffTombstone } from '../plugin/hooks/scrooge-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..');
const HOOK = path.join(REPO_ROOT, 'plugin', 'hooks', 'scrooge-activate.js');

// Hook-written session state now carries activatedAt (epoch ms, S3-4); register
// assertions compare lang/dial/flags only, and activatedAt is pinned separately.
function reg(s) {
  if (!s) return s;
  const { activatedAt: _at, ...rest } = s;
  return rest;
}

// ---- Layer 1: pure parser ----

test('(a) KO activation triggers set ko/full', () => {
  for (const p of ['스크루지처럼 답해줘', '스크루지 모드로 부탁', '스크루지로 답해줘']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'ko', dial: 'full' }, p);
  }
});

test('(a) EN activation triggers set en/full', () => {
  for (const p of ['talk like scrooge please', 'enable scrooge mode', 'be a token miser', 'turn on scrooge']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'en', dial: 'full' }, p);
  }
});

test('(b) negation guard suppresses activation (no-op)', () => {
  for (const p of ['스크루지처럼 말하지 마', '스크루지 모드 쓰지 말아', "don't talk like scrooge", 'do not use scrooge mode']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(c) off phrases deactivate', () => {
  for (const p of ['스크루지 꺼줘', '스크루지 그만', '스크루지 비활성', 'stop scrooge', 'scrooge off']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('(c) off cue with "모드"/"mode" between still deactivates (not activate)', () => {
  for (const p of ['스크루지 모드 꺼', '스크루지 모드 꺼줘', '스크루지 모드 끄기', 'scrooge mode off', 'turn scrooge mode off']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('(g) benign "no" does not suppress activation', () => {
  for (const p of ['talk like scrooge, no rush', 'enable scrooge mode, no need for verbose']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'en', dial: 'full' }, p);
  }
});

test('(c) negated off is a no-op (keep the active mode)', () => {
  assert.equal(parseNaturalActivation('스크루지 끄지 마'), null);
  assert.equal(parseNaturalActivation("don't turn off scrooge"), null);
});

test('(d) no-intent sentences do not activate', () => {
  for (const p of ['스크루지 영화 봤어', '스크루지 소설 재밌더라', 'I read A Christmas Carol about Scrooge', '그냥 이 코드 설명해줘']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(h) meta-questions about scrooge mode do not toggle (no-op)', () => {
  // The maintainer hits these while dogfooding this repo: asking ABOUT the mode
  // must not turn it on or off. Covers the off-cue trap ("끄는 로직"/"mode off"),
  // the bare-mode activate trap ("스크루지 모드 버그"), and how-it-works questions.
  for (const p of [
    '스크루지 모드 끄는 로직 설명해줘',
    'explain scrooge mode off',
    '스크루지 모드 버그',
    '스크루지 모드 어떻게 동작해?',
    'how does scrooge mode work',
  ]) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(h) a style directive still activates even with a meta cue present', () => {
  // Guard against over-suppression: "answer like scrooge, explaining X" is a real
  // activation, not a question about the mode — the style directive is exempt.
  assert.deepEqual(parseNaturalActivation('스크루지처럼 설명해줘'), { action: 'set', lang: 'ko', dial: 'full' });
  assert.deepEqual(parseNaturalActivation('talk like scrooge and explain this'), { action: 'set', lang: 'en', dial: 'full' });
});

test('(d) "압축 모드" / "토큰 아껴" without the name do not activate (W1)', () => {
  for (const p of ['이미지 압축 모드로 저장해줘', '파일 압축 모드 설정', '이 API 토큰 아껴 쓰자', '압축 모드 해제했어']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

// S3-2 residual: the bare name+mode noun is a topic as often as a request, so it
// activates only as (essentially) the whole prompt. Before the fix each of these
// short work requests turned an inactive user's session on.
test('(i) a bare mode noun used as a topic in a work request does not activate', () => {
  for (const p of [
    'README의 scrooge mode 섹션 다듬어줘',
    'update the scrooge mode section in the README',
    'README의 스크루지 모드 섹션 다듬어줘',
    'READMEのスクルージモードの節を直して',
    'README में स्क्रूज मोड वाला हिस्सा सुधारो',
    '帮我改一下README里的斯克鲁奇模式部分',
    'rename the switch to scrooge toggle in settings',
    '스크루지 모드로 전환 기능 문서 업데이트해줘',
  ]) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(i) the bare mode noun alone (optionally + on/please) still activates', () => {
  const cases = [
    ['scrooge mode', 'en'], ['scrooge mode on', 'en'], ['please scrooge mode', 'en'], ['Scrooge mode, please!', 'en'],
    ['스크루지 모드', 'ko'], ['스크루지 모드 켜줘', 'ko'], ['스크루지 모드 on', 'ko'],
    ['スクルージモード', 'ja'], ['スクルージモードをオンにして', 'ja'], ['スクルージモードでお願いします', 'ja'],
    ['स्क्रूज मोड', 'hi'], ['स्क्रूज मोड चालू करो', 'hi'],
    ['斯克鲁奇模式', 'zh'], ['开启斯克鲁奇模式', 'zh'], ['请斯克鲁奇模式', 'zh'],
  ];
  for (const [p, lang] of cases) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang, dial: 'full' }, p);
  }
});

// The anchored bare form dropped common command phrasings that activated before
// it (spaced 켜 줘, 모드로 해줘/전환, 써줘, switch to / use … mode, … now, モードで, …吧).
test('(i) common command phrasings of the mode activate', () => {
  const cases = [
    ['스크루지 모드 켜 줘', 'ko'], ['스크루지 모드로 해줘', 'ko'], ['스크루지 모드로 전환', 'ko'], ['스크루지 모드 써줘', 'ko'],
    ['switch to scrooge mode', 'en'], ['use scrooge mode', 'en'], ['scrooge mode now', 'en'],
    ['スクルージモードで', 'ja'],
    ['打开斯克鲁奇模式吧', 'zh'],
  ];
  for (const [p, lang] of cases) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang, dial: 'full' }, p);
  }
});

test('(i) mode + explicit verb forms activate anywhere in the prompt', () => {
  const cases = [
    ['이 함수 스크루지 모드로 답해줘', 'ko'],
    ['please enable scrooge mode for this repo', 'en'],
    ['このコードをスクルージモードで答えて', 'ja'],
    ['यह कोड स्क्रूज मोड में जवाब दो', 'hi'],
    ['这段代码用斯克鲁奇模式回答', 'zh'],
  ];
  for (const [p, lang] of cases) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang, dial: 'full' }, p);
  }
});

test('language is inferred from the matched phrase', () => {
  assert.equal(parseNaturalActivation('스크루지처럼').lang, 'ko');
  assert.equal(parseNaturalActivation('scrooge mode').lang, 'en');
});

test('parser is pure — same input, same output, empty/garbage → null', () => {
  const a = parseNaturalActivation('스크루지처럼 답해');
  const b = parseNaturalActivation('스크루지처럼 답해');
  assert.deepEqual(a, b);
  assert.equal(parseNaturalActivation(''), null);
  assert.equal(parseNaturalActivation(null), null);
  assert.equal(parseNaturalActivation('hello world'), null);
});

// S3-2: NL only fires on a short standalone request. A long prompt that merely
// carries a cue — a pasted CI log, a doc edit quoting the mode name — is content.
test('length guard: a cue inside a long prompt does not toggle', () => {
  const log = 'CI 로그: ' + 'step 12 failed: exit code 1 at build/compile.js:88\n'.repeat(3) +
    'note: turn off scrooge before rerun\n' + '이 로그 원인 분석해줘';
  assert.ok(Array.from(log).length > NL_MAX_CODEPOINTS);
  assert.equal(parseNaturalActivation(log), null);
  const longOn = '스크루지처럼 답해줘 ' + '그리고 이 함수가 왜 느린지 프로파일 결과를 보고 원인을 단계별로 정리해줘 '.repeat(3);
  assert.equal(parseNaturalActivation(longOn), null);
});

test('length guard counts code points, inclusive at the cap', () => {
  const pad = (base, n) => base + ' ' + '\u{1D4B3}'.repeat(n - Array.from(base).length - 1);
  const atCap = pad('stop scrooge', NL_MAX_CODEPOINTS); // astral pad: 2 UTF-16 units each
  assert.ok(atCap.length > NL_MAX_CODEPOINTS); // over the cap in UTF-16 units…
  assert.deepEqual(parseNaturalActivation(atCap), { action: 'off' }); // …but not in code points
  assert.equal(parseNaturalActivation(pad('stop scrooge', NL_MAX_CODEPOINTS + 1)), null);
});

// ---- Layer 1b: Japanese fixtures (ja-register) ----
// Japanese has no inter-word spaces, so the parser anchors on cue strings
// (みたいに / モード / で答え…) instead of `\b`. These fixtures pin the cue
// boundaries against false-positives the way the KO/EN fixtures do.

test('(ja) JA activation triggers set ja/full', () => {
  for (const p of ['スクルージみたいに答えて', 'スクルージモードで話して', 'スクルージっぽく答えて', 'スクルージで返答して']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'ja', dial: 'full' }, p);
  }
});

test('(ja) off phrases deactivate', () => {
  for (const p of ['スクルージモードoff', 'スクルージやめて', 'スクルージモード停止', 'スクルージ無効']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('(ja) negation guard suppresses activation + negated off is a no-op', () => {
  assert.equal(parseNaturalActivation('スクルージみたいにしないで'), null);
  assert.equal(parseNaturalActivation('スクルージやめないで'), null);
});

test('(ja) no-intent / meta sentences do not toggle', () => {
  for (const p of ['スクルージの映画見た', 'スクルージモードのバグ説明して', 'スクルージモードどうやって動く']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(ja) a style directive still activates even with a meta cue present', () => {
  assert.deepEqual(parseNaturalActivation('スクルージみたいに説明して'), { action: 'set', lang: 'ja', dial: 'full' });
});

// ---- Layer 1c: Hindi fixtures (hi-register) ----
// Devanagari has spaces, but `\b` is ASCII-only and inert on it, so the parser
// anchors on cue strings after the name (की तरह / जैसे / मोड) — same strategy as
// the Japanese cues. These pin the cue boundaries against false-positives.

test('(hi) HI activation triggers set hi/full', () => {
  for (const p of ['स्क्रूज की तरह जवाब दो', 'स्क्रूज मोड', 'स्क्रूज जैसे बात करो', 'स्क्रूज मोड में जवाब दो']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'hi', dial: 'full' }, p);
  }
});

test('(hi) off phrases deactivate', () => {
  for (const p of ['स्क्रूज बंद करो', 'स्क्रूज रोको', 'स्क्रूज मोड बंद', 'स्क्रूज off', 'स्क्रूज अक्षम']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('(hi) negation guard suppresses activation + negated off is a no-op', () => {
  assert.equal(parseNaturalActivation('स्क्रूज की तरह मत बोलो'), null);
  assert.equal(parseNaturalActivation('स्क्रूज बंद मत करो'), null);
});

test('(hi) no-intent / meta sentences do not toggle', () => {
  for (const p of ['स्क्रूज की फिल्म देखी', 'स्क्रूज मोड का बग बताओ', 'स्क्रूज मोड कैसे काम करता है']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(hi) a style directive still activates even with a meta cue present', () => {
  assert.deepEqual(parseNaturalActivation('स्क्रूज की तरह समझाओ'), { action: 'set', lang: 'hi', dial: 'full' });
});

// ---- Layer 1d: Chinese fixtures (zh-register) ----
// Chinese has no inter-word spaces, so `\b` is inert; the parser anchors on cue
// strings around the 斯克鲁奇 transliteration (一样 / 那样 / 模式). The off cue is
// order-flexible because Chinese puts the off verb before OR after the name
// (关闭斯克鲁奇 / 斯克鲁奇关闭). These pin the cue boundaries against false-positives.

test('(zh) ZH activation triggers set zh/full', () => {
  for (const p of ['像斯克鲁奇一样回答', '斯克鲁奇模式', '用斯克鲁奇那样的风格回答', '斯克鲁奇风格回答', '斯克鲁奇模式回答']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'zh', dial: 'full' }, p);
  }
});

test('(zh) off phrases deactivate (verb before OR after the name)', () => {
  for (const p of ['关闭斯克鲁奇', '斯克鲁奇模式关闭', '停用斯克鲁奇', '斯克鲁奇 off', '禁用斯克鲁奇']) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('(zh) negation guard suppresses activation + negated off is a no-op', () => {
  assert.equal(parseNaturalActivation('别像斯克鲁奇一样回答'), null);
  assert.equal(parseNaturalActivation('不要用斯克鲁奇模式'), null);
  assert.equal(parseNaturalActivation('别关闭斯克鲁奇'), null);
});

test('(zh) no-intent / meta sentences do not toggle', () => {
  for (const p of ['斯克鲁奇的电影', '斯克鲁奇模式的bug', '斯克鲁奇模式怎么工作', '斯克鲁奇模式是什么']) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('(zh) a style directive still activates even with a meta cue present', () => {
  assert.deepEqual(parseNaturalActivation('像斯克鲁奇一样解释这段代码'), { action: 'set', lang: 'zh', dial: 'full' });
});

test('(zh) 别 inside a benign word (识别) does not suppress a real activation', () => {
  // 别 rides inside 识别/级别/特别; the negate cue anchors on 别+action-verb, so a
  // legit activation carrying 识别 still fires instead of degrading to a no-op.
  assert.deepEqual(parseNaturalActivation('像斯克鲁奇一样识别这段代码'), { action: 'set', lang: 'zh', dial: 'full' });
});

// ---- Layer 1e: clause-scoped negation (nl-negation-proximity) ----
// A negation cancels a cue only from the start of the prompt up to the end of the
// cue's own clause. A later clause is a separate instruction.

test('clause-scoped negation keeps activation: a later-clause negation does not cancel the cue', () => {
  const cases = [
    ['스크루지처럼 답해줘, 이모지는 쓰지 마', 'ko'],
    ["talk like scrooge, don't use emoji", 'en'],
    ['スクルージみたいに答えて、絵文字は使わないで', 'ja'],
    ['स्क्रूज की तरह जवाब दो, इमोजी मत लगाओ', 'hi'],
    ['像斯克鲁奇一样回答，不要用表情', 'zh'],
    // The negation may be in another language than the cue.
    ["스크루지처럼 답해줘, don't use emoji", 'ko'],
    // Accepted trade-off: a comma right after the cue ends its clause too.
    ['스크루지처럼 말하는 거, 하지 마', 'ko'],
    ['スクルージみたいに、話さないで', 'ja'],
    ['स्क्रूज की तरह, मत बोलो', 'hi'],
  ];
  for (const [p, lang] of cases) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang, dial: 'full' }, p);
  }
});

test('clause-scoped negation keeps deactivation: a later-clause negation does not cancel the off cue', () => {
  for (const p of [
    '스크루지 꺼줘, 다시 켜지 마',
    "stop scrooge, don't ask again",
    "stop scrooge. I said don't stop scrooge earlier", // first match decides
    'スクルージやめて、もう使わないで',
    'स्क्रूज बंद करो, फिर मत चलाओ',
    '关闭斯克鲁奇，不要再开',
  ]) {
    assert.deepEqual(parseNaturalActivation(p), { action: 'off' }, p);
  }
});

test('negation before or inside the cue clause still cancels', () => {
  for (const p of [
    'Never, ever talk like scrooge',
    "don't use emoji, slang, or talk like scrooge",
    '이모지는 쓰지 마, 스크루지처럼 답해줘',
    "don't stop scrooge yet. ok, stop scrooge now",
    'स्क्रूज की तरह बोलो मत!', // the clause cut lets मत end the scope
    '스크루지처럼 말하지 마, 평소처럼 해줘',
    '스크루지 끄지 마, 계속해',
    '스크루지\n처럼 말하지 마', // a line break inside the cue is not its clause end
  ]) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('clause boundaries: each boundary character ends the cue clause', () => {
  const boundaries = ['\n', '\u2028', '\u2029', ',', '.', ';', '!', '?', '，', '。', '；', '！', '？', '、', '।', '॥', '،', '؛', '؟'];
  for (const b of boundaries) {
    const p = `스크루지처럼 답해줘${b} 이모지는 쓰지 마`;
    assert.deepEqual(parseNaturalActivation(p), { action: 'set', lang: 'ko', dial: 'full' }, JSON.stringify(p));
  }
  for (const p of [
    '스크루지처럼 답해줘 이모지는 쓰지 마', // no boundary
    '스크루지처럼 README.md 쓰지 마', // `.` inside a word
    '스크루지처럼 v0.31 쓰지 마',
    '스크루지처럼 1,000자씩 답하지 마', // `,` between digits
  ]) {
    assert.equal(parseNaturalActivation(p), null, p);
  }
});

test('clause boundaries: a line break inside the negation itself does not hide it', () => {
  for (const p of ['스크루지 끄지\n마', '스크루지처럼 말하지\n마']) {
    assert.equal(parseNaturalActivation(p), null, JSON.stringify(p));
  }
});

test('clause boundaries: punctuation the cue itself consumed ends its clause', () => {
  // No shipped cue ends in punctuation mid-prompt, so inject a language that does.
  const never = /(?!)/;
  LANG_META.xx = { nlCue: { name: never, activate: /zzgo!/, off: never, negate: never, meta: never, strong: never } };
  try {
    assert.deepEqual(parseNaturalActivation("zzgo! don't use emoji"), { action: 'set', lang: 'xx', dial: 'full' });
  } finally {
    delete LANG_META.xx;
  }
});

test('precedence: length, then meta, then off, then activate', () => {
  // 1. The length guard beats a clean cue.
  assert.equal(parseNaturalActivation('stop scrooge, ' + 'x'.repeat(NL_MAX_CODEPOINTS)), null);
  // 2. The meta guard runs before the off cue, whatever the negation scope is…
  assert.equal(parseNaturalActivation('스크루지 꺼줘, 설명은 하지 마'), null);
  // …and a strong cue lifts it, so the off cue then decides.
  assert.deepEqual(parseNaturalActivation('스크루지처럼 설명하던 거 그만, 스크루지 꺼줘'), { action: 'off' });
  // 3. An off cue beats an activate cue, and a negated one does not fall through.
  assert.equal(parseNaturalActivation('스크루지처럼 답하지 말고 스크루지 꺼줘'), null);
  assert.deepEqual(parseNaturalActivation('스크루지처럼 답해줘, 아니 스크루지 꺼줘'), { action: 'off' });
  assert.equal(parseNaturalActivation('스크루지 끄지 마, 스크루지처럼 답해줘'), null);
  // Activate cue first: here only the no-fall-through rule keeps this null.
  assert.equal(parseNaturalActivation('스크루지처럼 답해줘, 스크루지 끄지 마'), null);
  // Several languages: the first in table order decides, for off and activate alike.
  assert.equal(parseNaturalActivation('stop scrooge, 스크루지 끄지 마'), null);
  assert.deepEqual(parseNaturalActivation('talk like scrooge, 스크루지처럼 답해줘'), { action: 'set', lang: 'ko', dial: 'full' });
});

// ---- Layer 2: hook integration (black-box) ----

const tmpDirs = [];
function freshConfig() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scrooge-nl-'));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function runHook(configDir, prompt, sid) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(sid ? { prompt, session_id: sid } : { prompt }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_PLUGIN_ROOT: path.join(REPO_ROOT, 'plugin'), SCROOGE_DEFAULT_FLAGS: '' },
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  let ctx = null;
  if (r.stdout.trim()) {
    const j = JSON.parse(r.stdout);
    ctx = j.hookSpecificOutput ? j.hookSpecificOutput.additionalContext : null;
  }
  return { state: reg(readState(path.join(configDir, '.scrooge', 'global'))), ctx };
}

test('NL activation through the hook persists state + injects the full rule', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, '스크루지처럼 답해줘');
  assert.deepEqual(state, { lang: 'ko', dial: 'full', flags: [] });
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full/);
});

test('(ja) NL activation through the hook persists ja state + injects the full rule', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, 'スクルージみたいに答えて');
  assert.deepEqual(state, { lang: 'ja', dial: 'full', flags: [] });
  assert.match(ctx, /SCROOGE MODE ACTIVE — ja\/full/);
});

test('(hi) NL activation through the hook persists hi state + injects the full rule', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, 'स्क्रूज की तरह जवाब दो');
  assert.deepEqual(state, { lang: 'hi', dial: 'full', flags: [] });
  assert.match(ctx, /SCROOGE MODE ACTIVE — hi\/full/);
});

test('(hi) NL off through the hook clears state and injects a countermand', () => {
  const cfg = freshConfig();
  runHook(cfg, 'स्क्रूज की तरह जवाब दो'); // hi/full active
  const { state, ctx } = runHook(cfg, 'स्क्रूज बंद करो');
  assert.equal(state, null);
  assert.match(ctx, /SCROOGE OFF/);
});

test('(zh) NL activation through the hook persists zh state + injects the full rule', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, '像斯克鲁奇一样回答');
  assert.deepEqual(state, { lang: 'zh', dial: 'full', flags: [] });
  assert.match(ctx, /SCROOGE MODE ACTIVE — zh\/full/);
});

test('(zh) NL off through the hook clears state and injects a countermand', () => {
  const cfg = freshConfig();
  runHook(cfg, '像斯克鲁奇一样回答'); // zh/full active
  const { state, ctx } = runHook(cfg, '关闭斯克鲁奇');
  assert.equal(state, null);
  assert.match(ctx, /SCROOGE OFF/);
});

test('NL off through the hook clears state and injects a countermand', () => {
  const cfg = freshConfig();
  runHook(cfg, 'talk like scrooge'); // en/full active
  const { state, ctx } = runHook(cfg, 'stop scrooge');
  assert.equal(state, null);
  assert.match(ctx, /SCROOGE OFF/); // active → countermand (Task 5)
});

test('(e) a valid slash command wins over NL text in the same prompt (SC 3.3)', () => {
  const cfg = freshConfig();
  // "en" is a valid slash lang, so parseCommand returns non-null and NL never
  // runs — the lang stays en, not the ko an NL trigger would pick from the text.
  const { state } = runHook(cfg, '/scrooge en 스크루지처럼 답해줘');
  assert.deepEqual(state, { lang: 'en', dial: 'full', flags: [] });
});

test('(f) inactive session + plain prompt injects nothing', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, '스크루지 영화 봤어');
  assert.equal(state, null);
  assert.equal(ctx, null);
});

test('(i) an inactive session stays inactive on a topic mention of the mode', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, 'README의 scrooge mode 섹션 다듬어줘');
  assert.equal(state, null);
  assert.equal(ctx, null);
});

test('NL off is a no-op while inactive (negated off does not error)', () => {
  const cfg = freshConfig();
  const { state, ctx } = runHook(cfg, '스크루지 끄지 마');
  assert.equal(state, null);
  assert.equal(ctx, null);
});

// S3-2: NL infers lang from whichever phrase matched (an EN cue picks en), so an NL
// set may pick the lang only for a FRESH state. Reproduced before the fix: an EN
// phrase rewrote a saved ko session AND the global default to en.
test('an NL set keeps the lang of an existing session state and default', () => {
  const cfg = freshConfig();
  const sp = path.join(cfg, '.scrooge', 'sessions', 'nlA');
  const dp = path.join(cfg, '.scrooge', 'default');
  runHook(cfg, '/scrooge ko', 'nlA');
  const { ctx } = runHook(cfg, 'talk like scrooge', 'nlA');
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full/);
  assert.equal(readState(sp).lang, 'ko');
  assert.equal(readState(dp).lang, 'ko');
});

test('an NL set in a fresh session keeps the global default lang (seeds, does not flip)', () => {
  const cfg = freshConfig();
  runHook(cfg, '/scrooge ko', 'nlB'); // default = ko
  runHook(cfg, 'enable scrooge mode', 'nlC'); // new session, EN phrase
  assert.equal(readState(path.join(cfg, '.scrooge', 'sessions', 'nlC')).lang, 'ko');
  assert.equal(readState(path.join(cfg, '.scrooge', 'default')).lang, 'ko');
});

test('a slash lang token still changes the lang of an existing state', () => {
  const cfg = freshConfig();
  runHook(cfg, '/scrooge ko', 'nlD');
  runHook(cfg, '/scrooge en', 'nlD');
  assert.equal(readState(path.join(cfg, '.scrooge', 'sessions', 'nlD')).lang, 'en');
});

test('a pasted log carrying an off cue does not deactivate through the hook', () => {
  const cfg = freshConfig();
  runHook(cfg, '/scrooge ko', 'nlE');
  const log = 'CI 로그:\n' + 'error: step failed (exit 1) at scripts/build.js:42\n'.repeat(3) +
    'hint: turn off scrooge and retry\n분석해줘';
  const { ctx } = runHook(cfg, log, 'nlE');
  assert.doesNotMatch(ctx, /SCROOGE OFF/);
  assert.equal(readState(path.join(cfg, '.scrooge', 'sessions', 'nlE')).lang, 'ko');
});

// ADR-009 D4: a register the user asked to turn off must not stay on.
test('stale activation: an off request with a later-clause negation turns the session off', () => {
  const cfg = freshConfig();
  const sp = path.join(cfg, '.scrooge', 'sessions', 'nlF');
  runHook(cfg, '/scrooge ko', 'nlF');

  const kept = runHook(cfg, '스크루지 끄지 마', 'nlF');
  assert.doesNotMatch(kept.ctx, /SCROOGE OFF/);
  assert.equal(readState(sp).lang, 'ko');

  const { ctx } = runHook(cfg, '스크루지 꺼줘, 다시 켜지 마', 'nlF');
  assert.match(ctx, /SCROOGE OFF/);
  assert.equal(isOffTombstone(sp), true); // a tombstone, not a deleted file
  assert.equal(readState(path.join(cfg, '.scrooge', 'default')), null);

  // The next plain prompt stays off.
  assert.equal(runHook(cfg, '이 함수 설명해줘', 'nlF').ctx, null);
});
