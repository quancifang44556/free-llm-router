package com.free.llmrouter.tokentool;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Looper;

import java.io.File;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Map;

/**
 * 在本应用合法的 Android 进程内加载官方 WorkBuddy APK 中的国内完整版图灵盾 SDK（libturingbase.so）
 * 来生成 X-Device-Token（官方国内 DOMESTIC 分支桥接方法：初始化 c(int, String[])，取令牌 a()）。
 * 注：官方 App 中的 pri_mini（libturingpri_mini.so，桥接 d/b，约 635 字节）用于海外 OVERSEAS 分支，
 * 国内风控对齐桌面端原生完整令牌（libturingbase.so，约 1100–1600 字节）。
 *
 * 关键约束：
 * 1. 不使用 root、不修改 WorkBuddy 数据目录；Context 的 getFilesDir/getCacheDir 指向本应用私有目录。
 * 2. 进程必须作为真实注册的 Android 应用（由 MainActivity/TokenService 启动），AMS 才能正常响应
 *    Settings.Secure 等 Binder 调用。
 * 3. 类加载器 PathClassLoader 同时包含 WorkBuddy base.apk 和其 nativeLibraryDir，确保 JNI_OnLoad
 *    查找 TNative$aa 与后续调用使用同一个 ClassLoader。
 * 4. 绝不打印 token 明文到日志；仅返回长度与前缀（v3:）。
 */
public final class TuringBridge {
    private static TuringBridge instance;

    private final Context appContext;
    private final String wbPackage = "com.tencent.workbuddy.app";
    private ClassLoader bridgeClassLoader;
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
        public final String token; // 只在内存中短暂持有并用于推送，绝不写日志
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

            // 本应用私有存储目录，供图灵盾写缓存文件使用
            final File rootDir = new File(appContext.getFilesDir(), "turing_runtime");
            final File filesDir = new File(rootDir, "files");
            final File cacheDir = new File(rootDir, "cache");
            filesDir.mkdirs();
            cacheDir.mkdirs();

            // 使用本应用真实注册的 ApplicationContext 作为系统调用底座：
            // - getContentResolver() 拥有合法的 AMS ProcessRecord（Settings.Secure 查询正常通过）
            // - getPackageName() 返回本应用包名（与进程 UID 100% 匹配，不会触发 callingPackage UID 校验异常）
            // - getClassLoader() 返回包含 WorkBuddy base.apk 的 ucl（供 SDK 内部加载类/资源）
            Context base = appContext;
            android.content.ContextWrapper wrapper = new android.content.ContextWrapper(base) {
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
                    // 返回本应用的 ApplicationInfo（避免 SDK 读取 WorkBuddy 的 dataDir 导致写权限异常）
                    return base.getApplicationInfo();
                }
            };

            // 统一父加载器：让 JNI 层 FindClass 与本应用反射加载解析到同一个 ucl
            ClassLoader parentCl = getClass().getClassLoader().getParent();
            dalvik.system.PathClassLoader ucl = new dalvik.system.PathClassLoader(
                    wbApkFile.getAbsolutePath(), nativeLibDir, parentCl);
            bridgeClassLoader = ucl;

            // 定位插件桥类：优先常见混淆名（W9.i / N9.i），否则扫描含 (I[String)I 国内初始化方法 c 且无参实例方法 a 的类
            bridgeClass = findBridgeClass(ucl);
            if (bridgeClass == null) {
                lastInitError = "未能在官方 WorkBuddy 中定位图灵桥接类（App 版本可能结构变动）";
                return false;
            }

            // 初始化国内完整版 turingbase 全局 Context（f2.a）指向 wrapper（避免 package android 无 filesDir）
            try {
                Class<?> f2Cls = Class.forName("com.tencent.turingfd.sdk.base.f2", true, ucl);
                Field fa = f2Cls.getField("a");
                fa.setAccessible(true);
                fa.set(null, wrapper);
            } catch (Throwable ignore) {}
            // 同时兼容旧版 pri_mini Context 注入
            try {
                Class<?> c2Cls = Class.forName("com.turingfd.sdk.pri_mini.c2", true, ucl);
                Field fa = c2Cls.getField("a");
                fa.set(null, wrapper);
            } catch (Throwable ignore) {}

            bridgeInstance = bridgeClass.getDeclaredConstructor().newInstance();
            for (Field f : bridgeClass.getDeclaredFields()) {
                if (f.getType() == Context.class) {
                    f.setAccessible(true);
                    f.set(bridgeInstance, wrapper);
                }
            }

            // 国内版（DOMESTIC）官方桥接方法：c(int channel, String[] hostUrls) 初始化完整版 libturingbase.so，a() 取 X-Device-Token
            // 注意：d() / b() 在官方 WorkBuddy 中是海外版（pri_mini，约 635 字节）专用，国内版必须走 c() / a()！
            initMethod = bridgeClass.getMethod("c", int.class, String[].class);
            tokenMethod = bridgeClass.getMethod("a");

            // 官方国内 channel = 109144；hostUrls 传空数组由官方完整版 SDK 使用内置国内默认域名（官方 c() 原生支持空数组）
            Integer rc = (Integer) initMethod.invoke(bridgeInstance, 109144, new String[0]);
            if (rc == null || rc != 0) {
                lastInitError = "国内图灵盾初始化返回非零错误码: " + rc;
                return false;
            }
            Thread.sleep(2000);
            initialized = true;
            lastInitError = "";
            return true;
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            lastInitError = cause.getClass().getSimpleName() + ": " + String.valueOf(cause.getMessage());
            initialized = false;
            return false;
        }
    }

    private Class<?> findBridgeClass(ClassLoader ucl) {
        for (String name : new String[]{"W9.i", "N9.i", "LN9.i"}) {
            try {
                Class<?> c = Class.forName(name, false, ucl);
                c.getMethod("c", int.class, String[].class);
                c.getMethod("a");
                return c;
            } catch (Throwable ignore) {}
        }
        // 通用兜底扫描：具有 c(int, String[]) 返回 int、无参 a() 返回含 (long/int, String) 字段的国内完整版桥接类
        try {
            Field plf = Class.forName("dalvik.system.BaseDexClassLoader").getDeclaredField("pathList");
            plf.setAccessible(true);
            Object pathList = plf.get(ucl);
            Field def = pathList.getClass().getDeclaredField("dexElements");
            def.setAccessible(true);
            Object[] elements = (Object[]) def.get(pathList);
            if (elements != null) {
                for (Object el : elements) {
                    if (el == null) continue;
                    Field dfField = el.getClass().getDeclaredField("dexFile");
                    dfField.setAccessible(true);
                    dalvik.system.DexFile df = (dalvik.system.DexFile) dfField.get(el);
                    if (df == null) continue;
                    java.util.Enumeration<String> names = df.entries();
                    while (names.hasMoreElements()) {
                        String n = names.nextElement();
                        if (n == null || n.length() > 24 || n.startsWith("android.") || n.startsWith("java.")) continue;
                        try {
                            Class<?> c = Class.forName(n, false, ucl);
                            if (c.getMethod("c", int.class, String[].class).getReturnType() != int.class) continue;
                            Method m = c.getMethod("a");
                            if (m.getParameterTypes().length == 0 && !java.lang.reflect.Modifier.isStatic(m.getModifiers()) && m.getReturnType() != String.class && m.getReturnType() != void.class) {
                                return c;
                            }
                        } catch (Throwable ignore) {}
                    }
                }
            }
        } catch (Throwable ignore) {}
        return null;
    }

    /** 必须在非主线程调用。 */
    public Result generate() {
        try {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                // 切到子线程执行，避免图灵盾主线程保护（-10008 / -10004）
                final Result[] out = new Result[1];
                Thread t = new Thread(new Runnable() {
                    @Override public void run() { out[0] = generate(); }
                });
                t.start();
                t.join(35000);
                return out[0] != null ? out[0] : new Result(false, -9999, null, "生成超时（35s）");
            }

            if (!ensureReady()) {
                return new Result(false, -10001, null, lastInitError);
            }

            // tokenMethod（LW9.i.a）在官方代码中就是实例方法（非静态），此处使用 invoke(bridgeInstance)
            String token = null;
            long code = -1;
            for (int attempt = 0; attempt < 3; attempt++) {
                Object eObj = tokenMethod.invoke(bridgeInstance);
                if (eObj == null) break;
                Class<?> ec = eObj.getClass();
                code = -1;
                token = null;
                for (Field f : ec.getDeclaredFields()) {
                    f.setAccessible(true);
                    if (f.getType() == long.class || f.getType() == int.class) {
                        code = ((Number) f.get(eObj)).longValue();
                    } else if (f.getType() == String.class) {
                        token = (String) f.get(eObj);
                    }
                }
                if (code == 0 && isValidToken(token)) break;
                Thread.sleep(2500);
            }

            if (code == 0 && isValidToken(token)) {
                return new Result(true, 0, token, "ok");
            }
            return new Result(false, code, null, "图灵盾返回 errorCode=" + code);
        } catch (Throwable t) {
            Throwable c = t.getCause() != null ? t.getCause() : t;
            return new Result(false, -9998, null, "异常: " + c.getClass().getSimpleName() + " " + String.valueOf(c.getMessage()));
        }
    }

    private static boolean isValidToken(String t) {
        if (t == null) return false;
        t = t.trim();
        if (t.length() == 0 || t.length() > 4096) return false;
        for (int i = 0; i < t.length(); i++) {
            char ch = t.charAt(i);
            if (ch < 0x21 || ch > 0x7e) return false;
        }
        return true;
    }
}
