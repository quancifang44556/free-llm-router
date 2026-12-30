# WorkBuddy 设备令牌守护模块（Root 模块版）

> 作者：酷安 **@Enki_Ng**  
> 开源协议：[MIT License](https://opensource.org/licenses/MIT) · 欢迎自由参考、修改与二次开发（保留版权声明即可）。  
> 适用项目：`free-llm-router` 网关（国内版 Buddy `X-Device-Token` 供给）  
> 语言：**简体中文** | [English](#english)

---

## 一、这是什么？

「WorkBuddy 设备令牌守护模块」是一个 **Android Root 省电守护模块**，用于在手机上持续生成国内版 WorkBuddy 所需的图灵盾设备令牌（`X-Device-Token`，形如 `v3:xxxxx...`），并通过 HTTP `PUT` 定期推送给 `free-llm-router` 网关。

### 运行架构（重要，诚实透明）

为什么不用「无 APK 裸 `app_process`」？我们实测了 Android 17（API 37）系统源码：AMS（`ActivityManagerService`）在查询 `settings` 内容提供器时强制要求调用方的 `IApplicationThread` 非空且已在系统 Zygote 注册的 `ProcessRecord` 中（裸 `app_process` 进程尝试 `attachApplication` 会直接被系统 `SIGKILL`）。因此本模块采用业界最稳、最省电且**绝不注入系统进程**的方案：

- **模块内嵌一个约 21 KB、无桌面图标、零界面的隐藏工作组件**（独立包名 `com.free.llmrouter.wkroot`，与你的「Token 助手」`com.free.llmrouter.tokentool` 完全分开、互不影响）：刷入模块时自动安装，卸载模块时自动卸载。
- **Root 自动放行电池白名单（免手动设置）**：模块自动通过 `cmd deviceidle whitelist` 与 `appops` 把这个独立工作组件加入系统 Doze 电池白名单，并配合 Root 守护唤醒，**不需要你去系统设置里手动点电池优化**。
- **按需唤醒、用完自杀（最省电核心）**：平时手机上只有一个极小的 root shell 循环用 `sleep` 休眠（0% CPU，几 MB 内存，无任何 Java 进程常驻）；每 180 秒到点时 Root 用 `am startservice` 特权唤醒工作组件刷票，生成并推送完成后**工作组件立即 `killProcess` 自杀退出释放全部内存**，平时回到零 Java 工作进程占用。

---

## 二、支持环境

| Root 方案 | WebUI 支持 | 后台守护支持 | 推荐操作方式 |
|---|---|---|---|
| **KernelSU** | 支持（内置 WebView WebUI） | 支持 | 模块页点击「WebUI」按钮 |
| **KernelSU Next** | 支持（内置 WebView WebUI） | 支持 | 模块页点击「WebUI」按钮 |
| **SukiSU Ultra** | 支持（内置 WebView WebUI） | 支持 | 模块页点击「WebUI」按钮 |
| **Magisk** | 无内置 KSU WebUI 桥（可用 MT 管理器编辑配置或终端执行 `ctl.sh`） | 支持（`ctl.sh` / `action.sh`） | Magisk 模块页「操作」按钮触发 `action.sh`，或 `su -c` 执行 `ctl.sh` |
| **APatch** | 同 Magisk | 支持（`ctl.sh` / `action.sh`） | 终端执行 `su -c .../ctl.sh ...` |

> WebUI 通过 KernelSU 提供的 `window.ksu.exec(...)` 桥与 `/data/adb/modules/flr_wb_token/bin/ctl.sh` 通信。若直接在普通浏览器中打开 `webroot/index.html`，页面会显示「请在 KernelSU / KSU 管理器中打开本 WebUI」横幅，并提供**离线预览模式**与**一键复制手动命令**功能。

---

## 三、最关键的问题：只需要手机下载安装官方 WorkBuddy 吗？需要启动或登录吗？

> **一句话结论：只需要在手机上下载并正常安装官方 WorkBuddy（包名 `com.tencent.workbuddy.app`）即可。**
> **不需要打开官方 WorkBuddy！不需要启动它！不需要在官方 App 里登录任何账号！本守护模块与 Token 助手本身也全部无需登录！**

### 详细解释

1. **为什么不需要登录？**
   - 设备令牌 `v3:...` 是官方 WorkBuddy 安装包内置的**国内图灵盾原生库（`libturingbase.so`）**基于**设备级硬件/系统指纹**计算出的签名，**与任何账号的登录态（OAuth Token）完全无关**。
   - 模块只是在本地加载官方 APK 中的这个原生库来生成签名，既不读取也不修改官方 WorkBuddy 的私有数据目录（`/data/data/com.tencent.workbuddy.app`）。

2. **唯一的硬性前提：官方包必须「正常安装且未冻结/停用」**
   - **不可卸载**官方 WorkBuddy。
   - **不要冻结（停用）官方包**！请勿使用「冰箱 IceBox」「小黑屋」「雹 Hail」或系统设置里的「停用」功能冻结 `com.tencent.workbuddy.app`。一旦包被冻结/停用，Android 的 `PackageManager` 查询到的 `ApplicationInfo` 可能无法提供有效的 `sourceDir`（`base.apk` 路径），导致原生库无法加载、生成令牌失败。
   - 官方 WorkBuddy 保持后台未运行（划掉卡片）完全不影响使用，模块用不到它的进程。

3. **重要：已被 `12153` 吊销的网关账号仍需扫码重登一次**
   - 推送设备令牌的作用是**防止后续对话因缺少 `X-Device-Token` 而再次触发 `12153: refresh token revoked`**。
   - 如果你的国内版账号在网关面板里**之前已经因为 `12153` 报错而 `refreshToken` 失效**，请先让本模块成功推送一次有效令牌，然后到 `free-llm-router` 的 Web 管理面板对该账号**微信扫码重新登录一次**，恢复账号凭据。

---

## 四、快速上手

### 1. KernelSU / KernelSU Next / SukiSU Ultra

1. 在模块管理页面刷入本模块 zip 并重启手机（或按管理器提示启用模块）。
2. 确认手机已正常安装官方 WorkBuddy（无需打开）。
3. 在模块列表中找到「WorkBuddy 设备令牌守护」，点击 **WebUI** 按钮。
4. 填写三项核心配置并保存：
   - **网关地址**（三种典型填法）：
     - 本机 chroot / proot 内运行的网关：`http://127.0.0.1:11451`
     - 局域网内电脑上的网关：`http://192.168.x.x:11451`（改为电脑真实局域网 IP，手机与电脑需同一局域网且放行防火墙端口）
     - 公网服务器上的网关：`https://your-domain.com`（推荐 HTTPS）
   - **网关 API_KEY**：填写网关 `.env` 文件中的 **`API_KEY` 主密钥**（不是管理面板里创建的子密钥 `sk-...`！`/admin/*` 接口只接受主密钥）。已保存后输入框默认留空显示「已保存（留空则不修改）」，不会回填明文。
   - **刷新间隔**：默认 `180` 秒（合法范围 `60–1800` 秒）。
5. 开启「开机自启与后台持续守护」，点击 **保存配置**，再点击 **启动守护**（或直接点 **立即生成并推送一次** 测试连通性）。

### 2. Magisk / APatch

纯后台守护功能完全一致。你可以：
- 在 Magisk / APatch 模块列表点击本模块的「操作（Action）」按钮执行 `action.sh`（默认触发一次立即生成并推送或重启守护，具体以脚本内定义为准）；
- 使用 MT 管理器编辑配置目录下的配置文件；
- 或在任意终端（MT 终端、Termux 执行 `su`、电脑执行 `adb shell`）直接调用 `ctl.sh`（见第七节）。

---

## 五、传入服务端接口规范（供其它项目参考）

本节完整公开 `free-llm-router` 接收设备令牌的 HTTP 契约。任何第三方项目（其他 Root 模块、iOS/安卓脚本、自动化工具等）只要拿到合法的 `v3:` 令牌，都可以按此规范推送给网关。

### 1. 接口与鉴权

- **全局内存推送接口（最常用，作用于整个国内版池的默认令牌）**：
  ```http
  PUT {网关地址}/admin/device-token
  ```
- **按号推送接口（可选，只作用于指定 `uid` 的账号）**：
  ```http
  PUT {网关地址}/admin/accounts/{uid}/device-token
  ```
  > `{uid}` 需进行 URL 编码（`encodeURIComponent`）。`uid` 长度限制 `1–128` 字符。

- **请求头**：
  ```http
  Authorization: Bearer <网关的 API_KEY>
  Content-Type: application/json
  ```
  - `<网关的 API_KEY>` 即网关环境变量（`.env`）里的 **`API_KEY` 主密钥**。
  - 管理接口（`/admin/*`）**只认主密钥**，面板的子密钥调用会返回 `401` / `403`。

### 2. JSON 请求体（Body）

```json
{
  "token": "v3:xxxxx...",
  "ttl_seconds": 900
}
```

字段说明：
- `token`（string，必填）：非空令牌字符串。去除首尾空白后长度必须为 **1–65536** 字符（64 KiB），且只允许可见 ASCII（`0x21`–`0x7E`），严禁包含换行、空格或控制字符（防 HTTP 头注入）。
- `ttl_seconds`（number，可选）：内存令牌有效秒数。合法范围 **`0`–`86400`**（24 小时上限），`0` 或省略表示不设硬过期（但仍建议设置略大于刷新周期的 TTL，如刷新 180 秒对应 `ttl_seconds: 900`，防止推送方彻底离线后网关长期使用陈旧令牌）。

### 3. 响应格式

**成功响应（HTTP 200）**：

```json
{
  "ok": true,
  "status": {
    "ready": true,
    "mode": "push",
    "source": "push",
    "tokenPrefix": "v3:",
    "tokenLen": 1234,
    "stale": false,
    "updatedAt": 1798393000000,
    "expiresAt": 1798393900000
  }
}
```

安全设计说明：
- 响应里**绝不会回显完整 token 明文**，只包含脱敏前缀 `tokenPrefix`（最多前 3 个字符，如 `v3:`）与令牌长度 `tokenLen`。
- 通过 `PUT` 推送的令牌**只驻留在网关进程内存中，永不落盘**。网关进程重启后内存推送丢失，需由推送端重新推送（守护模块的周期任务会自动恢复）。
- 你也可以用 `GET {网关地址}/admin/device-token`（同样需 `Bearer` 主密钥）查询当前脱敏状态；用 `DELETE {网关地址}/admin/device-token` 清除全局内存推送。

**常见失败响应**：
- `400 Bad Request`：`{"error":{"message":"..."}}` —— JSON 格式错误、token 为空/超长/含非法字符或 `ttl_seconds` 越界。
- `401 / 403`：缺少 `Authorization: Bearer` 头、密钥错误或误用了子密钥。
- `413 Payload Too Large`：请求体超过 128 KiB 上限。

### 4. 代码示例

#### (1) `curl` 命令行示例

```bash
# 全局推送
curl -X PUT "http://127.0.0.1:11451/admin/device-token" \
  -H "Authorization: Bearer YOUR_MASTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"token":"v3:YOUR_TOKEN_HERE","ttl_seconds":900}'

# 按号推送（uid 需 URL 编码）
curl -X PUT "http://127.0.0.1:11451/admin/accounts/12345678/device-token" \
  -H "Authorization: Bearer YOUR_MASTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"token":"v3:YOUR_TOKEN_HERE","ttl_seconds":900}'

# 查询当前脱敏状态
curl -s "http://127.0.0.1:11451/admin/device-token" \
  -H "Authorization: Bearer YOUR_MASTER_API_KEY"
```

#### (2) Node.js 示例（Node 18+ 原生 `fetch`，零第三方依赖）

```js
/**
 * 推送 WorkBuddy 设备令牌到 free-llm-router 网关
 * @param {string} gatewayUrl 网关基础地址，如 http://127.0.0.1:11451
 * @param {string} apiKey     网关 .env 中的 API_KEY 主密钥
 * @param {string} token      v3: 开头的完整设备令牌
 * @param {number} ttlSeconds 有效秒数（0..86400）
 * @param {string} [uid]      可选：指定账号 uid 则走按号推送
 */
async function pushDeviceToken(gatewayUrl, apiKey, token, ttlSeconds = 900, uid = undefined) {
  const base = gatewayUrl.replace(/\/+$/, '');
  const path = uid
    ? `/admin/accounts/${encodeURIComponent(String(uid).trim())}/device-token`
    : '/admin/device-token';

  const res = await fetch(base + path, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token, ttl_seconds: ttlSeconds }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`推送失败 HTTP ${res.status}: ${data?.error?.message || '未知错误'}`);
  }
  // 注意：data.status 只包含 tokenPrefix 和 tokenLen，不包含完整 token
  return data.status;
}

// 使用示例：
// pushDeviceToken('http://127.0.0.1:11451', process.env.API_KEY, token, 900)
//   .then(s => console.log('推送成功:', s.mode, s.tokenPrefix, s.tokenLen))
//   .catch(err => console.error(err.message));
```

#### (3) Java 示例（Android / JVM 标准 `HttpURLConnection`，零第三方依赖）

```java
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

public final class DeviceTokenClient {
    private DeviceTokenClient() {}

    /**
     * 推送设备令牌到 free-llm-router。注意：切勿在日志中打印 token 明文。
     */
    public static String push(String gatewayUrl, String apiKey, String token, int ttlSeconds, String uid)
            throws Exception {
        String base = gatewayUrl.trim().replaceAll("/+$", "");
        String path = "/admin/device-token";
        if (uid != null && !uid.trim().isEmpty()) {
            path = "/admin/accounts/" + URLEncoder.encode(uid.trim(), "UTF-8") + "/device-token";
        }

        URL url = new URL(base + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setRequestMethod("PUT");
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(15_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            String safeToken = token.replace("\\", "\\\\").replace("\"", "\\\"");
            byte[] body = ("{\"token\":\"" + safeToken + "\",\"ttl_seconds\":" + ttlSeconds + "}")
                    .getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }

            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IllegalStateException("推送失败 HTTP " + code);
            }
            return "推送成功（HTTP " + code + "）";
        } finally {
            conn.disconnect();
        }
    }
}
```

### 5. 网关 5 层令牌优先级（必读！避免推送了却不生效）

`free-llm-router` 在构造发往国内版 Buddy 的请求头 `X-Device-Token` 时，严格按以下 **从高到低** 的 5 层优先级取第一个有效令牌：

| 优先级 | 来源 | 说明 |
|---|---|---|
| **第 1 层（最高）** | **按号内存推送** | `PUT /admin/accounts/{uid}/device-token` 写入的指定账号令牌 |
| **第 2 层** | **`DEVICE_TOKEN_FILE` 文件热读** | Node 运行时配置了 `DEVICE_TOKEN_FILE` 环境变量指向的令牌文件（支持单文件或按号目录，例如 wine 定时刷票文件） |
| **第 3 层** | **全局内存推送** | `PUT /admin/device-token`（本模块与 APK 助手默认调用的接口）或网关内置自动供给器（`win-local` / `wine` / `custom-node`）写入 |
| **第 4 层** | **账号凭据自带 `deviceToken`** | 导入账号凭据 JSON 中携带的 `deviceToken` 字段 |
| **第 5 层（最低）** | **环境变量静态 `DEVICE_TOKEN`** | `.env` 中写死的静态 `DEVICE_TOKEN` 兜底 |

**开发者特别注意的两条陷阱**：
1. **`DEVICE_TOKEN_FILE` 会盖住手机/模块推送**：如果网关同时配置了 `DEVICE_TOKEN_FILE`（例如之前部署的 wine 定时刷票任务）且文件里存在合法 token，第 2 层优先级高于第 3 层，会导致你的手机模块明明显示 `推送成功（HTTP 200）`，但网关实际发给上游的仍然是文件里的令牌！切换到手机/模块供给前，请确认 `DEVICE_TOKEN_FILE` 已移除或文件内容已清空，并可调用 `GET /admin/device-token` 查看返回的 `status.mode` 是否为 `"push"`、`source` 是否为 `"push"`。
2. **按号推送与静态兜底的互斥逻辑**：如果存在按号推送（第 1 层非空）而**没有**全局推送（第 3 层为空），未被单独推送的账号**不会**回落到第 5 层静态 `DEVICE_TOKEN`（避免其它设备指纹串号），将返回未携带 `X-Device-Token` 的状态。
3. **域隔离**：设备令牌默认只对国内版（`realm = 'cn'`）生效；国际版（`global`）必须显式设置 `DEVICE_TOKEN_INTL=true` 才会注入该请求头，避免多个国际版账号共用同一设备指纹引起关联风控。

---

## 六、防变砖与卸载清理说明

本模块遵循 Magisk / KernelSU 模块开发的安全最小权限原则，**绝不碰系统分区与系统运行时**：

1. **`SKIPMOUNT=true`**：模块脚本声明不挂载 `system` 目录，**不修改 `/system` 分区任何文件**，不会引发 dm-verity 校验失败或卡开机 logo。
2. **不改 SELinux 全局状态**：保持系统 SELinux 为 `Enforcing`，绝不执行 `setenforce 0` 或修改全局 SELinux 策略。
3. **不 Hook 任何进程**：不向 `system_server`、Zygote、官方 WorkBuddy 或其它应用进程注入代码，不使用 LSPosed/Frida 注入框架。所有令牌生成都发生在模块自己的独立进程中。
4. **文件边界清晰**：
   - 模块本体目录：`/data/adb/modules/flr_wb_token`（若处于更新挂载态，临时目录可能为 `/data/adb/modules/flr_wb_token_update`，由管理器接管，手动操作请以 `flr_wb_token` 为准）。
   - 运行配置与数据目录：`/data/adb/flr_wb_token`（存放网关配置、加密或受限权限保存的 API_KEY 以及运行日志，权限仅 Root 可读）。
   - 官方 WorkBuddy 安装目录与数据目录：只读引用其公开安装包 `sourceDir`（`base.apk`），**绝不修改**其私有数据。

### 卸载方式

- **标准卸载（推荐）**：在 KernelSU / KernelSU Next / SukiSU Ultra 或 Magisk 的「模块」页面找到本模块，点击**卸载**按钮，然后重启手机。管理器会自动执行模块的 `uninstall.sh` 并清理 `/data/adb/modules/flr_wb_token`。
- **手动卸载（救砖/无模块页时）**：在 recovery 的 adb 或 root 终端执行：
  ```sh
  su -c "rm -rf /data/adb/modules/flr_wb_token"
  ```
  若同时希望清理 `/data/adb/flr_wb_token` 中的残留配置与日志，可在确认路径无误后执行：
  ```sh
  su -c "rm -rf /data/adb/flr_wb_token"
  ```
  > 安全说明：本模块的 `uninstall.sh` 清理逻辑严格限定在固定明确子路径（如 `/data/adb/flr_wb_token` 下的固定配置/日志文件名与目录），**严禁使用未限定边界的通配符（如 `/data/adb/modules/*` 或变量为空时的 `${VAR}/*` 危险展开）**，绝不触碰其它任何模块目录或 `/data/adb` 系统文件。手动执行 `rm` 命令时请务必核对完整路径后再回车。

---

## 七、命令行用法与日志位置

模块对外统一控制入口为可执行脚本：
`/data/adb/modules/flr_wb_token/bin/ctl.sh`

非 KernelSU WebUI 环境（Magisk / APatch / SSH / adb）均可直接通过 root shell 调用：

```bash
# 1. 查看运行状态（输出单行 JSON，绝不返回 API_KEY 明文，只返回 keySet 布尔值）
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh status

# 2. 保存配置
# 参数说明：
#   --gw-b64   网关地址 UTF-8 字符串的 Base64 编码（传 "-" 或空表示不修改）
#   --key-b64  API_KEY 的 Base64 编码（传 "-" 或空表示不修改原密钥）
#   --interval 刷新间隔秒数（整数，60..1800）
#   --enabled  是否开机自启与持续守护（0 或 1）
# 示例：设置网关 http://127.0.0.1:11451，间隔 180 秒，开启自启，不修改已保存密钥
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh config set \
  --gw-b64 aHR0cDovLzEyNy4wLjAuMToxMTQ1MQ== \
  --key-b64 - \
  --interval 180 \
  --enabled 1

# 3. 守护进程生命周期控制
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh start     # 启动守护
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh stop      # 停止守护
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh restart   # 重启守护

# 4. 立即触发一次生成并推送（同步等待最多约 30 秒后输出一行 JSON 结果）
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh run_now

# 5. 查看最近 40 行脱敏运行日志（不含 token 明文与完整 API_KEY）
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh logs
```

### `status` 输出字段示例

```json
{"running":true,"pid":12345,"enabled":true,"wbInstalled":true,"wbVersion":"2.15.0","intervalSec":180,"gatewaySet":true,"keySet":true,"gatewayMasked":"http://127.0.0.1:11451","lastRunAt":1798393000000,"lastSuccessAt":1798393000000,"lastGenSummary":"成功（1500 字符，前缀 v3:）","lastPushSummary":"推送成功（HTTP 200）","nextRunInSec":120,"mode":"root-daemon"}
```

- `gatewayMasked` 已做脱敏处理（若 URL 中含有 `user:password@` 形式的 userinfo 密码也会由 `ctl.sh` 隐藏）。
- `lastGenSummary` / `lastPushSummary` 仅包含长度、前缀（`v3:`）和 HTTP 状态码等摘要，不含完整令牌。

### 日志位置

- **首选查看方式**：WebUI 内的「运行日志（最近 40 行 · 已脱敏）」卡片点击「刷新日志」，或命令行执行 `ctl.sh logs`。
- **落盘目录**：模块的配置文件与运行日志统一存放在 Root 私有目录 **`/data/adb/flr_wb_token/`** 下（仅有 root 权限可访问，日志写入前已做 token 与 API_KEY 脱敏处理）。可用 `su -c "ls -la /data/adb/flr_wb_token"` 查看具体日志文件并排查异常。

### 常见排障速查

| 现象 | 原因与解决办法 |
|---|---|
| WebUI 顶部黄色横幅提示「请在 KernelSU / KSU 管理器中打开本 WebUI」 | 当前环境无 `window.ksu`（例如用普通浏览器打开 HTML，或 Magisk 无原生 KSU WebUI 桥）。请从 KSU 管理器模块页点「WebUI」进入，或使用页面提供的手动命令。 |
| 状态显示「官方 WorkBuddy：未安装」（红字） | 检查是否安装了官方国内版 `com.tencent.workbuddy.app`（而非仅国际版），或是否被冰箱/系统「停用」冻结了包。解冻或重新安装官方包后点「刷新状态」。 |
| 生成成功但推送失败 `HTTP 401` / `403` | `API_KEY` 填错或填成了面板子密钥。请核对网关 `.env` 里的主密钥 `API_KEY`。 |
| 推送成功（HTTP 200），但网关请求仍报设备令牌错误 | 检查网关是否配置了 `DEVICE_TOKEN_FILE`（优先级高于内存推送）或按号推送覆盖了其它号；调用 `GET /admin/device-token` 查看 `mode` / `source` 是否为 `push`。 |
| 账号仍报 `12153: refresh token revoked` | 该账号凭据此前已被上游吊销，单靠新令牌无法恢复旧 `refreshToken`。请先确保推送正常，再去网关面板微信扫码重登该账号。 |

---
---

<a id="english"></a>

# WorkBuddy Device Token Daemon (Root Module Edition)

> Author: Coolapk (酷安) **@Enki_Ng**  
> License: **MIT License** — free to use, reference, modify, and redistribute with copyright notice retained.  
> Project: Built for the `free-llm-router` gateway (domestic WorkBuddy `X-Device-Token` supply).

[Back to 简体中文](#workbuddy-设备令牌守护模块root-模块版)

## 1. Overview

**WorkBuddy Device Token Daemon** is a native Android **Root** background module that periodically generates the domestic WorkBuddy Turing-shield device token (`X-Device-Token`, formatted as `v3:...`) and pushes it to a `free-llm-router` gateway over HTTP.

Compared with the companion APK (`tools/android-token-helper`), the Root module automates battery-whitelist exemption and manages an **embedded ultra-light (~21 KB) headless worker APK** (`com.free.llmrouter.wkroot` — installed on module install and uninstalled on module uninstall, completely separate from the companion APK).

### Why is this architecture both safe and power-efficient?

- **Zero system-process injection (brick-safe)**: On Android 17+, bare `app_process` cannot access `Settings.Secure` without an AMS-registered `ApplicationThread` (`ProcessRecord`). Rather than hooking `system_server` (which risks bootloops), we run a normal app process for the ~5 seconds of token generation.
- **On-demand wake & instant exit**: Between refreshes only a tiny root shell loop sleeps (`sleep`, ~0% CPU, a few MB RAM, **zero Java worker process resident in memory**). Every interval (default `180`s, configurable `60–1800`s) Root wakes the worker service via `am startservice`; right after generation and HTTP `PUT` push, the worker calls `killProcess` to exit immediately.
- **Automatic battery whitelist**: The module adds its own worker package to Doze battery whitelist (`cmd deviceidle whitelist`) automatically — no manual system settings required, immune to OEM auto-start killers.

## 2. Supported Environments

- **Built-in WebUI**: KernelSU, KernelSU Next, SukiSU Ultra (open via the **WebUI** button on the module's page in the manager).
- **Headless / CLI mode**: Magisk, APatch (and KSU variants via terminal). Use `ctl.sh` via `su -c`, the manager's `action.sh` button, or MT Manager to edit configuration files.
- The WebUI talks to `/data/adb/modules/flr_wb_token/bin/ctl.sh` through `window.ksu.exec(...)`. When opened outside KernelSU (where `window.ksu` is absent), it shows a clear banner ("请在 KernelSU / KSU 管理器中打开本 WebUI") and offers an **offline preview mode** plus **one-tap copyable shell commands**.

## 3. Do I Need to Open or Log In to Official WorkBuddy?

> **Bottom line: You ONLY need to have the official WorkBuddy app installed normally on the phone (package `com.tencent.workbuddy.app`).**
> **You do NOT need to open or launch it. You do NOT need to log in inside the official WorkBuddy app. Neither this module nor the Token Helper requires any account login.**

Why and what to watch out for:
1. **No login needed**: The `v3:...` token is signed by the domestic Turing-shield native library (`libturingbase.so`) bundled inside official WorkBuddy using **device-level fingerprints**, independent of any user's OAuth login session. The module loads that library locally without reading or modifying WorkBuddy's private `/data/data` directory.
2. **Package must remain installed and NOT frozen/disabled**:
   - Do **not** uninstall `com.tencent.workbuddy.app`.
   - Do **not** freeze / disable ("停用") it via IceBox (冰箱), Hail (雹), Brevent/Shizuku debloaters, or system Settings. When a package is disabled/frozen, Android's `PackageManager` may fail to return a valid `sourceDir` (`base.apk` path), causing native library loading to fail.
   - Swiping the app away from Recents is completely fine.
3. **Accounts already revoked by `12153` need one re-login**: Device tokens *prevent future* `12153: refresh token revoked` errors. If an account in your gateway panel already failed with `12153` before enabling this module, first verify a successful token push here, then go to the `free-llm-router` Web panel and re-login that account via WeChat QR scan once.

## 4. Quick Start (WebUI)

1. Flash the module zip in KernelSU / KSU Next / SukiSU Ultra (or Magisk) and reboot.
2. Install official WorkBuddy normally (no need to open it).
3. Open **WebUI** from the module page and configure:
   - **Gateway URL**:
     - Local chroot/proot gateway: `http://127.0.0.1:11451`
     - LAN PC gateway: `http://192.168.x.x:11451`
     - Public domain gateway: `https://your-domain.com`
   - **Gateway `API_KEY`**: The **master `API_KEY`** from the gateway's `.env` file (not a panel sub-key `sk-...`). Saved keys are never echoed in plaintext; leave the password field blank to keep the existing key.
   - **Interval (seconds)**: Default `180` (allowed range `60–1800`).
4. Toggle **开机自启与后台持续守护** (Auto-start on boot & continuous daemon), tap **保存配置** (Save Config) and **启动守护** (Start Daemon), or **立即生成并推送一次** (Generate & Push Now) to test immediately.

## 5. Server Push API Specification (For Other Projects)

Any client that can produce a valid `v3:` token can push it to `free-llm-router` using the standard HTTP contract below.

### Endpoints & Headers

- **Global in-memory push (default)**:
  `PUT {gateway}/admin/device-token`
- **Per-account push (optional)**:
  `PUT {gateway}/admin/accounts/{uid}/device-token` (`{uid}` must be URL-encoded, length `1–128`).
- **Headers**:
  - `Authorization: Bearer <gateway API_KEY>` — must be the **master `API_KEY`** defined in the gateway `.env` file (`/admin/*` rejects sub-keys).
  - `Content-Type: application/json`

### Request Body

```json
{
  "token": "v3:xxxxx...",
  "ttl_seconds": 900
}
```

- `token` (string, required): `1–65536` characters (64 KiB) after trimming, printable ASCII only (`0x21–0x7E`, no spaces, newlines, or control characters).
- `ttl_seconds` (number, optional): `0–86400`. `0` or omitted means no hard expiry. Setting it higher than your push interval (e.g., `900` for a `180`s interval) is recommended.

### Responses

- **Success (`HTTP 200`)** — never returns the full token, only its redacted prefix and length:
  ```json
  {
    "ok": true,
    "status": {
      "ready": true,
      "mode": "push",
      "source": "push",
      "tokenPrefix": "v3:",
      "tokenLen": 1234,
      "stale": false,
      "updatedAt": 1798393000000,
      "expiresAt": 1798393900000
    }
  }
  ```
- Pushed tokens live **in memory only** and are cleared when the gateway process restarts.
- Error codes: `400` (invalid JSON, token characters/length, or TTL range), `401`/`403` (missing or wrong master key), `413` (body > 128 KiB).
- Status query: `GET {gateway}/admin/device-token` (with `Authorization: Bearer <API_KEY>`); clear global push: `DELETE {gateway}/admin/device-token`.

### Examples (`curl`, Node.js, Java)

See Section 五 above for ready-to-copy `curl`, **Node.js 18+ `fetch`**, and **Java `HttpURLConnection`** snippets (`pushDeviceToken` / `DeviceTokenClient.push`), all of which log only redacted status fields and never print the raw token.

## 6. Token Priority — The 5-Layer Rule

`free-llm-router` resolves `X-Device-Token` in strict descending priority:

1. **Per-account in-memory push** (`PUT /admin/accounts/{uid}/device-token`)
2. **`DEVICE_TOKEN_FILE` hot-reload file** (Node runtime `DEVICE_TOKEN_FILE` path, e.g., a wine token-refresh file)
3. **Global in-memory push** (`PUT /admin/device-token` or built-in auto-supplier)
4. **Account credential's own `deviceToken` field**
5. **Static `DEVICE_TOKEN` environment variable**

Key gotchas:
- **`DEVICE_TOKEN_FILE` overrides mobile/module pushes**: If `DEVICE_TOKEN_FILE` is configured and contains a valid token, Layer 2 beats Layer 3. Your module will report `HTTP 200`, yet the gateway keeps sending the file's token. Check `GET /admin/device-token` (`mode`/`source` should be `"push"`) if pushes seem ineffective.
- **Per-account vs static fallback**: When per-account pushes exist (Layer 1 non-empty) and there is no global push (Layer 3 empty), un-pushed accounts do **not** fall back to static `DEVICE_TOKEN` (Layer 5), preventing cross-device fingerprint leakage.
- **Realm isolation**: Tokens apply to domestic (`cn`) accounts by default; `global` accounts only receive `X-Device-Token` if `DEVICE_TOKEN_INTL=true` is explicitly enabled.

## 7. Brick-Safety & Uninstall Cleanup

- **`SKIPMOUNT=true`**: Does not mount or modify anything under `/system` (no dm-verity / boot-loop risk).
- **SELinux untouched**: Keeps SELinux in `Enforcing`; never calls `setenforce 0` or patches global sepolicy.
- **No process hooking**: Does not inject into Zygote, `system_server`, official WorkBuddy, or any third-party app. Token generation runs only inside the module's own process.
- **Fixed directories**:
  - Module root: `/data/adb/modules/flr_wb_token` (temporary update staging: `/data/adb/modules/flr_wb_token_update`).
  - Persistent config & runtime logs: `/data/adb/flr_wb_token` (root-only permissions).
- **Uninstall**:
  - Tap **Uninstall** on the module in KernelSU / Magisk and reboot (runs `uninstall.sh` and removes `/data/adb/modules/flr_wb_token`).
  - Or manually run `su -c "rm -rf /data/adb/modules/flr_wb_token"`, and optionally `su -c "rm -rf /data/adb/flr_wb_token"` to remove saved config/logs.
  - **`uninstall.sh` safety rule**: cleanup targets only explicit fixed sub-paths under `/data/adb/flr_wb_token` — **never** unbounded wildcards (`/data/adb/modules/*` or empty-variable `${DIR}/*` expansion) — so other modules and `/data/adb` system files are never touched.

## 8. CLI Usage & Logs

Control script: `/data/adb/modules/flr_wb_token/bin/ctl.sh`

```bash
# Status (single-line JSON; never returns plaintext apiKey, only keySet boolean)
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh status

# Save config (--gw-b64 and --key-b64 are Base64-encoded UTF-8; "-" means keep existing)
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh config set \
  --gw-b64 aHR0cDovLzEyNy4wLjAuMToxMTQ1MQ== \
  --key-b64 - \
  --interval 180 \
  --enabled 1

# Daemon lifecycle
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh start
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh stop
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh restart

# Generate & push once right now (synchronous, up to ~30s, outputs one JSON line)
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh run_now

# Last 40 redacted log lines (no full token or API_KEY)
su -c /data/adb/modules/flr_wb_token/bin/ctl.sh logs
```

Logs are also stored under the root-only directory `/data/adb/flr_wb_token/` (run `su -c "ls -la /data/adb/flr_wb_token"` to list log files). Always prefer `ctl.sh logs` or the WebUI log card for redacted output.

---

*Author: Coolapk @Enki_Ng · MIT License · Welcome to reference and build upon this project.*
