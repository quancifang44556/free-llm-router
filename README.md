<div align="center">

# free-llm-router

**English | [简体中文](./README.zh-CN.md)**

**Aggregate 23 multi-provider LLM account pools into a single OpenAI + Anthropic compatible API gateway.**

Smart Routing · Cooldown & Failover · 11-128 Rescue & 6004 Fallback · SQLite Indexed Logs & Credit Ledger · Auto Check-in & Tasks · Image / Video / 3D / TTS·ASR / Web Search · Modern Web Console

![OpenAI & Anthropic Compatible](https://img.shields.io/badge/API-OpenAI%20%2B%20Anthropic-412991)
![23 Providers](https://img.shields.io/badge/Providers-23-orange)
![Local Release](https://img.shields.io/badge/Local-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933)
![Runtime](https://img.shields.io/badge/Runtime-Node.js%20%7C%20Cloudflare%20Workers-F38020)
![License MIT](https://img.shields.io/badge/License-MIT-blue)

</div>

> [!WARNING]
> **For personal use with your own authorized accounts only.** Bulk registration, account resale, or commercial API reselling are strictly unsupported. See [Usage Boundaries](#usage-boundaries).

![Admin Console: Providers & Accounts (Dark)](docs/screenshots/providers-dark.png)

## Table of Contents

- [Highlights](#highlights)
- [Supported Providers (23)](#supported-providers-23)
- [Quick Start](#quick-start)
  - [Option A: Local Desktop Edition (No Server Needed)](#option-a-local-desktop-edition-no-server-needed)
  - [Option B: VPS / NAS / Docker](#option-b-vps--nas--docker)
  - [Option C: Bare Node.js / Cloudflare Workers](#option-c-bare-nodejs--cloudflare-workers)
- [Client Integration](#client-integration)
- [Media, 3D, Audio & MCP](#media-3d-audio--mcp)
- [SQLite Storage & Observability](#sqlite-storage--observability)
- [Optional CN Egress Proxy](#optional-cn-egress-proxy)
- [API Reference](#api-reference)
- [Upstream References & Maintenance Index](#upstream-references--maintenance-index)
- [Usage Boundaries](#usage-boundaries)

---

## Highlights

### Gateway & Protocol Compatibility
- **Native OpenAI + Anthropic + Responses Entrypoints**: `/v1/models`, `/v1/balance-summary`, `/v1/chat/completions`, `/v1/responses`, `/v1/messages` (including `/v1/messages/count_tokens`), supporting streaming SSE, reasoning chains, vision inputs, and tool calling.
- **Strict Client Compatibility**: Synthesized trailing usage frames and passthrough SSE usage shells always include an empty placeholder delta (`choices: [{ index: 0, delta: {}, finish_reason: null }]`), eliminating `no choices in chunk` errors in strict clients.
- **`11-128` Progressive Content Rescue & LRU Cache**: When upstream triggers channel validation (`11-128` / `unapproved channel`), the gateway performs 3-stage progressive rescue (`split_system → strip_system → neutral_minimal`) under an independent budget without rotating accounts or triggering cooldowns, caching winning stages (30 min TTL / 1024 LRU).
- **`6004 / 14003` Model Fallback Chain**: Configurable per-model fallback maps (off by default, up to 3 hops, cycle-safe, abstract alias filtering, strictly enforcing sub-key model whitelists) with `X-FLR-Fallback-From` / `X-FLR-Served-Model` response headers and accurate model attribution.
- **Unified Exit-Aware Model Mapping & Aggregate Routing**: Map custom aliases (e.g. `claude-sonnet`, `coder-pro`) across available exits, or route `aggregate/<canonical-model>` across multiple providers with earliest-expiry priority and automatic cross-provider failover.
- **Outbound Sanitization & Auto-Continuation**: Repairs broken tool call pairings, normalizes tool schemas, strips client fingerprint noise, supports `AUTO_CONTINUATION=true` for truncated long outputs, and triggers deduplicated 60s background OAuth refresh on codeless HTTP 500s.

### Account Pool, Resilience & Anti-Risk
- **4-Dimensional Orthogonal State Machine**: Independently tracks account cooldown (`soft`/`hard`), per-model cooldown (`6004`/`14003`/`11102`), circuit breaker (`breakerUntil`), and degradation (`degradeUntil`), plus `needsRelogin` / `nonRenewable` / `refreshRevoked` diagnosis (`invalid_grant` stops useless background polling until re-login).
- **Zero-Cost Model Exemption**: Confirmed `0x` free models (including real-time `/v3/config` `x0.00` models) automatically bypass permanent credit locks and `hard` exhausted cooldowns.
- **WorkBuddy v2.5.2 Alignment**: International desktop identity upgraded to `5.11.7 / CLI 2.176.0` with `workbuddy-ai` client headers; automatic `deepseek-v4.1-flash` ↔ `-sg` live catalog adaptation; retired `hy3` & non-chat media models filtered; UTC+8 expiry timestamp parsing fixed.
- **Dynamic Task Pruning & Anti-Risk Cron**: Growth tasks dynamically prune unavailable/already-claimed tasks via `listTasks` (0 wasted requests for veteran accounts), check-ins retry transient failures (`5–10s` backoff), balance polling skips disabled/revoked accounts and throttles healthy accounts (`>= 2h`), and `cnTaskJitter` spreads CN daily check-ins across `08:00–10:00 UTC+8`.

### SQLite Native Indexing & Credit Ledger
- **Indexed `request_logs` Table**: Replaces legacy 200-entry JSON blob rewrites with single-row `INSERT`s supporting up to **10,000 logs**, indexed by `(realm, time)`, `(realm, model, time)`, and `(realm, uid, time)` for fast multi-dimensional filtering & pagination via `/admin/logs`.
- **Real Credit Ledger (`credit_snapshots` + `credit_usage_daily`)**: Automatically records balance snapshots and exposes `/admin/credits/analytics` to compute exact credits burned vs. earned (check-in rewards) per account plus empirical **credits per 100M tokens** per model. Starting in v2.3.22, per-request `usage.credit` (and `usage.credits`) is persisted to `request_logs` and aggregated by UTC+8 calendar day (`credit_usage_daily`, 30-day retention) and exposed at `GET /admin/credits/daily?date=YYYY-MM-DD` for **daily credit spend grouped by model or by account**, alongside snapshot-observed burn/gain/net so check-in rewards never cancel out pure inference spend. Visible in the panel under **Usage → Credit Usage (积分消耗)**.
- **Production SQLite Pragmas**: Node runtime automatically enables `WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `cache_size=16MB`, and `temp_store=MEMORY`.

---

## Supported Providers (23)

All 23 providers are implemented with **100% Web Standard APIs** (zero `node:*` dependencies in `src/providers/`), sharing the exact same codebase across Node.js and Cloudflare Workers.

| # | Provider ID | Platform | Auth / Import | Balance | Check-in / Tasks | Highlights |
|---:|---|---|---|---|---|---|
| 1 | `buddy` | CodeBuddy / WorkBuddy (CN) | Device Code / Paste JSON | Yes | Yes (Dynamic Pruning) | Default provider, full growth/checkin/travel tasks, 3D/TTS/ASR/Search |
| 2 | `workbuddy` | WorkBuddy (Global) | Device Code / Paste JSON | Yes | Yes (`intlDaily`) | `5.11.7` desktop identity, `-sg` live adaptation, Image/Video/3D |
| 3 | `doubaowork` | DoubaoWork (ByteDance) | QR Login / Cookie Import | Yes | Read-only Status | `0.01x` DeepSeek V4.1 Flash & Doubao 2.1 Lite, HTTP 200 quota-wall guard |
| 4 | `raccoon` | SenseTime Raccoon | WeChat QR / Import | Yes | Yes (+3000 login reward / daily manual guard) | `v1.3.0` + `box-agent` chat headers (device ID stripped), Kimi-K3 sampling clamp, `200009`/`1000007`/`100041` |
| 5 | `zcode` | Zhipu ZCode (`z.ai`) | Import / OAuth | Yes | — | `4.2.0` + 4.0 Desktop Context block, CDN `GLM-5.4` (512K/128K), `3012` guard |
| 6 | `qoder` | Alibaba Qoder (Global) | PKCE Device Code | Yes | Optional | COSY `1.1.79`, `chat`+`app` catalog (`QoDuck`/`HungerG`), prompt sanitization |
| 7 | `qodercn` | Alibaba Qoder (CN) | PKCE Device Code | Yes | Yes | Real CN catalog keys (`qfmodel`/`qmodel_38max`/`dfmodel`/`gmodel`) |
| 8 | `codearts` | Huawei Cloud CodeArts | Import / STS+DPoP | Yes | Yes (Act 34) | Official UA, DPoP `iat-60s`, CloudWAF/param guards, `top_p` check, 9.5 MiB image & context guards |
| 9 | `trae` | ByteDance TRAE SOLO (CN) | Import | Yes | Yes | `session_id` promo fix (`2001`), tool schema root `object` fix (`4027`), `4011` rate-limit retry |
| 10 | `minimax` | MiniMax Code (CN) | User Code / Import | Yes | Yes | `page_size=100` full credit package aggregation |
| 11 | `lobsterai` | Youdao LobsterAI | Import | Yes | Yes | Dynamic client version, `40302` restriction isolation, singleflight token refresh |
| 12 | `loomy` | iFlytek Loomy | SMS / WeChat QR | Yes | Yes | `deepseek-v4.1-flash-1214` wire ID normalization (`1017` retired) |
| 13 | `cline` | Cline (WorkOS) | User Code / `workos:` | Yes | — | Free models incl. `cline-free/minimax-m3.1-flash` (128K max tokens) |
| 14 | `opencode` | OpenCode Zen | Anonymous / API Key | — | — | Upgraded to `/inference` + `opencode/latest/2.1.1/cli` UA |
| 15 | `gemini` | Google Gemini / Code Assist | API Key (`AIza...`) / OAuth | — | — | Dual-track official OpenAI-compat + Cloud Code Assist |
| 16 | `modelscope` | ModelScope (CN / Intl) | Token (`ms-...`) | Yes | — | Filters 8 retired zombie models, `include_usage`, `.cn` & `.ai` regions |
| 17 | `meoo` | Alibaba Meoo | AK (`meoo_...`) / Cookie | Yes | Cookie / Read-only | Compatible gateway whitelist (`qwen3.6-plus`, `deepseek-v3.2`) |
| 18 | `qwenwork` | Alibaba QwenWork (CN) | PKCE Device Code | Yes | — | COSY `qoder_work` / `qwork` scene, official QwenWork system identity, no daily check-in API |
| 19 | `qwenwork-intl` | Alibaba QwenWork (Global) | PKCE Device Code | Yes | — | `gateway.qwenwork.ai` three-tier routing pool (`qwork-auto` / `qwork-advanced` / `qwork-ultimate`) |
| 20 | `comate` | Baidu Comate | Device Code / `comate:` | Yes | — | Zulu CLI protocol (`v2/conversation → task → execute`), XML/native tool-call bridge, inline image upload |
| 21 | `catpaw` | Meituan CatPaw | Browser Login / Import | Yes | — | `round → event → turn` SSE differential bridge, pre-stream balance gate, `X-Auth-Token` balance |
| 22 | `astudio` | iFlytek AStudio | Import (`astron-session.json`) | Yes | Yes | Responses → Chat SSE bridge, dual-pool points (general + Spark), daily login grant verification |
| 23 | `bailucode` | BAILU AI | Import (`sk-...` / Cookie JSON) | Yes | Yes | OpenAI-compatible gateway, portal-cookie Credits/Token quota, three daily check-in rewards (Cap captcha aware) |

> Note: Croli support was removed in v2.3.0 (provider, login flow, egress pool and UI).

---

## Quick Start

> **WorkBuddy CN (`buddy`) `X-Device-Token` note**: WorkBuddy CN requires an official `v3:` device token refreshed **every 3–4 minutes** (a one-time push is not durable), generated by the closed-source `native/turing-sdk` bundled in the official desktop WorkBuddy app (no Linux/ARM native build exists).
> - **Built-in Per-Account Device Token Provisioning (`Persona Broker`, Linux / Android chroot / Windows, opt-in)**: Pure-protocol per-account provisioning (no official WorkBuddy desktop/phone app or native `.so` required). Disabled by default; enable via `DEVICE_TOKEN_PERSONA_BROKER=1` or toggle in **Providers → `X-Device-Token` Details → Server Self-Generated (Persona)** (persisted config overrides env vars; `resetToEnv: true` restores env fallback). Each CN `buddy` account independently requests and persists its own `K28` (`cmd=8117`, TTL 4h, renewed when <20m remains) in `<dataDir>/persona-broker-state.json` (`0600`), refreshes `token_b`/`fKey` in memory only (`cmd=8123`), and re-signs `v3:` tokens locally every `180s` (`DEVICE_TOKEN_PERSONA_REFRESH_MS`, 30s–1h) into `<dataDir>/persona-device-tokens/<bareUid>.txt`.
>   - **Proxy reuse**: persisted `proxyUrl` (explicit `""` clears to direct) > `DEVICE_TOKEN_PERSONA_PROXY` (HTTP/HTTPS) > `CN_UPSTREAM_PROXY` (reused automatically so Turing & WorkBuddy share the same egress IP) > direct. Unsupported schemes such as `socks5://` or malformed proxy URLs trigger **Fail-Closed**: provisioning pauses with an explicit error instead of falling back to direct connections and drifting token-issuance IP away from chat egress IP.
>   - **Coexistence with `DEVICE_TOKEN_FILE`**: Uses a composite file reader — accounts with a generated Persona token read from `<dataDir>/persona-device-tokens/`, while unmanaged accounts continue using `DEVICE_TOKEN_FILE`.
>   - **Strict per-account isolation (`DEVICE_TOKEN_STRICT_ACCOUNT`, default `true`)**: Applies to managed CN accounts **once they hold a valid dedicated token** (or accounts with an existing per-account push record). Until an account's first dedicated token is generated, it keeps using its existing token sources (no bare window right after enabling the switch). Once protected, if its dedicated token becomes missing/expired it **omits `X-Device-Token`** rather than falling back to global push, shared single file, credential token, or static `DEVICE_TOKEN`. Global (`workbuddy`) accounts are unaffected.
>   - **Account selection**: Defaults to read-only auto-discovery of active CN `buddy` accounts from the pool (no upstream API calls); optionally set `DEVICE_TOKEN_PERSONA_UIDS=uid1,uid2` to restrict to a whitelist. Admin endpoints (Bearer master key only, desensitized — never exposes full K28 / `token_b` / `v3:`): `GET /admin/device-token/persona`, `POST /admin/device-token/persona/refresh` (409 while busy), `POST /admin/device-token/persona/config`.
> - **On Windows (easiest, zero-config auto-refresh)**: **You MUST install the Domestic CN WorkBuddy from https://www.workbuddy.cn (NOT the global `workbuddy.ai` edition).** **Install only — no need to open the app or sign in, and do not uninstall it.** The gateway automatically checks common paths and the Windows registry (including custom install drives) for `native/turing-sdk` and refreshes the in-memory token every 4 minutes; if only the global edition is installed, the panel explicitly reports it. If installed after starting the gateway, click **"Refresh"** in the panel (no restart needed). For portable/unzipped installs, set `DEVICE_TOKEN_SDK_DIR` in `.env`.
> - **Linux / Docker / ARM64 / Android chroot**: No WorkBuddy installation needed on the gateway host. On **any Windows machine with Domestic CN WorkBuddy (`www.workbuddy.cn`) installed**, run the bundled `scripts/device-token/generate.cjs --sdk "<sdk-dir>" --push "http://<host>:11451" --api-key "<API_KEY>" --ttl 900` on a 3–4 minute schedule (or feed `DEVICE_TOKEN_FILE` via Wine).
> - **International WorkBuddy & all other 21 providers**: Require neither WorkBuddy installation nor this token.
> - **Android-only phone (no PC, root-free Token Helper APK, MIT open source)**: **Official WorkBuddy must remain installed on the phone** (the ~65 KB helper calls the official domestic Turing library `libturingbase.so` directly from the installed WorkBuddy APK; **official WorkBuddy does NOT need to be opened or logged into, and the Token Helper itself requires no login either** — do not uninstall WorkBuddy). Download `free-llm-router-token-helper-v1.0.4.apk` from Releases. Enter your gateway URL and `API_KEY` and turn on auto-refresh (default every 180s, dynamic `ttl_seconds = max(1800, interval×3)`, up to 64 KiB tokens) to push full domestic `v3:` tokens (~1100–1600 chars) — either to a local chroot gateway (`http://127.0.0.1:11451`), a PC gateway on the same LAN (`http://192.168.x.x:11451`), or a remote server. Keep-alive relies on foreground service + `AlarmManager` + boot receiver; **on MIUI / OriginOS / ColorOS / HarmonyOS you must also manually allow battery-optimization exemption and autostart** (in-app shortcuts provided) and lock the app in recent tasks — never force-stop it. If any CN account in your gateway was previously revoked, re-scan its WeChat QR code once in the panel after the first successful push. Completely independent of Windows `generate.cjs` / Wine file provisioning (note: if `DEVICE_TOKEN_FILE` is set, file read takes priority over global push). Source code for study by other open-source projects: [`tools/android-token-helper/`](./tools/android-token-helper).
> - **Rooted phones (Root Module with WebUI, by Coolapk @Enki_Ng, MIT open source)**: Download `free-llm-router-token-root-module-v1.0.2.zip` from Releases and flash it in KernelSU / KSU Next / SukiSU (built-in WebUI) or Magisk / APatch (`action.sh` + command-line helper). It embeds a tiny headless worker component (`com.free.llmrouter.wkroot`, v1.0.2, completely separate from the Token Helper APK) with `ELAPSED_REALTIME_WAKEUP` RTC wake alarms, wall-clock drift checks, dynamic TTL (`max(1800, interval×3)`), 64 KiB token support, stdin streaming `pm install -S`, and SELinux MCS-preserving `chcon`. Doze whitelist and background appops are granted automatically — **no need to manually allow autostart/battery optimization or lock recents**, and **official WorkBuddy still only needs to stay installed (no launch, no login, do not freeze/uninstall)**. Uses `SKIPMOUNT=true` (zero `/system` mount, no SELinux or system-property changes). Source & API contract docs: [`tools/root-token-module/`](./tools/root-token-module).

### Option A: Local Desktop Edition (No Server Needed)

1. Install **Node.js 22.13+** (uses native `node:sqlite`, zero native compilation required).
2. Download `free-llm-router-local-vX.Y.Z.zip` from [GitHub Releases](https://github.com/NandaNg314/free-llm-router/releases) and extract.
3. Launch:
   - **Windows**: Double-click `start-windows.bat`
   - **macOS / Linux**: `chmod +x start-mac-linux.sh && ./start-mac-linux.sh`
4. The console opens automatically in your browser and prints the login password. To upgrade later without losing data or `.env`, run `update-windows.bat` / `./update-mac-linux.sh` (or drag the new `.zip` onto `update-windows.bat`).

### Option B: VPS / NAS / Docker (x86_64 & ARM64 / aarch64)

All `x86_64` (amd64) and **`arm64` (aarch64)** Linux hosts are supported (Oracle A1, Raspberry Pi 4/5, RK3588, ARM NAS, and **Android chroot Ubuntu 24.04**).

**1. Docker (builds natively for `linux/amd64` or `linux/arm64`)**

```bash
git clone https://github.com/NandaNg314/free-llm-router.git
cd free-llm-router
npm install --legacy-peer-deps
npm run build:web
npm run build:node

# Create .env (do NOT overwrite an existing production .env)
printf 'API_KEY=sk-your-admin-key\n' > .env
chmod 600 .env

# Build image for the host architecture and start
docker compose up -d --build
```

You can also skip building `server.mjs` on the device: download `server.mjs` from Releases into `dist/server.mjs` and run `bash run.sh --rebuild-image` (directory-mounted `dist/`, supports online self-update).

**2. ARM64 Bare Metal / Android chroot Ubuntu 24.04 (No Docker, No systemd)**

Download `free-llm-router-android-chroot-arm64-vX.Y.Z.tar.gz` from [GitHub Releases](https://github.com/NandaNg314/free-llm-router/releases) (preserves `0755` exec bits) and run inside your chroot Ubuntu 24.04 root shell:

```bash
mkdir -p /opt/free-llm-router
tar -xzf free-llm-router-android-chroot-arm64-v*.tar.gz -C /opt/free-llm-router --strip-components=1
cd /opt/free-llm-router

# Start in background (auto-installs official Node 22.21.1 linux-arm64 into .runtime/ if system Node < 22.13)
./start-android-chroot.sh start
cat .env | grep API_KEY   # Print panel login password
```

Open `http://127.0.0.1:11451/panel/` in your browser.

- Commands: `./start-android-chroot.sh {start|start-fg|stop|restart|status|logs}`.
- **Android chroot hardening**: auto-repairs missing/loopback-only `/etc/resolv.conf` (backed up first; override via `FLR_DNS_SERVERS`), auto-installs `curl` via `apt-get` when missing on minimal `ubuntu:24.04` rootfs (use `FLR_APT_MIRROR=https://mirrors.aliyun.com/ubuntu` for China mirror ports), refuses `/sdcard` data paths (FUSE cannot handle SQLite WAL or atomic rename), and supports the panel's online self-update via `bootstrap-server.mjs` watchdog. For Android 12+ background phantom-process killing, disable *"Disable child process limits"* in Developer Options or run `settings put global settings_enable_monitor_phantom_procs false`.

### Option C: Bare Node.js (x86_64 / ARM64) / Cloudflare Workers

```bash
# Bare Node.js (single-file bundle, zero runtime npm dependencies)
PORT=11451 API_KEY=sk-your-admin-key AUTO_TASK_CRON=true node dist/server.mjs

# Cloudflare Workers (Durable Object SQLite)
npm run build:check
npm run deploy
```

---

## Client Integration

Point any OpenAI- or Anthropic-compatible client (Claude Code, OpenCode, Codex CLI, Cursor, Cline, Cherry Studio, AstrBot, etc.) to your instance:

- **OpenAI Base URL**: `http://127.0.0.1:11451/v1` (or `https://your-domain/v1`)
- **Anthropic Base URL**: `http://127.0.0.1:11451` (uses `/v1/messages`)
- **Auth Header**: `Authorization: Bearer <API_KEY or sub-key>` or `x-api-key: <key>`
- **Model Naming**:
  - Bare model name → defaults to `buddy` (e.g. `deepseek-v4.1-flash`)
  - Explicit provider → `<provider>/<model>` (e.g. `workbuddy/kimi-k3`, `doubaowork/seed-lite-7b`, `zcode/GLM-5.4`)
  - Cross-provider aggregate → `aggregate/deepseek-v4-1-flash`, `aggregate/auto`
  - Unified aliases → custom aliases defined in **Config → Unified Model Mapping**

---

## Media, 3D, Audio & MCP

- **Images**: `POST /v1/images/generations`, `POST /v1/images/edits` (JSON and OpenAI SDK multipart; global `hy-image-3.5`, CN `hunyuan-image-alpha` / edit auto-maps to `hunyuan-image-alpha-edit`; supports `response_format=b64_json`)
- **Videos**: `POST /v1/videos/generations`, `POST /v1/videos/tasks`
- **Hunyuan 3D**: `POST /v1/3d/generations`, `POST /v1/3d/tasks`, `GET /v1/3d/:jobId` (`GLB` / `OBJ` / `FBX` / `STL` / `USDZ`)
- **Audio**: `POST /v1/audio/speech` (TTS), `POST /v1/audio/transcriptions` (ASR)
- **Web Search & Fetch**: `POST /v1/search`, `POST /v1/fetch`, plus pseudo-models `wb-search` / `wb-fetch` / `wb-search-fetch` and automatic Anthropic/Responses web tool injection
- **MCP Endpoint**: `/mcp` exposing 8 built-in tools for MCP-compatible agents

---

## SQLite Storage & Observability

- **Unified Schema (`src/store/db.ts`)**: `accounts`, `credentials` (AES-GCM encrypted), `sessions`, `task_progress`, `login_sessions`, `request_logs` (10,000-row indexed table), `credit_snapshots` (30-day credit delta ledger), and `credit_usage_daily` (30-day per-day × model × account credit totals).
- **Log Filtering & Pagination**:
  ```http
  GET /admin/logs?realm=cn&limit=100&offset=0&model=glm-5.4&status=error&q=6004
  ```
- **Credit Burn Analytics & Per-100M-Token Cost**:
  ```http
  GET /admin/credits/analytics?realm=cn&days=1
  ```
  Returns per-account `{ startCredits, endCredits, burned, gained, netDelta }` and per-model `creditsPer100MTokens`.

---

## Optional CN Egress Proxy

When hosting on an overseas VPS with both global (`workbuddy.ai`) and CN (`workbuddy.cn`) accounts, you can isolate CN outbound traffic through a domestic HTTP CONNECT proxy (e.g., an encrypted SSH local tunnel to a domestic node) while keeping global traffic direct:

```bash
CN_UPSTREAM_PROXY=http://127.0.0.1:18118
```

Only `*.workbuddy.cn`, `*.codebuddy.cn`, `copilot.tencent.com`, and `acc.tencent.com` traverse `CN_UPSTREAM_PROXY`; international endpoints and loopback requests remain completely direct.

---

## API Reference

| Category | Endpoints |
|---|---|
| **Data Plane** | `GET /v1/models`, `GET /v1/balance-summary`, `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages`, `POST /v1/messages/count_tokens` |
| **Media & Tools** | `/v1/images/*`, `/v1/videos/*`, `/v1/3d/*`, `/v1/audio/*`, `/v1/search`, `/v1/fetch`, `/v1/tools/search`, `/v1/tools/fetch`, `/mcp` |
| **Admin & Ops** | `/admin/accounts`, `/admin/accounts/balance`, `/admin/packages`, `/admin/logs`, `/admin/credits/analytics`, `/admin/credits/daily`, `/admin/config/gateway-middleware`, `/admin/device-token`, `/admin/usage`, `/admin/apikeys`, `/admin/config/routing`, `/admin/config/unified-models`, `/admin/permanent-locks`, `/admin/checkin/all`, `/admin/campaign` |
| **Health** | `GET /health`, `GET /healthz`, `GET /version` |

---

## Upstream References & Maintenance Index

This project tracks protocol specifications and community best practices from the following open-source repositories. Maintaining this index simplifies future upstream audits and protocol updates:

| Provider / Module | Upstream Reference Repository | Sync Baseline / Focus |
|---|---|---|
| **WorkBuddy / Buddy / Gateway / Raccoon** | [`niyouqianma/workbuddy2api-hub`](https://github.com/niyouqianma/workbuddy2api-hub) | Synced to `v2.8.1` (2026-12-20): `5.11.7` intl headers, `11-128` 3-stage rescue, `6004` fallback chain, Raccoon `v1.3.0` + `box-agent` (strip device ID on chat, Kimi-K3 sampling clamp, `200009`/`1000007`/`100041`, `points<=0` bill skip), CodeArts CloudWAF/param/`top_p` guards, `/v1/messages` top-level `effort` + `adaptive` thinking, bare `cch=` strip |
| **Multi-Provider Core Hub** | [`iJetLi/dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) | Synced 2026-12-20: LobsterAI `40302` restriction isolation + singleflight refresh, Raccoon `iam/confirm`, ZCode `4.2.0` + CDN `GLM-5.4`, Qoder `1.1.79`, CodeArts UA/DPoP/TM codes, TRAE `session_id`/tools/`4011` fix, MiniMax `page_size=100`, ModelScope `.ai` & retired list, OpenCode `/inference`, Cline & Loomy updates |
| **DoubaoWork (豆包工作)** | [`niyouqianma/doubaowork2api`](https://github.com/niyouqianma/doubaowork2api)<br>[`miaocell/magpie-doubao-work-auth`](https://github.com/miaocell/magpie-doubao-work-auth)<br>[`yyydsz/doubao2api`](https://github.com/yyydsz/doubao2api) | Synced 2026-12-17: web default (`aid=497858`), QR `2156` rate-limit retry, `launch` context enrichment (`web_id`/`ttwid`), `brief_list` + `/chat/` SSR `modeSelectData` catalog, tool-call bridge, SSE `10040/10000` parsing, HTTP 200 quota-wall guard, 3-endpoint balance, read-only check-in (`requiresManual`) |
| **Qoder / QoderCN** | [`shuishuipingan/qoder2api-hub`](https://github.com/shuishuipingan/qoder2api-hub)<br>[`EchoPing07/Qoder-2API-Go`](https://github.com/EchoPing07/Qoder-2API-Go)<br>[`Zhengyuuuui/qoder2api`](https://github.com/Zhengyuuuui/qoder2api) | Synced 2026-12-17: `112`/`pricingUrl` billing classification (no spurious refresh), queue budget 300s without per-wait cap, `Cosy-Version: 0.4.8`, intl minimal machine headers + CN `/daily-check-in` fallback |
| **ZCode** | [`dengyie/zcode2api`](https://github.com/dengyie/zcode2api)<br>[`D3-vin/Zcode2Api`](https://github.com/D3-vin/Zcode2Api) | `v2.7.96` / `v1.1.5` (2026-12-16): `4.2.0` semver, `GLM-5.4` CDN config, `3012` classification |
| **CodeArts** | [`HITZY2002/codearts2api`](https://github.com/HITZY2002/codearts2api)<br>[`hulibuld/dsh-get-it-for-free`](https://github.com/hulibuld/dsh-get-it-for-free) | `2026-12-20`: Activity ID `34`, `deepseek-v4.1-flash-1017`, `maas_type: benefit` fallback, CloudWAF/param/`top_p` guards |
| **TRAE** | [`NextAgentX/qoder-trae-workbuddy-switch`](https://github.com/NextAgentX/qoder-trae-workbuddy-switch)<br>[`shuishuipingan/trae2api-hub`](https://github.com/shuishuipingan/trae2api-hub) | `2026-12-18` / `v1.11.0`: SOLO channels, offline model filtering, `4011` rate-limit hint & rotation |
| **Meoo** | [`rsfree/meoo2api`](https://github.com/rsfree/meoo2api)<br>[`LazyBonesLZY/meoo2api`](https://github.com/LazyBonesLZY/meoo2api) | `v0.0.27` (2026-11-23): Compatible gateway model whitelist & Cookie vs. AK check-in boundary |
| **Loomy / OpenCode / Gemini** | [`xingluoyuankong/loomy2api`](https://github.com/xingluoyuankong/loomy2api)<br>[`Nystic-Shadow/Opencode2api`](https://github.com/Nystic-Shadow/Opencode2api)<br>[`router-for-me/CLIProxyAPI`](https://github.com/router-for-me/CLIProxyAPI) | `2026-12-20`: Loomy `1214` wire ID (`1017` retired), OpenCode `/inference`, Gemini SSE usage compatibility |

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for license attributions.

---

## Usage Boundaries

- Only connect accounts you own and have authorized.
- Do not run multiple instances with auto-refresh enabled on the same OAuth refresh token (single-use rotation will revoke the other instance).
- Never commit `.env`, `data/router.db`, API keys, or private credentials to public repositories.
- Released under the **[MIT License](./LICENSE)**. Both the gateway, the Android Token Helper (`tools/android-token-helper/`) and the Root Token Module (`tools/root-token-module/`) are fully open source — other open-source projects are welcome to study, reference, or adapt the code with attribution.
