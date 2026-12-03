"""Regression tests for the review findings: swap-resistant paths, post-start checks, per-tool homes,
YAML subset, env_file, root-side environment, audit ordering, external networks, policy flags, ids,
Dockerfile scan, protected images, redaction, forge hosts, non-root users, availability."""
import io
import json
import os
import shutil
import subprocess
import sys
import unittest
from unittest import mock

from rxlib import audit, composecheck as cc, config as configmod, dockerd, dockerg, hostclis, poststart, policy
from rxlib.errors import Refusal
from rxlib.jsonio import trailer_line
from rxlib.paths import PathPolicy

from .helpers import ROOT, Env, is_root
from .test_compose import base
from .test_docker_grammar import DockerGrammarBase


# ---------------------------------------------------------------- C1
class StrictPathTests(DockerGrammarBase):
    def test_symlink_components_refused_everywhere_dockerd_resolves_paths(self):
        os.symlink(self.P + "/data", self.P + "/lnk")
        os.makedirs(self.P + "/data/sub")
        for args in (["run", "-v", self.P + "/lnk:/x", "alpine"], ["run", "-v", self.P + "/lnk/sub:/x", "alpine"],
                     ["run", "--mount", "type=bind,source=%s/lnk,target=/x" % self.P, "alpine"],
                     ["cp", "web:/x", self.P + "/lnk/"], ["cp", "web:/x", self.P + "/lnk/new"],
                     ["build", self.P + "/lnk"], ["compose", "-f", self.P + "/lnk/c.yml", "up"],
                     ["compose", "--project-directory", self.P + "/lnk", "up"]):
            with self.subTest(args=args):
                self.assertRefused(args, "path-denied")

    def test_dotdot_through_a_symlink_refused(self):
        os.symlink(self.P + "/data", self.P + "/lnk")
        self.assertRefused(["run", "-v", self.P + "/lnk/../app:/x", "alpine"], "path-denied")

    def test_world_writable_component_refused(self):
        os.makedirs(self.P + "/data/sub")
        os.chmod(self.P + "/data", 0o777)
        self.assertRefused(["run", "-v", self.P + "/data/sub:/x", "alpine"], "path-denied", text="world-writable")
        self.assertRefused(["run", "-v", self.P + "/data:/x", "alpine"], "path-denied", text="world-writable")
        os.chmod(self.P + "/data", 0o755)
        self.assertEqual(self.v("run", "-v", self.P + "/data/sub:/x", "alpine").verb, "run")

    def test_owner_rule(self):
        os.makedirs(self.P + "/data/sub")
        cfg = configmod.validate(dict(self.env.config, bind_owner_uids=[os.getuid() + 4242]))
        paths = PathPolicy(cfg.project_dirs, cfg.excluded_paths, cfg.bind_owner_uids)
        ctx = dockerg.DockerCtx(cfg, paths, self.P, None)
        with self.assertRaises(Refusal) as cm:
            dockerg.validate(["run", "-v", self.P + "/data:/x", "alpine"], ctx)
        self.assertIn("untrusted owner", cm.exception.message)
        cfg = configmod.validate(dict(self.env.config, bind_owner_uids=[os.getuid()]))
        ctx = dockerg.DockerCtx(cfg, PathPolicy(cfg.project_dirs, cfg.excluded_paths, cfg.bind_owner_uids), self.P, None)
        self.assertEqual(dockerg.validate(["run", "-v", self.P + "/data:/x", "alpine"], ctx).verb, "run")

    def test_flipping_component_is_caught_at_check_time(self):
        """The component is a symlink at check time: refused (the race after the check is documented)."""
        os.makedirs(self.P + "/sw")
        self.assertEqual(self.v("run", "-v", self.P + "/sw:/x", "alpine").verb, "run")
        shutil.rmtree(self.P + "/sw")
        os.symlink("/", self.P + "/sw")
        self.assertRefused(["run", "-v", self.P + "/sw:/x", "alpine"], "path-denied")

    def test_compose_model_paths_use_the_same_rule(self):
        os.symlink(self.P + "/data", self.P + "/lnk")
        paths = PathPolicy([self.env.proj], [self.env.keys])
        for mut in (lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": self.P + "/lnk", "target": "/x"}),
                    lambda m: m["services"]["web"].update(build={"context": self.P + "/lnk"}),
                    lambda m: m.update(secrets={"s": {"file": self.P + "/lnk/s"}}),
                    lambda m: m["services"]["web"].update(env_file=[self.P + "/lnk/e"])):
            m = base(self.P)
            mut(m)
            with self.assertRaises(Refusal):
                cc.validate_model(m, paths)


class PostStartTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(self.P + "/data")

    def fake(self, inspect_obj, ps_ids=""):
        with open(os.path.join(self.env.bin, "inspect.json"), "w") as fh:
            json.dump([inspect_obj], fh)
        self.env.fake("docker", '''
for a in "$@"; do case "$a" in --cidfile=*) echo abc123 > "${a#--cidfile=}";; esac; done
if [ "$1" = inspect ]; then cat %(b)s/inspect.json; exit 0; fi
if [ "$1" = ps ]; then echo "%(ids)s"; exit 0; fi
''' % {"b": self.env.bin, "ids": ps_ids})

    def rm_calls(self):
        return [c for c in self.env.calls() if c[:3] == ["docker", "rm", "-f"]]

    def test_problems_table(self):
        pp = PathPolicy([self.P], [])
        good = {"HostConfig": {"NetworkMode": "default"}, "Mounts": [{"Type": "bind", "Source": self.P + "/data", "Destination": "/d"}]}
        self.assertEqual(poststart.problems(good, pp), [])
        cases = [
            {"HostConfig": {"NetworkMode": "host"}}, {"HostConfig": {"NetworkMode": "container:x"}},
            {"HostConfig": {"Privileged": True}}, {"HostConfig": {"PidMode": "host"}}, {"HostConfig": {"IpcMode": "host"}},
            {"HostConfig": {"UsernsMode": "host"}}, {"HostConfig": {"CapAdd": ["SYS_ADMIN"]}},
            {"HostConfig": {"Devices": [{"PathOnHost": "/dev/sda"}]}}, {"HostConfig": {"SecurityOpt": ["seccomp=unconfined"]}},
            {"Mounts": [{"Type": "bind", "Source": "/", "Destination": "/h"}]},
            {"Mounts": [{"Type": "bind", "Source": "/etc", "Destination": "/h"}]},
            {"Mounts": [{"Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/s"}]},
            {"Mounts": [{"Type": "volume", "Source": "v", "Destination": "/var/run/docker.sock"}]},
        ]
        for c in cases:
            with self.subTest(c=c):
                self.assertTrue(poststart.problems(c, pp))

    def test_run_with_bad_recorded_mount_is_removed_and_reported(self):
        self.fake({"Id": "abc123", "HostConfig": {"NetworkMode": "default"},
                   "Mounts": [{"Type": "bind", "Source": "/", "Destination": "/h"}]})
        r = self.env.argv("docker", "run", "-d", "-v", self.P + "/data:/d", "alpine", cwd=self.P)
        self.assertEqual(r.trailer["reason"], "post-start-mismatch")
        self.assertTrue(r.trailer["denied"])
        self.assertEqual(self.rm_calls(), [["docker", "rm", "-f", "abc123"]])
        self.assertIn(b"removed after start", r.err)

    def test_run_on_host_network_or_privileged_is_removed(self):
        for hc in ({"NetworkMode": "host"}, {"Privileged": True}):
            self.fake({"Id": "abc123", "HostConfig": hc, "Mounts": []})
            r = self.env.argv("docker", "run", "alpine")
            self.assertEqual(r.trailer["reason"], "post-start-mismatch", hc)

    def test_create_is_checked_too(self):
        self.fake({"Id": "abc123", "HostConfig": {"Privileged": True}, "Mounts": []})
        self.assertEqual(self.env.argv("docker", "create", "alpine").trailer["reason"], "post-start-mismatch")

    def test_good_container_is_left_alone(self):
        self.fake({"Id": "abc123", "HostConfig": {"NetworkMode": "default"},
                   "Mounts": [{"Type": "bind", "Source": self.P + "/data", "Destination": "/d"}]})
        r = self.env.argv("docker", "run", "-d", "-v", self.P + "/data:/d", "alpine", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        self.assertEqual(self.rm_calls(), [])

    def test_compose_up_checks_project_containers(self):
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n")
        with open(os.path.join(self.env.bin, "compose.json"), "w") as fh:
            json.dump(base(self.P), fh)
        with open(os.path.join(self.env.bin, "inspect.json"), "w") as fh:
            json.dump([{"Id": "c1", "Name": "/p-web-1", "HostConfig": {"Privileged": True}, "Mounts": []}], fh)
        self.env.fake("docker", '''
case " $* " in *" config "*) cat %(b)s/compose.json; exit 0;; esac
if [ "$1" = inspect ]; then cat %(b)s/inspect.json; exit 0; fi
if [ "$1" = ps ]; then echo c1; exit 0; fi
''' % {"b": self.env.bin})
        r = self.env.argv("docker", "compose", "up", "-d", cwd=self.P)
        self.assertEqual(r.trailer["reason"], "post-start-mismatch")
        self.assertEqual(self.rm_calls(), [["docker", "rm", "-f", "c1"]])


# ---------------------------------------------------------------- C2
class ToolHomeTests(unittest.TestCase):
    def test_each_tool_gets_its_own_home_and_config_dirs(self):
        env = Env(self)
        dump = os.path.join(env.root, "env-%s")
        for tool, args in (("gh", ["pr", "list"]), ("glab", ["mr", "list"]), ("wrangler", ["whoami"])):
            env.fake(tool, "env > %s\n" % (dump % tool))
            self.assertEqual(env.argv(tool, *args).trailer["code"], 0)
        seen = {}
        for tool in ("gh", "glab", "wrangler"):
            seen[tool] = dict(l.split("=", 1) for l in open(dump % tool).read().splitlines() if "=" in l)
        home = os.path.join(env.root, "home")
        self.assertEqual(seen["gh"]["HOME"], home + "/gh")
        self.assertEqual(seen["gh"]["GH_CONFIG_DIR"], home + "/gh/config")
        self.assertEqual(seen["glab"]["HOME"], home + "/glab")
        self.assertEqual(seen["glab"]["GLAB_CONFIG_DIR"], home + "/glab/config")
        self.assertEqual(seen["wrangler"]["HOME"], home + "/wrangler")
        self.assertEqual(seen["wrangler"]["XDG_CONFIG_HOME"], home + "/wrangler/.config")
        for tool, other in (("wrangler", "gh"), ("wrangler", "glab"), ("gh", "glab"), ("glab", "gh")):
            self.assertNotIn(home + "/" + other, " ".join(seen[tool].values()), (tool, other))
        self.assertNotIn("GLAB_CONFIG_DIR", seen["gh"])
        self.assertNotIn("GH_CONFIG_DIR", seen["wrangler"])
        for tool in seen:
            self.assertEqual(seen[tool]["GIT_CONFIG_GLOBAL"], "/dev/null")
            self.assertEqual(os.stat(home + "/" + tool).st_mode & 0o777, 0o700)


# ---------------------------------------------------------------- H1 / H2
BYPASS = {
    "quoted key": ('"include":\n  - /etc/x.yml\nservices: {}\n', ("compose-denied",)),
    "single quoted key": ("'extends': x\n", ("compose-denied",)),
    "tag": ("!!str include:\n  - x\n", ("compose-unsupported-yaml",)),
    "tag reset": ("services:\n  web:\n    ports: !reset []\n", ("compose-unsupported-yaml",)),
    "anchor key": ("&k include:\n  - x\n", ("compose-unsupported-yaml",)),
    "anchor def": ("x-a: &a\n  image: x\nservices:\n  web: *a\n", ("compose-unsupported-yaml",)),
    "merge key": ("services:\n  web:\n    <<: *a\n", ("compose-unsupported-yaml",)),
    "explicit key": ("? include\n: [x]\n", ("compose-unsupported-yaml",)),
    "explicit key in list": ("- ? include\n  : x\n", ("compose-unsupported-yaml",)),
    "multiline escaped key": ('"inc\\\n lude":\n  - x\n', ("compose-unsupported-yaml",)),
    "hex escape": ('"\\x69nclude": x\n', ("compose-unsupported-yaml",)),
    "BOM": ("\ufeffinclude:\n  - x\n", ("compose-unsupported-yaml",)),
    "BOM plus extends": ("\ufeffservices:\n  web:\n    extends: {file: x}\n", ("compose-unsupported-yaml",)),
    "tab": ("services:\n\tweb: {}\n", ("compose-unsupported-yaml",)),
    "cyrillic lookalike": ("\u0456nclude:\n  - x\n", ("compose-unsupported-yaml",)),
    "NUL-ish control": ("services: {}\x07\n", ("compose-unsupported-yaml",)),
    "bare CR": ("services: {}\rinclude: x\n", ("compose-unsupported-yaml",)),
    "flow key": ("{include: [x]}\n", ("compose-denied",)),
    "flow nested extends": ("services: {web: {extends: {file: a, service: b}}}\n", ("compose-denied",)),
    "flow comma key": ("services: {web: {image: a, extends: b}}\n", ("compose-denied",)),
    "space before colon": ("include :\n  - a\n", ("compose-denied",)),
    "list item key": ("- extends: a\n", ("compose-denied",)),
    "upper case": ("INCLUDE:\n  - a\n", ("compose-denied",)),
}


class YamlSubsetTests(unittest.TestCase):
    def test_every_bypass_spelling_is_refused(self):
        for label, (text, reasons) in BYPASS.items():
            with self.subTest(label):
                with self.assertRaises(Refusal) as cm:
                    cc.scan_raw_compose(text)
                self.assertIn(cm.exception.reason, reasons)

    def test_plain_files_pass(self):
        cc.scan_raw_compose("services:\n  web:\n    image: nginx:1\n    command: echo hi!\n    environment:\n      A: b\n")


class EnvFileTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        self.paths = PathPolicy([self.P], [self.env.keys])
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n")

    def check(self, text):
        cc.check_env_files(text, self.P, self.paths)

    def test_outside_paths_refused_in_every_form(self):
        for body in ("    env_file: /etc/shadow\n", "    env_file: ../../etc/x\n", "    env_file:\n      - /etc/passwd\n",
                     "    env_file:\n    - /etc/passwd\n", "    env_file:\n      - path: /etc/x\n        required: false\n",
                     "    env_file: [/etc/a, b.env]\n", "    env_file: '/etc/shadow'\n", '    env_file: "/etc/shadow"\n',
                     "    env_file: %s/keys/id\n" % self.P):
            with self.subTest(body=body):
                with self.assertRaises(Refusal):
                    self.check("services:\n  web:\n    image: x\n" + body)

    def test_uncheckable_values_refused(self):
        for body in ("    env_file: ${X}/e\n", "    env_file: {path: /etc/x}\n", "    env_file: [a,\n      b]\n"):
            with self.subTest(body=body):
                with self.assertRaises(Refusal) as cm:
                    self.check("services:\n  web:\n    image: x\n" + body)
                self.assertEqual(cm.exception.reason, "compose-unsupported-yaml")

    def test_inside_paths_pass(self):
        self.check("services:\n  web:\n    image: x\n    env_file:\n      - .env\n      - path: sub/e.env\n")
        self.check("services:\n  web:\n    image: x\n    env_file: [a.env]\n    ports: ['80']\n")

    def test_refused_before_compose_config_runs_and_flags_are_safe(self):
        env = self.env
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n    env_file: /etc/shadow\n")
        r = env.argv("docker", "compose", "up", cwd=self.P)
        self.assertEqual(r.trailer["code"], 126)
        self.assertEqual([c for c in env.calls() if c[:2] == ["docker", "compose"]], [])
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n")
        with open(os.path.join(env.bin, "compose.json"), "w") as fh:
            json.dump(base(self.P), fh)
        env.fake("docker", '''if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi
if [ "$1" = ps ]; then exit 0; fi
case " $* " in *" config "*) env > %(b)s/cfgenv; cat %(b)s/compose.json; exit 0;; esac
''' % {"b": env.bin})
        os.environ["COMPOSE_FILE"] = "/etc/evil.yml"
        self.addCleanup(os.environ.pop, "COMPOSE_FILE", None)
        r = env.argv("docker", "compose", "up", "-d", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        cfg_call = [c for c in env.calls() if "config" in c][0]
        self.assertIn("--no-env-resolution", cfg_call)
        self.assertEqual(cfg_call[cfg_call.index("--env-file") + 1], "/dev/null")
        dump = open(os.path.join(env.bin, "cfgenv")).read()
        self.assertNotIn("COMPOSE_", dump)
        self.assertNotIn("DOCKER_HOST", dump)


# ---------------------------------------------------------------- H3
class RootSideEnvTests(unittest.TestCase):
    def test_docker_is_launched_with_root_owned_home_and_no_git_config(self):
        env = Env(self)
        env.fake("docker", '''if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi
env > %s/denv; pwd > %s/dpwd
''' % (env.root, env.root))
        self.assertEqual(env.argv("docker", "ps").trailer["code"], 0)
        dump = dict(l.split("=", 1) for l in open(os.path.join(env.root, "denv")).read().splitlines() if "=" in l)
        dhome = os.path.join(env.root, "dhome")
        self.assertEqual(dump["HOME"], dhome)
        self.assertEqual(dump["XDG_CONFIG_HOME"], dhome + "/xdg")
        self.assertEqual(dump["GIT_CONFIG_GLOBAL"], "/dev/null")
        self.assertEqual(dump["GIT_CONFIG_SYSTEM"], "/dev/null")
        self.assertEqual(dump["DOCKER_CONFIG"], os.path.join(env.root, "dc"))
        self.assertNotEqual(dump["HOME"], os.path.join(env.root, "home"))
        self.assertEqual(open(os.path.join(env.root, "dpwd")).read().strip(), dhome)     # never the rxuser scratch dir

    @unittest.skipIf(is_root(), "needs a non-root test user")
    def test_root_instance_refuses_a_home_other_users_own(self):
        env = Env(self)
        cfg = configmod.validate(env.config)
        with mock.patch.object(os, "geteuid", return_value=0):
            with self.assertRaises(Refusal) as cm:
                dockerd.docker_env(cfg)
        self.assertEqual(cm.exception.reason, "config-invalid")
        with mock.patch.object(os, "geteuid", return_value=0):
            with self.assertRaises(Refusal):
                dockerd.require_root_owned(os.path.join(env.root, "dc"))


# ---------------------------------------------------------------- H4
class AuditOrderTests(unittest.TestCase):
    def test_intent_record_precedes_execution_and_result_follows(self):
        env = Env(self)
        env.fake("gh", 'cp %s %s/audit-at-exec 2>/dev/null\n' % (env.audit_file, env.root))
        env.argv("gh", "pr", "list", cwd=env.proj)
        during = open(os.path.join(env.root, "audit-at-exec")).read()
        self.assertIn('"kind":"start"', during)
        self.assertNotIn('"kind":"call"', during)
        kinds = [l["kind"] for l in env.audit_lines()]
        self.assertEqual(kinds, ["start", "call"])
        start = env.audit_lines()[0]
        self.assertEqual((start["argv"], start["cwd"]), (["gh", "pr", "list"], env.proj))
        self.assertIn("key_id", start)

    def test_refusals_are_not_announced_as_starts(self):
        env = Env(self)
        env.argv("gh", "api", "/user")
        self.assertEqual([l["kind"] for l in env.audit_lines()], ["call"])

    def test_client_hanging_up_still_leaves_a_result_record(self):
        env = Env(self)

        class Gone(io.BytesIO):
            def write(self, b):
                raise BrokenPipeError()

        from rxlib import broker
        with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", env.cfg_path):
            rc = broker.main([], io.BytesIO(json.dumps({"v": 1, "argv": ["gh", "pr", "list"]}).encode()), Gone(), io.BytesIO(),
                             {"RX_CONFIG": env.cfg_path})
        self.assertEqual(rc, 0)
        lines = env.audit_lines()
        self.assertEqual([l["kind"] for l in lines], ["start", "call"])
        self.assertEqual(env.calls() and len(env.calls()), 1)

    def test_closed_stdout_pipe_in_a_real_process(self):
        env = Env(self)
        if is_root():
            self.skipTest("root ignores RX_CONFIG")
        p = subprocess.Popen([sys.executable, "-I", "-S", os.path.join(ROOT, "rx")], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"RX_CONFIG": env.cfg_path})
        p.stdout.close()
        p.stdin.write(json.dumps({"v": 1, "argv": ["gh", "pr", "list"]}).encode())
        p.stdin.close()
        p.stderr.read()
        p.stderr.close()
        self.assertEqual(p.wait(timeout=30), 0)
        self.assertEqual([l["kind"] for l in env.audit_lines()], ["start", "call"])


# ---------------------------------------------------------------- H5
class ExternalNetworkTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.paths = PathPolicy([self.env.proj], [])
        self.cfg = configmod.validate(dict(self.env.config, compose_external_networks=["shared-net"]))

    def model(self, nets):
        m = base(self.env.proj)
        m["networks"] = nets
        return m

    def test_host_like_networks_refused(self):
        for nets in ({"default": {"external": True, "name": "host"}}, {"default": {"external": True, "name": "none"}},
                     {"default": {"external": True, "name": "bridge"}}, {"host": {"external": True}},
                     {"default": {"name": "host"}}, {"default": {"external": True, "name": "container:abc"}},
                     {"default": {"external": True, "name": "service:x"}},
                     {"default": {"external": True, "name": "host"}, "x": {}},
                     {"default": {"external": True}}, {"default": {"external": True, "name": "other-net"}},
                     {"default": {"external": {"name": "host"}, "name": "host"}}):
            with self.subTest(nets=nets):
                with self.assertRaises(Refusal):
                    cc.validate_model(self.model(nets), self.paths, self.cfg)

    def test_allowlisted_external_network_passes(self):
        cc.validate_model(self.model({"default": {"external": True, "name": "shared-net"}}), self.paths, self.cfg)
        cc.validate_model(self.model({"default": {"driver": "bridge"}}), self.paths, self.cfg)
        with self.assertRaises(Refusal):             # default allowlist is empty
            cc.validate_model(self.model({"default": {"external": True, "name": "shared-net"}}), self.paths,
                              configmod.validate(self.env.config))


# ---------------------------------------------------------------- M1
class PolicyFlagOrderTests(unittest.TestCase):
    def rule(self, id, effect, argv, **kw):
        d = {"id": id, "effect": effect, "command": "docker", "argv": argv}
        d.update(kw)
        return d

    def test_deny_flag_rule_is_not_dodged_by_flag_order(self):
        p = policy.Policy([self.rule("a", "allow", []), self.rule("d", "deny", ["run", "--volume=*"])])
        for toks in (["run", "--volume=/x:/y", "alpine"], ["run", "--name=x", "--volume=/x:/y", "alpine"],
                     ["run", "--rm", "--name=x", "--detach", "--volume=/x:/y", "alpine", "sh"]):
            self.assertFalse(p.decide("docker", toks).allowed, toks)
        self.assertTrue(p.decide("docker", ["run", "--name=x", "alpine"]).allowed)
        self.assertTrue(p.decide("docker", ["ps"]).allowed)

    def test_words_stay_ordered_prefix_and_exact_counts(self):
        p = policy.Policy([self.rule("a", "allow", ["run", "alpine"])])
        self.assertTrue(p.decide("docker", ["run", "--rm", "alpine", "sh"]).allowed)
        self.assertFalse(p.decide("docker", ["run", "--rm", "nginx"]).allowed)
        self.assertFalse(p.decide("docker", ["alpine", "run"]).allowed)
        e = policy.Policy([self.rule("a", "allow", ["run", "--rm"], exact=True)])
        self.assertTrue(e.decide("docker", ["run", "--rm"]).allowed)
        self.assertFalse(e.decide("docker", ["run", "--rm", "--detach"]).allowed)
        self.assertFalse(e.decide("docker", ["run", "--rm", "alpine"]).allowed)

    def test_allow_with_flag_pattern_needs_that_flag(self):
        p = policy.Policy([self.rule("a", "allow", ["run", "--network=mynet"])])
        self.assertTrue(p.decide("docker", ["run", "--rm", "--network=mynet", "x"]).allowed)
        self.assertFalse(p.decide("docker", ["run", "--rm", "x"]).allowed)


# ---------------------------------------------------------------- M2
class ContainerIdTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        self.full = "f" * 64

    def calls(self, verb):
        return [c for c in self.env.calls() if c[:2] == ["docker", verb]]

    def test_names_are_replaced_by_full_ids(self):
        self.env.fake("docker", '''if [ "$1" = inspect ]; then echo '{"Id":"%s","Name":"/web","Mounts":[]}'; exit 0; fi
''' % self.full)
        r = self.env.argv("docker", "stop", "-t", "5", "web")
        self.assertEqual(r.trailer["code"], 0, r.err)
        self.assertEqual(self.calls("stop"), [["docker", "stop", "--time=5", self.full]])
        self.env.argv("docker", "cp", "web:/etc/hosts", self.P + "/", cwd=self.P)
        self.assertEqual(self.calls("cp")[-1][2], self.full + ":/etc/hosts")
        self.env.argv("docker", "exec", "web", "web", "ls")
        self.assertEqual(self.calls("exec")[-1][2:4], [self.full, "web"])

    def test_container_renamed_to_a_protected_name_between_checks_is_refused(self):
        counter = os.path.join(self.env.bin, "n")
        self.env.fake("docker", '''if [ "$1" = inspect ]; then
  n=$(cat %(c)s 2>/dev/null || echo 0); n=$((n+1)); echo $n > %(c)s
  if [ $n -ge 3 ]; then name=/remotecli-remote; else name=/web; fi
  echo '{"Id":"%(f)s","Name":"'$name'","Mounts":[]}'; exit 0
fi
''' % {"c": counter, "f": self.full})
        r = self.env.argv("docker", "rm", "-f", "web")
        self.assertEqual(r.trailer["reason"], "protected")
        self.assertEqual(self.calls("rm"), [])

    def test_compose_project_owning_a_protected_container_is_refused(self):
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n")
        with open(os.path.join(self.env.bin, "compose.json"), "w") as fh:
            json.dump(base(self.P), fh)
        self.env.fake("docker", '''case " $* " in *" config "*) cat %(b)s/compose.json; exit 0;; esac
if [ "$1" = ps ]; then echo cid1; exit 0; fi
if [ "$1" = inspect ]; then echo '{"Id":"cid1","Name":"/remotecli-remote","Mounts":[]}'; exit 0; fi
''' % {"b": self.env.bin})
        for sub in (["down"], ["stop"], ["restart"], ["rm", "-f"], ["up", "-d", "--force-recreate"], ["up", "-d", "--remove-orphans"]):
            r = self.env.argv("docker", "compose", "-p", "owner", *sub, cwd=self.P)
            self.assertEqual(r.trailer["reason"], "protected", sub)
        self.assertEqual([c for c in self.calls("compose") if "config" not in c], [])
        self.assertEqual(self.env.argv("docker", "compose", "-p", "owner", "ps", cwd=self.P).trailer["code"], 0)


# ---------------------------------------------------------------- M3
class DockerfileScanTests(unittest.TestCase):
    def test_bom_and_comment_inside_continuation(self):
        for text in ("\ufeff# syntax=docker/dockerfile:1\nFROM a\n",
                     "FROM a\nRUN \\\n# a comment\n  --mount=type=bind,source=/,target=/h id\n",
                     "FROM a\nRUN \\\n\n  --security=insecure id\n", "FROM a\nRUN \\\n  # c1\n  # c2\n  --network=host id\n",
                     "FROM a\nONBUILD RUN \\\n#x\n --mount=type=secret,id=a id\n"):
            with self.subTest(text=text):
                with self.assertRaises(Refusal):
                    cc.scan_dockerfile(text)
        cc.scan_dockerfile("FROM a\nRUN echo hi \\\n# note\n  && echo there\n")

    def test_compose_build_dockerfile_paths(self):
        env = Env(self)
        paths = PathPolicy([env.proj], [])
        for df in ("/etc/passwd", "../x", "a/../../x", "https://e.x/Dockerfile"):
            m = base(env.proj)
            m["services"]["web"]["build"] = {"context": env.proj, "dockerfile": df}
            with self.assertRaises(Refusal):
                cc.validate_model(m, paths)

    def test_compose_build_dockerfile_on_disk_is_scanned(self):
        env = Env(self)
        P = env.proj
        os.makedirs(P + "/app")
        with open(P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    build: ./app\n")
        with open(P + "/app/Dockerfile", "w") as fh:
            fh.write("FROM a\nRUN --mount=type=bind,source=/,target=/h id\n")
        model = base(P)
        model["services"]["web"]["build"] = {"context": P + "/app", "dockerfile": "Dockerfile"}
        with open(os.path.join(env.bin, "compose.json"), "w") as fh:
            json.dump(model, fh)
        env.fake("docker", '''case " $* " in *" config "*) cat %(b)s/compose.json; exit 0;; esac
if [ "$1" = ps ]; then exit 0; fi
if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi
''' % {"b": env.bin})
        r = env.argv("docker", "compose", "up", "--build", cwd=P)
        self.assertEqual(r.trailer["reason"], "dockerfile-denied")
        with open(P + "/app/Dockerfile", "w") as fh:
            fh.write("FROM a\nRUN echo ok\n")
        self.assertEqual(env.argv("docker", "compose", "up", "--build", cwd=P).trailer["code"], 0)


# ---------------------------------------------------------------- M4
class ProtectedImageTests(DockerGrammarBase):
    def test_protected_images(self):
        for args in (["tag", "alpine", "remotecli:1.0"], ["tag", "alpine", "ghcr.io/o/remotecli:latest"],
                     ["image", "tag", "alpine", "cloudcli-remote:x"], ["rmi", "remotecli:1.0"], ["rmi", "-f", "alpine", "remotecli"],
                     ["image", "rm", "ghcr.io/o/remotecli:1"], ["image", "prune", "-a"], ["image", "prune", "--all", "-f"]):
            with self.subTest(args=args):
                self.assertRefused(args, "protected")
        for args in (["tag", "remotecli:1", "backup:1"], ["tag", "alpine", "mine:1"], ["rmi", "alpine"], ["image", "prune"],
                     ["image", "prune", "-f"]):
            self.assertTrue(self.v(*args).verb)

    def test_empty_list_disables_it(self):
        self.cfg = configmod.validate(dict(self.env.config, protected_images=[]))
        self.assertTrue(self.v("image", "prune", "-a").verb)
        self.assertTrue(self.v("rmi", "remotecli:1").verb)


# ---------------------------------------------------------------- M5
class RedactionGapTests(unittest.TestCase):
    def test_gaps(self):
        r = audit.redact_argv
        self.assertNotIn("value1", " ".join(r(["wrangler", "deploy", "--var", "NAME:value1"])))
        self.assertNotIn("value1", " ".join(r(["wrangler", "deploy", "--var=NAME:value1"])))
        self.assertNotIn("value1", " ".join(r(["wrangler", "deploy", "--define", "A:value1"])))
        self.assertEqual(r(["wrangler", "kv", "key", "put", "mykey", "topsecret"])[5], "***")
        self.assertEqual(r(["wrangler", "kv", "key", "put", "mykey", "topsecret", "--binding=B"])[5], "***")
        self.assertEqual(r(["wrangler", "kv", "key", "put", "--binding=B", "mykey", "topsecret"])[6], "***")
        self.assertEqual(r(["wrangler", "kv", "key", "get", "mykey"]), ["wrangler", "kv", "key", "get", "mykey"])
        for arg in ("Authorization: Basic dXNlcjpwYXNzd29yZA==", "curl -H 'Authorization: Bearer abcdef123456'",
                    "authorization=token supersecretvalue", "Basic dXNlcjpwYXNzd29yZA=="):
            out = r(["x", arg])[1]
            for leak in ("dXNlcjpwYXNz", "abcdef123456", "supersecretvalue"):
                self.assertNotIn(leak, out, arg)
        for arg in ("-eFOO=sekret", "-ePW=sekret", "-eFOO=sekret,bar"):
            self.assertNotIn("sekret", r(["docker", "run", arg, "alpine"])[2], arg)
        self.assertEqual(r(["docker", "run", "-eFOO=sekret"])[2], "-eFOO=***")

    def test_gaps_reach_the_audit_file(self):
        env = Env(self)
        env.argv("docker", "run", "-eFOO=sekret", "-p8080:80", "--var", "N:v", "alpine")     # refused, still audited
        self.assertNotIn("sekret", open(env.audit_file).read())
        self.assertNotIn("sekret", open(env.logger_log).read())


# ---------------------------------------------------------------- M6
class ForgeHostTests(unittest.TestCase):
    def v(self, tool, *a, **cfg):
        c = configmod.validate(dict(Env.__new__(Env).__dict__ if False else {}, **cfg)) if cfg else None
        return hostclis.validate(tool, list(a), (8787, 8799), c)

    def test_repo_and_urls(self):
        for tool, args in (("gh", ["pr", "list", "-R", "evil.example/o/r"]), ("gh", ["pr", "list", "--repo=http://x/o/r"]),
                           ("gh", ["pr", "list", "-R", "o"]), ("gh", ["pr", "list", "-R", "o/r/x/y"]),
                           ("gh", ["pr", "list", "-R", "o/r;id"]), ("gh", ["pr", "view", "https://evil.com/o/r/pull/1"]),
                           ("gh", ["pr", "view", "http://github.com/o/r/pull/1"]), ("gh", ["pr", "view", "https://github.com.evil.com/o/r/pull/1"]),
                           ("gh", ["pr", "view", "https://user@github.com/o/r/pull/1"]), ("gh", ["pr", "view", "ftp://github.com/x"]),
                           ("glab", ["mr", "list", "-R", "evil.example/g/p"]), ("glab", ["mr", "view", "https://evil.com/g/p/-/merge_requests/1"]),
                           ("gh", ["repo", "view", "https://evil.com/o/r"])):
            with self.subTest(args=args):
                with self.assertRaises(Refusal):
                    self.v(tool, *args)
        for tool, args in (("gh", ["pr", "list", "-R", "o/r"]), ("gh", ["pr", "list", "-R", "github.com/o/r"]),
                           ("gh", ["pr", "view", "https://github.com/o/r/pull/1"]), ("gh", ["pr", "view", "feature/x"]),
                           ("glab", ["mr", "list", "-R", "gitlab.com/g/p"]), ("glab", ["mr", "view", "5", "-R", "g/p"])):
            self.assertTrue(self.v(tool, *args).verb)

    def test_host_allowlist_is_configurable(self):
        c = configmod.validate({"forge_hosts": ["git.example.org"]})
        self.assertTrue(hostclis.validate("gh", ["pr", "list", "-R", "git.example.org/o/r"], None, c).verb)
        with self.assertRaises(Refusal):
            hostclis.validate("gh", ["pr", "list", "-R", "github.com/o/r"], None, c)

    def test_templating_flags_off_by_default(self):
        for args in (["pr", "list", "--jq", ".[]"], ["pr", "list", "-q", ".[]"], ["pr", "view", "1", "--template", "{{.}}"],
                     ["pr", "view", "1", "-t", "x"] if False else ["issue", "view", "1", "-t", "x"],
                     ["repo", "view", "--jq=.name"]):
            with self.subTest(args=args):
                with self.assertRaises(Refusal):
                    hostclis.validate("gh", args, None, configmod.validate({}))
        on = configmod.validate({"allow_output_templating": True})
        self.assertTrue(hostclis.validate("gh", ["pr", "list", "--jq", ".[]"], None, on).verb)
        self.assertTrue(hostclis.validate("gh", ["pr", "create", "-t", "title"], None, configmod.validate({})).verb)   # -t is --title here


# ---------------------------------------------------------------- M7
class NonRootTests(DockerGrammarBase):
    def test_option_off_by_default_and_on_when_asked(self):
        self.assertTrue(self.v("run", "alpine").verb)
        self.assertTrue(self.v("exec", "web", "ls").verb)
        self.cfg = configmod.validate(dict(self.env.config, require_nonroot_user=True))
        for args in (["run", "alpine"], ["create", "alpine"], ["exec", "web", "ls"], ["run", "--user=0", "alpine"],
                     ["run", "--user", "root", "alpine"]):
            with self.subTest(args=args):
                self.assertRefused(args)
        self.assertTrue(self.v("run", "--user", "1000", "alpine").verb)
        self.assertTrue(self.v("exec", "-u", "app", "web", "ls").verb)

    def test_compose_services_need_a_user_when_on(self):
        paths = PathPolicy([self.env.proj], [])
        on = configmod.validate(dict(self.env.config, require_nonroot_user=True))
        m = base(self.P)
        for user in (None, "root", "0", "0:0", ""):
            m["services"]["web"].pop("user", None)
            if user is not None:
                m["services"]["web"]["user"] = user
            with self.assertRaises(Refusal):
                cc.validate_model(m, paths, on)
            cc.validate_model(m, paths, configmod.validate(self.env.config))
        m["services"]["web"]["user"] = "1000:1000"
        cc.validate_model(m, paths, on)


# ---------------------------------------------------------------- M8
class AvailabilityTests(unittest.TestCase):
    def test_ping_is_rate_limited_and_spawns_nothing(self):
        env = Env(self, config={"rate_limit_per_minute": 3})
        res = [env.call({"v": 1, "verb": "ping"}).trailer for _ in range(3)]
        self.assertEqual([t["code"] for t in res], [0, 0, 0])
        self.assertFalse(os.path.exists(env.logger_log), "ping must not spawn logger")
        self.assertFalse(os.path.exists(env.audit_file))
        over = [env.call({"v": 1, "verb": "ping"}).trailer for _ in range(2)]
        self.assertEqual([t["code"] for t in over], [126, 126])
        self.assertEqual(over[0]["reason"], "rate-limited")

    @unittest.skipIf(is_root(), "root ignores RX_CONFIG")
    def test_stalled_stdin_is_cut_off(self):
        import time
        env = Env(self, config={"stdin_timeout_seconds": 1})
        p = subprocess.Popen([sys.executable, "-I", "-S", os.path.join(ROOT, "rx")], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"RX_CONFIG": env.cfg_path})
        t0 = time.time()
        out, err = p.communicate(timeout=20) if False else (None, None)
        p.stdin.write(b'{"v":1,')           # never finished, never closed
        p.stdin.flush()
        out = p.stdout.read()
        p.wait(timeout=20)
        self.assertLess(time.time() - t0, 10)
        self.assertIn(b'"reason":"bad-request"', out)
        self.assertEqual(p.returncode, 0)
        p.stdin.close(); p.stdout.close(); p.stderr.close()

    def test_trailer_reason_is_capped(self):
        line = trailer_line(126, True, False, "x" * 5000)
        reason = json.loads(line.split(b"@@RX-EXIT@@", 1)[1])["reason"]
        self.assertLessEqual(len(reason), 200)

    def test_low_space_is_loud_in_the_journal_but_calls_still_run(self):
        env = Env(self, config={"audit_min_free_bytes": 1 << 40})
        r = env.argv("gh", "pr", "list")
        self.assertEqual(r.trailer["code"], 0)
        self.assertIn(b"low free space", r.err)
        self.assertIn("crit", open(env.logger_log).read())
        self.assertIn("audit-warning", open(env.logger_log).read())

    def test_config_excluded_paths_are_merged_never_replaced(self):
        for bad in ("/etc/x", "/home/dev/p", "/var/lib/docker/v", "/root/p", "/proc/x"):
            with self.assertRaises(Exception, msg=bad):
                configmod.validate({"project_dirs": [bad], "excluded_paths": []})
        cfg = configmod.validate({"project_dirs": ["/srv/a"], "excluded_paths": ["/srv/a/keys"]})
        self.assertIn("/etc", cfg.excluded_paths)
        self.assertIn("/srv/a/keys", cfg.excluded_paths)

    @unittest.skipIf(is_root(), "root ignores --config refusal test")
    def test_rx_policy_refuses_config_option_as_root(self):
        from rxlib import policycli
        env = Env(self)
        err = io.StringIO()
        with mock.patch.object(os, "geteuid", return_value=0):
            rc = policycli.main(["--config", env.cfg_path, "list"], {"SUDO_USER": "dev"}, io.StringIO(), err)
        self.assertEqual(rc, 2)
        self.assertIn("--config", err.getvalue())


if __name__ == "__main__":
    unittest.main()
