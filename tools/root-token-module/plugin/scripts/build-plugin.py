#!/usr/bin/env python3
"""
离线构建 Root 模块内嵌的无界面插件 APK（包名 com.free.llmrouter.wkroot）。
工具链：aapt2 -> javac -> d8 -> zipalign -> apksigner (v2+v3)。
keystore 位于仓库外 ~/.keystores/flr-wkroot-plugin.jks。
"""
import hashlib
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
SRC_DIR = HERE / "src"
RES_DIR = SRC_DIR / "res"
JAVA_DIR = SRC_DIR / "java"
MANIFEST = SRC_DIR / "AndroidManifest.xml"
REPO_ROOT = HERE.parent.parent.parent


def find_build_tools() -> Path:
    for c in [os.environ.get("ANDROID_SDK_ROOT"), os.environ.get("ANDROID_HOME"), "D:/AndroidSdk",
              str(Path.home() / "AppData/Local/Android/Sdk"), str(Path.home() / "Android/Sdk")]:
        if not c:
            continue
        bt_root = Path(c) / "build-tools"
        if not bt_root.is_dir():
            continue
        for sub in sorted(bt_root.iterdir(), key=lambda p: p.name, reverse=True):
            if (sub / "aapt2.exe").is_file() or (sub / "aapt2").is_file():
                return sub
    raise RuntimeError("找不到 Android build-tools")


BT = find_build_tools()
SDK = BT.parent.parent
ANDROID_JAR = SDK / "platforms" / "android-36" / "android.jar"
if not ANDROID_JAR.is_file():
    ANDROID_JAR = sorted((SDK / "platforms").glob("android-*/android.jar"), reverse=True)[0]

JBR_HOME = Path(os.environ.get("JAVA_HOME", r"C:\Program Files\Android\Android Studio\jbr"))
JAVAC = JBR_HOME / "bin" / "javac.exe"
KEYTOOL = JBR_HOME / "bin" / "keytool.exe"
JAVA = JBR_HOME / "bin" / "java.exe"
if not JAVAC.exists():
    JAVAC, KEYTOOL, JAVA = Path("javac"), Path("keytool"), Path("java")

AAPT2 = BT / "aapt2.exe"
ZIPALIGN = BT / "zipalign.exe"
D8_JAR = BT / "lib" / "d8.jar"
APKSIGNER_JAR = BT / "lib" / "apksigner.jar"

OUT_DIR = REPO_ROOT / "release-local" / "root-plugin"
BUILD_DIR = OUT_DIR / "build"
KEYSTORE = Path(os.environ.get("FLR_KEYSTORE_DIR") or str(Path.home() / ".keystores")) / "flr-wkroot-plugin.jks"
KEYSTORE.parent.mkdir(parents=True, exist_ok=True)
KEYSTORE_PASS = os.environ.get("FLR_KEYSTORE_PASS", "flr-wkroot-plugin-2026")

OUT_DIR.mkdir(parents=True, exist_ok=True)
if BUILD_DIR.exists():
    shutil.rmtree(BUILD_DIR)
for sub in ["compiled-res", "gen", "classes", "dex"]:
    (BUILD_DIR / sub).mkdir(parents=True, exist_ok=True)

if not KEYSTORE.exists():
    subprocess.run([
        str(KEYTOOL), "-genkeypair", "-v",
        "-keystore", str(KEYSTORE), "-storepass", KEYSTORE_PASS, "-keypass", KEYSTORE_PASS,
        "-alias", "wkrootplugin", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10950",
        "-dname", "CN=free-llm-router Token Worker, OU=Tools, O=free-llm-router, L=Local, C=CN"
    ], check=True)

res_zip = BUILD_DIR / "compiled-res" / "res.zip"
subprocess.run([str(AAPT2), "compile", "--dir", str(RES_DIR), "-o", str(res_zip)], check=True)

import re
manifest_txt = MANIFEST.read_text(encoding="utf-8")
version_code = re.search(r'android:versionCode="(\d+)"', manifest_txt).group(1)
version_name = re.search(r'android:versionName="([^"]+)"', manifest_txt).group(1)

unsigned = BUILD_DIR / "unsigned.apk"
subprocess.run([
    str(AAPT2), "link", "-o", str(unsigned), "-I", str(ANDROID_JAR),
    "--manifest", str(MANIFEST), "--java", str(BUILD_DIR / "gen"),
    "--min-sdk-version", "26", "--target-sdk-version", "34",
    "--version-code", str(version_code), "--version-name", str(version_name),
    str(res_zip)
], check=True)

java_files = [str(p) for p in JAVA_DIR.rglob("*.java")] + [str(p) for p in (BUILD_DIR / "gen").rglob("*.java")]
subprocess.run([
    str(JAVAC), "-encoding", "UTF-8", "-source", "11", "-target", "11",
    "-cp", str(ANDROID_JAR), "-d", str(BUILD_DIR / "classes"), *java_files
], check=True)

class_files = [str(p) for p in (BUILD_DIR / "classes").rglob("*.class")]
subprocess.run([
    str(JAVA), "-cp", str(D8_JAR), "com.android.tools.r8.D8",
    "--lib", str(ANDROID_JAR), "--min-api", "26",
    "--output", str(BUILD_DIR / "dex"), *class_files
], check=True)

with zipfile.ZipFile(unsigned, "a", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.write(BUILD_DIR / "dex" / "classes.dex", "classes.dex")

aligned = BUILD_DIR / "aligned.apk"
subprocess.run([str(ZIPALIGN), "-f", "4", str(unsigned), str(aligned)], check=True)
shutil.copy2(aligned, OUT_DIR / "worker.apk")

APK_OUT = OUT_DIR / "worker.apk"
subprocess.run([
    str(JAVA), "-jar", str(APKSIGNER_JAR), "sign",
    "--ks", str(KEYSTORE), "--ks-pass", f"pass:{KEYSTORE_PASS}", "--key-pass", f"pass:{KEYSTORE_PASS}",
    "--ks-key-alias", "wkrootplugin",
    "--v1-signing-enabled", "true", "--v2-signing-enabled", "true", "--v3-signing-enabled", "true",
    str(APK_OUT)
], check=True)

print("\n=== GATE: aapt2 dump badging ===")
subprocess.run([str(AAPT2), "dump", "badging", str(APK_OUT)], check=True)
print("\n=== GATE: apksigner verify -v --print-certs ===")
subprocess.run([str(JAVA), "-jar", str(APKSIGNER_JAR), "verify", "-v", "--print-certs", str(APK_OUT)], check=True)
subprocess.run([str(ZIPALIGN), "-c", "4", str(APK_OUT)], check=True)

print(f"PLUGIN_APK_OK: {APK_OUT} ({APK_OUT.stat().st_size} bytes, sha256={hashlib.sha256(APK_OUT.read_bytes()).hexdigest()})")
