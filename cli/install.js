#!/usr/bin/env node
// scrooge — multi-agent installer.
//
// Detects installed AI coding agents and installs Scrooge into each:
//   - Claude Code  → `claude plugin marketplace add` + `plugin install`
//                    (the plugin manifest wires the UserPromptSubmit hook);
//                    the statusline badge is copied + registered in settings.json.
//   - Codex       → `npx skills add <repo> -a codex` + user-level
//                   `~/.codex/config.toml` UserPromptSubmit hook.
//   - Others      → `npx skills add <repo> -a <profile>` (skill-only).
// Undetected agents are skipped without error.
//
// Distribution:
//   local clone:  node cli/install.js [flags]
//   curl|bash:    install.sh shim → npx -y github:Kir93/scrooge-mode -- [flags]
//
// Pure Node stdlib, zero runtime deps. ESM (package.json "type": "module").
//
// NOTE: `claude plugin install` / `npx skills add` resolve against the GitHub repo
// (no npm publish — RELEASE.md §6). Use --dry-run to inspect actions without
// installing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import child_process from 'node:child_process';
import crypto from 'node:crypto';
// Release-tuple comparison lives in hooks/scrooge-config.js — one implementation
// shared by `scrooge --version` and the session-start update notice, so the two
// can never disagree about what "newer" means (and the hooks tests cover both).
import { semverGt } from '../plugin/hooks/scrooge-config.js';
import { fetchLatest } from '../plugin/hooks/scrooge-update-check.js';

const REPO = 'Kir93/scrooge-mode';
const PLUGIN = 'scrooge'; // used as BOTH plugin and marketplace name → install target `scrooge@scrooge` (line below). Task 6's .claude-plugin/marketplace.json MUST set name: "scrooge" or this target won't resolve.
const PACKAGE_NAME = 'scrooge-mode'; // npm package name in package.json; used by self-install guard to detect "running inside our own clone".
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODEX_HOOK_STATUS = 'Tracking scrooge mode...';

// ── Provider matrix ─────────────────────────────────────────────────────────
// `soft: true` = best-effort probe; excluded from auto-detect, opt-in via --only.
const PROVIDERS = [
  { id: 'claude', label: 'Claude Code', mech: 'claude plugin install', detect: 'command:claude' },
  { id: 'codex', label: 'Codex CLI', mech: 'npx skills add (codex)', detect: 'command:codex', profile: 'codex' },
  { id: 'cursor', label: 'Cursor', mech: 'npx skills add (cursor)', detect: 'command:cursor||macapp:Cursor', profile: 'cursor' },
  { id: 'windsurf', label: 'Windsurf', mech: 'npx skills add (windsurf)', detect: 'command:windsurf||macapp:Windsurf', profile: 'windsurf' },
  { id: 'cline', label: 'Cline', mech: 'npx skills add (cline)', detect: 'vscode-ext:cline', profile: 'cline' },
  { id: 'continue', label: 'Continue', mech: 'npx skills add (continue)', detect: 'vscode-ext:continue', profile: 'continue' },
  { id: 'gemini', label: 'Gemini CLI', mech: 'npx skills add (gemini-cli)', detect: 'command:gemini', profile: 'gemini-cli', soft: true },
];

// ── Args ──────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { dryRun: false, force: false, uninstall: false, listOnly: false, help: false, version: false, only: [], configDir: null, tag: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--dry-run': o.dryRun = true; break;
      case '--force': o.force = true; break;
      case '-u': case '--uninstall': o.uninstall = true; break;
      case '--list': o.listOnly = true; break;
      case '-h': case '--help': o.help = true; break;
      case '-v': case '--version': o.version = true; break;
      case '--': break;
      case '--only': {
        const v = argv[++i];
        if (!v) die('error: --only requires an agent id');
        o.only.push(v);
        break;
      }
      case '--tag': case '--ref': {
        const v = argv[++i];
        if (!v || v.startsWith('--')) die('error: --tag requires a git ref (e.g. vX.Y.Z)');
        o.tag = v;
        break;
      }
      case '--config-dir': {
        const v = argv[++i];
        if (!v || v.startsWith('--')) die('error: --config-dir requires a path');
        o.configDir = expandHome(v);
        break;
      }
      default: die(`error: unknown flag: ${a}\nrun 'npx -y github:Kir93/scrooge-mode -- --help' for usage`);
    }
  }
  // Uninstall always sweeps every host; honouring half of an `--only` scope would
  // remove more than the user named.
  if (o.uninstall && o.only.length) die('error: --uninstall cannot be combined with --only (uninstall always removes every host)');
  if (o.only.length) {
    const known = new Set(PROVIDERS.map((p) => p.id));
    for (const id of o.only) if (!known.has(id)) die(`error: unknown agent: ${id}\n  see --list`);
  }
  return o;
}

function die(msg) { process.stderr.write(msg + '\n'); process.exit(2); }
function expandHome(p) { return p.replace(/^~(?=$|\/)/, os.homedir()).replace(/^\$HOME/, os.homedir()); }

// ── Detection ───────────────────────────────────────────────────────────────
const IS_WIN = process.platform === 'win32';

function hasCmd(cmd) {
  try {
    const probe = IS_WIN ? ['where', [cmd]] : ['sh', ['-c', `command -v '${cmd.replace(/'/g, "'\\''")}'`]];
    return child_process.spawnSync(probe[0], probe[1], { stdio: 'ignore' }).status === 0;
  } catch (_) { return false; }
}

function macAppPresent(name) {
  if (process.platform !== 'darwin') return false;
  return [`/Applications/${name}.app`, path.join(os.homedir(), 'Applications', `${name}.app`)].some((p) => safeExists(p));
}

function vscodeExtPresent(needle) {
  const re = new RegExp(needle, 'i');
  const roots = ['.vscode/extensions', '.vscode-server/extensions', '.cursor/extensions', '.windsurf/extensions'].map((r) => path.join(os.homedir(), r));
  for (const r of roots) {
    let entries;
    try { entries = fs.readdirSync(r); } catch (_) { continue; }
    if (entries.some((e) => re.test(e))) return true;
  }
  return false;
}

function safeExists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }

// Back up a user-owned config file to `<path>.bak`, once. Only writes when no
// .bak exists, so the very first snapshot — the user's pre-install state — is
// never overwritten by a later install or uninstall. Best-effort: a failed
// backup never blocks the write it precedes.
function backupOnce(targetPath) {
  const bak = targetPath + '.bak';
  if (!safeExists(targetPath) || safeExists(bak)) return;
  try { fs.copyFileSync(targetPath, bak); } catch (_) { /* best-effort */ }
}

// Follow a symlinked config file to the file it points at. Dotfile setups
// routinely symlink `~/.claude/settings.json` into a tracked repo; the old
// writeFileSync followed that link, and renaming over it would silently replace
// the link with a plain file (and back up the LINK TARGET's content under the
// link's own name). Resolve first so both the backup and the replacement land on
// the real file, exactly where the previous behaviour put them.
function resolveThroughLink(targetPath) {
  try {
    if (!fs.lstatSync(targetPath).isSymbolicLink()) return targetPath;
    return fs.realpathSync(targetPath);
  } catch (_) {
    return targetPath; // missing, or a broken link → write at the given path
  }
}

// Replace a user-owned config file without ever leaving it truncated: back it up,
// write a fresh temp file beside it, then rename over the target. A crash or a
// full disk mid-write loses the temp file, not the user's config.
//
// Same O_EXCL|O_NOFOLLOW temp → rename shape as hooks/scrooge-config.js
// safeWriteFile, deliberately re-stated here rather than imported: that one is
// hardened for Scrooge's OWN predictable ~/.claude/.scrooge-* paths, so it forces
// mode 0600 and refuses any directory outside the user's home. Both are wrong
// here — these are the user's files (`settings.json`, `config.toml`), their mode
// is theirs to keep, and `--config-dir` may legitimately point outside home.
// Throws on failure so each call site keeps its existing catch/report path.
// Exported for tests: this is a data-safety property of the user's own files, so
// it is asserted directly rather than inferred from an install run.
export function safeReplaceFile(linkOrPath, content) {
  const targetPath = resolveThroughLink(linkOrPath);
  backupOnce(targetPath);
  const dir = path.dirname(targetPath);
  let mode = 0o644;
  try { mode = fs.statSync(targetPath).mode & 0o777; } catch (_) { /* new file → default */ }

  const tmp = path.join(dir, `.scrooge.tmp.${process.pid}.${Date.now()}`);
  const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
  let created = false;
  try {
    let fd;
    try {
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
      created = true;
      fs.writeSync(fd, String(content));
      try { fs.fchmodSync(fd, mode); } catch (_) { /* best-effort on Windows */ }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    // rename replaces an existing destination on every platform Node supports
    // (libuv maps it to MOVEFILE_REPLACE_EXISTING on Windows), so there is never
    // a moment where the user's config file does not exist.
    fs.renameSync(tmp, targetPath);
  } catch (e) {
    if (created) { try { fs.unlinkSync(tmp); } catch (_) { /* best-effort */ } }
    throw e;
  }
}

// Probe table keyed by clause kind. Exposed as a default so tests can inject
// deterministic stubs in place of the real OS probes.
const DEFAULT_PROBES = {
  command: hasCmd,
  macapp: macAppPresent,
  'vscode-ext': vscodeExtPresent,
  dir: safeExists,
};

export function detectMatch(spec, probes = DEFAULT_PROBES) {
  if (!spec) return false;
  for (const clause of spec.split('||')) {
    const c = clause.trim();
    if (!c) continue;
    const i = c.indexOf(':');
    const kind = i === -1 ? c : c.slice(0, i);
    const val = i === -1 ? '' : expandHome(c.slice(i + 1));
    // Object.hasOwn guard: a plain-object probe table would otherwise leak
    // Object.prototype members (constructor/toString → truthy, __proto__ →
    // throw) for kinds the table doesn't define. Unknown kinds must be false.
    const probe = Object.hasOwn(probes, kind) ? probes[kind] : undefined;
    if (probe && probe(val)) return true;
  }
  return false;
}

// ── Run helpers ─────────────────────────────────────────────────────────────
function run(cmd, args, dry, cwd, env = process.env) {
  if (dry) { process.stdout.write(`  would run: ${cmd} ${args.join(' ')}\n`); return { status: 0 }; }
  process.stdout.write(`  $ ${cmd} ${args.join(' ')}\n`);
  if (IS_WIN) return child_process.spawnSync(`${cmd} ${args.join(' ')}`, [], { shell: true, stdio: 'inherit', cwd, env });
  return child_process.spawnSync(cmd, args, { stdio: 'inherit', cwd, env });
}

function capture(cmd, args, env = process.env) {
  try { return child_process.spawnSync(cmd, args, { encoding: 'utf8', env }); }
  catch (_) { return { status: 1, stdout: '', stderr: '' }; }
}

// `--config-dir` must reach the `claude` CLI too, or the plugin lands in the
// default profile while the statusline is wired into the requested one.
function claudeEnv(opts) {
  return opts.configDir ? { ...process.env, CLAUDE_CONFIG_DIR: opts.configDir } : process.env;
}

function pluginRoot() {
  const root = path.resolve(HERE, '..', 'plugin');
  return safeExists(path.join(root, 'registry.json')) && safeExists(path.join(root, 'hooks')) ? root : null;
}

// Walk up from cwd looking for a package.json whose `name` matches PACKAGE_NAME.
// Used to detect "user is running the installer from inside the scrooge clone
// itself" — `npx skills add` would otherwise clobber the tracked source layout
// (regular `skills/<name>/SKILL.md` files get replaced by symlinks pointing at
// a new `.agents/skills/<name>/`). Returns the matching root or null.
export function findOwnRepoRoot(startDir, pkgName = PACKAGE_NAME) {
  let dir = path.resolve(startDir);
  const { root } = path.parse(dir);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (safeExists(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg && pkg.name === pkgName) return dir;
      } catch (_) { /* unparseable package.json — keep walking */ }
    }
    if (dir === root) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function configDir(opts) {
  return opts.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function codexDir() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function quoteCmd(s) {
  if (IS_WIN) return `"${String(s).replace(/"/g, '\\"')}"`;
  return `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
}

// ── Claude install ──────────────────────────────────────────────────────────
// The repo spec passed to the marketplace / skills CLIs. With --tag it pins to a
// git ref (`Kir93/scrooge-mode#vX.Y.Z`); npm-resolved channels honor the ref, and
// the curl|bash path pins directly via `npx -y github:<repo>#<ref>`. A CLI that
// does not parse a ref will reject it — --tag is opt-in, so an unpinned install is
// unaffected. See INSTALL.md for the per-channel pinning matrix.
function repoSpec(opts) {
  return opts.tag ? `${REPO}#${opts.tag}` : REPO;
}

// Remove Scrooge state/suffix files in a config dir, across both generations:
// the current `.scrooge/` subdir (sessions/ markers, global, suffix) and any
// legacy root-level `.scrooge-active*` / suffix dotfiles from an older install.
// Deliberately KEEPS `.scrooge/{default,version,history.jsonl}` — user
// preference and lifetime stats survive a reinstall, matching the legacy
// behavior of leaving `.scrooge-default` and friends in place. unlinkSync/rmSync
// remove a symlink itself rather than following it.
function removeStateFiles(dir, opts) {
  const sub = path.join(dir, '.scrooge');
  const subTargets = [path.join(sub, 'sessions'), path.join(sub, 'global'), path.join(sub, 'suffix'), path.join(sub, 'update'), path.join(sub, 'last-sweep')];
  for (const p of subTargets) {
    if (!safeExists(p)) continue;
    if (opts.dryRun) { process.stdout.write(`  would remove ${p}\n`); continue; }
    try { fs.rmSync(p, { recursive: true, force: true }); process.stdout.write(`  removed ${p}\n`); } catch (_) {}
  }
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const name of names) {
    const isState = name === '.scrooge-active' || name.startsWith('.scrooge-active-');
    const isSuffix =
      name === '.scrooge-statusline-suffix' || name.startsWith('.scrooge-statusline-suffix-');
    if (!isState && !isSuffix) continue;
    const p = path.join(dir, name);
    if (opts.dryRun) { process.stdout.write(`  would remove ${p}\n`); continue; }
    try { fs.unlinkSync(p); process.stdout.write(`  removed ${p}\n`); } catch (_) {}
  }
}

// Re-run on an already-installed plugin is an update, not a skip ("safe to
// re-run"). Both legs use the native CLI verified present in `claude plugin
// --help`. No --tag (latest): `marketplace update` refreshes the catalog from
// the marketplace's existing source, then `plugin update` applies the newest —
// no uninstall→install, so plugin enabled/disabled state and running-session
// hooks are left intact. `marketplace update` refreshes from the *existing*
// source and cannot re-pin, so a `--tag` pin re-points the marketplace (remove +
// add at the ref) and reinstalls. Pure planner → the command sequence is
// unit-testable without the live `claude` CLI.
export function claudeUpdatePlan(opts) {
  const target = `${PLUGIN}@${PLUGIN}`;
  if (opts.tag) {
    return [
      ['claude', ['plugin', 'marketplace', 'remove', PLUGIN]],
      ['claude', ['plugin', 'marketplace', 'add', repoSpec(opts)]],
      ['claude', ['plugin', 'install', target]],
    ];
  }
  return [
    ['claude', ['plugin', 'marketplace', 'update', PLUGIN]],
    ['claude', ['plugin', 'update', target]],
  ];
}

// Decide the Claude action from install state. --force keeps its "always
// reinstall" meaning (the bypass for a future version-skip optimization); an
// already-installed plugin without --force updates; anything else is a fresh
// install.
export function claudeAction(opts, installed) {
  if (opts.force) return 'install';
  return installed ? 'update' : 'install';
}

function scroogePluginInstalled(opts) {
  const r = capture('claude', ['plugin', 'list'], claudeEnv(opts));
  return (r.status || 0) === 0 && /scrooge/i.test(r.stdout || '');
}

// Other output-compression registers installed on the same host. Two of them
// inject their own instructions as `additionalContext` on the SAME
// UserPromptSubmit event, and the hooks cannot see each other — the model just
// receives two contradictory style directives and the user blames whichever tool
// they installed last. This is caveman issue #574 (open since 2026-06-26, naming
// grill-me as the second instance); scrooge's emit path has the identical shape.
//
// The population most likely to hit it is exactly scrooge's acquisition funnel:
// someone evaluating it against caveman has both installed at that moment.
//
// Detection only. Runtime arbitration is deliberately out of scope — the hooks
// can't observe each other, no cross-plugin standard exists, and inventing one is
// the `register-platform-kit` direction ADR-005 killed. Saying so at install time
// costs nothing and turns a confusing outcome into a known one.
const COMPETING_REGISTERS = ['caveman', 'grill-me', 'grillme'];

// A disabled install injects nothing, so only an entry not marked disabled counts.
// `claude plugin list` prints one `❯ name@market` entry per install with indented
// detail lines (`Status: ✘ disabled`); an entry starts at a `❯` line or any
// unindented line, so flat one-line output splits per line too. No status word →
// still warned (conservative).
export function detectCompetingRegisters(pluginListStdout) {
  const entries = String(pluginListStdout || '').toLowerCase().split(/\n(?=\s*❯|\S)/);
  const active = entries.filter((e) => !/\bdisabled\b/.test(e));
  return COMPETING_REGISTERS.filter((name) => active.some((e) => e.includes(name)));
}

function warnCompetingRegisters(opts) {
  const r = capture('claude', ['plugin', 'list'], claudeEnv(opts));
  if ((r.status || 0) !== 0) return;
  const found = detectCompetingRegisters(r.stdout);
  if (!found.length) return;
  process.stdout.write(
    `  ! also installed: ${found.join(', ')} — another output-compression register.\n` +
      `    Both inject a style directive on every turn and cannot see each other, so\n` +
      `    the model gets contradictory instructions. Disable one:\n` +
      `      claude plugin disable <name>   (or /scrooge off to stand scrooge down)\n`
  );
}

function installClaude(opts, results) {
  results.detected++;
  process.stdout.write('→ Claude Code detected\n');

  warnCompetingRegisters(opts);
  const installed = opts.force ? false : scroogePluginInstalled(opts);
  if (claudeAction(opts, installed) === 'update') {
    process.stdout.write(`  scrooge plugin already installed — ${opts.tag ? `re-pinning to ${opts.tag}` : 'updating to latest'}\n`);
    let ok = true;
    for (const [cmd, args] of claudeUpdatePlan(opts)) {
      if ((run(cmd, args, opts.dryRun, undefined, claudeEnv(opts)).status || 0) !== 0) ok = false;
    }
    if (ok) results.updated.push('claude');
    else results.failed.push(['claude', 'claude plugin update failed']);
    wireStatusline(opts, results);
    process.stdout.write('\n');
    return;
  }

  const r1 = run('claude', ['plugin', 'marketplace', 'add', repoSpec(opts)], opts.dryRun, undefined, claudeEnv(opts));
  const r2 = run('claude', ['plugin', 'install', `${PLUGIN}@${PLUGIN}`], opts.dryRun, undefined, claudeEnv(opts));
  if ((r1.status || 0) === 0 && (r2.status || 0) === 0) results.installed.push('claude');
  else results.failed.push(['claude', 'claude plugin install failed']);

  wireStatusline(opts, results);
  process.stdout.write('\n');
}

// True when the plugin is disabled and no statusLine exists. An update leaves the
// plugin disabled, so re-running must not bring back a badge the user removed.
function badgeUnwanted(settingsPath) {
  try {
    const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return !s.statusLine && s.enabledPlugins?.[`${PLUGIN}@${PLUGIN}`] === false;
  } catch (_) {
    return false; // missing or unparseable → wireStatusline handles it
  }
}

// The plugin manifest wires the UserPromptSubmit hook, but Claude Code plugin
// manifests cannot declare a statusLine. Copy the badge script to the config
// dir and register it in settings.json — only when no statusLine exists yet, so
// we never clobber the user's own, and never for a disabled plugin.
function wireStatusline(opts, results) {
  const root = pluginRoot();
  if (!root) { process.stdout.write('  (statusline: run from a clone to install the badge)\n'); return; }
  const cfg = configDir(opts);
  const hooksDir = path.join(cfg, 'hooks');
  const src = path.join(root, 'hooks', 'scrooge-statusline.sh');
  const dest = path.join(hooksDir, 'scrooge-statusline.sh');
  const settingsPath = path.join(cfg, 'settings.json');

  if (badgeUnwanted(settingsPath)) {
    process.stdout.write('  plugin is disabled — statusline badge not added. Enable it and re-run to add the badge.\n');
    return;
  }
  if (opts.dryRun) {
    process.stdout.write(`  would copy ${src} → ${dest}\n  would set statusLine in ${settingsPath} (if absent)\n`);
    return;
  }
  try {
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755);
    let settings = {};
    if (safeExists(settingsPath)) {
      try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); }
      catch (_) { process.stdout.write('  NOTE: settings.json unparseable — statusline not wired.\n'); return; }
    }
    if (!settings.statusLine) {
      settings.statusLine = { type: 'command', command: `bash "${dest}"` };
      safeReplaceFile(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      process.stdout.write('  statusline badge configured.\n');
    } else {
      const cur = typeof settings.statusLine === 'string' ? settings.statusLine : settings.statusLine.command || '';
      process.stdout.write(cur.includes('scrooge-statusline') ? '  statusline already configured.\n'
        : '  NOTE: existing statusline detected — scrooge badge NOT added.\n');
    }
  } catch (e) {
    process.stdout.write(`  statusline wiring failed: ${e.message}\n`);
  }
}

// ── Skills install (Codex + others) ─────────────────────────────────────────
function installViaSkills(prov, opts, results) {
  results.detected++;
  process.stdout.write(`→ ${prov.label} detected\n`);
  if (!opts.dryRun && !hasCmd('npx')) {
    process.stdout.write('  npx not found — install Node.js to use the skills ecosystem. Skipping.\n\n');
    results.failed.push([prov.id, 'npx absent']);
    return;
  }
  // Self-install guard: when invoked from inside the scrooge clone itself,
  // `npx skills add` would rewrite our tracked source layout (regular
  // `skills/<name>/SKILL.md` files become symlinks to a new `.agents/skills/`
  // tree). Run it from a throwaway dir instead of skipping: `-g` installs at user
  // level, so the launch dir does not change what gets installed, and every
  // detected host updates wherever the installer is started.
  const ownRoot = findOwnRepoRoot(process.cwd());
  const outside = ownRoot && !opts.dryRun ? fs.mkdtempSync(path.join(os.tmpdir(), 'scrooge-skills-')) : undefined;
  if (ownRoot) process.stdout.write(`  inside the scrooge clone — running the skills CLI from a temp dir so ${ownRoot} stays untouched\n`);
  // -y --skill '*': no-TTY curl|bash can't drive the skills selection UI. Not
  // `--all` — that is `--skill '*' --agent '*' -y` and overrides `-a`, spraying
  // the skill into every agent the CLI knows instead of this one.
  // -g (global): always install under the agent's user-level dir; the
  // skills ecosystem default of project scope drops `.agents/` + a lock file
  // into cwd, which we never want for scrooge.
  const r = run('npx', ['-y', 'skills', 'add', repoSpec(opts), '-a', prov.profile, '-g', '-y', '--skill', '*'], opts.dryRun, outside);
  if (outside) fs.rmSync(outside, { recursive: true, force: true });
  if ((r.status || 0) === 0) results.installed.push(prov.id);
  else results.failed.push([prov.id, `npx skills add (${prov.profile}) failed`]);
  process.stdout.write('\n');
}

// ── Codex hook install ─────────────────────────────────────────────────────
function installCodex(prov, opts, results) {
  installViaSkills(prov, opts, results);
  wireCodexHook(opts, results);
}

function codexPayloadRoot() {
  return path.join(codexDir(), 'scrooge');
}

function codexWrapperBody() {
  return `#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Always the Codex dir: an inherited CLAUDE_CONFIG_DIR would point Codex at a
// Claude profile, so a Codex \`/scrooge off\` would clear Claude's default.
process.env.CLAUDE_CONFIG_DIR = path.dirname(here);
process.env.SCROOGE_AGENT = 'codex';
const { main } = await import('./hooks/scrooge-activate.js');
main();
`;
}

// Bare `node`, resolved from PATH at hook time: the installer's own execPath names
// one version-manager install (fnm/nvm/volta) and breaks when that version is
// removed. Codex CLI inherits the shell PATH; the Codex app's app-server resolves
// it from the login shell (measured on both, 2026-10-15).
export function codexHookCommand(wrapperPath) {
  return `node ${quoteCmd(wrapperPath)}`;
}

// `0` hands the model the whole rule body. At Codex's default (~2,500 tokens) the
// largest rule (hi) arrives as a head+tail preview. The hook's output stays bounded:
// tests/test_injection_size.js caps every injection.
const CODEX_CONTEXT_LIMIT = 0;

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonicalJson(value[k])]));
  }
  return value;
}

export function codexHookHash(command) {
  const identity = {
    event_name: 'user_prompt_submit',
    // Codex hashes additionalContextLimit into the trust identity; leaving it out
    // makes Codex skip the hook as untrusted on every prompt.
    hooks: [{
      additionalContextLimit: CODEX_CONTEXT_LIMIT, async: false, command,
      statusMessage: CODEX_HOOK_STATUS, timeout: 5, type: 'command',
    }],
  };
  const serialized = JSON.stringify(canonicalJson(identity));
  return 'sha256:' + crypto.createHash('sha256').update(serialized).digest('hex');
}

function normalizedPath(p) {
  try { return fs.realpathSync(p); } catch (_) {}
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch (_) {}
  return path.resolve(p);
}

// A line with any trailing `# comment` cut off (a `#` inside a quoted key or
// string is kept), trimmed. Every header comparison goes through this, so a
// commented header counts the same everywhere — a header one matcher sees and
// another misses shifts group slots and hands one hook's trust to another.
function stripTomlComment(line) {
  const s = String(line || '');
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return s.slice(0, i).trim();
  }
  return s.trim();
}

// A table header in canonical form: comment cut, and the whitespace TOML allows
// inside the brackets and around dots dropped (`[[ hooks . UserPromptSubmit ]]`
// → `[[hooks.UserPromptSubmit]]`). Quoted keys keep their spaces. Header matchers
// compare this form, so a spaced header counts the same as a tight one.
function normalizeTomlHeader(line) {
  const s = stripTomlComment(line);
  if (!s.startsWith('[')) return s;
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      out += c;
      if (c === '\\' && quote === '"' && i + 1 < s.length) out += s[++i];
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      out += c;
    } else if (c !== ' ' && c !== '\t') out += c;
  }
  return out;
}

function countUserPromptSubmitGroups(text) {
  return String(text || '').split(/\n/).filter(isUserPromptSubmitHeader).length;
}

// Comment/blank lines directly above the next table header introduce that
// section, not the one ending here — returns where the current section's own
// lines stop so a rewrite or removal leaves them in place.
function sectionBodyEnd(lines, start, end) {
  while (end > start && (lines[end - 1].trim() === '' || /^\s*#/.test(lines[end - 1]))) end--;
  return end;
}

function hookStateBlockEnd(lines, i) {
  let end = i + 1;
  while (end < lines.length && !isTableHeader(lines[end])) end++;
  return sectionBodyEnd(lines, i + 1, end);
}

function removeHookStateBlock(text, stateKey) {
  if (!stateKey) return text;
  const lines = String(text || '').split(/\n/);
  const header = `[hooks.state.${JSON.stringify(stateKey)}]`;
  const out = [];
  for (let i = 0; i < lines.length;) {
    if (normalizeTomlHeader(lines[i]) !== header) {
      out.push(lines[i++]);
      continue;
    }
    i = hookStateBlockEnd(lines, i);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

// The `enabled` value recorded under a trust block, or null when absent.
function readHookStateEnabled(text, stateKey) {
  const lines = String(text || '').split(/\n/);
  const header = `[hooks.state.${JSON.stringify(stateKey)}]`;
  const i = lines.findIndex((l) => normalizeTomlHeader(l) === header);
  if (i === -1) return null;
  for (const line of lines.slice(i + 1, hookStateBlockEnd(lines, i))) {
    const m = /^enabled\s*=\s*(true|false)$/.exec(stripTomlComment(line));
    if (m) return m[1] === 'true';
  }
  return null;
}

function isUserPromptSubmitHeader(line) {
  return normalizeTomlHeader(line) === '[[hooks.UserPromptSubmit]]';
}

function isUserPromptSubmitHooksHeader(line) {
  return normalizeTomlHeader(line) === '[[hooks.UserPromptSubmit.hooks]]';
}

function isTableHeader(line) {
  return /^\s*\[/.test(String(line || ''));
}

function collectUserPromptSubmitBlock(lines, start) {
  const first = start++;
  while (start < lines.length) {
    const line = lines[start];
    if (isUserPromptSubmitHeader(line)) break;
    if (isTableHeader(line) && !isUserPromptSubmitHooksHeader(line)) break;
    start++;
  }
  const next = sectionBodyEnd(lines, first + 1, start);
  return { block: lines.slice(first, next), next };
}

const isScroogeCommand = (s) => s.includes('scrooge-activate.js') || s.includes('codex-activate.mjs');

function isScroogeHookBlock(block) {
  return isScroogeCommand(block.join('\n'));
}

// A group whose `hooks` array also holds a non-scrooge command — a user added
// theirs next to ours. Rewriting or dropping that group would delete it, so it is
// never touched; the installer warns instead (hasMixedScroogeGroup).
function isMixedHookBlock(block) {
  const commands = block.filter((l) => /\bcommand\s*=/.test(l));
  return commands.some(isScroogeCommand) && commands.some((l) => !isScroogeCommand(l));
}

export function hasMixedScroogeGroup(text) {
  const lines = String(text || '').split(/\n/);
  for (let i = 0; i < lines.length;) {
    if (!isUserPromptSubmitHeader(lines[i])) { i++; continue; }
    const { block, next } = collectUserPromptSubmitBlock(lines, i);
    if (isMixedHookBlock(block)) return true;
    i = next;
  }
  return false;
}

// Codex keys hook trust by position (`<source>:user_prompt_submit:<group>:<hook>`).
// Dropping a group therefore drops its trust state and shifts every later group's
// key down by one, so a user hook after ours keeps its own hash.
function renumberHookStateKeys(text, keySource, removedIndices) {
  if (!keySource || !removedIndices.length) return text;
  const prefix = `${keySource}:user_prompt_submit:`;
  return String(text || '').split(/\n/).map((line) => {
    const raw = stripTomlComment(line);
    const m = /^\[hooks\.state\.(".*")\]$/.exec(normalizeTomlHeader(line));
    if (!m) return line;
    const comment = line.slice(line.indexOf(raw) + raw.length);
    let key;
    try { key = JSON.parse(m[1]); } catch (_) { return line; }
    if (typeof key !== 'string' || !key.startsWith(prefix)) return line;
    const [group, ...rest] = key.slice(prefix.length).split(':');
    const n = Number(group);
    if (!Number.isInteger(n)) return line;
    const shift = removedIndices.filter((r) => r < n).length;
    return shift ? `[hooks.state.${JSON.stringify(`${prefix}${n - shift}:${rest.join(':')}`)}]${comment}` : line;
  }).join('\n');
}

// One pass over the UserPromptSubmit groups. Every scrooge group is dropped,
// except that `replacement` (when given) takes the FIRST one's slot — a re-run
// rewrites our group where it stands instead of moving it to the end, so no
// group's index (and trust) changes. Returns the new text and our slot (-1 when
// there was no scrooge group to replace).
function rewriteScroogeGroups(text, keySource, replacement) {
  const lines = String(text || '').split(/\n/);
  const out = [];
  const removed = [];
  let slot = -1;
  let mixed = false;
  let groupIndex = 0;
  for (let i = 0; i < lines.length;) {
    if (!isUserPromptSubmitHeader(lines[i])) {
      out.push(lines[i++]);
      continue;
    }
    const { block, next } = collectUserPromptSubmitBlock(lines, i);
    i = next;
    if (isScroogeHookBlock(block) && isMixedHookBlock(block)) {
      mixed = true;
      out.push(...block);
    } else if (!isScroogeHookBlock(block)) {
      out.push(...block);
    } else if (replacement && slot === -1) {
      slot = groupIndex;
      out.push(...replacement.replace(/\n$/, '').split('\n'));
    } else {
      removed.push(groupIndex);
    }
    groupIndex++;
  }
  let nextText = out.join('\n');
  // A user who disabled our hook keeps it disabled across a re-install.
  let enabled = null;
  if (keySource) {
    if (slot !== -1) enabled = readHookStateEnabled(nextText, `${keySource}:user_prompt_submit:${slot}:0`);
    for (const idx of slot === -1 ? removed : [slot, ...removed]) {
      nextText = removeHookStateBlock(nextText, `${keySource}:user_prompt_submit:${idx}:0`);
    }
    nextText = renumberHookStateKeys(nextText, keySource, removed);
  }
  return { text: nextText.replace(/\n{3,}/g, '\n\n'), slot, mixed, enabled };
}

export function removeCodexHookConfig(text, keySource = null) {
  return rewriteScroogeGroups(text, keySource, null).text;
}

export function mergeCodexHookConfig(text, command, keySource = null) {
  const block =
    `[[hooks.UserPromptSubmit]]\n` +
    `hooks = [\n` +
    `  { type = "command", command = ${JSON.stringify(command)}, timeout = 5, statusMessage = ${JSON.stringify(CODEX_HOOK_STATUS)}, additionalContextLimit = ${CODEX_CONTEXT_LIMIT} },\n` +
    `]\n`;
  const stateKey = (idx) => `${keySource}:user_prompt_submit:${idx}:0`;
  const stateFor = (idx, enabled) => keySource
    ? `\n[hooks.state.${JSON.stringify(stateKey(idx))}]\ntrusted_hash = ${JSON.stringify(codexHookHash(command))}\nenabled = ${enabled !== false}\n`
    : '';
  const rewritten = rewriteScroogeGroups(text, keySource, block);
  // Our command already runs from a mixed group: appending another would run it
  // twice per prompt. Leave the file alone; the caller warns.
  if (rewritten.mixed && rewritten.slot === -1) return String(text || '');
  if (rewritten.slot !== -1) return `${rewritten.text.replace(/\s*$/, '')}\n${stateFor(rewritten.slot, rewritten.enabled)}`;

  // A new group goes after the LAST existing one, so it takes the next free index
  // and no user group moves; with none yet, before the first trust table (or at
  // EOF). Any orphaned trust block already at that index is not ours to inherit.
  const groupIndex = countUserPromptSubmitGroups(rewritten.text);
  const current = (keySource ? removeHookStateBlock(rewritten.text, stateKey(groupIndex)) : rewritten.text).replace(/\s*$/, '');
  const lines = current.split('\n');
  const lastGroup = lines.findLastIndex(isUserPromptSubmitHeader);
  let at = lines.length;
  if (lastGroup !== -1) at = collectUserPromptSubmitBlock(lines, lastGroup).next;
  else {
    const stateIdx = lines.findIndex((l) => normalizeTomlHeader(l).startsWith('[hooks.state'));
    if (stateIdx !== -1) at = sectionBodyEnd(lines, 0, stateIdx);
  }
  const before = lines.slice(0, at).join('\n').replace(/\s*$/, '');
  const after = lines.slice(at).join('\n').replace(/^\s*/, '');
  return `${before}${before ? '\n\n' : ''}${block}${after ? `\n${after}\n` : ''}${stateFor(groupIndex)}`;
}

// Exported for tests: the copied payload is run end-to-end there.
export function installCodexPayload(root, dest, opts) {
  const wrapper = path.join(dest, 'codex-activate.mjs');
  if (opts.dryRun) {
    process.stdout.write(`  would copy Scrooge Codex hook payload to ${dest}\n`);
    return wrapper;
  }
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
  fs.copyFileSync(path.join(root, 'registry.json'), path.join(dest, 'registry.json'));
  // MIT requires the notice to travel with every copy, and this payload is a copy:
  // it carries `rules/`, the part of the product most likely to be lifted verbatim.
  // Best-effort — a missing LICENSE must not fail an otherwise working install.
  try { fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dest, 'LICENSE')); } catch (_) { /* best-effort */ }
  copyDirRecursive(path.join(root, 'hooks'), path.join(dest, 'hooks'));
  copyDirRecursive(path.join(root, 'rules'), path.join(dest, 'rules'));
  copyDirRecursive(path.join(root, 'lib'), path.join(dest, 'lib'));
  fs.writeFileSync(wrapper, codexWrapperBody());
  try { fs.chmodSync(wrapper, 0o755); } catch (_) {}
  return wrapper;
}

function warnMixedCodexGroup(configPath) {
  process.stdout.write(
    `  ! ${configPath}: a [[hooks.UserPromptSubmit]] group holds the Scrooge hook AND\n` +
      `    another command. Left untouched so yours is not deleted — edit the Scrooge\n` +
      `    entry (codex-activate.mjs) in that group by hand.\n`
  );
}

function wireCodexHook(opts, results) {
  const root = pluginRoot();
  if (!root) {
    process.stdout.write('  (codex hook: run from a package/clone that includes plugin/ (hooks, rules, lib, registry.json))\n');
    results.failed.push(['codex-hook', 'missing package files']);
    return;
  }

  const cfg = codexDir();
  const payload = codexPayloadRoot();
  const configPath = path.join(cfg, 'config.toml');

  if (opts.dryRun) {
    installCodexPayload(root, payload, opts);
    process.stdout.write(`  would merge Scrooge UserPromptSubmit hook into ${configPath}\n`);
    results.installed.push('codex-hook');
    return;
  }

  try {
    // Inside the try: a payload dir that cannot be written (EACCES, ENOTDIR) is a
    // failed host, not an uncaught crash that hides every other host's result.
    const command = codexHookCommand(installCodexPayload(root, payload, opts));
    fs.mkdirSync(cfg, { recursive: true });
    const before = safeExists(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const after = mergeCodexHookConfig(before, command, normalizedPath(configPath));
    if (hasMixedScroogeGroup(before)) warnMixedCodexGroup(configPath);
    if (after !== before) {
      safeReplaceFile(configPath, after + (after.endsWith('\n') ? '' : '\n'));
      process.stdout.write('  Codex user-level hook configured.\n');
      results.installed.push('codex-hook');
    } else {
      // The payload (hooks/rules/lib) was re-copied above either way.
      process.stdout.write('  Codex hook payload updated (config.toml entry already present).\n');
      results.updated.push('codex-hook');
    }
  } catch (e) {
    process.stdout.write(`  Codex hook wiring failed: ${e.message}\n`);
    results.failed.push(['codex-hook', e.message]);
  }
}

function unwireCodexHook(opts, results) {
  const cfg = codexDir();
  const configPath = path.join(cfg, 'config.toml');
  const payload = codexPayloadRoot();

  if (opts.dryRun) {
    process.stdout.write(`  would remove Scrooge Codex hook from ${configPath}\n`);
    process.stdout.write(`  would remove ${payload}\n`);
    return;
  }

  if (safeExists(configPath)) {
    try {
      const before = fs.readFileSync(configPath, 'utf8');
      const after = removeCodexHookConfig(before, normalizedPath(configPath));
      if (hasMixedScroogeGroup(before)) warnMixedCodexGroup(configPath);
      if (after !== before) {
        safeReplaceFile(configPath, after.replace(/\s*$/, '\n'));
        process.stdout.write('  removed Scrooge Codex hook from config.toml\n');
        results.removed.push('codex-hook');
      }
    } catch (e) {
      process.stdout.write(`  Codex hook removal failed: ${e.message}\n`);
    }
  }
  if (safeExists(payload)) {
    try {
      fs.rmSync(payload, { recursive: true, force: true });
      process.stdout.write(`  removed ${payload}\n`);
    } catch (_) {}
  }
  removeStateFiles(cfg, opts);
}

// ── Uninstall ───────────────────────────────────────────────────────────────
function uninstall(opts, results) {
  process.stdout.write('💰 scrooge uninstall\n');
  // Claude plugin + statusline
  if (hasCmd('claude')) {
    const probe = capture('claude', ['plugin', 'list'], claudeEnv(opts));
    if (probe.status === 0 && /scrooge/i.test(probe.stdout || '')) {
      run('claude', ['plugin', 'uninstall', `${PLUGIN}@${PLUGIN}`], opts.dryRun, undefined, claudeEnv(opts));
      // Install added the marketplace too (installClaude); remove it so uninstall
      // reverses install instead of leaving a registered source behind.
      run('claude', ['plugin', 'marketplace', 'remove', PLUGIN], opts.dryRun, undefined, claudeEnv(opts));
      results.removed.push('claude');
    } else process.stdout.write('  claude plugin not installed — skipping\n');
  }
  const cfg = configDir(opts);
  const settingsPath = path.join(cfg, 'settings.json');
  const statuslineScript = path.join(cfg, 'hooks', 'scrooge-statusline.sh');
  let keptStatusLine = false;
  if (safeExists(settingsPath) && !opts.dryRun) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const sl = settings.statusLine;
      const cur = sl && (typeof sl === 'string' ? sl : sl.command || '');
      // Delete only the exact entry wireStatusline writes; anything else is the
      // user's edit around our script and stays theirs.
      const ours = sl && typeof sl === 'object' && Object.keys(sl).length === 2 &&
        sl.type === 'command' && sl.command === `bash "${statuslineScript}"`;
      if (ours) { delete settings.statusLine; safeReplaceFile(settingsPath, JSON.stringify(settings, null, 2) + '\n'); process.stdout.write('  removed scrooge statusline from settings.json\n'); }
      else if (cur && cur.includes('scrooge-statusline')) {
        keptStatusLine = true;
        process.stdout.write(`  NOTE: ${settingsPath} statusLine was customized — kept, along with ${statuslineScript} it calls; remove both by hand.\n`);
      }
    } catch (_) {}
  }
  // Don't auto-delete the .bak: install only writes it when absent, so it may be
  // the user's pre-install snapshot. Point at it instead of risking data loss.
  const bakPath = settingsPath + '.bak';
  if (safeExists(bakPath)) process.stdout.write(`  NOTE: ${bakPath} kept (pre-install settings snapshot) — restore or delete it manually if unneeded.\n`);
  if (safeExists(statuslineScript) && !opts.dryRun && !keptStatusLine) {
    try { fs.unlinkSync(statuslineScript); } catch (_) {}
    process.stdout.write(`  removed ${statuslineScript}\n`);
  }
  // Glob-remove state/suffix files, incl. per-session `.scrooge-active-<key>` (Task 5).
  removeStateFiles(cfg, opts);
  pruneClaudeSkillLeak(opts, results);
  unwireCodexHook(opts, results);
  process.stdout.write('\nuninstall done.\n');
  process.stdout.write('npx-skills installs (Codex/Cursor/etc.) — remove via that agent\'s skill manager.\n');
}

// ── Claude skill-leak prune ──────────────────────────────────────────────────
// The skills CLI (codex/cursor/etc. paths) symlinks each added skill into every
// globally-linked agent — so when the user's ~/.agents already links Claude, the
// plugin's skills leak into <config>/skills/ even though we target another agent.
// On Claude these run through the plugin's UserPromptSubmit hook; a competing
// user-level skill is redundant and, on hosts that route the trigger to the
// skill, shadows the plugin — `scrooge-stats` especially, where the leaked
// symlink breaks `/scrooge-stats`. When the Claude plugin is in play this run,
// drop those leaked symlinks — never a real directory we didn't create, and never
// the shared ~/.agents copy other agents still use. Array-based so a future
// plugin skill is covered by adding its name here.
const CLAUDE_SKILL_LEAK_NAMES = ['scrooge', 'scrooge-stats'];

export function pruneClaudeSkillLeak(opts, results) {
  const skillsDir = path.join(configDir(opts), 'skills');
  for (const name of CLAUDE_SKILL_LEAK_NAMES) {
    const leak = path.join(skillsDir, name);
    let st;
    try { st = fs.lstatSync(leak); } catch (_) { continue; } // absent → nothing to prune
    if (!st.isSymbolicLink()) continue; // a real dir we didn't create — leave it
    if (opts.dryRun) { process.stdout.write(`  would remove redundant Claude-scope ${name} skill ${leak}\n`); continue; }
    try {
      try {
        fs.unlinkSync(leak);
      } catch (e) {
        // Windows rejects unlink on a directory symlink/junction (EPERM/EISDIR);
        // rmdir removes the link itself without recursing into the target.
        if (IS_WIN && (e.code === 'EPERM' || e.code === 'EISDIR')) fs.rmdirSync(leak);
        else throw e;
      }
      process.stdout.write(`  removed redundant Claude-scope ${name} skill (plugin hook is canonical)\n`);
      results.removed.push('claude-skill-leak');
    } catch (e) {
      process.stdout.write(`  NOTE: could not remove ${leak}: ${e.message}\n`);
    }
  }
}

// ── Main ────────────────────────────────────────────────────────────────────
function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (opts.version) { printVersion(); return; }

  const major = parseInt(process.versions.node.split('.')[0], 10);
  if (major < 18) die(`scrooge: Node ${process.versions.node} too old. Need Node ≥18. https://nodejs.org`);

  if (opts.listOnly) {
    process.stdout.write('Supported agents:\n');
    for (const p of PROVIDERS) process.stdout.write(`  ${p.id.padEnd(10)} ${p.label}${p.soft ? '  (opt-in: --only ' + p.id + ')' : ''}\n`);
    return;
  }

  const results = { detected: 0, installed: [], updated: [], failed: [], removed: [] };

  if (opts.uninstall) { uninstall(opts, results); return; }

  const targets = opts.only.length
    ? PROVIDERS.filter((p) => opts.only.includes(p.id))
    : PROVIDERS.filter((p) => !p.soft && detectMatch(p.detect));

  if (targets.length === 0) {
    process.stdout.write('No supported agents detected. Use --only <id> to force, or --list.\n');
    return;
  }

  for (const p of targets) {
    if (!opts.only.length && !detectMatch(p.detect)) continue;
    if (p.id === 'claude') installClaude(opts, results);
    else if (p.id === 'codex') installCodex(p, opts, results);
    else installViaSkills(p, opts, results);
  }

  // Claude is served by the plugin hook, so a skill-CLI leak into its scope is
  // redundant — prune it, but only once the plugin is actually in place (installed
  // this run or already present). If the plugin install failed, leave the leak: it
  // is the one /scrooge surface left, and removing it would strand Claude entirely.
  const claudePluginPresent =
    results.installed.includes('claude') ||
    results.updated.includes('claude');
  if (claudePluginPresent) pruneClaudeSkillLeak(opts, results);

  process.stdout.write(`\nDone. detected ${results.detected}, installed [${results.installed.join(', ')}]`);
  if (results.updated.length) process.stdout.write(`, updated [${results.updated.join(', ')}]`);
  if (results.failed.length) process.stdout.write(`, failed [${results.failed.map((f) => f[0]).join(', ')}]`);
  process.stdout.write('\n');
  // A failed host has to reach the caller. install.sh execs this under curl|bash,
  // where a silent 0 books a broken install as a good one. die() already uses 2
  // for argument errors, so 1 is the distinct "ran, some host failed" signal.
  // Unreached on --uninstall: that path returns above, and never fills `failed`.
  if (results.failed.length) process.exitCode = 1;
}

function printHelp() {
  process.stdout.write(`scrooge installer

Usage: node cli/install.js [flags]

Flags:
  --only <id>      install only the named agent (repeatable; allows soft agents)
  --tag,--ref <r>  pin the install to a git ref (e.g. vX.Y.Z); npx git-ref is the
                   guaranteed pin, marketplace/skills channels best-effort
  --list           list supported agents
  --uninstall,-u   remove scrooge from every agent (cannot combine with --only)
  --dry-run        print actions without running them
  --force          reinstall even if already present
  --config-dir P   override Claude config dir (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --version,-v     print the installed version and check for a newer release
  --help,-h        this help
`);
}

// Installed version from the packaged manifest (one dir up from cli/install.js).
function installedVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch (_) { return null; }
}

// On-demand version report: current + whether a newer release exists. The one
// blocking network call is fine here — the user asked for it explicitly (unlike
// the hooks, which must never fetch inline).
async function printVersion() {
  const cur = installedVersion();
  process.stdout.write(`scrooge ${cur ? 'v' + cur : '(unknown version)'}\n`);
  const latest = await fetchLatest(REPO);
  if (!latest || !cur) return;
  if (semverGt(latest, cur)) {
    process.stdout.write(`\nA newer release is available: v${latest}\n`);
    process.stdout.write(`Update: npx -y github:${REPO}\n`);
  } else {
    process.stdout.write(`You're on the latest release.\n`);
  }
}

// Run only when invoked as a CLI, not when imported by tests. Compare REAL
// paths: import.meta.url is symlink-resolved, so the npm `bin` symlink (and the
// curl|bash → npx shim) must be realpath'd too or main() would never fire.
let invokedAsCli = false;
try {
  invokedAsCli =
    !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch (_) {
  /* argv[1] not a real path → not a CLI invocation */
}
if (invokedAsCli) main();
