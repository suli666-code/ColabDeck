export function buildExtractTarGzScript(archiveCandidates: string[], targetDir: string): string {
  return `
import json, os, shutil, tarfile

candidates = ${JSON.stringify(archiveCandidates)}
target_dir = ${JSON.stringify(targetDir)}

archive_path = next((p for p in candidates if os.path.isfile(p)), None)
if not archive_path:
    print(json.dumps({"ok": False, "error": f"Archive not found in candidates: {candidates}"}))
else:
    os.makedirs(target_dir, exist_ok=True)
    real_target = os.path.realpath(target_dir)
    extracted = 0
    try:
        with tarfile.open(archive_path, "r:gz") as tf:
            for member in tf:
                if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo() or member.isdev():
                    raise ValueError(f"Unsafe tar member type rejected: {member.name}")
                raw_name = member.name.replace("\\\\", "/")
                if raw_name.startswith("/") or os.path.isabs(member.name):
                    raise ValueError(f"Absolute path blocked in archive: {member.name}")
                rel = raw_name
                while rel.startswith("./"):
                    rel = rel[2:]
                if not rel or rel == ".":
                    continue
                if ".." in rel.split("/"):
                    raise ValueError(f"Path traversal blocked in archive: {member.name}")
                dest_path = os.path.realpath(os.path.join(real_target, rel))
                if dest_path != real_target and not dest_path.startswith(real_target + os.sep):
                    raise ValueError(f"Path escape blocked in archive: {member.name}")
                if member.isdir():
                    os.makedirs(dest_path, exist_ok=True)
                    continue
                if member.isfile():
                    parent = os.path.dirname(dest_path)
                    if parent:
                        os.makedirs(parent, exist_ok=True)
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    with src, open(dest_path, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    extracted += 1
        print(json.dumps({"ok": True, "extractedFiles": extracted}))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
    finally:
        try:
            if os.path.exists(archive_path):
                os.remove(archive_path)
        except Exception:
            pass
`;
}

export function buildDeletePathRecursiveScript(candidates: string[]): string {
  return `
import json, os, shutil

candidates = ${JSON.stringify(candidates)}
PROTECTED = {
    "/",
    "/content",
    "/content/drive",
    "/content/drive/MyDrive",
    "/content/workspace",
    "/content/drive/MyDrive/ColabDeck",
    "/content/drive/MyDrive/ColabDeck/workspace",
}

found = next((c for c in candidates if os.path.lexists(c)), None)
if not found:
    print(json.dumps({"ok": True, "alreadyMissing": True}))
else:
    norm = os.path.normpath(found)
    real = os.path.realpath(found)
    if norm in PROTECTED or real in PROTECTED:
        print(json.dumps({"ok": False, "code": "VALIDATION_ERROR", "error": "Refusing to delete protected root path"}))
    else:
        try:
            if os.path.islink(found) or os.path.isfile(found):
                os.unlink(found)
            elif os.path.isdir(found):
                shutil.rmtree(found)
            else:
                os.unlink(found)
            print(json.dumps({"ok": True}))
        except Exception as exc:
            print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
}

export function buildRenamePathScript(candidates: string[], newPath: string): string {
  return `
import json, os

candidates = ${JSON.stringify(candidates)}
new_path = ${JSON.stringify(newPath)}
PROTECTED = {
    "/",
    "/content",
    "/content/drive",
    "/content/drive/MyDrive",
    "/content/workspace",
    "/content/drive/MyDrive/ColabDeck",
    "/content/drive/MyDrive/ColabDeck/workspace",
}

found = next((c for c in candidates if os.path.lexists(c)), None)
if not found:
    print(json.dumps({"ok": False, "code": "NOT_FOUND", "error": "目标文件或文件夹不存在"}))
else:
    norm_src = os.path.normpath(found)
    real_src = os.path.realpath(found)
    norm_dst = os.path.normpath(new_path)
    if norm_src in PROTECTED or real_src in PROTECTED or norm_dst in PROTECTED:
        print(json.dumps({"ok": False, "code": "VALIDATION_ERROR", "error": "不允许重命名系统根目录或工作区根目录"}))
    elif norm_dst != norm_src and os.path.lexists(norm_dst):
        print(json.dumps({"ok": False, "code": "CONFLICT", "error": "目标名称已存在"}))
    else:
        try:
            parent = os.path.dirname(norm_dst)
            if parent:
                os.makedirs(parent, exist_ok=True)
            os.rename(found, norm_dst)
            print(json.dumps({"ok": True}))
        except Exception as exc:
            print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
}

export function buildCreateDirectoryScript(targetPath: string): string {
  return `
import json, os

target = os.path.normpath(${JSON.stringify(targetPath)})
if os.path.lexists(target):
    print(json.dumps({"ok": False, "code": "CONFLICT", "error": "同名文件或文件夹已存在"}))
else:
    try:
        os.makedirs(target, exist_ok=False)
        print(json.dumps({"ok": True}))
    except FileExistsError:
        print(json.dumps({"ok": False, "code": "CONFLICT", "error": "同名文件或文件夹已存在"}))
    except Exception as exc:
        print(json.dumps({"ok": False, "code": "INTERNAL_ERROR", "error": str(exc)}))
`;
}

export function buildMoveFileScript(srcPath: string, dstPath: string): string {
  return `
import json, os, shutil

src = os.path.normpath(${JSON.stringify(srcPath)})
dst = os.path.normpath(${JSON.stringify(dstPath)})
try:
    if not os.path.lexists(src):
        print(json.dumps({"ok": False, "error": f"Staged file missing: {src}"}))
    elif os.path.isdir(dst):
        print(json.dumps({"ok": False, "error": f"Destination is a directory: {dst}"}))
    else:
        parent = os.path.dirname(dst)
        if parent:
            os.makedirs(parent, exist_ok=True)
        if os.path.lexists(dst):
            os.unlink(dst)
        shutil.move(src, dst)
        print(json.dumps({"ok": True}))
except Exception as exc:
    print(json.dumps({"ok": False, "error": str(exc)}))
finally:
    try:
        if os.path.lexists(src):
            os.unlink(src)
    except Exception:
        pass
`;
}
