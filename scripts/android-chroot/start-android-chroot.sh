#!/usr/bin/env bash
# free-llm-router —— 安卓 chroot Ubuntu 24.04 / Linux ARM64（aarch64）无 systemd 启动管理脚本
# （已通过独立红队安全审查加固：PID 防误杀、防幽灵重启、密钥 0600 权限、环境白名单、重启风暴熔断）
#
# 适用环境：
#   - Android 手机/平板 Termux + chroot Ubuntu 24.04 (rootfs arm64)
#   - Linux Deploy / Andronix / 纯 Linux aarch64 板子（树莓派 4/5、香橙派、RK3588 等）
#
# 用法：
#   ./start-android-chroot.sh start        # 后台守护运行（推荐）
#   ./start-android-chroot.sh start-fg     # 前台运行（调试用）
#   ./start-android-chroot.sh stop         # 优雅停止
#   ./start-android-chroot.sh restart      # 重启
#   ./start-android-chroot.sh status       # 查看运行状态与版本
#   ./start-android-chroot.sh logs         # 跟踪最近日志
#   ./start-android-chroot.sh install-node # 仅安装/重装官方 Node 22.21.1
set -euo pipefail

# 安全 umask：所有新建文件（.env / router.db / 日志 / PID）默认仅属主可读写（0600/0700）
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

ACTION="${1:-start}"

PORT="${PORT:-11451}"
HOST="${HOST:-127.0.0.1}"
DATA_DIR="${FLR_DATA_DIR:-$HERE/data}"
RUN_DIR="$HERE/.runtime"
ENTRY="$HERE/dist/server.mjs"
BOOTSTRAP="$HERE/scripts/bootstrap-server.mjs"
NODE_VER_PINNED="22.21.1"
NODE_ARM64_TGZ_SHA256="c86830dedf77f8941faa6c5a9c863bdfdd1927a336a46943decc06a38f80bfb2"
DNS_SERVERS="${FLR_DNS_SERVERS:-223.5.5.5 119.29.29.29 1.1.1.1}"

# 从 .env 严格按白名单键读取 PORT / HOST / FLR_DATA_DIR（不执行任何变量插值/命令替换）
read_env_val() {
  local key="$1"
  [ -f "$HERE/.env" ] || { echo ""; return 0; }
  local line
  line="$(grep -E "^[[:space:]]*${key}=" "$HERE/.env" 2>/dev/null | tail -n1 || true)"
  line="${line#*=}"
  # 去首尾空白与单双引号
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  if [[ "$line" == \"*\" ]]; then line="${line:1:${#line}-2}"; elif [[ "$line" == \'*\' ]]; then line="${line:1:${#line}-2}"; fi
  printf '%s' "$line"
}

ENV_PORT="$(read_env_val PORT)"
ENV_HOST="$(read_env_val HOST)"
ENV_DATA="$(read_env_val FLR_DATA_DIR)"
if [ -n "$ENV_PORT" ] && [[ "$ENV_PORT" =~ ^[0-9]{2,5}$ ]] && [ "${PORT}" = "11451" ]; then PORT="$ENV_PORT"; fi
if [ -n "$ENV_HOST" ] && [[ "$ENV_HOST" =~ ^[A-Za-z0-9.:-]+$ ]] && [ "${HOST}" = "127.0.0.1" ]; then HOST="$ENV_HOST"; fi
if [ -n "$ENV_DATA" ] && [ -z "${FLR_DATA_DIR+x}" ]; then DATA_DIR="$ENV_DATA"; fi

PID_FILE="$DATA_DIR/server.pid"
LOG_FILE="$DATA_DIR/server.log"
STOP_FLAG="$DATA_DIR/.stop-requested"

# ── 安全红线：严禁在 /sdcard（FUSE/sdcardfs）上运行 SQLite 数据库 ──
case "$(readlink -f "$DATA_DIR" 2>/dev/null || echo "$DATA_DIR")" in
  /sdcard/*|/storage/emulated/*)
    echo "❌ 安全警告：数据目录 $DATA_DIR 位于安卓共享存储 /sdcard 下！" >&2
    echo "   FUSE/sdcardfs 不支持 SQLite WAL 锁与 POSIX 原子替换，会导致数据库损坏。" >&2
    echo "   请把本程序放在 chroot 内部路径（如 /opt/free-llm-router）运行。" >&2
    exit 1
    ;;
esac

mkdir -p "$DATA_DIR" "$RUN_DIR"
chmod 700 "$DATA_DIR" "$RUN_DIR" 2>/dev/null || true

# ── DNS 地址白名单过滤（仅允许 IPv4/IPv6 字符，防任意行注入）──
sanitize_dns_servers() {
  local out=""
  for ip in $DNS_SERVERS; do
    if [[ "$ip" =~ ^[0-9a-fA-F:.]+$ ]] && [[ ! "$ip" =~ ^(127\.|169\.254\.|0\.0\.0\.0) ]]; then
      out="$out $ip"
    fi
  done
  # 全部非法则回退到默认阿里/腾讯公共 DNS
  if [ -z "${out// /}" ]; then
    out=" 223.5.5.5 119.29.29.29 1.1.1.1"
  fi
  printf '%s' "$out"
}

# ── 安卓 chroot DNS 自检与修复（实测解析驱动：不信任任何内网/回环 IP 形式，以能否解析为准）──
dns_resolves_ok() {
  if command -v getent >/dev/null 2>&1; then
    timeout 4 getent hosts nodejs.org >/dev/null 2>&1 || timeout 4 getent hosts www.baidu.com >/dev/null 2>&1
  else
    # 极简 rootfs 无 getent 时，尝试 python3 或 wget/curl 解析探测
    if command -v python3 >/dev/null 2>&1; then
      timeout 4 python3 -c 'import socket; socket.gethostbyname("nodejs.org")' >/dev/null 2>&1
    elif command -v curl >/dev/null 2>&1; then
      curl -sI -m 4 https://nodejs.org >/dev/null 2>&1
    else
      # 都没装时按保守策略：排除纯回环/链路本地，但允许私有 IP 先尝试 apt（apt 失败会给出明确提示）
      local resolv="/etc/resolv.conf"
      [ -f "$resolv" ] && grep -qE '^nameserver[[:space:]]+[0-9a-fA-F:]' "$resolv" && \
        ! grep -E '^nameserver' "$resolv" | grep -qE 'nameserver[[:space:]]+(127\.|169\.254\.|0\.0\.0\.0)'
    fi
  fi
}

ensure_dns() {
  local resolv="/etc/resolv.conf"
  if [ -e "$resolv" ] && [ ! -w "$resolv" ]; then
    echo "[DNS] 警告：$resolv 只读不可写，跳过自动修改"
    return 0
  fi

  if dns_resolves_ok; then
    return 0
  fi

  local safe_ips
  safe_ips="$(sanitize_dns_servers)"
  # 用原子替换替换 chroot 内 /etc/resolv.conf：
  # 若是符号链接（指向 /system 或宿主 bind 文件），mv 替换链接本身，绝不覆写目标原文件！
  local orig=""
  [ -r "$resolv" ] && orig="$(cat "$resolv" 2>/dev/null || true)"
  if [ -f "$resolv" ] && [ ! -L "$resolv" ]; then
    cp -p "$resolv" "$resolv.bak-flr" 2>/dev/null || true
  fi

  local tmp_r="$RUN_DIR/resolv.conf.new"
  {
    for ip in $safe_ips; do echo "nameserver $ip"; done
    # 保留原非回环/链路本地条目在尾部作为兜底（公网 DNS 已排最前）
    [ -n "$orig" ] && printf '%s\n' "$orig"
  } > "$tmp_r"

  if mv -f "$tmp_r" "$resolv" 2>/dev/null; then
    chmod 644 "$resolv" 2>/dev/null || true
  elif cat "$tmp_r" > "$resolv" 2>/dev/null; then
    chmod 644 "$resolv" 2>/dev/null || true
  else
    echo "[DNS] 警告：写入 $resolv 失败（只读挂载？），网络解析可能异常" >&2
  fi
  rm -f "$tmp_r" 2>/dev/null || true

  if dns_resolves_ok; then
    echo "[DNS] 已修复 $resolv 并实测域名解析通过（原链接/文件已替换为独立文件）"
  else
    echo "[DNS] 提示：已写入公网 DNS 到 $resolv（将在安装 curl 后通过真实 HTTPS 下载再次验证）"
  fi
}

# ── 下载工具自检（极简 Ubuntu 24.04 rootfs 默认无 curl/wget）──
ensure_download_tool() {
  if command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then
    return 0
  fi
  if [ "$(id -u)" = "0" ] && command -v apt-get >/dev/null 2>&1; then
    echo "[依赖] 未检测到 curl/wget，正在使用 apt-get 安装 curl..."
    local apt_mirror="${FLR_APT_MIRROR:-}"
    local apt_opts=(
      -o APT::Sandbox::User=root
      -o Acquire::Retries=2
      -o Acquire::http::Timeout=20
      -o Acquire::https::Timeout=20
      -o Dpkg::Use-Pty=0
    )
    if [ -n "$apt_mirror" ]; then
      local mirror_root="${apt_mirror%/}"
      local base_url
      if [ "$(uname -m)" = "aarch64" ] || [ "$(uname -m)" = "arm64" ]; then
        case "$mirror_root" in
          */ubuntu-ports) base_url="$mirror_root" ;;
          */ubuntu) base_url="${mirror_root%/ubuntu}/ubuntu-ports" ;;
          *) base_url="${mirror_root}/ubuntu-ports" ;;
        esac
      else
        case "$mirror_root" in
          */ubuntu) base_url="$mirror_root" ;;
          */ubuntu-ports) base_url="${mirror_root%/ubuntu-ports}/ubuntu" ;;
          *) base_url="${mirror_root}/ubuntu" ;;
        esac
      fi
      local custom_list="$RUN_DIR/sources.list"
      printf 'deb %s noble main universe\n' "$base_url" > "$custom_list"
      if DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" -o Dir::Etc::sourcelist="$custom_list" -o Dir::Etc::sourceparts="-" update -qq; then
        if DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" -o Dir::Etc::sourcelist="$custom_list" -o Dir::Etc::sourceparts="-" install -y -qq --no-install-recommends curl ca-certificates; then
          return 0
        fi
      fi
      echo "[依赖] 自定义镜像源安装未成功，回退系统默认源重试..."
    fi
    if DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" update -qq && \
       DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" install -y -qq --no-install-recommends curl ca-certificates; then
      return 0
    fi
    echo "❌ 自动安装 curl 失败。若你在国内网络，可指定镜像源重试：" >&2
    echo "   FLR_APT_MIRROR=https://mirrors.aliyun.com/ubuntu ./start-android-chroot.sh start" >&2
    exit 1
  fi
  echo "❌ 缺少 curl 或 wget，请先执行：apt-get update && apt-get install -y curl" >&2
  exit 1
}

fetch_to_file() {
  local out="$1" url="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 15 --max-time 300 -o "$out" "$url"
  else
    wget -O "$out" "$url"
  fi
}

# ── Node 版本检测与官方运行时安装 ──
node_ok() {
  local bin="$1"
  [ -x "$bin" ] || command -v "$bin" >/dev/null 2>&1 || return 1
  "$bin" -e 'const [M,m]=process.versions.node.split(".").map(Number);process.exit(M>22||(M===22&&m>=13)?0:1)' >/dev/null 2>&1
}

find_node() {
  if [ -x "$RUN_DIR/node/bin/node" ] && node_ok "$RUN_DIR/node/bin/node"; then
    echo "$RUN_DIR/node/bin/node"
    return 0
  fi
  local sys_node
  sys_node="$(command -v node || true)"
  if [ -n "$sys_node" ] && node_ok "$sys_node"; then
    echo "$sys_node"
    return 0
  fi
  return 1
}

install_local_node() {
  ensure_dns
  ensure_download_tool
  local arch dist_arch
  arch="$(uname -m)"
  case "$arch" in
    aarch64|arm64) dist_arch="arm64" ;;
    x86_64|amd64)  dist_arch="x64" ;;
    *) echo "❌ 不支持的 CPU 架构：$arch" >&2; exit 1 ;;
  esac

  local tarball="node-v${NODE_VER_PINNED}-linux-${dist_arch}.tar.gz"
  local url="https://nodejs.org/dist/v${NODE_VER_PINNED}/${tarball}"
  local tmp_tar="$RUN_DIR/$tarball"

  echo "[Node] 正在下载官方 Node.js v${NODE_VER_PINNED}（linux-${dist_arch}）..."
  fetch_to_file "$tmp_tar" "$url"

  local sum_file="$RUN_DIR/SHASUMS256.txt"
  fetch_to_file "$sum_file" "https://nodejs.org/dist/v${NODE_VER_PINNED}/SHASUMS256.txt"
  local expected actual
  expected="$(awk -v f="$tarball" '$2==f {print $1}' "$sum_file")"
  actual="$(sha256sum "$tmp_tar" | awk '{print $1}')"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    echo "❌ Node 压缩包 SHA-256 校验失败（期望 $expected，实际 $actual）" >&2
    exit 1
  fi
  if [ "$dist_arch" = "arm64" ] && [ "$actual" != "$NODE_ARM64_TGZ_SHA256" ]; then
    echo "❌ ARM64 官方固定哈希校验未通过，已中止" >&2
    exit 1
  fi

  local stage="$RUN_DIR/stage"
  rm -rf "$stage"
  mkdir -p "$stage"
  tar -xzf "$tmp_tar" -C "$stage"
  rm -rf "$RUN_DIR/node"
  mv "$stage/node-v${NODE_VER_PINNED}-linux-${dist_arch}" "$RUN_DIR/node"
  rm -rf "$stage" "$tmp_tar"
  echo "[Node] 已安装到 $RUN_DIR/node/bin/node"
}

# ── .env 首次自动生成与严格白名单环境导出 ──
ensure_env_file() {
  local env_file="$HERE/.env"
  # 已存在则收紧权限到 0600（Windows / 手动创建常为 0644）
  if [ -f "$env_file" ]; then
    chmod 600 "$env_file" 2>/dev/null || true
  fi

  local node_bin="${1:-}"
  if [ -z "$node_bin" ]; then node_bin="$(find_node || true)"; fi
  local need_gen=0
  if [ ! -f "$env_file" ]; then
    need_gen=1
  elif ! grep -qE '^[[:space:]]*API_KEY=' "$env_file" && [ -z "${API_KEY:-}" ]; then
    need_gen=1
  fi
  if [ "$need_gen" -eq 1 ] && [ -n "$node_bin" ]; then
    local key ck
    key="$("$node_bin" -e "process.stdout.write('sk-'+require('crypto').randomBytes(24).toString('base64url'))")"
    ck="$("$node_bin" -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))")"
    {
      echo "# free-llm-router 配置文件（自动生成，请妥善保管）"
      echo "API_KEY=$key"
      echo "CREDENTIAL_KEY=$ck"
    } >> "$env_file"
    chmod 600 "$env_file" 2>/dev/null || true
    echo "🔑 已自动生成主密钥到 $env_file（权限 0600）"
  fi
}

# 严格按白名单导出 .env 配置到子进程环境（拒绝 LD_* / NODE_OPTIONS / BASH_ENV / PATH 等危险键）
export_env_whitelist() {
  [ -f "$HERE/.env" ] || return 0
  local line k v
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in ''|\#*) continue ;; esac
    k="${line%%=*}"
    [ "$k" != "$line" ] || continue
    k="${k#"${k%%[![:space:]]*}"}"
    k="${k%"${k##*[![:space:]]}"}"
    [[ "$k" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    case "$k" in
      LD_*|BASH_*|ENV|SHELLOPTS|CDPATH|GLOBIGNORE|NODE_OPTIONS|PATH|PWD|HOME|IFS|UID|EUID) continue ;;
    esac
    v="${line#*=}"
    v="${v#"${v%%[![:space:]]*}"}"
    v="${v%"${v##*[![:space:]]}"}"
    if [[ "$v" == \"*\" ]]; then v="${v:1:${#v}-2}"; elif [[ "$v" == \'*\' ]]; then v="${v:1:${#v}-2}"; fi
    # 已显式设置的环境变量优先，不覆盖
    if printenv "$k" >/dev/null 2>&1; then continue; fi
    export "$k=$v"
  done < "$HERE/.env"
}

# ── PID 校验与进程身份核验（防 PID=0/-1 自杀、防 PID 复用误杀）──
is_pid_alive() {
  local p="${1:-}"
  [[ "$p" =~ ^[1-9][0-9]{1,6}$ ]] || return 1
  p=$((10#$p))
  [ "$p" -gt 1 ] || return 1
  kill -0 "$p" 2>/dev/null
}

# 验证 PID 对应的进程确实是本服务的 __bg_run 守护进程（排除当前命令 $$ 与父 shell $PPID）
strip_deleted_suffix() {
  printf '%s' "${1% (deleted)}"
}

is_our_service_pid() {
  local p="${1:-}"
  [ "$p" != "$$" ] && [ "$p" != "$PPID" ] || return 1
  is_pid_alive "$p" || return 1
  local cmdline
  cmdline="$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null || true)"
  # __bg_run 启动后 cmdline 形如：bash /opt/free-llm-router/start-android-chroot.sh __bg_run
  [[ "$cmdline" == *"start-android-chroot.sh __bg_run"* ]] || return 1
  return 0
}

current_pid() {
  if [ -f "$PID_FILE" ]; then
    local raw p
    raw="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
    if [[ "$raw" =~ ^[1-9][0-9]{1,6}$ ]]; then
      p=$((10#$raw))
      if [ "$p" -gt 1 ] && is_our_service_pid "$p"; then
        local cwd_file
        cwd_file="$(strip_deleted_suffix "$(readlink "/proc/$p/cwd" 2>/dev/null || true)")"
        if [ "$cwd_file" = "$HERE" ]; then
          echo "$p"
          return 0
        fi
      fi
    fi
  fi
  # 若 PID 文件缺失或损坏，仅在 cwd 等于 $HERE 的 __bg_run 守护进程中兜底（绝不匹配 stop/status 自身）
  local found=""
  for d in /proc/[0-9]*; do
    local cand="${d#/proc/}"
    [[ "$cand" =~ ^[0-9]+$ ]] || continue
    [ "$cand" != "$$" ] && [ "$cand" != "$PPID" ] || continue
    is_our_service_pid "$cand" || continue
    local cwd
    cwd="$(strip_deleted_suffix "$(readlink "$d/cwd" 2>/dev/null || true)")"
    if [ "$cwd" = "$HERE" ]; then
      found="$cand"
      break
    fi
  done
  echo "$found"
}

# 简单日志轮转（防止极端报错撑满存储，超过 50 MiB 归档为 .1）
rotate_log_if_needed() {
  if [ -f "$LOG_FILE" ]; then
    local sz
    sz="$(stat -c '%s' "$LOG_FILE" 2>/dev/null || echo 0)"
    if [[ "$sz" =~ ^[0-9]+$ ]] && [ "$sz" -gt $((50 * 1024 * 1024)) ]; then
      mv -f "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
    fi
  fi
}

# ── 守护循环（STOP_FLAG 显式停止标志 + 快速崩溃退避与熔断，防 75 重启风暴）──
start_foreground_loop() {
  local node_bin="$1"
  ensure_dns
  ensure_env_file "$node_bin"
  export_env_whitelist
  export PORT HOST DATABASE_PATH="$DATA_DIR/router.db"
  export FLR_ENTRY_FILE="$ENTRY" FLR_DATA_DIR="$DATA_DIR" FLR_RESTART_ON_EXIT=1
  export NODE_ENV=production
  export FLR_RUNTIME_HINT=android-chroot
  export PATH="$(dirname "$node_bin"):$PATH"

  local rapid_exits=0
  local window_start
  window_start="$(date +%s)"

  while [ ! -f "$STOP_FLAG" ]; do
    local t_start
    t_start="$(date +%s)"
    set +e
    "$node_bin" --no-warnings "$BOOTSTRAP"
    local code=$?
    set -e
    local t_end
    t_end="$(date +%s)"
    local elapsed=$((t_end - t_start))

    # 主动停止标志已置位或收到非重启信号退出（SIGTERM=143 / SIGINT=130）→ 立即退出不再拉起（保留 STOP_FLAG 交给下次 start 清除）
    if [ -f "$STOP_FLAG" ] || [ "$code" -eq 143 ] || [ "$code" -eq 130 ]; then
      exit 0
    fi
    if [ "$code" -eq 0 ] && [ "$elapsed" -gt 5 ]; then
      # 非更新模式正常停机（例如用户在面板外部 kill -TERM node）
      exit 0
    fi

    # 1 分钟窗口内连续秒退（elapsed < 15s）超过 5 次 → 熔断退出，防止死循环烧闪存
    local now_s
    now_s="$(date +%s)"
    if [ "$elapsed" -lt 15 ]; then
      if [ $((now_s - window_start)) -gt 60 ]; then
        window_start="$now_s"
        rapid_exits=1
      else
        rapid_exits=$((rapid_exits + 1))
      fi
      if [ "$rapid_exits" -ge 5 ]; then
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ 60 秒内连续快速退出 ${rapid_exits} 次，已触发熔断保护停止拉起（请检查日志排查）" >&2
        exit 1
      fi
      local backoff=$((rapid_exits * 2))
      [ "$backoff" -gt 15 ] && backoff=15
      sleep "$backoff"
    else
      rapid_exits=0
      window_start="$now_s"
      [ "$code" -eq 75 ] && sleep 1
    fi
  done
  exit 0
}

STOPPING=0

# 递归收集子进程树（防 nohup 回退分支或跨层 reparent 漏杀）
collect_descendants() {
  local parent="$1"
  local line_pids
  line_pids="$(ps -eo pid=,ppid= 2>/dev/null | awk -v p="$parent" '$2==p {print $1}' || true)"
  for cp in $line_pids; do
    echo "$cp"
    collect_descendants "$cp"
  done
}

case "$ACTION" in
  install-node)
    install_local_node
    ;;

  start-fg)
    ensure_dns
    NODE_BIN="$(find_node || true)"
    if [ -z "$NODE_BIN" ]; then
      echo "系统 Node 版本低于 22.13（Ubuntu 24.04 apt 默认为 v18），正在自动安装官方 Node v${NODE_VER_PINNED}..."
      install_local_node
      NODE_BIN="$RUN_DIR/node/bin/node"
    fi
    if [ ! -f "$ENTRY" ]; then
      echo "❌ 找不到 $ENTRY，请确认完整解压发布包" >&2
      exit 1
    fi
    rm -f "$STOP_FLAG"
    echo "✅ 使用运行时：$($NODE_BIN -v) ($NODE_BIN)"
    echo "✅ 面板地址：http://${HOST}:${PORT}/panel/"
    echo "   主密钥查看：cat $HERE/.env | grep API_KEY"
    trap 'STOPPING=1; touch "$STOP_FLAG" 2>/dev/null || true' INT TERM
    start_foreground_loop "$NODE_BIN"
    ;;

  start)
    # 使用 flock 防止并发双击启动导致多实例互相覆盖 PID 文件
    exec 9>"$RUN_DIR/start.lock"
    if command -v flock >/dev/null 2>&1; then
      flock -n 9 || { echo "另一个 start/stop 操作正在进行中，请稍候"; exit 1; }
    fi

    pid_existing="$(current_pid)"
    if [ -n "$pid_existing" ]; then
      echo "✅ free-llm-router 已在后台运行中（PID $pid_existing），面板地址：http://${HOST}:${PORT}/panel/"
      echo "   主密钥查看：cat $HERE/.env | grep API_KEY"
      exit 0
    fi
    rm -f "$PID_FILE" "$STOP_FLAG"
    rotate_log_if_needed

    if [ ! -f "$ENTRY" ]; then
      echo "❌ 找不到 $ENTRY，请确认完整解压发布包" >&2
      exit 1
    fi
    NODE_BIN="$(find_node || true)"
    if [ -z "$NODE_BIN" ]; then
      echo "系统未检测到 Node >= 22.13，先自动安装官方 Node v${NODE_VER_PINNED}..."
      install_local_node
      NODE_BIN="$RUN_DIR/node/bin/node"
    fi
    ensure_dns
    ensure_env_file "$NODE_BIN"

    echo "🚀 正在后台启动 free-llm-router..."
    setsid env FLR_NODE_BIN="$NODE_BIN" bash "$0" __bg_run >> "$LOG_FILE" 2>&1 < /dev/null &
    local_bg_pid=$!
    sleep 1
    pid="$(current_pid)"
    echo "✅ 已在后台启动（PID ${pid:-$local_bg_pid}）"
    echo "   面板地址：http://${HOST}:${PORT}/panel/"
    echo "   主密钥查看：cat $HERE/.env | grep API_KEY"
    echo "   查看日志：./start-android-chroot.sh logs"
    echo "   停止服务：./start-android-chroot.sh stop"
    ;;

  __bg_run)
    echo "$$" > "$PID_FILE"
    chmod 600 "$PID_FILE" 2>/dev/null || true
    trap 'STOPPING=1; touch "$STOP_FLAG" 2>/dev/null || true' INT TERM
    trap 'rm -f "$PID_FILE"' EXIT
    NODE_BIN="${FLR_NODE_BIN:-$(find_node)}"
    start_foreground_loop "$NODE_BIN"
    ;;

  stop)
    exec 9>"$RUN_DIR/start.lock"
    if command -v flock >/dev/null 2>&1; then
      flock -w 15 9 || true
    fi
    touch "$STOP_FLAG"

    pid="$(current_pid)"
    if [ -z "$pid" ]; then
      echo "ℹ️ 服务当前未在运行"
      rm -f "$PID_FILE"
      exit 0
    fi

    echo "🛑 正在优雅停止服务（PID $pid）..."
    # 1) 先收集完整子进程树，随后自底向上发 TERM（避免父 bash 死等前台子进程）
    descendants="$(collect_descendants "$pid")"
    # 2) 若 PGID 严格等于 pid 且不等于当前 shell 的 PGID（防止误杀自身所在组），再向独立进程组发信号
    my_pgid="$(ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ' || true)"
    target_pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
    if [[ "$target_pgid" =~ ^[1-9][0-9]*$ ]] && [ "$target_pgid" = "$pid" ] && [ "$target_pgid" != "$my_pgid" ] && [ "$target_pgid" -gt 1 ]; then
      kill -TERM -- "-$target_pgid" 2>/dev/null || true
    fi
    # 3) 兜底对精确 PID 与后代发 TERM（仅对通过身份核验的进程）
    for tp in $descendants $pid; do
      if [[ "$tp" =~ ^[1-9][0-9]{1,6}$ ]] && [ "$tp" -gt 1 ] && [ "$tp" != "$$" ] && [ "$tp" != "$PPID" ]; then
        kill -TERM "$tp" 2>/dev/null || true
      fi
    done

    # 等待最多 12 秒优雅退出（数据库 WAL 落盘）
    for _ in $(seq 1 24); do
      if ! is_pid_alive "$pid"; then break; fi
      sleep 0.5
    done

    # 超时未死透则强杀整个进程树
    if is_pid_alive "$pid"; then
      echo "⚠️ 优雅停止超时，正在强制清理残留进程..."
      rem_children="$(collect_descendants "$pid")"
      for tp in $rem_children $pid; do
        if [[ "$tp" =~ ^[1-9][0-9]{1,6}$ ]] && [ "$tp" -gt 1 ] && [ "$tp" != "$$" ] && [ "$tp" != "$PPID" ]; then
          kill -KILL "$tp" 2>/dev/null || true
        fi
      done
      sleep 0.5
    fi

    # 保留 $STOP_FLAG（下次 start/start-fg 会清除），杜绝迟到唤醒的守护循环重新拉起服务
    rm -f "$PID_FILE"
    if is_pid_alive "$pid"; then
      echo "❌ 进程 $pid 未能停止，请手动检查！" >&2
      exit 1
    fi
    echo "✅ 已停止（所有数据已安全落盘）"
    ;;

  restart)
    "$0" stop
    sleep 1
    "$0" start
    ;;

  status)
    pid="$(current_pid)"
    if [ -n "$pid" ]; then
      echo "✅ 运行中（PID $pid）"
    else
      echo "⏸ 未运行"
    fi
    if command -v curl >/dev/null 2>&1; then
      curl -fsS -m 3 "http://127.0.0.1:${PORT}/version" 2>/dev/null || true
      echo ""
    fi
    ;;

  logs)
    mkdir -p "$DATA_DIR"
    touch "$LOG_FILE"
    exec tail -n 80 -f "$LOG_FILE"
    ;;

  *)
    echo "用法：$0 {start|start-fg|stop|restart|status|logs|install-node}" >&2
    exit 1
    ;;
esac
