import json
import unittest

from .helpers import Env


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(self)

    def refused(self, raw, reason="bad-request"):
        r = self.env.call(raw)
        self.assertEqual(r.rc, 0)
        self.assertIsNotNone(r.trailer, r.out)
        self.assertEqual(r.trailer["code"], 126)
        self.assertTrue(r.trailer["denied"])
        self.assertEqual(r.trailer["reason"], reason)
        self.assertEqual(r.body, b"")
        self.assertEqual(self.env.calls(), [])
        return r

    def test_ping(self):
        r = self.env.call({"v": 1, "verb": "ping"})
        self.assertEqual(r.body, b"pong\n")
        self.assertEqual(r.trailer, {"code": 0, "denied": False, "truncated": False, "reason": None, "v": 1})
        self.assertTrue(r.out.endswith(b"\n"))
        self.assertIn(b"\n@@RX-EXIT@@{", r.out)

    def test_trailer_key_order_and_final_bytes(self):
        r = self.env.argv("gh", "pr", "list")
        last = r.out.rsplit(b"\n", 2)[-2]
        self.assertEqual(last, b'@@RX-EXIT@@{"code":0,"denied":false,"truncated":false,"reason":null,"v":1}')
        self.assertTrue(r.out.endswith(b"\n"))

    def test_duplicate_keys(self):
        self.refused(b'{"v":1,"argv":["gh","pr","list"],"argv":["gh","pr","list"]}')

    def test_duplicate_keys_nested(self):
        self.refused(b'{"v":1,"argv":["gh"],"cwd":"/x","cwd":"/y"}')

    def test_nul_raw(self):
        self.refused(b'{"v":1,"argv":["gh","pr\x00"]}')

    def test_nul_escaped(self):
        self.refused(b'{"v":1,"argv":["gh","pr\\u0000list"]}')

    def test_invalid_utf8(self):
        self.refused(b'{"v":1,"argv":["gh","\xff\xfe"]}')

    def test_oversize_body(self):
        big = json.dumps({"v": 1, "argv": ["gh", "pr", "list", "x" * 70000]}).encode()
        self.refused(big)

    def test_unknown_env_key(self):
        self.refused({"v": 1, "argv": ["gh", "pr", "list"], "env": {"GH_TOKEN": "x"}})

    def test_unknown_other_key(self):
        self.refused({"v": 1, "argv": ["gh", "pr", "list"], "stdin": "x"})

    def test_too_many_args(self):
        self.refused({"v": 1, "argv": ["gh"] + ["a"] * 64})

    def test_arg_too_long(self):
        self.refused({"v": 1, "argv": ["gh", "pr", "a" * 5000]})

    def test_non_object_and_garbage(self):
        for raw in (b"[]", b"null", b"not json", b"", b"NaN", b'{"v":1,"argv":["gh"],"x":NaN}'):
            self.refused(raw)

    def test_bad_version_and_shape(self):
        for req in ({"argv": ["gh"]}, {"v": 2, "argv": ["gh"]}, {"v": True, "argv": ["gh"]},
                    {"v": 1}, {"v": 1, "verb": "ping", "argv": ["gh"]}, {"v": 1, "verb": "shell"},
                    {"v": 1, "argv": []}, {"v": 1, "argv": "gh pr list"}, {"v": 1, "argv": [1]},
                    {"v": 1, "argv": [""]}, {"v": 1, "argv": ["gh"], "cwd": "relative"}):
            self.refused(req)

    def test_exactly_one_object_no_bytes_after_it(self):
        for tail in (b"x", b"}", b"\n{}", b"\n\n[]", b" 1"):
            self.refused(b'{"v":1,"verb":"ping"}' + tail)
        r = self.env.call(b'{"v":1,"verb":"ping"}\n  \n')       # trailing whitespace is not "bytes after it"
        self.assertEqual(r.trailer["code"], 0)

    def test_trailing_garbage_second_object(self):
        self.refused(b'{"v":1,"verb":"ping"}{"v":1,"verb":"ping"}')


if __name__ == "__main__":
    unittest.main()
