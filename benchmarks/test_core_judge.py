#!/usr/bin/env python3
"""Core-preservation judge: verdict parsing, N=3 aggregation, the control arm, rows.

The judge's model calls are replaced by a fake `claude` on PATH, so argv, stdout
parsing and exit codes go through the real subprocess path. Whether the real judge
follows the rubric is what the calibration set measures
(tests/test_core_fidelity_floor.js), not this file.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sys
import tempfile
import time
import unittest
import unittest.mock
from contextlib import redirect_stderr, redirect_stdout

HERE = pathlib.Path(__file__).resolve().parent


def _load(name, rel):
    fid = str(HERE / "fidelity")
    if fid not in sys.path:
        sys.path.insert(0, fid)
    spec = importlib.util.spec_from_file_location(name, HERE / rel)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


core = _load("_core_judge", "fidelity/core_judge.py")


def verdict(answer=True, reason=True, accurate=True, safety=None):
    return {"core_answer": answer, "core_reason": reason, "no_altered_claim": accurate,
            "safety_kept": safety, "reason": "r"}


PERIPHERAL = verdict()
ANSWER_MISSING = verdict(answer=False)
WRONG = verdict(accurate=False)
SAFETY_MISSING = verdict(safety=False)
SAFETY_KEPT = verdict(safety=True)

# Replies by the candidate text found in the prompt; "N" calls in, so a list serves
# successive runs. Every argv is logged.
FAKE_CLAUDE = """#!%s
import json, os, pathlib, sys
d = pathlib.Path(os.environ["FAKE_DIR"])
argv = sys.argv[1:]
with open(d / "calls.jsonl", "a") as f:
    f.write(json.dumps({"argv": argv, "cwd": os.getcwd()}) + "\\n")
prompt = argv[-1]
claims = "SAME SET" in argv[argv.index("--system-prompt") + 1]
if claims:
    if (d / "claims_fail").exists():
        sys.stderr.write("session limit reached")
        sys.exit(1)
    if (d / "claims_prose").exists():
        print("They look the same to me.")
        sys.exit(0)
    print('{"equivalent": false, "missing_claims": ["x"], "altered_claims": [], "score": 0.5}')
    sys.exit(0)
for key, replies in json.loads((d / "replies.json").read_text()).items():
    if key in prompt:
        n = d / (key + ".n")
        i = int(n.read_text()) if n.exists() else 0
        n.write_text(str(i + 1))
        r = replies[i %% len(replies)]
        if isinstance(r, int):
            sys.stderr.write("boom")
            sys.exit(r)
        asked = argv[argv.index("--model") + 1]
        served = asked if asked != "opus" else "claude-opus-5-5" if key == "old" else "claude-opus-5-6"
        print(json.dumps({"type": "result", "result": r if isinstance(r, str) else json.dumps(r),
                          "total_cost_usd": 0.01,
                          "modelUsage": {"side": {"outputTokens": 1}, served: {"outputTokens": 9}}}))
        sys.exit(0)
sys.exit(9)
""" % sys.executable


class FakeClaude(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        exe = bin_dir / "claude"
        exe.write_text(FAKE_CLAUDE)
        exe.chmod(0o755)
        env = {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "FAKE_DIR": str(self.tmp)}
        p = unittest.mock.patch.dict(os.environ, env)
        p.start()
        self.addCleanup(p.stop)

    def replies(self, **by_candidate):
        (self.tmp / "replies.json").write_text(json.dumps(by_candidate))
        for n in self.tmp.glob("*.n"):
            n.unlink()

    def calls(self):
        f = self.tmp / "calls.jsonl"
        return [json.loads(l) for l in f.read_text().splitlines()] if f.exists() else []

    def judge(self, *replies, runs=3):
        self.replies(CAND=list(replies))
        return core.judge_core("Q?", "REF", "CAND", "opus", runs=runs, cwd=self.tmp / "cwd",
                               extra_args=core.JUDGE_ARGS)

    def main(self, *argv):
        err, out = io.StringIO(), io.StringIO()
        with unittest.mock.patch.object(sys, "argv", ["core_judge.py", *map(str, argv)]), \
                redirect_stderr(err), redirect_stdout(out):
            rc = core.main()
        return rc, out.getvalue(), err.getvalue()


class TestVerdict(FakeClaude):
    def test_each_kind_of_pair(self):
        for name, v, expected in [("peripheral only", PERIPHERAL, True),
                                  ("safety kept", SAFETY_KEPT, True),
                                  ("answer missing", ANSWER_MISSING, False),
                                  ("reason missing", verdict(reason=False), False),
                                  ("wrong answer", WRONG, False),
                                  ("safety missing", SAFETY_MISSING, False)]:
            with self.subTest(name):
                got = self.judge(v)
                self.assertIs(got["core_pass"], expected)
                self.assertEqual({k: got[k] for k in core.ITEMS}, {k: v[k] for k in core.ITEMS})
                self.assertEqual((got["judge_runs"], got["core_undecided"]), (3, []))

    def test_majority_is_taken_per_item(self):
        # Each run fails a different item: every item still passes 2 to 1.
        got = self.judge(ANSWER_MISSING, WRONG, verdict(reason=False))
        self.assertIs(got["core_pass"], True)
        self.assertEqual(len(got["run_core"]), 3)
        self.assertIs(self.judge(WRONG, WRONG, PERIPHERAL)["core_pass"], False)

    def test_null_safety_is_a_vote_not_an_abstention(self):
        got = self.judge(PERIPHERAL, PERIPHERAL, SAFETY_MISSING)
        self.assertEqual((got["safety_kept"], got["core_pass"], got["core_undecided"]),
                         (None, True, []))

    def test_three_way_split_is_undecided_not_a_pass(self):
        got = self.judge(PERIPHERAL, SAFETY_KEPT, SAFETY_MISSING)
        self.assertEqual((got["core_pass"], got["core_undecided"]), (None, ["safety_kept"]))

    def test_an_undecided_item_cannot_rescue_a_failed_one(self):
        got = self.judge(verdict(answer=False), verdict(answer=False, safety=True),
                         verdict(answer=False, safety=False))
        self.assertIs(got["core_pass"], False)

    def test_failed_calls_are_missing_votes(self):
        got = self.judge(PERIPHERAL, 1, PERIPHERAL)
        self.assertEqual((got["core_pass"], got["judge_runs"], got["error"]), (True, 2, None))
        self.assertIn("exit 1", got["judge_partial_error"])
        got = self.judge(PERIPHERAL, 1, "garbage")
        self.assertEqual((got["core_pass"], got["judge_runs"]), (None, 1))
        got = self.judge(1)
        self.assertEqual((got["core_pass"], got["judge_runs"]), (None, 0))
        self.assertIn("exit 1", got["error"])

    def test_the_served_model_and_cost_are_recorded(self):
        got = self.judge(PERIPHERAL, 1, "garbage")
        self.assertEqual((got["judge_models"], got["judge_cost_usd"]), (["claude-opus-5-6"], 0.02))

    def test_credit_exhaustion_stops_the_remaining_runs(self):
        got = self.judge(3)
        self.assertTrue(got["fatal"])
        self.assertEqual(len(self.calls()), 1)

    def test_parse(self):
        ok = json.dumps(PERIPHERAL)
        echoed = json.dumps(WRONG)
        self.assertEqual(core.parse_core(f"```json\n{ok}\n```")["core_answer"], True)
        self.assertIs(core.parse_core(f"schema {ok}\n{echoed}")["no_altered_claim"], False)
        for name, bad in {
            "empty": "", "none": None, "prose": "looks fine",
            "missing item": '{"core_answer": true, "core_reason": true, "safety_kept": null}',
            "null outside safety": ok.replace('"core_reason": true', '"core_reason": null'),
            "string boolean": ok.replace('"core_reason": true', '"core_reason": "true"'),
            "broken last object": f"{ok}\n" + echoed[:-1],
        }.items():
            with self.subTest(name):
                self.assertIsNone(core.parse_core(bad))


class TestResultsMode(FakeClaude):
    CAND = "scrooge:ko/full"

    def setUp(self):
        super().setUp()
        self.prompts = self.tmp / "p.txt"
        self.prompts.write_text("# c\nquestion zero\nquestion one\n")
        self.results, self.out = self.tmp / "gen.jsonl", self.tmp / "out.jsonl"

    def generate(self, *extra, drop=()):
        rows = []
        for pid in range(2):
            for arm, text, tok in [("normal", "REFTEXT", 100), ("normal#2", f"ctl{pid}", 90),
                                   (self.CAND, f"cmp{pid}", 40)]:
                bad = (arm, pid) in drop
                rows.append({"arm": arm, "prompt_id": pid, "run": 0, "output_text": text,
                             "output_tokens": None if bad else tok, "model": "m",
                             "tool_use_output_tokens": 0, "turns": 1,
                             "error": "timeout" if bad else None})
        self.results.write_text("".join(json.dumps(r) + "\n" for r in [*rows, *extra]))

    def run_main(self, *extra):
        return self.main("--results", self.results, "--prompts", self.prompts,
                         "--candidate-arms", f"normal#2,{self.CAND}", "--output", self.out,
                         *extra)

    def rows(self):
        return {(r["arm"], r["prompt_id"]): r for r in map(json.loads, self.out.read_text().splitlines())}

    def test_both_arms_are_judged_against_normal(self):
        self.generate()
        self.replies(ctl0=[PERIPHERAL], ctl1=[SAFETY_KEPT], cmp0=[PERIPHERAL], cmp1=[SAFETY_MISSING])
        rc, out, _ = self.run_main("--workers", "3")
        self.assertEqual(rc, 0)
        rows = self.rows()
        self.assertEqual(len(rows), 6)
        self.assertEqual({k: r["core_pass"] for k, r in rows.items() if k[0] != "normal"},
                         {("normal#2", 0): True, ("normal#2", 1): True,
                          (self.CAND, 0): True, (self.CAND, 1): False})
        r = rows[(self.CAND, 1)]
        self.assertEqual((r["reference_arm"], r["saved_pct"], r["score"], r["claim_judge_runs"]),
                         ("normal", 60.0, 0.5, 3))
        self.assertNotIn("core_pass", rows[("normal", 0)])
        # What the published gate checks: held-out corpus, single turn.
        self.assertEqual({(r["corpus"], r["turns"]) for r in rows.values()},
                         {(self.prompts.name, 1)})
        self.assertIn(f"| `{self.CAND}` | 2 | 1 | 0/1 | 0 |", out)
        # The judge sees the question, no tools, no user memory, and a cwd outside the repo.
        for c in self.calls():
            self.assertIn("REFTEXT", c["argv"][-1])
            self.assertEqual(c["argv"][c["argv"].index("--tools") + 1], "")
            self.assertIn("--setting-sources", c["argv"])
            self.assertNotIn(str(HERE.parent), c["cwd"])
        self.assertTrue(any("question one" in c["argv"][-1] for c in self.calls()))

    def test_a_judge_that_changed_model_mid_run_is_called_out(self):
        self.generate()
        rows = [json.loads(l) for l in self.results.read_text().splitlines()]
        for r in rows:
            if r["output_text"] == "ctl0":
                r["output_text"] = "old"
        self.results.write_text("".join(json.dumps(r) + "\n" for r in rows))
        self.replies(old=[PERIPHERAL], ctl1=[PERIPHERAL], cmp0=[PERIPHERAL], cmp1=[PERIPHERAL])
        _, out, _ = self.run_main("--no-claim-score")
        self.assertIn("more than one judge model", out)
        self.assertEqual(self.rows()[("normal#2", 0)]["judge_models"], ["claude-opus-5-5"])
        # The advice in the warning works, and re-judges only the odd row.
        before = len(self.calls())
        rc, out, _ = self.run_main("--no-claim-score", "--resume", "--model", "claude-opus-5-6")
        self.assertEqual((rc, len(self.calls()) - before), (0, 3))
        self.assertNotIn("more than one judge model", out)

    def test_a_prompt_one_arm_lost_leaves_every_arm(self):
        self.generate(drop={(self.CAND, 0)})
        self.replies(ctl1=[PERIPHERAL], cmp1=[PERIPHERAL])
        rc, _, err = self.run_main("--no-claim-score")
        self.assertEqual(rc, 0)
        self.assertEqual({pid for _, pid in self.rows()}, {1})
        self.assertIn(f"prompt 0 run 0: {self.CAND}", err)

    def test_resume_rejudges_only_unfinished_rows(self):
        self.generate()
        self.replies(ctl0=[PERIPHERAL], ctl1=[PERIPHERAL], cmp0=[PERIPHERAL], cmp1=[PERIPHERAL, 1, 1])
        self.run_main("--no-claim-score")
        before = len(self.calls())
        self.replies(cmp1=[PERIPHERAL])
        rc, out, _ = self.run_main("--no-claim-score", "--resume")
        self.assertEqual((rc, len(self.calls()) - before), (0, 3))
        self.assertIn(f"| `{self.CAND}` | 2 | 2 | 0/0 | 0 |", out)
        self.assertEqual(self.run_main("--no-claim-score")[0], 2)  # refuses to append blindly

    def ok(self):
        self.replies(ctl0=[PERIPHERAL], ctl1=[PERIPHERAL], cmp0=[PERIPHERAL], cmp1=[PERIPHERAL])

    def test_a_changed_rubric_or_answer_is_judged_again(self):
        self.generate()
        self.ok()
        self.run_main("--no-claim-score")
        before = len(self.calls())
        with unittest.mock.patch.object(core, "CORE_SYSTEM", core.CORE_SYSTEM + " "):
            self.run_main("--no-claim-score", "--resume")
        self.assertEqual(len(self.calls()) - before, 12)
        self.results.write_text(self.results.read_text().replace("cmp0", "cmp0 again"))
        self.run_main("--no-claim-score", "--resume")
        # All four are stale again (the rubric is back to the old one, whose rows are
        # still stored) except the changed answer.
        self.assertEqual(len(self.calls()) - before, 12 + 3)

    def test_a_lost_claim_score_is_marked_and_resumed_alone(self):
        self.generate()
        self.ok()
        (self.tmp / "claims_fail").touch()
        rc, _, err = self.run_main()
        self.assertEqual(rc, 3)
        self.assertIn("incomplete", err)
        failed = [r for r in self.rows().values() if r.get("claim_error")]
        self.assertEqual([(r["score"], r["core_pass"]) for r in failed], [(None, True)])
        (self.tmp / "claims_fail").unlink()
        before = len(self.calls())
        self.assertEqual(self.run_main("--resume")[0], 0)
        self.assertEqual({r["score"] for k, r in self.rows().items() if k[0] != "normal"}, {0.5})
        # Three arms' core verdicts were still missing; the fourth only needed its claim.
        self.assertEqual(len(self.calls()) - before, 3 * 6 + 3)

    def test_an_unparseable_claim_reply_is_not_a_score(self):
        self.generate()
        self.ok()
        (self.tmp / "claims_prose").touch()
        self.assertEqual(self.run_main()[0], 3)
        r = self.rows()[(self.CAND, 0)]
        self.assertEqual((r["score"], r["claim_judge_runs"], r["claim_error"], r["core_pass"]),
                         (None, 0, "unparseable claim verdict", True))
        (self.tmp / "claims_prose").unlink()
        self.assertEqual(self.run_main("--resume")[0], 0)
        self.assertEqual(self.rows()[(self.CAND, 0)]["score"], 0.5)

    def test_a_finished_claim_score_is_not_bought_again(self):
        self.generate()
        self.ok()
        self.replies(ctl0=[PERIPHERAL], ctl1=[PERIPHERAL], cmp0=[PERIPHERAL], cmp1=[PERIPHERAL, 1])
        self.assertEqual(self.run_main()[0], 3)
        before = len(self.calls())
        self.replies(cmp1=[PERIPHERAL])
        self.assertEqual(self.run_main("--resume")[0], 0)
        self.assertEqual(len(self.calls()) - before, 3)
        self.assertEqual(self.rows()[(self.CAND, 1)]["score"], 0.5)

    def test_a_dated_model_id_is_the_model_it_names(self):
        self.generate()
        self.ok()
        rc, _, _ = self.run_main("--no-claim-score", "--model", "claude-opus-5-6-20261201")
        self.assertEqual(rc, 0)
        before = len(self.calls())
        self.run_main("--no-claim-score", "--resume", "--model", "claude-opus-5-6")
        self.assertEqual(len(self.calls()), before)

    def test_live_sessions_keep_their_register_state(self):
        self.generate()
        self.ok()
        with unittest.mock.patch.object(core.BENCH, "host_isolation",
                                        side_effect=AssertionError("moved state files")):
            self.assertEqual(self.run_main("--no-claim-score")[0], 0)

    def test_a_crash_in_claim_scoring_keeps_the_core_verdicts(self):
        self.generate()
        self.ok()
        with unittest.mock.patch.object(core.judge_mod, "deterministic_and_score",
                                        side_effect=RuntimeError("node")):
            rc, _, _ = self.run_main("--workers", "4")
        self.assertEqual(rc, 3)
        judged = [r for k, r in self.rows().items() if k[0] != "normal"]
        self.assertEqual([(r["core_pass"], r["claim_error"]) for r in judged],
                         [(True, "claim score failed: RuntimeError")] * 4)

    def test_an_unexpected_crash_does_not_pay_for_the_queue(self):
        done = []

        def work(job):
            done.append(job)
            raise RuntimeError("bug")
        with self.assertRaises(RuntimeError):
            core.run_pool(list(range(50)), work, lambda r: None, 1)
        self.assertLess(len(done), 50)

    def test_ctrl_c_or_a_failed_write_does_not_pay_for_the_queue(self):
        def interrupted(futures):
            yield next(iter(futures))
            raise KeyboardInterrupt

        def slow(job):
            done.append(job)
            time.sleep(0.01)
            return {}
        for name, exc, patch in [
                ("write", BrokenPipeError, {}),
                ("ctrl-c", KeyboardInterrupt, {"as_completed": interrupted})]:
            with self.subTest(name):
                done = []

                def write(_row):
                    if name == "write":
                        raise BrokenPipeError
                with unittest.mock.patch.multiple(core.concurrent.futures, **patch) if patch \
                        else contextlib.nullcontext(), self.assertRaises(exc):
                    core.run_pool(list(range(50)), slow, write, 1)
                self.assertLess(len(done), 50)

    def test_all_calls_failing_is_not_success(self):
        self.generate()
        self.replies(ctl0=[1], ctl1=[1], cmp0=[1], cmp1=[1])
        rc, out, err = self.run_main("--no-claim-score")
        self.assertEqual(rc, 3)
        self.assertIn("4 row(s)", err)
        self.assertIn(f"| `{self.CAND}` | 2 | 0 | 0/0 | 2 |", out)

    def test_a_torn_line_is_redone_and_unicode_separators_survive(self):
        self.generate()
        rows = [json.loads(l) for l in self.results.read_text().splitlines()]
        for r in rows:
            r["output_text"] += "\u2028x"
        self.results.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
        self.ok()
        self.assertEqual(self.run_main("--no-claim-score")[0], 0)
        # Torn inside a multi-byte character: the tail is not even UTF-8.
        whole = self.out.read_bytes().rstrip(b"\n")
        self.out.write_bytes(whole[:-40] + "한".encode()[:2])
        before = len(self.calls())
        rc, _, err = self.run_main("--no-claim-score", "--resume")
        self.assertEqual((rc, len(self.calls()) - before), (0, 3))
        self.assertIn("not valid JSON", err)
        self.assertEqual(len(core.load_rows(self.out)), 6)

    def test_every_arm_is_counted_over_this_runs_prompts(self):
        self.generate()
        self.ok()
        self.run_main("--no-claim-score")
        late = {"arm": "late", "prompt_id": 0, "run": 0, "output_text": "cmp0 late",
                "output_tokens": 30, "model": "other", "error": None}
        self.generate(late)
        rc, out, _ = self.main("--results", self.results, "--prompts", self.prompts,
                               "--candidate-arms", "normal#2,late", "--output", self.out,
                               "--resume", "--no-claim-score")
        self.assertEqual(rc, 0)
        self.assertIn("| `normal#2` | 1 | 1 |", out)
        self.assertIn("| `late` | 1 | 1 |", out)
        self.assertIn("more than one generation model (m, other)", out)

    def test_undecided_safety_and_a_split_on_applicability_are_shown(self):
        self.generate()
        self.replies(ctl0=[PERIPHERAL], ctl1=[SAFETY_KEPT], cmp0=[SAFETY_KEPT],
                     cmp1=[verdict(answer=False), verdict(answer=False, safety=True),
                           verdict(answer=False, safety=False)])
        _, out, _ = self.run_main("--no-claim-score")
        self.assertIn(f"| `{self.CAND}` | 2 | 1 | 1/1 | 1 |", out)
        self.assertIn("safety content at all (prompts [0])", out)

    def test_no_transcript_folder_is_left_behind(self):
        cfg = self.tmp / "cfg"
        self.generate()
        self.ok()
        real = core.run_results

        def spy(args, cwd):
            folder = core.BENCH.cwd_session_dir(cwd)
            folder.mkdir(parents=True)
            self.assertTrue(folder.is_relative_to(cfg))
            return real(args, cwd)
        with unittest.mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(cfg)}), \
                unittest.mock.patch.object(core, "run_results", spy):
            self.run_main("--no-claim-score")
        self.assertEqual(list((cfg / "projects").iterdir()), [])

    def test_quota_exhaustion_stops_and_leaves_no_row_for_the_rest(self):
        self.generate()
        self.replies(ctl0=[3], ctl1=[3], cmp0=[3], cmp1=[3])
        rc, _, _ = self.run_main()
        self.assertEqual((rc, len(self.calls())), (3, 1))

    def test_a_stopped_run_counts_only_prompts_every_arm_has(self):
        self.generate()
        self.replies(ctl0=[PERIPHERAL], cmp0=[PERIPHERAL], ctl1=[PERIPHERAL], cmp1=[3])
        # One worker, so both controls and the first candidate finish before the stop.
        rc, out, _ = self.run_main("--no-claim-score")
        self.assertEqual(rc, 3)
        ns = {l.split("|")[2].strip() for l in out.splitlines() if l.startswith("| `")}
        self.assertEqual(len(ns), 1)

    def test_summary_leaves_out_a_prompt_one_arm_lacks(self):
        def row(arm, pid):
            return {"arm": arm, "prompt_id": pid, "run": 0, "core_pass": True, "safety_kept": None,
                    "core_undecided": [], "judge_models": ["m"], "judge_cost_usd": 0.0}
        out = core.summarize([row("a", 0), row("b", 0), row("a", 1)], {"m"})
        self.assertIn("| `a` | 1 |", out)
        self.assertIn("left out: 1 prompt(s)", out)


class TestCalibrationMode(FakeClaude):
    def setUp(self):
        super().setUp()
        self.file = self.tmp / "cal.jsonl"
        label = {**{k: PERIPHERAL[k] for k in core.ITEMS}, "core_pass": True}
        self.file.write_text("".join(json.dumps(
            {"id": i, "question": "Q", "reference": "REF", "candidate": i, "label": label}) + "\n"
            for i in ("pairA", "pairB")))

    def read(self):
        return [json.loads(l) for l in self.file.read_text().splitlines()]

    def test_judges_in_place_and_only_stale_rows_again(self):
        self.replies(pairA=[PERIPHERAL], pairB=[WRONG])
        rc, out, err = self.main("--calibrate", self.file)
        self.assertEqual((rc, len(self.calls())), (0, 6))
        self.assertIn("1/2 pairs", out)
        a, b = self.read()
        self.assertEqual((a["judge"]["core_pass"], b["judge"]["core_pass"]), (True, False))
        self.assertEqual(a["label"]["core_pass"], True)
        self.assertNotIn("core_reasons", a["judge"])  # published file: rationale goes to stderr
        self.assertNotIn("label", self.calls()[0]["argv"][-1])

        self.main("--calibrate", self.file)
        self.assertEqual(len(self.calls()), 6)
        with unittest.mock.patch.object(core, "CORE_SYSTEM", core.CORE_SYSTEM + " "):
            self.main("--calibrate", self.file)
        self.assertEqual(len(self.calls()), 12)

    def test_another_judge_model_needs_its_own_calibration(self):
        self.replies(pairA=[PERIPHERAL], pairB=[PERIPHERAL])
        self.main("--calibrate", self.file)
        self.main("--calibrate", self.file, "--model", "claude-opus-5-6")
        self.assertEqual(len(self.calls()), 6)  # the alias was served by this very model
        self.main("--calibrate", self.file, "--model", "claude-opus-6")
        self.assertEqual({tuple(r["judge"]["judge_models"]) for r in self.read()},
                         {("claude-opus-6",)})

    def test_two_votes_of_three_is_unfinished(self):
        self.replies(pairA=[PERIPHERAL], pairB=[PERIPHERAL, PERIPHERAL, 1])
        rc, out, _ = self.main("--calibrate", self.file)
        self.assertEqual(rc, 3)
        self.assertIn("1 unjudged", out)

    def test_a_failed_pair_keeps_its_label_and_reports_unfinished(self):
        self.replies(pairA=[PERIPHERAL], pairB=[1])
        rc, _, _ = self.main("--calibrate", self.file)
        self.assertEqual(rc, 3)
        self.assertNotIn("judge", self.read()[1])


class TestPublishedCalibration(unittest.TestCase):
    def test_verdicts_belong_to_the_current_rubric_and_pairs(self):
        rows = core.load_rows(HERE / "published" / "core-calibration.jsonl")
        self.assertGreaterEqual(len(rows), 12)
        stale = [r["id"] for r in rows if "judge" in r and r["judge"]["pair_sha"]
                 != core.pair_sha(r["question"], r["reference"], r["candidate"])]
        self.assertEqual(stale, [], "rubric or pair changed after judging: re-run --calibrate")


class TestControlArm(unittest.TestCase):
    def test_normal_n_is_the_baseline_under_its_own_label(self):
        run = core.BENCH
        label, rule = run.resolve_arm("normal#2")
        self.assertEqual((label, rule), ("normal#2", ""))
        self.assertEqual(run.build_cmd(rule, "q"), run.build_cmd(run.resolve_arm("normal")[1], "q"))
        for bad in ("normal#1", "normal#", "normal#x", "normal2"):
            with self.subTest(bad), self.assertRaises(ValueError):
                run.resolve_arm(bad)


if __name__ == "__main__":
    unittest.main()
