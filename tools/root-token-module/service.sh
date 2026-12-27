#!/system/bin/sh
# late_start 服务脚本 —— 仅在系统完全开机后尝试拉起守护（绝不阻塞开机动画，绝不执行 setprop / resetprop）
MODDIR=${0%/*}

# 等待开机完成（最长等待 180 秒兜底，避免异常状态下永久循环）
count=0
while [ "$(getprop sys.boot_completed)" != "1" ]; do
  sleep 5
  count=$((count + 1))
  if [ "$count" -ge 36 ]; then
    exit 0
  fi
done

# 网络额外就绪缓冲
sleep 15

if [ -x "$MODDIR/bin/ctl.sh" ]; then
  "$MODDIR/bin/ctl.sh" autostart >/dev/null 2>&1 || true
fi
exit 0
