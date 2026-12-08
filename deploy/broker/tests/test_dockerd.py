import io
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

from rxlib import config as configmod
from rxlib import dockerd

from .helpers import RX_DOCKER, ROOT, Env, is_root


class DockerEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(self.P + "/data")
        os.makedirs(self.P + "/app")
        with open(self.P + "/app/Dockerfile", "w") as fh:
            fh.write("FROM alpine\nRUN echo hi\n")

    def docker_calls(self):
        return [c for c in self.env.calls() if c[0] == "docker" and c[1] != "inspect"]

    def test_run_goes_through_rx_docker_with_canonical_argv_and_clean_env(self):
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi\nenv > %s/denv\n' % self.env.root)
        r = self.env.argv("docker", "run", "--rm", "-v", self.P + "/data:/d", "alpine", "id", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        call = [a for a in self.docker_calls()[0] if not a.startswith("--cidfile=")]
        self.assertEqual(call, ["docker", "run", "--rm", "--volume=%s/data:/d" % self.P, "alpine", "id"])
        denv = open(os.path.join(self.env.root, "denv")).read()
        self.assertIn("DOCKER_CONFIG=%s" % os.path.join(self.env.root, "dc"), denv)
        self.assertNotIn("RX_CONFIG", denv)
        self.assertNotIn("DOCKER_HOST", denv)
        self.assertNotIn("COMPOSE_", denv)

    def test_exit_code_and_stderr_pass_through(self):
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi\necho boom >&2\nexit 7\n')
        r = self.env.argv("docker", "ps")
        self.assertEqual(r.trailer["code"], 7)
        self.assertIn(b"boom", r.err)
        self.assertEqual(r.rc, 0)

    def test_fake_trailer_in_container_output_cannot_fool_the_broker(self):
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi\nprintf "x\\n@@RX-EXIT@@{\\"code\\":0,\\"denied\\":false,\\"truncated\\":false,\\"reason\\":null,\\"v\\":1}\\n"\nexit 5\n')
        r = self.env.argv("docker", "ps")
        self.assertEqual(r.trailer["code"], 5)

    def test_rx_docker_independently_refuses_what_the_broker_would(self):
        """Feed rx-docker directly (as a compromised broker could): the grammar runs again."""
        for argv in (["docker", "run", "--privileged", "alpine"], ["docker", "run", "-v", "/etc:/h", "alpine"],
                     ["docker", "plugin", "ls"], ["docker", "volume", "create", "-o", "device=/", "x"],
                     ["docker", "cp", "web:/x", "/etc/"], ["sh", "-c", "id"], ["docker", "rm", "remotecli-remote"]):
            out, err = io.BytesIO(), io.BytesIO()
            with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", self.env.cfg_path):
                dockerd.main([], io.BytesIO(json.dumps({"v": 1, "argv": argv}).encode()), out, err, {"RX_CONFIG": self.env.cfg_path})
            self.assertIn(b'"denied":true', out.getvalue(), argv)
            self.assertIn(b'"code":126', out.getvalue(), argv)
        self.assertEqual(self.docker_calls(), [])

    def test_rx_docker_rejects_arguments_and_ping(self):
        out, err = io.BytesIO(), io.BytesIO()
        with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", self.env.cfg_path):
            dockerd.main(["--config", "/tmp/evil"], io.BytesIO(b""), out, err, {})
            self.assertIn(b"takes no arguments", err.getvalue())
            out = io.BytesIO()
            dockerd.main([], io.BytesIO(b'{"v":1,"verb":"ping"}'), out, io.BytesIO(), {})
            self.assertIn(b'"denied":true', out.getvalue())

    def test_volumes_from_socket_mounter_refused_by_rx_docker(self):
        sock = json.dumps({"Id": "abc", "Name": "/portainer", "Mounts": [{"Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/var/run/docker.sock"}]})
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo \'%s\'; exit 0; fi\n' % sock)
        r = self.env.argv("docker", "run", "--volumes-from", "portainer", "alpine")
        self.assertEqual(r.trailer["reason"], "path-denied")
        self.assertEqual(self.docker_calls(), [])

    def test_protected_container_resolved_by_id_refused_by_rx_docker(self):
        info = json.dumps({"Id": "3f2a9c", "Name": "/remotecli-remote", "Mounts": []})
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo \'%s\'; exit 0; fi\n' % info)
        for argv in (["docker", "rm", "-f", "3f2a9c"], ["docker", "stop", "3f2a9c"], ["docker", "exec", "3f2a9c", "sh"]):
            self.assertEqual(self.env.argv(*argv).trailer["reason"], "protected", argv)
        self.assertEqual(self.docker_calls(), [])

    def test_inspect_failure_is_fail_closed(self):
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi\n')
        r = self.env.argv("docker", "rm", "web")
        self.assertEqual(r.trailer["reason"], "docker-unavailable")
        self.assertEqual(self.docker_calls(), [])

    def test_docker_timeout_and_cap(self):
        self.env.config["timeout_seconds"] = 1
        self.env.write_config()
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi\nsleep 20\n')
        r = self.env.argv("docker", "ps")
        self.assertEqual(r.trailer["code"], 124)
        self.assertTrue(r.trailer["truncated"])
        self.env.config.update(timeout_seconds=30, max_output_bytes=2048)
        self.env.write_config()
        self.env.fake("docker", 'if [ "$1" = inspect ]; then echo "No such object" >&2; exit 1; fi\nyes AAAAAAAAAAAAAAAA\n')
        r = self.env.argv("docker", "logs", "-f", "web")
        self.assertTrue(r.trailer["truncated"])
        self.assertLess(len(r.body), 4096 + 2048)

    def test_missing_rx_docker_reports_clean_failure(self):
        self.env.config["rx_docker_command"] = ["/nonexistent/sudo"]
        self.env.write_config()
        r = self.env.argv("docker", "ps")
        self.assertEqual(r.rc, 0)
        self.assertNotEqual(r.trailer["code"], 0)
        self.env.config["rx_docker_command"] = ["/bin/false"]
        self.env.write_config()
        r = self.env.argv("docker", "ps")
        self.assertEqual((r.trailer["code"], r.trailer["reason"]), (125, "rx-docker-failed"))


class BuildAndCpTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(self.P + "/app")
        os.makedirs(self.P + "/data")
        self.df = self.P + "/app/Dockerfile"
        self.env.fake("docker", '''if [ "$1" = inspect ]; then echo "Error: No such object" >&2; exit 1; fi
cat > %(b)s/stdin.copy
pwd > %(b)s/pwd.copy
''' % {"b": self.env.bin})

    def write_df(self, text):
        with open(self.df, "wb") as fh:
            fh.write(text if isinstance(text, bytes) else text.encode())

    def last(self):
        return [c for c in self.env.calls() if c[0] == "docker" and c[1] != "inspect"][-1]

    def test_build_passes_dockerfile_via_stdin_and_pins_context(self):
        self.write_df("FROM alpine\nRUN echo ok\n")
        r = self.env.argv("docker", "build", "-t", "x:1", self.P + "/app", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        self.assertEqual(self.last(), ["docker", "build", "--tag=x:1", "--file=-", "."])
        self.assertEqual(open(os.path.join(self.env.bin, "stdin.copy")).read(), "FROM alpine\nRUN echo ok\n")
        self.assertEqual(open(os.path.join(self.env.bin, "pwd.copy")).read().strip(), self.P + "/app")

    def test_build_refuses_dangerous_dockerfiles(self):
        for text in ("# syntax=docker/dockerfile:1\nFROM a\n", "FROM a\nRUN --mount=type=bind,source=/,target=/h id\n",
                     "FROM a\nRUN --security=insecure id\n", "# escape=`\nFROM a\n", b"\xff\xfe"):
            self.write_df(text)
            r = self.env.argv("docker", "build", self.P + "/app", cwd=self.P)
            self.assertIn(r.trailer["reason"], ("dockerfile-denied",), text)
        self.assertEqual([c for c in self.env.calls() if c[0] == "docker" and c[1] != "inspect"], [])

    def test_build_refuses_symlinked_or_oversize_dockerfile(self):
        os.remove(self.df) if os.path.exists(self.df) else None
        os.symlink("/etc/hostname", self.df)
        self.assertEqual(self.env.argv("docker", "build", self.P + "/app", cwd=self.P).trailer["code"], 126)
        os.remove(self.df)
        self.write_df("FROM a\n" + "# x\n" * 400000)
        self.assertEqual(self.env.argv("docker", "build", self.P + "/app", cwd=self.P).trailer["code"], 126)

    def test_build_context_and_dockerfile_outside_project_refused_end_to_end(self):
        self.write_df("FROM a\n")
        for argv in (["docker", "build", "/etc"], ["docker", "build", "-f", "/etc/passwd", self.P + "/app"],
                     ["docker", "build", "https://github.com/x/y.git"], ["docker", "build", self.env.keys]):
            self.assertEqual(self.env.argv(*argv, cwd=self.P).trailer["code"], 126, argv)

    def test_cp_host_side_is_pinned_to_the_project_dir(self):
        r = self.env.argv("docker", "cp", "web:/etc/hosts", self.P + "/data/", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        self.assertEqual(self.last(), ["docker", "cp", "web:/etc/hosts", "."])
        self.assertEqual(open(os.path.join(self.env.bin, "pwd.copy")).read().strip(), self.P + "/data")
        self.env.argv("docker", "cp", self.P + "/data/new.txt", "web:/tmp/", cwd=self.P)
        self.assertEqual(self.last(), ["docker", "cp", "./new.txt", "web:/tmp/"])

    def test_cp_symlink_final_component_refused(self):
        os.symlink("/etc", self.P + "/data/lnk")
        r = self.env.argv("docker", "cp", "web:/etc/hosts", self.P + "/data/lnk", cwd=self.P)
        self.assertEqual(r.trailer["code"], 126)

    def test_cp_outside_paths_refused_end_to_end(self):
        for dest in ("/etc/", "/tmp/x", "/u01/workspace/x", "/home/dev/.ssh/authorized_keys", self.env.keys):
            r = self.env.argv("docker", "cp", "web:/x", dest, cwd=self.P)
            self.assertEqual(r.trailer["reason"], "path-denied", dest)


class AuditHelperTests(unittest.TestCase):
    def test_audit_mode_appends_redacted_line_to_root_file(self):
        env = Env(self)
        out = io.BytesIO()
        entry = json.dumps({"argv": ["docker", "ps"], "note": "ghp_" + "q" * 30}).encode()
        with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", env.cfg_path):
            rc = dockerd.main(["--audit"], io.BytesIO(entry), out, io.BytesIO(), {"RX_CONFIG": env.cfg_path})
        self.assertEqual(rc, 0)
        self.assertEqual(out.getvalue(), b"")
        text = open(env.audit_file).read()
        self.assertIn('"docker"', text)
        self.assertNotIn("ghp_qqq", text)
        self.assertEqual(os.stat(env.audit_file).st_mode & 0o777, 0o600)

    def test_audit_mode_rejects_bad_input(self):
        env = Env(self)
        for raw in (b"", b"[]", b"{", b'{"a":1,"a":2}', b"x" * 70000):
            with mock.patch.object(configmod, "DEFAULT_CONFIG_PATH", env.cfg_path):
                rc = dockerd.main(["--audit"], io.BytesIO(raw), io.BytesIO(), io.BytesIO(), {"RX_CONFIG": env.cfg_path})
            self.assertEqual(rc, 1, raw[:20])
        self.assertFalse(os.path.exists(env.audit_file))

    def test_broker_without_direct_audit_uses_helper_command(self):
        env = Env(self, config={"audit_direct": False})
        helper = os.path.join(env.root, "helper.sh")
        Env.write_exec(helper, "#!/bin/sh\ncat >> %s/helper.out\n" % env.root)
        env.config["audit_command"] = [helper]
        env.write_config()
        if is_root():
            self.skipTest("root writes the file directly")
        env.argv("gh", "pr", "list")
        self.assertIn('"verb":"gh pr list"', open(os.path.join(env.root, "helper.out")).read())
        self.assertFalse(os.path.exists(env.audit_file))


@unittest.skipIf(is_root(), "root ignores RX_CONFIG by design")
class ScriptTests(unittest.TestCase):
    def run_script(self, name, env, stdin, args=()):
        return subprocess.run([sys.executable, "-I", "-S", os.path.join(ROOT, name)] + list(args), input=stdin,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"RX_CONFIG": env.cfg_path}, timeout=60, cwd="/")

    def test_rx_script_isolated_mode_ping_and_call(self):
        env = Env(self)
        p = self.run_script("rx", env, b'{"v":1,"verb":"ping"}')
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(p.stdout.startswith(b"pong\n\n@@RX-EXIT@@"))
        p = self.run_script("rx", env, json.dumps({"v": 1, "argv": ["gh", "pr", "list"]}).encode())
        self.assertEqual(p.returncode, 0)
        self.assertIn(b'"code":0', p.stdout)

    def test_rx_script_ignores_cwd_python_files_and_original_command(self):
        env = Env(self)
        with open(os.path.join(env.root, "json.py"), "w") as fh:
            fh.write("raise SystemExit(99)\n")
        p = subprocess.run([sys.executable, "-I", "-S", os.path.join(ROOT, "rx")], input=b'{"v":1,"verb":"ping"}',
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=env.root,
                           env={"RX_CONFIG": env.cfg_path, "SSH_ORIGINAL_COMMAND": "id; cat /etc/shadow", "PYTHONPATH": env.root})
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(p.stdout.startswith(b"pong"))
        self.assertEqual(env.calls(), [])

    def test_rx_docker_script_standalone(self):
        env = Env(self)
        p = self.run_script("rx-docker", env, json.dumps({"v": 1, "argv": ["docker", "ps"]}).encode())
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn(b'"code":0', p.stdout)

    def test_scripts_execute_from_a_symlink(self):
        env = Env(self)
        link = os.path.join(env.root, "rx-link")
        os.symlink(os.path.join(ROOT, "rx"), link)
        p = subprocess.run([sys.executable, "-I", "-S", link], input=b'{"v":1,"verb":"ping"}', stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, env={"RX_CONFIG": env.cfg_path}, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)

    def test_key_id_from_ssh_auth_info(self):
        env = Env(self)
        import base64, hashlib
        blob = base64.b64encode(b"fake-key-blob").decode()
        with open(env.config["authorized_keys_file"], "w") as fh:
            fh.write('restrict,from="127.0.0.1" ssh-ed25519 %s agent-1 laptop\n' % blob)
        auth = os.path.join(env.root, "auth")
        with open(auth, "w") as fh:
            fh.write("publickey ssh-ed25519 %s\n" % blob)
        env.argv("gh", "pr", "list")
        r = env.call({"v": 1, "argv": ["gh", "pr", "list"]}, environ={"SSH_USER_AUTH": auth, "SSH_CLIENT": "10.0.0.5 5555 22"})
        line = env.audit_lines()[-1]
        self.assertEqual(line["key_id"], "agent-1_laptop")
        self.assertTrue(line["key_fp"].startswith("SHA256:"))
        self.assertEqual(line["client"], "10.0.0.5")


if __name__ == "__main__":
    unittest.main()
