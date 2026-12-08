import datetime as dt
import io
import json
import os
import subprocess
import sys
import threading
import unittest

from rxlib import audit, policy, policycli
from rxlib.errors import PolicyError
from rxlib.globs import glob_match

from .helpers import ROOT, Env, is_root

NOW = dt.datetime(2030, 1, 1, 12, 0, 0, tzinfo=dt.timezone.utc)


class GlobTests(unittest.TestCase):
    def test_glob(self):
        yes = [("*", ""), ("*", "abc"), ("a*c", "abc"), ("a*c", "ac"), ("a?c", "abc"), ("--name=web*", "--name=web-1"),
               ("*a*b*c*", "xaxbxcx"), ("a", "a")]
        no = [("a?c", "ac"), ("a*c", "abd"), ("", "a"), ("a", ""), ("a", "A"), ("[ab]", "a"), (".*", "abc"), ("a+", "aa")]
        for p, t in yes:
            self.assertTrue(glob_match(p, t), (p, t))
        for p, t in no:
            self.assertFalse(glob_match(p, t), (p, t))

    def test_no_catastrophic_backtracking(self):
        import time
        t0 = time.time()
        self.assertFalse(glob_match("*a" * 40 + "b", "a" * 4000))
        self.assertLess(time.time() - t0, 2)


class PolicyEngineTests(unittest.TestCase):
    def rules(self, *rs):
        return policy.Policy(list(rs))

    def r(self, id, effect, command, argv=(), **kw):
        d = {"id": id, "effect": effect, "command": command, "argv": list(argv)}
        d.update(kw)
        return d

    def test_default_deny(self):
        self.assertFalse(self.rules().decide("gh", ["pr", "list"], NOW).allowed)
        self.assertFalse(self.rules(self.r("a", "allow", "glab")).decide("gh", ["pr"], NOW).allowed)

    def test_prefix_exact_and_any(self):
        p = self.rules(self.r("a", "allow", "gh", ["pr", "li*"]))
        self.assertTrue(p.decide("gh", ["pr", "list", "--state=open"], NOW).allowed)
        self.assertFalse(p.decide("gh", ["pr"], NOW).allowed)
        pe = self.rules(self.r("a", "allow", "gh", ["pr", "list"], exact=True))
        self.assertTrue(pe.decide("gh", ["pr", "list"], NOW).allowed)
        self.assertFalse(pe.decide("gh", ["pr", "list", "--state=open"], NOW).allowed)
        pa = self.rules(self.r("a", "allow", "docker", ["run"]), self.r("d", "deny", "docker", ["run"], any=["--publish=22:*"]))
        self.assertTrue(pa.decide("docker", ["run", "--publish=80:80", "x"], NOW).allowed)
        d = pa.decide("docker", ["run", "--publish=22:22", "x"], NOW)
        self.assertFalse(d.allowed)
        self.assertEqual(d.rule, "d")

    def test_deny_wins_regardless_of_order(self):
        a, d = self.r("a", "allow", "gh", []), self.r("d", "deny", "gh", ["pr", "merge"])
        for rules in ((a, d), (d, a)):
            self.assertFalse(self.rules(*rules).decide("gh", ["pr", "merge"], NOW).allowed)
            self.assertTrue(self.rules(*rules).decide("gh", ["pr", "list"], NOW).allowed)

    def test_expiry(self):
        past = self.r("a", "allow", "gh", [], expires_at="2029-12-31T23:59:59Z")
        edge = self.r("b", "allow", "glab", [], expires_at="2030-01-01T12:00:00Z")
        future = self.r("c", "allow", "wrangler", [], expires_at="2030-01-01T12:00:01Z")
        p = self.rules(past, edge, future)
        self.assertFalse(p.decide("gh", ["x"], NOW).allowed)
        self.assertFalse(p.decide("glab", ["x"], NOW).allowed)       # expires_at is exclusive
        self.assertTrue(p.decide("wrangler", ["x"], NOW).allowed)
        expired_deny = self.rules(self.r("a", "allow", "gh", []), self.r("d", "deny", "gh", [], expires_at="2020-01-01T00:00:00Z"))
        self.assertTrue(expired_deny.decide("gh", ["x"], NOW).allowed)

    def test_rule_validation(self):
        bad = [
            {"id": "x"}, {"id": "x", "effect": "allow"}, {"id": "x", "effect": "allow", "command": "sh"},
            {"id": "x", "effect": "maybe", "command": "gh"}, {"id": "bad id", "effect": "allow", "command": "gh"},
            {"id": "x\n", "effect": "allow", "command": "gh"}, {"id": "x", "effect": "allow", "command": "gh", "regex": ".*"},
            {"id": "x", "effect": "allow", "command": "gh", "argv": "pr"}, {"id": "x", "effect": "allow", "command": "gh", "argv": [1]},
            {"id": "x", "effect": "allow", "command": "gh", "argv": ["a"] * 40},
            {"id": "x", "effect": "allow", "command": "gh", "argv": ["a" * 200]},
            {"id": "x", "effect": "allow", "command": "gh", "expires_at": "tomorrow"},
            {"id": "x", "effect": "allow", "command": "gh", "expires_at": "2030-01-01T00:00:00+02:00"},
            {"id": "x", "effect": "allow", "command": "gh", "exact": "yes"}, "str", None,
        ]
        for rule in bad:
            with self.subTest(rule=rule):
                with self.assertRaises(PolicyError):
                    policy.validate_rule(rule)
        with self.assertRaises(PolicyError):
            policy.validate_doc({"version": 1, "rules": [self.r("a", "allow", "gh"), self.r("a", "deny", "gh")]})
        for doc in ({"rules": []}, {"version": 2, "rules": []}, {"version": 1, "rules": {}}, {"version": 1, "rules": [], "x": 1}, []):
            with self.assertRaises(PolicyError):
                policy.validate_doc(doc)

    def test_shipped_default_policy_is_valid(self):
        with open(os.path.join(ROOT, "policy.default.json"), "rb") as fh:
            rules = policy.validate_doc(json.loads(fh.read()))
        self.assertEqual({r["command"] for r in rules}, set(policy.COMMANDS))


class PolicyFilesFailClosedTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)

    def load(self):
        return policy.Policy.load(self.env.policy_dir, [os.getuid()])

    def test_good_dir_loads(self):
        self.assertEqual(len(self.load().rules), 4)

    def test_every_kind_of_bad_file_raises(self):
        path = os.path.join(self.env.policy_dir, "10-x.json")
        payloads = [b"", b"{", b"[]", b'{"version":1,"rules":[{"id":"a","id":"b"}]}', b"\xff\xfe", b'{"version":1,"rules":[]}\x00',
                    b'{"version":1,"rules":[{"id":"a","effect":"allow","command":"gh","argv":[]},{"id":"a","effect":"deny","command":"gh"}]}',
                    b'{"version":1,"rules":[]} {"version":1,"rules":[]}', b"x" * 300000]
        for payload in payloads:
            with self.subTest(payload=payload[:30]):
                with open(path, "wb") as fh:
                    fh.write(payload)
                os.chmod(path, 0o644)
                with self.assertRaises(PolicyError):
                    self.load()
        os.unlink(path)
        self.load()

    def test_id_clash_across_files(self):
        self.env.policy_file("10-a.json", [{"id": "default-gh", "effect": "deny", "command": "gh"}])
        with self.assertRaises(PolicyError):
            self.load()

    def test_directory_named_like_policy_and_unreadable(self):
        os.mkdir(os.path.join(self.env.policy_dir, "20-dir.json"))
        with self.assertRaises(PolicyError):
            self.load()

    def test_non_json_files_and_dotfiles_are_ignored(self):
        for n in ("README", ".lock", ".dyn-x.tmp", "10-old.json.bak"):
            with open(os.path.join(self.env.policy_dir, n), "w") as fh:
                fh.write("garbage")
        self.load()

    @unittest.skipIf(is_root(), "root ignores file modes")
    def test_unreadable_file(self):
        path = self.env.policy_file("10-x.json", [])
        os.chmod(path, 0o000)
        with self.assertRaises(PolicyError):
            self.load()


class PolicyCliTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self, policy=False)
        self.env.config["policy_admins"] = ["dev"]
        self.env.write_config()
        self.now = NOW

    def run_cli(self, *args, **kw):
        out, err = io.StringIO(), io.StringIO()
        rc = policycli.main(["--config", self.env.cfg_path] + list(args), {"USER": "dev"}, out, err, kw.pop("now", self.now),
                            kw.pop("editor", None), None)
        return rc, out.getvalue(), err.getvalue()

    def dyn(self):
        with open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)) as fh:
            return json.load(fh)["rules"]

    def test_allow_with_ttl_then_expires_then_revoke(self):
        rc, out, _ = self.run_cli("allow", "gh", "pr", "list", "--ttl", "10m", "--id", "t1")
        self.assertEqual(rc, 0)
        self.assertIn("t1 2030-01-01T12:10:00Z", out)
        pol = policy.Policy.load(self.env.policy_dir, [os.getuid()])
        self.assertTrue(pol.decide("gh", ["pr", "list"], NOW).allowed)
        self.assertTrue(pol.decide("gh", ["pr", "list"], NOW + dt.timedelta(minutes=9, seconds=59)).allowed)
        self.assertFalse(pol.decide("gh", ["pr", "list"], NOW + dt.timedelta(minutes=10)).allowed)
        rc, out, _ = self.run_cli("revoke", "t1")
        self.assertEqual(rc, 0)
        pol = policy.Policy.load(self.env.policy_dir, [os.getuid()])
        self.assertFalse(pol.decide("gh", ["pr", "list"], NOW).allowed)

    def test_broker_sees_changes_on_next_call(self):
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-denied")
        self.run_cli("allow", "gh", "pr", "list", now=dt.datetime.now(dt.timezone.utc), id=None) if False else None
        out, err = io.StringIO(), io.StringIO()
        self.assertEqual(policycli.main(["--config", self.env.cfg_path, "allow", "gh", "pr", "list", "--ttl", "1h"], {}, out, err), 0)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 0)
        rid = out.getvalue().split()[0]
        self.assertEqual(policycli.main(["--config", self.env.cfg_path, "revoke", rid], {}, io.StringIO(), io.StringIO()), 0)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-denied")

    def test_deny_rule_flags_and_exact(self):
        self.run_cli("allow", "docker", "--id", "a")
        self.run_cli("deny", "docker", "--exact", "--any=--publish=22:*", "--id", "d", "--", "run")
        rules = {r["id"]: r for r in self.dyn()}
        self.assertEqual(rules["d"]["any"], ["--publish=22:*"])
        self.assertTrue(rules["d"]["exact"])
        self.assertEqual(rules["d"]["argv"], ["run"])

    def test_validation_errors_leave_files_untouched(self):
        self.run_cli("allow", "gh", "--id", "keep")
        before = open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read()
        for args in (["allow", "sh"], ["allow", "gh", "--ttl", "10"], ["allow", "gh", "--ttl", "0m"], ["allow", "gh", "--ttl", "31d"],
                     ["allow", "gh", "--id", "bad id"], ["allow", "gh", "--id", "keep"], ["revoke", "nope"], ["allow", "gh", "x" * 200]):
            rc, _, err = self.run_cli(*args)
            self.assertNotEqual(rc, 0, args)
        self.assertEqual(open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read(), before)

    def test_revoke_of_static_rule_points_at_file(self):
        self.env.policy_file("10-static.json", [{"id": "st", "effect": "allow", "command": "gh"}])
        rc, _, err = self.run_cli("revoke", "st")
        self.assertEqual(rc, 2)
        self.assertIn("10-static.json", err)

    def test_refuses_to_modify_a_broken_policy_dir_file(self):
        with open(os.path.join(self.env.policy_dir, "10-bad.json"), "w") as fh:
            fh.write("{")
        rc, _, err = self.run_cli("allow", "gh")
        self.assertEqual(rc, 2)

    def test_expired_rules_are_pruned_on_write(self):
        self.run_cli("allow", "gh", "--ttl", "1m", "--id", "short")
        self.run_cli("allow", "glab", "--id", "second", now=NOW + dt.timedelta(minutes=5))
        self.assertEqual([r["id"] for r in self.dyn()], ["second"])

    def test_list_marks_expired_and_files(self):
        self.run_cli("allow", "gh", "--ttl", "1m", "--id", "short")
        _, out, _ = self.run_cli("list", now=NOW + dt.timedelta(minutes=5))
        self.assertIn("short", out)
        self.assertIn("(expired)", out)
        self.assertIn(policycli.DYNAMIC, out)

    def test_edit_validates_before_replacing(self):
        self.run_cli("allow", "gh", "--id", "one")

        def good(cmd):
            with open(cmd[1], "w") as fh:
                json.dump({"version": 1, "rules": [{"id": "edited", "effect": "deny", "command": "gh", "argv": ["api"]}]}, fh)
            return 0

        def bad(cmd):
            with open(cmd[1], "w") as fh:
                fh.write('{"version":1,"rules":[{"id":"x","effect":"allow","command":"gh","argv":[],"id":"y"}]}')
            return 0

        def failing(cmd):
            return 1

        before = open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read()
        for ed in (bad, failing):
            rc, _, _ = self.run_cli("edit", editor=ed)
            self.assertNotEqual(rc, 0)
            self.assertEqual(open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read(), before)
        rc, out, _ = self.run_cli("edit", editor=good)
        self.assertEqual(rc, 0)
        self.assertEqual([r["id"] for r in self.dyn()], ["edited"])

    def test_atomic_write_leaves_no_temp_files_and_never_a_partial_file(self):
        for i in range(5):
            self.run_cli("allow", "gh", "--id", "r%d" % i)
        names = os.listdir(self.env.policy_dir)
        self.assertFalse([n for n in names if n.endswith(".tmp")])
        mode = os.stat(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).st_mode & 0o777
        self.assertEqual(mode, 0o644)

    def test_write_failure_keeps_old_file(self):
        self.run_cli("allow", "gh", "--id", "one")
        before = open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read()
        real_replace = os.replace

        def boom(a, b):
            raise OSError("disk full")

        os.replace = boom
        try:
            rc, _, _ = self.run_cli("allow", "gh", "--id", "two")
        finally:
            os.replace = real_replace
        self.assertEqual(rc, 1)
        self.assertEqual(open(os.path.join(self.env.policy_dir, policycli.DYNAMIC)).read(), before)
        self.assertFalse([n for n in os.listdir(self.env.policy_dir) if n.endswith(".tmp")])

    def test_concurrent_writers_do_not_lose_updates(self):
        script = os.path.join(ROOT, "rx-policy")
        procs = []
        env = dict(os.environ, USER="dev")
        for i in range(10):
            procs.append(subprocess.Popen([sys.executable, "-I", "-S", script, "--config", self.env.cfg_path, "allow", "gh",
                                           "--id", "c%d" % i], env={"USER": "dev"}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
        for p in procs:
            _, e = p.communicate(timeout=60)
            self.assertEqual(p.returncode, 0, e)
        self.assertEqual(sorted(r["id"] for r in self.dyn()), sorted("c%d" % i for i in range(10)))
        policy.Policy.load(self.env.policy_dir, [os.getuid()])

    def test_lock_is_a_real_flock(self):
        import fcntl
        fd = os.open(os.path.join(self.env.policy_dir, ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        done = []
        t = threading.Thread(target=lambda: (self.run_cli("allow", "gh", "--id", "late"), done.append(1)))
        t.start()
        t.join(0.7)
        self.assertEqual(done, [], "rx-policy did not wait for the lock")
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
        t.join(10)
        self.assertEqual(done, [1])

    def test_policy_changes_are_audited(self):
        self.run_cli("allow", "gh", "--id", "au")
        self.run_cli("revoke", "au")
        lines = self.env.audit_lines()
        self.assertEqual([(l["kind"], l["action"]) for l in lines], [("policy", "add"), ("policy", "revoke")])
        self.assertEqual(lines[0]["rule"]["id"], "au")
        self.assertEqual(lines[0]["actor"], "dev")

    def test_ttl_parser(self):
        self.assertEqual(policycli.parse_ttl("90s"), dt.timedelta(seconds=90))
        self.assertEqual(policycli.parse_ttl("2h"), dt.timedelta(hours=2))
        for bad in ("", "10", "m", "-5m", "1.5h", "10 m", "1w", "99999999d"):
            with self.assertRaises(policycli.CliError):
                policycli.parse_ttl(bad)


class AuditTests(unittest.TestCase):
    def test_redaction_of_args(self):
        argv = ["docker", "run", "-e", "API_KEY=abc123", "--env=TOKEN=zzz", "--build-arg", "PW=hunter2",
                "--token", "ghp_" + "a" * 36, "--password=secret", "--var=NAME:value", "plain",
                "github_pat_" + "B" * 40, "glpat-" + "c" * 20, "Authorization: Bearer abcdefghijkl", "x=y",
                "https://user:p4ss@example.com/x", "AKIA" + "A" * 16, "sk-" + "d" * 30,
                "eyJhbGciOi.eyJzdWIiOiIx.abcdefg", "xoxb-" + "1" * 20]
        out = " ".join(audit.redact_argv(argv))
        for secret in ("abc123", "zzz", "hunter2", "ghp_aaaa", "secret", "value", "B" * 20, "c" * 20, "abcdefghijkl",
                       "p4ss", "AKIAAAAA", "ddddddddd", "eyJzdWIi", "xoxb-1111"):
            self.assertNotIn(secret, out, secret)
        for kept in ("plain", "docker", "run", "NAME:***", "API_KEY=***", "example.com"):
            self.assertIn(kept, out)

    def test_long_args_truncated(self):
        self.assertLess(len(audit.redact_argv(["a" * 5000])[0]), 600)

    def test_whole_entry_scrubbed_before_logging(self):
        env = Env(self)
        a = audit.Audit(audit.Audit.__init__ and __import__("rxlib.config", fromlist=["x"]).validate(env.config))
        warns = a.write({"argv": ["gh"], "note": "token ghp_" + "z" * 30})
        self.assertEqual(warns, [])
        self.assertNotIn("ghp_zzz", open(env.audit_file).read())
        self.assertNotIn("ghp_zzz", open(env.logger_log).read())

    def test_file_mode_is_0600_and_appends(self):
        env = Env(self)
        cfg = __import__("rxlib.config", fromlist=["x"]).validate(env.config)
        a = audit.Audit(cfg)
        a.write({"n": 1})
        a.write({"n": 2})
        self.assertEqual(os.stat(env.audit_file).st_mode & 0o777, 0o600)
        self.assertEqual([json.loads(l)["n"] for l in open(env.audit_file)], [1, 2])

    def test_low_free_space_skips_file_but_reports(self):
        env = Env(self, config={"audit_min_free_bytes": 1 << 50})
        cfg = __import__("rxlib.config", fromlist=["x"]).validate(env.config) if False else None
        from rxlib import config as c
        cfg = c.validate(dict(env.config, audit_min_free_bytes=1 << 40))
        warns = audit.Audit(cfg).write({"n": 1})
        self.assertTrue(any("low free space" in w for w in warns))
        self.assertFalse(os.path.exists(env.audit_file))
        self.assertTrue(os.path.exists(env.logger_log))          # journald copy still written

    def test_failures_are_warnings_not_exceptions(self):
        env = Env(self)
        from rxlib import config as c
        cfg = c.validate(dict(env.config, audit_file="/proc/x/a.jsonl", logger_bin="/nonexistent/logger"))
        warns = audit.Audit(cfg).write({"n": 1})
        self.assertEqual(len(warns), 2)

    def test_rate_limiter(self):
        env = Env(self)
        t = [1000.0]
        rl = audit.RateLimiter(os.path.join(env.root, "rl.json"), 2, lambda: t[0])
        self.assertEqual([rl.hit() for _ in range(5)], ["ok", "ok", "limited", "suppressed", "suppressed"])
        t[0] += 61
        self.assertEqual(rl.hit(), "ok")

    def test_rate_limiter_survives_garbage_state(self):
        env = Env(self)
        path = os.path.join(env.root, "rl.json")
        open(path, "w").write("not json")
        self.assertEqual(audit.RateLimiter(path, 5).hit(), "ok")
        self.assertEqual(audit.RateLimiter("/proc/nope/rl.json", 1).hit(), "ok")


if __name__ == "__main__":
    unittest.main()
