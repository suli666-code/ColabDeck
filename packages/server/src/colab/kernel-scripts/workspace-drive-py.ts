import { OCAMLFUSE_SETUP_PY } from '../ocamlfuse.js';
import {
  RCLONE_FALLBACK_CONFIG_PATH,
  RCLONE_MOUNT_POINT,
  RCLONE_REMOTE_CONFIG_PATH,
  RCLONE_REMOTE_NAME,
} from '../rclone-config.js';
import { TMUX_MOUNT_GUARD_PY } from './tmux-py.js';

export const OAUTH_MOUNT_MARKER = '__COLABDECK_OAUTH_MOUNT__:';
export const RCLONE_MOUNT_MARKER = '__COLABDECK_RCLONE_MOUNT__:';

export const PERSISTENT_WORKSPACE_SETUP_PY = `
import glob, os, shutil, subprocess

def _colabdeck_setup_workspace():
    drive_root = "/content/drive/MyDrive" if os.path.isdir("/content/drive/MyDrive") else (
        "/content/drive/My Drive" if os.path.isdir("/content/drive/My Drive") else None
    )
    if not drive_root:
        return False
    target = os.path.join(drive_root, "ColabDeck", "workspace")
    os.makedirs(target, exist_ok=True)
    ws_link = "/content/workspace"
    if os.path.islink(ws_link):
        if os.path.realpath(ws_link) != os.path.realpath(target):
            os.unlink(ws_link)
            os.symlink(target, ws_link)
    elif os.path.isdir(ws_link):
        for entry in os.listdir(ws_link):
            src = os.path.join(ws_link, entry)
            dst = os.path.join(target, entry)
            if not os.path.exists(dst):
                shutil.move(src, dst)
        shutil.rmtree(ws_link, ignore_errors=True)
        if not os.path.exists(ws_link):
            os.symlink(target, ws_link)
    elif not os.path.exists(ws_link):
        os.symlink(target, ws_link)

    bashrc_path = os.path.expanduser("~/.bashrc")
    snippet = '# colabdeck-workspace\\nif [ -d /content/workspace ] && [ "$PWD" = "/content" ]; then cd /content/workspace; fi\\n'
    try:
        existing = ""
        if os.path.isfile(bashrc_path):
            with open(bashrc_path, "r", encoding="utf-8", errors="ignore") as f:
                existing = f.read()
        if "# colabdeck-workspace" not in existing:
            with open(bashrc_path, "a", encoding="utf-8") as f:
                if existing and not existing.endswith("\\n"):
                    f.write("\\n")
                f.write(snippet)
    except Exception:
        pass

    tmux_sockets = sorted(set(glob.glob("/tmp/tmux-*/*")))
    for sock in tmux_sockets:
        base = ["tmux", "-S", sock]
        try:
            subprocess.run(base + ["set-option", "-g", "default-path", "/content/workspace"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        except Exception:
            pass
    return True
`;

export function buildEnsurePersistentWorkspaceScript(): string {
  return `${PERSISTENT_WORKSPACE_SETUP_PY}
import json
print(json.dumps({"ok": bool(_colabdeck_setup_workspace())}))
`;
}

export function buildOAuthDriveMountScript(ini: string): string {
  return `${TMUX_MOUNT_GUARD_PY}
${PERSISTENT_WORKSPACE_SETUP_PY}
${OCAMLFUSE_SETUP_PY}
_tmux_guard_stop = _colabdeck_start_tmux_status_guard()
try:
    print("${OAUTH_MOUNT_MARKER}" + json.dumps(_colabdeck_oauth_mount(${JSON.stringify(ini)})))
except Exception as exc:
    print("${OAUTH_MOUNT_MARKER}" + json.dumps({"ok": False, "error": "Drive 挂载失败 (" + type(exc).__name__ + ")"}))
finally:
    _tmux_guard_stop.set()
`;
}

export function buildRcloneDriveMountScript(rcloneIni: string): string {
  return `${TMUX_MOUNT_GUARD_PY}
${PERSISTENT_WORKSPACE_SETUP_PY}
import concurrent.futures, io, json, os, shutil, subprocess, time, urllib.request, zipfile

marker = ${JSON.stringify(RCLONE_MOUNT_MARKER)}
mount_point = ${JSON.stringify(RCLONE_MOUNT_POINT)}
drive_parent = "/content/drive"
conf_primary = ${JSON.stringify(RCLONE_REMOTE_CONFIG_PATH)}
conf_fallback = ${JSON.stringify(RCLONE_FALLBACK_CONFIG_PATH)}
cache_dir = "/tmp/.colabdeck_rclone_cache"
log_file = "/tmp/.colabdeck_rclone.log"
stderr_log = "/tmp/.colabdeck_rclone_stderr.log"
fusermount3_symlink = "/usr/local/bin/fusermount3"
remote_name = ${JSON.stringify(RCLONE_REMOTE_NAME)}
rclone_ini = ${JSON.stringify(rcloneIni)}
t_total0 = time.monotonic()

def _unmount_path_lazy(p):
    fuser = shutil.which("fusermount3") or shutil.which("fusermount")
    try:
        if fuser:
            subprocess.run([fuser, "-uz", p], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        else:
            subprocess.run(["umount", "-l", p], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass

def _is_healthy_mount(p):
    if not os.path.ismount(p):
        return False
    try:
        os.stat(p)
        return True
    except OSError:
        _unmount_path_lazy(p)
        return False

def _is_mounted():
    return _is_healthy_mount(mount_point) or _is_healthy_mount(drive_parent)

def _extract_error_detail(text):
    clean = []
    for ln in (text or "").splitlines():
        s = ln.strip()
        if not s:
            continue
        low = s.lower()
        if any(k in low for k in ("refresh_token", "access_token", "client_secret", "token =")):
            continue
        clean.append(s)

    non_noise = [
        ln for ln in clean
        if "shared google drive client_id" not in ln.lower()
        and "making-your-own-client-id" not in ln.lower()
    ]
    pool = non_noise if non_noise else clean
    priority = [
        ln for ln in pool
        if any(k in ln.lower() for k in (
            "critical", "error", "fatal", "failed", "invalid_grant",
            "fusermount", "/dev/fuse", "permission denied", "exec:", "401", "403"
        ))
    ]
    chosen = priority[-8:] if priority else pool[-8:]
    joined = " | ".join(chosen)
    return joined[-420:] if len(joined) > 420 else joined

def _cleanup_on_failure(conf_path):
    for p in (conf_path, conf_primary, conf_fallback):
        try:
            if p and os.path.exists(p):
                os.unlink(p)
        except Exception:
            pass
    if not os.path.ismount(mount_point):
        try:
            if os.path.isdir(mount_point) and not os.listdir(mount_point):
                os.rmdir(mount_point)
        except Exception:
            pass
    if not os.path.ismount(drive_parent):
        try:
            if os.path.isdir(drive_parent) and not os.listdir(drive_parent):
                os.rmdir(drive_parent)
        except Exception:
            pass

def _classify_error(detail):
    low = (detail or "").lower()
    if any(k in low for k in ("invalid_grant", "token has been expired or revoked", "oauth2: cannot fetch token", "401 unauthorized")):
        return "INVALID_GRANT"
    if any(k in low for k in ("/dev/fuse", "fusermount", "fuse:", "failed to mount fuse")):
        return "FUSE_UNAVAILABLE"
    return "RCLONE_MOUNT_FAILED"

def _fast_apt_update(env):
    ubuntu_sources = "/etc/apt/sources.list.d/ubuntu.sources"
    sources_list = "/etc/apt/sources.list"
    primary_source = None
    if os.path.isfile(ubuntu_sources):
        primary_source = ubuntu_sources
    elif os.path.isfile(sources_list):
        try:
            with open(sources_list, "r", encoding="utf-8", errors="ignore") as f:
                if any(line.strip().startswith("deb ") for line in f):
                    primary_source = sources_list
        except Exception:
            pass
    if primary_source:
        res = subprocess.run(
            [
                "apt-get", "update", "-qq",
                "-o", f"Dir::Etc::sourcelist={primary_source}",
                "-o", "Dir::Etc::sourceparts=-",
                "-o", "APT::Get::List-Cleanup=0",
            ],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=30,
        )
        if res.returncode == 0:
            return
    subprocess.run(["apt-get", "update", "-qq"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=45)

def _ensure_fusermount3(force_native=False):
    if force_native and os.path.islink(fusermount3_symlink):
        try:
            os.unlink(fusermount3_symlink)
        except Exception:
            pass

    if shutil.which("fusermount3"):
        is_sym = os.path.islink(fusermount3_symlink)
        return True, is_sym, ("symlink" if is_sym else "existing")

    if not force_native:
        legacy = shutil.which("fusermount")
        if legacy:
            try:
                os.makedirs("/usr/local/bin", exist_ok=True)
                if os.path.islink(fusermount3_symlink) or os.path.exists(fusermount3_symlink):
                    os.unlink(fusermount3_symlink)
                os.symlink(legacy, fusermount3_symlink)
                if shutil.which("fusermount3"):
                    return True, True, "symlink"
            except Exception:
                pass

    env = dict(os.environ)
    env["DEBIAN_FRONTEND"] = "noninteractive"
    apt_opts = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]
    try:
        inst = subprocess.run(
            ["apt-get", "install", "-y", "-qq", "--no-install-recommends", *apt_opts, "fuse3"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=60,
        )
        if inst.returncode != 0 or not shutil.which("fusermount3"):
            _fast_apt_update(env)
            inst2 = subprocess.run(
                ["apt-get", "install", "-y", "-qq", "--no-install-recommends", *apt_opts, "fuse3"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=75,
            )
            if inst2.returncode != 0 or not shutil.which("fusermount3"):
                subprocess.run(["apt-get", "update", "-qq"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=45)
                subprocess.run(
                    ["apt-get", "install", "-y", "-qq", "--no-install-recommends", *apt_opts, "fuse3"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=75,
                )
    except Exception:
        pass
    ok = bool(shutil.which("fusermount3"))
    return ok, False, ("apt_fuse3" if ok else "none")

def _ensure_rclone():
    existing = shutil.which("rclone")
    if existing:
        return existing, "existing", 0, 0

    zip_path = "/dev/shm/.rclone.zip" if (os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK)) else "/tmp/.rclone.zip"
    tmp_bin = "/usr/local/bin/.rclone.tmp"
    primary_url = "https://downloads.rclone.org/rclone-current-linux-amd64.zip"
    mirror_url = "https://github.com/rclone/rclone/releases/download/v1.69.1/rclone-v1.69.1-linux-amd64.zip"
    t_dl0 = time.monotonic()
    dl_ms = 0
    extract_ms = 0
    source = "none"
    try:
        os.makedirs("/usr/local/bin", exist_ok=True)
        curl_bin = shutil.which("curl")
        downloaded = False
        if curl_bin:
            dl = subprocess.run(
                [curl_bin, "-fsSL", "--connect-timeout", "3", "--speed-limit", "2097152", "--speed-time", "2", "--max-time", "8", "-o", zip_path, primary_url],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
            )
            if dl.returncode == 0 and os.path.isfile(zip_path) and os.path.getsize(zip_path) > 1024:
                downloaded = True
                source = "rclone_org"
            else:
                dl_mirror = subprocess.run(
                    [curl_bin, "-fsSL", "--connect-timeout", "4", "--max-time", "12", "-o", zip_path, mirror_url],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
                )
                if dl_mirror.returncode == 0 and os.path.isfile(zip_path) and os.path.getsize(zip_path) > 1024:
                    downloaded = True
                    source = "github_mirror"
        if not downloaded:
            for cand_url in (primary_url, mirror_url):
                try:
                    req = urllib.request.Request(cand_url, headers={"User-Agent": "ColabDeck/1.0"})
                    with urllib.request.urlopen(req, timeout=12) as resp, open(zip_path, "wb") as out_f:
                        shutil.copyfileobj(resp, out_f, 1024 * 1024)
                    if os.path.isfile(zip_path) and os.path.getsize(zip_path) > 1024:
                        downloaded = True
                        source = "urllib"
                        break
                except Exception:
                    pass
        dl_ms = int((time.monotonic() - t_dl0) * 1000)

        extracted = False
        if downloaded:
            t_ex0 = time.monotonic()
            unzip_bin = shutil.which("unzip")
            if unzip_bin:
                with open(tmp_bin, "wb") as bin_f:
                    ex = subprocess.run(
                        [unzip_bin, "-p", zip_path, "*/rclone"],
                        stdout=bin_f, stderr=subprocess.DEVNULL, timeout=15,
                    )
                extracted = ex.returncode == 0 and os.path.getsize(tmp_bin) > 1024 * 1024
            if not extracted:
                with zipfile.ZipFile(zip_path) as zf:
                    member = next((m for m in zf.namelist() if m.endswith("/rclone") or m == "rclone"), None)
                    if member:
                        with zf.open(member) as src, open(tmp_bin, "wb") as dst:
                            shutil.copyfileobj(src, dst, 1024 * 1024)
                        extracted = True
            if extracted:
                os.chmod(tmp_bin, 0o755)
                os.replace(tmp_bin, "/usr/local/bin/rclone")
                extract_ms = int((time.monotonic() - t_ex0) * 1000)
                return "/usr/local/bin/rclone", source, dl_ms, extract_ms
    except Exception:
        pass
    finally:
        for fp in (zip_path, tmp_bin):
            try:
                if os.path.exists(fp):
                    os.unlink(fp)
            except Exception:
                pass

    env = dict(os.environ)
    env["DEBIAN_FRONTEND"] = "noninteractive"
    try:
        inst = subprocess.run(
            ["apt-get", "install", "-y", "-qq", "--no-install-recommends", "rclone"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=60,
        )
        if inst.returncode != 0 or not shutil.which("rclone"):
            _fast_apt_update(env)
            subprocess.run(
                ["apt-get", "install", "-y", "-qq", "--no-install-recommends", "rclone"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=60,
            )
    except Exception:
        pass
    apt_bin = shutil.which("rclone")
    return apt_bin, ("apt" if apt_bin else "none"), int((time.monotonic() - t_dl0) * 1000), extract_ms

def _try_mount(rclone_bin, conf_path, wait_sec=10.0):
    if os.path.ismount(mount_point):
        _is_healthy_mount(mount_point)
    os.makedirs(mount_point, exist_ok=True)
    os.makedirs(cache_dir, exist_ok=True)
    for lp in (log_file, stderr_log):
        if os.path.exists(lp):
            try:
                os.unlink(lp)
            except Exception:
                pass

    cmd = [
        rclone_bin, "mount", f"{remote_name}:", mount_point,
        "--config", conf_path,
        "--vfs-cache-mode", "full",
        "--vfs-cache-max-size", "10G",
        "--vfs-cache-max-age", "1h",
        "--vfs-write-back", "5s",
        "--vfs-fast-fingerprint",
        "--vfs-read-chunk-size", "32M",
        "--vfs-read-chunk-size-limit", "256M",
        "--dir-cache-time", "60s",
        "--poll-interval", "15s",
        "--attr-timeout", "1s",
        "--buffer-size", "32M",
        "--drive-chunk-size", "64M",
        "--transfers", "8",
        "--checkers", "8",
        "--retries", "5",
        "--retries-sleep", "1s",
        "--low-level-retries", "10",
        "--drive-pacer-min-sleep", "10ms",
        "--drive-pacer-burst", "200",
        "--cache-dir", cache_dir,
        "--log-file", log_file,
        "--log-level", "NOTICE",
    ]

    stderr_fh = open(stderr_log, "w", encoding="utf-8", errors="replace")
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=stderr_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    finally:
        stderr_fh.close()

    try:
        with open(f"/proc/{proc.pid}/oom_score_adj", "w", encoding="ascii") as oom_f:
            oom_f.write("-500")
    except Exception:
        pass

    mounted_ok = False
    deadline = time.time() + wait_sec
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        if os.path.ismount(mount_point):
            try:
                os.stat(mount_point)
                mounted_ok = True
                break
            except Exception:
                pass
        time.sleep(0.05)

    if mounted_ok:
        return True, ""

    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    if os.path.ismount(mount_point):
        _unmount_path_lazy(mount_point)

    combined = []
    for lp in (stderr_log, log_file):
        if os.path.isfile(lp):
            try:
                with open(lp, "r", encoding="utf-8", errors="replace") as f:
                    combined.append(f.read())
            except Exception:
                pass
    detail = _extract_error_detail("\\n".join(combined))
    return False, detail

conf_path = None
_tmux_guard_stop = _colabdeck_start_tmux_status_guard()
try:
    if _is_mounted():
        t_ws0 = time.monotonic()
        _colabdeck_setup_workspace()
        ws_ms = int((time.monotonic() - t_ws0) * 1000)
        tot_ms = int((time.monotonic() - t_total0) * 1000)
        print(marker + json.dumps({
            "ok": True,
            "alreadyMounted": True,
            "durationMs": tot_ms,
            "timingsMs": {"prepMs": 0, "mountMs": 0, "workspaceMs": ws_ms, "totalMs": tot_ms},
        }))
    elif not os.path.exists("/dev/fuse"):
        print(marker + json.dumps({
            "ok": False,
            "code": "FUSE_UNAVAILABLE",
            "error": "当前运行时缺少 /dev/fuse 设备，无法使用 rclone FUSE 自动挂载",
        }))
    else:
        t_prep0 = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            fut_fuse = pool.submit(_ensure_fusermount3, False)
            fut_rclone = pool.submit(_ensure_rclone)
            has_fuser3, used_symlink, fuse_method = fut_fuse.result()
            rclone_bin, rclone_source, dl_ms, extract_ms = fut_rclone.result()
        prep_ms = int((time.monotonic() - t_prep0) * 1000)

        if not has_fuser3:
            print(marker + json.dumps({
                "ok": False,
                "code": "FUSE_UNAVAILABLE",
                "error": "未找到 fusermount3 且自动安装 fuse3 失败",
            }))
        elif not rclone_bin:
            print(marker + json.dumps({
                "ok": False,
                "code": "RCLONE_INSTALL_FAILED",
                "error": "无法下载或安装 rclone 二进制程序",
            }))
        else:
            conf_path = conf_primary if os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK) else conf_fallback
            fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, rclone_ini.encode("utf-8"))
            finally:
                os.close(fd)
            os.chmod(conf_path, 0o600)

            t_mount0 = time.monotonic()
            attempts = 1
            mounted_ok, detail = _try_mount(rclone_bin, conf_path, wait_sec=10.0)
            if not mounted_ok:
                err_code = _classify_error(detail)
                if used_symlink and err_code == "FUSE_UNAVAILABLE":
                    has_native, _, native_method = _ensure_fusermount3(force_native=True)
                    if has_native:
                        fuse_method = native_method
                        attempts = 2
                        mounted_ok, detail = _try_mount(rclone_bin, conf_path, wait_sec=12.0)
                elif err_code != "INVALID_GRANT":
                    time.sleep(0.4)
                    attempts = 2
                    mounted_ok, detail = _try_mount(rclone_bin, conf_path, wait_sec=12.0)
            mount_ms = int((time.monotonic() - t_mount0) * 1000)

            if mounted_ok:
                t_ws0 = time.monotonic()
                _colabdeck_setup_workspace()
                ws_ms = int((time.monotonic() - t_ws0) * 1000)
                tot_ms = int((time.monotonic() - t_total0) * 1000)
                print(marker + json.dumps({
                    "ok": True,
                    "alreadyMounted": False,
                    "durationMs": tot_ms,
                    "timingsMs": {
                        "prepMs": prep_ms,
                        "rcloneDownloadMs": dl_ms,
                        "rcloneExtractMs": extract_ms,
                        "mountMs": mount_ms,
                        "workspaceMs": ws_ms,
                        "totalMs": tot_ms,
                        "rcloneSource": rclone_source,
                        "fuseMethod": fuse_method,
                        "attempts": attempts,
                    },
                }))
            else:
                code = _classify_error(detail)
                _cleanup_on_failure(conf_path)
                msg = (
                    "Google Drive 自动挂载凭据已失效 (invalid_grant)，请重新授权或导入"
                    if code == "INVALID_GRANT"
                    else f"rclone 自动挂载失败: {detail or '挂载进程超时或未就绪'}"
                )
                print(marker + json.dumps({"ok": False, "code": code, "error": msg}))
except Exception as exc:
    _cleanup_on_failure(conf_path)
    print(marker + json.dumps({"ok": False, "code": "RCLONE_MOUNT_FAILED", "error": str(exc)}))
finally:
    _tmux_guard_stop.set()
`;
}

export function buildUnmountManagedDriveScript(): string {
  return `
import os, shutil, subprocess, time
from pathlib import Path

mount_point = ${JSON.stringify(RCLONE_MOUNT_POINT)}
confs = (${JSON.stringify(RCLONE_REMOTE_CONFIG_PATH)}, ${JSON.stringify(RCLONE_FALLBACK_CONFIG_PATH)})
profiles = [p for p in Path("/dev/shm").glob("colabdeck-gdfuse-*")
            if not p.is_symlink() and (p / "mounted").is_file() and (p / "mounted").read_text() == mount_point]

is_rclone_mounted = False
try:
    if os.path.ismount(mount_point):
        with open("/proc/mounts", "r", encoding="utf-8", errors="ignore") as f:
            for ln in f:
                parts = ln.split()
                if len(parts) >= 3 and parts[1] == mount_point and "rclone" in parts[2].lower():
                    is_rclone_mounted = True
                    break
        if not is_rclone_mounted and any(os.path.exists(c) for c in confs):
            is_rclone_mounted = True
except Exception:
    pass

if is_rclone_mounted or (profiles and os.path.ismount(mount_point)):
    fuser = shutil.which("fusermount3") or shutil.which("fusermount")
    unmount_cmd = [fuser, "-u", mount_point] if fuser else ["umount", mount_point]
    res = subprocess.run(unmount_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.5)
    if res.returncode == 0 and os.path.ismount(mount_point):
        deadline = time.time() + 0.5
        while time.time() < deadline and os.path.ismount(mount_point):
            time.sleep(0.1)
    if res.returncode != 0 or os.path.ismount(mount_point):
        lazy_cmd = [fuser, "-uz", mount_point] if fuser else ["umount", "-l", mount_point]
        subprocess.run(lazy_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.5)

if not os.path.ismount(mount_point):
    for profile in profiles:
        shutil.rmtree(profile, ignore_errors=True)

for p in confs:
    try:
        if os.path.exists(p):
            os.unlink(p)
    except Exception:
        pass
`;
}
