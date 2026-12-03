import copy
import os
import unittest

from rxlib import composecheck as cc
from rxlib.errors import Refusal
from rxlib.paths import PathPolicy

from .helpers import Env


def base(P):
    return {
        "name": "p",
        "services": {"web": {
            "image": "nginx", "ports": [{"target": 80, "published": "8080"}],
            "volumes": [{"type": "bind", "source": P + "/data", "target": "/d"},
                        {"type": "volume", "source": "vol", "target": "/v"}],
            "networks": {"n": None}, "environment": {"A": "b"}}},
        "volumes": {"vol": {}}, "networks": {"n": {"driver": "bridge"}},
    }


class ComposeModelTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(self.P + "/data")
        self.paths = PathPolicy([self.env.proj, self.env.proj2], [self.env.keys, "/etc", "/home"])

    def mutate(self, fn):
        m = base(self.P)
        fn(m)
        return m

    def assertDenied(self, model):
        with self.assertRaises(Refusal) as cm:
            cc.validate_model(model, self.paths)
        self.assertIn(cm.exception.reason, ("compose-denied", "dockerfile-denied"))

    def test_base_model_passes(self):
        cc.validate_model(base(self.P), self.paths)

    def test_service_level_rejections(self):
        P = self.P
        cases = {
            "privileged": lambda m: m["services"]["web"].update(privileged=True),
            "cap_add": lambda m: m["services"]["web"].update(cap_add=["SYS_ADMIN"]),
            "devices": lambda m: m["services"]["web"].update(devices=["/dev/sda:/dev/sda"]),
            "security_opt": lambda m: m["services"]["web"].update(security_opt=["seccomp=unconfined"]),
            "volumes_from": lambda m: m["services"]["web"].update(volumes_from=["other"]),
            "network_mode host": lambda m: m["services"]["web"].update(network_mode="host"),
            "network_mode container": lambda m: m["services"]["web"].update(network_mode="container:x"),
            "pid host": lambda m: m["services"]["web"].update(pid="host"),
            "ipc host": lambda m: m["services"]["web"].update(ipc="host"),
            "uts host": lambda m: m["services"]["web"].update(uts="host"),
            "userns_mode": lambda m: m["services"]["web"].update(userns_mode="host"),
            "cgroup_parent": lambda m: m["services"]["web"].update(cgroup_parent="/x"),
            "sysctls": lambda m: m["services"]["web"].update(sysctls={"a": "b"}),
            "runtime": lambda m: m["services"]["web"].update(runtime="nvidia"),
            "use_api_socket": lambda m: m["services"]["web"].update(use_api_socket=True),
            "extends": lambda m: m["services"]["web"].update(extends={"file": "/etc/x.yml", "service": "a"}),
            "post_start privileged": lambda m: m["services"]["web"].update(post_start=[{"command": "id", "privileged": True}]),
            "device reservation": lambda m: m["services"]["web"].update(deploy={"resources": {"reservations": {"devices": [{"driver": "nvidia"}]}}}),
            "deploy unknown": lambda m: m["services"]["web"].update(deploy={"placement": {}}),
            "include top level": lambda m: m.update(include=[{"path": "/etc/c.yml"}]),
            "unknown top level": lambda m: m.update(models={}),
            "bind /etc": lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": "/etc", "target": "/e"}),
            "bind socket": lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": "/var/run/docker.sock", "target": "/s"}),
            "bind /u01": lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": "/u01", "target": "/s"}),
            "bind key dir": lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": self.env.keys, "target": "/s"}),
            "bind relative": lambda m: m["services"]["web"]["volumes"].append({"type": "bind", "source": "data", "target": "/s"}),
            "short bind /etc": lambda m: m["services"]["web"]["volumes"].append("/etc:/e"),
            "volume type npipe": lambda m: m["services"]["web"]["volumes"].append({"type": "npipe", "source": "a", "target": "/s"}),
            "undeclared volume": lambda m: m["services"]["web"]["volumes"].append({"type": "volume", "source": "ghost", "target": "/s"}),
            "build remote": lambda m: m["services"]["web"].update(build={"context": "https://github.com/x/y.git"}),
            "build git@": lambda m: m["services"]["web"].update(build={"context": "git@github.com:x/y.git"}),
            "build relative": lambda m: m["services"]["web"].update(build={"context": "."}),
            "build outside": lambda m: m["services"]["web"].update(build={"context": "/etc"}),
            "build ssh": lambda m: m["services"]["web"].update(build={"context": P + "/data", "ssh": ["default"]}),
            "build secrets": lambda m: m["services"]["web"].update(build={"context": P + "/data", "secrets": ["s"]}),
            "build network host": lambda m: m["services"]["web"].update(build={"context": P + "/data", "network": "host"}),
            "build privileged": lambda m: m["services"]["web"].update(build={"context": P + "/data", "privileged": True}),
            "build additional ctx url": lambda m: m["services"]["web"].update(build={"context": P + "/data", "additional_contexts": {"x": "https://e.x/y.git"}}),
            "build additional ctx outside": lambda m: m["services"]["web"].update(build={"context": P + "/data", "additional_contexts": {"x": "/etc"}}),
            "build syntax inline": lambda m: m["services"]["web"].update(build={"context": P + "/data", "dockerfile_inline": "# syntax=evil/x\nFROM a\n"}),
            "build run mount inline": lambda m: m["services"]["web"].update(build={"context": P + "/data", "dockerfile_inline": "FROM a\nRUN --mount=type=bind,source=/,target=/h id\n"}),
            "env_file outside": lambda m: m["services"]["web"].update(env_file=["/etc/shadow"]),
            "env_file dict outside": lambda m: m["services"]["web"].update(env_file=[{"path": "/etc/shadow"}]),
            "undeclared secret": lambda m: m["services"]["web"].update(secrets=["nope"]),
            "top volume driver_opts": lambda m: m["volumes"].update(bad={"driver": "local", "driver_opts": {"o": "bind", "device": "/", "type": "none"}}),
            "top volume driver": lambda m: m["volumes"].update(bad={"driver": "nfs"}),
            "top network driver_opts": lambda m: m["networks"].update(bad={"driver_opts": {"com.docker.network.bridge.name": "x"}}),
            "top network host driver": lambda m: m["networks"].update(bad={"driver": "host"}),
            "secret file outside": lambda m: m.update(secrets={"s": {"file": "/etc/shadow"}}),
            "config file outside": lambda m: m.update(configs={"c": {"file": "/etc/passwd"}}),
            "secret file relative": lambda m: m.update(secrets={"s": {"file": "x"}}),
        }
        for label, fn in cases.items():
            with self.subTest(label):
                self.assertDenied(self.mutate(fn))

    def test_good_variants_pass(self):
        P = self.P
        m = base(P)
        m["services"]["web"]["build"] = {"context": P + "/data", "dockerfile": "Dockerfile", "args": {"A": "1"}}
        m["services"]["web"]["env_file"] = [{"path": P + "/data/.env", "required": False}]
        m["services"]["web"]["network_mode"] = "bridge"
        m["secrets"] = {"s": {"file": P + "/data/s.txt"}}
        m["services"]["web"]["secrets"] = ["s"]
        cc.validate_model(m, self.paths)

    def test_model_must_be_object(self):
        for bad in ([], "x", None, 3):
            self.assertDenied(bad)

    def test_raw_scan_rejects_include_and_extends_in_every_shape(self):
        bad = [
            "include:\n  - /etc/x.yml\n", "include: [other.yml]\n", "services:\n  web:\n    extends:\n      file: x.yml\n",
            "  extends: {service: a}\n", '"include":\n  - a\n', "'extends': x\n", "{include: [a]}\n",
            "services: {web: {extends: {file: a, service: b}}}\n", "- extends: a\n", "INCLUDE:\n  - a\n",
            "x: &a\n  include: remote\n", "include :\n - a\n",
        ]
        for text in bad:
            with self.subTest(text=text):
                with self.assertRaises(Refusal):
                    cc.scan_raw_compose(text)
        cc.scan_raw_compose("services:\n  web:\n    image: nginx\n    environment:\n      INCLUDED: yes\n")

    def test_dockerfile_scan(self):
        bad = [
            "# syntax=docker/dockerfile:1.4\nFROM a\n", "#syntax = evil/frontend\nFROM a\n", "FROM a\n# SYNTAX=x/y\n",
            "# escape=`\nFROM a\n", "FROM a\nRUN --mount=type=bind,source=/,target=/h cat /h/etc/shadow\n",
            "FROM a\nRUN --security=insecure id\n", "FROM a\nRUN --network=host id\n",
            "FROM a\nrun --mount=type=cache,target=/x id\n", "FROM a\nRUN --mount=type=secret,id=x \\\n  id\n",
            "FROM a\nRUN \\\n  --mount=type=bind,target=/x id\n", "FROM a\nONBUILD RUN --mount=type=bind,target=/x id\n",
            "FROM a\nRUN --network=none --mount=type=bind,target=/x id\n",
        ]
        for text in bad:
            with self.subTest(text=text):
                with self.assertRaises(Refusal):
                    cc.scan_dockerfile(text)
        cc.scan_dockerfile("FROM a\nRUN echo --mount x\nCOPY --from=b /x /y\nADD http://x/y /z\n# comment about syntax\n")


class ComposeEndToEndTests(unittest.TestCase):
    """Whole path through broker -> rx-docker with a fake docker that serves a canned `compose config`."""

    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(self.P + "/data")
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n")
        self.model = base(self.P)
        self.install_fake(self.model)

    def install_fake(self, model):
        import json
        with open(os.path.join(self.env.bin, "compose.json"), "w") as fh:
            json.dump(model, fh)
        b = self.env.bin
        self.env.fake("docker", '''if [ "$1" = inspect ]; then echo "Error: No such object" >&2; exit 1; fi
prev=""; last=""
for a in "$@"; do if [ "$prev" = -f ]; then last="$a"; fi; prev="$a"; done
case " $* " in
  *" config --no-env-resolution --format json"*) cat %(b)s/compose.json; exit 0;;
  *" up "*|*" down "*) cp "$last" %(b)s/resolved.copy; stat -c %%a "$last" > %(b)s/resolved.mode; echo "$last" > %(b)s/resolved.path; echo "$PWD" > %(b)s/resolved.pwd;;
esac
''' % {"b": b})

    def final_call(self):
        return [c for c in self.env.calls() if "config" not in c and c[0] == "docker" and c[1] == "compose"][-1]

    def test_up_runs_from_private_resolved_file_and_cleans_up(self):
        r = self.env.argv("docker", "compose", "up", "-d", cwd=self.P)
        self.assertEqual(r.trailer["code"], 0, r.err)
        call = self.final_call()
        self.assertIn("--env-file", call)
        self.assertEqual(call[call.index("--env-file") + 1], "/dev/null")
        self.assertEqual(call[-2:], ["up", "--detach"])
        path = open(os.path.join(self.env.bin, "resolved.path")).read().strip()
        self.assertFalse(os.path.exists(path), "temp compose file was not cleaned up")
        self.assertFalse(os.path.exists(os.path.dirname(path)))
        self.assertEqual(open(os.path.join(self.env.bin, "resolved.mode")).read().strip(), "600")
        self.assertEqual(open(os.path.join(self.env.bin, "resolved.pwd")).read().strip(), self.P)
        self.assertEqual(call.count("-f"), 1)

    def test_every_model_rejection_stops_before_up(self):
        bad = base(self.P)
        bad["services"]["web"]["privileged"] = True
        self.install_fake(bad)
        r = self.env.argv("docker", "compose", "up", "-d", cwd=self.P)
        self.assertEqual(r.trailer["reason"], "compose-denied")
        self.assertFalse(any(" up" in " ".join(c) for c in self.env.calls() if "config" not in c))
        self.assertFalse(os.path.exists(os.path.join(self.env.bin, "resolved.path")))

    def test_include_in_file_refused_before_config_runs(self):
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("include:\n  - https://example.invalid/x.git\nservices: {}\n")
        r = self.env.argv("docker", "compose", "up", cwd=self.P)
        self.assertEqual(r.trailer["reason"], "compose-denied")
        self.assertEqual([c for c in self.env.calls() if c[0] == "docker" and c[1] == "compose"], [])

    def test_compose_file_outside_project_and_missing_file(self):
        self.assertEqual(self.env.argv("docker", "compose", "-f", "/etc/hosts", "up", cwd=self.P).trailer["reason"], "path-denied")
        os.remove(self.P + "/compose.yaml")
        self.assertEqual(self.env.argv("docker", "compose", "up", cwd=self.P).trailer["reason"], "compose-denied")

    def test_oversize_compose_file_refused(self):
        self.env.config["compose_max_bytes"] = 1024
        self.env.write_config()
        with open(self.P + "/compose.yaml", "w") as fh:
            fh.write("services:\n  web:\n    image: nginx\n" + "# pad\n" * 400)
        self.assertEqual(self.env.argv("docker", "compose", "up", cwd=self.P).trailer["reason"], "path-denied")

    def test_symlinked_compose_file_refused(self):
        os.remove(self.P + "/compose.yaml")
        os.symlink("/etc/hostname", self.P + "/compose.yaml")
        r = self.env.argv("docker", "compose", "-f", self.P + "/compose.yaml", "up", cwd=self.P)
        self.assertEqual(r.trailer["code"], 126)

    def test_config_failure_reports_and_cleans(self):
        self.env.fake("docker", 'echo "bad compose file" >&2\nexit 1\n')
        r = self.env.argv("docker", "compose", "up", cwd=self.P)
        self.assertEqual(r.trailer["reason"], "compose-invalid")
        self.assertIn(b"bad compose file", r.err)


if __name__ == "__main__":
    unittest.main()
