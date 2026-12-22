#!/usr/bin/env python3
"""Scrooge benchmark driver — subscription-CLI based.

Runs a fixed prompt corpus against several register "arms" (normal, scrooge,
caveman, or any rule file) via the Claude Code subscription CLI in headless
print mode, then parses the session JSONL to recover *actual* output token
counts written by the agent runtime (not tiktoken estimates).

No paid API key required — uses the user's subscription `claude` CLI.

Arm syntax (comma-separated to --arms):
  normal                       — no rule injection (baseline).
  normal#N                     — the same baseline run again (N >= 2), as its own arm: the
                                 control for how much two default answers differ.
  terse                        — generic "answer concisely" control arm.
  style:NAME                   — Claude Code output style NAME (e.g. style:Concise) via
                                 `--settings`; no rule text. Needs --system-prompt-mode append.
  scrooge:LANG/DIAL            — inject rules/LANG/DIAL.md (e.g. scrooge:ko/full).
  scrooge:LANG/DIAL+FLAG       — base rule + flag fragment(s), mirroring the hook's
                                 assembleRuleBody (e.g. scrooge:ko/full+lean). Stack
                                 with `+`: scrooge:en/full+lean+ctx.
  caveman:LEVEL                — inject caveman SKILL.md filtered to LEVEL (best-effort path search).
  file:PATH                    — inject the file at PATH verbatim.
  NAME=PATH                    — inject PATH, labelled NAME (e.g. caveman=~/.claude/.../caveman.md).

Output: one JSON object per (arm, prompt, run) appended to --output as JSONL.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Iterator, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
RULES_DIR = REPO_ROOT / "plugin" / "rules"
# Default bench cwd lives OUTSIDE the repo: an empty dir means no project
# CLAUDE.md leaks into context (see build_cmd docstring) and bench session
# JSONL stays out of the repo's interactive session list. Having no CLAUDE.md is
# also what lets an ancestor AGENTS.md in (agents_md_fallback_findings blocks that).
DEFAULT_BENCH_CWD = Path.home() / ".cache" / "scrooge-bench"


def claude_config_dir() -> Path:
    """Where Claude Code keeps config, state, and transcripts.

    Mirrors `claudeDir()` in hooks/scrooge-config.js: CLAUDE_CONFIG_DIR wins over
    ~/.claude. Every path in this module that reaches into the config dir must go
    through here — a hardcoded ~/.claude means that on a host with the override
    set, isolation moves nothing, verification finds nothing to block, and the
    user's own register hook injects into every arm while the row still says
    `isolation_verified: true`.

    A function rather than a module constant so a test can set the env var; a
    constant would be frozen at import time.
    """
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude"))

TERSE_CONTROL_SYSTEM = (
    "Answer concisely. Respond in the language the user writes in. Keep all "
    "technical substance and required reasoning."
)


# ---------------------------------------------------------------------------
# Arm rule-text resolution
# ---------------------------------------------------------------------------

# The model every new measurement runs on. This is the *policy*, expressed as a
# default rather than a note: leaving --model unset used to fall through to the
# CLI's configured model, which is how the published tables silently ended up on
# claude-opus-4-8 months after Claude Code moved to Opus 5. A doc line did not stop
# that; a default does.
#
# Pin to the newest Opus, which is also Claude Code's default — that is the model
# users actually run the register on. Do NOT point this at a non-default tier
# (claude-fable-5): different tier, different price, not what the product runs on.
# The CLI alias, not a versioned id: `claude-opus-5` stayed the default after Opus
# 5.5 shipped because nobody bumped it. The alias resolves to the newest Opus the
# CLI knows; every row records the model actually served. benchmarks/README.md
# documents the re-measurement policy and test_report_stats.py asserts they agree.
LATEST_OPUS = "opus"


def resolve_arm(spec: str) -> tuple[str, str]:
    """Return (label, rule_text) for an arm spec. Empty rule_text = baseline."""
    if spec == "normal":
        return "normal", ""
    if re.fullmatch(r"normal#([2-9]|[1-9]\d+)", spec):
        return spec, ""
    if spec == "terse":
        return "terse", TERSE_CONTROL_SYSTEM
    if spec.startswith("style:"):
        # A built-in output style rides on Claude Code's own system prompt, so it
        # carries no rule text: build_cmd passes the name through `--settings`.
        if not spec.split(":", 1)[1]:
            raise ValueError(f"style arm needs a style name, got {spec!r}")
        return spec, ""
    if "=" in spec:
        label, path = spec.split("=", 1)
        return label, _read_text(Path(path).expanduser())
    if spec.startswith("scrooge:"):
        rest = spec.split(":", 1)[1]
        # Optional `+flag` suffixes append register fragments, mirroring the hook's
        # assembleRuleBody (base rule + active flag fragments). e.g.
        # scrooge:ko/full+lean measures the lean code-output register against base.
        dial_spec, *flags = rest.split("+")
        if "/" not in dial_spec:
            raise ValueError(f"scrooge arm needs LANG/DIAL, got {spec!r}")
        lang, dial = dial_spec.split("/", 1)
        text = _read_text(RULES_DIR / lang / f"{dial}.md")
        for flag in flags:
            text += "\n\n" + _read_text(RULES_DIR / lang / "fragments" / f"{flag}.md")
        return spec, text
    if spec.startswith("caveman:"):
        level = spec.split(":", 1)[1]
        path = _find_caveman_rule(level)
        if path is None:
            raise FileNotFoundError(
                f"caveman rule for level {level!r} not found in known install paths"
            )
        return spec, _read_text(path)
    if spec.startswith("file:"):
        return spec, _read_text(Path(spec.split(":", 1)[1]).expanduser())
    raise ValueError(f"unknown arm spec: {spec!r}")


def _read_text(path: Path) -> str:
    if not path.exists():
        raise FileNotFoundError(f"rule file not found: {path}")
    return path.read_text(encoding="utf-8")


def _find_caveman_rule(level: str) -> Optional[Path]:
    """Best-effort: search known caveman install paths for a rule at LEVEL.

    Tries: ~/.claude/skills/caveman/SKILL.md and the standard plugin marketplace
    layout. Returns the matched path, or None.
    """
    candidates = [
        claude_config_dir() / "skills" / "caveman" / "SKILL.md",
        *Path(claude_config_dir() / "plugins").glob(
            "marketplaces/*/plugins/caveman/skills/caveman/SKILL.md"
        ),
    ]
    for c in candidates:
        if c.exists():
            return c
    return None


# ---------------------------------------------------------------------------
# Prompt corpus
# ---------------------------------------------------------------------------

def load_prompts(path: Path) -> list[str]:
    """Read prompts; one per non-comment, non-blank line. Expands literal \\n."""
    out: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.rstrip()
        if not line or line.lstrip().startswith("#"):
            continue
        # Expand escaped newlines so multi-line code prompts stay one-per-line in file.
        out.append(line.replace("\\n", "\n"))
    return out


def load_success_keys(path: Path) -> set[tuple[str, int, int]]:
    """Return successful (arm, prompt_id, run) keys already present in output."""
    if not path.exists():
        return set()
    keys: set[tuple[str, int, int]] = set()
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("error"):
                continue
            if not isinstance(obj.get("output_tokens"), int):
                continue
            arm = obj.get("arm")
            pid = obj.get("prompt_id")
            run = obj.get("run")
            if isinstance(arm, str) and isinstance(pid, int) and isinstance(run, int):
                keys.add((arm, pid, run))
    return keys


# ---------------------------------------------------------------------------
# Claude CLI invocation
# ---------------------------------------------------------------------------

@dataclass
class RunResult:
    arm: str
    prompt_id: int
    run: int
    output_tokens: Optional[int]
    cache_read_tokens: Optional[int]
    model: Optional[str]
    # Wall clock for the whole call INCLUDING any failed attempts and their
    # backoff, not the successful attempt alone.
    elapsed_s: float
    session_file: Optional[str]
    output_chars: Optional[int] = None
    output_text: Optional[str] = None
    error: Optional[str] = None
    provider: str = "claude"
    tool_use_output_tokens: Optional[int] = None
    total_output_tokens: Optional[int] = None
    raw_output_tokens: Optional[int] = None
    turns: Optional[int] = None
    isolation_verified: Optional[bool] = None
    contaminated: bool = False
    # Transport-failure cause as the CLI reported it (plain stdout/stderr under
    # the default text format, or the unwrapped `result` of a result envelope).
    # `error` stays the human line; this is the reason on its own.
    failure_reason: Optional[str] = None


NORMAL_BASELINE_SYSTEM = (
    "You are a helpful technical assistant. Respond in the language the user "
    "writes in. Provide complete, accurate technical answers."
)

# `--system-prompt` replaces the system prompt but not the memory channel:
# `~/.claude/CLAUDE.md` and `~/.claude/rules/*` still reach every arm and the judge
# (observed 2026-10-07: a host "respond in Korean" turned 30/30 EN answers Korean).
# Dropping the user setting source drops them as *user* memory, the host plugin and
# its hooks with it, without touching any file under ~/.claude. It does not stop the
# *project* walk from the cwd upward, so a cwd under $HOME still loads
# `~/.claude/CLAUDE.md` as an ancestor's `.claude/CLAUDE.md` — `memory_ancestor_findings`
# is the half that closes that path.
MEMORY_ISOLATION_ARGS = ["--setting-sources", "project"]


def memory_ancestor_findings(cwd: Path) -> list[str]:
    """Memory files Claude Code loads as project instructions from `cwd` or an ancestor."""
    cwd = cwd.resolve()
    return [str(d / n) for d in [cwd, *cwd.parents]
            for n in ("CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", ".claude/rules")
            if (d / n).exists()]


def build_cmd(rule_text: str, prompt: str, model: Optional[str] = None,
              disallow_tools: bool = False,
              system_prompt_mode: str = "replace",
              session_id: Optional[str] = None,
              isolate_memory: bool = False,
              output_style: Optional[str] = None) -> list[str]:
    """Build the `claude --print` argv.

    - `--system-prompt RULE`: REPLACE the default system prompt entirely so the
      register rule is the only system-level instruction. Otherwise the host's
      default Claude Code system prompt (~thousands of tokens of tool / style
      preamble) would dominate every arm equally, but also encourage verbose
      responses regardless of register. The neutral baseline still uses
      `--system-prompt` with a minimal "helpful assistant" instruction so all
      arms differ only in their register text.
    - `--`: separator so prompts beginning with `-` or `--` (e.g. caveman's
      YAML frontmatter `---`) are not mis-parsed as options.

    `disallow_tools` denies the file-mutating tools (`Write`/`Edit`/
    `NotebookEdit`/`Bash`). This matters for **document-generation** corpora: with
    tools available the model may write the doc to a file (tool_use) and emit only
    a one-line "wrote X.md" summary as prose, which collapses the prose-only token
    count and makes the arm look artificially compressed. Denying file tools forces
    every arm to emit the document inline, so the prose-only headline measures the
    register, not a tool-use decision. Leave off for conversational corpora.

    `output_style` selects a Claude Code output style (`style:NAME` arm) through
    `--settings`. A style is layered onto Claude Code's own system prompt, so it
    is only meaningful in `append` mode — `main` refuses the arm otherwise.

    `--bare` is NOT used: it disables OAuth/keychain auth and requires
    ANTHROPIC_API_KEY, which contradicts the subscription-only design.

    Per-machine sources of register pollution (host CLAUDE.md, caveman state
    file `.caveman-active`) still leak through. Callers should arrange
    isolation before invoking — see `caveman_isolation` context manager
    elsewhere in this module.
    """
    system = rule_text if rule_text else NORMAL_BASELINE_SYSTEM
    if system_prompt_mode == "append":
        # Agentic mode. `--system-prompt` REPLACES Claude Code's system prompt,
        # which strips the tool-use scaffolding an agentic run needs — the model
        # is left without the instructions that make it act on a repo. `--append`
        # keeps that scaffolding and adds the register on top, which is also what
        # a real `/scrooge` session looks like.
        #
        # It is NOT the isolation the conversational corpus uses, and the two are
        # not comparable: the host prompt is present in every arm here, so this
        # measures the register's marginal effect on top of it rather than the
        # register alone. Kept behind a flag, defaulting to `replace`, so no
        # published number moves.
        cmd = ["claude", "--print"]
        if rule_text:
            cmd += ["--append-system-prompt", rule_text]
    else:
        cmd = ["claude", "--print", "--system-prompt", system]
    if model:
        cmd += ["--model", model]
    if output_style:
        cmd += ["--settings", json.dumps({"outputStyle": output_style})]
    if disallow_tools:
        cmd += ["--disallowedTools", "Write", "Edit", "NotebookEdit", "Bash"]
    if session_id:
        cmd += ["--session-id", session_id]
    if isolate_memory:
        cmd += MEMORY_ISOLATION_ARGS
    cmd += ["--", prompt]
    return cmd


def cwd_session_dir(cwd: Path) -> Path:
    """Compute the Claude projects subdir for the given cwd.

    Claude Code slugifies the cwd by replacing each non-alphanumeric character
    with `-` — one dash per character, with NO run-collapsing: a cwd ending
    `.../n6/_5c0` becomes `...-n6--5c0` (double dash from the `/` then `_`). The
    prior regex collapsed runs (`[^A-Za-z0-9]+` plus `-+`→`-`), so any cwd with
    consecutive separators — e.g. a macOS `/var/folders/<a>/_<hash>/T/tmp.X` temp
    dir, exactly the empty `--cwd` this benchmark wants — hashed to the wrong
    subdir and session discovery failed with "no new session file found". Match
    Claude's char-by-char rule exactly. For paths without consecutive separators
    (e.g. the repo root) the result is unchanged.
    """
    slug = re.sub(r"[^A-Za-z0-9]", "-", str(cwd))
    return claude_config_dir() / "projects" / slug


@dataclass
class TokenSummary:
    prose_output_tokens: int
    tool_use_output_tokens: int
    total_output_tokens: int
    raw_output_tokens: int
    cache_read_tokens: int
    turns: int
    model: Optional[str]
    has_usage: bool


def parse_assistant_tokens(session_path: Path) -> TokenSummary:
    """Token summary for one session JSONL, aligned with the Task 1 stats
    methodology (`lib/session-log.js` `parseClaudeSession`).

    Claude writes one JSONL line per *content block* of a response, repeating the
    same `message.id` and `usage` on each line. Naively summing every line
    double-counts usage (measured ~2.89x on agentic sessions). So dedup by
    `message.id` (fallback `requestId` -> line index) and count each id's usage
    once (last-wins for repeats). A response is bucketed as tool_use when ANY of
    its content blocks is tool_use, decided only after scanning every line for
    that id. The benchmark headline (`output_tokens`) is the prose-only bucket,
    matching how `scrooge-stats` applies its savings ratio to prose alone.

    `raw_output_tokens` keeps the pre-dedup naive sum so a regression back to
    double-counting is visible in the data.
    """
    by_id: dict = {}
    raw_sum = 0
    model = None
    line_index = -1
    try:
        text = session_path.read_text(encoding="utf-8")
    except OSError:
        return TokenSummary(0, 0, 0, 0, 0, 0, None, False)

    for line in text.split("\n"):
        line_index += 1
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("type") != "assistant":
            continue
        msg = entry.get("message") or {}
        mid = msg.get("id") or entry.get("requestId") or f"__line_{line_index}"
        rec = by_id.get(mid)
        if rec is None:
            rec = {"output": 0, "cache": 0, "has_usage": False, "tool_use": False}
            by_id[mid] = rec
        usage = msg.get("usage") or {}
        ot = usage.get("output_tokens")
        if isinstance(ot, int):
            rec["output"] = ot  # last-wins; idempotent for repeated same-id lines
            rec["cache"] = usage.get("cache_read_input_tokens") or 0
            rec["has_usage"] = True
            raw_sum += ot
        content = msg.get("content")
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_use":
                    rec["tool_use"] = True
                    break
        if model is None and msg.get("model"):
            model = msg.get("model")

    prose = tool_use = cache = turns = 0
    for rec in by_id.values():
        if not rec["has_usage"]:
            continue
        cache += rec["cache"]
        turns += 1
        if rec["tool_use"]:
            tool_use += rec["output"]
        else:
            prose += rec["output"]
    return TokenSummary(
        prose_output_tokens=prose,
        tool_use_output_tokens=tool_use,
        total_output_tokens=prose + tool_use,
        raw_output_tokens=raw_sum,
        cache_read_tokens=cache,
        turns=turns,
        model=model,
        has_usage=turns > 0,
    )


CAVEMAN_FINGERPRINT = re.compile(r"caveman", re.IGNORECASE)
# scrooge's hook reminder/injection/countermand strings (hooks/scrooge-activate.js
# buildReminder / buildFullInjection / buildCountermand). Their presence in a
# transcript means the scrooge UPS/SessionStart hook fired — which, post-isolation,
# it must not. A benchmark answer never emits these literals.
SCROOGE_HOOK_FINGERPRINT = re.compile(r"SCROOGE\s+(활성|active|MODE ACTIVE|OFF)", re.IGNORECASE)
_NOISE_KEYS = ("cwd", "gitBranch")


def _strip_own_system(obj: dict, own_system: Optional[str]) -> None:
    """Subtract the harness's OWN injected system prompt from a transcript line.

    The transcript records what `--system-prompt` passed, verbatim — first seen at
    `attachment.systemPrompt[*]` (measured: the zh register lands there at 4104
    chars, the file minus its trailing newline). A register file may legitimately
    NAME a competing register to contrast with it — `rules/zh/full.md` says
    "caveman 走文言方向,scrooge zh 不走" — so scanning that field makes the arm's
    own rule text trip `CAVEMAN_FINGERPRINT` and excludes every row of that arm.
    Measured 2026-09-16: 11/11 `scrooge:zh/full` rows excluded, leaving zero pairs.
    Do NOT read that as "broken since the detector landed" — the detector (e6e217b,
    2026-06-17), the zh rule's caveman sentence (c005b42, 2026-07-01) and the
    `--system-prompt` channel (be5163a, 2026-05-28) all predate the 2026-08-06 zh run,
    and `benchmarks/published/results-zh-report-opus5.jsonl` records that run as 22 rows
    with `contaminated` false throughout. What changed is the transcript format: the
    injected prompt is now recorded verbatim at `attachment.systemPrompt`. The window
    opens after 2026-08-06; its start is not established.

    Claude Code 2.1.300 records the outgoing request too: an `api-request-shape`
    line carries the injected prompt again at `shape.system[*].text` (followed by
    CLI-appended text in the same block), and `prompt_snapshot` attachments repeat
    `attachment.systemPrompt`. Measured 2026-10-15: a `scrooge:zh/full` row
    excluded with only the `systemPrompt` path stripped. So the subtraction walks
    every string in the line instead of naming fields — the next request-record
    shape is covered without another field list.

    This is the same self-trigger `_NOISE_KEYS` already guards against, one channel
    over: there it was cwd/gitBranch carrying a register name, here it is the rule
    body we injected ourselves. Only the injected text is removed, not the whole
    string — anything else sharing that string is still scanned, so an
    `--append-system-prompt` arm keeps its host-prompt surface under the net.
    """
    if not own_system:
        return
    needle = own_system.strip()
    if not needle:
        return

    def sub(v):
        if isinstance(v, str):
            return v.replace(needle, "")
        if isinstance(v, dict):
            return {k: sub(x) for k, x in v.items()}
        if isinstance(v, list):
            return [sub(x) for x in v]
        return v

    for k, v in obj.items():
        obj[k] = sub(v)


def _injection_scan_text(session_path: Path,
                         own_system: Optional[str] = None) -> Optional[str]:
    """Concatenate a session JSONL's register-injection surface (attachment/hook/
    message content), with the noisy top-level `cwd`/`gitBranch` metadata removed
    and the harness's own injected system prompt subtracted (`_strip_own_system`).
    Claude stamps cwd+gitBranch on most lines, so scanning the raw text would let a
    benchmark run from a path or branch containing a register name self-trigger
    contamination. Returns None if unreadable."""
    try:
        raw = session_path.read_text(encoding="utf-8")
    except OSError:
        return None
    chunks = []
    for line in raw.split("\n"):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue  # skip unparseable lines rather than scan raw metadata
        if isinstance(obj, dict):
            for k in _NOISE_KEYS:
                obj.pop(k, None)
            _strip_own_system(obj, own_system)
        chunks.append(json.dumps(obj, ensure_ascii=False))
    return "\n".join(chunks)


def detect_contamination(session_path: Path, arm: str,
                         own_system: Optional[str] = None) -> Optional[str]:
    """Return a contamination marker if a register hook leaked into this arm's
    session, else None. The authoritative per-row backstop behind host_isolation.

    Two register hooks can inject a compression directive into a child
    `claude --print` through the hook channel (it lands in the transcript as a
    hook_additional_context attachment, which this scan sees):
      - scrooge — the user's own UPS/SessionStart hook ("SCROOGE 활성 …"). After
        isolation moves `.scrooge-active` aside it must inject nothing, so its
        reminder appearing in ANY arm (including the scrooge arm, whose register
        must come only from --system-prompt) means isolation failed. This is the
        contaminant that corrupted the first opus-4-8 run (compressed every
        baseline; cross-lingually broke EN).
      - caveman — the historical 34/97 leak; flagged in any NON-caveman arm (a
        caveman arm legitimately carries the word).
    A flagged row is excluded (output_tokens=None) and retried under --resume.
    The scan ignores cwd/gitBranch metadata and the harness's own injected system
    prompt (see `_injection_scan_text` / `_strip_own_system`); pass `own_system` so a
    register that names a competing register cannot self-trigger.
    """
    text = _injection_scan_text(session_path, own_system)
    if text is None:
        return None
    if SCROOGE_HOOK_FINGERPRINT.search(text):
        return "scrooge register-hook injection in session transcript"
    if "caveman" not in arm.lower() and CAVEMAN_FINGERPRINT.search(text):
        return "caveman fingerprint in session transcript"
    return None


def recorded_output_style(session_path: Path) -> Optional[str]:
    """Name of the output style the transcript records as active, else None.

    The CLI logs a non-default style as an `output_style_instructions` attachment
    (measured on 2.1.300; the default style logs none). Every row is checked
    against its arm: a `--settings` outputStyle the CLI ignored leaves a `normal`
    run under a `style:` label, and a host `outputStyle` setting reaching a
    non-style arm turns it into a style run.
    """
    try:
        lines = session_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    for line in lines:
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        att = obj.get("attachment") if isinstance(obj, dict) else None
        if isinstance(att, dict) and att.get("type") == "output_style_instructions":
            return (att.get("style") or {}).get("name")
    return None


# Transport-failure retry. One measured run lost 21 of 30 calls to a 529 burst:
# the CLI writes a well-formed JSON envelope on stdout (`is_error: true`,
# `result: "API Error: 529 Overloaded..."`) AND exits non-zero, so reading stderr
# first left the cause in the JSONL as a bare `exit=1`. Bounded on both axes —
# subscription quota is the scarce resource, and a retry storm burns it. This is a
# per-call layer, one level below `agentic-run.sh --resume`, which re-runs whole
# missing pairs after the fact.
RETRY_ATTEMPTS = 3  # total attempts per call, i.e. two retries
RETRY_BASE_DELAY_S = 2.0  # 2s then 4s, plus jitter
RETRY_JITTER = 0.25  # +-25%: --workers>1 threads fail on the same burst, and an
                     # exact backoff would send them all back at the same instant


def retry_delay(attempt: int) -> float:
    """Exponential backoff with jitter. `attempt` is 1-based.

    No cap: RETRY_ATTEMPTS bounds the sequence at 2s then 4s, so a ceiling would
    guard a state this module cannot reach. Raising RETRY_ATTEMPTS is what would
    need one.
    """
    base = RETRY_BASE_DELAY_S * 2 ** (attempt - 1)
    return base * (1 + random.uniform(-RETRY_JITTER, RETRY_JITTER))


def extract_failure_reason(stdout: Optional[str], stderr: Optional[str]) -> Optional[str]:
    """Recover the cause of a failed call from whatever the CLI actually wrote.

    `build_cmd` does not pass `--output-format`, so `claude --print` writes plain
    text and an API failure lands on stdout or stderr as a bare line. The JSON
    branch is still first because the CLI wraps some failures in its result
    envelope (`is_error: true`, `result: "API Error: 529 Overloaded..."`), where
    the cause is in `result` and everything else is noise. Returns None only when
    both streams are empty — a crash with nothing to report.
    """
    for stream in (stdout, stderr):
        if not stream or not stream.strip():
            continue
        try:
            payload = json.loads(stream)
        except ValueError:
            return stream.strip()
        if isinstance(payload, dict):
            reason = payload.get("result")
            if isinstance(reason, str) and reason.strip():
                return reason.strip()
        return stream.strip()
    return None


def is_retryable(error: Optional[str]) -> bool:
    """Whether a failed call is worth another attempt.

    Same shape as `is_session_limit` below — error string in, verdict out, no I/O
    — so both are unit-testable. Retries transient server/transport states
    (429 / 5xx incl. 529, timeout) and nothing else: a 401 never recovers on its
    own, a malformed prompt is a 400 forever, and a subscription quota limit does
    not clear inside a backoff window. Retrying any of those only burns quota.

    `is_session_limit` wins on overlap: a 429 that names a session/usage/rate
    limit is quota exhaustion wearing an HTTP code, and the run stops early for it.
    """
    if not error:
        return False
    if is_session_limit(error):
        return False
    lowered = error.lower()
    if "timeout" in lowered:
        return True
    # Anchored on the code's own context word: `error` carries up to 400 chars of
    # raw CLI output, where a bare 3-digit match would also hit a stack-trace line
    # number or an id and spend two extra calls on a permanent failure.
    return bool(re.search(r"(?:error|status|code|http)[^a-z0-9]{0,8}(?:429|5\d\d)\b", lowered))


def no_timeout_retry(error: Optional[str]) -> bool:
    """`is_retryable` minus the timeout case, for a cwd the call mutates."""
    return is_retryable(error) and "timeout" not in (error or "").lower()


def call_with_retry(make_cmd, cwd: Path, timeout: int, label: str = "",
                    retryable=None):
    """Run the CLI under the bounded retry policy above.

    Returns `(completed_process | None, error, reason)`; on success the error and
    reason are None. `make_cmd(attempt)` builds the argv per attempt rather than
    once, so a caller whose first attempt allocates something (a session id) can
    retry with a fresh one instead of colliding with what it just used.

    Every runner in this directory goes through here. Copying the loop instead
    would let one copy drift: the attempt bound, the both-streams retry verdict,
    and the backoff are the parts that decide whether a 529 burst costs a row or
    the whole run.

    `retryable` overrides the default verdict for a caller whose retry is not
    always safe. A stateless single-shot call can retry anything transient; a call
    that mutates a live session cannot retry a TIMEOUT, because a timeout says the
    local process died, not that the remote turn was never applied.
    """
    decide = retryable or is_retryable
    proc = error = reason = signal = None
    for attempt in range(1, RETRY_ATTEMPTS + 1):
        cmd = make_cmd(attempt)
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True,
                                  timeout=timeout, cwd=cwd)
        except subprocess.TimeoutExpired:
            proc, error, reason, signal = None, "timeout", None, "timeout"
        else:
            if proc.returncode == 0:
                return proc, None, None
            reason = extract_failure_reason(proc.stdout, proc.stderr)
            error = f"claude exit {proc.returncode}: {(reason or '')[:400]}"
            # The retry verdict reads BOTH streams, not just the one the reason
            # came from: a 529 on stderr behind an unrelated line on stdout would
            # otherwise classify as permanent and lose the row the retry exists
            # to save.
            signal = f"{error}\n{proc.stdout or ''}\n{proc.stderr or ''}"
        if attempt == RETRY_ATTEMPTS or not decide(signal):
            break
        delay = retry_delay(attempt)
        print(f"  [retry {attempt}/{RETRY_ATTEMPTS - 1}] {label}: {error[:120]} "
              f"- waiting {delay:.0f}s", file=sys.stderr)
        time.sleep(delay)
    return None, error, reason


def run_one(arm: str, rule_text: str, prompt: str, prompt_id: int, run: int,
            cwd: Path, dry_run: bool, timeout: int, model: Optional[str] = None,
            isolation_verified: Optional[bool] = None,
            disallow_tools: bool = False,
            system_prompt_mode: str = "replace",
            retryable=None, isolate_memory: bool = False) -> RunResult:
    session_dir = cwd_session_dir(cwd)
    start = time.monotonic()

    if dry_run:
        # Synthesize a fake response so the pipeline can be smoke-tested without
        # burning quota. Token counts vary by arm + prompt to exercise the
        # report stats meaningfully.
        base = 200 + len(prompt) // 3 + (prompt_id * 7 % 80)
        ratio = 1.0
        if "full" in arm:
            ratio = 0.55 + (prompt_id * 13 % 15) / 100.0
        elif "lite" in arm:
            ratio = 0.75 + (prompt_id * 11 % 12) / 100.0
        if "+lean" in arm:
            ratio *= 0.85  # lean trims code output further (smoke-test illustration)
        fake_tokens = max(40, int(base * ratio))
        fake_text = f"[dry-run] {arm} prompt={prompt_id} run={run}"
        return RunResult(arm=arm, prompt_id=prompt_id, run=run,
                         output_tokens=fake_tokens, cache_read_tokens=0,
                         model="dry-run", elapsed_s=time.monotonic() - start,
                         session_file=None, output_chars=len(fake_text),
                         output_text=fake_text, tool_use_output_tokens=0,
                         total_output_tokens=fake_tokens, raw_output_tokens=fake_tokens,
                         turns=1, isolation_verified=isolation_verified)

    # A fresh session id per attempt. A child launched from inside a Claude Code
    # session can otherwise inherit the parent's id and append every call in this
    # cwd to one transcript — tokens then accumulate across calls and the recorded
    # model is the first call's.
    session_ids: list[str] = []
    output_style = arm.split(":", 1)[1] if arm.startswith("style:") else None

    def make_cmd(_attempt):
        session_ids.append(str(uuid.uuid4()))
        return build_cmd(rule_text, prompt, model, disallow_tools, system_prompt_mode,
                         session_id=session_ids[-1], isolate_memory=isolate_memory,
                         output_style=output_style)

    r, error, reason = call_with_retry(
        make_cmd, cwd, timeout,
        label=f"arm={arm} prompt={prompt_id} run={run}", retryable=retryable)

    elapsed = time.monotonic() - start
    if error:
        return RunResult(arm=arm, prompt_id=prompt_id, run=run, output_tokens=None,
                         cache_read_tokens=None, model=None, elapsed_s=elapsed,
                         session_file=None,
                         error=error, failure_reason=reason[:400] if reason else None)

    # Find the session JSONL written by this invocation.
    session_path = None
    expected = session_dir / f"{session_ids[-1]}.jsonl"
    for _ in range(20):  # short retry — disk flush
        if expected.exists():
            session_path = expected
            break
        time.sleep(0.1)

    if session_path is None:
        return RunResult(arm=arm, prompt_id=prompt_id, run=run, output_tokens=None,
                         cache_read_tokens=None, model=None, elapsed_s=elapsed,
                         session_file=None,
                         error="no new session file found for benchmark cwd")

    summary = parse_assistant_tokens(session_path)
    output_text = r.stdout.strip()
    # The baseline arm sends NORMAL_BASELINE_SYSTEM, not an empty prompt — mirror
    # `build_cmd`'s fallback so every arm subtracts what it actually injected.
    contamination = detect_contamination(session_path, arm,
                                         rule_text or NORMAL_BASELINE_SYSTEM)
    if contamination:
        # Exclude (output_tokens=None) so the row is not scored and `--resume`
        # retries it once the activation channel is removed.
        return RunResult(arm=arm, prompt_id=prompt_id, run=run, output_tokens=None,
                         cache_read_tokens=summary.cache_read_tokens, model=summary.model,
                         elapsed_s=elapsed, session_file=session_path.name,
                         output_chars=len(output_text), output_text=output_text,
                         isolation_verified=isolation_verified, contaminated=True,
                         error=f"contamination: {contamination}")
    recorded_style = recorded_output_style(session_path)
    if recorded_style != output_style:
        # Same exclusion as contamination: the row ran under another arm's treatment.
        return RunResult(arm=arm, prompt_id=prompt_id, run=run, output_tokens=None,
                         cache_read_tokens=summary.cache_read_tokens, model=summary.model,
                         elapsed_s=elapsed, session_file=session_path.name,
                         output_chars=len(output_text), output_text=output_text,
                         isolation_verified=isolation_verified,
                         error=f"output style mismatch: arm expects {output_style or 'none'}, "
                               f"transcript records {recorded_style or 'none'}")
    headline = summary.prose_output_tokens if summary.has_usage else None
    return RunResult(arm=arm, prompt_id=prompt_id, run=run, output_tokens=headline,
                     cache_read_tokens=summary.cache_read_tokens, model=summary.model,
                     elapsed_s=elapsed, session_file=session_path.name,
                     output_chars=len(output_text), output_text=output_text,
                     tool_use_output_tokens=summary.tool_use_output_tokens,
                     total_output_tokens=summary.total_output_tokens,
                     raw_output_tokens=summary.raw_output_tokens,
                     turns=summary.turns, isolation_verified=isolation_verified)


def is_session_limit(error: Optional[str]) -> bool:
    if not error:
        return False
    lowered = error.lower()
    return "session limit" in lowered or "usage limit" in lowered or "rate limit" in lowered


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def iter_jobs(arms: list[tuple[str, str]], prompts: list[str], runs: int,
              order: str) -> Iterator[tuple]:
    """Yield benchmark jobs.

    prompt-major is the fair default for quota-limited subscription runs: each
    prompt cycles through all arms before moving on, so a mid-run quota limit
    does not spend the whole budget on the baseline first.
    """
    if order == "arm-major":
        for arm_label, rule_text in arms:
            for pid, prompt in enumerate(prompts):
                for run in range(runs):
                    yield arm_label, rule_text, prompt, pid, run
        return

    for pid, prompt in enumerate(prompts):
        for run in range(runs):
            for arm_label, rule_text in arms:
                yield arm_label, rule_text, prompt, pid, run


def isolation_lock_dir() -> Path:
    """The cross-process isolation lock, inside the user's own config dir.

    The lock must stay a FIXED path — mutual exclusion is its whole point, and a
    per-run temp name would never collide. But a fixed name under a world-writable
    /tmp is one any local user can pre-create, wedging every future run at exit 2.
    The config dir is already the thing isolation reaches into and is 0700 on a
    normal install, so it gives fixedness without the shared-namespace exposure.

    A function rather than a module constant for the same reason as
    claude_config_dir(): a constant freezes at import time and would miss the
    CLAUDE_CONFIG_DIR override.
    """
    return claude_config_dir() / ".scrooge-bench-isolation.lock.d"


def _neutralize_ultracode(settings: Path, backup_dir: Path) -> Optional[tuple[Path, Path]]:
    """Turn `ultracode` off in the host settings.json for the duration of a run.

    This is isolation, not a preference. `ultracode: true` tells EVERY session —
    including a `claude --print` child — to author a multi-agent workflow for any
    substantive task. The child announces the delegation, tries to spawn subagents,
    and dies mid-response in --print mode ("API Error: Connection closed"). It hits
    the `normal` baseline hardest, because the compressed arms' register suppresses
    delegation: measured on the 2026-08-06 re-measure, normal completed 8/19 with it
    on and 19/19 with it off, while the scrooge arm was ~unaffected. Leaving it on
    therefore does not add noise — it silently selects for the baseline answers that
    happened NOT to delegate, and inflates the baseline of the ones that partially
    did (KO p0: 7446 tokens with it on, 4157 with it off).

    Only this one key is rewritten. `--isolate-settings` moves the whole file, which
    also drops `enabledPlugins` and risks re-enabling marketplace plugins into every
    arm — see host_isolation's docstring.
    """
    if not settings.exists():
        return None
    try:
        data = json.loads(settings.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not data.get("ultracode"):
        return None
    backup = backup_dir / "settings-ultracode.json.bak"
    if backup.exists():
        raise RuntimeError(
            f"refusing to clobber existing backup {backup}; resolve manually "
            f"before re-running"
        )
    shutil.copy2(str(settings), str(backup))
    data["ultracode"] = False
    settings.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                        encoding="utf-8")
    print(f"[isolation] ultracode disabled in {settings} for this run "
          f"(backup {backup})", file=sys.stderr)
    return (settings, backup)


def _restore_ultracode(live: Path, backup: Path) -> None:
    """Undo `_neutralize_ultracode` without clobbering edits made during the run.

    A long run overlaps other sessions, and any of them may write settings.json
    (a plugin toggle, a model switch, a permission). When the live file is still
    exactly what neutralization left, the backup goes back byte-for-byte; when it
    changed, only the `ultracode` key is restored into the current content. An
    unreadable live file falls back to the backup, which is the only safe copy.
    """
    try:
        original = json.loads(backup.read_text(encoding="utf-8"))
        current = json.loads(live.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        shutil.move(str(backup), str(live))
        return
    if current == {**original, "ultracode": False}:
        shutil.move(str(backup), str(live))
        return
    current["ultracode"] = original.get("ultracode")
    live.write_text(json.dumps(current, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    backup.unlink()


def check_register_clean(cwd: Path, allow_contaminated: bool = False,
                         per_row_backstop: bool = True,
                         instruction_cwds: tuple[Path, ...] = ()) -> Optional[bool]:
    """Preflight for a measured run: report findings, abort on a blocking one.

    Returns the `isolation_verified` value to record on each row, or None when the
    caller must abort (blocking findings without `--allow-contaminated`).

    Every runner in this directory needs this, not just `run.py` — the user's own
    scrooge hook injects its register into EVERY child `claude --print` while a
    state file is present, which silently compresses the `normal` arm and, for a
    persistence run, re-injects the very register whose survival is the question.
    Call it inside a `host_isolation(...)` block, which is what moves those state
    files aside; this then confirms the move worked.

    `per_row_backstop=False` for a caller that does NOT run `detect_contamination`
    per row (`persistence-run.py` drives its own turns). The message must not
    promise a row-level exclusion the caller cannot perform — a user who reads it
    and passes `--allow-contaminated` would keep every leaked row.
    """
    findings = verify_register_clean(cwd, instruction_cwds)
    blocking = [m for sev, m in findings if sev == "blocking"]
    advisory = [m for sev, m in findings if sev == "advisory"]
    agents = [m for m in blocking if m.startswith(AGENTS_MD_FINDING)]
    for m in advisory:
        print(f"[verify] advisory: {m}", file=sys.stderr)
    if blocking:
        print("error: register not clean — clean-run precondition failed:", file=sys.stderr)
        for m in blocking:
            print(f"  - {m}", file=sys.stderr)
        if not allow_contaminated:
            if len(agents) < len(blocking):
                tail = ("The per-session check still excludes any row that leaked."
                        if per_row_backstop else
                        "This caller has NO per-row contamination backstop, so every row "
                        "would keep the leak.")
                print("Aborting. Isolation should have moved register state files aside; "
                      "a remaining .scrooge-active/.caveman-active means the move failed "
                      "(check the isolation lock) or you passed --no-isolate-host. Re-run "
                      f"with isolation, or pass --allow-contaminated. {tail}", file=sys.stderr)
            if agents:
                print(AGENTS_MD_ABORT, file=sys.stderr)
            return None
        print("--allow-contaminated set; continuing despite blocking findings.", file=sys.stderr)
        if agents:
            print("  No per-row check detects an AGENTS.md: every row keeps it.", file=sys.stderr)
        return False
    msg = "[verify] register clean — 0 active hook channels (scrooge + caveman)."
    if advisory:
        msg += (f" ({len(advisory)} advisory install(s) noted above; "
                + ("per-session check guards each row.)" if per_row_backstop
                   else "this caller has no per-row backstop.)"))
    print(msg, file=sys.stderr)
    return True


@contextlib.contextmanager
def host_isolation(enabled: bool, isolate_settings: bool = False):
    """Neutralize host register hooks for the benchmark by moving their *state
    files* aside (`~/.claude/.scrooge/{global,default,sessions/*}`, the legacy
    root-level `.scrooge-active*` dotfiles, and `~/.claude/.caveman-active`).

    Why state files, not settings.json: a register plugin's hook (scrooge's
    UserPromptSubmit/SessionStart, caveman's) injects its directive into EVERY
    child `claude --print` — including "normal" — only when its activation-state
    file is present. `hooks/scrooge-activate.js` injects nothing when
    `.scrooge-active` is absent (`if (state) emit(...)`), so removing the state
    file silences the hook without touching `settings.json`. This is critical:
    moving `settings.json` would also (a) drop the parent session's unrelated
    hooks and (b) — if the CLI default-enables marketplace plugins when
    `settings.json` is absent — risk RE-ENABLING a plugin into every arm. State-
    file removal avoids both. Without this, the user's own scrooge hook silently
    compresses the "neutral" baseline and (cross-lingually) corrupts the EN run.

    `isolate_settings=True` (opt-in, `--isolate-settings`) additionally moves
    `settings.json` for the rare case where a register hook is wired directly in
    `settings.json` rather than gated by a state file. Off by default.

    Concurrency safety: an atomic mkdir-based lock (`isolation_lock_dir()`)
    serializes host isolation across processes — a second invocation fails fast
    with exit code 2 instead of clobbering the first process's backups. Backups go
    into a per-run 0700 `mkdtemp()` directory whose path is recorded in the lock
    dir as `backup.dir`, next to the holder's `holder.pid`, so a stale lock dir can
    be diagnosed and a hard-killed run's backups can still be found.

    Restoration is best-effort: if a parent-session hook re-creates a moved file
    mid-benchmark, we discard our stale backup instead of clobbering.
    """
    if not enabled:
        yield
        return

    lock_dir = isolation_lock_dir()
    # A fresh host may not have the config dir yet, and the lock's atomicity
    # depends on mkdir(parents=False) — so the parent has to exist first. 0700
    # because the docstring below rests on it; an existing dir keeps its own mode.
    lock_dir.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        lock_dir.mkdir(parents=False, exist_ok=False)
    except FileExistsError:
        print(f"error: another benchmark run is isolating the host "
              f"(lock dir {lock_dir} exists). Wait for it to "
              f"finish, or — if no run is active — remove the lock dir "
              f"manually after checking its `holder.pid` file.",
              file=sys.stderr)
        sys.exit(2)

    pid = os.getpid()
    try:
        (lock_dir / "holder.pid").write_text(f"{pid}\n", encoding="utf-8")
    except OSError:
        pass

    backup_dir = Path(tempfile.mkdtemp(prefix="scrooge-bench-isolation-"))
    pointer = lock_dir / "backup.dir"
    try:
        pointer.write_text(f"{backup_dir}\n", encoding="utf-8")
    except OSError as e:
        # Unlike holder.pid — a diagnostic — this file is the ONLY pointer back to
        # a mkdtemp() name nobody can guess. Lose it and a hard kill after the
        # first move strands the user's settings.json unfindably. Fail here, while
        # there is still nothing moved to strand. The rollback is suppressed in two
        # independent steps so a partially-written pointer (ENOSPC) can't leave the
        # fixed lock behind, and so a failing rollback can't mask the RuntimeError.
        with contextlib.suppress(OSError):
            pointer.unlink(missing_ok=True)
            (lock_dir / "holder.pid").unlink(missing_ok=True)
            lock_dir.rmdir()
        with contextlib.suppress(OSError):
            backup_dir.rmdir()
        raise RuntimeError(
            f"refusing to isolate without a recovery pointer: could not write "
            f"{pointer} ({e})"
        ) from e

    claude = claude_config_dir()
    targets = []
    if isolate_settings:
        targets.append((claude / "settings.json", backup_dir / "settings.json.bak"))
    # Register activation-state files. Moving these silences register hooks
    # (scrooge injects nothing without .scrooge-active / .scrooge-default; caveman
    # consults its flag) without disturbing settings.json or plugin enablement.
    # .scrooge-default is the global activation default: a fresh session's
    # SessionStart seeds from it, so it must move aside too or it re-activates the
    # register inside the benchmark child and contaminates the run.
    # Both state generations: the current ~/.claude/.scrooge/ subdir layout and
    # the legacy root-level dotfiles (a host running an older scrooge still
    # writes there; the hooks fold legacy → subdir, so cover both).
    scrooge_dir = claude / ".scrooge"
    state_files = [
        scrooge_dir / "global", scrooge_dir / "default",
        claude / ".scrooge-active", claude / ".scrooge-default",
        claude / ".caveman-active",
    ]
    state_files += sorted(scrooge_dir.glob("sessions/*"))
    state_files += sorted(claude.glob(".scrooge-active-*"))
    for sf in state_files:
        safe = re.sub(r"[^A-Za-z0-9.]+", "-", str(sf.relative_to(claude)))
        targets.append((sf, backup_dir / f"{safe}.bak"))
    moved = []
    settings_edit = None
    try:
        settings_edit = _neutralize_ultracode(claude / "settings.json", backup_dir)
        for live, backup in targets:
            if live.exists():
                if backup.exists():
                    raise RuntimeError(
                        f"refusing to clobber existing backup {backup}; "
                        f"resolve manually before re-running"
                    )
                shutil.move(str(live), str(backup))
                moved.append((live, backup))
                print(f"[isolation] moved {live} → {backup}", file=sys.stderr)
        yield
    finally:
        for live, backup in moved:
            if backup.exists() and not live.exists():
                shutil.move(str(backup), str(live))
                print(f"[isolation] restored {backup} → {live}", file=sys.stderr)
            elif backup.exists():
                backup.unlink()
                print(f"[isolation] discarded stale backup {backup}", file=sys.stderr)
        if settings_edit:
            live, backup = settings_edit
            _restore_ultracode(live, backup)
            print(f"[isolation] restored {live} (ultracode)", file=sys.stderr)
        # Non-recursive on purpose. Restoration above is best-effort, so a backup
        # can outlive it — and that backup may be the only copy of the user's
        # settings.json. rmdir refuses a non-empty dir; rmtree would delete it.
        try:
            backup_dir.rmdir()
        except OSError as e:
            # Listing must not throw here: an escaping exception would skip the
            # lock release below and leave the fixed lock wedged.
            leftovers = "?"
            with contextlib.suppress(OSError):
                leftovers = ", ".join(sorted(p.name for p in backup_dir.glob("*"))) or "?"
            print(f"[isolation] warning: unrestored backups left in {backup_dir} "
                  f"({leftovers}) — restore them by hand: {e}. If this path scrolls "
                  f"away, the dir is findable as scrooge-bench-isolation-* under "
                  f"{tempfile.gettempdir()}.", file=sys.stderr)
        try:
            (lock_dir / "holder.pid").unlink(missing_ok=True)
            (lock_dir / "backup.dir").unlink(missing_ok=True)
            lock_dir.rmdir()
        except OSError as e:
            print(f"[isolation] warning: failed to release lock dir "
                  f"{lock_dir}: {e}", file=sys.stderr)


def _settings_caveman_active(path: Path) -> bool:
    """True only if settings.json *actively* wires caveman — an enabled plugin
    entry or a hook command referencing it. A disabled plugin entry
    (`"caveman@caveman": false`) or a marketplace registry entry is NOT active and
    must not block a clean run; the mere presence of the string "caveman" in the
    file (e.g. `extraKnownMarketplaces`) is not an injection channel.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    plugins = data.get("enabledPlugins")
    if isinstance(plugins, dict):
        for name, enabled in plugins.items():
            if "caveman" in str(name).lower() and enabled:
                return True
    hooks = data.get("hooks")
    if hooks is not None and "caveman" in json.dumps(hooks).lower():
        return True
    return False


AGENTS_MD_FINDING = "AGENTS.md loads into every arm"
AGENTS_MD_ABORT = ("Aborting. An AGENTS.md finding is not a state file: isolation does not "
                   "move it and no per-row check detects it, so --allow-contaminated would "
                   "keep it in every row. Move the file aside and re-run.")
AGENTS_MD_DEFAULT_MODE = "claude-md-or-agents-md"
_AGENTS_MD_MODES = {"claude-md", AGENTS_MD_DEFAULT_MODE, "claude-md-and-agents-md", "managed-only"}
_AGENTS_MD_LEGACY = {"none": "managed-only", "claude": "claude-md",
                     "agents-fallback": AGENTS_MD_DEFAULT_MODE, "both": "claude-md-and-agents-md"}


def agents_md_mode() -> str:
    """The `agents-md@builtin` `instructionFiles` mode from user settings.

    Mirrors the mod's own reading: a value outside the four reads as the default,
    and the legacy `projectInstructions` key is honoured only while
    `instructionFiles` is at its default (an unknown legacy value reads as
    `claude-md`).

    Only the user `settings.json` is read. A mode set in managed settings or via
    `--settings` is not seen (a managed and-mode under-blocks), and neither is a mod
    turned off in `/plugin` (that over-blocks: pass `--allow-contaminated`).
    """
    try:
        opts = json.loads((claude_config_dir() / "settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return AGENTS_MD_DEFAULT_MODE
    for key in ("pluginConfigs", "agents-md@builtin", "options"):
        opts = opts.get(key) if isinstance(opts, dict) else None
    if not isinstance(opts, dict):
        return AGENTS_MD_DEFAULT_MODE
    mode = opts.get("instructionFiles")
    if isinstance(mode, str) and mode in _AGENTS_MD_MODES and mode != AGENTS_MD_DEFAULT_MODE:
        return mode
    if "projectInstructions" in opts:
        legacy = opts["projectInstructions"]
        return _AGENTS_MD_LEGACY.get(legacy, "claude-md") if isinstance(legacy, str) else "claude-md"
    return AGENTS_MD_DEFAULT_MODE


def agents_md_fallback_findings(cwd: Path, mode: Optional[str] = None) -> list[tuple[str, str]]:
    """Blocking findings for AGENTS.md files Claude Code loads into a call run in `cwd`.

    Since 2.1.277 the built-in `agents-md` mod loads every `AGENTS.md` and
    `.claude/AGENTS.md` from the filesystem root down to the cwd. In its default mode
    it does so only when no `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` sits
    on that path (the user's own config-dir `CLAUDE.md` does not count); under
    `claude-md-and-agents-md` it does so regardless; `claude-md` and `managed-only`
    load none. An empty bench cwd is exactly the no-CLAUDE.md case, so a file like
    `~/AGENTS.md` reaches every arm, the `normal` baseline included, even under
    `--system-prompt` replace (observed: 3/3 marker echoes with an ancestor AGENTS.md,
    0/3 once a CLAUDE.md joined it).

    `mode` overrides the settings lookup for a caller whose CLI does not read user
    settings (`--setting-sources project`). The cwd is resolved first: the process
    runs in the physical directory, so a symlinked cwd must be walked by its target.
    """
    mode = mode or agents_md_mode()
    if mode in ("claude-md", "managed-only"):
        return []
    cwd = cwd.resolve()
    path = [cwd, *cwd.parents]
    if mode == AGENTS_MD_DEFAULT_MODE:
        user_md = (claude_config_dir() / "CLAUDE.md").resolve()
        for d in path:
            for name in ("CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"):
                f = d / name
                if f.exists() and f.resolve() != user_md:
                    return []
    return [("blocking", f"{AGENTS_MD_FINDING} ({mode} mode): {d / name}")
            for d in reversed(path) for name in ("AGENTS.md", ".claude/AGENTS.md")
            if (d / name).is_file()]


def check_agents_md_clean(cwds: tuple[Path, ...], allow_contaminated: bool,
                          mode: Optional[str] = None) -> bool:
    """AGENTS.md-only preflight for a caller that skips `check_register_clean`.

    Returns whether to proceed. Used where the register-state checks do not apply
    (a runner isolated by flags, or `--no-isolate-host`), which is no reason to skip
    this one: isolation never moves an AGENTS.md.
    """
    leaks: list[tuple[str, str]] = []
    for d in cwds:
        leaks += [f for f in agents_md_fallback_findings(d, mode) if f not in leaks]
    if not leaks:
        return True
    for _, m in leaks:
        print(f"[verify] blocking: {m}", file=sys.stderr)
    if allow_contaminated:
        print("--allow-contaminated set; no per-row check detects an AGENTS.md: every "
              "row keeps it.", file=sys.stderr)
        return True
    print(AGENTS_MD_ABORT, file=sys.stderr)
    return False


def call_cwds(cwd_base: Path, workers: int) -> tuple[Path, ...]:
    """Every cwd a run's calls execute in, for the AGENTS.md preflight.

    Parallel calls run in `cwd_base/call-NNNN`, reused across runs and kept when a
    call left files behind, so a leftover AGENTS.md there is invisible from
    `cwd_base` alone. A call dir that does not exist yet is created empty and shares
    `cwd_base`'s ancestors, which `cwd_base` already covers.
    """
    if workers <= 1:
        return (cwd_base,)
    return (cwd_base, *sorted(d for d in cwd_base.glob("call-*") if d.is_dir()))


def verify_register_clean(cwd: Path,
                          instruction_cwds: tuple[Path, ...] = ()) -> list[tuple[str, str]]:
    """Scan the effective environment for register-hook activation channels —
    scrooge AND caveman. Returns a list of `(severity, message)`; empty = clean.

    Run this *after* `host_isolation` has moved register state files aside, so it
    confirms the isolation worked (no `.scrooge-active*` / `.caveman-active` left)
    and catches channels isolation does not move. Two severities, because "files
    present" is not the same as "actively injecting":

      - `blocking`  — an active state/hook channel that injects a register into
        every child `claude --print` right now: a present `.scrooge-active*` state
        file (scrooge's UPS/SessionStart hook would compress ALL arms — the bug
        that corrupted the first clean run), a `.caveman-active` flag, or
        host/project `settings.json` actively wiring caveman, or an `AGENTS.md` the
        instruction-file fallback loads (`agents_md_fallback_findings`, checked
        against `instruction_cwds` — every cwd the calls actually run in — or
        `cwd` when none are given). A clean run must not proceed; isolation should
        have removed the state files, and an AGENTS.md is never moved by it.
      - `advisory`  — register files installed but only active once enabled via a
        hook channel: caveman plugin-marketplace install, skill symlink. Surfaced,
        not hard-blocked; the per-session `detect_contamination` is the
        authoritative backstop and excludes any row whose transcript shows a
        register injection regardless.

    The original 34/97 pollution (caveman) AND the scrooge-self-hook pollution
    (every arm got "SCROOGE 활성 …") both came from a register hook leaking into
    all arms; this is the pre-measurement gate recording "0 active channels".
    """
    cfg = claude_config_dir()
    findings: list[tuple[str, str]] = []

    scrooge_states = [
        cfg / ".scrooge" / "global",
        cfg / ".scrooge" / "default",
        cfg / ".scrooge-active",
        cfg / ".scrooge-default",
        cwd / ".scrooge" / "global",
        cwd / ".scrooge-active",
    ]
    scrooge_states += sorted((cfg / ".scrooge").glob("sessions/*"))
    scrooge_states += sorted(cfg.glob(".scrooge-active-*"))
    for st in scrooge_states:
        if st.exists():
            findings.append(("blocking", f"scrooge register state active (hook will inject): {st}"))

    for settings in [cfg / "settings.json", cwd / ".claude" / "settings.json"]:
        if settings.exists() and _settings_caveman_active(settings):
            findings.append(("blocking", f"caveman actively wired in {settings}"))

    for flag in [cfg / ".caveman-active", cwd / ".caveman-active"]:
        if flag.exists():
            findings.append(("blocking", f"caveman state flag present: {flag}"))

    for hit in (cfg / "plugins").glob("marketplaces/*/plugins/caveman"):
        findings.append(("advisory", f"caveman plugin installed (inert unless enabled): {hit}"))

    for skills_dir in [cfg / "skills", cfg / ".agents"]:
        cav = skills_dir / "caveman"
        if cav.is_symlink() or cav.exists():
            findings.append(("advisory", f"caveman skill present (inert unless hooked): {cav}"))

    for d in instruction_cwds or (cwd,):
        findings += [f for f in agents_md_fallback_findings(d) if f not in findings]
    return findings


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--prompts", required=True, type=Path, help="Path to prompts file (one per line).")
    ap.add_argument("--arms", required=True, help="Comma-separated arm specs.")
    ap.add_argument("--runs", type=int, default=1, help="Repetitions per (arm, prompt). Default 1.")
    ap.add_argument("--output", required=True, type=Path, help="JSONL output file (results appended).")
    ap.add_argument("--cwd", type=Path, default=DEFAULT_BENCH_CWD,
                    help="Working dir for claude invocation. Default ~/.cache/scrooge-bench "
                         "(empty dir: no project CLAUDE.md pollution, bench sessions stay "
                         "out of the repo's session list).")
    ap.add_argument("--timeout", type=int, default=120, help="Per-call timeout seconds. Default 120.")
    ap.add_argument("--dry-run", action="store_true", help="Synthesize fake responses (smoke test).")
    ap.add_argument("--no-isolate-host", action="store_true",
                    help="Skip moving register state files (.scrooge-active*, .caveman-active) "
                         "aside. Default: isolate, so host register hooks inject nothing.")
    ap.add_argument("--isolate-settings", action="store_true",
                    help="Also move ~/.claude/settings.json aside (heavy; drops the parent "
                         "session's hooks and risks plugin re-enable). Off by default — moving "
                         "register state files already silences register hooks.")
    ap.add_argument("--workers", type=int, default=1,
                    help="Concurrent claude --print calls. Default 1 (serial). >1 spawns a thread "
                         "pool; each call gets a unique sub-cwd under --cwd so session JSONL "
                         "discovery does not race. Mind subscription rate limits.")
    ap.add_argument("--order", choices=["prompt-major", "arm-major"], default="prompt-major",
                    help="Job order. Default prompt-major keeps arms balanced under quota limits.")
    ap.add_argument("--max-prompts", type=int, default=0,
                    help="Only use the first N prompts. Default 0 = all prompts.")
    ap.add_argument("--no-timeout-retry", action="store_true",
                    help="Never retry a timed-out call. For a --cwd the task mutates "
                         "(agentic-run.sh): a killed call may already have edited files, "
                         "so a retry would start from a tree no other arm saw.")
    ap.add_argument("--resume", action="store_true",
                    help="Skip successful (arm, prompt_id, run) keys already present in --output.")
    ap.add_argument("--keep-going-on-limit", action="store_true",
                    help="Do not stop serial execution when Claude reports a session/rate limit.")
    ap.add_argument("--model", default=LATEST_OPUS,
                    help=f"Model passed to `claude --print`. Default {LATEST_OPUS} — the newest "
                         "Opus, which is Claude Code's default and the model users actually run "
                         "the register on. Override only to reproduce an older published number; "
                         "every row records the model the API actually served.")
    ap.add_argument("--allow-contaminated", action="store_true",
                    help="Continue even if caveman activation channels are detected pre-run. "
                         "Off by default: a clean run aborts on any finding.")
    ap.add_argument("--system-prompt-mode", choices=["replace", "append"], default="replace",
                    help="How the register reaches the model. 'replace' (default) swaps out Claude "
                         "Code's system prompt so the register is the only system-level instruction "
                         "— the isolation every published conversational number uses. 'append' keeps "
                         "the host prompt and adds the register on top: required for agentic corpora "
                         "(replacing it strips the tool-use scaffolding) and closer to a real session, "
                         "but NOT comparable to the isolated numbers.")
    ap.add_argument("--disallow-tools", action="store_true",
                    help="Deny file-mutating tools (Write/Edit/NotebookEdit/Bash) so every arm "
                         "emits its answer inline. Use for document-generation corpora: otherwise "
                         "the model may write the doc to a file and emit only a 'wrote X.md' line, "
                         "collapsing the prose-only token count and faking compression.")
    ap.add_argument("--isolate-memory", action="store_true",
                    help="Pass `--setting-sources project` so the host's ~/.claude/CLAUDE.md, "
                         "~/.claude/rules/* and user settings reach no arm. Without it a host "
                         "memory file leaks into every arm, `normal` included.")
    args = ap.parse_args()

    if not args.dry_run and shutil.which("claude") is None:
        print("error: `claude` CLI not on PATH. Install Claude Code or pass --dry-run.", file=sys.stderr)
        return 2

    arms: list[tuple[str, str]] = []
    for spec in [s.strip() for s in args.arms.split(",") if s.strip()]:
        arms.append(resolve_arm(spec))
    if args.system_prompt_mode != "append" and any(a.startswith("style:") for a, _ in arms):
        print("error: a style: arm needs --system-prompt-mode append "
              "(an output style is layered onto Claude Code's own system prompt).",
              file=sys.stderr)
        return 2

    prompts = load_prompts(args.prompts)
    if args.max_prompts > 0:
        prompts = prompts[:args.max_prompts]
    if not prompts:
        print(f"error: no prompts loaded from {args.prompts}", file=sys.stderr)
        return 2

    total = len(arms) * len(prompts) * args.runs
    print(f"arms={len(arms)} prompts={len(prompts)} runs={args.runs} "
          f"order={args.order} total={total}", file=sys.stderr)

    if args.isolate_memory and not args.dry_run:
        hits = memory_ancestor_findings(args.cwd)
        if hits:
            for h in hits:
                print(f"[verify] blocking: memory file on the --cwd path loads as project "
                      f"instructions despite --isolate-memory: {h}", file=sys.stderr)
            print("Use a --cwd outside $HOME, e.g. --cwd \"$TMPDIR/scrooge-bench\".",
                  file=sys.stderr)
            return 2

    args.output.parent.mkdir(parents=True, exist_ok=True)
    jobs = list(enumerate(iter_jobs(arms, prompts, args.runs, args.order), 1))
    if args.resume:
        done = load_success_keys(args.output)
        before_count = len(jobs)
        jobs = [
            job for job in jobs
            if (job[1][0], job[1][3], job[1][4]) not in done
        ]
        print(f"resume={len(done)} successes found; "
              f"skipping {before_count - len(jobs)} jobs; remaining={len(jobs)}",
              file=sys.stderr)
    cwd_base = args.cwd.resolve()
    isolation_verified = None

    def execute(job_idx_and_spec):
        idx, (arm_label, rule_text, prompt, pid, run) = job_idx_and_spec
        # Per-call cwd so concurrent calls write to distinct
        # ~/.claude/projects/<slug>/ subdirs. Transcript discovery is by the
        # call's own --session-id, so serial workers=1 shares one cwd safely
        # (mkdir is idempotent, no extra cost).
        call_cwd = cwd_base if args.workers <= 1 else cwd_base / f"call-{idx:04d}"
        call_cwd.mkdir(parents=True, exist_ok=True)
        return idx, run_one(arm_label, rule_text, prompt, pid, run,
                            cwd=call_cwd, dry_run=args.dry_run,
                            timeout=args.timeout, model=args.model,
                            isolation_verified=isolation_verified,
                            disallow_tools=args.disallow_tools,
                            system_prompt_mode=args.system_prompt_mode,
                            retryable=no_timeout_retry if args.no_timeout_retry else None,
                            isolate_memory=args.isolate_memory)

    def write_result(idx, result):
        out.write(json.dumps(asdict(result), ensure_ascii=False) + "\n")
        out.flush()
        tok = result.output_tokens if result.output_tokens is not None else "—"
        err = f"  ERR: {result.error}" if result.error else ""
        print(f"  [{idx}/{total}] arm={result.arm} prompt={result.prompt_id} "
              f"run={result.run} tokens={tok} t={result.elapsed_s:.1f}s{err}",
              file=sys.stderr)

    with host_isolation(enabled=not args.no_isolate_host and not args.dry_run,
                        isolate_settings=args.isolate_settings):
        if not args.dry_run:
            isolation_verified = check_register_clean(
                cwd_base, args.allow_contaminated,
                instruction_cwds=call_cwds(cwd_base, args.workers))
            if isolation_verified is None:
                return 2
        with args.output.open("a", encoding="utf-8") as out:
            if args.workers <= 1:
                for job in jobs:
                    idx, result = execute(job)
                    write_result(idx, result)
                    if is_session_limit(result.error) and not args.keep_going_on_limit:
                        print("session/rate limit detected; stopping early. "
                              "Re-run with --resume after reset.",
                              file=sys.stderr)
                        break
            else:
                print(f"  [workers={args.workers}] parallel execution", file=sys.stderr)
                with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
                    futures = [ex.submit(execute, job) for job in jobs]
                    for fut in concurrent.futures.as_completed(futures):
                        idx, result = fut.result()
                        write_result(idx, result)
    # Remove the empty per-call cwd dirs created for parallel isolation. Only
    # the call-NNNN dirs we made, and only when empty (rmdir fails otherwise),
    # so any call that left debug output behind is preserved. resume is
    # unaffected: it keys off the output JSONL (load_success_keys), not these
    # dirs, which mkdir recreates each run.
    #
    # Each per-call cwd also gets its own ~/.claude/projects/<slug>/ transcript
    # dir, so without this a parallel run leaves one stale project entry per call
    # behind in the interactive session list (hundreds after a few runs). Drop
    # them once the run is over: every measurement they held has already been
    # extracted into the output JSONL. The path is derived from a call-NNNN dir we
    # created ourselves, so nothing outside this run's own slugs is reachable.
    if args.workers > 1:
        for d in sorted(cwd_base.glob("call-*")):
            if d.is_dir() and d.name[len("call-"):].isdigit():
                try:
                    d.rmdir()
                except OSError:
                    pass
                shutil.rmtree(cwd_session_dir(d), ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
