import unittest

from rxlib import hostclis
from rxlib.errors import Refusal

REFUSED = {
    "gh": [
        ["alias", "set", "x", "!id"], ["alias", "list"], ["alias", "delete", "x"],
        ["extension", "install", "owner/repo"], ["extension", "exec", "x"], ["extension", "list"],
        ["config", "set", "git_protocol", "ssh"], ["config", "get", "x"],
        ["api", "/user"], ["api", "--hostname", "evil.example", "/x"], ["api", "-H", "Authorization: x", "/x"],
        ["auth", "token"], ["auth", "login"], ["auth", "status"], ["auth", "refresh"],
        ["ssh-key", "add", "k.pub"], ["gpg-key", "list"], ["secret", "set", "X"], ["codespace", "ssh"],
        ["pr", "list", "--hostname", "evil.example"], ["pr", "list", "--hostname=evil.example"],
        ["pr", "view", "1", "--header", "X: y"], ["pr", "view", "1", "--header=X: y"], ["pr", "view", "1", "-H", "x"],
        ["pr", "list", "--input", "f.json"], ["issue", "create", "--body-file", "/etc/passwd"],
        ["issue", "create", "-F", "/etc/passwd"], ["pr", "create", "--body-file=-"],
        ["repo", "clone", "x/y"], ["repo", "create", "x"], ["repo", "delete", "x/y"], ["repo", "fork"],
        ["release", "create", "v1"], ["release", "delete", "v1"], ["release", "download", "v1"],
        ["workflow", "run", "x.yml"], ["workflow", "enable", "x"], ["run", "download", "1"],
        ["gist", "create"], ["pr", "checkout", "1"], ["browse"], ["status"], ["search", "repos", "x"],
        ["variable", "set", "X"], ["label", "create", "x"], ["cache", "delete", "x"], ["org", "list"],
        ["pr", "lis"], ["pr", "list", "--stat", "open"], ["pr", "list", "-sL"], ["pr", "list", "-sopen"],
        ["pr", "list", "--state=open", "--unknown"], ["-R", "x/y", "pr", "list"], ["pr"], ["repo"], [],
        ["pr", "list", "--limit"], ["pr", "list", "extra"], ["pr", "view", "1", "2"],
        ["pr", "list", "--state", "a", "--state", "b"],
    ],
    "glab": [
        ["alias", "set", "x", "y"], ["config", "set", "x", "y"], ["api", "projects"], ["auth", "login"],
        ["auth", "status"], ["mr", "list", "--hostname", "evil.example"], ["issue", "list", "--hostname=evil"],
        ["repo", "clone", "x"], ["ssh-key", "add"], ["variable", "set", "X"], ["release", "create"],
        ["mr", "lis"], ["mr", "list", "--assign", "x"], ["mr", "list", "-Ax"], ["ci", "delete"], ["token", "list"],
        ["mr"], [], ["mr", "list", "--token", "x"],
    ],
    "wrangler": [
        ["login"], ["logout"], ["publish"], ["init"], ["generate"], ["delete"], ["types"], ["pages", "deploy"],
        ["d1", "execute", "x"], ["deploy", "--api-token", "x"], ["deploy", "--api-token=x"],
        ["whoami", "--api-token", "x"], ["kv", "key", "list", "--api-token=x"], ["deploy", "--config", "/etc/w.toml"],
        ["deploy", "-c", "x.toml"], ["secret", "bulk", "f.json"], ["kv", "bulk", "put", "f.json"],
        ["kv", "key", "put", "k", "v", "--path", "f"], ["r2", "object", "put", "b/k", "--file", "/etc/passwd"],
        ["r2", "object", "get", "b/k", "--file", "/x"], ["dev", "--ip", "0.0.0.0"], ["dev", "--ip=0.0.0.0"],
        ["dev", "--inspector-port", "9229"], ["dev", "--port", "80"], ["dev", "--port", "99999"],
        ["dev", "--port", "8800"], ["dev", "--port", "abc"], ["deploy", "/etc/x.js"], ["deploy", "../x.js"],
        ["deploy", "a/../../x.js"], ["deploy", "~/x.js"], ["tail", "w", "--header", "x"], ["secret"], ["kv"],
        ["kv", "key"], ["r2", "object"], ["deploy", "--en", "prod"], ["deploy", "-ep"], [],
    ],
}

ALLOWED = [
    ("gh", ["pr", "list"], "pr list", ["pr", "list"]),
    ("gh", ["pr", "list", "-s", "open", "--limit=5", "--json", "number"], "pr list", ["pr", "list", "--state=open", "--limit=5", "--json=number"]),
    ("gh", ["pr", "view", "12", "-R", "o/r", "--comments"], "pr view", ["pr", "view", "--repo=o/r", "--comments", "12"]),
    ("gh", ["issue", "create", "--title", "t", "--body", "b", "-l", "bug", "-l", "ui"], "issue create",
     ["issue", "create", "--title=t", "--body=b", "--label=bug", "--label=ui"]),
    ("gh", ["repo", "view", "o/r"], "repo view", ["repo", "view", "o/r"]),
    ("gh", ["run", "list", "--workflow", "ci.yml"], "run list", ["run", "list", "--workflow=ci.yml"]),
    ("gh", ["workflow", "view", "ci.yml", "--yaml"], "workflow view", ["workflow", "view", "--yaml", "ci.yml"]),
    ("gh", ["release", "list"], "release list", ["release", "list"]),
    ("gh", ["issue", "view", "--", "-weird"], "issue view", ["issue", "view", "--", "-weird"]),
    ("glab", ["mr", "list"], "mr list", ["mr", "list"]),
    ("glab", ["mr", "view", "5", "-R", "g/p"], "mr view", ["mr", "view", "--repo=g/p", "5"]),
    ("glab", ["ci", "status", "-b", "main"], "ci status", ["ci", "status", "--branch=main"]),
    ("glab", ["issue", "list", "-l", "a"], "issue list", ["issue", "list", "--label=a"]),
    ("wrangler", ["whoami"], "whoami", ["whoami"]),
    ("wrangler", ["deployments", "list", "--json"], "deployments list", ["deployments", "list", "--json"]),
    ("wrangler", ["deployments"], "deployments", ["deployments"]),
    ("wrangler", ["deploy", "--env", "prod", "--dry-run"], "deploy", ["deploy", "--env=prod", "--dry-run"]),
    ("wrangler", ["deploy", "src/index.js"], "deploy", ["deploy", "src/index.js"]),
    ("wrangler", ["kv", "key", "get", "k", "--binding", "B"], "kv key get", ["kv", "key", "get", "--binding=B", "k"]),
    ("wrangler", ["r2", "bucket", "list"], "r2 bucket list", ["r2", "bucket", "list"]),
    ("wrangler", ["secret", "list"], "secret list", ["secret", "list"]),
    ("wrangler", ["tail", "w", "--format", "json"], "tail", ["tail", "--format=json", "w"]),
    ("wrangler", ["versions", "list"], "versions list", ["versions", "list"]),
    ("wrangler", ["dev"], "dev", ["dev", "--ip=127.0.0.1"]),
    ("wrangler", ["dev", "--port", "8788", "--local"], "dev", ["dev", "--port=8788", "--local", "--ip=127.0.0.1"]),
]


class HostCliGrammarTests(unittest.TestCase):
    def test_refused_table(self):
        for tool, cases in REFUSED.items():
            for args in cases:
                with self.subTest(tool=tool, args=args):
                    with self.assertRaises(Refusal):
                        hostclis.validate(tool, args, (8787, 8799))

    def test_allowed_table_and_canonical_form(self):
        for tool, args, verb, canonical in ALLOWED:
            with self.subTest(tool=tool, args=args):
                parsed = hostclis.validate(tool, args, (8787, 8799))
                self.assertEqual(parsed.verb, verb)
                if canonical is not None:
                    self.assertEqual(parsed.canonical, canonical)

    def test_double_dash_protects_dash_positionals(self):
        with self.assertRaises(Refusal):
            hostclis.validate("gh", ["issue", "view", "-weird"])
        self.assertEqual(hostclis.validate("gh", ["issue", "view", "--", "-weird"]).canonical,
                         ["issue", "view", "--", "-weird"])

    def test_no_tool_table_contains_a_never_flag(self):
        for grammar in hostclis.GRAMMARS.values():
            for key, spec in grammar.items():
                for never in hostclis.NEVER:
                    self.assertNotIn(never, spec.tbl, (key, never))

    def test_no_forbidden_subcommand_in_tables(self):
        banned = {"gh": {"alias", "extension", "config", "api", "auth", "ssh-key", "gpg-key", "secret", "codespace"},
                  "glab": {"alias", "config", "api", "auth"},
                  "wrangler": {"login", "publish", "logout"}}
        for tool, names in banned.items():
            heads = {k[0] for k in hostclis.GRAMMARS[tool]}
            self.assertFalse(heads & names, tool)


if __name__ == "__main__":
    unittest.main()
