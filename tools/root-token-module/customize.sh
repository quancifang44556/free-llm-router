#!/system/bin/sh
# WorkBuddy Token Module Installer — by 酷安 @Enki_Ng (MIT License)
# 安全红线：纯用户态后台守护模块，SKIPMOUNT=true 绝不挂载/覆盖任何 /system 文件，不改 build.prop，不改 SELinux 状态。

SKIPMOUNT=true
PROPFILE=false
POSTFSDATA=false
LATESTARTSERVICE=true

ui_print "--------------------------------"
ui_print "  WorkBuddy 设备令牌守护 (Root版)"
ui_print "  作者：酷安 @Enki_Ng  |  MIT 开源"
ui_print "--------------------------------"

ARCH=$(getprop ro.product.cpu.abi)
ui_print "- 设备架构: $ARCH"
if [ "$ARCH" != "arm64-v8a" ]; then
  ui_print "! 警告：本模块面向 ARM64 手机适配，当前架构 $ARCH 未实测，将按纯 Java/脚本跨架构兼容模式尝试安装。"
fi

# 不在安装阶段触碰系统属性，不联网，不杀进程。
# 仅设置模块自身文件权限（KernelSU / Magisk 亦会在 install_module 中设置标准权限，这里再显式确保可执行位）。
if [ -d "$MODPATH/bin" ]; then
  set_perm_recursive "$MODPATH/bin" 0 0 0755 0755
fi
if [ -d "$MODPATH/plugin" ]; then
  set_perm_recursive "$MODPATH/plugin" 0 0 0755 0644
fi
if [ -d "$MODPATH/webroot" ]; then
  set_perm_recursive "$MODPATH/webroot" 0 0 0755 0644
fi

# 安装阶段用 timeout 25 硬超时尝试静默安装内嵌工作组件（防 PM 繁忙卡安装页；失败不影响模块安装，首次刷票会自动重试）
if [ -f "$MODPATH/plugin/worker.apk" ]; then
  ui_print "- 正在安装内置无界面工作组件 (com.free.llmrouter.wkroot)..."
  if command -v timeout >/dev/null 2>&1; then
    timeout 25 pm install -r "$MODPATH/plugin/worker.apk" >/dev/null 2>&1 || true
  else
    pm install -r "$MODPATH/plugin/worker.apk" >/dev/null 2>&1 || true
  fi
  if pm path com.free.llmrouter.wkroot >/dev/null 2>&1; then
    ui_print "√ 工作组件已就绪"
    cmd deviceidle whitelist +com.free.llmrouter.wkroot >/dev/null 2>&1 || true
    cmd appops set com.free.llmrouter.wkroot RUN_IN_BACKGROUND allow >/dev/null 2>&1 || true
  else
    ui_print "! 提示：工作组件暂未自动安装成功，首次刷票时会自动重试安装。"
  fi
fi
[ -f "$MODPATH/service.sh" ] && set_perm "$MODPATH/service.sh" 0 0 0755
[ -f "$MODPATH/action.sh" ] && set_perm "$MODPATH/action.sh" 0 0 0755
[ -f "$MODPATH/uninstall.sh" ] && set_perm "$MODPATH/uninstall.sh" 0 0 0755

# 持久化配置与状态目录放在 /data/adb/flr_wb_token（模块更新或卸载重刷不丢配置），权限 0700 防其它应用读取 API_KEY。
PERSIST_DIR=/data/adb/flr_wb_token
mkdir -p "$PERSIST_DIR"
chmod 0700 "$PERSIST_DIR"
chown 0:0 "$PERSIST_DIR"

# 默认配置（不存在时才创建，绝不覆盖用户已有配置）
if [ ! -f "$PERSIST_DIR/config.conf" ]; then
  cat > "$PERSIST_DIR/config.conf" <<'EOF'
gateway_url=http://127.0.0.1:11451
api_key=
interval_sec=180
auto_enabled=0
EOF
  chmod 0600 "$PERSIST_DIR/config.conf"
  chown 0:0 "$PERSIST_DIR/config.conf"
fi

ui_print "- 安装目录: $MODPATH"
ui_print "- 配置目录: $PERSIST_DIR (权限 0700)"
ui_print "- 安全说明: 本模块不挂载系统分区、不修改 SELinux、不注入系统进程，卸载零残留。"
ui_print "- 下一步: 重启手机生效；在 KernelSU 模块列表点击本模块的「WebUI / 网页管理」按钮配置网关与密钥。"
ui_print "- 提示: 只需手机已安装官方 WorkBuddy（无需打开、无需登录），本模块即可自动刷票。"
