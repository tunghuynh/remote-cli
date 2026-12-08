import os
import shutil
import subprocess
import unittest

from rxlib import config as configmod

from .helpers import ROOT, Env

SCRIPT = os.path.join(ROOT, "install-broker.sh")


def tree(root):
    out = {}
    for d, _, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            with open(p, "rb") as fh:
                out[os.path.relpath(p, root)] = (fh.read(), os.stat(p).st_mode & 0o777)
    return out


@unittest.skipUnless(shutil.which("bash"), "bash needed")
class InstallerTests(unittest.TestCase):
    def sh(self, *args):
        extra = [] if "--no-skip" in args else ["--skip-validate"]
        args = [a for a in args if a != "--no-skip"]
        return subprocess.run(["bash", SCRIPT] + extra + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True, timeout=120)

    def setUp(self):
        self.env = Env(self)
        self.prefix = os.path.join(self.env.root, "inst")
        os.makedirs(self.prefix)

    def test_syntax(self):
        self.assertEqual(subprocess.run(["bash", "-n", SCRIPT]).returncode, 0)

    def test_dry_run_changes_nothing(self):
        p = self.sh("--dry-run", "--prefix", self.prefix, "--project-dir", "/srv/app")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(os.listdir(self.prefix), [])
        self.assertIn("sshd_config.d/50-remotecli-rx.conf", p.stdout)
        self.assertIn("sudoers", p.stdout)

    def test_install_is_idempotent_and_renders_files(self):
        args = ["--prefix", self.prefix, "--project-dir", "/srv/app", "--policy-admin", "alice"]
        p = self.sh(*args)
        self.assertEqual(p.returncode, 0, p.stderr + p.stdout)
        first = tree(self.prefix)
        p = self.sh(*args)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(first, tree(self.prefix))
        lib = os.path.join(self.prefix, "usr/local/lib/remotecli-broker")
        for f in ("rx", "rx-docker", "rx-policy"):
            self.assertEqual(os.stat(os.path.join(lib, f)).st_mode & 0o777, 0o755)
        self.assertTrue(os.path.isfile(os.path.join(lib, "rxlib", "broker.py")))
        self.assertFalse([d for d, _, _ in os.walk(lib) if d.endswith("__pycache__")])
        for path, (data, _) in first.items():
            self.assertNotIn(b"@RXUSER@", data, path)
            self.assertNotIn(b"@LIBDIR@", data, path)
            self.assertNotIn(b"@POLICY_ADMIN@", data, path)
        sshd = first["etc/ssh/sshd_config.d/50-remotecli-rx.conf"][0].decode()
        for needle in ("Match User rxuser", "ForceCommand /usr/bin/python3 -I -S /usr/local/lib/remotecli-broker/rx",
                       "PermitTTY no", "AllowTcpForwarding no", "PermitUserEnvironment no", "PermitUserRC no",
                       "AuthorizedKeysFile /etc/remotecli/authorized_keys.rx", "PasswordAuthentication no"):
            self.assertIn(needle, sshd)
        rx = first["etc/sudoers.d/remotecli-rx"][0].decode()
        self.assertEqual(first["etc/sudoers.d/remotecli-rx"][1], 0o440)
        grants = [l for l in rx.splitlines() if "ALL=" in l]
        self.assertEqual(grants, ["rxuser ALL=(root) NOPASSWD: RX_DOCKER"])
        self.assertIn('rx-docker ""', rx)
        self.assertNotIn("ALL=(ALL)", rx)
        pol = first["etc/sudoers.d/remotecli-rx-policy"][0].decode()
        self.assertEqual([l for l in pol.splitlines() if "ALL=" in l], ["alice ALL=(root) RX_POLICY"])
        self.assertNotIn("NOPASSWD", pol)
        self.assertIn("rx-audit.jsonl", first["etc/logrotate.d/remotecli-rx"][0].decode())
        self.assertIn("exec sudo /usr/bin/python3 -I -S", first["usr/local/sbin/rx-policy"][0].decode())

    def test_generated_config_is_valid_and_keeps_project_dirs_explicit(self):
        self.sh("--prefix", self.prefix, "--project-dir", "/srv/a", "--project-dir", "/srv/b")
        cfg = configmod.load(os.path.join(self.prefix, "etc/remotecli/broker.json"))
        self.assertEqual(cfg.project_dirs, ["/srv/a", "/srv/b"])

    def test_default_config_has_empty_project_dirs_and_broker_refuses_binds_and_cwd(self):
        self.sh("--prefix", self.prefix)
        cfg = configmod.load(os.path.join(self.prefix, "etc/remotecli/broker.json"))
        self.assertEqual(cfg.project_dirs, [])
        self.assertEqual(configmod.validate({}).project_dirs, [])
        env = Env(self, config={"project_dirs": []})
        self.assertEqual(env.argv("gh", "pr", "list", cwd=env.proj).trailer["reason"], "path-denied")
        self.assertEqual(env.argv("docker", "run", "-v", env.proj + ":/x", "alpine").trailer["reason"], "path-denied")
        self.assertEqual(env.argv("docker", "build", env.proj, cwd=None).trailer["code"], 126)
        self.assertEqual(env.argv("gh", "pr", "list").trailer["code"], 0)       # no cwd, no bind: still works

    def test_existing_config_and_policy_are_not_overwritten(self):
        self.sh("--prefix", self.prefix)
        cfgp = os.path.join(self.prefix, "etc/remotecli/broker.json")
        polp = os.path.join(self.prefix, "etc/remotecli/policy.d/00-default.json")
        open(cfgp, "w").write('{"project_dirs": ["/srv/mine"]}\n')
        open(polp, "w").write('{"version":1,"rules":[]}\n')
        p = self.sh("--prefix", self.prefix, "--project-dir", "/srv/other")
        self.assertEqual(p.returncode, 0)
        self.assertIn("/srv/mine", open(cfgp).read())
        self.assertEqual(open(polp).read(), '{"version":1,"rules":[]}\n')
        self.assertIn("ignored", p.stdout)

    def test_per_tool_homes_docker_home_and_sha256(self):
        p = self.sh("--prefix", self.prefix)
        self.assertEqual(p.returncode, 0, p.stderr)
        st = os.path.join(self.prefix, "var/lib/remotecli")
        for d in ("home/gh", "home/glab", "home/wrangler", "docker-home", "docker-config", "scratch"):
            self.assertEqual(os.stat(os.path.join(st, d)).st_mode & 0o777, 0o700, d)
        cfg = configmod.load(os.path.join(self.prefix, "etc/remotecli/broker.json"))
        self.assertEqual(cfg.docker_home_dir, "/var/lib/remotecli/docker-home")
        self.assertRegex(p.stdout, r"[0-9a-f]{64}  rxlib/broker\.py")

    def test_policy_sudoers_lists_subcommands_and_keeps_no_editor_env(self):
        self.sh("--prefix", self.prefix)
        pol = open(os.path.join(self.prefix, "etc/sudoers.d/remotecli-rx-policy")).read()
        self.assertNotIn("env_keep", pol.replace("EDITOR/VISUAL are NOT kept", ""))
        cmds = [l.strip(" ,\\") for l in pol.splitlines() if "rx-policy " in l and l.strip().startswith(("Cmnd_Alias", "/usr"))]
        self.assertEqual(len(cmds), 5)
        for sub in ("list", "edit", "allow *", "deny *", "revoke *"):
            self.assertTrue(any(c.endswith("rx-policy " + sub) for c in cmds), sub)
        self.assertFalse(any(c.endswith("rx-policy *") for c in cmds))

    def test_loose_source_tree_refused_unless_forced(self):
        src = os.path.join(self.env.root, "srccopy")
        shutil.copytree(ROOT, src, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        os.chmod(os.path.join(src, "rxlib", "audit.py"), 0o664)
        run = lambda *a: subprocess.run(["bash", os.path.join(src, "install-broker.sh"), "--skip-validate", "--prefix", self.prefix] + list(a),
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        p = run()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("group/other-writable", p.stderr)
        self.assertEqual(os.listdir(self.prefix), [])
        self.assertEqual(run("--force-source").returncode, 0)

    @unittest.skipIf(shutil.which("visudo"), "visudo is installed here")
    def test_missing_visudo_fails_unless_skip_validate(self):
        p = self.sh("--no-skip", "--prefix", self.prefix)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("visudo not found", p.stderr)

    def test_bad_options_rejected(self):
        for args in (["--project-dir", "/"], ["--project-dir", "/u01"], ["--project-dir", "/home/dev"], ["--project-dir", "rel"],
                     ["--user", "Bad User"], ["--policy-admin", "a;b"], ["--add-key", "x"], ["--bogus"],
                     ["--add-key", "../x", "--key-out", "/tmp/k"]):
            p = self.sh("--dry-run", "--prefix", self.prefix, *args)
            self.assertNotEqual(p.returncode, 0, args)

    def test_requires_root_without_prefix(self):
        if os.geteuid() == 0:
            self.skipTest("running as root")
        p = self.sh()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("run as root", p.stderr)

    @unittest.skipUnless(shutil.which("ssh-keygen"), "ssh-keygen needed")
    def test_add_key_generates_pair_and_authorizes_it(self):
        keys = os.path.join(self.env.root, "keys-out")
        p = self.sh("--prefix", self.prefix, "--add-key", "agent-1", "--key-out", keys)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(os.stat(os.path.join(keys, "agent-1")).st_mode & 0o777, 0o600)
        ak = open(os.path.join(self.prefix, "etc/remotecli/authorized_keys.rx")).read()
        self.assertIn('restrict,from="127.0.0.1" ssh-ed25519', ak)
        self.assertTrue(ak.strip().endswith("agent-1"))
        before = open(os.path.join(keys, "agent-1")).read()
        self.sh("--prefix", self.prefix, "--add-key", "agent-1", "--key-out", keys)
        self.assertEqual(open(os.path.join(keys, "agent-1")).read(), before)
        self.assertEqual(open(os.path.join(self.prefix, "etc/remotecli/authorized_keys.rx")).read().count("agent-1"), 1)


if __name__ == "__main__":
    unittest.main()
