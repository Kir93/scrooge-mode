// test_global_default.js — global activation default (.scrooge-default):
// "type /scrooge once anywhere → every new session auto-activates; /scrooge off
// clears it globally, without yanking a concurrent peer session". Covers the
// resolveActiveState seed/precedence helper (unit) plus activation / off / new-
// session seeding end-to-end through the real activate + SessionStart hooks.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readState,
  writeState,
  resolveActiveState,
  readVersionMarker,
  writeVersionMarker,
  writeOffTombstone,
  VALID_LANGS,
  VALID_DIALS,
} from '../plugin/hooks/scrooge-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..');
const ACTIVATE_HOOK = path.join(REPO_ROOT, 'plugin', 'hooks', 'scrooge-activate.js');
const SESSION_START_HOOK = path.join(REPO_ROOT, 'plugin', 'hooks', 'scrooge-session-start.js');

const tmpDirs = [];
function freshConfig() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scrooge-gdef-'));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

// The hooks read CLAUDE_CONFIG_DIR from their own subprocess env, so the test
// reads the resulting files by explicit path under configDir (not via the
// config helpers, which would resolve against the test process's env).
const defaultFile = (cfg) => path.join(cfg, '.scrooge', 'default');
const stateFile = (cfg, sid) => path.join(cfg, '.scrooge', 'sessions', sid);
const versionFile = (cfg) => path.join(cfg, '.scrooge', 'version');

// Hook-written session state now carries activatedAt (epoch ms, S3-4); register
// assertions compare lang/dial/flags only, and activatedAt is pinned separately.
function reg(s) {
  if (!s) return s;
  const { activatedAt: _at, ...rest } = s;
  return rest;
}

// The installed version the SessionStart hook reads from package.json — kept
// dynamic so a version bump never breaks these assertions.
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')
).version;

function runHook(hook, payload, configDir, env = {}) {
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_PLUGIN_ROOT: path.join(REPO_ROOT, 'plugin'), SCROOGE_DEFAULT_FLAGS: '', ...env },
  });
  assert.equal(r.status, 0, `${path.basename(hook)} exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim()
    ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? null
    : null;
}

const runActivate = (cfg, prompt, sid = 'sessA', env = {}) =>
  runHook(ACTIVATE_HOOK, { prompt, session_id: sid }, cfg, env);
const runSessionStart = (cfg, sid) =>
  runHook(SESSION_START_HOOK, { session_id: sid }, cfg);

// ── Unit: resolveActiveState (precedence + seeding) ──────────────────────────

test('resolveActiveState: per-session state wins over the global default', () => {
  const cfg = freshConfig();
  const sp = stateFile(cfg, 'x');
  const dp = defaultFile(cfg);
  writeState({ lang: 'en', dial: 'full', flags: [] }, sp);
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, dp);
  assert.deepEqual(resolveActiveState(sp, dp), { lang: 'en', dial: 'full', flags: [] });
});

test('resolveActiveState: seeds the session file from the global default when absent', () => {
  const cfg = freshConfig();
  const sp = stateFile(cfg, 'y');
  const dp = defaultFile(cfg);
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, dp);
  assert.equal(readState(sp), null); // not seeded yet
  assert.deepEqual(reg(resolveActiveState(sp, dp)), { lang: 'ko', dial: 'full', flags: ['lean'] });
  assert.deepEqual(reg(readState(sp)), { lang: 'ko', dial: 'full', flags: ['lean'] }); // seeded
});

// A seeded session was active from its start, so it carries no activatedAt (absent =
// whole-session stats basis). Stamping the seed made every resume/sweep re-seed a
// NEW boundary, and stats dropped all earlier compressed turns.
test('resolveActiveState: a seeded session carries no activatedAt', () => {
  const cfg = freshConfig();
  const sp = stateFile(cfg, 'seedAt');
  const dp = defaultFile(cfg);
  // Even a stray stamp on the default is not copied into the seed.
  fs.mkdirSync(path.dirname(dp), { recursive: true });
  fs.writeFileSync(dp, JSON.stringify({ lang: 'ko', dial: 'full', flags: [], activatedAt: 1000 }));
  assert.deepEqual(resolveActiveState(sp, dp), { lang: 'ko', dial: 'full', flags: [] });
  assert.deepEqual(readState(sp), { lang: 'ko', dial: 'full', flags: [] }); // persisted unstamped
});

test('resolveActiveState: an off-tombstoned session is inactive and never re-seeded', () => {
  const cfg = freshConfig();
  const sp = stateFile(cfg, 'tomb');
  const dp = defaultFile(cfg);
  writeState({ lang: 'ko', dial: 'full', flags: [] }, dp);
  writeOffTombstone(sp);
  assert.equal(resolveActiveState(sp, dp), null);
  assert.equal(readState(sp), null); // still the tombstone, not a seed
});

test('resolveActiveState: null when neither per-session state nor default exists', () => {
  const cfg = freshConfig();
  assert.equal(resolveActiveState(stateFile(cfg, 'z'), defaultFile(cfg)), null);
});

// ── Black-box: activation / off / new-session seeding through the hooks ───────

test('activation records the global default (lang/dial/flags)', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full lean');
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: ['lean'] });
});

test('a brand-new session auto-activates from the global default (SessionStart seeds it)', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full', 'sessA'); // sets global default
  const ctx = runSessionStart(cfg, 'sessB'); // sessB never activated explicitly
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full/); // full rule injected
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessB'))), { lang: 'ko', dial: 'full', flags: [] });
});

test('/scrooge off is a GLOBAL off — clears the default so new sessions stay inactive', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full', 'sessA');
  assert.ok(readState(defaultFile(cfg))); // default present
  runActivate(cfg, '/scrooge off', 'sessA');
  assert.equal(readState(defaultFile(cfg)), null); // global default cleared
  assert.equal(readState(stateFile(cfg, 'sessA')), null);
  assert.equal(runSessionStart(cfg, 'sessC'), null); // new session no longer auto-activates
});

test('off does not yank a concurrent peer: the peer keeps its seeded state this run', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full', 'sessA'); // default = ko/full
  runSessionStart(cfg, 'sessB'); // sessB seeds ko/full from the default
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessB'))), { lang: 'ko', dial: 'full', flags: [] });
  runActivate(cfg, '/scrooge off', 'sessA'); // global off + clears sessA only
  // peer sessB's per-session file is untouched (not clobbered mid-run)…
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessB'))), { lang: 'ko', dial: 'full', flags: [] });
  // …but the shared default is gone, so sessB won't re-activate on its next restart.
  assert.equal(readState(defaultFile(cfg)), null);
});

test('default-aware activation: a change in a default-seeded session inherits the default lang/flags', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full lean', 'sessA'); // default = ko/full+lean
  // fresh sessB changes only the lang; dial(full) + flags(lean) come from the default.
  runActivate(cfg, '/scrooge en', 'sessB');
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessB'))), { lang: 'en', dial: 'full', flags: ['lean'] });
});

// S3-6: off used to delete the session file, making "explicitly off" look like
// "never activated" — so the next activation anywhere (which rewrites the default)
// re-seeded the offed session. SKILL.md: a running session keeps its own register.
test('an offed session stays off when another session re-activates the default', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full', 'sessA');
  runActivate(cfg, '/scrooge off', 'sessA');
  runActivate(cfg, '/scrooge en', 'sessB'); // new global default = en
  assert.equal(runActivate(cfg, 'explain this function', 'sessA'), null); // no reminder, no seed
  assert.equal(readState(stateFile(cfg, 'sessA')), null);
  assert.equal(runSessionStart(cfg, 'sessA'), null); // resume of sessA stays off too
  assert.equal(readState(stateFile(cfg, 'sessA')), null);
  // An explicit set in that session clears the tombstone.
  assert.match(runActivate(cfg, '/scrooge ko', 'sessA'), /SCROOGE MODE ACTIVE — ko\/full/);
  assert.equal(reg(readState(stateFile(cfg, 'sessA'))).lang, 'ko');
  assert.match(runActivate(cfg, 'explain this function', 'sessA'), /SCROOGE 활성 \(ko\/full\)/);
});

test('activation writes the global default without an activatedAt stamp', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko', 'sessA');
  assert.equal(fs.readFileSync(defaultFile(cfg), 'utf8').includes('activatedAt'), false);
  assert.equal(typeof readState(stateFile(cfg, 'sessA')).activatedAt, 'number');
});

// On Claude, SessionStart seeds any session whose default existed at start, so a
// seed in the UserPromptSubmit no-command branch means the default appeared
// MID-session (another session ran /scrooge): inactive→active partway, stamped.
// Codex wires no SessionStart, so there the UPS seed is the first prompt and the
// stamp is equivalent to the whole session.
test('a UserPromptSubmit seed stamps activatedAt; a SessionStart seed does not', () => {
  const cfg = freshConfig();
  assert.equal(runSessionStart(cfg, 'sessA'), null); // no default yet: inactive
  assert.equal(runActivate(cfg, 'hello', 'sessA'), null);
  runActivate(cfg, '/scrooge ko', 'sessB'); // default appears mid-session for sessA
  const before = Date.now();
  assert.match(runActivate(cfg, 'hello', 'sessA'), /SCROOGE MODE ACTIVE — ko\/full/);
  const after = Date.now();
  const { activatedAt, ...state } = readState(stateFile(cfg, 'sessA'));
  assert.deepEqual(state, { lang: 'ko', dial: 'full', flags: [] });
  assert.ok(Number.isFinite(activatedAt) && activatedAt >= before && activatedAt <= after, `activatedAt ${activatedAt}`);
  // A later prompt keeps the stamp (reminder turn, no re-seed).
  assert.match(runActivate(cfg, 'hello', 'sessA'), /SCROOGE 활성 \(ko\/full\)/);
  assert.equal(readState(stateFile(cfg, 'sessA')).activatedAt, activatedAt);
  // A SessionStart seed stays unstamped, and the default never carries one.
  runSessionStart(cfg, 'sessC');
  assert.equal('activatedAt' in readState(stateFile(cfg, 'sessC')), false);
  assert.equal(fs.readFileSync(defaultFile(cfg), 'utf8').includes('activatedAt'), false);
});

test('no global default → a fresh session stays inactive (baseline unchanged)', () => {
  const cfg = freshConfig();
  assert.equal(runSessionStart(cfg, 'sessA'), null);
});

// ── Upgrade re-activation notice (SessionStart, version-marker gated) ─────────

test('upgrade + stranded prior activation (default present but unloadable) → notice', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.0.0-old', versionFile(cfg)); // pretend a prior version
  // A default the current version can no longer load (simulating a schema-breaking
  // upgrade): the file exists — prior-activation evidence — but readState rejects it,
  // so the session is inactive yet genuinely stranded.
  fs.writeFileSync(defaultFile(cfg), JSON.stringify({ lang: 'xx', dial: 'yy' }));
  const ctx = runSessionStart(cfg, 'sessA');
  assert.match(ctx, /Scrooge was updated/);
  // Example command + both option lists are derived from VALID_LANGS/VALID_DIALS,
  // so a language or dial added later shows up with no edit to the hook — and a
  // retired dial (`lite`, removed in v0.23.0) can never be advertised as valid.
  assert.match(ctx, new RegExp(`/scrooge ${VALID_LANGS[0]} ${VALID_DIALS[0]}`));
  assert.match(ctx, /ko\/en\/ja/); // lists ja as a re-activation lang option (ja-register)
  assert.match(ctx, new RegExp(`dial ${VALID_DIALS.join('/')}\\)`));
  assert.doesNotMatch(ctx, /\blite\b/);
  assert.equal(readVersionMarker(versionFile(cfg)), PKG_VERSION); // marker advanced
});

test('upgrade + never-activated user (no activation artifact) → NO notice', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.0.0-old', versionFile(cfg)); // marker from a prior session…
  const ctx = runSessionStart(cfg, 'sessA'); // …but no default + no state = never activated
  assert.equal(ctx, null); // do not nag a non-user
  assert.equal(readVersionMarker(versionFile(cfg)), PKG_VERSION); // marker still advanced
});

test('fresh install (no marker) → no notice, marker recorded', () => {
  const cfg = freshConfig();
  const ctx = runSessionStart(cfg, 'sessA');
  assert.equal(ctx, null); // nothing to re-activate
  assert.equal(readVersionMarker(versionFile(cfg)), PKG_VERSION);
});

test('same version (marker == installed) → no notice', () => {
  const cfg = freshConfig();
  writeVersionMarker(PKG_VERSION, versionFile(cfg));
  assert.equal(runSessionStart(cfg, 'sessA'), null);
});

test('upgrade but the session auto-activates from the default → full rule, not the notice', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.0.0-old', versionFile(cfg));
  runActivate(cfg, '/scrooge ko full', 'sessA'); // sets the global default
  const ctx = runSessionStart(cfg, 'sessB'); // seeds from default → active
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full/);
  assert.equal(/was updated/.test(ctx), false); // active users get no re-activate nag
  assert.equal(readVersionMarker(versionFile(cfg)), PKG_VERSION);
});

// An off-tombstoned session is off by the user's choice, not stranded by the
// upgrade — the "re-activate" nudge would contradict the explicit off.
test('upgrade + off-tombstoned session → NO re-activation notice', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge ko full', 'sessA');
  runActivate(cfg, '/scrooge off', 'sessA'); // sessA tombstoned
  runActivate(cfg, '/scrooge en', 'sessB'); // default present again — activation artifact
  writeVersionMarker('0.0.0-old', versionFile(cfg));
  assert.equal(runSessionStart(cfg, 'sessA'), null);
  assert.equal(readVersionMarker(versionFile(cfg)), PKG_VERSION); // marker still advanced
});

test('SessionStart injection header surfaces active flags (ko/full + lean)', () => {
  const cfg = freshConfig();
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, defaultFile(cfg));
  const ctx = runSessionStart(cfg, 'sessA'); // seeds → active ko/full+lean
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full \+ lean/); // confirmation names lean
});

// Spawn the SessionStart hook with SCROOGE_DEFAULT_FLAGS unset (or set to `flagsEnv`)
// so the real default policy applies; returns the injected context.
function runSessionStartPolicy(cfg, sid, flagsEnv) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PLUGIN_ROOT: path.join(REPO_ROOT, 'plugin') };
  delete env.SCROOGE_DEFAULT_FLAGS;
  if (flagsEnv !== undefined) env.SCROOGE_DEFAULT_FLAGS = flagsEnv;
  const r = spawnSync(process.execPath, [SESSION_START_HOOK], {
    input: JSON.stringify({ session_id: sid }),
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : null;
}

test('upgrade + env opt-in to a flag the session lacks → auto-applied + FYI note', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.0.0-old', versionFile(cfg));
  writeState({ lang: 'ko', dial: 'full', flags: [] }, defaultFile(cfg)); // pre-lean default
  const ctx = runSessionStartPolicy(cfg, 'sessA', 'lean');
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full \+ lean/); // lean auto-applied to the injection
  assert.match(ctx, /lean is now ON by default and applied/); // FYI note (not "re-run")
  // …and persisted to BOTH the session state and the saved default:
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessA'))), { lang: 'ko', dial: 'full', flags: ['lean'] });
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: ['lean'] });
});

// lean was default-on through v0.31.0, so a `lean` saved by then came from the old
// default. Upgrading past it drops lean once, from the session and the saved default.
test('upgrade from a lean-default release drops the saved lean + FYI note', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.30.0', versionFile(cfg)); // a lean-default release, older than the installed one
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, defaultFile(cfg));
  const ctx = runSessionStartPolicy(cfg, 'sessA');
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full/);
  assert.doesNotMatch(ctx, /ko\/full \+ lean/); // the injection carries no lean fragment
  assert.match(ctx, /lean is now OFF by default and was turned off/);
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessA'))), { lang: 'ko', dial: 'full', flags: [] });
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: [] });
});

test('an off-tombstoned session still clears the stale lean from the saved default', () => {
  const cfg = freshConfig();
  runActivate(cfg, '/scrooge off', 'sessA'); // tombstone this session
  writeVersionMarker('0.30.0', versionFile(cfg)); // a lean-default release, older than the installed one
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, defaultFile(cfg));
  const ctx = runSessionStartPolicy(cfg, 'sessA');
  assert.doesNotMatch(ctx || '', /now OFF by default/); // inactive session: no notice
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: [] });
});

test('a lean opt-in made after the default flipped survives later upgrades', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.32.0', versionFile(cfg)); // newer than DEFAULT_OFF_AFTER.lean
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, defaultFile(cfg));
  const ctx = runSessionStartPolicy(cfg, 'sessA');
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full \+ lean/);
  assert.doesNotMatch(ctx, /now OFF by default/);
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: ['lean'] });
});

test('SCROOGE_DEFAULT_FLAGS=lean keeps lean across the default-off upgrade', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.30.0', versionFile(cfg)); // a lean-default release, older than the installed one
  writeState({ lang: 'ko', dial: 'full', flags: ['lean'] }, defaultFile(cfg));
  const ctx = runSessionStartPolicy(cfg, 'sessA', 'lean');
  assert.match(ctx, /SCROOGE MODE ACTIVE — ko\/full \+ lean/);
  assert.doesNotMatch(ctx, /now OFF by default/);
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: ['lean'] });
});

// lean became default-on in v0.11.0. A user upgrading from a release that already
// had it and saved `flags: []` opted out with `/scrooge nolean` — every later
// release bump must leave that alone, not re-add lean each time.
test('upgrade from a post-lean release keeps an explicit nolean opt-out', () => {
  const cfg = freshConfig();
  writeVersionMarker('0.20.0', versionFile(cfg));
  writeState({ lang: 'ko', dial: 'full', flags: [] }, defaultFile(cfg));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PLUGIN_ROOT: path.join(REPO_ROOT, 'plugin') };
  delete env.SCROOGE_DEFAULT_FLAGS;
  const r = spawnSync(process.execPath, [SESSION_START_HOOK], {
    input: JSON.stringify({ session_id: 'sessA' }),
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /now ON by default/);
  assert.deepEqual(readState(defaultFile(cfg)), { lang: 'ko', dial: 'full', flags: [] });
  assert.deepEqual(reg(readState(stateFile(cfg, 'sessA'))), { lang: 'ko', dial: 'full', flags: [] });
});
