#!/system/bin/sh
# 卸载清理脚本 —— 卸载模块内嵌的工作组件并清理本模块固定持久化目录，绝不触碰 /system、官方 WorkBuddy 或其它模块
MODDIR=${0%/*}
PERSIST_DIR="/data/adb/flr_wb_token"
WORKER_PKG="com.free.llmrouter.wkroot"

if [ -f "$MODDIR/bin/ctl.sh" ]; then
  "$MODDIR/bin/ctl.sh" _stop_clean >/dev/null 2>&1 || true
fi

# 确保内嵌工作组件进程也彻底停止并卸载（硬编码包名全等校验，绝不碰官方 WorkBuddy 或 tokentool）
if [ "$WORKER_PKG" = "com.free.llmrouter.wkroot" ]; then
  am force-stop "$WORKER_PKG" >/dev/null 2>&1 || true
  pm uninstall "$WORKER_PKG" >/dev/null 2>&1 || true
fi

# 严格路径校验后删除固定配置目录（无通配符、字符串全等双重保护）
if [ -d "$PERSIST_DIR" ] && [ "$PERSIST_DIR" = "/data/adb/flr_wb_token" ]; then
  rm -rf "$PERSIST_DIR" 2>/dev/null || true
fi
exit 0
