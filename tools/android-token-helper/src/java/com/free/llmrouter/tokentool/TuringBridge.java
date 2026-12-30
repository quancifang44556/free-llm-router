package com.free.llmrouter.tokentool;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * 在本应用合法的 Android 进程内加载官方 WorkBuddy APK 中的国内完整版图灵盾 SDK（libturingbase.so）
 * 来生成 X-Device-Token（官方国内 DOMESTIC 分支桥接方法：初始化 c(int, String[])，取令牌 a()）。
 *
 * v1.0.3 加固点：
 * 1. 复用同一 PathClassLoader，避免重试时新建第二个命名空间重复加载 libturingbase.so 触发 ART 死锁；
 *    若检测到 WorkBuddy 安装包路径/更新时间变化（覆盖升级），明确提示重启一次本应用。
 * 2. 令牌上限对齐服务端 v2.4.4（65536 字节 = 64 KiB），校验 v3: 前缀与可见 ASCII，返回已 trim 字符串。
 * 3. 兜底类名扫描改为纯 ZipFile 解析 DEX 头（零 Hidden API 依赖，兼容 Android 14–17）。
 * 4. 所有调用线程均强制经过独立子线程 35s 硬超时保护，杜绝原生库阻塞卡死后台服务。
 * 5. 绝不打印 token 明文到日志。
 */
public final class TuringBridge {
    public static final int MIN_TOKEN_LEN = 100;
    public static final int MAX_TOKEN_LEN = 65_536;
    private static final long GENERATE_TIMEOUT_MS = 35_000L;
    private static final int MAX_DEX_BYTES = 24 * 1024 * 1024;

    private static TuringBridge instance;

    private final Context appContext;
    private final String wbPackage = "com.tencent.workbuddy.app";
    private ClassLoader bridgeClassLoader;
    private String loadedSourceDir = "";
    private long loadedLastModified = 0L;
    private Class<?> bridgeClass;
    private Object bridgeInstance;
    private Method initMethod;
    private Method tokenMethod;
    private boolean initialized = false;
    private String lastInitError = "";

    private TuringBridge(Context ctx) {
        this.appContext = ctx.getApplicationContext();
    }

    public static synchronized TuringBridge get(Context ctx) {
        if (instance == null) instance = new TuringBridge(ctx);
        return instance;
    }

    public static final class Result {
        public final boolean ok;
        public final long errorCode;
        public final String token; // 仅内存短暂持有并用于推送，绝不写日志
        public final String message;

        Result(boolean ok, long errorCode, String token, String message) {
            this.ok = ok;
            this.errorCode = errorCode;
            this.token = token;
            this.message = message;
        }
    }

    private synchronized boolean ensureReady() {
        if (initialized) return true;
        try {
            PackageManager pm = appContext.getPackageManager();
            ApplicationInfo wbAi = pm.getApplicationInfo(wbPackage, 0);
            final File wbApkFile = new File(wbAi.sourceDir);
            final String nativeLibDir = wbAi.nativeLibraryDir;
            if (!wbApkFile.exists()) {
                lastInitError = "找不到官方 WorkBuddy 安装包（base.apk）";
                return false;
            }
            if (nativeLibDir == null || !new File(nativeLibDir).isDirectory()) {
                lastInitError = "未找到官方 WorkBuddy 原生库目录（请确认安装的是 64 位国内版）";
                return false;
            }

            final String curPath = wbApkFile.getAbsolutePath();
            final long curMtime = wbApkFile.lastModified();

            // 禁止在同一进程内用第二个 PathClassLoader 重复加载同一个 libturingbase.so
            if (bridgeClassLoader != null) {
                if (!curPath.equals(loadedSourceDir) || curMtime != loadedLastModified) {
                    lastInitError = "检测到官方 WorkBuddy 已更新，请重启一次 Token 助手以重新加载原生库";
                    return false;
                }
            }

            // 本应用私有存储目录，供图灵盾写缓存文件使用
            final File rootDir = new File(appContext.getFilesDir(), "turing_runtime");
            final File filesDir = new File(rootDir, "files");
            final File cacheDir = new File(rootDir, "cache");
            filesDir.mkdirs();
            cacheDir.mkdirs();

            final Context base = appContext;
            final android.content.ContextWrapper wrapper = new android.content.ContextWrapper(base) {
                @Override public ClassLoader getClassLoader() { return bridgeClassLoader; }
                @Override public File getFilesDir() { return filesDir; }
                @Override public File getCacheDir() { return cacheDir; }
                @Override public File getCodeCacheDir() { return cacheDir; }
                @Override public File getDir(String name, int mode) {
                    File d = new File(rootDir, "app_" + name);
                    d.mkdirs();
                    return d;
                }
                @Override public File getDatabasePath(String name) { return new File(filesDir, name); }
                @Override public ApplicationInfo getApplicationInfo() {
                    return base.getApplicationInfo();
                }
            };

            if (bridgeClassLoader == null) {
                ClassLoader parentCl = getClass().getClassLoader().getParent();
                bridgeClassLoader = new dalvik.system.PathClassLoader(curPath, nativeLibDir, parentCl);
                loadedSourceDir = curPath;
                loadedLastModified = curMtime;
            }
            final ClassLoader ucl = bridgeClassLoader;

            if (bridgeClass == null) {
                bridgeClass = findBridgeClass(ucl, wbApkFile);
            }
            if (bridgeClass == null) {
                lastInitError = "未能在官方 WorkBuddy 中定位图灵桥接类（App 版本可能结构变动）";
                return false;
            }

            // 注入国内完整版 turingbase 全局 Context（f2.a）指向 wrapper
            try {
                Class<?> f2Cls = Class.forName("com.tencent.turingfd.sdk.base.f2", true, ucl);
                Field fa = f2Cls.getField("a");
                fa.setAccessible(true);
                fa.set(null, wrapper);
            } catch (Throwable ignore) {}
            try {
                Class<?> c2Cls = Class.forName("com.turingfd.sdk.pri_mini.c2", true, ucl);
                Field fa = c2Cls.getField("a");
                fa.setAccessible(true);
                fa.set(null, wrapper);
            } catch (Throwable ignore) {}

            if (bridgeInstance == null) {
                bridgeInstance = bridgeClass.getDeclaredConstructor().newInstance();
            }
            for (Field f : bridgeClass.getDeclaredFields()) {
                if (f.getType() == Context.class) {
                    f.setAccessible(true);
                    f.set(bridgeInstance, wrapper);
                }
            }

            // 国内版官方桥接方法：c(109144, new String[0]) + 实例方法 a()
            initMethod = bridgeClass.getMethod("c", int.class, String[].class);
            tokenMethod = bridgeClass.getMethod("a");

            Integer rc = (Integer) initMethod.invoke(bridgeInstance, 109144, new String[0]);
            if (rc == null || rc != 0) {
                lastInitError = "国内图灵盾初始化返回非零错误码: " + rc;
                return false;
            }
            Thread.sleep(2000);
            initialized = true;
            lastInitError = "";
            return true;
        } catch (UnsatisfiedLinkError ule) {
            lastInitError = "原生库加载失败（请确认已安装 64 位国内版 WorkBuddy，必要时重启本应用）: " + String.valueOf(ule.getMessage());
            initialized = false;
            return false;
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            lastInitError = cause.getClass().getSimpleName() + ": " + String.valueOf(cause.getMessage());
            initialized = false;
            return false;
        }
    }

    private Class<?> findBridgeClass(ClassLoader ucl, File wbApkFile) {
        // 1. 优先尝试已知混淆类名
        for (String name : new String[]{"W9.i", "N9.i"}) {
            Class<?> matched = checkBridgeCandidate(ucl, name);
            if (matched != null) return matched;
        }
        // 2. 零 Hidden API 兜底：纯 ZipFile 解析 APK 内 classes*.dex 类定义表
        ZipFile zf = null;
        try {
            zf = new ZipFile(wbApkFile);
            Enumeration<? extends ZipEntry> entries = zf.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                String ename = entry.getName();
                if (ename == null || !ename.startsWith("classes") || !ename.endsWith(".dex")) continue;
                if (entry.getSize() > MAX_DEX_BYTES) continue;
                byte[] dexBytes = readEntryBytes(zf, entry, MAX_DEX_BYTES);
                if (dexBytes == null) continue;
                List<String> candidates = collectShortClassNamesFromDex(dexBytes);
                for (String clsName : candidates) {
                    Class<?> matched = checkBridgeCandidate(ucl, clsName);
                    if (matched != null) return matched;
                }
            }
        } catch (Throwable ignore) {
        } finally {
            if (zf != null) {
                try { zf.close(); } catch (Throwable ignore) {}
            }
        }
        return null;
    }

    private static Class<?> checkBridgeCandidate(ClassLoader ucl, String className) {
        try {
            Class<?> c = Class.forName(className, false, ucl);
            Method initM = c.getMethod("c", int.class, String[].class);
            if (initM.getReturnType() != int.class) return null;
            Method tokM = c.getMethod("a");
            if (tokM.getParameterTypes().length != 0) return null;
            Class<?> rt = tokM.getReturnType();
            if (rt == String.class || rt == void.class || rt.isPrimitive()) return null;
            // 进一步确认返回对象同时包含数值字段与 String 字段，降低误命中率
            boolean hasNum = false;
            boolean hasStr = false;
            for (Field f : rt.getDeclaredFields()) {
                if (f.getType() == long.class || f.getType() == int.class) hasNum = true;
                else if (f.getType() == String.class) hasStr = true;
            }
            if (hasNum && hasStr) return c;
        } catch (Throwable ignore) {}
        return null;
    }

    private static byte[] readEntryBytes(ZipFile zf, ZipEntry entry, int maxBytes) {
        InputStream is = null;
        try {
            is = zf.getInputStream(entry);
            ByteArrayOutputStream out = new ByteArrayOutputStream(65536);
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = is.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) return null;
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } catch (Throwable ignore) {
            return null;
        } finally {
            if (is != null) {
                try { is.close(); } catch (Throwable ignore) {}
            }
        }
    }

    /** 解析标准 DEX 文件头（Little-Endian）提取混淆短类名（零 Hidden API 依赖）。 */
    private static List<String> collectShortClassNamesFromDex(byte[] dex) {
        List<String> out = new ArrayList<>();
        if (dex.length < 112) return out;
        // magic: "dex\n"
        if (dex[0] != 0x64 || dex[1] != 0x65 || dex[2] != 0x78 || dex[3] != 0x0a) return out;
        int stringIdsSize = readLeInt(dex, 56);
        int stringIdsOff = readLeInt(dex, 60);
        int typeIdsSize = readLeInt(dex, 64);
        int typeIdsOff = readLeInt(dex, 68);
        int classDefsSize = readLeInt(dex, 96);
        int classDefsOff = readLeInt(dex, 100);
        if (stringIdsSize <= 0 || typeIdsSize <= 0 || classDefsSize <= 0) return out;
        if (stringIdsOff < 112 || typeIdsOff < 112 || classDefsOff < 112) return out;

        for (int i = 0; i < classDefsSize; i++) {
            int defPos = classDefsOff + i * 32;
            if (defPos + 4 > dex.length) break;
            int classIdx = readLeInt(dex, defPos);
            if (classIdx < 0 || classIdx >= typeIdsSize) continue;
            int typePos = typeIdsOff + classIdx * 4;
            if (typePos + 4 > dex.length) continue;
            int descIdx = readLeInt(dex, typePos);
            if (descIdx < 0 || descIdx >= stringIdsSize) continue;
            int strIdPos = stringIdsOff + descIdx * 4;
            if (strIdPos + 4 > dex.length) continue;
            int strDataOff = readLeInt(dex, strIdPos);
            String desc = readDexString(dex, strDataOff);
            if (desc == null || desc.length() < 4 || desc.length() > 20) continue;
            if (desc.charAt(0) != 'L' || desc.charAt(desc.length() - 1) != ';') continue;
            String body = desc.substring(1, desc.length() - 1);
            if (body.startsWith("android/") || body.startsWith("java/")
                    || body.startsWith("javax/") || body.startsWith("kotlin/")
                    || body.startsWith("androidx/") || body.startsWith("com/google/")) {
                continue;
            }
            if (body.indexOf('/') > 0 && body.indexOf('/') == body.lastIndexOf('/')) {
                out.add(body.replace('/', '.'));
            }
        }
        return out;
    }

    private static int readLeInt(byte[] b, int off) {
        return (b[off] & 0xFF)
                | ((b[off + 1] & 0xFF) << 8)
                | ((b[off + 2] & 0xFF) << 16)
                | ((b[off + 3] & 0xFF) << 24);
    }

    private static String readDexString(byte[] dex, int off) {
        if (off < 0 || off >= dex.length) return null;
        int p = off;
        // 跳过 ULEB128 utf16_size（最多 5 字节）
        for (int k = 0; k < 5 && p < dex.length; k++) {
            int v = dex[p++] & 0xFF;
            if ((v & 0x80) == 0) break;
        }
        int start = p;
        while (p < dex.length && dex[p] != 0) {
            if (p - start > 64) return null;
            p++;
        }
        if (p >= dex.length) return null;
        return new String(dex, start, p - start, StandardCharsets.UTF_8);
    }

    /** 任意线程调用均受 35s 独立子线程硬超时保护。 */
    public Result generate() {
        final Result[] out = new Result[1];
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                out[0] = generateInternal();
            }
        }, "turing-gen-exec");
        worker.setDaemon(true);
        worker.start();
        try {
            worker.join(GENERATE_TIMEOUT_MS);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            return new Result(false, -9999, null, "生成过程被中断");
        }
        if (out[0] == null) {
            return new Result(false, -9999, null, "图灵盾生成超时（35s）");
        }
        return out[0];
    }

    private Result generateInternal() {
        try {
            if (!ensureReady()) {
                return new Result(false, -10001, null, lastInitError);
            }

            String token = null;
            long code = -1;
            boolean tokIsStatic = Modifier.isStatic(tokenMethod.getModifiers());
            for (int attempt = 0; attempt < 3; attempt++) {
                Object eObj = tokenMethod.invoke(tokIsStatic ? null : bridgeInstance);
                if (eObj == null) break;
                Class<?> ec = eObj.getClass();

                String bestV3 = null;
                String bestAny = null;
                Long zeroCode = null;
                Long firstCode = null;
                for (Field f : ec.getDeclaredFields()) {
                    f.setAccessible(true);
                    Class<?> ft = f.getType();
                    if (ft == long.class || ft == int.class) {
                        long v = ((Number) f.get(eObj)).longValue();
                        if (firstCode == null) firstCode = v;
                        if (v == 0L) zeroCode = 0L;
                    } else if (ft == String.class) {
                        String s = (String) f.get(eObj);
                        if (s == null) continue;
                        String trimmed = s.trim();
                        if (trimmed.isEmpty()) continue;
                        if (trimmed.startsWith("v3:")) {
                            if (bestV3 == null || trimmed.length() > bestV3.length()) bestV3 = trimmed;
                        } else if (bestAny == null || trimmed.length() > bestAny.length()) {
                            bestAny = trimmed;
                        }
                    }
                }
                token = bestV3 != null ? bestV3 : bestAny;
                code = (bestV3 != null && zeroCode != null) ? 0L : (firstCode != null ? firstCode : -1L);
                if (code == 0L && isValidToken(token)) break;
                Thread.sleep(2500);
            }

            if (code == 0L && isValidToken(token)) {
                return new Result(true, 0, token.trim(), "ok");
            }
            if (code != 0L) {
                return new Result(false, code, null, "图灵盾返回 errorCode=" + code);
            }
            String safePrefix = token == null ? "null" : token.trim().substring(0, Math.min(3, token.trim().length()));
            int len = token == null ? 0 : token.trim().length();
            return new Result(false, -10002, null, "令牌格式/长度校验未通过（len=" + len + ", prefix=" + safePrefix + "）");
        } catch (Throwable t) {
            Throwable c = t.getCause() != null ? t.getCause() : t;
            return new Result(false, -9998, null, "异常: " + c.getClass().getSimpleName() + " " + String.valueOf(c.getMessage()));
        }
    }

    private static boolean isValidToken(String raw) {
        if (raw == null) return false;
        String t = raw.trim();
        if (t.length() < MIN_TOKEN_LEN || t.length() > MAX_TOKEN_LEN) return false;
        if (!t.startsWith("v3:")) return false;
        for (int i = 0; i < t.length(); i++) {
            char ch = t.charAt(i);
            if (ch < 0x21 || ch > 0x7e) return false;
        }
        return true;
    }
}
