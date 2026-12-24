export function buildCollectDeepTelemetryScript(): string {
  return `
import json, os, subprocess

def _run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=8)

gpus = []
try:
    r = _run([
        "nvidia-smi",
        "--query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm",
        "--format=csv,noheader,nounits"
    ])
    if r.returncode == 0:
        for line in r.stdout.strip().splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 10:
                def f(x):
                    try:
                        return float(x)
                    except Exception:
                        return 0.0
                gpus.append({
                    "index": int(f(parts[0])),
                    "name": parts[1],
                    "uuid": parts[2],
                    "utilizationGpuPct": f(parts[3]),
                    "memoryUsedMb": f(parts[4]),
                    "memoryTotalMb": f(parts[5]),
                    "temperatureC": f(parts[6]),
                    "powerDrawW": f(parts[7]),
                    "powerLimitW": f(parts[8]),
                    "clockSmMhz": f(parts[9]),
                })
except Exception:
    pass

processes = []
try:
    r = _run([
        "nvidia-smi",
        "--query-compute-apps=pid,process_name,used_memory",
        "--format=csv,noheader,nounits"
    ])
    if r.returncode == 0:
        for line in r.stdout.strip().splitlines():
            if not line.strip():
                continue
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                pid = int(float(parts[0]))
                cmd = parts[1]
                try:
                    ps = _run(["ps", "-p", str(pid), "-o", "args="])
                    if ps.returncode == 0 and ps.stdout.strip():
                        cmd = ps.stdout.strip()
                except Exception:
                    pass
                processes.append({
                    "pid": pid,
                    "processName": parts[1],
                    "command": cmd,
                    "usedMemoryMb": float(parts[2]) if parts[2] not in ("[N/A]", "") else 0.0,
                    "protected": pid <= 1 or pid == os.getpid(),
                })
except Exception:
    pass

has_active = any(not p["protected"] for p in processes)
if not has_active:
    try:
        pr = subprocess.run(["ps", "-eo", "pid,pcpu,comm,args"], capture_output=True, text=True, timeout=5)
        if pr.returncode == 0:
            active_comms = {
                "python", "python3", "torchrun", "accelerate", "deepspeed",
                "vllm", "llamafactory-cli", "pytest", "nvcc", "gcc", "g++",
                "make", "cmake", "cargo", "aria2c", "wget", "curl",
                "tar", "unzip", "rsync", "ffmpeg"
            }
            ignored_substrs = (
                "ipykernel", "jupyter", "dap_multiplexer", "colab-fileshim",
                "/datalab/", "/usr/colab/", "opt/google/drive/drive", "tmux", "/sbin/init",
                ".colabdeck_rclone.conf", "rclone mount"
            )
            for line in pr.stdout.splitlines()[1:]:
                parts = line.strip().split(None, 3)
                if len(parts) < 4:
                    continue
                try:
                    pid = int(parts[0])
                    pcpu = float(parts[1])
                except Exception:
                    continue
                if pid <= 1 or pid == os.getpid():
                    continue
                comm = parts[2]
                args_str = parts[3]
                if any(s in args_str for s in ignored_substrs):
                    continue
                if comm in ("ps", "nvidia-smi"):
                    continue
                tokens = args_str.split()
                if comm in ("bash", "sh", "zsh") and len(tokens) <= 2 and "-c" not in args_str and not any(tok.endswith(".sh") for tok in tokens):
                    continue
                if comm in active_comms or pcpu >= 15.0:
                    has_active = True
                    break
    except Exception:
        pass

print(json.dumps({"gpus": gpus, "processes": processes, "helperPid": os.getpid(), "hasActiveWorkload": bool(has_active)}))
`;
}

export function buildKillProcessScript(pid: number, signal: 'SIGTERM' | 'SIGKILL'): string {
  const sigName = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
  return `
import json, os, signal
pid = ${pid}
if pid <= 1 or pid == os.getpid():
    print(json.dumps({"ok": False, "error": "Protected PID"}))
else:
    try:
        os.kill(pid, signal.${sigName})
        print(json.dumps({"ok": True}))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
`;
}
