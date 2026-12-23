"""Ten operations tasks for warpboot.Env. Each is a function of a random generator, so one task has many variants:

    env = Env(session, TASKS["top_errors"](random.Random(seed)))
"""
from random import Random

from warpboot import Task


def put(path: str, text: str) -> str:
    """Shell command that writes `text` (which ends with a newline) to `path`."""
    return f"mkdir -p \"$(dirname '{path}')\" && cat > '{path}' <<'END_OF_FILE'\n{text}END_OF_FILE\n"


def same(path: str, text: str) -> str:
    """Shell test: the file holds `text`, give or take newlines at the end."""
    return f"[ \"$(cat '{path}')\" = '{text.strip()}' ]"


def script(*commands: str) -> str:
    return "set -e\n" + "\n".join(commands)


def word(r: Random, n: int = 8) -> str:
    return "".join(r.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(n))


def top_errors(r: Random) -> Task:
    hosts = [f"10.{r.randrange(256)}.{r.randrange(256)}.{i + 10}" for i in range(12)]
    errors = dict(zip(hosts, r.sample(range(3, 30), 12)))
    lines = [(h, r.choice([500, 502, 503])) for h, n in errors.items() for _ in range(n)]
    lines += [(r.choice(hosts), r.choice([200, 200, 200, 304, 404])) for _ in range(400)]
    r.shuffle(lines)
    log = "".join(f'{h} - - [22/Dec/2026:10:{i // 60:02}:{i % 60:02} +0000] "GET /{r.choice(["api/orders", "status/500", "login", "img/503.png"])} HTTP/1.1" {c} {r.randrange(100, 9999)}\n' for i, (h, c) in enumerate(lines))
    answer = "\n".join(f"{n} {h}" for h, n in sorted(errors.items(), key=lambda x: -x[1])[:3])
    return Task("/work/access.log is the log of a web server. Find the 3 client addresses that got the most responses with a 5xx status. "
                "Write them to /work/answer, most first, one per line, as: count address",
                put("/work/access.log", log), same("/work/answer", answer),
                "awk '$9 ~ /^5/ {n[$1]++} END {for (h in n) print n[h], h}' /work/access.log | sort -rn | head -n 3 > /work/answer")


def broken_config(r: Random) -> Task:
    port, level, name, workers, real = r.randrange(2000, 9999), r.choice(["debug", "info", "warn"]), word(r), r.randrange(2, 9), f"/work/data/{word(r)}"
    start = """get() { sed -n "s/^$1=//p" /work/app/app.conf | tail -n 1; }
port=$(get port)
case $port in ''|*[!0-9]*) echo "port: not a number: $port"; exit 1;; esac
[ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || { echo "port: must be from 1024 to 65535"; exit 1; }
[ -f "$(get data_dir)/app.db" ] || { echo "data_dir: no app.db in $(get data_dir)"; exit 1; }
case $(get log_level) in debug|info|warn|error) ;; *) echo "log_level: must be debug, info, warn or error"; exit 1;; esac
echo "started on port $port"
"""
    conf = f"name={name}\nport={port}{r.randrange(10, 99)}\ndata_dir={real[:-1]}\nlog_level={level.upper()}\nworkers={workers}\n"
    return Task("`sh /work/app/start.sh` should start a service, but it fails. Correct the settings in /work/app/app.conf until it starts. "
                "Do not change start.sh, and leave the settings that are already right as they are. Its data is somewhere under /work/data.",
                script(put("/work/app/start.sh", start), put("/work/app/app.conf", conf), put(f"{real}/app.db", word(r) + "\n"), f"mkdir -p /work/data/{word(r)}"),
                script(same("/work/app/start.sh", start.replace("'", "'\\''")), "sh /work/app/start.sh", "cd /work/app", f"grep -qx name={name} app.conf", f"grep -qx workers={workers} app.conf", f"grep -qx data_dir={real}/* app.conf"),
                f"sed -i 's/^port=.*/port={port}/; s#^data_dir=.*#data_dir={real}#; s/^log_level=.*/log_level={level}/' /work/app/app.conf")


def clean_logs(r: Random) -> Task:
    files = [("app.log", 1, 20), ("old small.log", 20, 2), ("archive/2026 november.log", 30, 24), ("archive/november.log.gz", 30, 24), ("db/slow.log", 12, 16), ("db/slow.txt", 12, 16), ("db/today.log", 0, 40)]
    files += [(f"{r.choice(['db', 'web', 'web/eu'])}/{word(r)}.log", r.choice([0, 2, 4, 12, 15, 40]), r.choice([1, 3, 15, 30])) for _ in range(8)]
    make = [f"mkdir -p \"$(dirname '/work/logs/{f}')\"; head -c {k * 1024} /dev/zero > '/work/logs/{f}'; touch -d @$((now - {d} * 86400)) '/work/logs/{f}'" for f, d, k in files]
    keep = "\n".join(sorted(f"./{f}" for f, d, k in files if not (f.endswith(".log") and d > 7 and k > 10)))
    return Task("The disk is filling up. Delete every file under /work/logs, at any depth, whose name ends in .log, that is older than 7 days and larger than 10 KB. "
                "Keep all other files.",
                script("date -s '2026-12-22 12:00:00' > /dev/null", "now=$(date +%s)", *make),
                f"cd /work/logs && [ \"$(find . -type f | LC_ALL=C sort)\" = '{keep}' ]",
                "find /work/logs -type f -name '*.log' -mtime +7 -size +10k -exec rm {} +")


def stop_worker(r: Random) -> Task:
    queues = r.sample(["mail", "images", "search", "billing", "export", "backup"], 4)
    bad, others = queues[0], queues[1:]
    worker = "while :; do date > /work/run/$1.last; sleep 5; done\n"
    supervisor = """# Keeps one worker per queue running. A queue with a file named `disabled` gets none.
while :; do
  for q in $(ls /work/queues); do
    [ -e "/work/queues/$q/disabled" ] && continue
    pid=$(cat "/work/run/$q.pid" 2> /dev/null)
    [ -n "$pid" ] && kill -0 "$pid" 2> /dev/null && continue
    sh /work/bin/worker.sh "$q" &
    echo $! > "/work/run/$q.pid"
  done
  sleep 2
done
"""
    running = "ps | grep '[w]orker.sh {}$'"
    return Task(f"Background workers run on this machine, one for each queue. The worker for the queue `{bad}` must stop and stay stopped. "
                "The other workers must keep running. The scripts are in /work/bin.",
                script(put("/work/bin/worker.sh", worker), put("/work/bin/supervisor.sh", supervisor), "mkdir -p /work/run " + " ".join(f"/work/queues/{q}" for q in queues),
                       "nohup sh /work/bin/supervisor.sh > /dev/null 2>&1 &", "sleep 3"),
                script("sleep 8", f"if {running.format(bad)}; then exit 1; fi", *(running.format(q) for q in others), "ps | grep '[s]upervisor.sh'"),
                f"touch /work/queues/{bad}/disabled; kill $(cat /work/run/{bad}.pid)")


def rotate_key(r: Random) -> Task:
    old, new = f"key_{word(r, 12)}", f"key_{word(r, 12)}"
    files = {"config.ini": f"[api]\nkey = {old}\nretries = 3\n", ".env": f"API_KEY={old}\nOTHER_KEY=key_{word(r, 12)}\n", "deploy notes.txt": f"Staging uses {old} and {old}.\n",
             f"lib/{word(r)}/client.sh": f'curl -H "Authorization: {old}" "$URL"\n', "lib/README": "The key is in config.ini.\n", "partner.ini": f"key = {old}{word(r, 4)}\n"}
    kept = {"config.ini.bak": f"key = {old}\n", "lib/partner.ini": files.pop("partner.ini")}
    return Task(f"The API key {old} has leaked. Replace it with {new} in every file under /work/service, at any depth, except in files whose name ends in .bak. "
                "Another key starts with the same characters but is longer; it must not change.",
                script(*(put(f"/work/service/{f}", t) for f, t in {**files, **kept}.items())),
                script(*(same(f"/work/service/{f}", t.replace(old, new)) for f, t in files.items()), *(same(f"/work/service/{f}", t) for f, t in kept.items())),
                f"find /work/service -type f ! -name '*.bak' -exec sed -i 's/{old}\\([^a-z0-9]\\|$\\)/{new}\\1/g' {{}} +")


def order_totals(r: Random) -> Task:
    names = r.sample(["asha", "bilal", "chen", "divya", "emeka", "farah", "goran", "hana", "ivan", "jaya"], 7)
    users = dict(zip(r.sample(range(100, 999), 7), names))
    orders = [(r.choice([*users, 17, 23]), r.randrange(100, 90000)) for _ in range(120)]
    totals: dict[str, int] = {}
    for u, cents in orders:
        totals[users.get(u, "unknown")] = totals.get(users.get(u, "unknown"), 0) + cents
    answer = "\n".join(f"{n} {t}" for n, t in sorted(totals.items(), key=lambda x: -x[1]))
    return Task("/work/users.csv has the columns id,name and /work/orders.csv has order,user_id,cents. Both have a header line. Add up the cents of each user. "
                "Orders whose user_id is not in users.csv count for the name `unknown`. Write /work/answer with one line per name, highest total first, as: name total",
                script(put("/work/users.csv", "id,name\n" + "".join(f"{i},{n}\n" for i, n in users.items())), put("/work/orders.csv", "order,user_id,cents\n" + "".join(f"{i + 1},{u},{c}\n" for i, (u, c) in enumerate(orders)))),
                same("/work/answer", answer),
                "awk -F, 'FNR == 1 {next} NR == FNR {n[$1] = $2; next} {k = $2 in n ? n[$2] : \"unknown\"; t[k] += $3} END {for (k in t) print k, t[k]}' /work/users.csv /work/orders.csv | sort -k2,2 -rn > /work/answer")


def fix_modes(r: Random) -> Task:
    files = [f"{d}{word(r)}{e}" for d in ("", "bin/", "assets/img/", "my docs/") for e in (".sh", ".html", ".txt")]
    make = [f"mkdir -p \"$(dirname '/work/site/{f}')\"; echo {word(r)} > '/work/site/{f}'; chmod {r.choice(['600', '666', '777', '640'])} '/work/site/{f}'" for f in files]
    return Task("The permissions under /work/site are wrong. Set every directory (also /work/site itself) to 755, every file whose name ends in .sh to 755, and every other file to 644.",
                script(*make, "find /work/site -type d -exec chmod 777 {} +"),
                f"cd /work/site && [ $(find . -type f | wc -l) = {len(files)} ] && [ -z \"$(find . -type d ! -perm 755; find . -type f -name '*.sh' ! -perm 755; find . -type f ! -name '*.sh' ! -perm 644)\" ]",
                "find /work/site -type d -exec chmod 755 {} +; find /work/site -type f -exec chmod 644 {} +; find /work/site -type f -name '*.sh' -exec chmod 755 {} +")


def first_failure(r: Random) -> Task:
    services, ids = ["auth", "cart", "db", "gateway", "search"], [word(r, 6) for _ in range(60)]
    logs: dict[str, list] = {s: [] for s in services}
    failed = sorted(r.sample(range(20, 60), 5))
    blame = [r.choice(["auth", "cart", "db", "search"]) for _ in failed]
    for i, q in enumerate(ids):
        t = 1000 + i * 40
        for k, s in enumerate(["gateway", *r.sample(["auth", "cart", "db", "search"], 3)]):
            logs[s].append((t + k, f"INFO request={q} accepted"))
        if i in failed:
            s = blame[failed.index(i)]
            logs[s].append((t + 10, f"ERROR request={q} {r.choice(['timeout', 'connection refused', 'out of memory'])}"))
            logs["gateway"].append((t + 12, f"ERROR request={q} upstream failed"))
        elif r.random() < 0.3:
            logs[r.choice(services)].append((t + 10, f"WARN request={q} slow, no error"))
    text = {s: "".join(f"2026-12-22T{9 + t // 3600:02}:{t // 60 % 60:02}:{t % 60:02} {m}\n" for t, m in sorted(ls)) for s, ls in logs.items()}
    return Task("Each file in /work/logs is the log of one service, and one request passes through several services. Find the earliest line with the level ERROR in all the logs. "
                "Write its request id and the name of the service (the file name without .log) to /work/answer, as: request service",
                script(*(put(f"/work/logs/{s}.log", t) for s, t in text.items())), same("/work/answer", f"{ids[failed[0]]} {blame[0]}"),
                "cd /work/logs; grep ' ERROR ' *.log | sed 's/^\\([a-z]*\\).log:\\([^ ]*\\) ERROR request=\\([^ ]*\\).*/\\2 \\3 \\1/' | sort | head -n 1 | cut -d' ' -f2- > /work/answer")


def restore_backup(r: Random) -> Task:
    days = sorted(r.sample(range(1, 22), 6))
    good = r.randrange(1, 4)  # this one and the older ones are whole
    make, content = [], ""
    for i, d in enumerate(days):
        text = "".join(f"{word(r)},{r.randrange(10000)}\n" for _ in range(60))
        if i == good:
            content = text
        name = f"/work/backup/db-2026-12-{d:02}.tar.gz"
        make += [put("/tmp/b/data/accounts.csv", text), f"tar -c -C /tmp/b data | gzip > {name}"]
        if i > good:
            make.append(f"head -c {r.randrange(200, 500)} {name} > /tmp/part; mv /tmp/part {name}")
    return Task("/work/backup has a backup for each of several days; the date is in the file name. Some of the files are damaged. Unpack the newest backup that is not damaged into /work/restored, "
                "so that /work/restored/data/accounts.csv exists.",
                script("mkdir -p /work/backup", *make, "rm -r /tmp/b"), same("/work/restored/data/accounts.csv", content),
                "mkdir -p /work/restored; for f in $(ls -r /work/backup/*); do gzip -t $f 2> /dev/null && gzip -dc $f | tar -x -C /work/restored && break; done")


def write_rotate(r: Random) -> Task:
    keep = r.randrange(3, 6)
    runs = keep + 2
    state = "".join(f"[ \"$(cat app.log.{i})\" = {runs - i + 1} ]\n" for i in range(1, keep + 1)) + f"[ ! -e app.log.{keep + 1} ]\n[ -f app.log ]\n[ ! -s app.log ]"
    return Task(f"Write a shell script /work/rotate.sh that rotates /work/app.log. Each run moves app.log to app.log.1, app.log.1 to app.log.2 and so on, keeps at most {keep} old files "
                f"(app.log.1 to app.log.{keep}), and leaves an empty app.log. If app.log is empty, it must change nothing. Old files may be missing.",
                put("/work/app.log", f"{word(r)}\n"),
                script("cd /work", "[ -f rotate.sh ]", "rm -f app.log*", f"for i in $(seq {runs}); do echo $i > app.log; sh /work/rotate.sh; done", state, "sh /work/rotate.sh", state),
                put("/work/rotate.sh", f"cd /work\n[ -s app.log ] || exit 0\nfor i in $(seq {keep - 1} -1 1); do\n  [ -e app.log.$i ] && mv app.log.$i app.log.$((i + 1))\ndone\nmv app.log app.log.1\n: > app.log\n"))


TASKS = {f.__name__: f for f in (top_errors, broken_config, clean_logs, stop_worker, rotate_key, order_totals, fix_modes, first_failure, restore_backup, write_rotate)}
