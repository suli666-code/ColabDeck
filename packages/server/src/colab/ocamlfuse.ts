// Executed in Colab's helper kernel. The OAuth INI is passed as a function
// argument by the caller, never interpolated into a shell command.
export const OCAMLFUSE_SETUP_PY = String.raw`
import configparser, ctypes.util, hashlib, json, os, shutil, subprocess, tempfile, time, urllib.request
from pathlib import Path

def _colabdeck_oauth_mount(ini):
    started = time.monotonic()
    mount = Path("/content/drive/MyDrive")
    if mount.is_mount() or mount.parent.is_mount():
        return {"ok": _colabdeck_setup_workspace(), "alreadyMounted": True}
    if not Path("/dev/fuse").exists():
        return {"ok": False, "error": "当前实例没有 /dev/fuse 设备"}
    if mount.is_symlink() or mount.parent.is_symlink() or (mount.exists() and any(mount.iterdir())):
        return {"ok": False, "error": "Drive 挂载点已被占用"}

    # Only the app's own OAuth profile is translated. Imported remotes have
    # different semantics, including shared-drive and root-folder constraints.
    cfg = configparser.RawConfigParser()
    cfg.read_string(ini)
    section = cfg["colabdeck_drive"]
    if section.get("root_folder_id") or section.get("team_drive"):
        return {"ok": False, "error": "此挂载方式仅支持个人云盘根目录"}
    token = json.loads(section["token"])
    values = [section["client_id"], section["client_secret"], token["refresh_token"], token["access_token"]]
    if not all(v and len(v.splitlines()) == 1 and v == v.strip() for v in values):
        return {"ok": False, "error": "Drive OAuth 配置不完整"}

    phase = "准备挂载程序"
    proc = home = work = None
    ready = False
    try:
        work = Path(tempfile.mkdtemp(prefix="colabdeck-gdfuse-", dir="/tmp"))
        # Official upstream Ubuntu PPA, Jammy amd64. Verify before extraction.
        url = ("https://ppa.launchpadcontent.net/alessandro-strada/ppa/ubuntu/pool/main/g/"
               "google-drive-ocamlfuse/google-drive-ocamlfuse_0.9.0-0ubuntu1~bpo22.04.1_amd64.deb")
        with urllib.request.urlopen(url, timeout=18) as response:
            data = response.read(32 * 1024 * 1024)
        if hashlib.sha256(data).hexdigest() != "c739ffe7cdd17a307dd9ecc25fa72d4b5651166d7ab2d7dbfe0a5ed9d8283a50":
            return {"ok": False, "error": "Drive 挂载程序校验失败"}
        package = work / "drive.deb"
        package.write_bytes(data)
        subprocess.run(["dpkg-deb", "-x", package, work], check=True, capture_output=True, timeout=10)
        binary = work / "usr/bin/google-drive-ocamlfuse"
        libs = [pkg for lib, pkg in (("fuse3", "libfuse3-3"), ("curl-gnutls", "libcurl3-gnutls"))
                if not ctypes.util.find_library(lib)]
        if libs:
            phase = "安装 FUSE 依赖"
            subprocess.run(["apt-get", "install", "-y", "--no-install-recommends", *libs],
                           env=dict(os.environ, DEBIAN_FRONTEND="noninteractive"),
                           check=True, capture_output=True, timeout=45)

        phase = "配置 Drive"
        home = Path(tempfile.mkdtemp(prefix="colabdeck-gdfuse-", dir="/dev/shm"))
        profile = home / ".gdfuse/default"
        profile.mkdir(mode=0o700, parents=True)
        def write_private(name, data):
            with os.fdopen(os.open(profile / name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as f:
                f.write(data)
        write_private("config", "client_id=%s\nclient_secret=%s\ncache_directory=%s/cache\n"
                      "max_cache_size_mb=10240\nasync_upload_queue=false\n" % (values[0], values[1], work))
        write_private("state", "refresh_token=%s\nlast_access_token=%s\n" % (values[2], values[3]))
        mount.mkdir(exist_ok=True, parents=True)
        prepared = time.monotonic()
        phase = "挂载 Drive"
        # Keep credentials out of the process arguments, logs and notebook globals.
        proc = subprocess.Popen([binary, "-headless", mount], env=dict(os.environ, HOME=str(home)),
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True, umask=0o077)
        while not mount.is_mount():
            if proc.poll() is not None or time.monotonic() - prepared > 25:
                return {"ok": False, "error": "Drive 挂载进程退出或超时，请检查 Drive 授权和网络"}
            time.sleep(0.1)
        mounted = time.monotonic()
        phase = "检查工作区"
        if not _colabdeck_setup_workspace() or not os.path.isdir("/content/workspace"):
            return {"ok": False, "error": "Drive 工作区未就绪"}
        (home / "mounted").write_text(str(mount))
        ready = True
        end = time.monotonic()
        return {"ok": True, "timingsMs": {
            "prepMs": int((prepared-started)*1000), "mountMs": int((mounted-prepared)*1000),
            "workspaceMs": int((end-mounted)*1000), "totalMs": int((end-started)*1000),
            "fuseMethod": "ocamlfuse"}}
    except Exception as exc:
        return {"ok": False, "error": phase + "失败 (" + type(exc).__name__ + ")"}
    finally:
        if not ready:
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
            if proc is not None and mount.is_mount():
                subprocess.run(["umount", "-l", mount], capture_output=True, timeout=3)
            if home:
                shutil.rmtree(home, ignore_errors=True)
            if work:
                shutil.rmtree(work, ignore_errors=True)
            for directory in (mount, mount.parent):
                try:
                    directory.rmdir()
                except OSError:
                    pass
`;
