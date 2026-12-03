import json
import os
import shutil
import sys
import time
import unittest

from .helpers import DEFAULT_POLICY, Env, is_root


class BrokerFlowTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)

    def test_gh_runs_with_canonical_argv(self):
        r = self.env.argv("gh", "pr", "list", "-s", "open", "--limit=5", cwd=self.env.proj)
        self.assertEqual(r.trailer["code"], 0)
        self.assertEqual(r.body, b"fake-ok\n")
        self.assertEqual(self.env.calls(), [["gh", "pr", "list", "--state=open", "--limit=5"]])

    def test_exit_code_in_trailer_not_in_process_status(self):
        self.env.fake("gh", "exit 3\n")
        r = self.env.argv("gh", "pr", "list")
        self.assertEqual(r.rc, 0)
        self.assertEqual(r.trailer["code"], 3)
        self.assertFalse(r.trailer["denied"])

    def test_stderr_is_separate(self):
        self.env.fake("gh", "echo oops >&2\n")
        r = self.env.argv("gh", "pr", "list")
        self.assertIn(b"oops", r.err)
        self.assertNotIn(b"oops", r.out)

    def test_child_env_is_clean(self):
        self.env.fake("gh", 'env > %s/envdump\n' % self.env.root)
        self.env.call({"v": 1, "argv": ["gh", "pr", "list"]}, environ={"GH_TOKEN": "leak", "SSH_ORIGINAL_COMMAND": "id"})
        dump = open(os.path.join(self.env.root, "envdump")).read()
        self.assertNotIn("leak", dump)
        self.assertNotIn("RX_CONFIG", dump)
        self.assertNotIn("SSH_ORIGINAL_COMMAND", dump)
        self.assertIn("GIT_CONFIG_NOSYSTEM=1", dump)
        self.assertIn("GIT_CONFIG_VALUE_0=/dev/null", dump)
        self.assertIn("PATH=%s/bin:/usr/bin:/bin" % self.env.root, dump)

    def test_scratch_cwd_when_none_given(self):
        self.env.fake("gh", "pwd > %s/pwd\n" % self.env.root)
        self.env.argv("gh", "pr", "list")
        self.assertEqual(open(os.path.join(self.env.root, "pwd")).read().strip(), os.path.join(self.env.root, "scratch"))

    def test_cwd_is_project_dir(self):
        self.env.fake("gh", "pwd > %s/pwd\n" % self.env.root)
        self.env.argv("gh", "pr", "list", cwd=self.env.proj2)
        self.assertEqual(open(os.path.join(self.env.root, "pwd")).read().strip(), self.env.proj2)

    def test_cwd_outside_project_dirs_refused(self):
        for cwd in ("/", "/etc", os.path.dirname(self.env.proj), self.env.keys):
            r = self.env.argv("gh", "pr", "list", cwd=cwd)
            self.assertEqual(r.trailer["reason"], "path-denied", cwd)
        self.assertEqual(self.env.calls(), [])

    def test_cwd_symlink_to_outside_refused(self):
        os.makedirs(os.path.join(self.env.root, "outside"))
        os.symlink(os.path.join(self.env.root, "outside"), os.path.join(self.env.proj, "link"))
        r = self.env.argv("gh", "pr", "list", cwd=os.path.join(self.env.proj, "link"))
        self.assertEqual(r.trailer["reason"], "path-denied")
        self.assertEqual(self.env.calls(), [])

    def test_cwd_symlink_swap_after_check_does_not_escape(self):
        from rxlib.paths import PathPolicy
        pp = PathPolicy([self.env.proj], [])
        inside = os.path.join(self.env.proj, "d")
        outside = os.path.join(self.env.root, "outside")
        os.makedirs(inside)
        os.makedirs(outside)

        def swap():
            os.rename(inside, inside + ".moved")
            os.symlink(outside, inside)

        fd, real = pp.open_dir(inside, "cwd", _after_open=swap)
        self.addCleanup(os.close, fd)
        self.assertEqual(real, inside + ".moved")
        os.fchdir(fd)
        self.addCleanup(os.chdir, os.getcwd())
        self.assertEqual(os.getcwd(), inside + ".moved")      # the inode we validated, not the symlink target
        self.assertTrue(os.path.islink(inside))

    def test_dir_moved_outside_between_open_and_check_is_refused(self):
        from rxlib.errors import Refusal
        from rxlib.paths import PathPolicy
        pp = PathPolicy([self.env.proj], [])
        inside = os.path.join(self.env.proj, "e")
        os.makedirs(inside)
        outside = os.path.join(self.env.root, "outside")
        os.makedirs(outside)
        with self.assertRaises(Refusal):
            pp.open_dir(inside, "cwd", _after_open=lambda: os.rename(inside, os.path.join(outside, "e")))

    def test_unknown_commands_refused(self):
        for cmd in (["sh", "-c", "id"], ["bash"], ["zsh"], ["python3", "-c", "1"], ["python"], ["node", "-e", "1"],
                    ["perl", "-e", "1"], ["ruby"], ["env"], ["cat", "/etc/passwd"], ["cp", "a", "b"],
                    ["ssh", "host"], ["sudo", "id"], ["/usr/bin/docker", "ps"], ["../gh", "pr", "list"],
                    ["npx", "wrangler"], ["git", "log"], ["curl", "http://x"]):
            r = self.env.argv(*cmd)
            self.assertEqual(r.trailer["code"], 126, cmd)
            self.assertEqual(r.trailer["reason"], "grammar", cmd)
        self.assertEqual(self.env.calls(), [])

    def test_refusal_has_clear_stderr_and_no_stdout(self):
        r = self.env.argv("gh", "alias", "set", "x", "!id")
        self.assertEqual(r.body, b"")
        self.assertIn(b"rx: refused (grammar)", r.err)
        self.assertIn(b"gh alias", r.err)

    def test_output_cap_truncates_and_kills_group(self):
        self.env.config["max_output_bytes"] = 2048
        self.env.write_config()
        self.env.fake("gh", "yes AAAAAAAAAAAAAAAA\n")
        t0 = time.time()
        r = self.env.argv("gh", "pr", "list")
        self.assertLess(time.time() - t0, 10)
        self.assertTrue(r.trailer["truncated"])
        self.assertLessEqual(len(r.body), 2048 + 1)
        self.assertNotEqual(r.trailer["code"], 0)

    def test_timeout_kills_process_group(self):
        self.env.config["timeout_seconds"] = 1
        self.env.write_config()
        marker = os.path.join(self.env.root, "grandchild")
        self.env.fake("gh", "(sleep 3; echo alive > %s) &\nsleep 30\n" % marker)
        t0 = time.time()
        r = self.env.argv("gh", "pr", "list")
        self.assertLess(time.time() - t0, 8)
        self.assertEqual(r.trailer["code"], 124)
        self.assertTrue(r.trailer["truncated"])
        time.sleep(3.5)
        self.assertFalse(os.path.exists(marker), "grandchild survived the kill")

    def test_verb_timeout_override_applies(self):
        self.env.config["timeout_seconds"] = 1
        self.env.config["verb_timeouts"] = {"gh pr view": 5}
        self.env.write_config()
        self.env.fake("gh", "sleep 2\n")
        self.assertEqual(self.env.argv("gh", "pr", "view", "1").trailer["code"], 0)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 124)

    def test_missing_binary_is_clean_refusal(self):
        os.unlink(os.path.join(self.env.bin, "glab"))
        r = self.env.argv("glab", "mr", "list")
        self.assertEqual(r.trailer["reason"], "not-installed")

    def test_wrangler_dev_forced_loopback(self):
        r = self.env.argv("wrangler", "dev", "--port", "8790")
        self.assertEqual(r.trailer["code"], 0)
        self.assertEqual(self.env.calls()[-1], ["wrangler", "dev", "--port=8790", "--ip=127.0.0.1"])
        self.assertEqual(self.env.argv("wrangler", "dev", "--port=22").trailer["reason"], "grammar")
        self.assertEqual(self.env.argv("wrangler", "dev", "--ip=0.0.0.0").trailer["reason"], "grammar")

    def test_rate_limit(self):
        self.env.config["rate_limit_per_minute"] = 3
        self.env.write_config()
        res = [self.env.argv("gh", "pr", "list").trailer for _ in range(6)]
        self.assertEqual([t["code"] for t in res], [0, 0, 0, 126, 126, 126])
        self.assertEqual(res[3]["reason"], "rate-limited")
        self.assertEqual(len([c for c in self.env.calls()]), 3)
        reasons = [l.get("reason") for l in self.env.audit_lines()]
        self.assertEqual(reasons.count("rate-limited"), 1)       # floods are not logged line by line

    def test_audit_entry_and_journald_copy(self):
        self.env.argv("gh", "pr", "list", cwd=self.env.proj)
        line = self.env.audit_lines()[-1]
        self.assertEqual(line["argv"], ["gh", "pr", "list"])
        self.assertEqual(line["rule"], "default-gh")
        self.assertEqual(line["result"], "ok")
        self.assertEqual(line["verb"], "gh pr list")
        self.assertIn("duration_ms", line)
        self.assertIn("rx_ts" if False else "ts", line)
        self.assertIn("pr list", open(self.env.logger_log).read())

    def test_audit_has_denials_too(self):
        self.env.argv("gh", "api", "/user")
        line = self.env.audit_lines()[-1]
        self.assertEqual((line["result"], line["reason"], line["code"]), ("denied", "grammar", 126))

    def test_audit_failure_never_blocks(self):
        self.env.config["audit_file"] = "/proc/nope/audit.jsonl"
        self.env.config["logger_bin"] = "/nonexistent/logger"
        self.env.write_config()
        r = self.env.argv("gh", "pr", "list")
        self.assertEqual(r.trailer["code"], 0)
        self.assertIn(b"warning", r.err)

    def test_default_policy_allows_the_documented_set(self):
        for argv in (["gh", "pr", "list"], ["glab", "mr", "list"], ["wrangler", "whoami"], ["docker", "ps"],
                     ["docker", "images"], ["docker", "logs", "web"],
                     ["docker", "run", "--rm", "alpine", "echo", "hi"], ["docker", "exec", "web", "ls"]):
            r = self.env.argv(*argv)
            self.assertEqual(r.trailer["code"], 0, (argv, r.err))

    def test_bad_config_fails_closed(self):
        with open(self.env.cfg_path, "w") as fh:
            fh.write("{not json")
        r = self.env.argv("gh", "pr", "list")
        self.assertEqual(r.trailer["reason"], "config-invalid")
        self.assertEqual(r.trailer["code"], 126)
        os.chmod(self.env.cfg_path, 0o666)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "config-invalid")

    def test_broad_project_dir_in_config_fails_closed(self):
        for bad in ("/", "/u01", "/etc", "/home/dev"):
            self.env.config["project_dirs"] = [bad]
            self.env.write_config()
            self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "config-invalid", bad)

    def test_config_unknown_key_fails_closed(self):
        self.env.config["extra"] = 1
        self.env.write_config()
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "config-invalid")


class PolicyEnforcementTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)

    def test_default_deny_without_any_policy(self):
        os.unlink(os.path.join(self.env.policy_dir, "00-default.json"))
        r = self.env.argv("gh", "pr", "list")
        self.assertEqual(r.trailer["reason"], "policy-denied")
        self.assertEqual(self.env.calls(), [])

    def test_bad_policy_file_refuses_every_call(self):
        with open(os.path.join(self.env.policy_dir, "10-broken.json"), "w") as fh:
            fh.write('{"version":1,"rules":[{"id":"x"')
        for argv in (["gh", "pr", "list"], ["docker", "ps"], ["wrangler", "whoami"]):
            r = self.env.argv(*argv)
            self.assertEqual(r.trailer["reason"], "policy-invalid", argv)
            self.assertIn(b"10-broken.json", r.err)
        self.assertEqual(self.env.calls(), [])

    def test_invalid_rule_in_any_file_refuses_all(self):
        self.env.policy_file("10-bad.json", [{"id": "z", "effect": "maybe", "command": "gh"}])
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_regex_like_unknown_field_refused(self):
        self.env.policy_file("10-re.json", [{"id": "z", "effect": "allow", "command": "gh", "regex": ".*"}])
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_world_writable_policy_file_refuses_all(self):
        os.chmod(os.path.join(self.env.policy_dir, "00-default.json"), 0o666)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_untrusted_owner_refuses_all(self):
        self.env.config["policy_owner_uids"] = [os.getuid() + 4242]
        self.env.write_config()
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_symlinked_policy_file_refuses_all(self):
        real = os.path.join(self.env.root, "real.json")
        shutil.copy(DEFAULT_POLICY, real)
        os.symlink(real, os.path.join(self.env.policy_dir, "20-link.json"))
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_policy_dir_missing_refuses_all(self):
        shutil.rmtree(self.env.policy_dir)
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-invalid")

    def test_ping_still_answers_but_warns_when_policy_broken(self):
        with open(os.path.join(self.env.policy_dir, "10-broken.json"), "w") as fh:
            fh.write("{")
        r = self.env.call({"v": 1, "verb": "ping"})
        self.assertEqual(r.body, b"pong\n")
        self.assertIn(b"policy is invalid", r.err)

    def test_deny_wins_over_allow(self):
        self.env.policy_file("90-deny.json", [{"id": "no-pr", "effect": "deny", "command": "gh", "argv": ["pr", "list"]}])
        r = self.env.argv("gh", "pr", "list")
        self.assertEqual(r.trailer["reason"], "policy-denied")
        self.assertIn(b"no-pr", r.err)
        self.assertEqual(self.env.argv("gh", "pr", "view", "1").trailer["code"], 0)

    def test_deny_cannot_be_bypassed_by_flag_spelling(self):
        self.env.policy_file("90-deny.json", [{"id": "no-merge", "effect": "deny", "command": "gh", "argv": ["pr", "merge"]},
                                              {"id": "no-rm", "effect": "deny", "command": "docker", "argv": ["rm"]}])
        for argv in (["gh", "pr", "merge", "--squash", "1"], ["gh", "pr", "merge", "-s", "1"],
                     ["docker", "rm", "web"], ["docker", "container", "rm", "web"], ["docker", "rm", "-f", "web"]):
            self.assertEqual(self.env.argv(*argv).trailer["reason"], "policy-denied", argv)

    def test_expired_allow_is_ignored_and_future_allow_works(self):
        os.unlink(os.path.join(self.env.policy_dir, "00-default.json"))
        self.env.policy_file("10-a.json", [{"id": "old", "effect": "allow", "command": "gh", "argv": [], "expires_at": "2001-01-01T00:00:00Z"}])
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["reason"], "policy-denied")
        self.env.policy_file("10-a.json", [{"id": "new", "effect": "allow", "command": "gh", "argv": [], "expires_at": "2999-01-01T00:00:00Z"}])
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 0)

    def test_policy_change_applies_to_next_call_without_restart(self):
        os.unlink(os.path.join(self.env.policy_dir, "00-default.json"))
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 126)
        self.env.policy_file("10-live.json", [{"id": "live", "effect": "allow", "command": "gh", "argv": ["pr", "list"]}])
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 0)
        self.assertEqual(self.env.argv("gh", "pr", "view", "1").trailer["code"], 126)
        os.unlink(os.path.join(self.env.policy_dir, "10-live.json"))
        self.assertEqual(self.env.argv("gh", "pr", "list").trailer["code"], 126)

    def test_policy_allow_never_overrides_grammar(self):
        self.env.policy_file("10-all.json", [{"id": "all", "effect": "allow", "command": "docker", "argv": []}])
        for argv in (["docker", "run", "--privileged", "alpine"], ["docker", "run", "-v", "/etc:/h", "alpine"],
                     ["gh", "api", "/user"], ["docker", "plugin", "ls"]):
            self.assertIn(self.env.argv(*argv).trailer["reason"], ("refused-flag", "path-denied", "grammar"), argv)
        self.assertEqual(self.env.calls(), [])


if __name__ == "__main__":
    unittest.main()
