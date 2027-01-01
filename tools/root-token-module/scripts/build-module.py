#!/usr/bin/env python3
"""
离线构建 WorkBuddy Token Root 模块 ZIP（无需 Gradle / GitHub Actions）。
打包门禁：
1. 所有 .sh 与 module.prop 强制纯 LF（零 CR、零 BOM），并在可用时用 bash -n 校验语法；
2. 防变砖门禁：customize.sh 必须含 SKIPMOUNT=true、POSTFSDATA=false，包内严禁 system/ 目录与 system.prop；
3. ZIP CRC 完整性与根目录层级（module.prop 必须位于 ZIP 根目录而非嵌套子目录）；
4. 作者署名必须含 @Enki_Ng；不得包含 keystore / 私钥 / 敏感配置。
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = Path(__file__).resolve().parents[3]


def find_build_tools() -> Path:
    candidates = [
        os.environ.get("ANDROID_SDK_ROOT"),
        os.environ.get("ANDROID_HOME"),
        "D:/AndroidSdk",
        str(Path.home() / "AppData/Local/Android/Sdk"),
        str(Path.home() / "Android/Sdk"),
    ]
    for c in candidates:
        if not c:
            continue
        bt_root = Path(c) / "build-tools"
        if not bt_root.is_dir():
            continue
        subs = sorted(bt_root.iterdir(), key=lambda p: p.name, reverse=True)
        for sub in subs:
            if (sub / "aapt2.exe").is_file() or (sub / "aapt2").is_file():
                return sub
    raise RuntimeError("找不到 Android build-tools (需包含 aapt2/d8)")


BT = find_build_tools()
SDK = BT.parent.parent
ANDROID_JAR = SDK / "platforms" / "android-36" / "android.jar"
if not ANDROID_JAR.is_file():
    ANDROID_JAR = sorted((SDK / "platforms").glob("android-*/android.jar"), reverse=True)[0]

JBR_HOME = Path(os.environ.get("JAVA_HOME", r"C:\Program Files\Android\Android Studio\jbr"))
JAVAC = JBR_HOME / "bin" / "javac.exe"
JAVA = JBR_HOME / "bin" / "java.exe"
if not JAVAC.exists():
    JAVAC, JAVA = Path("javac"), Path("java")

prop = {}
for line in (ROOT / "module.prop").read_text(encoding="utf-8").splitlines():
    if "=" in line and not line.strip().startswith("#"):
        k, v = line.split("=", 1)
        prop[k.strip()] = v.strip()

mod_id = prop.get("id")
version_name = prop.get("version", "v1.0.0")
assert mod_id == "flr_wb_token", f"unexpected module id: {mod_id}"
assert "Enki_Ng" in prop.get("author", ""), "作者署名必须包含 Enki_Ng"

OUT_DIR = REPO_ROOT / "release-local" / "root-module"
BUILD_DIR = OUT_DIR / "build"
STAGE_DIR = BUILD_DIR / "stage"

if STAGE_DIR.exists():
    shutil.rmtree(STAGE_DIR)
STAGE_DIR.mkdir(parents=True, exist_ok=True)

# 1. Copy plugin worker.apk into staging (prefer freshly built release-local/root-plugin/worker.apk)
plugin_apk_local = REPO_ROOT / "release-local" / "root-plugin" / "worker.apk"
plugin_apk_in_tree = ROOT / "plugin" / "worker.apk"
if plugin_apk_local.is_file() and (not plugin_apk_in_tree.is_file() or plugin_apk_local.stat().st_mtime >= plugin_apk_in_tree.stat().st_mtime):
    plugin_apk = plugin_apk_local
else:
    plugin_apk = plugin_apk_in_tree
if not plugin_apk.is_file():
    raise RuntimeError("找不到插件 APK —— 请先运行 python plugin/scripts/build-plugin.py")
staged_plugin_dir = STAGE_DIR / "plugin"
staged_plugin_dir.mkdir(parents=True, exist_ok=True)
shutil.copy2(plugin_apk, staged_plugin_dir / "worker.apk")
print(f"Bundled plugin/worker.apk ({plugin_apk.stat().st_size} bytes)")

# 2. Copy module files into staging root
COPY_FILES = [
    "module.prop",
    "customize.sh",
    "service.sh",
    "action.sh",
    "uninstall.sh",
    "README.md",
]
COPY_DIRS = ["bin", "webroot", "META-INF"]

for f in COPY_FILES:
    src = ROOT / f
    if src.is_file():
        dst = STAGE_DIR / f
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

for d in COPY_DIRS:
    src = ROOT / d
    if src.is_dir():
        shutil.copytree(src, STAGE_DIR / d, dirs_exist_ok=True)

# 3. Normalize line endings & run static safety gates
for p in STAGE_DIR.rglob("*"):
    if p.is_dir():
        continue
    rel = p.relative_to(STAGE_DIR).as_posix()
    if p.suffix in (".jks", ".keystore") or p.name in (".env", "config.conf"):
        raise RuntimeError(f"敏感/本地配置文件混入模块包: {rel}")

    if p.suffix == ".sh" or rel in (
        "module.prop",
        "META-INF/com/google/android/updater-script",
        "META-INF/com/google/android/update-binary",
    ):
        raw = p.read_bytes()
        if raw.startswith(b"\xef\xbb\xbf"):
            raw = raw[3:]
        raw = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        if b"\r" in raw:
            raise RuntimeError(f"CR character remains in {rel}")
        p.write_bytes(raw)

# bash -n / sh -n syntax check
bash_candidates = [
    r"C:\Program Files\Git\bin\bash.exe",
    "bash",
]
bash_exe = next((b for b in bash_candidates if (b.endswith(".exe") and Path(b).is_file()) or not b.endswith(".exe")), None)
if bash_exe:
    sh_targets = list(STAGE_DIR.rglob("*.sh")) + [STAGE_DIR / "META-INF" / "com" / "google" / "android" / "update-binary"]
    for sh in sorted(sh_targets):
        sh_posix = sh.as_posix()
        if len(sh_posix) > 2 and sh_posix[1] == ":":
            sh_arg = "/" + sh_posix[0].lower() + sh_posix[2:]
        else:
            sh_arg = sh_posix
        subprocess.run([bash_exe, "-n", sh_arg], check=True)
    print("bash -n syntax check passed for all .sh files and update-binary")

# 校验内嵌 worker.apk 包名与签名有效
staged_apk = STAGE_DIR / "plugin" / "worker.apk"
aapt2_bin = BT / ("aapt2.exe" if os.name == "nt" else "aapt2")
badging = subprocess.run([str(aapt2_bin), "dump", "badging", str(staged_apk)], check=True, capture_output=True, text=True, encoding="utf-8", errors="replace").stdout
assert "package: name='com.free.llmrouter.wkroot'" in badging, f"worker.apk 包名不正确: {badging[:200]}"
plugin_manifest_txt = (ROOT / "plugin" / "src" / "AndroidManifest.xml").read_text(encoding="utf-8")
vc_m = re.search(r'android:versionCode="(\d+)"', plugin_manifest_txt)
vn_m = re.search(r'android:versionName="([^"]+)"', plugin_manifest_txt)
assert vc_m and vn_m, "plugin AndroidManifest.xml 缺少 versionCode 或 versionName"
expected_vc = vc_m.group(1)
expected_vn = vn_m.group(1)
assert f"versionCode='{expected_vc}'" in badging and f"versionName='{expected_vn}'" in badging, (
    f"worker.apk 版本不匹配 v{expected_vn}({expected_vc}) —— 请先重跑 plugin/scripts/build-plugin.py: {badging[:200]}"
)
staged_worker_sh = (STAGE_DIR / "bin" / "worker.sh").read_text(encoding="utf-8")
assert re.search(rf'^MIN_PLUGIN_VC={re.escape(expected_vc)}\s*$', staged_worker_sh, re.M), (
    f"worker.sh MIN_PLUGIN_VC 必须严格等于插件 versionCode {expected_vc}"
)
module_prop_txt = (STAGE_DIR / "module.prop").read_text(encoding="utf-8")
assert re.search(rf'^versionCode={re.escape(expected_vc)}\s*$', module_prop_txt, re.M), (
    f"module.prop versionCode 必须等于插件 versionCode {expected_vc}"
)
assert re.search(rf'^version=v{re.escape(expected_vn)}\s*$', module_prop_txt, re.M), (
    f"module.prop version 必须等于 v{expected_vn}"
)
APKSIGNER_JAR = BT / "lib" / "apksigner.jar"
subprocess.run([str(JAVA), "-jar", str(APKSIGNER_JAR), "verify", str(staged_apk)], check=True)

# Anti-bricking gates
customize_txt = (STAGE_DIR / "customize.sh").read_text(encoding="utf-8")
assert "SKIPMOUNT=true" in customize_txt, "必须设置 SKIPMOUNT=true"
assert "PROPFILE=false" in customize_txt, "必须设置 PROPFILE=false"
assert "POSTFSDATA=false" in customize_txt, "必须设置 POSTFSDATA=false"
assert not (STAGE_DIR / "system").exists(), "严禁包含 system/ 目录（零挂载防变砖）"
assert not (STAGE_DIR / "system.prop").exists(), "严禁包含 system.prop"
assert not (STAGE_DIR / "post-fs-data.sh").exists(), "严禁包含 post-fs-data.sh"
for script_rel in ("customize.sh", "service.sh", "action.sh", "uninstall.sh", "bin/ctl.sh", "bin/worker.sh"):
    raw_lines = (STAGE_DIR / script_rel).read_text(encoding="utf-8").splitlines()
    code_only = "\n".join(ln for ln in raw_lines if not ln.strip().startswith("#"))
    for banned in ("setenforce", "resetprop", "setprop ", "insmod", "mount -o", "magiskpolicy"):
        assert banned not in code_only, f"防变砖红线：{script_rel} 代码不得包含 {banned}"
assert (STAGE_DIR / "webroot" / "index.html").is_file(), "webroot/index.html 必须存在"
assert (STAGE_DIR / "bin" / "ctl.sh").is_file(), "bin/ctl.sh 必须存在"
assert (STAGE_DIR / "plugin" / "worker.apk").is_file(), "plugin/worker.apk 必须存在"
# v1.0.1 兼容性与 SELinux 回归门禁
worker_code = "\n".join(ln for ln in (STAGE_DIR / "bin/worker.sh").read_text(encoding="utf-8").splitlines() if not ln.strip().startswith("#"))
ctl_code = "\n".join(ln for ln in (STAGE_DIR / "bin/ctl.sh").read_text(encoding="utf-8").splitlines() if not ln.strip().startswith("#"))
assert "restorecon" not in worker_code, "严禁对 /data/user/0 目录使用 restorecon（会抹掉 SELinux MCS categories）"
assert "read -r -d" not in ctl_code, "严禁使用非 POSIX read -r -d（BusyBox ash 不支持）"
assert "timeout -k" not in ctl_code, "严禁使用不兼容精简 BusyBox 的 timeout -k"

# 4. Pack ZIP with root-level module.prop
out_zip = OUT_DIR / f"free-llm-router-token-root-module-{version_name}.zip"
if out_zip.exists():
    out_zip.unlink()

# Explicit order: module.prop first
ordered = [STAGE_DIR / "module.prop"]
others = sorted(p for p in STAGE_DIR.rglob("*") if p.is_file() and p.name != "module.prop")
ordered.extend(others)

with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for p in ordered:
        rel = p.relative_to(STAGE_DIR).as_posix()
        assert "\\" not in rel and ".." not in rel.split("/"), f"非法 ZIP 路径: {rel}"
        zi = zipfile.ZipInfo.from_file(p, arcname=rel)
        # keep exec permissions for .sh and update-binary
        if p.suffix == ".sh" or rel.endswith("update-binary"):
            zi.external_attr = (0o100755 << 16)
        else:
            zi.external_attr = (0o100644 << 16)
        with open(p, "rb") as f:
            zf.writestr(zi, f.read(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

with zipfile.ZipFile(out_zip, "r") as zf:
    assert zf.testzip() is None, "ZIP CRC 校验失败"
    names = zf.namelist()
    assert "module.prop" in names and "customize.sh" in names and "webroot/index.html" in names
    print("ZIP entries:", names)

data = out_zip.read_bytes()
print(f"MODULE_BUILD_OK: {out_zip}")
print(f"SIZE: {len(data)} bytes")
print(f"SHA256: {hashlib.sha256(data).hexdigest()}")
