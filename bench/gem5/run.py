"""Faults in one program on gem5: python3 run.py <gem5.opt> <program> <wires.txt> <register faults> <out.tsv>
First the fault-free run, then every defect of wires.txt (defective unit) and single bit flips in the physical integer
register file, uniform over cycles, registers and bits. One row per run: kind, fault, outcome, exit code, cycles, instructions, note."""
import concurrent.futures, os, pathlib, random, re, subprocess, sys, tempfile

gem5, program, wires, flips, out = sys.argv[1:]
here = pathlib.Path(__file__).parent

def run(fault, limit=None):
    with tempfile.TemporaryDirectory() as d:
        cmd = [gem5, "-q", f"--outdir={d}", "--stats-file=none.txt", str(here / "config.py"), str(pathlib.Path(program).resolve()), "out.txt"]
        try:
            p = subprocess.run(cmd + ([str(limit)] if limit else []), env={**os.environ, "FAULT": fault}, cwd=d, capture_output=True, text=True, errors="replace", timeout=1800)
            log = p.stdout + p.stderr
        except subprocess.TimeoutExpired:
            log = "END limit 0 0 0"
        f = next((f for f in pathlib.Path(d).rglob("out.txt")), None)
        text = f.read_text(errors="replace") if f else ""
    end = re.search(r"^END (\w+) (-?\d+) (\d+) (\d+)", log, re.M)
    note = re.search(r"(?:panic|fatal)[^\n]*|[^\n]*[Aa]ssert[^\n]*|[^\n]*[Ee]rror[^\n]*", log)
    return end, text, note.group(0)[:120].replace("\t", " ") if note else "", log

end, golden, _, log = run("")
assert end and end[1] == "exit" and end[2] == "0" and golden == "result correct\n", (golden, log[-3000:])
cycles, insts = int(end[3]), int(end[4])
r = random.Random(1)
faults = [("unit", f"unit {w}") for w in open(wires).read().split()]
faults += [("prf", f"prf {r.randrange(cycles)} {r.randrange(256)} {r.randrange(32)}") for _ in range(int(flips))]

def row(f):
    end, text, note, _ = run(f[1], 2 * cycles * 1000)
    outcome = "crash" if not end else "hang" if end[1] == "limit" else "masked" if end[2] == "0" and text == golden else "wrong" if text == "result WRONG\n" else "crash"
    return [f[0], f[1], outcome, *(end.groups()[1:] if end else ("", "", "")), note]

with concurrent.futures.ThreadPoolExecutor(os.cpu_count()) as pool, open(out, "w") as o:
    print("golden", "", "masked", 0, cycles, insts, "", sep="\t", file=o)
    for x in pool.map(row, faults):
        print(*x, sep="\t", file=o, flush=True)
