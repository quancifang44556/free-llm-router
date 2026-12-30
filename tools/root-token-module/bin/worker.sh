#!/system/bin/sh
# 单次刷票执行器 v1.0.1（由 ctl.sh 调用）
# 参数：$1 = gateway_url；$2 = ttl_seconds（可选，默认 1800）；$3 = next_alarm_ms（可选，默认 0）。
# 安全加固：
# 1. stdin 流式 pm install -r -S <size> < apk，绕开 /data/adb SELinux/DAC 限制；
# 2. 复制父目录 $DATA_DIR 完整 SELinux 上下文（保留 MCS categories :cXXX,cYYY），严禁使用 restorecon；
# 3. 写入前校验非符号链接，先 chown/chmod 0600/chcon 临时文件再原子 mv；
# 4. 正常等待插件优雅退场（不盲目 force-stop），减少高频异常死亡记录。

GW="$1"
TTL_SEC="${2:-1800}"
NEXT_ALARM_MS="${3:-0}"

case "$TTL_SEC" in ''|*[!0-9]*) TTL_SEC=1800 ;; esac
if [ "$TTL_SEC" -lt 300 ]; then TTL_SEC=300; fi
if [ "$TTL_SEC" -gt 86400 ]; then TTL_SEC=86400; fi
case "$NEXT_ALARM_MS" in ''|*[!0-9]*) NEXT_ALARM_MS=0 ;; esac
if [ "$NEXT_ALARM_MS" -gt 3600000 ]; then NEXT_ALARM_MS=3600000; fi

PKG="com.free.llmrouter.wkroot"
MIN_PLUGIN_VC=3
SVC="$PKG/.WorkerService"
MODDIR=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)
PERSIST_DIR="/data/adb/flr_wb_token"
DATA_DIR="/data/user/0/$PKG"
FILES_DIR="$DATA_DIR/files"
JOB_CONF="$FILES_DIR/job.conf"
JOB_RESULT="$FILES_DIR/job_result.txt"

cleanup_job_files() {
  rm -f "$JOB_CONF" "$FILES_DIR/job.conf.tmp" "$JOB_RESULT" "$FILES_DIR/job_result.tmp" 2>/dev/null || true
}
trap 'cleanup_job_files' EXIT
trap 'cleanup_job_files; exit 143' HUP INT TERM

copy_selinux_ctx() {
  _src="$1"
  _dst="$2"
  _ctx=$(stat -c %C "$_src" 2>/dev/null || true)
  if [ -z "$_ctx" ] || [ "$_ctx" = "?" ]; then
    _ctx=$(ls -Zd "$_src" 2>/dev/null | sed 's/[[:space:]].*//' || true)
  fi
  case "$_ctx" in
    u:object_r:*) chcon "$_ctx" "$_dst" 2>/dev/null || true ;;
  esac
}

install_plugin_apk() {
  _apk="$MODDIR/plugin/worker.apk"
  [ -f "$_apk" ] || return 1
  _sz=$(wc -c < "$_apk" 2>/dev/null | tr -d ' \r\n')
  case "$_sz" in ''|*[!0-9]*) return 1 ;; esac
  [ "$_sz" -gt 0 ] || return 1
  # 通过 root shell 打开 APK 走 stdin FD 传给 system_server，彻底避开 /data/adb 访问拒绝
  if command -v timeout >/dev/null 2>&1; then
    INSTALL_ERR=$(timeout 25 pm install -r -S "$_sz" < "$_apk" 2>&1 || true)
  else
    INSTALL_ERR=$(pm install -r -S "$_sz" < "$_apk" 2>&1 || true)
  fi
  pm path "$PKG" >/dev/null 2>&1
}

API_KEY=$(grep -E '^api_key=' "$PERSIST_DIR/config.conf" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r\n')
if [ -z "$API_KEY" ]; then
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：未配置 API_KEY"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 检查插件是否已安装，若未安装或版本低于 MIN_PLUGIN_VC 则用流式 pm install 覆盖升级
NEED_INSTALL=0
INSTALL_ERR=""
if ! pm path "$PKG" >/dev/null 2>&1; then
  NEED_INSTALL=1
else
  CUR_VC=$(dumpsys package "$PKG" 2>/dev/null | grep 'versionCode=' | head -n 1 | sed 's/.*versionCode=\([0-9]*\).*/\1/' | tr -d ' \r\n')
  case "$CUR_VC" in ''|*[!0-9]*) CUR_VC=0 ;; esac
  if [ "$CUR_VC" -lt "$MIN_PLUGIN_VC" ]; then
    NEED_INSTALL=1
  fi
fi

if [ "$NEED_INSTALL" = "1" ]; then
  install_plugin_apk || true
fi

if ! pm path "$PKG" >/dev/null 2>&1; then
  SAFE_IERR=$(printf '%s' "$INSTALL_ERR" | tr '\r\n' '  ' | cut -c 1-100)
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：内嵌工作组件未安装（${SAFE_IERR:-请在屏幕解锁状态下重试}）"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 仅针对本插件包名授予后台白名单、精确闹钟与自启权限（不碰系统分区/SELinux/官方 WorkBuddy）
cmd deviceidle whitelist "+$PKG" >/dev/null 2>&1 || true
cmd appops set "$PKG" RUN_IN_BACKGROUND allow >/dev/null 2>&1 || true
cmd appops set "$PKG" RUN_ANY_IN_BACKGROUND allow >/dev/null 2>&1 || true
cmd appops set "$PKG" SCHEDULE_EXACT_ALARM allow >/dev/null 2>&1 || true
cmd appops set "$PKG" AUTO_START allow >/dev/null 2>&1 || true

# 符号链接安全校验
if [ -L "$DATA_DIR" ] || [ -L "$FILES_DIR" ]; then
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：工作组件目录存在异常符号链接"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

APP_UID=$(stat -c %u "$DATA_DIR" 2>/dev/null || stat -c %u "/data/data/$PKG" 2>/dev/null || echo "")
if [ -z "$APP_UID" ]; then
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：无法读取工作组件 UID"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 若 files/ 尚不存在则创建并继承 $DATA_DIR 完整 SELinux 上下文（保留 MCS categories）
if [ ! -d "$FILES_DIR" ]; then
  mkdir -p "$FILES_DIR" 2>/dev/null || true
  chmod 0700 "$FILES_DIR" 2>/dev/null || true
  chown "$APP_UID:$APP_UID" "$FILES_DIR" 2>/dev/null || true
  copy_selinux_ctx "$DATA_DIR" "$FILES_DIR"
fi

if [ ! -d "$FILES_DIR" ] || [ -L "$FILES_DIR/job.conf.tmp" ] || [ -L "$JOB_CONF" ]; then
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：无法安全访问工作组件私有目录"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

SEQ="$(date +%s)$$"
cleanup_job_files

# 先写临时文件 -> chown -> chmod 0600 -> chcon(保留 MCS) -> 原子 mv
umask 077
{
  printf 'seq=%s\n' "$SEQ"
  printf 'gateway=%s\n' "$GW"
  printf 'api_key=%s\n' "$API_KEY"
  printf 'ttl_seconds=%s\n' "$TTL_SEC"
  printf 'next_alarm_ms=%s\n' "$NEXT_ALARM_MS"
} > "$FILES_DIR/job.conf.tmp" || {
  echo "GEN_OK=0"
  echo "HTTP_CODE=0"
  echo "GEN_SUMMARY=失败：无法写入临时任务文件"
  echo "PUSH_SUMMARY=未推送"
  exit 1
}
chown "$APP_UID:$APP_UID" "$FILES_DIR/job.conf.tmp" 2>/dev/null || true
chmod 0600 "$FILES_DIR/job.conf.tmp" 2>/dev/null || true
copy_selinux_ctx "$DATA_DIR" "$FILES_DIR/job.conf.tmp"
mv "$FILES_DIR/job.conf.tmp" "$JOB_CONF"

# 仅传非敏感 seq 到 Intent extras（密钥绝不进命令行参数、logcat 或 dumpsys）
START_OUT=$(am start-foreground-service -n "$SVC" --es seq "$SEQ" 2>&1 || true)
case "$START_OUT" in
  *Error*|*Exception*|*"not found"*)
    START_OUT=$(am startservice -n "$SVC" --es seq "$SEQ" 2>&1 || true)
    ;;
esac

# 等待结果文件（最长 52 秒，插件内部 40s 超时 + 48s 看门狗）
WAITED=0
FOUND=0
R_OK=0
R_HTTP=0
R_GEN=""
R_PUSH=""
while [ "$WAITED" -lt 52 ]; do
  if [ -f "$JOB_RESULT" ] && [ ! -L "$JOB_RESULT" ]; then
    RSEQ=$(grep -E '^seq=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \r\n')
    if [ "$RSEQ" = "$SEQ" ]; then
      FOUND=1
      R_OK=$(grep -E '^ok=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \r\n')
      R_HTTP=$(grep -E '^http_code=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \r\n')
      R_GEN=$(grep -E '^gen=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r' | tr '"\\' "''")
      R_PUSH=$(grep -E '^push=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r' | tr '"\\' "''")
      break
    fi
  fi
  sleep 1
  WAITED=$((WAITED + 1))
done

cleanup_job_files
case "$R_HTTP" in ''|*[!0-9-]*) R_HTTP=0 ;; esac

# 等待插件优雅退场（最长 5 秒），正常退出不调用 force-stop 避免将无图标包打回 STOPPED 态
i=0
while [ "$i" -lt 5 ]; do
  if ! pidof "$PKG" >/dev/null 2>&1; then break; fi
  sleep 1
  i=$((i + 1))
done
if pidof "$PKG" >/dev/null 2>&1; then
  am force-stop "$PKG" >/dev/null 2>&1 || true
fi

if [ "$FOUND" = "1" ] && [ "$R_OK" = "1" ]; then
  echo "GEN_OK=1"
  echo "HTTP_CODE=${R_HTTP}"
  echo "GEN_SUMMARY=${R_GEN:-成功}"
  echo "PUSH_SUMMARY=${R_PUSH:-推送成功（HTTP 200）}"
  exit 0
else
  if [ "$FOUND" != "1" ]; then
    SAFE_START=$(printf '%s' "$START_OUT" | tr '\r\n' '  ' | cut -c 1-120)
    echo "GEN_OK=0"
    echo "HTTP_CODE=-1"
    echo "GEN_SUMMARY=失败：执行超时未返回结果（${SAFE_START}）"
    echo "PUSH_SUMMARY=未推送"
  else
    echo "GEN_OK=0"
    echo "HTTP_CODE=${R_HTTP}"
    echo "GEN_SUMMARY=${R_GEN:-失败}"
    echo "PUSH_SUMMARY=${R_PUSH:-未推送}"
  fi
  exit 1
fi
