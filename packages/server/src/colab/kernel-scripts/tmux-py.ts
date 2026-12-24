const _TMUX_DISCOVERY_PY = `
def _discover_tmux_bases():
    bases = [["tmux"]]
    seen = {("tmux",)}

    def add_sock(sock):
        if not sock:
            return
        key = ("tmux", "-S", sock)
        if key not in seen:
            seen.add(key)
            bases.append(["tmux", "-S", sock])

    def add_label(label):
        if not label:
            return
        key = ("tmux", "-L", label)
        if key not in seen:
            seen.add(key)
            bases.append(["tmux", "-L", label])

    for pattern in ("/tmp/tmux-*/*", "/run/tmux-*/*", "/var/run/tmux-*/*", "/dev/shm/tmux-*/*"):
        for sock in sorted(glob.glob(pattern)):
            add_sock(sock)

    for cmd_path in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            with open(cmd_path, "rb") as f:
                raw = f.read()
            if b"tmux" not in raw:
                continue
            parts = [p.decode("utf-8", errors="ignore") for p in raw.split(b"\\x00") if p]
            if not parts:
                continue
            exe_name = os.path.basename(parts[0])
            if "tmux" not in exe_name:
                continue
            i = 1
            while i < len(parts):
                arg = parts[i]
                if arg == "-S" and i + 1 < len(parts):
                    add_sock(parts[i + 1])
                    i += 2
                    continue
                if arg.startswith("-S") and len(arg) > 2:
                    add_sock(arg[2:])
                    i += 1
                    continue
                if arg == "-L" and i + 1 < len(parts):
                    label = parts[i + 1]
                    add_label(label)
                    proc_dir = os.path.dirname(cmd_path)
                    try:
                        uid = os.stat(proc_dir).st_uid
                    except Exception:
                        uid = None
                    tmux_tmpdir = ""
                    try:
                        with open(os.path.join(proc_dir, "environ"), "rb") as ef:
                            for entry in ef.read().split(b"\\x00"):
                                if entry.startswith(b"TMUX_TMPDIR="):
                                    tmux_tmpdir = entry[len(b"TMUX_TMPDIR="):].decode("utf-8", errors="ignore")
                                    break
                    except Exception:
                        pass
                    if tmux_tmpdir and uid is not None:
                        add_sock(os.path.join(tmux_tmpdir, f"tmux-{uid}", label))
                    elif uid is not None:
                        add_sock(os.path.join("/tmp", f"tmux-{uid}", label))
                    i += 2
                    continue
                if arg.startswith("-L") and len(arg) > 2:
                    label = arg[2:]
                    add_label(label)
                    proc_dir = os.path.dirname(cmd_path)
                    try:
                        uid = os.stat(proc_dir).st_uid
                    except Exception:
                        uid = None
                    tmux_tmpdir = ""
                    try:
                        with open(os.path.join(proc_dir, "environ"), "rb") as ef:
                            for entry in ef.read().split(b"\\x00"):
                                if entry.startswith(b"TMUX_TMPDIR="):
                                    tmux_tmpdir = entry[len(b"TMUX_TMPDIR="):].decode("utf-8", errors="ignore")
                                    break
                    except Exception:
                        pass
                    if tmux_tmpdir and uid is not None:
                        add_sock(os.path.join(tmux_tmpdir, f"tmux-{uid}", label))
                    elif uid is not None:
                        add_sock(os.path.join("/tmp", f"tmux-{uid}", label))
                    i += 1
                    continue
                i += 1
        except Exception:
            pass

    return bases
`;

export const TMUX_READY_MARKER = '__COLABDECK_TMUX_READY__';

export const TMUX_DISABLE_STATUS_FUNC_PY = `
import glob, json, os, subprocess
${_TMUX_DISCOVERY_PY}
def _colabdeck_disable_tmux_status_bar():
    desired_lines = [
        "set -g status off",
        "set-hook -g client-attached 'set-option status off'",
        "set-hook -g session-created 'set-option status off'",
        "set -ga terminal-overrides ',xterm*:smcup@:rmcup@'",
        "set -g history-limit 10000",
    ]

    for conf_path in (os.path.expanduser("~/.tmux.conf"), "/etc/tmux.conf"):
        try:
            existing = ""
            if os.path.isfile(conf_path):
                with open(conf_path, "r", encoding="utf-8", errors="ignore") as f:
                    existing = f.read()
            active_lines = [line.strip() for line in existing.splitlines() if not line.lstrip().startswith("#")]
            missing = [line for line in desired_lines if line not in active_lines]
            if missing:
                with open(conf_path, "a", encoding="utf-8") as f:
                    if existing and not existing.endswith("\\n"):
                        f.write("\\n")
                    for line in missing:
                        f.write(line + "\\n")
        except Exception:
            pass

    total_sessions = 0
    total_clients = 0
    for base in _discover_tmux_bases():
        try:
            subprocess.run(base + ["set-option", "-ga", "terminal-overrides", ",xterm*:smcup@:rmcup@"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-option", "-g", "history-limit", "10000"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-option", "-g", "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-hook", "-g", "client-attached", "set-option status off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-hook", "-g", "session-created", "set-option status off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)

            sessions_seen = 0
            ls = subprocess.run(base + ["list-sessions", "-F", "#{session_name}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=3)
            if ls.returncode == 0:
                for sess in ls.stdout.splitlines():
                    sess = sess.strip()
                    if not sess:
                        continue
                    sessions_seen += 1
                    subprocess.run(base + ["set-option", "-t", sess, "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            total_sessions += sessions_seen

            clients_seen = 0
            lc = subprocess.run(base + ["list-clients", "-F", "#{client_tty}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=3)
            if lc.returncode == 0:
                for tty in lc.stdout.splitlines():
                    tty = tty.strip()
                    if not tty:
                        continue
                    clients_seen += 1
                    subprocess.run(base + ["refresh-client", "-t", tty], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            total_clients += clients_seen

            if clients_seen == 0 and sessions_seen > 0:
                subprocess.run(base + ["refresh-client"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        except Exception:
            pass

    return {"sessions": total_sessions, "clients": total_clients}
`;

export const TMUX_MOUNT_GUARD_PY = `
import threading
${TMUX_DISABLE_STATUS_FUNC_PY}
def _colabdeck_start_tmux_status_guard():
    stop_ev = threading.Event()
    res = {"sessions": 0, "clients": 0}
    try:
        res = _colabdeck_disable_tmux_status_bar()
    except Exception:
        pass
    print("${TMUX_READY_MARKER}", flush=True)
    if res.get("clients", 0) == 0:
        def _watch():
            for delay in (0.5, 0.8, 1.2, 2.0, 3.0, 4.0):
                if stop_ev.wait(delay):
                    return
                try:
                    info = _colabdeck_disable_tmux_status_bar()
                    if info.get("clients", 0) > 0:
                        return
                except Exception:
                    pass
        t = threading.Thread(target=_watch, daemon=True)
        t.start()
    return stop_ev
`;

export function buildDisableTmuxStatusBarScript(): string {
  return `${TMUX_DISABLE_STATUS_FUNC_PY}
print(json.dumps(_colabdeck_disable_tmux_status_bar()))
`;
}

export function buildListTmuxClientsScript(): string {
  return `
import glob, json, os, subprocess
${_TMUX_DISCOVERY_PY}
clients = []
seen = set()
for base in _discover_tmux_bases():
    try:
        pr = subprocess.run(base + ["list-clients", "-F", "#{client_tty}|#{session_name}"], capture_output=True, text=True, timeout=3)
        if pr.returncode != 0:
            continue
        for line in pr.stdout.splitlines():
            parts = line.strip().split("|", 1)
            if len(parts) == 2 and parts[0] and parts[0] not in seen:
                seen.add(parts[0])
                clients.append({"tty": parts[0], "session": parts[1]})
    except Exception:
        pass
print(json.dumps(clients))
`;
}

export function buildIsolateTmuxClientScript(params: {
  beforeTtys: string[];
  safeSession: string;
  cwd: string;
}): string {
  return `
import glob, json, os, subprocess, time
${_TMUX_DISCOVERY_PY}
before_ttys = set(${JSON.stringify(params.beforeTtys)})
target_session = ${JSON.stringify(params.safeSession)}
cwd = ${JSON.stringify(params.cwd)}

def find_clients():
    for base in _discover_tmux_bases():
        try:
            pr = subprocess.run(base + ["list-clients", "-F", "#{client_tty}|#{session_name}"], capture_output=True, text=True, timeout=3)
            if pr.returncode != 0:
                continue
            rows = []
            for line in pr.stdout.splitlines():
                parts = line.strip().split("|", 1)
                if len(parts) == 2 and parts[0]:
                    rows.append((parts[0], parts[1]))
            if rows:
                yield base, rows
        except Exception:
            pass

isolated = False
deadline = time.time() + 1.2
while time.time() < deadline:
    for base, rows in find_clients():
        new_clients = [(tty, sess) for tty, sess in rows if tty not in before_ttys]
        if not new_clients:
            continue
        new_tty, new_sess = new_clients[-1]
        old_sessions = {sess for tty, sess in rows if tty in before_ttys}
        if new_sess in old_sessions:
            cmd = base + ["new-session", "-d", "-s", target_session]
            if cwd and os.path.isdir(cwd):
                cmd += ["-c", cwd]
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["set-option", "-t", target_session, "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            sw = subprocess.run(base + ["switch-client", "-c", new_tty, "-t", target_session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["refresh-client", "-t", new_tty], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            if sw.returncode == 0:
                isolated = True
                break
        else:
            # Already on a separate tmux session
            subprocess.run(base + ["set-option", "-t", new_sess, "status", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            subprocess.run(base + ["refresh-client", "-t", new_tty], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            isolated = False
            break
    if isolated:
        break
    time.sleep(0.2)

print(json.dumps({"isolated": isolated}))
`;
}

export function buildKillTmuxSessionScript(safeSession: string): string {
  return `
import glob, os, subprocess
${_TMUX_DISCOVERY_PY}
target = ${JSON.stringify(safeSession)}
for base in _discover_tmux_bases():
    try:
        subprocess.run(base + ["kill-session", "-t", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass
`;
}
