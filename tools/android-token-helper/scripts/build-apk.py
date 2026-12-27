#!/usr/bin/env python3
"""
离线构建 free-llm-router 安卓 Token 助手 APK（不使用 Gradle / GitHub Actions）。
工具链：aapt2 -> javac (JBR 21) -> d8 -> zipalign -> apksigner。
"""
import hashlib
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "src"
RES_DIR = SRC_DIR / "res"
JAVA_DIR = SRC_DIR / "java"
MANIFEST = SRC_DIR / "AndroidManifest.xml"

REPO_ROOT = Path(__file__).resolve().parents[3]
def _find_build_tools() -> Path:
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
    raise RuntimeError("找不到 Android build-tools (需包含 aapt2)")


BUILD_TOOLS = _find_build_tools()
SDK = BUILD_TOOLS.parent.parent
ANDROID_JAR = SDK / "platforms" / "android-36" / "android.jar"
if not ANDROID_JAR.is_file():
    jars = sorted((SDK / "platforms").glob("android-*/android.jar"), reverse=True)
    ANDROID_JAR = jars[0]
JBR_HOME = Path(os.environ.get("JAVA_HOME", r"C:\Program Files\Android\Android Studio\jbr"))
JAVAC = JBR_HOME / "bin" / "javac.exe"
KEYTOOL = JBR_HOME / "bin" / "keytool.exe"
JAVA = JBR_HOME / "bin" / "java.exe"

if not JAVAC.exists():
    JAVAC = Path("javac")
    KEYTOOL = Path("keytool")
    JAVA = Path("java")

AAPT2 = BUILD_TOOLS / "aapt2.exe"
ZIPALIGN = BUILD_TOOLS / "zipalign.exe"
D8_JAR = BUILD_TOOLS / "lib" / "d8.jar"
APKSIGNER_JAR = BUILD_TOOLS / "lib" / "apksigner.jar"

OUT_DIR = REPO_ROOT / "release-local" / "android-helper"
BUILD_DIR = OUT_DIR / "build"
KEYSTORE_DIR = Path(os.environ.get("FLR_KEYSTORE_DIR") or str(Path.home() / ".keystores"))
KEYSTORE = KEYSTORE_DIR / "flr-token-helper.jks"
KEYSTORE_PASS = os.environ.get("FLR_KEYSTORE_PASS", "flr-token-helper-2026")
APK_NAME = "free-llm-router-token-helper-v1.0.2.apk"
APK_OUT = OUT_DIR / APK_NAME

# 确认 release-local 已被 git 忽略，避免 keystore 入库
for p in [BUILD_DIR, KEYSTORE_DIR]:
    p.mkdir(parents=True, exist_ok=True)

if not KEYSTORE.exists():
    subprocess.run([
        str(KEYTOOL), "-genkeypair", "-v",
        "-keystore", str(KEYSTORE),
        "-storepass", KEYSTORE_PASS,
        "-keypass", KEYSTORE_PASS,
        "-alias", "tokenhelper",
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10950",
        "-dname", "CN=free-llm-router Token Helper, OU=Tools, O=free-llm-router, L=Local, C=CN"
    ], check=True)

# 从 AndroidManifest.xml 读取版本号，保证版本唯一来源
import re
manifest_text = MANIFEST.read_text(encoding="utf-8")
version_code = re.search(r'android:versionCode="(\d+)"', manifest_text).group(1)
version_name = re.search(r'android:versionName="([^"]+)"', manifest_text).group(1)
APK_NAME = f"free-llm-router-token-helper-v{version_name}.apk"
APK_OUT = OUT_DIR / APK_NAME

# 1. Generate icon PNG
for density in ["mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"]:
    d = RES_DIR / density
    d.mkdir(parents=True, exist_ok=True)
subprocess.run([sys.executable, str(ROOT / "scripts" / "gen-icon.py"), str(RES_DIR / "mipmap-xxxhdpi" / "ic_launcher.png")], check=True)
shutil.copy2(RES_DIR / "mipmap-xxxhdpi" / "ic_launcher.png", RES_DIR / "mipmap-xxhdpi" / "ic_launcher.png")
shutil.copy2(RES_DIR / "mipmap-xxxhdpi" / "ic_launcher.png", RES_DIR / "mipmap-xhdpi" / "ic_launcher.png")
shutil.copy2(RES_DIR / "mipmap-xxxhdpi" / "ic_launcher.png", RES_DIR / "mipmap-hdpi" / "ic_launcher.png")
shutil.copy2(RES_DIR / "mipmap-xxxhdpi" / "ic_launcher.png", RES_DIR / "mipmap-mdpi" / "ic_launcher.png")

if BUILD_DIR.exists():
    for item in BUILD_DIR.iterdir():
        if item.is_dir(): shutil.rmtree(item)
        else: item.unlink()

compiled_res = BUILD_DIR / "compiled-res"
gen_r = BUILD_DIR / "gen"
classes_dir = BUILD_DIR / "classes"
dex_dir = BUILD_DIR / "dex"
for p in [compiled_res, gen_r, classes_dir, dex_dir]:
    p.mkdir(parents=True, exist_ok=True)

# 2. aapt2 compile & link
flat_zip = compiled_res / "res.zip"
subprocess.run([
    str(AAPT2), "compile", "--dir", str(RES_DIR), "-o", str(flat_zip)
], check=True)

unsigned_apk = BUILD_DIR / "unsigned.apk"
subprocess.run([
    str(AAPT2), "link",
    "-o", str(unsigned_apk),
    "-I", str(ANDROID_JAR),
    "--manifest", str(MANIFEST),
    "--java", str(gen_r),
    "--min-sdk-version", "24",
    "--target-sdk-version", "34",
    "--version-code", str(version_code),
    "--version-name", str(version_name),
    str(flat_zip)
], check=True)

# 3. javac
java_sources = [str(p) for p in JAVA_DIR.rglob("*.java")] + [str(p) for p in gen_r.rglob("*.java")]
subprocess.run([
    str(JAVAC), "-encoding", "UTF-8", "-source", "11", "-target", "11",
    "-cp", str(ANDROID_JAR),
    "-d", str(classes_dir),
    *java_sources
], check=True)

# 4. d8 -> classes.dex
class_files = [str(p) for p in classes_dir.rglob("*.class")]
subprocess.run([
    str(JAVA), "-cp", str(D8_JAR), "com.android.tools.r8.D8",
    "--lib", str(ANDROID_JAR),
    "--min-api", "24",
    "--output", str(dex_dir),
    *class_files
], check=True)

# 5. Add classes.dex into unsigned APK & zipalign
with zipfile.ZipFile(unsigned_apk, "a", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.write(dex_dir / "classes.dex", "classes.dex")

aligned_apk = BUILD_DIR / "aligned.apk"
subprocess.run([str(ZIPALIGN), "-f", "4", str(unsigned_apk), str(aligned_apk)], check=True)

# 6. Sign APK (v1 + v2 + v3)
shutil.copy2(aligned_apk, APK_OUT)
subprocess.run([
    str(JAVA), "-jar", str(APKSIGNER_JAR), "sign",
    "--ks", str(KEYSTORE),
    "--ks-pass", f"pass:{KEYSTORE_PASS}",
    "--key-pass", f"pass:{KEYSTORE_PASS}",
    "--ks-key-alias", "tokenhelper",
    "--v1-signing-enabled", "true",
    "--v2-signing-enabled", "true",
    "--v3-signing-enabled", "true",
    str(APK_OUT)
], check=True)

# 7. Verify gate: apksigner verify -v --print-certs + zipalign -c + aapt2 dump badging
print("\n=== GATE 1: aapt2 dump badging ===")
subprocess.run([str(AAPT2), "dump", "badging", str(APK_OUT)], check=True)

print("\n=== GATE 2: apksigner verify -v --print-certs ===")
subprocess.run([str(JAVA), "-jar", str(APKSIGNER_JAR), "verify", "-v", "--print-certs", str(APK_OUT)], check=True)

print("\n=== GATE 3: zipalign -c -v 4 ===")
subprocess.run([str(ZIPALIGN), "-c", "-v", "4", str(APK_OUT)], stdout=subprocess.DEVNULL, check=True)

data = APK_OUT.read_bytes()
sha = hashlib.sha256(data).hexdigest()
print(f"\nAPK_BUILD_OK: {APK_OUT}")
print(f"SIZE: {len(data)} bytes")
print(f"SHA256: {sha}")
