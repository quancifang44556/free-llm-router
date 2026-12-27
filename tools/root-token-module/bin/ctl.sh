#!/system/bin/sh
# WorkBuddy Token Root Module Controller (bin/ctl.sh)
# 作者：酷安 @Enki_Ng · MIT License
# 兼容 Android 自带 mksh / BusyBox ash / toybox sh（仅使用 POSIX sh 语法，零 awk 依赖）。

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

umask 077
mkdir -p "$PERSIST_DIR" 2>/dev/null || true
chmod 0700 "$PERSIST_DIR" 2>/dev/null || true

# JSON 字符串转义（纯 sed + tr，兼容 toybox/Windows 换行符行为，转义反斜杠与双引号并去控制字符）
json_esc() {
  printf '%s' "$1" | tr '\r\n\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '[:cntrl:]'
}

# 配置读取：绝不 source 配置文件（杜绝 $() 或反引号命令注入），仅用 grep/cut 提取白名单键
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

# 只原子替换 auto_enabled 一行，绝不拿内存中的旧 GW/API_KEY 覆盖并发写入的新配置
set_auto_enabled_conf() {
  _en="$1"
  ensure_conf
  sed "s/^auto_enabled=.*/auto_enabled=${_en}/" "$CONF_FILE" > "$CONF_FILE.tmp.$$" 2>/dev/null \
    && chmod 0600 "$CONF_FILE.tmp.$$" && mv "$CONF_FILE.tmp.$$" "$CONF_FILE"
}

GW=$(read_conf gateway_url "http://127.0.0.1:11451")
API_KEY=$(read_conf api_key "")
INTERVAL=$(read_conf interval_sec "180")
ENABLED=$(read_conf auto_enabled "0")

case "$INTERVAL" in
  ''|*[!0-9]*) INTERVAL=180 ;;
esac
if [ "$INTERVAL" -lt 60 ]; then INTERVAL=60; fi
if [ "$INTERVAL" -gt 1800 ]; then INTERVAL=1800; fi

case "$ENABLED" in
  1) ENABLED=1 ;;
  *) ENABLED=0 ;;
esac

# URL 白名单校验（仅允许 http:// 或 https:// 开头且不含 shell 元字符/空白/引号/反斜杠）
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

# 精确判断某 PID 的 cmdline 中是否存在完整参数等于 $1（纯内建 read -d ''，零外部 fork，扫描全部进程 <0.1s）
pid_has_exact_arg() {
  _target="$1"
  _pid="$2"
  case "$_pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -r "/proc/$_pid/cmdline" ] || return 1
  while IFS= read -r -d '' _arg; do
    [ "$_arg" = "$_target" ] && return 0
  done < "/proc/$_pid/cmdline" 2>/dev/null
  return 1
}

# 严格核验 /proc/<pid> 确为本模块守护 shell：
# 1) PID 纯数字且非僵尸进程；2) NUL 分隔的完整 argv 参数精确等于 run-daemon.sh 路径（杜绝子串误匹配 cat/vi/grep 等无关进程）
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
    chmod 0600 "$LOG_FILE" 2>/dev/null || true
  fi
}

decode_b64() {
  _b64_out=$(printf '%s' "$1" | base64 -d 2>/dev/null) || _b64_out=$(printf '%s' "$1" | base64 -D 2>/dev/null) || return 1
  printf '%s' "$_b64_out"
}

cmd_config_set() {
  _gw_b64=""
  _key_b64=""
  _new_int="$INTERVAL"
  _new_en="$ENABLED"

  while [ $# -gt 0 ]; do
    case "$1" in
      --gw-b64|--key-b64|--interval|--enabled)
        if [ $# -lt 2 ]; then
          echo '{"ok":false,"error":"参数缺少取值"}'
          exit 1
        fi
        case "$1" in
          --gw-b64) _gw_b64="$2" ;;
          --key-b64) _key_b64="$2" ;;
          --interval) _new_int="$2" ;;
          --enabled) _new_en="$2" ;;
        esac
        shift 2
        ;;
      *) shift ;;
    esac
  done

  case "$_new_int" in
    ''|*[!0-9]*) echo '{"ok":false,"error":"interval 必须为整数"}'; exit 1 ;;
  esac
  if [ "$_new_int" -lt 60 ]; then _new_int=60; fi
  if [ "$_new_int" -gt 1800 ]; then _new_int=1800; fi

  case "$_new_en" in
    0|1) ;;
    *) echo '{"ok":false,"error":"enabled 仅支持 0 或 1"}'; exit 1 ;;
  esac

  _new_gw="$GW"
  if [ -n "$_gw_b64" ] && [ "$_gw_b64" != "-" ]; then
    case "$_gw_b64" in
      *[!A-Za-z0-9+/=]*) echo '{"ok":false,"error":"gw-b64 不是合法的 base64 字符"}'; exit 1 ;;
    esac
    if ! _decoded=$(decode_b64 "$_gw_b64"); then
      echo '{"ok":false,"error":"网关地址 base64 解码失败"}'
      exit 1
    fi
    _decoded=$(printf '%s' "$_decoded" | tr -d '\r\n[:cntrl:]')
    while [ "${_decoded%/}" != "$_decoded" ]; do _decoded="${_decoded%/}"; done
    if ! valid_gateway "$_decoded"; then
      echo '{"ok":false,"error":"网关地址必须以 http:// 或 https:// 开头且不含特殊字符"}'
      exit 1
    fi
    _new_gw="$_decoded"
  fi

  _new_key="$API_KEY"
  if [ -n "$_key_b64" ] && [ "$_key_b64" != "-" ]; then
    case "$_key_b64" in
      *[!A-Za-z0-9+/=]*) echo '{"ok":false,"error":"key-b64 不是合法的 base64 字符"}'; exit 1 ;;
    esac
    if ! _dk=$(decode_b64 "$_key_b64"); then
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
  _safe_log_gw=$(json_esc "$GW")
  log_line "配置已更新（gateway=${_safe_log_gw}，interval=${INTERVAL}s，enabled=${ENABLED}）"
  echo '{"ok":true,"message":"配置已保存"}'
}

# 单次刷票执行器（mkdir 原子互斥锁防并发，外层超时硬兜底，trap 保证异常退出也清理临时文件）
run_single_cycle() {
  local_gw="$1"
  local_key="$2"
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

  # mkdir 原子锁防守护 _cycle 与用户手动 run_now 并发争抢插件私有 job.conf
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    # 清理超过 120 秒的异常残留锁目录（仅删本模块固定 lock.d 内 owner.pid 再 rmdir，绝不通配删除）
    _lk_ts=$(cat "$LOCK_DIR/owner.ts" 2>/dev/null | tr -d ' \r\n' || echo 0)
    case "$_lk_ts" in ''|*[!0-9]*) _lk_ts=0 ;; esac
    _now_s=$(date +%s 2>/dev/null || echo 0)
    if [ "$_lk_ts" -gt 0 ] && [ $(( _now_s - _lk_ts )) -gt 120 ]; then
      rm -f "$LOCK_DIR/owner.ts" "$LOCK_DIR/out.txt" 2>/dev/null || true
      rmdir "$LOCK_DIR" 2>/dev/null || true
    fi
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '{"ok":false,"genSummary":"已有刷票任务正在执行，请稍候","pushSummary":"本次未重复执行"}\n'
      return 1
    fi
  fi
  date +%s > "$LOCK_DIR/owner.ts" 2>/dev/null || true

  OUT=""
  # 外层看门狗：优先 toybox timeout；若不存在则用纯 shell 后台定时器兜底，最多 70 秒强杀 worker 子 shell
  if command -v timeout >/dev/null 2>&1; then
    OUT=$(timeout -k 5 70 "$MODDIR/bin/worker.sh" "$local_gw" 2>&1) || true
  else
    (
      "$MODDIR/bin/worker.sh" "$local_gw" > "$LOCK_DIR/out.txt" 2>&1 &
      _wp=$!
      _i=0
      while [ "$_i" -lt 70 ]; do
        kill -0 "$_wp" 2>/dev/null || break
        sleep 1
        _i=$((_i + 1))
      done
      if kill -0 "$_wp" 2>/dev/null; then
        kill "$_wp" 2>/dev/null || true
        sleep 1
        kill -9 "$_wp" 2>/dev/null || true
      fi
    )
    OUT=$(cat "$LOCK_DIR/out.txt" 2>/dev/null || true)
    rm -f "$LOCK_DIR/out.txt" 2>/dev/null || true
  fi

  rm -f "$LOCK_DIR/owner.ts" "$LOCK_DIR/out.txt" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true

  GEN_OK=$(printf '%s\n' "$OUT" | grep '^GEN_OK=' | tail -n 1 | cut -d= -f2-)
  GEN_SUM=$(printf '%s\n' "$OUT" | grep '^GEN_SUMMARY=' | tail -n 1 | cut -d= -f2-)
  PUSH_SUM=$(printf '%s\n' "$OUT" | grep '^PUSH_SUMMARY=' | tail -n 1 | cut -d= -f2-)
  NOW_MS=$(($(date +%s 2>/dev/null || echo 0) * 1000))

  if [ -z "$GEN_SUM" ]; then GEN_SUM="刷票超时或被中止"; fi
  if [ -z "$PUSH_SUM" ]; then PUSH_SUM="未推送"; fi

  _tmpres="$RESULT_FILE.tmp.$$"
  {
    printf 'last_run_at=%s\n' "$NOW_MS"
    printf 'last_gen_summary=%s\n' "$(printf '%s' "$GEN_SUM" | tr '=' '-' | tr '\r\n' '  ')"
    printf 'last_push_summary=%s\n' "$(printf '%s' "$PUSH_SUM" | tr '=' '-' | tr '\r\n' '  ')"
    if [ "$GEN_OK" = "1" ] && printf '%s' "$PUSH_SUM" | grep -q "HTTP 200"; then
      printf 'last_success_at=%s\n' "$NOW_MS"
    else
      _prev_ok=$(grep '^last_success_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
      case "$_prev_ok" in ''|*[!0-9]*) _prev_ok=0 ;; esac
      printf 'last_success_at=%s\n' "$_prev_ok"
    fi
  } > "$_tmpres" && chmod 0600 "$_tmpres" && mv "$_tmpres" "$RESULT_FILE"

  log_line "本轮结果：生成[$(json_esc "$GEN_SUM")] / 推送[$(json_esc "$PUSH_SUM")]"
  SAFE_GEN=$(json_esc "$GEN_SUM")
  SAFE_PUSH=$(json_esc "$PUSH_SUM")
  if [ "$GEN_OK" = "1" ] && printf '%s' "$PUSH_SUM" | grep -q "HTTP 200"; then
    printf '{"ok":true,"genSummary":"%s","pushSummary":"%s"}\n' "$SAFE_GEN" "$SAFE_PUSH"
    return 0
  else
    printf '{"ok":false,"genSummary":"%s","pushSummary":"%s"}\n' "$SAFE_GEN" "$SAFE_PUSH"
    return 1
  fi
}

# 仅终止本模块自身的守护脚本与 worker 子进程（按 /proc/<pid>/cmdline 完整参数精确匹配 + 零 fork，绝不误杀无关进程）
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
  # 同时清理遗留的互斥锁，避免停止后下次启动被旧锁阻塞
  rm -f "$LOCK_DIR/owner.ts" "$LOCK_DIR/out.txt" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

cmd_start() {
  _pid=$(get_daemon_pid)
  if [ -n "$_pid" ]; then
    echo "{\"ok\":true,\"running\":true,\"pid\":$_pid,\"message\":\"守护已在运行\"}"
    return 0
  fi
  # 启动前清理可能残留的旧子进程与 stop.flag，保证单实例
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

  ELAPSED=0
  while [ "\$ELAPSED" -lt "\$INT_S" ] && [ ! -f "\$P_DIR/stop.flag" ]; do
    sleep 5 &
    CYCLE_PID=\$!
    wait "\$CYCLE_PID" 2>/dev/null || true
    CYCLE_PID=""
    ELAPSED=\$((ELAPSED + 5))
  done
done
exit 0
EOF
  } > "$RUN_SCRIPT"
  chmod 0700 "$RUN_SCRIPT"
  chown 0:0 "$RUN_SCRIPT" 2>/dev/null || true

  # 以 nohup 拉起守护脚本并记录其进程 PID，随后用 is_pid_alive 核验确认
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
  # 仅更新 auto_enabled=0，不碰网关与密钥行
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
    _wb_ver=$(dumpsys package com.tencent.workbuddy.app 2>/dev/null | grep -m 1 'versionName=' | cut -d= -f2- | tr -d ' \r')
  fi

  _last_run=$(grep '^last_run_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _last_ok=$(grep '^last_success_at=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo 0)
  _gen_s=$(grep '^last_gen_summary=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo "尚未生成")
  _push_s=$(grep '^last_push_summary=' "$RESULT_FILE" 2>/dev/null | head -n 1 | cut -d= -f2- || echo "尚未推送")
  case "$_last_run" in ''|*[!0-9]*) _last_run=0 ;; esac
  case "$_last_ok" in ''|*[!0-9]*) _last_ok=0 ;; esac

  _next_sec=-1
  if [ "$RUNNING" = "true" ] && [ "$_last_run" -gt 0 ]; then
    _now_ms=$(($(date +%s) * 1000))
    _elapsed_s=$(( (_now_ms - _last_run) / 1000 ))
    _next_sec=$(( INTERVAL - _elapsed_s ))
    [ "$_next_sec" -lt 0 ] && _next_sec=0
  fi

  _gw_mask=$(printf '%s' "$GW" | sed -E 's#(https?://)[^/@:]+:[^/@]*@#\1***:***@#g')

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
  run_now) run_single_cycle "$GW" "$API_KEY" ;;
  _cycle) run_single_cycle "$GW" "$API_KEY" >/dev/null 2>&1 || true ;;
  _stop_clean)
    # 供 uninstall.sh 调用：只停进程不重建配置目录（uninstall 随后会删除整个固定目录）
    touch "$STOP_FLAG" 2>/dev/null || true
    _pid=$(get_daemon_pid)
    [ -n "$_pid" ] && kill "$_pid" 2>/dev/null || true
    kill_module_procs
    [ -n "$_pid" ] && is_pid_alive "$_pid" && kill -9 "$_pid" 2>/dev/null || true
    echo '{"ok":true}'
    ;;
  logs)
    if [ -f "$LOG_FILE" ]; then
      tail -n 40 "$LOG_FILE" | sed -E 's/(Bearer )[A-Za-z0-9._-]+/\1****/g'
    else
      echo "(暂无日志)"
    fi
    ;;
  *)
    echo "Usage: $0 {status|config set ...|start|stop|restart|run_now|logs|autostart}" >&2
    exit 1
    ;;
esac
