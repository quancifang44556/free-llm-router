#!/system/bin/sh
# WorkBuddy Token Root Module Controller v1.0.1 (bin/ctl.sh)
# 作者：酷安 @Enki_Ng · MIT License
# 100% POSIX sh（兼容 Android mksh / BusyBox ash / toybox sh）：
# - 零 read -d / timeout -k / grep -m / sed -E 扩展依赖；
# - 墙钟差值驱动 + 动态 TTL(>=1800s) + 插件硬件 RTC 闹钟唤醒，杜绝深度休眠断档；
# - 401/403 自动退避 600s 防锁面板限流，瞬时失败前 3 次 60s 快补。

MODDIR=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)
[ -z "$MODDIR" ] && MODDIR="/data/adb/modules/flr_wb_token"

PERSIST_DIR="/data/adb/flr_wb_token"
CONF_FILE="$PERSIST_DIR/config.conf"
PID_FILE="$PERSIST_DIR/daemon.pid"
LOG_FILE="$PERSIST_DIR/daemon.log"
RESULT_FILE="$PERSIST_DIR/last_result.conf"
STOP_FLAG="$PERSIST_DIR/stop.flag"
LOCK_DIR="$PERSIST_DIR/lock.d"
RUN_SCRIPT="$PERSIST_DIR/run-daemon.sh"
WORKER_PKG="com.free.llmrouter.wkroot"
WORKER_FILES_DIR="/data/user/0/$WORKER_PKG/files"

umask 077
mkdir -p "$PERSIST_DIR" 2>/dev/null || true
chmod 0700 "$PERSIST_DIR" 2>/dev/null || true

# URL 凭证脱敏（隐藏 https://user:pass@host 中的账密）
mask_url() {
  printf '%s' "$1" | sed 's#^\(https\{0,1\}://\)[^/@:]*:[^/@]*@#\1***:***@#g'
}

json_esc() {
  printf '%s' "$1" | tr '\r\n\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '[:cntrl:]'
}

read_conf() {
  _key="$1"
  _default="$2"
  _val=""
  if [ -f "$CONF_FILE" ]; then
    _val=$(grep -E "^${_key}=" "$CONF_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r\n')
  fi
  if [ -z "$_val" ]; then
    printf '%s' "$_default"
  else
    printf '%s' "$_val"
  fi
}

ensure_conf() {
  if [ ! -f "$CONF_FILE" ]; then
    umask 077
    {
      printf 'gateway_url=http://127.0.0.1:11451\n'
      printf 'api_key=\n'
      printf 'interval_sec=180\n'
      printf 'auto_enabled=0\n'
    } > "$CONF_FILE.tmp.$$" && chmod 0600 "$CONF_FILE.tmp.$$" && mv "$CONF_FILE.tmp.$$" "$CONF_FILE"
  fi
}

# 原子更新 auto_enabled 行（若原文件缺失该行则自动追加）
set_auto_enabled_conf() {
  _en="$1"
  ensure_conf
  if grep -q '^auto_enabled=' "$CONF_FILE" 2>/dev/null; then
    sed "s/^auto_enabled=.*/auto_enabled=${_en}/" "$CONF_FILE" > "$CONF_FILE.tmp.$$" 2>/dev/null \
      && chmod 0600 "$CONF_FILE.tmp.$$" && mv "$CONF_FILE.tmp.$$" "$CONF_FILE"
  else
    {
      cat "$CONF_FILE" 2>/dev/null || true
      printf '\nauto_enabled=%s\n' "$_en"
    } > "$CONF_FILE.tmp.$$" && chmod 0600 "$CONF_FILE.tmp.$$" && mv "$CONF_FILE.tmp.$$" "$CONF_FILE"
  fi
}

GW=$(read_conf gateway_url "http://127.0.0.1:11451")
API_KEY=$(read_conf api_key "")
INTERVAL=$(read_conf interval_sec "180")
ENABLED=$(read_conf auto_enabled "0")

case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=180 ;; esac
if [ "$INTERVAL" -lt 60 ]; then INTERVAL=60; fi
if [ "$INTERVAL" -gt 1800 ]; then INTERVAL=1800; fi

case "$ENABLED" in
  1) ENABLED=1 ;;
  *) ENABLED=0 ;;
esac

valid_gateway() {
  case "$1" in
    http://*|https://*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[\ \;\&\|\$\`\>\<\(\)\'\"\\]* ) return 1 ;;
  esac
  return 0
}

# 100% POSIX 精确匹配 /proc/<pid>/cmdline NUL 分隔 argv（兼容 BusyBox ash / mksh / toybox）
pid_has_exact_arg() {
  _target="$1"
  _pid="$2"
  case "$_pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -r "/proc/$_pid/cmdline" ] || return 1
  tr '\0' '\n' < "/proc/$_pid/cmdline" 2>/dev/null | grep -Fxq -- "$_target"
}

is_pid_alive() {
  _p="$1"
  case "$_p" in ''|*[!0-9]*) return 1 ;; esac
  [ -r "/proc/$_p/stat" ] || return 1
  _stat_line=$(cat "/proc/$_p/stat" 2>/dev/null || true)
  [ -n "$_stat_line" ] || return 1
  _after_comm=${_stat_line##*) }
  set -- $_after_comm
  [ "${1:-}" != "Z" ] || return 1
  pid_has_exact_arg "$RUN_SCRIPT" "$_p"
}

get_daemon_pid() {
  if [ -f "$PID_FILE" ]; then
    _p=$(cat "$PID_FILE" 2>/dev/null | tr -d ' \r\n')
    case "$_p" in ''|*[!0-9]*) echo "" ;; *)
      if is_pid_alive "$_p"; then echo "$_p"; else echo ""; fi
    ;; esac
  else
    echo ""
  fi
}

log_line() {
  _ts=$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo "")
  printf '%s %s\n' "$_ts" "$1" >> "$LOG_FILE"
  chmod 0600 "$LOG_FILE" 2>/dev/null || true
  _sz=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
  case "$_sz" in ''|*[!0-9]*) _sz=0 ;; esac
  if [ "$_sz" -gt 262144 ]; then
    tail -c 122880 "$LOG_FILE" > "$LOG_FILE.tmp" 2>/dev/null && mv "$LOG_FILE.tmp" "$LOG_FILE"
  fi
}

b64_decode() {
  _b="$1"
  if command -v base64 >/dev/null 2>&1; then
    printf '%s' "$_b" | base64 -d 2>/dev/null
    return $?
  fi
  return 1
}

cmd_config_set() {
  ensure_conf
  _new_gw="$GW"
  _new_key="$API_KEY"
  _new_int="$INTERVAL"
  _new_en="$ENABLED"
  _gw_b64=""
  _key_b64=""

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --gw-b64)
        [ "$#" -ge 2 ] || { echo '{"ok":false,"error":"--gw-b64 缺少参数"}'; exit 1; }
        _gw_b64="$2"; shift 2 ;;
      --key-b64)
        [ "$#" -ge 2 ] || { echo '{"ok":false,"error":"--key-b64 缺少参数"}'; exit 1; }
        _key_b64="$2"; shift 2 ;;
      --interval)
        [ "$#" -ge 2 ] || { echo '{"ok":false,"error":"--interval 缺少参数"}'; exit 1; }
        _new_int="$2"; shift 2 ;;
      --enabled)
        [ "$#" -ge 2 ] || { echo '{"ok":false,"error":"--enabled 缺少参数"}'; exit 1; }
        _new_en="$2"; shift 2 ;;
      *)
        echo '{"ok":false,"error":"不支持的参数"}'; exit 1 ;;
    esac
  done

  case "$_new_int" in ''|*[!0-9]*) echo '{"ok":false,"error":"刷新间隔必须是整数秒"}'; exit 1 ;; esac
  if [ "$_new_int" -lt 60 ] || [ "$_new_int" -gt 1800 ]; then
    echo '{"ok":false,"error":"刷新间隔范围须为 60–1800 秒"}'
    exit 1
  fi
  case "$_new_en" in
    0|1) ;;
    *) echo '{"ok":false,"error":"enabled 必须是 0 或 1"}'; exit 1 ;;
  esac

  if [ -n "$_gw_b64" ] && [ "$_gw_b64" != "-" ]; then
    case "$_gw_b64" in *[!A-Za-z0-9+/=]*) echo '{"ok":false,"error":"--gw-b64 含非法 Base64 字符"}'; exit 1 ;; esac
    _dg=$(b64_decode "$_gw_b64" || true)
    _dg=$(printf '%s' "$_dg" | tr -d '[:cntrl:]')
    while :; do
      case "$_dg" in */) _dg=${_dg%/} ;; *) break ;; esac
    done
    if ! valid_gateway "$_dg"; then
      echo '{"ok":false,"error":"网关地址须以 http:// 或 https:// 开头且不含非法字符"}'
      exit 1
    fi
    _new_gw="$_dg"
  fi

  if [ -n "$_key_b64" ] && [ "$_key_b64" != "-" ]; then
    case "$_key_b64" in *[!A-Za-z0-9+/=]*) echo '{"ok":false,"error":"--key-b64 含非法 Base64 字符"}'; exit 1 ;; esac
    _dk=$(b64_decode "$_key_b64" || true)
    if [ -z "$_dk" ]; then
      echo '{"ok":false,"error":"API_KEY base64 解码失败"}'
      exit 1
    fi
    _dk=$(printf '%s' "$_dk" | tr -d '[:cntrl:]')
    _klen=${#_dk}
    if [ "$_klen" -eq 0 ] || [ "$_klen" -gt 256 ]; then
      echo '{"ok":false,"error":"API_KEY 长度须为 1–256 字符"}'
      exit 1
    fi
    _new_key="$_dk"
  fi

  _tmpc="$CONF_FILE.tmp.$$"
  umask 077
  {
    printf 'gateway_url=%s\n' "$_new_gw"
    printf 'api_key=%s\n' "$_new_key"
    printf 'interval_sec=%s\n' "$_new_int"
    printf 'auto_enabled=%s\n' "$_new_en"
  } > "$_tmpc" || { rm -f "$_tmpc"; echo '{"ok":false,"error":"写入配置失败"}'; exit 1; }
  chmod 0600 "$_tmpc"
  chown 0:0 "$_tmpc" 2>/dev/null || true
  mv "$_tmpc" "$CONF_FILE"

  GW="$_new_gw"
  INTERVAL="$_new_int"
  ENABLED="$_new_en"
  _safe_log_gw=$(json_esc "$(mask_url "$GW")")
  log_line "配置已更新（gateway=${_safe_log_gw}，interval=${INTERVAL}s，enabled=${ENABLED}）"
  echo '{"ok":true,"message":"配置已保存"}'
}

# 单次刷票执行器（$3 为 1 表示守护模式：携带动态 TTL 与下次硬件 RTC 唤醒闹钟延迟）
run_single_cycle() {
  local_gw="$1"
  local_key="$2"
  is_daemon_mode="${3:-0}"

  if [ -z "$local_key" ]; then
    log_line "跳过刷票：API_KEY 尚未配置"
    printf '{"ok":false,"genSummary":"未配置 API_KEY","pushSummary":"未推送"}\n'
    return 2
  fi
  if ! valid_gateway "$local_gw"; then
    log_line "跳过刷票：网关地址格式非法"
    printf '{"ok":false,"genSummary":"网关地址格式非法","pushSummary":"未推送"}\n'
    return 2
  fi

  # mkdir 原子锁防并发争抢插件私有 job.conf
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    _lk_ts=$(cat "$LOCK_DIR/owner.ts" 2>/dev/null | tr -d ' \r\n' || echo 0)
    case "$_lk_ts" in ''|*[!0-9]*) _lk_ts=0 ;; esac
    _now_s=$(date +%s 2>/dev/null || echo 0)
    if [ "$_lk_ts" -gt 0 ] && [ $(( _now_s - _lk_ts )) -gt 120 ]; then
      mv "$LOCK_DIR" "$LOCK_DIR.stale.$$" 2>/dev/null && rm -rf "$LOCK_DIR.stale.$$" 2>/dev/null || true
    fi
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '{"ok":false,"genSummary":"已有刷票任务正在执行，请稍候","pushSummary":"本次未重复执行"}\n'
      return 1
    fi
  fi
  date +%s > "$LOCK_DIR/owner.ts" 2>/dev/null || true

  # 动态 TTL：至少 1800s 或 3 倍刷新间隔，上限 86400s
  TTL_S=$((INTERVAL * 3))
  if [ "$TTL_S" -lt 1800 ]; then TTL_S=1800; fi
  if [ "$TTL_S" -gt 86400 ]; then TTL_S=86400; fi
  NEXT_ALARM_MS=0
  if [ "$is_daemon_mode" = "1" ]; then
    NEXT_ALARM_MS=$((INTERVAL * 1000))
  fi

  # 纯 POSIX 后台看门狗（70 秒 TERM，再 5 秒 KILL），兼容所有精简 BusyBox/toybox
  "$MODDIR/bin/worker.sh" "$local_gw" "$TTL_S" "$NEXT_ALARM_MS" > "$LOCK_DIR/out.txt" 2>&1 &
  _wp=$!
  _i=0
  while [ "$_i" -lt 70 ]; do
    kill -0 "$_wp" 2>/dev/null || break
    sleep 1
    _i=$((_i + 1))
  done
  if kill -0 "$_wp" 2>/dev/null; then
    kill "$_wp" 2>/dev/null || true
    sleep 5
    if kill -0 "$_wp" 2>/dev/null; then
      kill -9 "$_wp" 2>/dev/null || true
    fi
  fi
  wait "$_wp" 2>/dev/null || true
  OUT=$(cat "$LOCK_DIR/out.txt" 2>/dev/null || true)

  # 强杀兜底清理可能残留的插件 job.conf*
  rm -f "$WORKER_FILES_DIR/job.conf" "$WORKER_FILES_DIR/job.conf.tmp" 2>/dev/null || true
  rm -f "$LOCK_DIR/owner.ts" "$LOCK_DIR/out.txt" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true

  GEN_OK=$(printf '%s\n' "$OUT" | grep '^GEN_OK=' | tail -n 1 | cut -d= -f2- | tr -d ' \r\n')
  HTTP_CODE=$(printf '%s\n' "$OUT" | grep '^HTTP_CODE=' | tail -n 1 | cut -d= -f2- | tr -d ' \r\n')
  GEN_SUM=$(printf '%s\n' "$OUT" | grep '^GEN_SUMMARY=' | tail -n 1 | cut -d= -f2-)
  PUSH_SUM=$(printf '%s\n' "$OUT" | grep '^PUSH_SUMMARY=' | tail -n 1 | cut -d= -f2-)
  case "$HTTP_CODE" in ''|*[!0-9-]*) HTTP_CODE=0 ;; esac
  NOW_S=$(date +%s 2>/dev/null || echo 0)
  NOW_MS="${NOW_S}000"

  if [ -z "$GEN_SUM" ]; then GEN_SUM="刷票超时或被中止"; fi
  if [ -z "$PUSH_SUM" ]; then PUSH_SUM="未推送"; fi

  _prev_ok=$(grep '^last_success_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _prev_fails=$(grep '^fail_streak=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  case "$_prev_ok" in ''|*[!0-9]*) _prev_ok=0 ;; esac
  case "$_prev_fails" in ''|*[!0-9]*) _prev_fails=0 ;; esac

  NEXT_WAIT_S="$INTERVAL"
  if [ "$GEN_OK" = "1" ]; then
    FAIL_STREAK=0
    LAST_OK_MS="$NOW_MS"
  else
    FAIL_STREAK=$((_prev_fails + 1))
    LAST_OK_MS="$_prev_ok"
    if [ "$HTTP_CODE" = "401" ] || [ "$HTTP_CODE" = "403" ]; then
      NEXT_WAIT_S=600
      PUSH_SUM="API_KEY 鉴权失败（HTTP ${HTTP_CODE}），已退避 10 分钟防触发网关限流"
    elif [ "$FAIL_STREAK" -le 3 ] && [ "$INTERVAL" -gt 60 ]; then
      NEXT_WAIT_S=60
    fi
  fi

  _tmpres="$RESULT_FILE.tmp.$$"
  {
    printf 'last_run_at=%s\n' "$NOW_MS"
    printf 'last_run_sec=%s\n' "$NOW_S"
    printf 'last_success_at=%s\n' "$LAST_OK_MS"
    printf 'last_http_code=%s\n' "$HTTP_CODE"
    printf 'fail_streak=%s\n' "$FAIL_STREAK"
    printf 'next_wait_sec=%s\n' "$NEXT_WAIT_S"
    printf 'last_gen_summary=%s\n' "$(printf '%s' "$GEN_SUM" | tr '=' '-' | tr '\r\n' '  ')"
    printf 'last_push_summary=%s\n' "$(printf '%s' "$PUSH_SUM" | tr '=' '-' | tr '\r\n' '  ')"
  } > "$_tmpres" && chmod 0600 "$_tmpres" && mv "$_tmpres" "$RESULT_FILE"

  log_line "本轮结果：生成[$(json_esc "$GEN_SUM")] / 推送[$(json_esc "$PUSH_SUM")] / 下次=${NEXT_WAIT_S}s"
  SAFE_GEN=$(json_esc "$GEN_SUM")
  SAFE_PUSH=$(json_esc "$PUSH_SUM")
  if [ "$GEN_OK" = "1" ]; then
    printf '{"ok":true,"genSummary":"%s","pushSummary":"%s","httpCode":%s,"nextWaitSec":%s}\n' "$SAFE_GEN" "$SAFE_PUSH" "$HTTP_CODE" "$NEXT_WAIT_S"
    return 0
  else
    printf '{"ok":false,"genSummary":"%s","pushSummary":"%s","httpCode":%s,"nextWaitSec":%s}\n' "$SAFE_GEN" "$SAFE_PUSH" "$HTTP_CODE" "$NEXT_WAIT_S"
    return 1
  fi
}

kill_module_procs() {
  _self="$$"
  _targets=""
  for _d in /proc/[0-9]*; do
    _pid=${_d#/proc/}
    [ "$_pid" = "$_self" ] && continue
    [ -r "$_d/cmdline" ] || continue
    if pid_has_exact_arg "$RUN_SCRIPT" "$_pid" || pid_has_exact_arg "$MODDIR/bin/worker.sh" "$_pid"; then
      _targets="$_targets $_pid"
    fi
  done
  if [ -n "$_targets" ]; then
    kill $_targets 2>/dev/null || true
    sleep 1
    for _tp in $_targets; do
      if pid_has_exact_arg "$RUN_SCRIPT" "$_tp" || pid_has_exact_arg "$MODDIR/bin/worker.sh" "$_tp"; then
        kill -9 "$_tp" 2>/dev/null || true
      fi
    done
  fi
  rm -f "$WORKER_FILES_DIR/job.conf" "$WORKER_FILES_DIR/job.conf.tmp" 2>/dev/null || true
  rm -f "$LOCK_DIR/owner.ts" "$LOCK_DIR/out.txt" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

cmd_start() {
  _pid=$(get_daemon_pid)
  if [ -n "$_pid" ]; then
    echo "{\"ok\":true,\"running\":true,\"pid\":$_pid,\"message\":\"守护已在运行\"}"
    return 0
  fi
  kill_module_procs
  rm -f "$STOP_FLAG" 2>/dev/null || true

  {
    head -n 1 "$0" 2>/dev/null || echo '#!/system/bin/sh'
    printf "MOD_DIR='%s'\n" "$MODDIR"
    cat <<EOF
P_DIR='$PERSIST_DIR'
CYCLE_PID=""
on_term() {
  touch "\$P_DIR/stop.flag" 2>/dev/null || true
  if [ -n "\$CYCLE_PID" ]; then
    kill "\$CYCLE_PID" 2>/dev/null || true
  fi
  exit 0
}
trap 'on_term' TERM INT HUP

while [ ! -f "\$P_DIR/stop.flag" ]; do
  INT_S=\$(grep -E '^interval_sec=' "\$P_DIR/config.conf" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\\r\\n')
  EN_S=\$(grep -E '^auto_enabled=' "\$P_DIR/config.conf" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\\r\\n')
  case "\$INT_S" in ''|*[!0-9]*) INT_S=180 ;; esac
  if [ "\$INT_S" -lt 60 ]; then INT_S=60; fi
  if [ "\$INT_S" -gt 1800 ]; then INT_S=1800; fi

  if [ "\$EN_S" = "1" ] && [ ! -f "\$P_DIR/stop.flag" ]; then
    "\$MOD_DIR/bin/ctl.sh" _cycle >/dev/null 2>&1 &
    CYCLE_PID=\$!
    wait "\$CYCLE_PID" 2>/dev/null || true
    CYCLE_PID=""
  fi

  # 墙钟差值驱动：即使休眠期间 shell sleep 停钟，一旦硬件 RTC 闹钟唤醒 CPU 立刻判断到期并补票
  LAST_RUN_S=\$(date +%s 2>/dev/null || echo 0)
  TARGET_WAIT=\$(grep '^next_wait_sec=' "\$P_DIR/last_result.conf" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d ' \\r\\n')
  case "\$TARGET_WAIT" in ''|*[!0-9]*) TARGET_WAIT="\$INT_S" ;; esac
  if [ "\$TARGET_WAIT" -lt 60 ]; then TARGET_WAIT="\$INT_S"; fi
  if [ "\$TARGET_WAIT" -gt 1800 ]; then TARGET_WAIT=1800; fi

  while [ ! -f "\$P_DIR/stop.flag" ]; do
    NOW_S=\$(date +%s 2>/dev/null || echo 0)
    if [ "\$NOW_S" -gt 0 ] && [ "\$LAST_RUN_S" -gt 0 ] && [ \$((NOW_S - LAST_RUN_S)) -ge "\$TARGET_WAIT" ]; then
      break
    fi
    sleep 10 &
    CYCLE_PID=\$!
    wait "\$CYCLE_PID" 2>/dev/null || true
    CYCLE_PID=""
  done
done
exit 0
EOF
  } > "$RUN_SCRIPT"
  chmod 0700 "$RUN_SCRIPT"
  chown 0:0 "$RUN_SCRIPT" 2>/dev/null || true

  FLR_MOD_DIR="$MODDIR" nohup "$RUN_SCRIPT" </dev/null >>"$LOG_FILE" 2>&1 &
  NEW_PID=$!
  echo "$NEW_PID" > "$PID_FILE"
  chmod 0600 "$PID_FILE" 2>/dev/null || true
  sleep 1
  _real_pid=$(get_daemon_pid)
  if [ -n "$_real_pid" ]; then
    log_line "守护循环已启动 (PID=$_real_pid)"
    echo "{\"ok\":true,\"running\":true,\"pid\":$_real_pid,\"message\":\"守护已启动\"}"
  else
    log_line "守护启动失败"
    echo '{"ok":false,"running":false,"error":"守护进程启动失败，请查看日志"}'
    exit 1
  fi
}

cmd_stop() {
  touch "$STOP_FLAG" 2>/dev/null || true
  _pid=$(get_daemon_pid)
  if [ -n "$_pid" ]; then
    kill "$_pid" 2>/dev/null || true
  fi
  kill_module_procs
  if [ -n "$_pid" ] && is_pid_alive "$_pid"; then
    kill -9 "$_pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE" 2>/dev/null || true
  set_auto_enabled_conf 0
  ENABLED=0
  log_line "守护已由用户手动停止"
  echo '{"ok":true,"running":false,"message":"守护已停止"}'
}

cmd_autostart() {
  if [ "$ENABLED" = "1" ]; then
    cmd_start
  fi
}

cmd_status() {
  _pid=$(get_daemon_pid)
  RUNNING=false
  PID_NUM=0
  if [ -n "$_pid" ]; then RUNNING=true; PID_NUM=$_pid; fi

  _wb_inst=false
  _wb_ver=""
  if pm path com.tencent.workbuddy.app >/dev/null 2>&1; then
    _wb_inst=true
    _wb_ver=$(dumpsys package com.tencent.workbuddy.app 2>/dev/null | grep 'versionName=' | head -n 1 | cut -d= -f2- | tr -d ' \r')
  fi

  _last_run=$(grep '^last_run_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _last_run_s=$(grep '^last_run_sec=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _last_ok=$(grep '^last_success_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _next_wait=$(grep '^next_wait_sec=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo "$INTERVAL")
  _gen_s=$(grep '^last_gen_summary=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo "尚未生成")
  _push_s=$(grep '^last_push_summary=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo "尚未推送")
  case "$_last_run" in ''|*[!0-9]*) _last_run=0 ;; esac
  case "$_last_run_s" in ''|*[!0-9]*) _last_run_s=0 ;; esac
  case "$_last_ok" in ''|*[!0-9]*) _last_ok=0 ;; esac
  case "$_next_wait" in ''|*[!0-9]*) _next_wait="$INTERVAL" ;; esac

  _next_sec=-1
  if [ "$RUNNING" = "true" ] && [ "$_last_run_s" -gt 0 ]; then
    _now_s=$(date +%s 2>/dev/null || echo 0)
    _elapsed_s=$(( _now_s - _last_run_s ))
    _next_sec=$(( _next_wait - _elapsed_s ))
    [ "$_next_sec" -lt 0 ] && _next_sec=0
  fi

  _gw_mask=$(mask_url "$GW")
  _key_set=false
  [ -n "$API_KEY" ] && _key_set=true

  J_WBVER=$(json_esc "$_wb_ver")
  J_GWMASK=$(json_esc "$_gw_mask")
  J_GENS=$(json_esc "$_gen_s")
  J_PUSHS=$(json_esc "$_push_s")

  printf '{"running":%s,"pid":%s,"enabled":%s,"wbInstalled":%s,"wbVersion":"%s","intervalSec":%s,"gatewaySet":%s,"keySet":%s,"gatewayMasked":"%s","lastRunAt":%s,"lastSuccessAt":%s,"lastGenSummary":"%s","lastPushSummary":"%s","nextRunInSec":%s,"mode":"root-daemon"}\n' \
    "$RUNNING" "$PID_NUM" "$([ "$ENABLED" = "1" ] && echo true || echo false)" "$_wb_inst" "$J_WBVER" "$INTERVAL" \
    "$([ "$GW" != "http://127.0.0.1:11451" ] && echo true || echo false)" "$_key_set" "$J_GWMASK" \
    "$_last_run" "$_last_ok" "$J_GENS" "$J_PUSHS" "$_next_sec"
}

case "${1:-status}" in
  status) cmd_status ;;
  config)
    shift
    if [ "${1:-}" = "set" ]; then
      shift
      cmd_config_set "$@"
    else
      echo '{"ok":false,"error":"未知 config 子命令"}'
      exit 1
    fi
    ;;
  start)
    set_auto_enabled_conf 1
    ENABLED=1
    cmd_start
    ;;
  stop) cmd_stop ;;
  restart)
    cmd_stop >/dev/null
    sleep 1
    set_auto_enabled_conf 1
    ENABLED=1
    cmd_start
    ;;
  autostart) cmd_autostart ;;
  run_now) run_single_cycle "$GW" "$API_KEY" 0 ;;
  _cycle) run_single_cycle "$GW" "$API_KEY" 1 >/dev/null 2>&1 || true ;;
  _stop_clean)
    touch "$STOP_FLAG" 2>/dev/null || true
    _pid=$(get_daemon_pid)
    [ -n "$_pid" ] && kill "$_pid" 2>/dev/null || true
    kill_module_procs
    [ -n "$_pid" ] && is_pid_alive "$_pid" && kill -9 "$_pid" 2>/dev/null || true
    echo '{"ok":true}'
    ;;
  logs)
    if [ -f "$LOG_FILE" ]; then
      tail -n 40 "$LOG_FILE" | sed 's/\(Bearer \)[A-Za-z0-9._-]*/\1****/g'
    else
      echo "(暂无日志)"
    fi
    ;;
  *)
    echo "Usage: $0 {status|config set ...|start|stop|restart|run_now|logs|autostart}" >&2
    exit 1
    ;;
esac
