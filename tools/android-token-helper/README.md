# WorkBuddy Token 助手（安卓免 Root）

[English](#english) | [简体中文](#workbuddy-token-助手安卓免-root)

> 本目录代码采用 **MIT License** 开源，欢迎其他项目参考、移植或二次开发（保留版权与许可证声明即可）。
> 仓库仅包含本工具的源码与离线构建脚本，**不包含**任何腾讯 / WorkBuddy 官方闭源 APK、`.so` 二进制或签名私钥。

## 这是什么

一个体积极小（约 65 KB）、**无需 Root** 的安卓工具 App（包名 `com.free.llmrouter.tokentool`）。
它在**本机自己的安卓应用进程内**加载手机已安装的官方 WorkBuddy App 中的**国内完整版图灵盾库（`libturingbase.so`）**，生成与桌面端官方 SDK 同类的完整 `v3:` 风控令牌（通常约 1100–1600 字符），并通过 HTTP `PUT /admin/device-token` 推送给 `free-llm-router` 网关（支持同时或分别推给本机 chroot、电脑局域网 IP、公网服务器）。

## 常见问题（必须先了解）

1. **手机上必须安装官方 WorkBuddy 吗？——必须安装，但不用打开、也不用登录！**
   - 本工具自身不包含、也不分发图灵盾闭源 `.so`，而是在运行时通过 `PathClassLoader` 加载手机里的官方 WorkBuddy `base.apk` 和它的 `nativeLibraryDir`。
   - 因此手机上**必须安装官方 WorkBuddy 且不能卸载**。但官方 WorkBuddy App **无需打开，也不需要你在官方 App 里登录任何账号**——因为设备令牌只与设备指纹绑定，不依赖登录态。
   - **Token 助手本身也无需登录任何账号。**
2. **后台保活怎么做、稳不稳？**
   - 采用 4 重保活机制：`ForegroundService`（前台常驻通知）+ `Handler` 周期调度（默认 180 秒）+ `AlarmManager`（`setExactAndAllowWhileIdle` + `PendingIntent.getForegroundService` 跨深度休眠兜底唤醒）+ `BootReceiver`（开机自启）。
   - **国产 ROM（小米 / Redmi / vivo / iQOO / OPPO / 一加 / 华为 / 荣耀 / 三星）必须手动设置两项**（App 内已提供直达按钮）：
     1. 点击 **「检查并申请忽略电池优化」** 允许后台运行；
     2. 点击 **「打开系统自启动设置」** 在系统列表中允许本工具自启动，并在最近任务（多任务卡片）界面下拉或点锁图标**锁定 Token 助手**。
   - **切勿手动「强行停止」本 App**：Android 系统机制下，用户手动强行停止（或部分系统的「一键清理并禁止唤醒」）会让闹钟与开机广播失效，直到下一次手动点开 App。
   - **Doze 合并窗口说明**：未忽略电池优化或系统深度休眠时，闹钟可能被合并到约 9 分钟一次；本工具推送 TTL 为 900 秒（15 分钟），默认间隔 180 秒，在正常保活下余量充足。若网关超过 15 分钟没收到新令牌，网关面板会显示「已陈旧」黄色提醒。

## 给开源同行的技术参考（逆向与工程要点）

官方 WorkBuddy 安卓端（以 2.15.0 为例）内置了两套图灵盾 SDK，**极易搞混**（我们也曾踩坑）：

| 分支 | 原生库 | Java 包前缀 | 官方桥接方法（`W9.i` 等） | 令牌长度 | 用途 |
|---|---|---|---|---|---|
| **DOMESTIC（国内）** | `libturingbase.so` | `com.tencent.turingfd.sdk.base.*` | 初始化 `c(int, String[])`、取令牌 `a()`（**实例方法**） | 约 1100–1600 字符 | **国内版（`workbuddy.cn`）** 用这个 |
| OVERSEAS（海外） | `libturingpri_mini.so` | `com.turingfd.sdk.pri_mini.*` | 初始化 `d(int, String[])`、取令牌 `b()` | 约 635 字符 | 海外版专用，不宜给国内版用 |

其它工程要点：
- **为什么不能用 `app_process` 裸进程运行？** 未向 ActivityManagerService 注册 `ApplicationThread` 的裸 Java 进程，在调用 `Settings.Secure` / 包管理接口时会被 AMS 拒绝（`calling package android does not match caller's uid`，图灵盾错误码 `-10015`）。因此必须做成**正常安装的 APK**，在合法的 `Activity` / `Service` 进程内运行。
- **如何隔离存储目录避免污染官方 App**：用 `ContextWrapper` 包装本应用的 `ApplicationContext`，重写 `getFilesDir()` / `getCacheDir()` / `getDir()` / `getDatabasePath()` 指向本应用 `files/turing_runtime/` 子目录，同时把 `com.tencent.turingfd.sdk.base.f2.a`（SDK 全局 Context 静态字段）也指向该 wrapper。
- **类加载器与 JNI 一致性**：构造 `dalvik.system.PathClassLoader(wbApkPath, nativeLibDir, parentClassLoader)` 赋给 wrapper 的 `getClassLoader()`，并通过该加载器加载 `W9.i`（不同版本混淆名不同，支持常见名列表 + `dexElements` 结构特征兜底扫描），保证 JNI `FindClass("com/tencent/turingfd/sdk/base/TNative$aa")` 落在同一个 ClassLoader 上。
- **版本兼容提示**：混淆类名（如 `W9.i`）随官方 WorkBuddy 版本可能变动；如果官方改版导致找不到桥接类，App 会在界面「最近一次生成详情」中提示「未能在官方 WorkBuddy 中定位图灵桥接类」，此时按上表的签名特征更新候选列表即可。
- **安全边界**：
  - 网关地址与 `API_KEY` 只能由用户在界面手动输入保存，外部 Intent 传入的 `gateway` / `key` 参数一律忽略（防止恶意 App 把令牌劫持到陌生服务器）。
  - 所有 `PendingIntent` 均带 `FLAG_IMMUTABLE`，非入口组件（`TokenService`、`BootReceiver`）均 `exported="false"`，`allowBackup="false"`。
  - 令牌正文绝不写日志、绝不写 `SharedPreferences`（仅持久化长度与前 3 位 `v3:` 前缀摘要供界面展示）。

## 离线构建（无 Gradle / 无 GitHub Actions）

环境要求：Python 3.10+、JDK 11+（或 Android Studio JBR）、Android SDK `build-tools`（含 `aapt2`、`d8`、`zipalign`、`apksigner`）与 `platforms/android-36/android.jar`。

```bash
cd tools/android-token-helper/scripts
python build-apk.py
```

- 默认 keystore 放在 `~/.keystores/flr-token-helper.jks`（**不在仓库内**，首次运行自动生成），可通过环境变量 `FLR_KEYSTORE_DIR`、`FLR_KEYSTORE_PASS` 覆盖。
- 版本号直接从 `src/AndroidManifest.xml` 读取。
- 产物输出到仓库根目录 `release-local/android-helper/`（已被 `.gitignore` 忽略），构建脚本末尾会自动执行 `aapt2 dump badging`、`apksigner verify -v --print-certs` 和 `zipalign -c` 三道门禁。

---

## English

The Token Helper (package `com.free.llmrouter.tokentool`) is a tiny (~65 KB) root-free Android app released under the **MIT License**. It is 100% open source and can be freely studied or adapted by other projects.

- **Official WorkBuddy APK required on the phone**: The helper loads `libturingbase.so` (the domestic full-featured Turing SDK inside the official WorkBuddy Android app) at runtime via `PathClassLoader` inside its own normal Android process. Official WorkBuddy must remain installed on the phone, **but does not need to be opened or logged into**. The Token Helper itself never requires any login.
- **Domestic vs Overseas SDK**: Domestic (`workbuddy.cn`) tokens come from `libturingbase.so` via the bridge methods `c(int, String[])` (init) and `a()` (instance method). Do not confuse them with `d` / `b` (`pri_mini`, overseas-only, ~635 chars).
- **Background keep-alive**: Foreground service + `Handler` loop + `AlarmManager` (`getForegroundService`, `setExactAndAllowWhileIdle`) + `BootReceiver`. On Chinese OEM ROMs (MIUI/OriginOS/ColorOS/HarmonyOS), users must still manually allow battery-optimization exemption and autostart, and avoid force-stopping the app.
- **Build**: Run `python build-apk.py` (offline `aapt2` -> `javac` -> `d8` -> `zipalign` -> `apksigner` pipeline with built-in verification gates). Keystore is kept outside the repository in `~/.keystores`.
