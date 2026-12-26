"""Linux machines for agents: run commands, snapshot, fork, and an environment with reset() and step().

Python 3.10+, standard library only. Needs `cargo build --release` in native/, `npm run fetch-guest`, and Node.
"""
import collections
import itertools
import pathlib
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import Future
from typing import NamedTuple

ROOT = pathlib.Path(__file__).resolve().parent.parent
NATIVE = ROOT / "native/target/release" / ("warpboot-native.exe" if sys.platform == "win32" else "warpboot-native")


class Result(NamedTuple):
    status: str  # ok, or the machine is finished: timeout, stuck (everything sleeps for good), halted
    code: int    # exit code, if ok
    out: str     # stdout and stderr
    steps: int   # instructions the machine ran


class Snapshot:
    """The saved state of a machine. Its memory is freed when nothing refers to it any more."""

    def __init__(self, number: int, dead: collections.deque):
        self.number, self._dead = number, dead

    def __del__(self): self._dead.append(self.number)  # dropped with the next request: a finalizer must not take locks


class Session:
    """Client of `warpboot-native session` (native/src/session.rs). Machine 0 is ready after the start; `base` is its state then.
    Every method may be called from any thread; commands on different machines run in parallel.
    `alpine`: a system with Python and git (node scripts/fetch-alpine.mjs). `ram_mib` 0: 64, or 256 with Alpine."""

    def __init__(self, ram_mib: int = 0, alpine: bool = False):
        self._lock, self._tags, self._dead, self._closed = threading.Lock(), itertools.count(1), collections.deque(), False
        ready = Future()
        self._waiting: dict[int, Future] = {0: ready}
        with tempfile.TemporaryDirectory(prefix="warpboot-") as d:
            machine = pathlib.Path(d, "machine.bin")
            subprocess.run(["node", "--disable-warning=ExperimentalWarning", "native/machine.ts", str(machine), str(ram_mib), *["alpine"] * alpine], cwd=ROOT, check=True)
            self._p = subprocess.Popen([str(NATIVE), "session", str(machine)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            threading.Thread(target=self._read, daemon=True).start()
            ready.result()
        self.base = self.snapshot(0)

    def _read(self):
        while line := self._p.stdout.readline():
            tag, status, value, steps, size = line.split()
            text = self._p.stdout.read(int(size)).decode(errors="replace")
            with self._lock:
                f = self._waiting.pop(int(tag))
            if status == b"error":
                f.set_exception(RuntimeError(text))
            else:
                f.set_result(Result(status.decode(), int(value), text, int(steps)))
        with self._lock:
            self._closed, left, self._waiting = True, self._waiting, {}
        for f in left.values():
            f.set_exception(RuntimeError("the session ended"))

    def _send(self, op: str, n: int, *more, data: bytes = b"") -> Future:
        tag, f = next(self._tags), Future()
        self._waiting[tag] = f
        self._p.stdin.write(" ".join(map(str, (tag, op, n, *more))).encode() + b"\n" + data)
        return f

    def _ask(self, op: str, n: int, *more, data: bytes = b"") -> Result:
        with self._lock:
            if self._closed:
                raise RuntimeError("the session ended")
            while self._dead:
                self._send("drop", self._dead.popleft())
            f = self._send(op, n, *more, data=data)
            self._p.stdin.flush()
        return f.result()

    def exec(self, machine: int, command: str, limit: int = 2_000_000_000) -> Result:
        """Runs a shell command for at most `limit` instructions. Commands on one machine share a shell (cd, variables)."""
        data = command.encode()
        return self._ask("exec", machine, limit, len(data), data=data)

    def check(self, machine: int, command: str, limit: int = 2_000_000_000) -> Result:
        """Like exec, but in a new shell that no earlier command can have changed."""
        data = command.encode()
        return self._ask("check", machine, limit, len(data), data=data)

    def snapshot(self, machine: int) -> Snapshot: return Snapshot(self._ask("snapshot", machine).code, self._dead)
    def fork(self, snapshot: Snapshot) -> int: return self._ask("fork", snapshot.number).code
    def hash(self, machine: int) -> int: return self._ask("hash", machine).code
    def close(self, machine: int): self._ask("close", machine)

    def end(self):
        self._p.kill()
        self._p.wait()

    def __enter__(self): return self
    def __exit__(self, *_): self.end()


class Task(NamedTuple):
    prompt: str
    setup: str     # shell commands that make the starting state
    check: str     # exit code 0 = solved; the agent never sees it
    solution: str  # one way to solve it, for the tests


class Env:
    """One attempt at a task. step() returns (observation, reward, terminated, truncated, info), like Gymnasium.

    After every step the check runs in a fork, so it changes nothing. When it passes, the reward is 1 and the attempt ends.
    states[k] is the state after step k, and at(k) is another attempt that starts from exactly there."""

    def __init__(self, session: Session, task: Task, max_steps: int = 10, limit: int = 1_000_000_000, max_output: int = 4000):
        self.session, self.task, self.max_steps, self.limit, self.max_output = session, task, max_steps, limit, max_output
        self.states: list[Snapshot] = []
        self._start: Snapshot | None = None
        self._machine: int | None = None

    def reset(self) -> tuple[str, dict]:
        self.close()
        if self._start is None:
            m = self.session.fork(self.session.base)
            r = self.session.exec(m, self.task.setup)
            if r.status != "ok" or r.code != 0:
                raise RuntimeError(f"the setup failed: {r}")
            self.session.exec(m, "exit")  # a new shell: nothing of the setup is left in it
            self._start = self.session.snapshot(m)
            self.session.close(m)
        self.states = [self._start]
        self._machine = self.session.fork(self._start)
        return self.task.prompt, {}

    def step(self, command: str) -> tuple[str, float, bool, bool, dict]:
        if self._machine is None:
            raise RuntimeError("the attempt is over; call reset()")
        r = self.session.exec(self._machine, command, self.limit)
        out, half = r.out, self.max_output // 2
        if len(out) > self.max_output:
            out = f"{out[:half]}\n[{len(out) - 2 * half} characters left out]\n{out[-half:]}"
        info = {"status": r.status, "code": r.code, "steps": r.steps}
        if r.status != "ok":
            self.close()
            return f"{out}\n[{r.status}: the machine is lost]", 0.0, True, False, info
        self.states.append(self.session.snapshot(self._machine))
        solved = self._solved()
        over = not solved and len(self.states) > self.max_steps
        if solved or over:
            self.close()
        return f"{out}[exit code {r.code}]", float(solved), solved, over, info

    def _solved(self) -> bool:
        m = self.session.fork(self.states[-1])
        r = self.session.check(m, self.task.check, self.limit)
        self.session.close(m)
        return r.status == "ok" and r.code == 0

    def at(self, k: int) -> "Env":
        """Another attempt, from the state after step k."""
        if not 0 <= k < len(self.states):
            raise IndexError(f"there is no state after step {k}; the last one is {len(self.states) - 1}")
        e = Env(self.session, self.task, self.max_steps, self.limit, self.max_output)
        e._start, e.states = self._start, self.states[:k + 1]
        e._machine = self.session.fork(e.states[-1])
        return e

    def close(self):
        """Ends the attempt. The states stay."""
        if self._machine is not None:
            self.session.close(self._machine)
            self._machine = None
