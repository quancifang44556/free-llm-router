<div align="center">

# free-llm-router

**[English](./README.md) | 简体中文**

**把 23 家大模型供应商的账号池，汇成统一的 OpenAI + Anthropic 兼容 API 网关。**

智能选号 · 冷却与容灾 · 11-128 抢救与 6004 降级链 · SQLite 索引日志与真实扣分账本 · 签到与自动任务 · 生图 / 视频 / 混元 3D / 语音 / 联网检索 · 现代化管理面板

![OpenAI & Anthropic 兼容](https://img.shields.io/badge/API-OpenAI%20%2B%20Anthropic-412991)
![23 家供应商](https://img.shields.io/badge/%E4%BE%9B%E5%BA%94%E5%95%86-23%20%E5%AE%B6-orange)
![本地版支持](https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E7%89%88-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933)
![双运行时](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E6%97%B6-Node.js%20%7C%20Cloudflare%20Workers-F38020)
![License MIT](https://img.shields.io/badge/License-MIT-blue)

</div>

> [!WARNING]
> **仅限本人授权的账号自用。** 不支持、也不鼓励批量注册、账号出租或商业转售 API，详见 [使用边界](#使用边界)。

![管理面板：供应商与账号（深色）](docs/screenshots/providers-dark.png)

## 目录

- [核心特性](#核心特性)
- [支持的 23 家供应商](#支持的-23-家供应商)
- [快速开始](#快速开始)
  - [方式 A：本地版（无需服务器）](#方式-a本地版无需服务器)
  - [方式 B：VPS / NAS / Docker](#方式-bvps--nas--docker)
  - [方式 C：裸跑 Node.js / Cloudflare Workers](#方式-c裸跑-nodejs--cloudflare-workers)
- [客户端接入](#客户端接入)
- [媒体、混元 3D、语音与 MCP](#媒体混元-3d语音与-mcp)
- [SQLite 索引日志与积分账本](#sqlite-索引日志与积分账本)
- [可选国内分流出口代理](#可选国内分流出口代理)
- [API 一览](#api-一览)
- [上游参考项目与维护索引](#上游参考项目与维护索引)
- [使用边界](#使用边界)

---

## 核心特性

### 网关与协议兼容
- **三协议原生入口**：`/v1/models`、`/v1/balance-summary`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages`（含 `/v1/messages/count_tokens`），完整支持流式 SSE、思考链、视觉图片输入和工具调用；兼容 `Bearer` 与 `x-api-key` 鉴权。
- **严格客户端流式兼容**：所有合成尾部 usage 帧与上游透传空 `choices: []` 壳帧统一补齐占位 delta（`choices: [{ index: 0, delta: {}, finish_reason: null }]`），杜绝严格 OpenAI 客户端报 `no choices in chunk`。
- **`11-128` 三阶渐进内容抢救 + LRU 缓存**：遇上游渠道拦截（`11-128` / `unapproved channel`）时不换号、不罚账号，独立预算按 `split_system → strip_system → neutral_minimal` 三阶渐进抢救，成功后写入 30 分钟 TTL / 1024 条 LRU 缓存。
- **`6004 / 14003` 模型逐级降级链**：面板可配（默认关闭，最多 3 跳，自动过滤 `auto`/`deep-model` 抽象别名、防成环、严格遵守子 API Key 模型白名单），降级成功附带 `X-FLR-Fallback-From` / `X-FLR-Served-Model` 头并精准归因计费。
- **出口感知统一模型映射 & 跨渠道聚合**：自定义统一别名（如 `claude-sonnet`、`coder-pro`）按在线可用出口自动路由；`aggregate/<规范模型名>` 跨多家供应商按临期优先自动调度与容灾。
- **出站清洗与高可用保护**：自动修复断裂工具配对、归一工具 Schema、流式截断自动续写（`AUTO_CONTINUATION=true`）；无业务码 HTTP 500 触发 5 分钟去重的 60 秒后台 OAuth 刷新。

### 账号池、防风控与自动化
- **四维正交状态机**：账号级冷却（`soft`/`hard`）、模型级冷却（`6004`/`14003`/`11102`）、熔断（`breakerUntil`）、降权（`degradeUntil`）严格正交；明确区分手动停用与 `needsRelogin` / `nonRenewable` / `refreshRevoked`（`invalid_grant` 自动停刷并展示「不可续期」徽章）。
- **零成本免费模型动态豁免**：自动叠加实时 `/v3/config` 中的 `x0.00` 免费模型，豁免永久积分锁与余额耗尽 `hard` 冷却。
- **WorkBuddy v2.5.2 协议同步**：国际版桌面身份升级至 `5.11.7 / CLI 2.176.0` 并规范携带 `workbuddy-ai` 三头；`deepseek-v4.1-flash` ↔ `-sg` 实时目录自适应；剔除已下线 `hy3` 与非对话媒体模型；修复无时区到期时间 UTC+8 偏差 Bug。
- **智能任务剪枝与防风控巡检**：成长任务根据 `listTasks` 实时快照自动 **0 请求跳过**老号未下发/已领任务；国内签到支持瞬时错误 `5–10s` 单次退避重试；整点余额刷新跳过停用/吊销号并降频至 `≥ 2 小时`；支持 `cnTaskJitter`（`08:00–10:00` 错峰执行）。

### SQLite 原生索引与真实扣分账本
- **原生索引表 `request_logs`**：取代传统 200 条整块 JSON 覆写，单行 `INSERT` 保留最近 **10,000 条**日志，按 `(realm, time)`、`(realm, model, time)`、`(realm, uid, time)` 建立索引，支持 `/admin/logs` 秒级多维筛选与分页。
- **真实积分账本 `credit_snapshots` + `credit_usage_daily`**：自动沉淀余额快照，通过 `/admin/credits/analytics` 精确区分每号「真实扣分（`burned`）」与「签到增分（`gained`）」，并按模型实测计算 **每 100M Token 消耗积分**。自 `v2.3.22` 起，每笔请求上游返回的真实扣费 `usage.credit`（兼容 `usage.credits`）会落进 `request_logs.credit` 并自动累加进按 UTC+8 自然日聚合的 `credit_usage_daily` 表（保留 30 天），可通过 `GET /admin/credits/daily?date=YYYY-MM-DD` 查询**某一天消耗了多少积分，并按模型或按账号分组**，同时对照余额快照的消耗/入账/净变动（签到加分不会抵消对话扣分）。面板位置：**「用量」页 →「积分消耗」标签**（支持今天/昨天/任意日期切换）。
- **生产级 SQLite PRAGMA 调优**：Node 运行时自动启用 `WAL`、`synchronous=NORMAL`、`busy_timeout=5000`、`cache_size=16MB`、`temp_store=MEMORY`。

---

## 支持的 23 家供应商

全部 23 家供应商均采用 **100% 纯 Web Standard API** 实现（`src/providers/` 零 `node:*` 依赖），一套源码同时运行于 Node.js 与 Cloudflare Workers。

| # | 供应商 ID | 平台名称 | 登录 / 导入方式 | 余额 | 签到 / 任务 | 协议与模型亮点 |
|---:|---|---|---|---|---|---|
| 1 | `buddy` | CodeBuddy / WorkBuddy（国内版） | 设备码 / 粘贴凭据 | 支持 | 支持（动态剪枝） | 默认渠道，完整成长任务/旅行/盲盒，支持 3D/语音/检索 |
| 2 | `workbuddy` | WorkBuddy（国际版） | 设备码 / 粘贴凭据 | 支持 | 支持（网页活跃） | `5.11.7` 桌面身份、`-sg` 实时自适应、生图/视频/3D |
| 3 | `doubaowork` | **字节豆包工作（DoubaoWork）** | 扫码登录 / Cookie 导入 | 支持 | 只读查询（防作废） | `0.01x` DeepSeek V4.1 Flash / 豆包 2.1 Lite、HTTP 200 额度墙拦截 |
| 4 | `raccoon` | 商汤小浣熊（Raccoon） | 微信扫码 / 凭据导入 | 支持 | 支持（+3000 登录奖励 / 人工签到日去重） | `v1.3.0` + `box-agent` 对话头（剥离设备 ID）、Kimi-K3 采样约束、`200009`/`1000007`/`100041` |
| 5 | `zcode` | 智谱 ZCode（`z.ai`） | 凭据导入 / OAuth | 支持 | — | `4.2.0` + 4.0 同代身份块防 3012、CDN `GLM-5.4`（512K/128K） |
| 6 | `qoder` | 阿里 Qoder（国际版） | PKCE 设备码 | 支持 | 可选 | COSY `1.1.79`、合并 `app` 场景解锁 `QoDuck`/`HungerG`、身份句清洗 |
| 7 | `qodercn` | 阿里 Qoder（中国版） | PKCE 设备码 | 支持 | 支持 | 真实国内目录键（`qfmodel`/`qmodel_38max`/`dfmodel`/`gmodel`） |
| 8 | `codearts` | 华为云 CodeArts | 凭据导入 / STS+DPoP | 支持 | 支持（含活动 34） | 官方 UA 防 WAF、DPoP `iat-60s`、CloudWAF/参数/`top_p` 护栏、9.5 MiB 图片护栏 |
| 9 | `trae` | 字节 TRAE SOLO（国内版） | 凭据导入 | 支持 | 支持 | 补 `session_id` 修 `2001`、工具 Schema 根级 `object` 修 `4027`、`4011` 限流退避 |
| 10 | `minimax` | MiniMax Code（国内版） | 用户码 / 导入 | 支持 | 支持 | `page_size=100` 修复余额分页截断少算 |
| 11 | `lobsterai` | 有道龙虾（LobsterAI） | 凭据导入 | 支持 | 支持 | 动态版本、`40302` 受限隔离、按账号 singleflight 续期防互相作废 |
| 12 | `loomy` | 讯飞办公助手（Loomy） | 短信 / 微信扫码 | 支持 | 支持 | `deepseek-v4.1-flash-1214` wire ID 对齐（`1017` 已下线过滤） |
| 13 | `cline` | Cline（WorkOS） | 用户码 / `workos:` | 支持 | — | 免费模型含 `cline-free/minimax-m3.1-flash`（128K 输出） |
| 14 | `opencode` | OpenCode Zen | 匿名 / API Key | — | — | 迁移 `/inference` + `opencode/latest/2.1.1/cli` UA、清理废弃模型 |
| 15 | `gemini` | Google Gemini / Code Assist | API Key（`AIza...`）/ OAuth | — | — | 官方 OpenAI 兼容 + Cloud Code Assist 双线 |
| 16 | `modelscope` | 魔搭社区（国内 / 国际） | Token（`ms-...`） | 支持 | — | 过滤 8 条僵尸模型、补 `include_usage`、支持 `.cn` 与 `.ai` 站 |
| 17 | `meoo` | 阿里秒悟（Meoo） | AK（`meoo_...`）/ Cookie | 支持 | Cookie / 只读 | 清理不兼容模型，仅保留兼容网关真实支持模型 |
| 18 | `qwenwork` | 阿里千问办公（QwenWork 国内版） | PKCE 设备码 | 支持 | — | 复用 COSY 协议（`qoder_work` / `qwork` 场景）、注入 QwenWork 官方身份提示、上游无每日签到接口 |
| 19 | `qwenwork-intl` | 阿里千问办公（QwenWork 国际版） | PKCE 设备码 | 支持 | — | `gateway.qwenwork.ai` 三档路由池（`qwork-auto` / `qwork-advanced` / `qwork-ultimate`） |
| 20 | `comate` | 百度文心快码（Comate） | 设备码 / `comate:` | 支持 | — | Zulu CLI 协议（`v2/conversation → task → execute`）、XML/原生工具调用桥接、内联图片上传 |
| 21 | `catpaw` | 美团妙手（CatPaw） | 网页登录 / 导入 | 支持 | — | `round → event → turn` 累积 SSE 差分桥接、流前余额门禁、`X-Auth-Token` 查余额 |
| 22 | `astudio` | 科大讯飞星辰（AStudio） | 导入（`astron-session.json`） | 支持 | 支持 | Responses → Chat SSE 转换、通用 + 星火双积分池、每日登录赠送流水实证签到 |
| 23 | `bailucode` | 白鹿 AI（BAILU） | 导入（`sk-...` / Cookie JSON） | 支持 | 支持 | OpenAI 兼容网关、门户 Cookie 解析 Credits/API 额度、每日三项签到奖励（Cap 人机验证如实提示） |

> 注：Croli 支持已于 v2.3.0 移除（含供应商、登录流程、出口池与界面）。

---

## 快速开始

> **国内版 `Buddy` 设备令牌（`X-Device-Token`）说明**：国内版 `Buddy` 需要官方 `v3:` 设备令牌并**每 3–4 分钟持续刷新**（并非推一次即可长期有效），该令牌来自官方桌面版 WorkBuddy 的闭源 `native/turing-sdk`（官方不提供 Linux/ARM 原生库）。
> - **内置按账号独立设备令牌供给（纯协议 `Persona Broker`，Linux / 安卓 chroot / Windows 三端通用，默认关闭）**：无需安装官方桌面/手机客户端，也无需原生 `.so`。通过环境变量 `DEVICE_TOKEN_PERSONA_BROKER=1` 或控制台 **「供应商与账号 → X-Device-Token 详情 → 服务器自生成（按账号独立 Persona）」** 显式开启（面板持久化配置优先于环境变量，传 `resetToEnv: true` 可恢复跟随环境变量）。每个国内 `buddy` 账号通过图灵 `8117` 独立申领并持久化专属 `K28`（`<dataDir>/persona-broker-state.json`，`0600`，有效期 4 小时、剩余不足 20 分钟重申领），会话 `token_b`/`fKey` 仅驻留内存，默认每 `180s`（`DEVICE_TOKEN_PERSONA_REFRESH_MS`，范围 `30000–3600000`）纯本地重签 `v3:` 原子写入 `<dataDir>/persona-device-tokens/<bareUid>.txt`。
>   - **出口复用**：代理优先级为持久化 `proxyUrl`（显式传 `""` 清空为直连）> `DEVICE_TOKEN_PERSONA_PROXY` > `CN_UPSTREAM_PROXY`（自动复用国内出口确保与 WorkBuddy 请求 IP 一致）> 直连。遇到 `socks5://` 等不支持协议或代理 URL 格式错误时按 **Fail-Closed 暂停申领**并明确报错（**绝不回退直连**，避免令牌签发 IP 与聊天出口 IP 漂移）。
>   - **与 `DEVICE_TOKEN_FILE` 共存**：采用复合文件热读器，已生成专属令牌的账号优先读取 Persona 按号目录，未纳管账号继续沿用原 `DEVICE_TOKEN_FILE`，停用后无损还原。
>   - **严格按号隔离（`DEVICE_TOKEN_STRICT_ACCOUNT`，默认 `true`）**：仅对**已持有有效专属令牌**的纳管国内账号（或已有按号推送记录的账号）强制只用自身专属令牌；**账号首次拿到专属令牌前仍沿用原有令牌来源，不会在刚开启开关的瞬间切断原令牌裸奔**。进入严格隔离后，若专属令牌缺失、失败或已过期，宁可该次请求不带 `X-Device-Token` 也绝不回落到全局推送、共享单文件、凭据自带或静态 `DEVICE_TOKEN`。国际版（`global`）完全不受影响。
>   - **纳管范围与管理接口**：默认只读自动纳管国内池内非停用 `buddy` 账号（不额外请求上游列表），也可设 `DEVICE_TOKEN_PERSONA_UIDS=uid1,uid2` 指定白名单。新增主密钥 Bearer 鉴权接口（严格脱敏，绝不返回完整 K28 / `token_b` / `v3:`）：`GET /admin/device-token/persona`、`POST /admin/device-token/persona/refresh`（并发返 `409`）、`POST /admin/device-token/persona/config`。
> - **Windows 本机部署（最省心，零配置自动刷票）**：**必须安装国服官网版 WorkBuddy（https://www.workbuddy.cn ，切勿装成国际版 workbuddy.ai）**——**只需安装，无需打开客户端、无需在客户端里登录账号，也不要卸载**。网关启动后会自动扫描默认路径与 Windows 注册表（兼容自定义盘符目录）定位 `native/turing-sdk` 并每 4 分钟自动刷新内存令牌；若误装国际版会在面板明确提示。先启动网关再安装时点面板「立即刷新」即可直接生效，无需重启；绿色便携版可在 `.env` 中指定 `DEVICE_TOKEN_SDK_DIR`；
> - **Linux / Docker / ARM64 / 安卓 chroot 部署**：网关本体无需安装官方 WorkBuddy。只需在**任意一台已安装国服版（`www.workbuddy.cn`）WorkBuddy 的 Windows 电脑**上定时运行本地包自带的 `scripts/device-token/generate.cjs` 远程推送（加 `--push <网关地址> --api-key <主密钥> --ttl 900`，每 3–4 分钟执行一次），或在 VPS 上用 wine 定时写 `DEVICE_TOKEN_FILE` 即可；
> - **纯安卓手机无电脑场景（免 Root「Token 助手」App，MIT 开源）**：**手机上必须安装官方 WorkBuddy 且不可卸载**（约 65 KB 的小工具在运行时直接调用官方 WorkBuddy 内置的国内完整版图灵盾库 `libturingbase.so`，**官方 WorkBuddy 无需打开、官方 App 内也无需登录，Token 助手本身同样无需登录任何账号**）。从 Releases 下载安装 `free-llm-router-token-helper-v1.0.4.apk`，填入目标网关地址和 `API_KEY` 并开启自动续期（默认每 180 秒刷新推送，动态 `ttl_seconds = max(1800, interval×3)`，支持最高 64 KiB 完整 `v3:` 令牌）。既可推给同机 chroot 网关（`http://127.0.0.1:11451`），也可推给同一 Wi-Fi 下的电脑局域网 IP（如 `http://192.168.x.x:11451`）或公网远程网关。后台保活采用前台服务 + `AlarmManager` + 开机自启，但**小米 / vivo / OPPO / 华为等国产 ROM 必须在 App 内点按钮开启「忽略电池优化」和系统「自启动」并锁定最近任务卡片，切勿手动强行停止**。若网关里的国内版账号此前已失效/被吊销，首次推送成功后仍需在面板重新微信扫码登录一次。它与 Windows 自动探测 / `generate.cjs` / wine 刷票完全独立、互不影响（注意：若网关配置了 `DEVICE_TOKEN_FILE` 文件刷票，文件热读优先级高于全局推送）。完整源码与技术原理说明供其他开源项目参考：[`tools/android-token-helper/`](./tools/android-token-helper)；
> - **Root 手机专属（Root 模块版，内置 WebUI，作者：酷安 `@Enki_Ng`，MIT 开源）**：从 Releases 下载 `free-llm-router-token-root-module-v1.0.2.zip`，在 KernelSU / KernelSU Next / SukiSU Ultra（内置 WebUI 图形配置）或 Magisk / APatch（`action.sh` 与手动命令）中刷入。模块内嵌无界面工作组件（包名 `com.free.llmrouter.wkroot`，v1.0.2，支持最高 64 KiB 令牌、动态 TTL、硬件 RTC 闹钟唤醒 + 墙钟补票、流式 `pm install -S` 及保留 SELinux MCS 的 `chcon`，与免 Root Token 助手完全独立）。Root 自动加 Doze 电池白名单与后台运行权限，**无需手动开自启动、无需忽略电池优化、无需锁后台卡片**；官方 WorkBuddy 依然**只需正常安装（无需打开、无需登录、不可卸载或冻结）**。模块声明 `SKIPMOUNT=true`，零 `/system` 挂载、不改 SELinux 与系统属性。完整源码与供第三方参考的服务端接口契约文档见 [`tools/root-token-module/`](./tools/root-token-module)；
> - **国际版 `WorkBuddy` 与其余 21 家渠道**：无需安装官方 WorkBuddy，无需此令牌。

### 方式 A：本地版（无需服务器）

1. 安装 **Node.js 22.13+**（使用原生内置 `node:sqlite`，免编译零外部依赖）。
2. 前往 [GitHub Releases](https://github.com/NandaNg314/free-llm-router/releases) 下载 `free-llm-router-local-vX.Y.Z.zip` 并解压。
3. 启动：
   - **Windows**：双击 `start-windows.bat`
   - **macOS / Linux**：`chmod +x start-mac-linux.sh && ./start-mac-linux.sh`
4. 启动后自动弹出浏览器面板并打印登录口令。后续升级可直接把新 `.zip` 拖到 `update-windows.bat` 上（或执行 `./update-mac-linux.sh`），`.env` 与 `data/router.db` 逐字节无损保留。

### 方式 B：VPS / NAS / Docker（支持 x86_64 与 ARM64 / aarch64）

支持所有 `x86_64`（amd64）与 **`arm64`（aarch64）** Linux 设备：包括 ARM 云服务器（Oracle A1 等）、树莓派 4/5、香橙派、RK3588、ARM NAS 以及 **Android 手机 chroot Ubuntu 24.04**。

**1. Docker（原生按宿主机 CPU 架构构建 `linux/amd64` 或 `linux/arm64` 镜像）**

```bash
git clone https://github.com/NandaNg314/free-llm-router.git
cd free-llm-router
npm install --legacy-peer-deps
npm run build:web
npm run build:node

# 准备 .env（写入 API_KEY；已有正式 .env 请不要覆盖）
printf 'API_KEY=sk-your-admin-key\n' > .env
chmod 600 .env

# 构建当前机器架构（amd64 或 arm64）的镜像并启动
docker compose up -d --build
```

也可以免构建直接从 Release 下载预编译的 `server.mjs` 放到 `dist/server.mjs`，执行 `bash run.sh --rebuild-image`（已内置目录挂载与 ARM64 适配，支持面板在线自更新）。

**2. ARM64 裸机 / 安卓 chroot Ubuntu 24.04（无需 Docker、无需 systemd）**

前往 [GitHub Releases](https://github.com/NandaNg314/free-llm-router/releases) 下载 `free-llm-router-android-chroot-arm64-vX.Y.Z.tar.gz`（保留 Unix 可执行权限位），在 chroot Ubuntu 24.04（root 终端）执行：

```bash
mkdir -p /opt/free-llm-router
tar -xzf free-llm-router-android-chroot-arm64-v*.tar.gz -C /opt/free-llm-router --strip-components=1
cd /opt/free-llm-router

# 一键后台启动（若系统只有 Ubuntu 默认 Node 18，会自动下载并校验官方 Node 22.21.1 linux-arm64 到本地 .runtime/）
./start-android-chroot.sh start
cat .env | grep API_KEY   # 查看控制台登录口令
```

- 浏览器访问 `http://127.0.0.1:11451/panel/`（本机浏览器或手机 App 直连）。
- 常用命令：`./start-android-chroot.sh {start|start-fg|stop|restart|status|logs}`。
- **安卓 chroot 专属适配**：
  - 自动检测并修复 `/etc/resolv.conf`（缺失、为空或仅含 `127.x.x.x` 回环 DNS 时自动补充公网 DNS，原文件自动备份；可用 `FLR_DNS_SERVERS` 自定义）；
  - 极简 Ubuntu 24.04 rootfs 缺少 `curl`/`wget` 时自动用 `apt-get` 安装（国内网络可加 `FLR_APT_MIRROR=https://mirrors.aliyun.com/ubuntu` 走 `ubuntu-ports` 镜像）；
  - 拒绝在 `/sdcard`、`/storage/emulated` 下启动（FUSE/sdcardfs 不支持 SQLite WAL 锁与原子替换），请放在 chroot 内部 ext4/f2fs 路径如 `/opt/free-llm-router`；
  - 安卓 12+ 若 Termux 切后台后进程被杀，请在开发者选项关闭「停用子进程限制」或执行 `settings put global settings_enable_monitor_phantom_procs false`。

### 方式 C：裸跑 Node.js（x86_64 / ARM64 通用）/ Cloudflare Workers

```bash
# 单文件 Node 服务（零运行时外部 npm 依赖）
PORT=11451 API_KEY=sk-your-admin-key AUTO_TASK_CRON=true node dist/server.mjs

# Cloudflare Workers（Durable Object SQLite）
npm run build:check
npm run deploy
```

---

## 客户端接入

适用于 Claude Code、OpenCode、Codex CLI、Cursor、Cline、Cherry Studio、AstrBot 等所有主流客户端：

- **OpenAI Base URL**：`http://127.0.0.1:11451/v1`（或 `https://你的域名/v1`）
- **Anthropic Base URL**：`http://127.0.0.1:11451`（自动走 `/v1/messages`）
- **鉴权头**：`Authorization: Bearer <主密钥或子密钥>` 或 `x-api-key: <密钥>`
- **模型命名规范**：
  - 裸模型名 → 默认走国内 `buddy`（如 `deepseek-v4.1-flash`）
  - 指定渠道 → `<供应商>/<模型名>`（如 `workbuddy/kimi-k3`、`doubaowork/seed-lite-7b`、`zcode/GLM-5.4`）
  - 跨渠道聚合 → `aggregate/deepseek-v4-1-flash`、`aggregate/auto`
  - 统一模型别名 → 在面板「配置 → 统一模型映射」中自定义

---

## 媒体、混元 3D、语音与 MCP

- **生图 / 改图**：`POST /v1/images/generations`、`POST /v1/images/edits`（支持 JSON 与 OpenAI SDK multipart；国际版 `hy-image-3.5`、国内版 `hunyuan-image-alpha` / 改图自动 `hunyuan-image-alpha-edit`；支持 `response_format=b64_json`）
- **视频生成**：`POST /v1/videos/generations`、`POST /v1/videos/tasks`
- **混元 3D**：`POST /v1/3d/generations`、`POST /v1/3d/tasks`、`GET /v1/3d/:jobId`（支持 `GLB` / `OBJ` / `FBX` / `STL` / `USDZ`）
- **语音合成 / 识别**：`POST /v1/audio/speech`（TTS）、`POST /v1/audio/transcriptions`（ASR）
- **联网检索与抓取**：`POST /v1/search`、`POST /v1/fetch`、伪模型 `wb-search` / `wb-fetch` / `wb-search-fetch`，及 Anthropic / Responses 托管网页工具自动预检索注入
- **MCP 服务**：`/mcp` 原生暴露 8 项工具供 Agent 自动发现调用

---

## SQLite 索引日志与积分账本

- **统一存储表结构（`src/store/db.ts`）**：`accounts`、`credentials`（AES-GCM 加密落盘）、`sessions`、`task_progress`、`login_sessions`、`request_logs`（万条索引日志表）、`credit_snapshots`（30 天积分快照账本）与 `credit_usage_daily`（30 天按日×模型×账号积分累计表）。
- **日志多维筛选与分页接口**：
  ```http
  GET /admin/logs?realm=cn&limit=100&offset=0&model=glm-5.4&status=error&q=6004
  ```
- **真实扣分与模型烧分换算接口**：
  ```http
  GET /admin/credits/analytics?realm=cn&days=1
  ```
  直接返回各号区间 `{ startCredits, endCredits, burned, gained, netDelta }` 与各模型 `creditsPer100MTokens`（每 100M Token 实测耗分）。

---

## 可选国内分流出口代理

如果在海外 VPS 同时托管国内版（`workbuddy.cn`）与国际版（`workbuddy.ai`）账号，可通过环境变量仅将国内上游域名分流至国内 HTTP CONNECT 代理（例如经 SSH 隧道映射的国内机本地端口），国际版保持海外直连零绕路：

```bash
CN_UPSTREAM_PROXY=http://127.0.0.1:18118
```

仅对 `*.workbuddy.cn`、`*.codebuddy.cn`、`copilot.tencent.com`、`acc.tencent.com` 生效；国际服与本机回环流量始终直连。

---

## API 一览

| 分类 | 核心端点 |
|---|---|
| **数据面** | `GET /v1/models`、`GET /v1/balance-summary`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`、`POST /v1/messages/count_tokens` |
| **媒体与工具** | `/v1/images/*`、`/v1/videos/*`、`/v1/3d/*`、`/v1/audio/*`、`/v1/search`、`/v1/fetch`、`/v1/tools/search`、`/v1/tools/fetch`、`/mcp` |
| **管理与观测** | `/admin/accounts`、`/admin/accounts/balance`、`/admin/packages`、`/admin/logs`、`/admin/credits/analytics`、`/admin/credits/daily`、`/admin/config/gateway-middleware`、`/admin/device-token`、`/admin/usage`、`/admin/apikeys`、`/admin/config/routing`、`/admin/config/unified-models`、`/admin/permanent-locks`、`/admin/checkin/all`、`/admin/campaign` |
| **健康探测** | `GET /health`、`GET /healthz`、`GET /version` |

---

## 上游参考项目与维护索引

本项目各渠道的协议适配、风控对策与模型目录持续追踪以下开源项目，汇总于此便于后续版本巡检与维护：

| 对应渠道 / 模块 | GitHub 上游参考仓库 | 同步基线与参考要点 |
|---|---|---|
| **WorkBuddy / Buddy / 网关 / 小浣熊** | [`niyouqianma/workbuddy2api-hub`](https://github.com/niyouqianma/workbuddy2api-hub) | 已同步至 `v2.8.1`（2026-12-20）：`5.11.7` 国际版头、`11-128` 三阶抢救、`6004` 降级链、小浣熊 `v1.3.0` + `box-agent`（对话头剥离设备 ID、Kimi-K3 采样约束、`200009`/`1000007`/`100041`、0 分账单跳过）、CodeArts CloudWAF/参数/`top_p` 护栏、`/v1/messages` 顶层 `effort` + `adaptive` 思考、裸 `cch=` 清洗 |
| **多供应商核心母本** | [`iJetLi/dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) | 已同步至 2026-12-20：LobsterAI `40302` 受限隔离与续期 singleflight、Raccoon `iam/confirm`、ZCode `4.2.0` + CDN `GLM-5.4`、Qoder `1.1.79`、CodeArts UA/DPoP/TM 错误码、TRAE `session_id`/tools/`4011`、MiniMax `page_size=100`、ModelScope `.ai` 与僵尸模型过滤、OpenCode `/inference`、Cline 与 Loomy 更新 |
| **字节豆包工作（DoubaoWork）** | [`niyouqianma/doubaowork2api`](https://github.com/niyouqianma/doubaowork2api)<br>[`miaocell/magpie-doubao-work-auth`](https://github.com/miaocell/magpie-doubao-work-auth)<br>[`yyydsz/doubao2api`](https://github.com/yyydsz/doubao2api) | 已同步至 2026-12-17：Cookie 导入默认 web 档（`aid=497858`）、扫码 `2156` 频控可重试、`launch` 补齐 `web_id`/`ttwid`、`brief_list` + `/chat/` SSR `modeSelectData` 目录、工具调用桥接、SSE `10040/10000` 分离、HTTP 200 额度墙拦截、三接口额度聚合、只读签到（`requiresManual`） |
| **阿里 Qoder / QoderCN** | [`shuishuipingan/qoder2api-hub`](https://github.com/shuishuipingan/qoder2api-hub)<br>[`EchoPing07/Qoder-2API-Go`](https://github.com/EchoPing07/Qoder-2API-Go)<br>[`Zhengyuuuui/qoder2api`](https://github.com/Zhengyuuuui/qoder2api) | 已同步至 2026-12-17：`112`/`pricingUrl` 归额度族（不再误触发续期）、排队预算 300s 且不封顶单次等待、`Cosy-Version: 0.4.8`、国际版最小机器头重试 + 国内版 `/daily-check-in` 兜底 |
| **智谱 ZCode** | [`dengyie/zcode2api`](https://github.com/dengyie/zcode2api)<br>[`D3-vin/Zcode2Api`](https://github.com/D3-vin/Zcode2Api) | `v2.7.96` / `v1.1.5`（2026-12-16）：`4.2.0` 三段版本、CDN `GLM-5.4`、`3012` 分类 |
| **华为云 CodeArts** | [`HITZY2002/codearts2api`](https://github.com/HITZY2002/codearts2api)<br>[`hulibuld/dsh-get-it-for-free`](https://github.com/hulibuld/dsh-get-it-for-free) | `2026-12-20`：活动 ID `34`、`deepseek-v4.1-flash-1017`、`maas_type: benefit` 回退、CloudWAF/参数/`top_p` 护栏 |
| **字节 TRAE** | [`NextAgentX/qoder-trae-workbuddy-switch`](https://github.com/NextAgentX/qoder-trae-workbuddy-switch)<br>[`shuishuipingan/trae2api-hub`](https://github.com/shuishuipingan/trae2api-hub) | `2026-12-18` / `v1.11.0`：SOLO 通道扩展、下线模型过滤、`4011` 限流提示与轮换 |
| **阿里秒悟 Meoo** | [`rsfree/meoo2api`](https://github.com/rsfree/meoo2api)<br>[`LazyBonesLZY/meoo2api`](https://github.com/LazyBonesLZY/meoo2api) | `v0.0.27`（2026-11-23）：兼容网关模型白名单与 Cookie/AK 签到边界 |
| **Loomy / OpenCode / Gemini** | [`xingluoyuankong/loomy2api`](https://github.com/xingluoyuankong/loomy2api)<br>[`Nystic-Shadow/Opencode2api`](https://github.com/Nystic-Shadow/Opencode2api)<br>[`router-for-me/CLIProxyAPI`](https://github.com/router-for-me/CLIProxyAPI) | `2026-12-20`：Loomy `1214` wire ID（`1017` 下线）、OpenCode `/inference`、Gemini 流式 usage 兼容 |

第三方协议声明详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 使用边界

- 仅接入本人拥有且合法授权的账号。
- 严禁把同一套带一次性 OAuth `refreshToken` 的账号同时跑在多个开启自动续期的实例上（会互相吊销会话）。
- 严禁向公开仓库提交 `.env`、`data/router.db`、API 密钥或真实服务器隐私信息。
- 本项目基于 **[MIT License](./LICENSE)** 开源。网关本体、安卓「Token 助手」（`tools/android-token-helper/`）与 Root 模块版（`tools/root-token-module/`）全部开源，欢迎其他开源项目自由参考、借鉴与二次开发（保留版权与许可证声明即可）。
