#!/system/bin/sh
# KernelSU / Magisk / APatch 模块「执行 / Action」按钮回调：立即生成并推送一次
MODDIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
[ -z "$MODDIR" ] && MODDIR="/data/adb/modules/flr_wb_token"
if [ -x "$MODDIR/bin/ctl.sh" ]; then
  "$MODDIR/bin/ctl.sh" run_now
else
  echo "错误：未找到控制脚本 $MODDIR/bin/ctl.sh"
  exit 1
fi
