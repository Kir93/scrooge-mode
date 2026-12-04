// scrooge-config.js — shared state + valid-value module for Scrooge hooks.
//
// Single source of truth for:
//   - the set of valid languages / dials
//   - the {lang, dial} session-state file location + the statusline suffix file
//   - symlink-safe, size-capped, whitelist/sanitized read/write of both
//
// The activation hook (writer), the stats hook (reader + suffix writer), and
// the statusline both go through this module so they share one schema and one
// hardened I/O path.
//
// Security note: these file paths are predictable (~/.claude/.scrooge-*).
// A local attacker could replace one with a symlink pointing at a secret
// (e.g. ~/.ssh/id_rsa) so that every reader slurps that content and injects it
// into the model context or renders it on the statusline. We defend with
// O_NOFOLLOW, a hard size cap, and value validation/sanitization — anything
// anomalous yields null (or empty) and nothing is injected.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { repoRootCandidates } from './repo-root.js';

// Languages are DERIVED from registry.json keys (single source of truth) rather than
// a hardcoded array: a new language joins VALID_LANGS the moment it has a registry
// entry, so the slash parser's lang scan and every other VALID_LANGS consumer extend
// with no edit here. `deriveValidLangs` is pure (keys minus the `fragments` sub-tree)
// and exported so a test can inject a synthetic registry; the module top-level call
// below reads the real registry.json once.
//
// Security: registry.json is a trusted, shipped repo file — the injection threat model
// is the attacker-controlled state files under ~/.claude, not the installed package —
// so deriving the language whitelist from it is safe (the existing sanitize/whitelist
// I/O hardening below is unchanged). A read/parse failure falls back to the known-good
// built-in set so the whitelist is never empty.
export function deriveValidLangs(registryObj) {
  if (!registryObj || typeof registryObj !== 'object') return [];
  return Object.keys(registryObj).filter((k) => k !== 'fragments');
}

function loadRegistryForLangs() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const c of repoRootCandidates(here)) {
    try {
      return JSON.parse(fs.readFileSync(path.join(c, 'registry.json'), 'utf8'));
    } catch (e) {
      /* try next candidate */
    }
  }
  return null;
}

const DERIVED_LANGS = deriveValidLangs(loadRegistryForLangs());
export const VALID_LANGS = DERIVED_LANGS.length ? DERIVED_LANGS : ['ko', 'en', 'ja'];
export const VALID_DIALS = ['full'];

// `lite` shipped through v0.22.1 and was removed in v0.23.0. Its own measurement
// rejected it: ko/lite +43.8% vs normal at fidelity 0.650 and en/lite +60.3% at
// 0.700, against ko/full 0.690 and en/full 0.720 — it compressed LESS than full
// and preserved LESS, a Pareto loss on both axes. Keeping a dial we measured and
// did not adopt cost five rule files, half of every language x dial test matrix,
// and a column in every doc surface, so it is gone rather than merely unquoted.
//
// Saved state naming it must be migrated, not rejected: a stale `lite` would fail
// isValidState, and a user whose global default silently stopped activating would
// read that as the tool breaking, not as a dial being retired.
const RETIRED_DIALS = { lite: 'full' };

export function migrateDial(dial) {
  return Object.prototype.hasOwnProperty.call(RETIRED_DIALS, dial)
    ? RETIRED_DIALS[dial]
    : dial;
}
// Behavior/input flags, orthogonal to dial. Whitelist-only: any token outside
// this set is dropped (never persisted, never injected). `lean` is the lone flag.
export const VALID_FLAGS = ['lean'];
// `lean` is OFF by default (it was on from v0.11.0 through v0.31.0). On prose it
// cuts bloat: measured on top of `full`, paired against the same register without
// the flag, KO +17.6% / EN +18.1% (8 prompts x 3 runs), est, prose-only,
// claude-opus-4-8 — README "Flags" holds the CIs.
// Reproduce: benchmarks/report.py --input results-lean2-{ko,en}.jsonl
//            --baseline scrooge:{ko,en}/full --paired --drop-tool-rows
// It is off because on coding work it costs quality: a 2026-10 coding A/B cut total
// cost ~21-31% but lost a blind diff judgment 1-3 against no flag and skipped an
// explicit requirement in 4 of 4 runs (no flag: 2 of 4). Opt in with `lean` /
// SCROOGE_DEFAULT_FLAGS.
export const DEFAULT_ON_FLAGS = [];
// The release each flag became default-on. An upgrade folds a default-on flag
// (defaultFlags(), so only an env opt-in for lean now) in only when it crosses
// that release, so a later `/scrooge no<flag>` survives every subsequent bump.
export const DEFAULT_ON_SINCE = { lean: '0.11.0' };
// The last release each formerly default-on flag shipped on by default. An upgrade
// from that release or older drops the flag from saved state once: it was put there
// by the old default, not by a choice (an explicit opt-in was a no-op then). An
// opt-in made after that release survives every later bump.
export const DEFAULT_OFF_AFTER = { lean: '0.31.0' };
export const DEFAULT_STATE = { lang: 'en', dial: 'full', flags: [...DEFAULT_ON_FLAGS] };

// Parse a comma-separated flag list (e.g. SCROOGE_DEFAULT_FLAGS) into a
// whitelisted, deduped array in VALID_FLAGS order. Unknown tokens are dropped so
// a typo or an injected value never reaches the state file.
export function parseFlagList(raw) {
  if (typeof raw !== 'string') return [];
  const present = new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  return VALID_FLAGS.filter((f) => present.has(f));
}

// Activation-default flags. SCROOGE_DEFAULT_FLAGS overrides when SET — including
// an empty value, which disables all flags. When UNSET, the defaults are
// DEFAULT_ON_FLAGS (none today).
export function defaultFlags() {
  const raw = process.env.SCROOGE_DEFAULT_FLAGS;
  if (raw === undefined) return [...DEFAULT_ON_FLAGS];
  return parseFlagList(raw);
}

// Longest legitimate state payload is ~74 bytes
// ({"lang":"ko","dial":"full","flags":["lean"],"activatedAt":1760000000000}). The suffix is a short
// pre-rendered badge string ("⛏ ~12.3k saved (est)"). 256 keeps ample headroom
// for the flags array without widening the symlink-clobber read window.
const MAX_STATE_BYTES = 256;
const MAX_SUFFIX_BYTES = 128;
// Version marker is a short semver-ish string ("0.9.0", "1.0.0-rc.1").
const MAX_VERSION_BYTES = 32;
// Update-check cache is a small JSON object ({latest, checkedAt, behind, notifiedVersion}).
const MAX_UPDATE_BYTES = 256;

// Symlink-swap guard for the atomic state write below: opening with O_NOFOLLOW
// refuses a target that was swapped for a symlink. O_NOFOLLOW is POSIX-only — on
// Windows fs.constants.O_NOFOLLOW is undefined and falls back to 0 (a no-op open
// flag), so this specific open-time refusal is inert there. Known Windows limit
// (best-effort tier — INSTALL.md "Platform support"); sanitizeSessionKey path
// containment still holds, only the symlink-swap refusal is lost.
const O_NOFOLLOW =
  typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// All Scrooge state lives under one dot-named subdirectory instead of loose
// dotfiles at the config-dir root (the ecosystem convention: Claude Code core,
// claude-hud, and the codex plugin all namespace per-session state into dirs).
// The name MUST stay dotted: under Codex the config dir is ~/.codex, where the
// undotted ~/.codex/scrooge/ is the installer's payload root — a name collision
// would put live state inside the directory the uninstaller rm -rf's.
export function scroogeDir() {
  return path.join(claudeDir(), '.scrooge');
}

// Per-session markers get their own subdirectory so the sweep can readdir it
// without filtering, and uninstall can remove it wholesale.
export function getSessionsDir() {
  return path.join(scroogeDir(), 'sessions');
}

// Filesystem-safe session key. The key lands in a predictable filename
// (`.scrooge-active-<key>`), so an attacker-controlled session_id must never
// carry path separators or `..`. Strip everything outside [A-Za-z0-9_-] (drops
// `/`, `.`, whitespace), cap the length, and return null when nothing remains —
// callers then fall back to the global (sessionless) path.
export function sanitizeSessionKey(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

// Canonical session key shared by every surface (activate, SessionStart,
// statusline, stats). Claude Code names the transcript `<session_id>.jsonl`, so
// session_id and the transcript stem are the same value — either source yields
// the same key, keeping all surfaces pointed at one state file. Returns null on
// a sessionless host (skill-only), which selects the global fallback path.
export function deriveSessionKey(payload = {}) {
  const fromId = sanitizeSessionKey(payload.session_id);
  if (fromId) return fromId;
  if (typeof payload.transcript_path === 'string') {
    return sanitizeSessionKey(path.basename(payload.transcript_path, '.jsonl'));
  }
  return null;
}

// State file path. With a sessionKey it is per-session (`.scrooge/sessions/<key>`);
// without one it is the global `.scrooge/global`, kept as the sessionless fallback.
//
// Migration of the pre-session-scope global state is "ignore" (per spec
// "무시/정리"): a session that was active before the upgrade resolves to its
// (absent) per-session file and is treated as inactive for one turn — the user
// re-issues `/scrooge` once. We deliberately do NOT promote the global value into
// sessions, because this same path doubles as the live sessionless fallback, so
// promoting would leak one session's state into every fresh session — the exact
// isolation bug this task fixes. Per-session files are bounded by the SessionStart
// TTL sweep; the shared global is left for sessionless hosts.
export function getStatePath(sessionKey) {
  return sessionKey ? path.join(getSessionsDir(), sessionKey) : path.join(scroogeDir(), 'global');
}

// Global activation default (`.scrooge/default`). Same {lang,dial,flags}
// schema as the session state, read/written through the same hardened path.
// Activation writes it, a fresh session with no per-session state seeds from it
// (auto-activate everywhere), and `/scrooge off` clears it (global off). NOT
// session-scoped — one shared default seeds every new session, while live sessions
// keep their own per-session state (so an off in one session never clobbers a peer).
export function getDefaultPath() {
  return path.join(scroogeDir(), 'default');
}

// Last-seen installed version marker (`.scrooge/version`). The
// SessionStart hook compares it against the package version to detect an upgrade
// and remind a now-inactive prior user how to re-activate.
export function getVersionPath() {
  return path.join(scroogeDir(), 'version');
}

export function getSuffixPath() {
  return path.join(scroogeDir(), 'suffix');
}

// Update-check cache (`.scrooge/update`). A detached background probe writes the
// latest published version here; the SessionStart hook and the statusline read it
// (never fetch inline), so a slow/offline registry never stalls a session.
export function getUpdateCachePath() {
  return path.join(scroogeDir(), 'update');
}

// Lifetime savings ledger (`.scrooge/history.jsonl`) — defined here so every
// surface (stats hook, memory CLI, lib/ledger.js) resolves one location through
// one module, same as the state paths.
export function getHistoryPath() {
  return path.join(scroogeDir(), 'history.jsonl');
}

export function isValidState(state) {
  if (!state || typeof state !== 'object') return false;
  if (!VALID_LANGS.includes(state.lang) || !VALID_DIALS.includes(state.dial)) {
    return false;
  }
  // flags is optional for backward compat: a legacy {lang,dial} file (no flags)
  // validates and is normalized to [] by readState. When present it must be an
  // array of whitelisted tokens — a non-array or any unknown token (e.g. an
  // injected ['xss']) marks tampering and fails the whole state closed.
  // activatedAt (epoch ms of the in-session inactive→active transition) is optional
  // the same way: absent on legacy files, seeded sessions and the global default, but a
  // present non-number / non-finite value marks tampering and fails closed.
  if (
    state.activatedAt !== undefined &&
    !(typeof state.activatedAt === 'number' && Number.isFinite(state.activatedAt))
  ) {
    return false;
  }
  if (state.flags === undefined) return true;
  return (
    Array.isArray(state.flags) && state.flags.every((f) => VALID_FLAGS.includes(f))
  );
}

// Structural equality of two {lang, dial, flags} states (flags order-insensitive).
export function sameState(a, b) {
  if (!a || !b) return false;
  if (a.lang !== b.lang || a.dial !== b.dial) return false;
  const fa = [...(a.flags || [])].sort();
  const fb = [...(b.flags || [])].sort();
  return fa.length === fb.length && fa.every((f, i) => f === fb[i]);
}

// A per-session marker carries nothing beyond the saved default — safe to delete,
// since resume re-seeds an equal state. Shared by the SessionEnd marker cleanup and
// the SessionStart sweep. A marker with activatedAt is never redundant: it records a
// mid-session activation that a re-seed (which carries no stamp) would lose, so
// stats would fall back to counting the whole session.
export function isRedundantMarker(state, def) {
  return !!state && state.activatedAt === undefined && sameState(state, def);
}

// Resolve a directory to its real path, refusing attacker-planted symlinks.
// When the dir is itself a symlink (legitimate: ~/.claude symlinked to shared
// storage), resolve through and verify ownership; refuse if the resolved dir is
// owned by another user (Unix) or lives outside the home tree (Windows).
// Returns the safe real dir, or null if it must be refused.
function resolveSafeDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const lst = fs.lstatSync(dir);
    if (!lst.isSymbolicLink()) return dir;
    const real = fs.realpathSync(dir);
    const realStat = fs.statSync(real);
    if (!realStat.isDirectory()) return null;
    if (typeof process.getuid === 'function') {
      return realStat.uid === process.getuid() ? real : null;
    }
    const home = path.resolve(os.homedir()).toLowerCase();
    const rp = path.resolve(real).toLowerCase();
    return rp === home || rp.startsWith(home + path.sep) ? real : null;
  } catch (e) {
    return null;
  }
}

// Symlink-safe atomic write (temp + rename, 0600, O_NOFOLLOW|O_EXCL).
// The target file must never be a symlink — that is the clobber vector.
// Exported so the lifetime ledger (lib/ledger.js) writes its history file through
// the same hardened path as the state/suffix files (same predictable-path risk).
export function safeWriteFile(targetPath, content) {
  const debug = process.env.SCROOGE_DEBUG === '1';
  try {
    const realDir = resolveSafeDir(path.dirname(targetPath));
    if (!realDir) return false;
    const realPath = path.join(realDir, path.basename(targetPath));

    try {
      if (fs.lstatSync(realPath).isSymbolicLink()) return false;
    } catch (e) {
      if (e.code !== 'ENOENT') return false;
    }

    const tmp = path.join(realDir, `.scrooge.tmp.${process.pid}.${Date.now()}`);
    let created = false;
    try {
      let fd;
      try {
        // O_EXCL: fail rather than open a pre-existing file. created flips only
        // after we own the temp, so the cleanup below never unlinks another
        // process's file.
        fd = fs.openSync(
          tmp,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
          0o600
        );
        created = true;
        fs.writeSync(fd, String(content));
        try {
          fs.fchmodSync(fd, 0o600);
        } catch (e) {
          /* best-effort on Windows */
        }
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      fs.renameSync(tmp, realPath);
      return true;
    } catch (e) {
      // Clean up our temp file on any write/rename failure so we don't leak
      // .scrooge.tmp.* in the config dir. Only unlink what we created.
      if (created) {
        try {
          fs.unlinkSync(tmp);
        } catch (_) {
          /* best-effort */
        }
      }
      throw e;
    }
  } catch (e) {
    if (debug) process.stderr.write(`[scrooge] safeWriteFile failed: ${e.message}\n`);
    return false;
  }
}

// Whether a path is a plain existing file right now.
//
// safeReadFile collapses "missing", "not a regular file", "over the size cap" and
// "unreadable" into one null. That is the right fail-closed posture for the
// state/suffix/version/update files — they are all rewritable caches. The lifetime
// ledger is not: treating an unreadable history as an empty one would overwrite a
// user's whole accumulated record. That caller checks this FIRST, then reads; a
// null read after a positive answer means the entries are there but could not be
// loaded, so it must not write. Checking in that order also fails closed if the
// file changes between the two calls.
export function isRegularFile(targetPath) {
  try {
    return fs.lstatSync(targetPath).isFile();
  } catch (e) {
    return false;
  }
}

// Symlink-safe, size-capped read. Returns the raw string or null on any anomaly.
// Exported for the lifetime ledger (lib/ledger.js); callers pass their own cap.
export function safeReadFile(targetPath, maxBytes) {
  try {
    let st;
    try {
      st = fs.lstatSync(targetPath);
    } catch (e) {
      return null;
    }
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size > maxBytes) return null;

    let fd;
    try {
      fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW);
      const buf = Buffer.alloc(maxBytes);
      const n = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  } catch (e) {
    return null;
  }
}

export function readState(statePath = getStatePath()) {
  const raw = safeReadFile(statePath, MAX_STATE_BYTES);
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  // Preserve flags; a legacy file without them normalizes to []. isValidState
  // rejects a present-but-invalid flags value (non-array / unknown token), so a
  // tampered flags field fails closed to null instead of being silently dropped.
  const state = {
    lang: parsed.lang,
    dial: migrateDial(parsed.dial),
    flags: parsed.flags === undefined ? [] : parsed.flags,
  };
  // activatedAt is carried only when present, so a legacy file reads back exactly
  // {lang, dial, flags} (absent → undefined, not a key holding undefined).
  if (parsed.activatedAt !== undefined) state.activatedAt = parsed.activatedAt;
  return isValidState(state) ? state : null;
}

export function writeState(state, statePath = getStatePath()) {
  if (!isValidState(state)) return false;
  return safeWriteFile(
    statePath,
    JSON.stringify({
      lang: state.lang,
      dial: state.dial,
      flags: Array.isArray(state.flags) ? state.flags : [],
      // undefined is dropped by JSON.stringify, so a state without it stays legacy-shaped.
      activatedAt: state.activatedAt,
    })
  );
}

// Remove the state file (deactivate). unlinkSync does not follow symlinks — it
// removes the link itself — so this is safe even if the path was tampered with.
// ENOENT (already absent) is treated as success.
export function clearState(statePath = getStatePath()) {
  try {
    fs.unlinkSync(statePath);
    return true;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

// Per-session off tombstone. `/scrooge off` writes this in place of the session's
// state instead of deleting the file, so "explicitly off" stays distinguishable
// from "never activated": without it, a later activation in another session
// rewrites the global default and the offed session re-seeds from it on its next
// turn — breaking "a session already running keeps its own register". It shares
// the state file's path, so any later set overwrites (clears) it, and every
// state reader (readState, stats, statusline) already sees it as inactive.
const OFF_TOMBSTONE = '{"off":true}';

export function writeOffTombstone(statePath) {
  return safeWriteFile(statePath, OFF_TOMBSTONE);
}

export function isOffTombstone(statePath) {
  const raw = safeReadFile(statePath, MAX_STATE_BYTES);
  if (raw === null) return false;
  try {
    const parsed = JSON.parse(raw);
    return !!parsed && parsed.off === true;
  } catch (e) {
    return false;
  }
}

// Resolve the active state for a session path: the session's own per-session
// state, or — when absent — the global default (getDefaultPath), seeded into the
// session file so per-turn reinjection and `/scrooge off` operate on a real
// per-session file thereafter. Returns null when neither exists (inactive) or the
// session holds an off tombstone (never re-seeded). Per-session state always wins
// over the global default. The seed carries no activatedAt: a seeded session was
// active from its start, so absent = the whole session is the stats basis.
export function resolveActiveState(statePath = getStatePath(), defaultPath = getDefaultPath()) {
  const own = readState(statePath);
  if (own) return own;
  if (isOffTombstone(statePath)) return null;
  const def = readState(defaultPath);
  if (!def) return null;
  const seeded = { lang: def.lang, dial: def.dial, flags: def.flags };
  writeState(seeded, statePath); // seed so the session is self-contained hereafter
  return seeded;
}

// Strip control bytes (terminal-escape / OSC injection) and cap the byte length.
// Keeps printable UTF-8 (including the miser glyph) intact.
function sanitizeSuffix(text) {
  // eslint-disable-next-line no-control-regex
  const stripped = String(text).replace(/[\x00-\x1f\x7f]/g, '');
  return Buffer.from(stripped, 'utf8').subarray(0, MAX_SUFFIX_BYTES).toString('utf8').trim();
}

// Pre-rendered statusline suffix written by the stats hook and read by the
// statusline. Same clobber surface as the state file, so same hardening.
export function writeSuffix(text, suffixPath = getSuffixPath()) {
  return safeWriteFile(suffixPath, sanitizeSuffix(text));
}

export function readSuffix(suffixPath = getSuffixPath()) {
  const raw = safeReadFile(suffixPath, MAX_SUFFIX_BYTES);
  return raw === null ? '' : sanitizeSuffix(raw);
}

// Keep only semver-safe characters so a tampered marker can never carry an
// injection payload into the upgrade notice. Empty → null.
function sanitizeVersion(raw) {
  const v = String(raw).replace(/[^0-9A-Za-z.\-+]/g, '').slice(0, MAX_VERSION_BYTES);
  return v.length > 0 ? v : null;
}

export function readVersionMarker(versionPath = getVersionPath()) {
  const raw = safeReadFile(versionPath, MAX_VERSION_BYTES);
  return raw === null ? null : sanitizeVersion(raw);
}

export function writeVersionMarker(version, versionPath = getVersionPath()) {
  const v = sanitizeVersion(version);
  return v === null ? false : safeWriteFile(versionPath, v);
}

// Installed version from the plugin manifest at `root` (the plugin dir — the
// repo's package.json sits one level above it and is not part of the plugin).
// Shared by the SessionStart hook (upgrade detection) and the update-check probe
// (behind calculation), so both read the version through one path. Returns null
// on any read/parse failure — callers treat an unknown version as "cannot compare".
export function readInstalledVersion(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch (e) {
    return null;
  }
}

// Numeric semver comparison: is `a` strictly newer than `b`? Compares the
// release tuple (major.minor.patch) numerically — a lexicographic string compare
// would wrongly rank "0.9.0" above "0.18.0". A pre-release suffix ("-rc.1") is
// dropped before comparison, so this intentionally treats "1.0.0-rc.1" == "1.0.0"
// (we only ship final releases; a pre-release never triggers an update notice).
// Non-parseable input yields false (no false-positive notice).
export function semverGt(a, b) {
  const parse = (v) =>
    String(v)
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10));
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i];
    const y = pb[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (x !== y) return x > y;
  }
  return false;
}

// Update checking is disabled in CI (noise in automation) and by an explicit
// opt-out env var. Read at every gate — the network refresh and the notice both
// honor it, so setting it silences the feature entirely.
export function isUpdateCheckDisabled() {
  return process.env.SCROOGE_NO_UPDATE_CHECK === '1' || !!process.env.CI;
}

// Read the update-check cache. Returns a validated {latest, checkedAt, behind,
// notifiedVersion} object, or null on any anomaly (missing, tampered, oversized).
// `latest`/`notifiedVersion` pass through sanitizeVersion so a tampered cache can
// never carry an injection payload into the notice or the statusline.
export function readUpdateCache(cachePath = getUpdateCachePath()) {
  const raw = safeReadFile(cachePath, MAX_UPDATE_BYTES);
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const latest = parsed.latest == null ? null : sanitizeVersion(parsed.latest);
  const checkedAt = Number(parsed.checkedAt);
  if (!Number.isFinite(checkedAt)) return null;
  return {
    latest,
    checkedAt,
    behind: parsed.behind === true,
    notifiedVersion: parsed.notifiedVersion == null ? null : sanitizeVersion(parsed.notifiedVersion),
  };
}

export function writeUpdateCache(entry, cachePath = getUpdateCachePath()) {
  const latest = entry.latest == null ? null : sanitizeVersion(entry.latest);
  const checkedAt = Number(entry.checkedAt);
  if (!Number.isFinite(checkedAt)) return false;
  return safeWriteFile(
    cachePath,
    JSON.stringify({
      latest,
      checkedAt,
      behind: entry.behind === true,
      notifiedVersion: entry.notifiedVersion == null ? null : sanitizeVersion(entry.notifiedVersion),
    })
  );
}

// Sweep thresholds. SessionEnd cleanup is opportunistic — it does not fire when
// a session is abandoned (VS Code "new conversation", documented unreliability:
// anthropics/claude-code#6428/#17885/#14760) — so the SessionStart sweep is the
// primary bound (on Codex, which wires no SessionStart, the daily sweepIfDue),
// the same clean-exit + sweep-backstop split Claude Code itself uses for
// shell-snapshots. Three rules, mirroring the SessionEnd semantics:
//   - a marker equal to the saved default is pure redundancy (resume re-seeds
//     from the default), so it only needs to outlive an active session: 1 day;
//   - a marker that DIFFERS from the default carries a session override worth
//     keeping for resume: 14 days. An off tombstone (`/scrooge off`) reads as no
//     state, never equals the default, and so lands here too — the session stays
//     off on resume until it ages out. So does a marker carrying activatedAt (a
//     mid-session activation): a re-seed would drop the stamp stats relies on;
//   - a hard count cap evicts oldest-first as a burst backstop (claude-hud's
//     TTL + cap pattern).
const STALE_MS = 14 * 24 * 60 * 60 * 1000;
const REDUNDANT_MS = 24 * 60 * 60 * 1000;
const MAX_MARKERS = 300;

// Best-effort removal of stale per-session markers in `.scrooge/sessions/`.
// Never touches the global sessionless fallback (it lives outside sessions/)
// and never follows a symlink — lstat + unlink removes the link itself.
export function sweepStaleState(now) {
  try {
    const dir = getSessionsDir();
    const def = readState(getDefaultPath());
    const kept = [];
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const age = now - st.mtimeMs;
        if (age > STALE_MS) {
          fs.unlinkSync(p);
          continue;
        }
        if (age > REDUNDANT_MS && isRedundantMarker(readState(p), def)) {
          fs.unlinkSync(p);
          continue;
        }
        kept.push({ p, mtimeMs: st.mtimeMs });
      } catch (_) {
        /* best-effort per file */
      }
    }
    if (kept.length > MAX_MARKERS) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const { p } of kept.slice(0, kept.length - MAX_MARKERS)) {
        try {
          fs.unlinkSync(p);
        } catch (_) {
          /* best-effort per file */
        }
      }
    }
  } catch (_) {
    /* best-effort */
  }
}

// Refresh a live session marker's mtime without rewriting it. The sweep ages
// markers by mtime, and a reminder turn does not rewrite state, so without this a
// session open past a day ages like an abandoned one and loses its marker (and
// activatedAt) to another session's sweep. lstat refuses a symlink, and lutimes
// never follows one, so a swap between the two touches only the link itself.
export function touchMarker(statePath, now = Date.now()) {
  try {
    if (!fs.lstatSync(statePath).isFile()) return false;
    const t = new Date(now);
    fs.lutimesSync(statePath, t, t);
    return true;
  } catch (e) {
    return false;
  }
}

// Last daily sweep (`.scrooge/last-sweep`, epoch ms). Codex wires only
// UserPromptSubmit, so it sweeps from that hook, throttled to once a day.
export function getSweepPath() {
  return path.join(scroogeDir(), 'last-sweep');
}

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_SWEEP_BYTES = 32;

// Run sweepStaleState when the last recorded sweep is a day old (or absent).
// The record is claimed before sweeping so concurrent hooks rarely double up. A
// record that is unreadable (oversized, symlink) or unparsable skips this sweep:
// the unparsable one is rewritten so the next day's sweep resumes, while a
// refused write (planted symlink) keeps it off. Returns whether it swept.
export function sweepIfDue(now = Date.now()) {
  try {
    const p = getSweepPath();
    const raw = safeReadFile(p, MAX_SWEEP_BYTES);
    if (raw === null && isRegularFile(p)) return false;
    if (raw !== null) {
      const last = Number(raw);
      if (!Number.isFinite(last) || /^\s*$/.test(raw)) {
        safeWriteFile(p, String(now));
        return false;
      }
      if (last <= now && now - last < SWEEP_INTERVAL_MS) return false;
    }
    if (!safeWriteFile(p, String(now))) return false;
    sweepStaleState(now);
    return true;
  } catch (e) {
    return false;
  }
}

// One-time move of the legacy loose `.scrooge-*` dotfiles from the config-dir
// root into the `.scrooge/` subdirectory. Every hook entrypoint calls this
// before touching state — including Codex, whose config.toml wires ONLY the
// UserPromptSubmit hook, so the logic must not live in a SessionStart-only path.
//
// Idempotent and self-re-arming: the readdir filter finds nothing after the move
// (cheap early exit), and a straggler written later by a stale writer (e.g. an
// old Codex payload that updates only on reinstall) is folded in on the next run.
// Race-safe across concurrent hooks: rename is atomic, the new path wins when
// both exist, and every step is best-effort per file.
//
// Preserved by rename: default (user preference — losing it silently deactivates
// every session), version (upgrade-notice gate), history.jsonl (lifetime stats),
// per-session markers (may carry overrides worth keeping for resume), global.
// Deleted: `.scrooge.tmp.*` crash litter and any symlink squatting on a legacy
// path (unlink removes the link itself, never the target).
const LEGACY_RENAMES = new Map([
  ['.scrooge-active', () => getStatePath()],
  ['.scrooge-default', getDefaultPath],
  ['.scrooge-version', getVersionPath],
  ['.scrooge-statusline-suffix', getSuffixPath],
  ['.scrooge-history.jsonl', getHistoryPath],
]);

export function migrateLegacyState() {
  try {
    const root = claudeDir();
    let names;
    try {
      names = fs.readdirSync(root);
    } catch (_) {
      return;
    }
    const legacy = names.filter(
      (n) => n.startsWith('.scrooge-') || n.startsWith('.scrooge.tmp.')
    );
    if (!legacy.length) return;
    for (const name of legacy) {
      const from = path.join(root, name);
      try {
        const st = fs.lstatSync(from);
        if (st.isSymbolicLink()) {
          fs.unlinkSync(from);
          continue;
        }
        if (!st.isFile()) continue;
        if (name.startsWith('.scrooge.tmp.')) {
          fs.unlinkSync(from);
          continue;
        }
        let to;
        if (LEGACY_RENAMES.has(name)) {
          to = LEGACY_RENAMES.get(name)();
        } else if (name.startsWith('.scrooge-active-')) {
          const key = sanitizeSessionKey(name.slice('.scrooge-active-'.length));
          if (!key) {
            fs.unlinkSync(from); // unsanitizable marker name — planted, drop it
            continue;
          }
          to = getStatePath(key);
        } else {
          continue; // unknown .scrooge-* file — not ours to move or delete
        }
        // resolveSafeDir mkdirs the destination tree and refuses symlinked dirs.
        if (!resolveSafeDir(path.dirname(to))) continue;
        if (fs.existsSync(to)) {
          fs.unlinkSync(from); // new path already written — new wins
        } else {
          fs.renameSync(from, to);
        }
      } catch (_) {
        /* best-effort per file */
      }
    }
  } catch (_) {
    /* hygiene must never break a hook */
  }
}
