package com.free.llmrouter.tokentool;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Build;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * 在本应用合法的 Android 进程内加载官方 WorkBuddy APK 中的国内完整版图灵盾 SDK（libturingbase.so）
 * 来生成 X-Device-Token。
 *
 * 兼容两代官方 WorkBuddy 安卓桥接架构：
 * - v2.16.0+ 策略单例架构（如 Ha.c 实现 Ha.j：单实例字段 + int b(Context, String[], int) + a()）；
 * - <= v2.15.0 内联插件架构（如 W9.i / N9.i：无参构造 + Context 实例字段 + int c(int, String[]) + a()）。
 *
 * 加固点：
 * 1. 复用同一 PathClassLoader，避免重试时新建第二个命名空间重复加载 libturingbase.so 触发 ART 死锁；
 *    若检测到 WorkBuddy 安装包路径/更新时间变化（覆盖升级），明确提示重启一次本应用。
 * 2. 令牌上限对齐服务端 v2.4.4（65536 字节 = 64 KiB），校验 v3: 前缀与可见 ASCII，返回已 trim 字符串。
 * 3. 纯 ZipFile + 标准 DEX/Dalvik 字节码解析（零 Hidden API 依赖，兼容 Android 14–17），
 *    通过字节码引用精确区分国内完整版（com.tencent.turingfd.sdk.base）与海外精简版（com.turingfd.sdk.pri_mini），
 *    并动态发现图灵 SDK 静态 Context 持有类（兼容 f2 -> g2 等混淆漂移）。
 * 4. 所有调用线程均强制经过独立子线程 35s 硬超时保护，杜绝原生库阻塞卡死后台服务。
 * 5. 绝不打印 token 明文到日志。
 */
public final class TuringBridge {
    public static final int MIN_TOKEN_LEN = 100;
    public static final int MAX_TOKEN_LEN = 65_536;
    private static final long GENERATE_TIMEOUT_MS = 35_000L;
    private static final int MAX_DEX_BYTES = 24 * 1024 * 1024;
    private static final int TURING_CHANNEL = 109144;

    private static final String DOMESTIC_SDK_PREFIX = "Lcom/tencent/turingfd/sdk/base/";
    private static final String OVERSEAS_SDK_PREFIX = "Lcom/turingfd/sdk/pri_mini/";
    private static final String CONTEXT_DESC = "Landroid/content/Context;";
    private static final String STRING_ARRAY_DESC = "[Ljava/lang/String;";
    private static final String STRING_DESC = "Ljava/lang/String;";

    static final int INIT_MODE_LEGACY = 1;            // int init(int channel, String[] urls)
    static final int INIT_MODE_CTX_URLS_CHANNEL = 2;  // int init(Context ctx, String[] urls, int channel)
    static final int INIT_MODE_CTX_CHANNEL_URLS = 3;  // int init(Context ctx, int channel, String[] urls)

    private static final int ACC_INTERFACE = 0x0200;
    private static final int ACC_ABSTRACT = 0x0400;

    private static final int REF_DOMESTIC = 1;
    private static final int REF_OVERSEAS = 2;

    // Dalvik opcode 长度表（单位：16-bit code unit，依据 AOSP Dalvik bytecode 规范）
    private static final byte[] DALVIK_OP_WIDTHS = {
            // 0x00..0x0f
            1, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 1, 1, 1, 1, 1,
            // 0x10..0x1f
            1, 1, 1, 2, 3, 2, 2, 3, 5, 2, 2, 3, 2, 1, 1, 2,
            // 0x20..0x2f
            2, 1, 2, 2, 3, 3, 3, 1, 1, 2, 3, 3, 3, 2, 2, 2,
            // 0x30..0x3f
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1,
            // 0x40..0x4f
            1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
            // 0x50..0x5f
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
            // 0x60..0x6f
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3,
            // 0x70..0x7f
            3, 3, 3, 1, 3, 3, 3, 3, 3, 1, 1, 1, 1, 1, 1, 1,
            // 0x80..0x8f
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            // 0x90..0x9f
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
            // 0xa0..0xaf
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
            // 0xb0..0xbf
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            // 0xc0..0xcf
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            // 0xd0..0xdf
            2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
            // 0xe0..0xef
            2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
            // 0xf0..0xff
            1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 4, 4, 3, 3, 2, 2
    };

    private static TuringBridge instance;

    private final Context appContext;
    private final String wbPackage = "com.tencent.workbuddy.app";
    private ClassLoader bridgeClassLoader;
    private DexScanResult cachedScan;
    private String loadedApkSignature = "";
    private Class<?> bridgeClass;
    private Object bridgeInstance;
    private Method initMethod;
    private Method tokenMethod;
    private int initMode = INIT_MODE_LEGACY;
    private boolean initialized = false;
    private String lastInitError = "";
    private String bridgeInfo = "";
    private String injectedContextInfo = "";
    private final AtomicBoolean inFlight = new AtomicBoolean(false);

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

    static final class BridgeCandidate {
        final String className;
        final String initMethodName;
        final String tokenMethodName;
        final int initMode;

        BridgeCandidate(String className, String initMethodName, String tokenMethodName, int initMode) {
            this.className = className;
            this.initMethodName = initMethodName;
            this.tokenMethodName = tokenMethodName;
            this.initMode = initMode;
        }
    }

    static final class ContextHolder {
        final String className;
        final String fieldName;

        ContextHolder(String className, String fieldName) {
            this.className = className;
            this.fieldName = fieldName;
        }
    }

    static final class DexScanResult {
        final List<BridgeCandidate> v2Bridges = new ArrayList<>();
        final List<BridgeCandidate> v1Bridges = new ArrayList<>();
        final List<ContextHolder> contextHolders = new ArrayList<>();
    }

    private static final class ResolvedBridge {
        final Class<?> bridgeClass;
        final Method initMethod;
        final Method tokenMethod;
        final int initMode;

        ResolvedBridge(Class<?> bridgeClass, Method initMethod, Method tokenMethod, int initMode) {
            this.bridgeClass = bridgeClass;
            this.initMethod = initMethod;
            this.tokenMethod = tokenMethod;
            this.initMode = initMode;
        }
    }

    private synchronized boolean ensureReady() {
        try {
            PackageManager pm = appContext.getPackageManager();
            ApplicationInfo wbAi = pm.getApplicationInfo(wbPackage, 0);
            final List<File> apkFiles = collectApkFiles(wbAi);
            if (apkFiles.isEmpty()) {
                lastInitError = "找不到官方 WorkBuddy 安装包（base.apk）";
                initialized = false;
                return false;
            }

            final String curSig = buildApkSignature(apkFiles);
            // 禁止在同一进程内用第二个 PathClassLoader 重复加载同一个 libturingbase.so（含已初始化态覆盖升级检测）
            if (bridgeClassLoader != null && !curSig.equals(loadedApkSignature)) {
                lastInitError = "检测到官方 WorkBuddy 已更新，请重启一次 Token 助手以重新加载原生库";
                initialized = false;
                return false;
            }
            if (initialized) return true;

            final String dexPath = buildDexPath(apkFiles);
            final String nativeLibPath = buildNativeLibraryPath(wbAi, apkFiles);
            if (nativeLibPath.isEmpty()) {
                lastInitError = "未找到官方 WorkBuddy 原生库目录（请确认安装的是 64 位国内版）";
                return false;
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
                bridgeClassLoader = new dalvik.system.PathClassLoader(dexPath, nativeLibPath, parentCl);
                loadedApkSignature = curSig;
            }
            final ClassLoader ucl = bridgeClassLoader;

            if (bridgeClass == null || initMethod == null || tokenMethod == null) {
                cachedScan = scanApkDex(apkFiles);
                ResolvedBridge resolved = resolveBridge(ucl, cachedScan);
                if (resolved == null) {
                    lastInitError = "未能在官方 WorkBuddy 中定位图灵桥接类（App 版本可能结构变动）";
                    return false;
                }
                bridgeClass = resolved.bridgeClass;
                initMethod = resolved.initMethod;
                tokenMethod = resolved.tokenMethod;
                initMode = resolved.initMode;
                bridgeInstance = null;
                bridgeInfo = bridgeClass.getName() + "#" + initMethod.getName()
                        + "/" + tokenMethod.getName()
                        + "(mode=" + (initMode == INIT_MODE_LEGACY ? "v1" : "v2:" + initMode) + ")";
            }

            // 动态注入国内完整版 turingbase / pri_mini 全局静态 Context（兼容 f2 -> g2 漂移）
            injectedContextInfo = injectStaticContexts(ucl, cachedScan, wrapper);

            if (bridgeInstance == null) {
                bridgeInstance = obtainBridgeInstance(bridgeClass);
            }
            for (Field f : bridgeClass.getDeclaredFields()) {
                if (!Modifier.isStatic(f.getModifiers()) && f.getType() == Context.class) {
                    f.setAccessible(true);
                    f.set(bridgeInstance, wrapper);
                }
            }

            Integer rc = invokeInit(initMethod, bridgeInstance, initMode, wrapper);
            if (rc == null || rc != 0) {
                lastInitError = "国内图灵盾初始化返回非零错误码: " + rc
                        + " [bridge=" + bridgeInfo + ", ctx=" + injectedContextInfo + "]";
                return false;
            }
            Thread.sleep(2000);
            initialized = true;
            lastInitError = "";
            return true;
        } catch (UnsatisfiedLinkError ule) {
            lastInitError = "原生库加载失败（请确认已安装 64 位国内版 WorkBuddy，必要时重启本应用）: " + String.valueOf(ule.getMessage())
                    + " [bridge=" + bridgeInfo + "]";
            initialized = false;
            return false;
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            lastInitError = cause.getClass().getSimpleName() + ": " + String.valueOf(cause.getMessage())
                    + " [bridge=" + bridgeInfo + ", ctx=" + injectedContextInfo + "]";
            initialized = false;
            return false;
        }
    }

    /** 合并 base.apk 与全部 split APKs（去重、判空、判存在）。 */
    static List<File> collectApkFiles(ApplicationInfo wbAi) {
        List<File> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        if (wbAi.sourceDir != null) {
            File f = new File(wbAi.sourceDir);
            if (f.exists() && seen.add(f.getAbsolutePath())) out.add(f);
        }
        if (wbAi.splitSourceDirs != null) {
            for (String s : wbAi.splitSourceDirs) {
                if (s == null) continue;
                File f = new File(s);
                if (f.exists() && seen.add(f.getAbsolutePath())) out.add(f);
            }
        }
        return out;
    }

    static String buildApkSignature(List<File> apkFiles) {
        StringBuilder sb = new StringBuilder();
        for (File f : apkFiles) {
            sb.append(f.getAbsolutePath())
              .append(':')
              .append(f.length())
              .append(':')
              .append(f.lastModified())
              .append(';');
        }
        return sb.toString();
    }

    private static String buildDexPath(List<File> apkFiles) {
        StringBuilder sb = new StringBuilder();
        for (File f : apkFiles) {
            if (sb.length() > 0) sb.append(File.pathSeparator);
            sb.append(f.getAbsolutePath());
        }
        return sb.toString();
    }

    /** 构建兼容 extractNativeLibs=false 的 nativeLibraryPath：优先 nativeLibraryDir，并追加 apk!/lib/<abi>。 */
    private static String buildNativeLibraryPath(ApplicationInfo wbAi, List<File> apkFiles) {
        StringBuilder sb = new StringBuilder();
        if (wbAi.nativeLibraryDir != null && new File(wbAi.nativeLibraryDir).isDirectory()) {
            sb.append(wbAi.nativeLibraryDir);
        }
        String[] abis = (Build.SUPPORTED_ABIS != null && Build.SUPPORTED_ABIS.length > 0)
                ? Build.SUPPORTED_ABIS
                : new String[]{"arm64-v8a"};
        for (File f : apkFiles) {
            String abs = f.getAbsolutePath();
            for (String abi : abis) {
                if (abi == null || abi.isEmpty()) continue;
                if (sb.length() > 0) sb.append(File.pathSeparator);
                sb.append(abs).append("!/lib/").append(abi);
            }
        }
        return sb.toString();
    }

    private static ResolvedBridge resolveBridge(ClassLoader ucl, DexScanResult scan) {
        if (scan != null) {
            for (BridgeCandidate cand : scan.v2Bridges) {
                ResolvedBridge rb = verifyCandidate(ucl, cand);
                if (rb != null) return rb;
            }
            for (BridgeCandidate cand : scan.v1Bridges) {
                ResolvedBridge rb = verifyCandidate(ucl, cand);
                if (rb != null) return rb;
            }
        }
        // 兜底快路径：已知旧版混淆类名
        for (String name : new String[]{"W9.i", "N9.i"}) {
            ResolvedBridge rb = verifyCandidate(ucl, new BridgeCandidate(name, "c", "a", INIT_MODE_LEGACY));
            if (rb != null) return rb;
        }
        return null;
    }

    private static ResolvedBridge verifyCandidate(ClassLoader ucl, BridgeCandidate cand) {
        try {
            Class<?> c = Class.forName(cand.className, false, ucl);
            if (c.isInterface() || Modifier.isAbstract(c.getModifiers())) return null;
            Method initM;
            if (cand.initMode == INIT_MODE_CTX_URLS_CHANNEL) {
                initM = c.getMethod(cand.initMethodName, Context.class, String[].class, int.class);
            } else if (cand.initMode == INIT_MODE_CTX_CHANNEL_URLS) {
                initM = c.getMethod(cand.initMethodName, Context.class, int.class, String[].class);
            } else {
                initM = c.getMethod(cand.initMethodName, int.class, String[].class);
            }
            if (initM.getReturnType() != int.class) return null;

            Method tokM = c.getMethod(cand.tokenMethodName);
            if (tokM.getParameterTypes().length != 0) return null;
            Class<?> rt = tokM.getReturnType();
            if (rt == String.class || rt == void.class || rt.isPrimitive()) return null;
            // 进一步确认返回对象同时包含数值字段与 String 字段，降低误命中率
            boolean hasNum = false;
            boolean hasStr = false;
            for (Field f : rt.getDeclaredFields()) {
                if (Modifier.isStatic(f.getModifiers())) continue;
                if (f.getType() == long.class || f.getType() == int.class) hasNum = true;
                else if (f.getType() == String.class) hasStr = true;
            }
            if (hasNum && hasStr) {
                initM.setAccessible(true);
                tokM.setAccessible(true);
                return new ResolvedBridge(c, initM, tokM, cand.initMode);
            }
        } catch (Throwable ignore) {}
        return null;
    }

    private static Object obtainBridgeInstance(Class<?> cls) throws Exception {
        // 1. 优先支持 Kotlin object / 单例模式（如 v2.16.0 的 Ha.c.a，无公开构造函数）
        for (Field f : cls.getDeclaredFields()) {
            if (Modifier.isStatic(f.getModifiers()) && f.getType() == cls) {
                f.setAccessible(true);
                Object singleton = f.get(null);
                if (singleton != null) return singleton;
            }
        }
        // 2. 兼容旧版普通类无参构造
        Constructor<?> ctor = cls.getDeclaredConstructor();
        ctor.setAccessible(true);
        return ctor.newInstance();
    }

    private static Integer invokeInit(Method initM, Object target, int mode, Context wrapper) throws Exception {
        Object recv = Modifier.isStatic(initM.getModifiers()) ? null : target;
        if (mode == INIT_MODE_CTX_URLS_CHANNEL) {
            return (Integer) initM.invoke(recv, wrapper, new String[0], TURING_CHANNEL);
        }
        if (mode == INIT_MODE_CTX_CHANNEL_URLS) {
            return (Integer) initM.invoke(recv, wrapper, TURING_CHANNEL, new String[0]);
        }
        return (Integer) initM.invoke(recv, TURING_CHANNEL, new String[0]);
    }

    private static String injectStaticContexts(ClassLoader ucl, DexScanResult scan, Context wrapper) {
        Set<String> tried = new HashSet<>();
        StringBuilder injected = new StringBuilder();
        if (scan != null) {
            for (ContextHolder h : scan.contextHolders) {
                String key = h.className + "#" + h.fieldName;
                if (tried.add(key) && tryInjectStaticContext(ucl, h.className, h.fieldName, wrapper)) {
                    if (injected.length() > 0) injected.append(',');
                    injected.append(key);
                }
            }
        }
        // 静态兜底（严格校验静态且类型为 Context，避免混淆移位后误写）
        String[][] fallbacks = {
                {"com.tencent.turingfd.sdk.base.g2", "a"},
                {"com.tencent.turingfd.sdk.base.f2", "a"},
                {"com.turingfd.sdk.pri_mini.c2", "a"}
        };
        for (String[] pair : fallbacks) {
            String key = pair[0] + "#" + pair[1];
            if (tried.add(key) && tryInjectStaticContext(ucl, pair[0], pair[1], wrapper)) {
                if (injected.length() > 0) injected.append(',');
                injected.append(key);
            }
        }
        return injected.toString();
    }

    private static boolean tryInjectStaticContext(ClassLoader ucl, String className, String fieldName, Context wrapper) {
        try {
            Class<?> cls = Class.forName(className, true, ucl);
            Field f = cls.getDeclaredField(fieldName);
            if (Modifier.isStatic(f.getModifiers()) && f.getType() == Context.class) {
                f.setAccessible(true);
                f.set(null, wrapper);
                return true;
            }
        } catch (Throwable ignore) {}
        return false;
    }

    /** 解析单个或多个 APK（base.apk + split APKs）内全部 classes*.dex，一次扫描完成桥接类与静态 Context 持有类发现。 */
    static DexScanResult scanApkDex(File wbApkFile) {
        List<File> single = new ArrayList<>(1);
        single.add(wbApkFile);
        return scanApkDex(single);
    }

    static DexScanResult scanApkDex(List<File> apkFiles) {
        DexScanResult result = new DexScanResult();
        for (File apkFile : apkFiles) {
            ZipFile zf = null;
            try {
                zf = new ZipFile(apkFile);
                Enumeration<? extends ZipEntry> entries = zf.entries();
                while (entries.hasMoreElements()) {
                    ZipEntry entry = entries.nextElement();
                    String ename = entry.getName();
                    if (ename == null || !ename.startsWith("classes") || !ename.endsWith(".dex")) continue;
                    if (entry.getSize() > MAX_DEX_BYTES) continue;
                    byte[] dexBytes = readEntryBytes(zf, entry, MAX_DEX_BYTES);
                    if (dexBytes == null) continue;
                    scanSingleDex(dexBytes, result);
                }
            } catch (Throwable ignore) {
            } finally {
                if (zf != null) {
                    try { zf.close(); } catch (Throwable ignore) {}
                }
            }
        }
        return result;
    }

    private static void scanSingleDex(byte[] dex, DexScanResult out) {
        if (dex.length < 112) return;
        // magic: "dex\n"
        if (dex[0] != 0x64 || dex[1] != 0x65 || dex[2] != 0x78 || dex[3] != 0x0a) return;

        int stringIdsSize = readLeInt(dex, 56);
        int stringIdsOff = readLeInt(dex, 60);
        int typeIdsSize = readLeInt(dex, 64);
        int typeIdsOff = readLeInt(dex, 68);
        int protoIdsSize = readLeInt(dex, 72);
        int protoIdsOff = readLeInt(dex, 76);
        int fieldIdsSize = readLeInt(dex, 80);
        int fieldIdsOff = readLeInt(dex, 84);
        int methodIdsSize = readLeInt(dex, 88);
        int methodIdsOff = readLeInt(dex, 92);
        int classDefsSize = readLeInt(dex, 96);
        int classDefsOff = readLeInt(dex, 100);

        if (stringIdsSize <= 0 || typeIdsSize <= 0 || typeIdsSize > 65535 || classDefsSize <= 0) return;
        if (stringIdsOff < 112 || typeIdsOff < 112 || classDefsOff < 112) return;
        if (!inRange(dex, stringIdsOff, (long) stringIdsSize * 4)) return;
        if (!inRange(dex, typeIdsOff, (long) typeIdsSize * 4)) return;
        if (protoIdsSize > 0 && !inRange(dex, protoIdsOff, (long) protoIdsSize * 12)) return;
        if (fieldIdsSize > 0 && !inRange(dex, fieldIdsOff, (long) fieldIdsSize * 8)) return;
        if (methodIdsSize > 0 && !inRange(dex, methodIdsOff, (long) methodIdsSize * 8)) return;
        if (!inRange(dex, classDefsOff, (long) classDefsSize * 32)) return;

        // 仅预先解析 type 表对应的描述符字符串，控制内存与扫描耗时
        String[] typeDescs = new String[typeIdsSize];
        byte[] typeSdkFlags = new byte[typeIdsSize];
        for (int i = 0; i < typeIdsSize; i++) {
            int descIdx = readLeInt(dex, typeIdsOff + i * 4);
            String desc = readStringById(dex, stringIdsSize, stringIdsOff, descIdx, 256);
            typeDescs[i] = desc;
            if (desc != null) {
                if (desc.startsWith(DOMESTIC_SDK_PREFIX)) typeSdkFlags[i] = REF_DOMESTIC;
                else if (desc.startsWith(OVERSEAS_SDK_PREFIX)) typeSdkFlags[i] = REF_OVERSEAS;
            }
        }

        // 预先分类 proto：0=无关，1=V1 init (I,[String)->I，2=V2 init (Context,[String,I)->I，3=V2 init (Context,I,[String)->I，4=无参返回对象
        byte[] protoKinds = new byte[protoIdsSize];
        for (int i = 0; i < protoIdsSize; i++) {
            int pOff = protoIdsOff + i * 12;
            int retIdx = readLeInt(dex, pOff + 4);
            int paramsOff = readLeInt(dex, pOff + 8);
            if (retIdx < 0 || retIdx >= typeIdsSize) continue;
            String retDesc = typeDescs[retIdx];
            if (retDesc == null) continue;

            if (paramsOff == 0) {
                if (retDesc.length() > 2 && retDesc.charAt(0) == 'L' && !STRING_DESC.equals(retDesc)) {
                    protoKinds[i] = 4;
                }
                continue;
            }
            if (!"I".equals(retDesc)) continue;
            if (!inRange(dex, paramsOff, 4)) continue;
            int paramCount = readLeInt(dex, paramsOff);
            if (paramCount != 2 && paramCount != 3) continue;
            if (!inRange(dex, paramsOff + 4, (long) paramCount * 2)) continue;

            int t0 = readLeU16(dex, paramsOff + 4);
            int t1 = readLeU16(dex, paramsOff + 6);
            if (t0 >= typeIdsSize || t1 >= typeIdsSize) continue;
            String p0 = typeDescs[t0];
            String p1 = typeDescs[t1];
            if (paramCount == 2) {
                if ("I".equals(p0) && STRING_ARRAY_DESC.equals(p1)) {
                    protoKinds[i] = INIT_MODE_LEGACY;
                }
            } else {
                int t2 = readLeU16(dex, paramsOff + 8);
                if (t2 >= typeIdsSize) continue;
                String p2 = typeDescs[t2];
                if (CONTEXT_DESC.equals(p0) && STRING_ARRAY_DESC.equals(p1) && "I".equals(p2)) {
                    protoKinds[i] = INIT_MODE_CTX_URLS_CHANNEL;
                } else if (CONTEXT_DESC.equals(p0) && "I".equals(p1) && STRING_ARRAY_DESC.equals(p2)) {
                    protoKinds[i] = INIT_MODE_CTX_CHANNEL_URLS;
                }
            }
        }

        int[] posRef = new int[1];
        for (int i = 0; i < classDefsSize; i++) {
            int defPos = classDefsOff + i * 32;
            int classIdx = readLeInt(dex, defPos);
            int accessFlags = readLeInt(dex, defPos + 4);
            int classDataOff = readLeInt(dex, defPos + 24);
            if (classIdx < 0 || classIdx >= typeIdsSize || classDataOff <= 0 || classDataOff >= dex.length) continue;

            String clsDesc = typeDescs[classIdx];
            if (clsDesc == null || clsDesc.length() < 4 || clsDesc.charAt(0) != 'L') continue;

            boolean isTuringSdkPkg = (typeSdkFlags[classIdx] != 0);
            boolean isConcreteBridgeCandidate = (accessFlags & (ACC_INTERFACE | ACC_ABSTRACT)) == 0
                    && !isFrameworkClass(clsDesc);
            if (!isTuringSdkPkg && !isConcreteBridgeCandidate) continue;

            posRef[0] = classDataOff;
            int staticFieldsSize = readUleb128(dex, posRef);
            int instanceFieldsSize = readUleb128(dex, posRef);
            int directMethodsSize = readUleb128(dex, posRef);
            int virtualMethodsSize = readUleb128(dex, posRef);
            if (staticFieldsSize < 0 || instanceFieldsSize < 0 || directMethodsSize < 0 || virtualMethodsSize < 0) {
                continue;
            }

            // 1. 静态字段：捕捉图灵 SDK 的 static Context 持有类（如 base.f2 / base.g2 / pri_mini.c2）
            int fIdx = 0;
            for (int sf = 0; sf < staticFieldsSize; sf++) {
                int diff = readUleb128(dex, posRef);
                int fAcc = readUleb128(dex, posRef);
                if (diff < 0 || fAcc < 0 || diff > Integer.MAX_VALUE - fIdx) break;
                fIdx += diff;
                if (isTuringSdkPkg && fIdx >= 0 && fIdx < fieldIdsSize) {
                    int fOff = fieldIdsOff + fIdx * 8;
                    int fTypeIdx = readLeU16(dex, fOff + 2);
                    if (fTypeIdx < typeIdsSize && CONTEXT_DESC.equals(typeDescs[fTypeIdx])) {
                        int fNameIdx = readLeInt(dex, fOff + 4);
                        String fName = readStringById(dex, stringIdsSize, stringIdsOff, fNameIdx, 64);
                        if (fName != null && !fName.isEmpty()) {
                            out.contextHolders.add(new ContextHolder(descriptorToClassName(clsDesc), fName));
                        }
                    }
                }
            }
            if (!isConcreteBridgeCandidate) continue;

            // 跳过实例字段
            for (int inf = 0; inf < instanceFieldsSize; inf++) {
                if (readUleb128(dex, posRef) < 0 || readUleb128(dex, posRef) < 0) break;
            }

            // 2. 扫描 direct + virtual 方法，收集国内版 init 与 token 候选方法
            List<String> v2InitNames = null;
            List<Integer> v2InitModes = null;
            List<String> v1InitNames = null;
            List<String> domesticTokenNames = null;

            for (int pass = 0; pass < 2; pass++) {
                int count = (pass == 0) ? directMethodsSize : virtualMethodsSize;
                int mIdx = 0;
                for (int m = 0; m < count; m++) {
                    int diff = readUleb128(dex, posRef);
                    int mAcc = readUleb128(dex, posRef);
                    int codeOff = readUleb128(dex, posRef);
                    if (diff < 0 || mAcc < 0 || codeOff < 0 || diff > Integer.MAX_VALUE - mIdx) break;
                    mIdx += diff;
                    if (mIdx < 0 || mIdx >= methodIdsSize || codeOff == 0) continue;

                    int mOff = methodIdsOff + mIdx * 8;
                    int protoIdx = readLeU16(dex, mOff + 2);
                    if (protoIdx >= protoIdsSize) continue;
                    byte kind = protoKinds[protoIdx];
                    if (kind == 0) continue;

                    int nameIdx = readLeInt(dex, mOff + 4);
                    String mName = readStringById(dex, stringIdsSize, stringIdsOff, nameIdx, 64);
                    if (mName == null || mName.isEmpty() || mName.charAt(0) == '<') continue;

                    int refMask = scanMethodSdkRefs(
                            dex, codeOff, typeSdkFlags, fieldIdsSize, fieldIdsOff, methodIdsSize, methodIdsOff);
                    if (refMask != REF_DOMESTIC) continue;

                    if (kind == INIT_MODE_CTX_URLS_CHANNEL || kind == INIT_MODE_CTX_CHANNEL_URLS) {
                        if (v2InitNames == null) {
                            v2InitNames = new ArrayList<>();
                            v2InitModes = new ArrayList<>();
                        }
                        v2InitNames.add(mName);
                        v2InitModes.add((int) kind);
                    } else if (kind == INIT_MODE_LEGACY) {
                        if (v1InitNames == null) v1InitNames = new ArrayList<>();
                        v1InitNames.add(mName);
                    } else if (kind == 4) {
                        if (domesticTokenNames == null) domesticTokenNames = new ArrayList<>();
                        domesticTokenNames.add(mName);
                    }
                }
            }

            if (domesticTokenNames != null) {
                String clsName = descriptorToClassName(clsDesc);
                if (v2InitNames != null) {
                    for (int k = 0; k < v2InitNames.size(); k++) {
                        for (String tokName : domesticTokenNames) {
                            out.v2Bridges.add(new BridgeCandidate(clsName, v2InitNames.get(k), tokName, v2InitModes.get(k)));
                        }
                    }
                }
                if (v1InitNames != null) {
                    for (String initName : v1InitNames) {
                        for (String tokName : domesticTokenNames) {
                            out.v1Bridges.add(new BridgeCandidate(clsName, initName, tokName, INIT_MODE_LEGACY));
                        }
                    }
                }
            }
        }
    }

    /** 按标准 Dalvik 指令宽度逐条扫描 code_item，返回该方法引用的图灵 SDK 分支掩码（国内 / 海外）。 */
    private static int scanMethodSdkRefs(
            byte[] dex,
            int codeOff,
            byte[] typeSdkFlags,
            int fieldIdsSize,
            int fieldIdsOff,
            int methodIdsSize,
            int methodIdsOff) {
        if (!inRange(dex, codeOff, 16)) return 0;
        int insnsSize = readLeInt(dex, codeOff + 12);
        if (insnsSize <= 0 || insnsSize > 65536) return 0;
        int insnsBase = codeOff + 16;
        if (!inRange(dex, insnsBase, (long) insnsSize * 2)) return 0;

        int mask = 0;
        int u = 0;
        while (u < insnsSize) {
            int word = readLeU16(dex, insnsBase + u * 2);
            int op = word & 0xFF;

            // 跳过 switch / fill-array-data 伪指令载荷，避免把数据表误当成 opcode
            if (word == 0x0100 && u + 2 <= insnsSize) {
                int size = readLeU16(dex, insnsBase + (u + 1) * 2);
                long next = (long) u + 4L + (long) size * 2L;
                if (next > insnsSize) break;
                u = (int) next;
                continue;
            }
            if (word == 0x0200 && u + 2 <= insnsSize) {
                int size = readLeU16(dex, insnsBase + (u + 1) * 2);
                long next = (long) u + 2L + (long) size * 4L;
                if (next > insnsSize) break;
                u = (int) next;
                continue;
            }
            if (word == 0x0300 && u + 4 <= insnsSize) {
                int elemWidth = readLeU16(dex, insnsBase + (u + 1) * 2);
                int count = readLeInt(dex, insnsBase + (u + 2) * 2);
                if (count < 0 || elemWidth <= 0) break;
                long payloadUnits = ((long) elemWidth * count + 1L) / 2L;
                long next = (long) u + 4L + payloadUnits;
                if (payloadUnits > insnsSize || next > insnsSize) break;
                u = (int) next;
                continue;
            }

            int width = DALVIK_OP_WIDTHS[op] & 0xFF;
            if (width <= 0 || u + width > insnsSize) break;

            int refTypeIdx = -1;
            if (op == 0x1c || op == 0x1f || op == 0x20 || (op >= 0x22 && op <= 0x25)) {
                refTypeIdx = readLeU16(dex, insnsBase + (u + 1) * 2);
            } else if (op >= 0x52 && op <= 0x6d) {
                int fid = readLeU16(dex, insnsBase + (u + 1) * 2);
                if (fid < fieldIdsSize) {
                    refTypeIdx = readLeU16(dex, fieldIdsOff + fid * 8);
                }
            } else if ((op >= 0x6e && op <= 0x72) || (op >= 0x74 && op <= 0x78) || op == 0xfa || op == 0xfb) {
                int mid = readLeU16(dex, insnsBase + (u + 1) * 2);
                if (mid < methodIdsSize) {
                    refTypeIdx = readLeU16(dex, methodIdsOff + mid * 8);
                }
            }

            if (refTypeIdx >= 0 && refTypeIdx < typeSdkFlags.length) {
                mask |= (typeSdkFlags[refTypeIdx] & 0xFF);
                if (mask == (REF_DOMESTIC | REF_OVERSEAS)) {
                    return mask;
                }
            }
            u += width;
        }
        return mask;
    }

    private static boolean isFrameworkClass(String desc) {
        return desc.startsWith("Landroid/")
                || desc.startsWith("Ljava/")
                || desc.startsWith("Ljavax/")
                || desc.startsWith("Lkotlin/")
                || desc.startsWith("Lkotlinx/")
                || desc.startsWith("Landroidx/")
                || desc.startsWith("Lcom/google/")
                || desc.startsWith("Lcom/facebook/");
    }

    private static String descriptorToClassName(String desc) {
        return desc.substring(1, desc.length() - 1).replace('/', '.');
    }

    private static boolean inRange(byte[] buf, int off, long len) {
        return off >= 0 && len >= 0 && (long) off + len <= buf.length;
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

    private static int readLeU16(byte[] b, int off) {
        return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8);
    }

    private static int readLeInt(byte[] b, int off) {
        return (b[off] & 0xFF)
                | ((b[off + 1] & 0xFF) << 8)
                | ((b[off + 2] & 0xFF) << 16)
                | ((b[off + 3] & 0xFF) << 24);
    }

    private static int readUleb128(byte[] b, int[] posRef) {
        int p = posRef[0];
        int result = 0;
        int shift = 0;
        for (int i = 0; i < 5; i++) {
            if (p < 0 || p >= b.length) return -1;
            int v = b[p++] & 0xFF;
            result |= (v & 0x7F) << shift;
            if ((v & 0x80) == 0) {
                posRef[0] = p;
                return result;
            }
            shift += 7;
        }
        return -1;
    }

    private static String readStringById(byte[] dex, int stringIdsSize, int stringIdsOff, int idx, int maxLen) {
        if (idx < 0 || idx >= stringIdsSize) return null;
        int strDataOff = readLeInt(dex, stringIdsOff + idx * 4);
        return readDexString(dex, strDataOff, maxLen);
    }

    private static String readDexString(byte[] dex, int off, int maxLen) {
        if (off < 0 || off >= dex.length) return null;
        int p = off;
        // 跳过 ULEB128 utf16_size（最多 5 字节）
        for (int k = 0; k < 5 && p < dex.length; k++) {
            int v = dex[p++] & 0xFF;
            if ((v & 0x80) == 0) break;
        }
        int start = p;
        while (p < dex.length && dex[p] != 0) {
            if (p - start > maxLen) return null;
            p++;
        }
        if (p >= dex.length) return null;
        return new String(dex, start, p - start, StandardCharsets.UTF_8);
    }

    /** 任意线程调用均受单飞并发保护与 35s 独立子线程硬超时保护。 */
    public Result generate() {
        if (!inFlight.compareAndSet(false, true)) {
            return new Result(false, -9999, null, "上次图灵盾生成仍在执行或已阻塞，请稍候或重启应用");
        }
        final AtomicReference<Result> outRef = new AtomicReference<>();
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    outRef.set(generateInternal());
                } finally {
                    inFlight.set(false);
                }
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
        Result res = outRef.get();
        if (res == null) {
            return new Result(false, -9999, null, "图灵盾生成超时（35s）");
        }
        return res;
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
                    if (Modifier.isStatic(f.getModifiers())) continue;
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
            return new Result(false, -10002, null, "令牌格式/长度校验未通过（len=" + len + ", prefix=" + safePrefix + ", bridge=" + bridgeInfo + "）");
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
