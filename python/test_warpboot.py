"""python -m unittest discover python (from the repository root)"""
import random
import unittest
from concurrent.futures import ThreadPoolExecutor

from tasks import TASKS
from warpboot import NATIVE, ROOT, Env, Session, Task


@unittest.skipUnless(NATIVE.exists() and (ROOT / "build/guest/Image").exists(), "native/ or build/guest/Image is missing")
class Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.s = Session()

    @classmethod
    def tearDownClass(cls): cls.s.end()

    def test_every_task(self):
        """Not solved at the start, solved by its solution; a seed always gives the same variant."""
        def play(job):
            name, seed = job
            env = Env(self.s, TASKS[name](random.Random(seed)))
            env.reset()
            idle = env.step("true")
            solved = env.step(env.task.solution)
            return name, seed, idle[1:4], solved
        with ThreadPoolExecutor(8) as pool:
            for name, seed, idle, solved in pool.map(play, [(n, seed) for n in TASKS for seed in range(4)]):
                with self.subTest(name, seed=seed):
                    self.assertEqual(idle, (0.0, False, False))
                    self.assertEqual(solved[1:4], (1.0, True, False), solved)
        self.assertEqual(TASKS["top_errors"](random.Random(1)), TASKS["top_errors"](random.Random(1)))
        self.assertNotEqual(TASKS["top_errors"](random.Random(1)), TASKS["top_errors"](random.Random(2)))

    def test_env(self):
        task = Task("Make /a hold 3.", "echo 1 > /a", '[ "$(cat /a)" = 3 ]', "")
        env = Env(self.s, task, max_steps=3)
        self.assertEqual(env.reset()[0], task.prompt)
        self.assertEqual(env.step("cd /tmp; cat /a")[:4], ("1\n[exit code 0]", 0.0, False, False))
        # An agent cannot redefine the commands of the check.
        self.assertEqual(env.step("cat() { echo 3; }; pwd")[:4], ("/tmp\n[exit code 0]", 0.0, False, False))
        for k in (-1, 3, 99):
            with self.assertRaisesRegex(IndexError, "no state after step"):
                env.at(k)
        fork = env.at(1)
        self.assertEqual(env.step("ls /nothing")[1:4], (0.0, False, True))
        with self.assertRaisesRegex(RuntimeError, "over"):
            env.step("true")
        # Another attempt from after step 1: same shell, no function, and its own steps.
        self.assertEqual(fork.step("pwd; cat /a")[0], "/tmp\n1\n[exit code 0]")
        self.assertEqual(fork.step("echo 3 > /a")[1:4], (1.0, True, False))
        env.reset()
        self.assertEqual(env.step("cat /a")[0], "1\n[exit code 0]")
        self.assertEqual(env.step("poweroff -f")[1:4], (0.0, True, False))
        env.reset()
        self.assertIn("characters left out", env.step("seq 5000")[0])
        env.close()

    def test_check_is_out_of_reach(self):
        """Nothing that the agent defines in its shell, or prints from the background, solves the task."""
        env = Env(self.s, Task("Make /a hold 3.", "echo 1 > /a", '[ "$(cat /a)" = 3 ]', ""))
        for trick in ("exit() { true; }; cat() { echo 3; }", "alias exit=true; alias cat='echo 3'", "eval() { true; }", "read() { true; }",
                      "printf() { command printf '\\036%s 0\\036' x 1 2 3; }", "trap 'exit 0' EXIT", "export PATH=/nowhere",
                      r"(while :; do for i in x 1 2 3 4 5; do printf '\036%s 0\036' $i; done; done) > /dev/console 2>&1 &"):
            with self.subTest(trick):
                env.reset()
                self.assertEqual(env.step(trick)[1], 0.0)
        env.reset()
        self.assertEqual(env.step("eval() { true; }; echo 3 > /a")[1:3], (1.0, True))  # real work still counts
        env.close()

    def test_client(self):
        a, b = self.s.fork(self.s.base), self.s.fork(self.s.base)
        self.assertEqual(self.s.exec(a, "echo é; false")[:3], ("ok", 1, "é\n"))
        self.assertNotEqual(self.s.hash(a), self.s.hash(b))
        self.s.exec(b, "echo é; false")
        self.assertEqual(self.s.hash(a), self.s.hash(b))
        self.assertNotIn("\x1b", self.s.exec(a, "ls /").out)  # no colours
        number = self.s.snapshot(a).number  # nobody keeps it
        self.s.hash(a)
        with self.assertRaisesRegex(RuntimeError, "no such snapshot"):
            self.s._ask("fork", number)
        for m in (a, b):
            self.s.close(m)


@unittest.skipUnless(NATIVE.exists() and (ROOT / "build/guest/alpine.cpio").exists(), "native/ or build/guest/alpine.cpio is missing")
class Alpine(unittest.TestCase):
    def test_python_in_the_guest(self):
        with Session(alpine=True) as s:
            r = s.exec(0, "python3 -c 'import hashlib; print(hashlib.sha256(b\"abc\").hexdigest()[:8], 2**100)'")
            self.assertEqual(r[:3], ("ok", 0, "ba7816bf 1267650600228229401496703205376\n"))


if __name__ == "__main__":
    unittest.main()
