#!/system/bin/sh
# 单次刷票执行器（由 ctl.sh 调用）：通过私有配置文件（0600+UID+restorecon）交接参数唤醒插件，密钥不进 Intent/logcat。
# 参数：$1 = gateway_url（调用者已校验 http(s):// 白名单）。PERSIST_DIR 固定硬编码，不接受外部传入目录。
GW="$1"
PKG="com.free.llmrouter.wkroot"
SVC="$PKG/.WorkerService"
MODDIR=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)
PERSIST_DIR="/data/adb/flr_wb_token"
DATA_DIR="/data/user/0/$PKG"
JOB_CONF="$DATA_DIR/files/job.conf"
JOB_RESULT="$DATA_DIR/files/job_result.txt"

# 异常退出 / 信号 / 被外层 timeout 终止时，务必清理插件目录下的密钥配置文件
cleanup_job_files() {
  rm -f "$JOB_CONF" "$DATA_DIR/files/job.conf.tmp" "$JOB_RESULT" "$DATA_DIR/files/job_result.tmp" 2>/dev/null || true
}
trap 'cleanup_job_files' EXIT
trap 'cleanup_job_files; exit 143' HUP INT TERM

API_KEY=$(grep -E '^api_key=' "$PERSIST_DIR/config.conf" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r\n')
if [ -z "$API_KEY" ]; then
  echo "GEN_OK=0"
  echo "GEN_SUMMARY=失败：未配置 API_KEY"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 检查插件是否已安装（未安装则用带 25 秒硬超时的 pm install 静默安装）
if ! pm path "$PKG" >/dev/null 2>&1; then
  if [ -f "$MODDIR/plugin/worker.apk" ]; then
    if command -v timeout >/dev/null 2>&1; then
      timeout 25 pm install -r "$MODDIR/plugin/worker.apk" >/dev/null 2>&1 || true
    else
      pm install -r "$MODDIR/plugin/worker.apk" >/dev/null 2>&1 || true
    fi
  fi
fi
if ! pm path "$PKG" >/dev/null 2>&1; then
  echo "GEN_OK=0"
  echo "GEN_SUMMARY=失败：内嵌工作组件未安装（部分 ROM 需解锁屏幕或手动允许安装）"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 确保 Doze 白名单与后台运行权限（仅针对本插件包名，不修改系统分区/属性）
cmd deviceidle whitelist "+$PKG" >/dev/null 2>&1 || true
cmd appops set "$PKG" RUN_IN_BACKGROUND allow >/dev/null 2>&1 || true

# 若目录不存在则补建（绝不修改系统已创建目录的属主或 SELinux 标签）
if [ ! -d "$DATA_DIR/files" ]; then
  mkdir -p "$DATA_DIR/files" 2>/dev/null || true
  APP_UID_INIT=$(stat -c %u "$DATA_DIR" 2>/dev/null || stat -c %u "/data/data/$PKG" 2>/dev/null || echo "")
  if [ -n "$APP_UID_INIT" ]; then
    chown "$APP_UID_INIT:$APP_UID_INIT" "$DATA_DIR/files" 2>/dev/null || true
    restorecon "$DATA_DIR/files" >/dev/null 2>&1 || true
  fi
fi

APP_UID=$(stat -c %u "$DATA_DIR" 2>/dev/null || stat -c %u "/data/data/$PKG" 2>/dev/null || echo "")
SEQ="$(date +%s)$$"
cleanup_job_files

if [ -z "$APP_UID" ] || [ ! -d "$DATA_DIR/files" ]; then
  echo "GEN_OK=0"
  echo "GEN_SUMMARY=失败：无法访问工作组件私有目录"
  echo "PUSH_SUMMARY=未推送"
  exit 1
fi

# 原子写入 job.conf（先写 tmp 再 mv，并设置属主为插件 UID、0600、SELinux 标签匹配）
umask 077
{
  printf 'seq=%s\n' "$SEQ"
  printf 'gateway=%s\n' "$GW"
  printf 'api_key=%s\n' "$API_KEY"
} > "$DATA_DIR/files/job.conf.tmp" || {
  echo "GEN_OK=0"; echo "GEN_SUMMARY=失败：无法写入临时任务文件"; echo "PUSH_SUMMARY=未推送"; exit 1
}
chown "$APP_UID:$APP_UID" "$DATA_DIR/files/job.conf.tmp" 2>/dev/null || true
chmod 0600 "$DATA_DIR/files/job.conf.tmp" 2>/dev/null || true
mv "$DATA_DIR/files/job.conf.tmp" "$JOB_CONF"
restorecon "$JOB_CONF" >/dev/null 2>&1 || true

# 仅传非敏感 seq 到 Intent extras（密钥绝不进命令行参数、logcat 或 dumpsys）
START_OUT=$(am start-foreground-service -n "$SVC" --es seq "$SEQ" 2>&1 || true)
case "$START_OUT" in
  *Error*|*Exception*|*"not found"*)
    START_OUT=$(am startservice -n "$SVC" --es seq "$SEQ" 2>&1 || true)
    ;;
esac

# 等待结果文件（最长 52 秒，插件自身 40s 硬超时 + 48s 看门狗）
WAITED=0
FOUND=0
R_OK=0
R_GEN=""
R_PUSH=""
while [ "$WAITED" -lt 52 ]; do
  if [ -f "$JOB_RESULT" ]; then
    RSEQ=$(grep -E '^seq=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \r\n')
    if [ "$RSEQ" = "$SEQ" ]; then
      FOUND=1
      R_OK=$(grep -E '^ok=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \r\n')
      R_GEN=$(grep -E '^gen=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r' | tr '"\\' "''")
      R_PUSH=$(grep -E '^push=' "$JOB_RESULT" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r' | tr '"\\' "''")
      break
    fi
  fi
  sleep 1
  WAITED=$((WAITED + 1))
done

cleanup_job_files

# 确保插件进程已退出（正常已自杀退出；兜底 force-stop 只针对本模块插件包名，绝不碰官方 WorkBuddy）
i=0
while [ "$i" -lt 3 ]; do
  if ! pidof "$PKG" >/dev/null 2>&1; then break; fi
  sleep 1
  i=$((i + 1))
done
if pidof "$PKG" >/dev/null 2>&1; then
  am force-stop "$PKG" >/dev/null 2>&1 || true
fi

if [ "$FOUND" = "1" ] && [ "$R_OK" = "1" ]; then
  echo "GEN_OK=1"
  echo "GEN_SUMMARY=${R_GEN:-成功}"
  echo "PUSH_SUMMARY=${R_PUSH:-推送成功（HTTP 200）}"
  exit 0
else
  if [ "$FOUND" != "1" ]; then
    SAFE_START=$(printf '%s' "$START_OUT" | tr '\r\n' '  ' | cut -c 1-120)
    echo "GEN_OK=0"
    echo "GEN_SUMMARY=失败：执行超时未返回结果（${SAFE_START}）"
    echo "PUSH_SUMMARY=未推送"
  else
    echo "GEN_OK=0"
    echo "GEN_SUMMARY=${R_GEN:-失败}"
    echo "PUSH_SUMMARY=${R_PUSH:-未推送}"
  fi
  exit 1
fi
