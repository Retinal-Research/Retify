"""Unit tests of the relay: sessions by name, keys, validation, later-time-wins, the append-only log,
progress without answers, CORS, the backup with a fake uploader, and the disagreement review.

    python tests/test_relay.py
"""
import json
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "relay"))
import relay  # noqa: E402

PAGE = "https://retinal-research.github.io"


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        data = self.tmp / "data"
        data.mkdir()
        (data / "manifest.json").write_text(json.dumps({"sets": [{"id": "s1", "dir": "a/", "cases": ["1_left.jpg", "2_right.jpg", "3_left.jpg"]}]}))
        self.s = {**relay.DEFAULTS, "data_url": data.as_uri() + "/", "data_dir": str(self.tmp / "answers"),
                  "origins": [PAGE, "http://127.0.0.1:*"], "port": 0, "sessions_per_day": 3}
        self.store = relay.Store(self.s)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(self.store, relay.Limiter(self.s), self.s))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/api/retify"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def call(self, method, path, body=None, key="", origin=PAGE):
        req = urllib.request.Request(self.base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", "Origin": origin, "X-Retify-Key": key})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read()), r.headers
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), e.headers

    def answer(self, image, v, t="2026-11-07T10:00:00", note=""):
        return {"image": image, "hallucination": v, "note": note, "time": t}

    def test_sessions_by_name(self):
        st, a, _ = self.call("POST", "/sessions", {"name": "Wang, Yalin"})
        self.assertEqual(st, 200)
        self.assertTrue(relay.SESSION.match(a["id"]) and len(a["key"]) == 32)
        for typed in ("wang", "YALIN", "Yalin Wang", "wáng"):
            st, f, _ = self.call("POST", "/sessions/find", {"name": typed})
            self.assertEqual([m["id"] for m in f["matches"]], [a["id"]], typed)
        _, f, _ = self.call("POST", "/sessions/find", {"name": "Smith"})
        self.assertEqual(f["matches"], [])
        # entering again gives another key; both work
        _, b, _ = self.call("POST", "/sessions/enter", {"id": a["id"]})
        for k in (a["key"], b["key"]):
            self.assertEqual(self.call("GET", f"/labels?set=s1&session={a['id']}", key=k)[0], 200)
        # the keys never leave the machine in clear
        self.assertNotIn(a["key"], (self.tmp / "answers" / "sessions.json").read_text())

    def test_keys_separate_sessions(self):
        _, a, _ = self.call("POST", "/sessions", {"name": "Reviewer One"})
        _, b, _ = self.call("POST", "/sessions", {"name": "Reviewer Two"})
        st, _, _ = self.call("POST", "/labels", {"set": "s1", "session": a["id"], "answers": [self.answer("1_left.jpg", 1)]}, key=b["key"])
        self.assertEqual(st, 403)
        st, r, _ = self.call("POST", "/labels", {"set": "s1", "session": a["id"], "answers": [self.answer("1_left.jpg", 1)]}, key=a["key"])
        self.assertEqual((st, r["stored"]), (200, 1))

    def test_validation(self):
        _, a, _ = self.call("POST", "/sessions", {"name": "Val Idator"})
        bad = [
            {"set": "nope", "answers": [self.answer("1_left.jpg", 0)]},
            {"set": "s1", "answers": [self.answer("9_left.jpg", 0)]},
            {"set": "s1", "answers": [self.answer("1_left.jpg", 2)]},
            {"set": "s1", "answers": [self.answer("1_left.jpg", True)]},
            {"set": "s1", "answers": [self.answer("1_left.jpg", 0, note="x" * 501)]},
            {"set": "s1", "answers": [self.answer("1_left.jpg", 0, t="yesterday")]},
            {"set": "s1", "answers": []},
            {"set": "s1", "answers": [self.answer("1_left.jpg", 0), self.answer("9_left.jpg", 0)]},  # one bad item rejects the batch
        ]
        for b in bad:
            st, _, _ = self.call("POST", "/labels", {**b, "session": a["id"]}, key=a["key"])
            self.assertEqual(st, 400, b)
        self.assertEqual(self.store.labels("s1", a["id"]), {})
        big = {"set": "s1", "session": a["id"], "answers": [self.answer("1_left.jpg", 0, note="x" * 400)] * 700}
        self.assertEqual(self.call("POST", "/labels", big, key=a["key"])[0], 413)
        self.assertEqual(self.call("POST", "/sessions", {"name": "   "})[0], 400)

    def test_later_time_wins_and_log_is_kept(self):
        _, a, _ = self.call("POST", "/sessions", {"name": "Time Keeper"})
        post = lambda *ans: self.call("POST", "/labels", {"set": "s1", "session": a["id"], "answers": list(ans)}, key=a["key"])
        post(self.answer("1_left.jpg", 1, "2026-11-07T10:00:05"))
        post(self.answer("1_left.jpg", 0, "2026-11-07T10:00:01"))  # an older answer arriving late
        post(self.answer("2_right.jpg", 0, "2026-11-07T10:00:02"), self.answer("2_right.jpg", 1, "2026-11-07T10:00:09"))
        _, got, _ = self.call("GET", f"/labels?set=s1&session={a['id']}", key=a["key"])
        self.assertEqual(got["labels"]["1_left.jpg"]["hallucination"], 1)
        self.assertEqual(got["labels"]["2_right.jpg"]["hallucination"], 1)
        log = (self.tmp / "answers" / "log" / "s1" / f"{a['id']}.jsonl").read_text().splitlines()
        self.assertEqual(len(log), 4)
        self.assertTrue(all(len(json.loads(x)["ip"]) == 16 and "127.0.0.1" not in x for x in log))
        # a new store reads the same answers back from disk
        self.assertEqual(relay.Store(self.s).labels("s1", a["id"]), got["labels"])

    def test_progress_shows_counts_not_answers_or_names(self):
        _, a, _ = self.call("POST", "/sessions", {"name": "Alpha Reviewer"})
        _, b, _ = self.call("POST", "/sessions", {"name": "Beta Reviewer"})
        self.call("POST", "/sessions", {"name": "Typo Nobody"})  # never answers: not listed
        self.call("POST", "/labels", {"set": "s1", "session": b["id"], "answers": [self.answer("2_right.jpg", 0)]}, key=b["key"])
        time.sleep(1.1)  # the log keeps whole seconds
        self.call("POST", "/labels", {"set": "s1", "session": a["id"], "answers": [self.answer("1_left.jpg", 1), self.answer("3_left.jpg", 0)]}, key=a["key"])
        st, p, _ = self.call("GET", "/progress?set=s1")
        self.assertEqual(st, 200)
        self.assertEqual(p["cases"], 3)
        # in the order they first answered, whatever the counts; names masked
        self.assertEqual([(r["name"], r["answered"]) for r in p["reviewers"]], [("Be*a Revi***r", 1), ("Al**a Revi***r", 2)])
        text = json.dumps(p)
        for secret in ("hallucination", "Alpha", "Beta", "Reviewer", a["id"], b["id"]):
            self.assertNotIn(secret, text)
        # the caller's own row, only with its key
        _, mine, _ = self.call("GET", f"/progress?set=s1&session={a['id']}", key=a["key"])
        self.assertEqual([r.get("you", False) for r in mine["reviewers"]], [False, True])
        _, forged, _ = self.call("GET", f"/progress?set=s1&session={a['id']}", key=b["key"])
        self.assertFalse(any(r.get("you") for r in forged["reviewers"]))

    def test_masked_names(self):
        for name, want in [("Tina", "Ti*a"), ("Sai", "S*i"), ("Tina Vascullensky", "Ti*a Vascul*****y"), ("Wang, Yalin", "Wa*g, Ya**n"),
                           ("Al", "A*"), ("J", "J"), ("王亚林", "王*林")]:
            self.assertEqual(relay.masked(name), want, name)

    def test_cors_and_limits(self):
        st, _, h = self.call("GET", "/status")
        self.assertEqual((st, h["Access-Control-Allow-Origin"]), (200, PAGE))
        self.assertEqual(self.call("GET", "/status", origin="https://evil.example")[0], 403)
        self.assertEqual(self.call("GET", "/status", origin="http://127.0.0.1:8811")[0], 200)
        req = urllib.request.Request(self.base + "/labels", method="OPTIONS", headers={"Origin": PAGE, "Access-Control-Request-Method": "POST"})
        with urllib.request.urlopen(req) as r:
            self.assertIn("X-Retify-Key", r.headers["Access-Control-Allow-Headers"])
        codes = [self.call("POST", "/sessions", {"name": f"Many Names{i}"})[0] for i in range(5)]
        self.assertEqual(codes, [200, 200, 200, 429, 429])  # sessions_per_day = 3

    def test_backup_batches_and_hides_keys(self):
        _, a, _ = self.call("POST", "/sessions", {"name": "Backup Person"})
        self.call("POST", "/labels", {"set": "s1", "session": a["id"], "answers": [self.answer("1_left.jpg", 0)]}, key=a["key"])
        commits = []

        class FakeApi:
            def create_commit(self, repo, ops, **kw):
                commits.append({o.path_in_repo: o.data for o in ops})

        class Op:
            def __init__(self, path, data):
                self.path_in_repo, self.data = path, data

        sys.modules["huggingface_hub"] = types.SimpleNamespace(HfApi=FakeApi, CommitOperationAdd=Op)
        relay.time.sleep, real_sleep = (lambda s: real_sleep(0.05)), relay.time.sleep
        try:
            b = relay.Backup(self.store, {**self.s, "hf": {**self.s["hf"], "repo": "x/y", "every_minutes": 1}})
            b.start()
            real_sleep(0.5)
        finally:
            relay.time.sleep = real_sleep
        self.assertEqual(len(commits), 1)  # one commit for all changes, none while nothing changed
        files = commits[0]
        self.assertEqual(sorted(files), ["current/s1/%s.json" % a["id"], "log/s1/%s.jsonl" % a["id"], "sessions.json"])
        self.assertNotIn("keys", json.loads(files["sessions.json"])[a["id"]])



class ReviewTest(unittest.TestCase):
    """Disagreement: the reviewers named in guidelines.json, their list of cases, and their own decisions."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        data = self.tmp / "data"
        data.mkdir()
        self.cases = [f"{i}_left.jpg" for i in range(40)]
        (data / "manifest.json").write_text(json.dumps({"sets": [{"id": "s1", "dir": "a/", "cases": self.cases}]}))
        guide = self.tmp / "guidelines.json"
        guide.write_text(json.dumps({"disagreement": {"reviewers": ["oana"], "min_annotations": 30}}))
        self.s = {**relay.DEFAULTS, "data_url": data.as_uri() + "/", "data_dir": str(self.tmp / "answers"),
                  "origins": [PAGE], "port": 0, "guidelines_url": str(guide)}
        self.store = relay.Store(self.s)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(self.store, relay.Limiter(self.s), self.s))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/api/retify"
        # three annotators: 20 cases all Yes, 10 all No, then three kinds of disagreement (6, 3 and 1 cases)
        votes = {"A": [0] * 20 + [1] * 10 + [0] * 6 + [1] * 3 + [1],
                 "B": [0] * 20 + [1] * 10 + [1] * 6 + [0] * 3 + [1],
                 "C": [0] * 20 + [1] * 10 + [0] * 6 + [0] * 3 + [0]}
        self.who = {}
        for name, vs in votes.items():
            _, a, _ = self.call("POST", "/sessions", {"name": f"Annotator {name}"})
            self.who[name] = a
            self.call("POST", "/labels", {"set": "s1", "session": a["id"],
                                          "answers": [{"image": c, "hallucination": v, "note": "", "time": "2026-11-17T10:00:00"} for c, v in zip(self.cases, vs)]}, key=a["key"])

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    call = RelayTest.call

    def test_reviewers_by_whole_word(self):
        _, oana, _ = self.call("POST", "/sessions", {"name": "Oana Dumitrascu"})
        _, joana, _ = self.call("POST", "/sessions", {"name": "Joana Example"})
        self.assertTrue(self.store.is_reviewer(oana["id"]))
        self.assertFalse(self.store.is_reviewer(joana["id"]))
        _, r, _ = self.call("GET", f"/review?set=s1&session={joana['id']}", key=joana["key"])
        self.assertEqual(r["cases"], [])

    def test_the_list(self):
        _, oana, _ = self.call("POST", "/sessions", {"name": "Oana Dumitrascu"})
        st, r, _ = self.call("GET", f"/review?set=s1&session={oana['id']}", key=oana["key"])
        self.assertEqual((st, r["set"]), (200, "s1@disagreement"))
        self.assertEqual(r["cases"], self.cases[30:40])  # every disputed case, in the set's order, nothing else
        # a new disagreement shows up
        self.call("POST", "/labels", {"set": "s1", "session": self.who["C"]["id"],
                                      "answers": [{"image": self.cases[0], "hallucination": 1, "note": "", "time": "2026-11-17T11:00:00"}]}, key=self.who["C"]["key"])
        _, again, _ = self.call("GET", f"/review?set=s1&session={oana['id']}", key=oana["key"])
        self.assertEqual(again["cases"], [self.cases[0]] + self.cases[30:40])

    def test_decisions_are_the_reviewers_own(self):
        _, oana, _ = self.call("POST", "/sessions", {"name": "Oana Dumitrascu"})
        _, r, _ = self.call("GET", f"/review?set=s1&session={oana['id']}", key=oana["key"])
        inside = r["cases"][0]
        outside = next(c for c in self.cases if c not in r["cases"])
        ans = lambda c: {"image": c, "hallucination": 1, "note": "", "time": "2026-11-17T12:00:00"}
        a = self.who["A"]
        self.assertEqual(self.call("POST", "/labels", {"set": "s1@disagreement", "session": a["id"], "answers": [ans(inside)]}, key=a["key"])[0], 403)
        self.assertEqual(self.call("POST", "/labels", {"set": "s1@disagreement", "session": oana["id"], "answers": [ans(outside)]}, key=oana["key"])[0], 400)
        self.assertEqual(self.call("POST", "/labels", {"set": "s1@disagreement", "session": oana["id"], "answers": [ans(inside)]}, key=oana["key"])[0], 200)
        _, mine, _ = self.call("GET", f"/labels?set=s1@disagreement&session={oana['id']}", key=oana["key"])
        _, plain, _ = self.call("GET", f"/labels?set=s1&session={oana['id']}", key=oana["key"])
        self.assertEqual((list(mine["labels"]), plain["labels"]), ([inside], {}))
        self.assertTrue((self.tmp / "answers" / "current" / "s1@disagreement" / f"{oana['id']}.json").exists())
        # the progress of the set counts annotations, not decisions
        _, prog, _ = self.call("GET", "/progress?set=s1")
        self.assertEqual(len(prog["reviewers"]), 3)


class PrivateTest(unittest.TestCase):
    """A private image set: a folder on the lab machine, shown only to sessions, its answers never backed up,
    and a task with four options (from guidelines.json)."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        data = self.tmp / "data"
        data.mkdir()
        (data / "manifest.json").write_text(json.dumps({"sets": [{"id": "s1", "dir": "a/", "cases": ["1_left.jpg", "2_right.jpg"]}]}))
        images = self.tmp / "private"
        images.mkdir()
        for n in ("b.jpg", "a.jpg", "unlisted.jpg"):
            (images / n).write_bytes(b"\xff\xd8 picture " + n.encode())
        (self.tmp / "secret.txt").write_text("not an image of the set")
        order = self.tmp / "order.txt"
        order.write_text("b.jpg\na.jpg\nmissing.jpg\n")
        guide = self.tmp / "guidelines.json"
        guide.write_text(json.dumps({"tasks": {"source": {"options": [{"label": x} for x in "wxyz"]}, "hallucination": {}}}))
        self.s = {**relay.DEFAULTS, "data_url": data.as_uri() + "/", "data_dir": str(self.tmp / "answers"),
                  "origins": [PAGE], "port": 0, "guidelines_url": str(guide),
                  "private_sets": [{"id": "p1", "title": "Private", "task": "source", "images": str(images), "order": str(order)}]}
        self.store = relay.Store(self.s)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(self.store, relay.Limiter(self.s), self.s))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/api/retify"
        _, self.me, _ = self.call("POST", "/sessions", {"name": "Private Viewer"})

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    call = RelayTest.call

    def raw(self, path, key=""):
        req = urllib.request.Request(self.base + path, headers={"Origin": PAGE, "X-Retify-Key": key})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read(), r.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers

    def test_listed_only_for_sessions(self):
        _, status, _ = self.call("GET", "/status")
        self.assertEqual(status["sets"], ["s1"])
        self.assertEqual(self.call("GET", "/sets?session=" + self.me["id"])[0], 403)
        st, r, _ = self.call("GET", "/sets?session=" + self.me["id"], key=self.me["key"])
        self.assertEqual(st, 200)
        self.assertEqual(r["sets"], [{"id": "p1", "title": "Private", "task": "source", "cases": ["b.jpg", "a.jpg"], "private": True}])
        self.assertEqual(self.call("GET", "/progress?set=p1")[0], 403)
        self.assertEqual(self.call("GET", f"/progress?set=p1&session={self.me['id']}", key=self.me["key"])[0], 200)

    def test_images_for_sessions_only(self):
        q = f"/image?set=p1&session={self.me['id']}&name="
        self.assertEqual(self.raw(q + "a.jpg")[0], 403)
        st, body, h = self.raw(q + "a.jpg", self.me["key"])
        self.assertEqual((st, body, h["Content-Type"]), (200, b"\xff\xd8 picture a.jpg", "image/jpeg"))
        self.assertIn("no-store", h["Cache-Control"])
        for name in ("unlisted.jpg", "../secret.txt", "missing.jpg"):
            self.assertEqual(self.raw(q + urllib.parse.quote(name), self.me["key"])[0], 404, name)
        self.assertEqual(self.raw(f"/image?set=s1&session={self.me['id']}&name=1_left.jpg", self.me["key"])[0], 404)

    def test_options_of_the_task(self):
        ans = lambda s, c, v: self.call("POST", "/labels", {"set": s, "session": self.me["id"], "answers": [
            {"image": c, "hallucination": v, "note": "", "time": "2026-12-07T10:00:00"}]}, key=self.me["key"])[0]
        self.assertEqual(ans("p1", "a.jpg", 3), 200)
        self.assertEqual(ans("p1", "a.jpg", 4), 400)
        self.assertEqual(ans("s1", "1_left.jpg", 1), 200)
        self.assertEqual(ans("s1", "1_left.jpg", 2), 400)

    def test_private_answers_are_not_backed_up(self):
        for s, c in (("p1", "a.jpg"), ("s1", "1_left.jpg")):
            self.call("POST", "/labels", {"set": s, "session": self.me["id"], "answers": [
                {"image": c, "hallucination": 1, "note": "", "time": "2026-12-07T10:00:00"}]}, key=self.me["key"])
        commits = []

        class FakeApi:
            def create_commit(self, repo, ops, **kw):
                commits.append(sorted(o.path_in_repo for o in ops))

        class Op:
            def __init__(self, path, data):
                self.path_in_repo, self.data = path, data

        sys.modules["huggingface_hub"] = types.SimpleNamespace(HfApi=FakeApi, CommitOperationAdd=Op)
        relay.time.sleep, real_sleep = (lambda s: real_sleep(0.05)), relay.time.sleep
        try:
            relay.Backup(self.store, {**self.s, "hf": {**self.s["hf"], "repo": "x/y"}}).start()
            real_sleep(0.5)
        finally:
            relay.time.sleep = real_sleep
        self.assertEqual(commits, [["current/s1/%s.json" % self.me["id"], "log/s1/%s.jsonl" % self.me["id"], "sessions.json"]])
        self.assertTrue((self.tmp / "answers" / "current" / "p1" / f"{self.me['id']}.json").exists())


if __name__ == "__main__":
    unittest.main(verbosity=1)
