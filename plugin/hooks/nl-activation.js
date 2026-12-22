// nl-activation.js — natural-language activation parser for Scrooge.
//
// Companion to the slash parser (parseCommand in scrooge-activate.js). Where
// parseCommand handles explicit `/scrooge ...` invocations, this reads a plain
// prompt for natural-language intent to turn the mode on or off.
//
// Design constraints — the three reasons core v1 deferred NL activation to the
// growth slice, and how this module answers each:
//   - false-positive risk: a conservative trigger list (the "scrooge" name plus
//     an explicit action cue, or a small set of well-known phrases) combined
//     with a negation guard keeps stray mentions ("스크루지 영화 봤어") from
//     activating.
//   - lang × dial 2-axis difficulty: NL infers only the LANGUAGE axis (from the
//     matched phrase) and always uses dial=full — the only dial since `lite`
//     was retired in v0.23.0.
//   - G9 deterministic-test contract: this is a pure function — same prompt in,
//     same result out, no I/O and no state — so fixtures cover it exactly like
//     the slash parser.
//
// Return shape is isomorphic to parseCommand's, so the hook can feed it into the
// same set/off branches:
//   { action: 'set', lang, dial: 'full' } | { action: 'off' } | null
// null = no natural-language intent this turn (leave state untouched).
//
// The inferred lang only seeds a FRESH state: scrooge-activate.js keeps the lang of
// an existing session state or global default on an NL set, so a phrase that
// happens to be English inside a Korean prompt can't flip a saved ko register.
//
// The lean flag is slash-only — NL never sets it. An NL activation therefore
// keeps the session's existing flags, or seeds SCROOGE_DEFAULT_FLAGS on
// a fresh session, via the set-merge default path in scrooge-activate.js.
//
// Precedence — the one place it is written down; tests/test_nl_activation.js pins it:
//   1. Empty prompt, or more than NL_MAX_CODEPOINTS code points → null (length guard).
//   2. A name cue and a meta cue without a strong cue → null (meta-question guard).
//   3. An off cue → null if negated, else off. Never falls through to activate.
//   4. An activate cue → null if negated, else set.
//   5. Anything else → null.
// In 3 and 4, when cues of several languages match, the first in table order decides.
// A cue is negated by a negation in any language between the start of the prompt and
// the end of the cue's clause; one in a later clause is a separate instruction.
// Across paths: a valid slash command in the same prompt beats NL, and an NL set picks
// the language only for a fresh state (see above).
//
// The cues themselves (activate / off / negate / meta / strong, per language) live
// in LANG_META[lang].nlCue (hooks/lang-meta.js). This parser is now language-agnostic:
// it ORs each cue across every metaLangs() entry, so a new language is detected the
// moment it has a table row — no branch edit here. Splitting the original combined
// regexes per-language is behavior-identical (alternation `A|B` tested as one equals
// `A.test || B.test`; the `/i` flag only ever mattered for the English alternatives).

import { LANG_META, metaLangs } from './lang-meta.js';

// Length guard: NL toggling is meant for a short standalone request ("스크루지 꺼줘").
// A long prompt that merely mentions the mode — a pasted CI log containing
// "turn off scrooge", a doc-editing request quoting "scrooge mode" — is content,
// not a command, so beyond this many code points NL never fires (slash commands
// are unaffected). Code points, not UTF-16 units, so the cap is script-neutral.
export const NL_MAX_CODEPOINTS = 80;

// Clause ends, shared by every language so a new LANG_META row needs none of its own:
// line breaks, ASCII, fullwidth, Devanagari and Arabic punctuation. An ASCII period
// counts only before whitespace or the end, and an ASCII comma not between digits, so
// "README.md", "v0.31" and "1,000" stay whole.
const CLAUSE_END = /[\r\n\u2028\u2029;!?，。；！？、।॥،؛؟]|(?<!\d),|,(?!\d)|\.(?=\s|$)/;

// Index where the cue's clause ends. The search starts at the match's last character,
// since a cue regex may itself consume the closing punctuation.
function clauseEnd(text, match) {
  const from = match.index + match[0].length - 1;
  const end = text.slice(from).search(CLAUSE_END);
  return end === -1 ? text.length : from + end;
}

// Is the cue negated? Everything up to the end of its clause counts, text before the cue
// included: a leading negation can carry across commas ("Never, ever talk like scrooge").
function isNegated(text, match, langs) {
  const end = clauseEnd(text, match);
  const scope = text.slice(0, end);
  return langs.some((l) => {
    const { negate } = LANG_META[l].nlCue;
    if (negate.test(scope)) return true;
    // A negation broken by a line wrap ("끄지\n마") starts in scope but ends past it.
    const m = negate.exec(text);
    return m !== null && m.index < end;
  });
}

// Parse natural-language activation intent from a plain prompt.
export function parseNaturalActivation(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return null;
  if (Array.from(text).length > NL_MAX_CODEPOINTS) return null;

  const langs = metaLangs();
  const anyCue = (sel) => langs.some((l) => LANG_META[l].nlCue[sel].test(text));
  // First language (table order) whose cue matches, with the match for its position.
  const firstCue = (sel) => {
    for (const lang of langs) {
      const match = LANG_META[lang].nlCue[sel].exec(text);
      if (match) return { lang, match };
    }
    return null;
  };
  // Conservative within its scope: when a negation is present there, prefer a no-op.
  const negated = (cue) => isNegated(text, cue.match, langs);

  // Meta-question guard: a prompt that asks ABOUT scrooge mode — its logic, a bug,
  // how it works — names scrooge alongside a question cue but is not a command.
  // Unambiguous style directives (strong) stay activations even with a meta cue.
  if (anyCue('name') && anyCue('meta') && !anyCue('strong')) {
    return null;
  }

  // Explicit deactivation — unless negated ("스크루지 끄지 마" / "don't turn off
  // scrooge" / "スクルージやめないで"), where the user wants to KEEP the mode.
  const off = firstCue('off');
  if (off) return negated(off) ? null : { action: 'off' };

  // Activation — unless negated ("스크루지처럼 말하지 마" / "スクルージみたいにしないで").
  const on = firstCue('activate');
  if (on) return negated(on) ? null : { action: 'set', lang: on.lang, dial: 'full' };

  return null;
}
