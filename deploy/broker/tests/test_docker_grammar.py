import os
import unittest

from rxlib import dockerg
from rxlib import config as configmod
from rxlib.errors import Refusal
from rxlib.paths import PathPolicy

from .helpers import Env


class DockerGrammarBase(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)
        self.P = self.env.proj
        os.makedirs(os.path.join(self.P, "data"))
        os.makedirs(os.path.join(self.P, "app"))
        with open(os.path.join(self.P, "app", "Dockerfile"), "w") as fh:
            fh.write("FROM alpine\n")
        os.symlink("/etc", os.path.join(self.P, "to-etc"))
        os.symlink("/var/run/docker.sock", os.path.join(self.P, "sock"))
        self.cfg = configmod.validate(self.env.config)
        self.paths = PathPolicy(self.cfg.project_dirs, self.cfg.excluded_paths)

    def ctx(self, inspect=None, cwd="default"):
        return dockerg.DockerCtx(self.cfg, self.paths, self.P if cwd == "default" else cwd, inspect)

    def v(self, *args, **kw):
        return dockerg.validate(list(args), self.ctx(**kw))

    def assertRefused(self, args, reason=None, text=None, **kw):
        with self.assertRaises(Refusal, msg=repr(args)) as cm:
            dockerg.validate(list(args), self.ctx(**kw))
        if reason is not None:
            self.assertEqual(cm.exception.reason, reason, "%r: %s" % (args, cm.exception.message))
        if text is not None:
            self.assertIn(text, cm.exception.message)


class RunFlagTests(DockerGrammarBase):
    def test_always_refused_escape_flags_in_every_spelling(self):
        cases = [
            ["--privileged"], ["--privileged=true"], ["--privileged=false"], ["--privilege"], ["--priv"], ["--p"],
            ["--cap-add", "SYS_ADMIN"], ["--cap-add=ALL"], ["--cap-ad=ALL"],
            ["--device", "/dev/sda"], ["--device=/dev/kvm"], ["--device-cgroup-rule=a *:* rwm"],
            ["--security-opt", "seccomp=unconfined"], ["--security-opt=apparmor=unconfined"], ["--security-opt", "label=disable"],
            ["--pid", "host"], ["--pid=host"], ["--pid=container:x"],
            ["--net=host"], ["--net", "host"], ["--network=host"], ["--network", "host"], ["--network=container:x"],
            ["--userns=host"], ["--userns", "host"], ["--ipc=host"], ["--ipc", "host"], ["--ipc=container:x"],
            ["--uts=host"], ["--uts", "host"], ["--cgroup-parent=/x"], ["--cgroup-parent", "/x"], ["--cgroupns=host"],
            ["--sysctl", "net.ipv4.ip_forward=1"], ["--sysctl=a=b"], ["--runtime=nvidia"], ["--gpus=all"],
            ["--env-file", "/etc/shadow"], ["--env-file=/etc/shadow"], ["--cidfile=/etc/x"], ["--log-driver=syslog"],
            ["--volume-driver=nfs"], ["--storage-opt=size=1"], ["--add-host=a:b"], ["--ulimit=nofile=1"],
            ["--user", "root"], ["--user=root"], ["-u", "0"], ["--user=0:0"], ["--user", "root:root"], ["-u", "00"],
            ["-it"], ["-itd"], ["-dit"], ["-p8080:80"], ["-v/etc:/h"], ["-v=/etc:/h"], ["-e=A=b"], ["-i", "-t", "-x"],
            ["-H", "tcp://x"], ["--host=tcp://x"], ["--context=x"], ["--config=/x"], ["--tlsverify"],
        ]
        for flags in cases:
            for verb in ("run", "create"):
                with self.subTest(verb=verb, flags=flags):
                    self.assertRefused([verb] + flags + ["alpine"])
        for flags in (["--privileged"], ["--privileged=true"], ["--cap-add=ALL"], ["--net=host"], ["--device=/dev/kvm"],
                      ["--security-opt=seccomp=unconfined"], ["--pid=host"], ["--sysctl=a=b"]):
            self.assertRefused(["run"] + flags + ["alpine"], "refused-flag")

    def test_exec_refuses_privileged_and_bundles(self):
        for args in (["exec", "--privileged", "web", "sh"], ["exec", "-it", "web", "sh"], ["exec", "-u", "root:x", "web"],
                     ["exec", "web"], ["exec", "--env-file=x", "web", "sh"], ["exec", "-w", "rel", "web", "sh"]):
            self.assertRefused(args)

    def test_flags_after_the_image_belong_to_the_container(self):
        d = self.v("run", "--rm", "alpine", "--privileged", "-v", "/etc:/h")
        self.assertEqual(d.canonical, ["run", "--rm", "alpine", "--privileged", "-v", "/etc:/h"])
        d = self.v("exec", "-e", "A=1", "web", "ls", "-la", "--color")
        self.assertEqual(d.canonical, ["exec", "--env=A=1", "web", "ls", "-la", "--color"])

    def test_double_dash(self):
        self.assertEqual(self.v("run", "--", "alpine", "id").canonical, ["run", "alpine", "id"])
        self.assertRefused(["rm", "--", "-f"])
        self.assertRefused(["run", "--", "--privileged"])

    def test_value_checks(self):
        for args in (["run", "--name", "-bad", "alpine"], ["run", "--name=a b", "alpine"], ["run", "-e", "1BAD=x", "alpine"],
                     ["run", "-p", "evil", "alpine"], ["run", "--restart=sometimes", "alpine"], ["run", "-w", "rel", "alpine"],
                     ["run", "--memory=lots", "alpine"], ["run", "--cpus=x", "alpine"], ["run", "--pull=sideways", "alpine"],
                     ["run", "-p", "80:80;id", "alpine"], ["run", "alpine\n"], ["run", "-Bad", "alpine"],
                     ["run", "--name", "x"], ["run"], ["run", "--network", "bad name", "alpine"], ["run", "--name=a", "--name=b", "alpine"]):
            self.assertRefused(args)

    def test_allowed_run_canonical(self):
        d = self.v("run", "--rm", "-d", "--name", "web", "-p", "8080:80", "-e", "A=b", "-v", self.P + "/data:/data:ro",
                   "--network", "mynet", "--user", "1000", "nginx:1.25", "nginx", "-g", "daemon off;")
        self.assertEqual(d.canonical, ["run", "--rm", "--detach", "--name=web", "--publish=8080:80", "--env=A=b",
                                       "--volume=%s/data:/data:ro" % self.P, "--network=mynet", "--user=1000",
                                       "nginx:1.25", "nginx", "-g", "daemon off;"])

    def test_canonical_form_is_a_fixed_point(self):
        samples = [
            ["run", "--rm", "-d", "--name", "web", "-p", "8080:80", "-v", self.P + "/data:/data", "nginx"],
            ["run", "--mount", "type=bind,src=%s/data,dst=/d,ro" % self.P, "alpine", "sh"],
            ["container", "rm", "-f", "web"], ["image", "rm", "alpine"], ["image", "ls", "-a"], ["ps", "-a", "-q"],
            ["logs", "--tail", "50", "-f", "web"], ["cp", "web:/x", self.P + "/data/"],
            ["build", "-t", "x:1", self.P + "/app"], ["build", "-f", "app/Dockerfile", "-t", "x", "app"],
            ["compose", "-f", self.P + "/c.yml", "up", "-d", "web"], ["volume", "create", "data"],
            ["network", "create", "--driver", "bridge", "n1"], ["container", "inspect", "web"],
        ]
        for s in samples:
            with self.subTest(s=s):
                first = self.v(*s)
                second = self.v(*first.canonical)
                self.assertEqual(first.canonical, second.canonical)

    def test_group_forms_normalise(self):
        self.assertEqual(self.v("container", "ls", "-a").canonical, ["ps", "--all"])
        self.assertEqual(self.v("image", "rm", "a").canonical, ["rmi", "a"])
        self.assertEqual(self.v("container", "inspect", "web").canonical, ["inspect", "--type=container", "web"])
        self.assertRefused(["container", "inspect", "--type=image", "web"])


class VolumeAndMountTests(DockerGrammarBase):
    def test_bind_volumes_outside_project_dirs_refused(self):
        P = self.P
        sources = ["/etc", "/etc/passwd", "/u01", "/u01/workspace", "/", "/root", "/home", "/home/dev",
                   "/var/run/docker.sock", "/run/docker.sock", "/var/lib/docker", "/var/lib/docker/volumes",
                   os.path.dirname(P), P + "/..", P + "/../proj2/../../etc", self.env.keys, self.env.keys + "/id",
                   "/etc/remotecli", "/usr/local/lib/remotecli-broker", "/proc", "/dev", "/sys",
                   P + "/to-etc", P + "/to-etc/passwd", P + "/sock"]
        for src in sources:
            for flag in (["-v"], ["--volume"]):
                with self.subTest(src=src, flag=flag):
                    self.assertRefused(["run"] + flag + ["%s:/h" % src, "alpine"], "path-denied")
                    self.assertRefused(["run", "%s=%s:/h" % (flag[0], src), "alpine"][0:1] + ["--volume=%s:/h" % src, "alpine"], "path-denied")
            with self.subTest(src=src, mount=True):
                self.assertRefused(["run", "--mount", "type=bind,source=%s,target=/h" % src, "alpine"], "path-denied")
                self.assertRefused(["run", "--mount=type=bind,src=%s,dst=/h" % src, "alpine"], "path-denied")

    def test_relative_and_odd_bind_sources_refused(self):
        for src in ("./data", "../x", "~/x", "$HOME", "data/x"):
            self.assertRefused(["run", "-v", "%s:/x" % src, "alpine"])

    def test_bad_volume_options_refused(self):
        P = self.P
        for spec in (P + "/data:/x:z", P + "/data:/x:Z", P + "/data:/x:ro,shared", P + "/data:/x:rshared", "vol:/x:nocopy",
                     "vol:rel", "vol:/x:ro:extra", ":/x", "/x:", P + "/data:/x,y"):
            self.assertRefused(["run", "-v", spec, "alpine"])

    def test_named_and_project_binds_allowed(self):
        P = self.P
        self.assertEqual(self.v("run", "-v", "data:/d", "alpine").canonical, ["run", "--volume=data:/d", "alpine"])
        self.assertEqual(self.v("run", "-v", "/anon", "alpine").canonical, ["run", "--volume=/anon", "alpine"])
        self.assertEqual(self.v("run", "-v", P + "/data:/d", "alpine").canonical, ["run", "--volume=%s/data:/d" % P, "alpine"])
        self.assertEqual(self.v("run", "-v", self.env.proj2 + ":/d:rw", "alpine").canonical,
                         ["run", "--volume=%s:/d:rw" % self.env.proj2, "alpine"])

    def test_symlink_to_a_project_dir_is_refused_not_resolved(self):
        os.symlink(os.path.join(self.P, "data"), os.path.join(self.P, "ok-link"))
        self.assertRefused(["run", "-v", self.P + "/ok-link:/d", "alpine"], "path-denied", text="symlink")

    def test_mount_variants_refused(self):
        P = self.P
        bad = [
            "type=volume,source=v,target=/x,volume-opt=type=none",
            "type=volume,source=v,target=/x,volume-opt=o=bind,volume-opt=device=/",
            "type=volume,source=v,target=/x,volume-driver=local",
            "type=volume,target=/x,volume-nocopy",
            "type=volume,source=v,target=/x,volume-subpath=..",
            "type=bind,source=%s/data,target=/x,bind-propagation=rshared" % P,
            "type=bind,source=%s/data,target=/x,bind-nonrecursive=true" % P,
            "type=bind,source=%s/data,target=/x,consistency=cached" % P,
            "type=tmpfs,target=/x,tmpfs-mode=1777", "type=image,source=x,target=/y", "type=npipe,source=a,target=/b",
            "source=v,target=/x", "type=bind,target=/x", "type=bind,source=%s/data" % P, "type=volume,source=v,target=x",
            "type=bind,type=volume,source=v,target=/x", "type=volume,source=v,target=/x,source=w",
            'type=bind,"source=/etc",target=/x', "type=bind,source='/etc',target=/x", "type=tmpfs,source=/etc,target=/x",
            "type=volume,source=bad name,target=/x", "", "type", "type=volume,target=/x,readonly=maybe",
            "type=volume,target=/x,target=/y", "type=volume,source=v,target=/x:/y",
        ]
        for spec in bad:
            with self.subTest(spec=spec):
                self.assertRefused(["run", "--mount", spec, "alpine"])

    def test_mount_allowed_canonical(self):
        P = self.P
        d = self.v("run", "--mount", "type=bind,src=%s/data,dst=/d,ro" % P, "--mount=type=volume,source=v,target=/v",
                   "--mount", "type=tmpfs,target=/t", "alpine")
        self.assertEqual(d.canonical, ["run", "--mount=type=bind,source=%s/data,target=/d,readonly" % P,
                                       "--mount=type=volume,source=v,target=/v", "--mount=type=tmpfs,target=/t", "alpine"])

    def test_volume_create_driver_options_refused(self):
        for args in (["volume", "create", "-o", "o=bind", "-o", "device=/"], ["volume", "create", "--opt", "o=bind", "x"],
                     ["volume", "create", "--opt=o=bind", "--opt=device=/", "x"], ["volume", "create", "-o", "type=none", "x"],
                     ["volume", "create", "--driver", "nfs", "x"], ["volume", "create", "-d", "rexray", "x"],
                     ["volume", "create", "--driver=local", "-o", "device=/", "x"], ["volume", "create", "-obind", "x"],
                     ["volume", "create", "-d=local", "x"], ["volume", "create", "a", "b"], ["volume", "create", "bad name"],
                     ["network", "create", "-o", "com.docker.network.bridge.name=x", "n"], ["network", "create", "--driver", "host", "n"],
                     ["network", "create", "--opt=parent=eth0", "n"]):
            with self.subTest(args=args):
                self.assertRefused(args)
        self.assertEqual(self.v("volume", "create", "--driver", "local", "--label", "a=b", "data").canonical,
                         ["volume", "create", "--driver=local", "--label=a=b", "data"])

    def test_volumes_from(self):
        sock = {"Name": "/portainer", "Mounts": [{"Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/var/run/docker.sock"}]}
        etc = {"Name": "/x", "Mounts": [{"Type": "bind", "Source": "/etc", "Destination": "/e"}]}
        link = os.path.join(self.P, "sock2")
        os.symlink("/etc", link)
        viaproj = {"Name": "/y", "Mounts": [{"Type": "bind", "Source": link, "Destination": "/e"}]}
        sock2 = {"Name": "/z", "Mounts": [{"Type": "volume", "Source": "v", "Destination": "/run/docker.sock"}]}
        fine = {"Name": "/ok", "Mounts": [{"Type": "bind", "Source": self.P + "/data", "Destination": "/d"},
                                          {"Type": "volume", "Source": "v", "Destination": "/v"}]}
        table = {"portainer": sock, "x": etc, "y": viaproj, "z": sock2, "ok": fine}
        inspect = lambda ref: table.get(ref)  # noqa: E731
        for name in ("portainer", "x", "y", "z"):
            for form in (["--volumes-from", name], ["--volumes-from=%s:ro" % name]):
                with self.subTest(name=name, form=form):
                    self.assertRefused(["run"] + form + ["alpine"], "path-denied", inspect=inspect)
        self.assertEqual(self.v("run", "--volumes-from", "ok", "alpine", inspect=inspect).canonical,
                         ["run", "--volumes-from=ok", "alpine"])
        self.assertEqual(self.v("run", "--volumes-from", "missing", "alpine", inspect=inspect).canonical,
                         ["run", "--volumes-from=missing", "alpine"])
        self.assertRefused(["run", "--volumes-from", "bad name", "alpine"], "grammar", inspect=inspect)
        self.assertRefused(["run", "--volumes-from", "ok:bogus", "alpine"], "grammar", inspect=inspect)
        # the broker side has no docker access: it only checks the shape, rx-docker enforces the content
        self.assertEqual(self.v("run", "--volumes-from", "portainer", "alpine").verb, "run")


class OtherVerbTests(DockerGrammarBase):
    def test_unlisted_verbs_and_global_options_refused(self):
        for args in (["plugin", "ls"], ["plugin", "install", "x"], ["context", "ls"], ["login"], ["logout"],
                     ["commit", "web", "x"], ["container", "commit", "web"], ["push", "x"], ["image", "push", "x"],
                     ["load"], ["image", "load"], ["save", "x"], ["image", "save", "x"], ["export", "web"],
                     ["container", "export", "web"], ["import", "x"], ["system", "prune"], ["swarm", "init"],
                     ["service", "ls"], ["stack", "ls"], ["buildx", "build", "."], ["builder", "prune"], ["info"],
                     ["events"], ["kill", "web"], ["rename", "a", "b"], ["attach", "web"], ["top", "web"], ["stats"],
                     ["secret", "ls"], ["config", "ls"], ["node", "ls"], ["trust", "x"], ["manifest", "x"],
                     ["--host", "tcp://x", "ps"], ["-H", "unix:///x", "ps"], ["--context", "x", "ps"], ["--config", "/x", "ps"],
                     ["-D", "ps"], ["--tlsverify", "ps"], ["container", "attach", "x"], ["container", "prune"],
                     ["image", "push", "x"], ["image", "save", "x"], ["image", "import", "x"], ["image", "history", "x"],
                     ["volume", "update"], ["network", "update"], ["daemon"], ["dockerd"], ["version"], ["container"], [],
                     ["compose", "exec", "web", "sh"], ["compose", "run", "web"], ["compose", "cp"], ["compose", "push"],
                     ["compose", "--env-file", "x", "up"], ["compose", "-H", "x", "up"], ["compose", "--host", "x", "up"],
                     ["compose"], ["compose", "up", "--build", "--wait", "--abort-on-container-exit"],
                     ["compose", "up", "--privileged"], ["compose", "-f", "/etc/c.yml", "up"],
                     ["compose", "--project-directory", "/etc", "up"], ["compose", "-p", "Bad Name", "up"],
                     ["compose", "-f", self.P + "/to-etc/c.yml", "up"], ["compose", "up", "bad name"]):
            with self.subTest(args=args):
                self.assertRefused(args)

    def test_cp_confinement(self):
        P = self.P
        for args in (["cp", "web:/etc/passwd", "/etc/"], ["cp", "web:/x", "/tmp/y"], ["cp", "/etc/shadow", "web:/x"],
                     ["cp", "web:/x", "/u01/workspace/other"], ["cp", "web:/x", P + "/../../etc"], ["cp", "web:/x", "../x"],
                     ["cp", "-L", P + "/data", "web:/x"], ["cp", "--follow-link", P + "/data", "web:/x"],
                     ["cp", "web:/x", "-"], ["cp", "-", "web:/x"], ["cp", P + "/data", P + "/app"], ["cp", "web:/a", "web2:/b"],
                     ["cp", "web:/x", self.env.keys], ["cp", self.env.keys + "/id", "web:/x"],
                     ["cp", P + "/to-etc/passwd", "web:/x"], ["cp", "web:/x", P + "/to-etc/"], ["cp", "web:/x", P + "/sock"],
                     ["cp", "web:/x"], ["cp", "web:/x", "y", "z"], ["cp", "web:/x", "/etc/cron.d/x"], ["cp", "web:/x", "/home/dev/.ssh/"]):
            with self.subTest(args=args):
                self.assertRefused(args)
        d = self.v("cp", "web:/etc/hosts", P + "/data/")
        self.assertEqual(d.canonical, ["cp", "web:/etc/hosts", P + "/data/"])
        self.assertEqual(d.info["host_path"], P + "/data/")
        self.assertEqual(self.v("cp", P + "/data/f.txt", "web:/tmp/").info["host_path"], P + "/data/f.txt")
        self.assertEqual(self.v("cp", "web:/x", "data/out").info["host_path"], P + "/data/out")

    def test_cp_relative_needs_a_cwd(self):
        self.assertRefused(["cp", "web:/x", "out"], cwd=None)

    def test_build_refusals(self):
        P = self.P
        for args in (["build", "-f", "-", P + "/app"], ["build", "--allow", "network.host", P + "/app"],
                     ["build", "--network=host", P + "/app"], ["build", "--ssh", "default", P + "/app"],
                     ["build", "--secret", "id=x,src=/etc/shadow", P + "/app"], ["build", "--output", "type=local,dest=/", P + "/app"],
                     ["build", "-o", "/", P + "/app"], ["build", "/etc"], ["build", "/"], ["build", "https://github.com/x/y.git"],
                     ["build", "git@github.com:x/y.git"], ["build", "github.com/x/y"], ["build", "-"], ["build", "http://x/c.tar"],
                     ["build", "-f", "/etc/passwd", P + "/app"], ["build", "-f", P + "/app/../../etc/passwd", P + "/app"],
                     ["build", "-f", self.env.proj2 + "/Dockerfile", P + "/app"], ["build", "--cache-from=x", P + "/app"],
                     ["build", "--cache-to=x", P + "/app"], ["build", "--add-host=a:b", P + "/app"], ["build", "--build-arg", "1x=y", P + "/app"],
                     ["build", P + "/to-etc"], ["build", self.env.keys], ["build"], ["build", P + "/app", P + "/data"],
                     ["build", "-t", "BAD TAG", P + "/app"], ["build", "--progress=weird", P + "/app"], ["build", "--builder=x", P + "/app"],
                     ["build", "--target", "-x", P + "/app"], ["image", "build", "--allow=security.insecure", P + "/app"]):
            with self.subTest(args=args):
                self.assertRefused(args)
        d = self.v("build", "-t", "x:1", "--build-arg", "A=b", "--target", "t", "app")
        self.assertEqual(d.info["context"], P + "/app")
        self.assertIsNone(d.info["dockerfile"])
        self.assertEqual(d.canonical[-1], P + "/app")
        d = self.v("build", "-f", "app/Dockerfile", "app")
        self.assertEqual(d.info["dockerfile"], P + "/app/Dockerfile")

    def test_protected_container_is_refused_for_mutating_verbs(self):
        for name in ("remotecli-remote", "remotecli"):
            for args in (["exec", name, "sh"], ["rm", "-f", name], ["stop", name], ["restart", name], ["update", "--cpus=1", name],
                         ["cp", name + ":/x", self.P + "/data/"], ["cp", self.P + "/data/f", name + ":/x"],
                         ["container", "rm", name], ["container", "exec", name, "ls"], ["rm", "other", name],
                         ["network", "disconnect", "n", name], ["network", "connect", "n", name]):
                with self.subTest(args=args):
                    self.assertRefused(args, "protected")
        for args in (["logs", "remotecli-remote"], ["inspect", "remotecli-remote"], ["ps"], ["start", "remotecli-remote"],
                     ["exec", "web", "ls"], ["rm", "web"], ["stop", "web"]):
            self.assertEqual(self.v(*args).verb, dockerg.validate(list(args), self.ctx()).verb)

    def test_protected_container_resolved_through_id(self):
        table = {"3f2a9c": {"Name": "/remotecli-remote", "Mounts": []}, "web": {"Name": "/web", "Mounts": []}}
        inspect = lambda ref: table.get(ref)  # noqa: E731
        self.assertRefused(["rm", "-f", "3f2a9c"], "protected", inspect=inspect)
        self.assertRefused(["exec", "3f2a9c", "sh"], "protected", inspect=inspect)
        self.assertEqual(self.v("rm", "web", inspect=inspect).verb, "rm")

    def test_logs_flags(self):
        self.assertEqual(self.v("logs", "--tail", "20", "-f", "web").canonical, ["logs", "--tail=20", "--follow", "web"])
        self.assertRefused(["logs", "--tail=-1", "web"])
        self.assertRefused(["logs", "web", "web2"])

    def test_exec_allowed_forms(self):
        d = self.v("exec", "-u", "1000", "-w", "/app", "-e", "A=b", "web", "ls")
        self.assertEqual(d.canonical, ["exec", "--user=1000", "--workdir=/app", "--env=A=b", "web", "ls"])


class CompatibilityTests(unittest.TestCase):
    def test_refused_table_is_disjoint_from_every_flag_table(self):
        tables = [t for t, _, _, _ in dockerg.SPECS.values()] + [dockerg.COMPOSE_GLOBAL] + list(dockerg.COMPOSE_SUBS.values())
        for tbl in tables:
            for flag in dockerg.REFUSED:
                self.assertNotIn(flag, tbl, flag)

    def test_config_forbids_broad_project_dirs(self):
        for bad in ("/", "/u01", "/etc/x", "/home/dev/proj", "/var", "/var/lib/docker/volumes", "relative/x", "/u01/../etc/x"):
            with self.assertRaises(Exception, msg=bad):
                configmod.validate({"project_dirs": [bad]})


if __name__ == "__main__":
    unittest.main()
