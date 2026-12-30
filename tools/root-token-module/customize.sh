#!/system/bin/sh
# WorkBuddy Token Module Installer v1.0.2 — by 酷安 @Enki_Ng (MIT License)
# 安全红线：纯用户态后台守护模块，SKIPMOUNT=true 绝不挂载/覆盖任何 /system 文件，不改 build.prop，不改 SELinux 状态。

SKIPMOUNT=true
PROPFILE=false
POSTFSDATA=false
LATESTARTSERVICE=true

ui_print "--------------------------------"
ui_print "  WorkBuddy 设备令牌守护 (Root版)"
ui_print "  版本：v1.0.2  |  作者：酷安 @Enki_Ng"
ui_print "--------------------------------"

ARCH=$(getprop ro.product.cpu.abi)
ui_print "- 设备架构: $ARCH"
if [ "$ARCH" != "arm64-v8a" ]; then
  ui_print "! 警告：本模块面向 ARM64 手机适配，当前架构 $ARCH 未实测，将按纯 Java/脚本跨架构兼容模式尝试安装。"
fi

if [ -d "$MODPATH/bin" ]; then
  set_perm_recursive "$MODPATH/bin" 0 0 0755 0755
fi
if [ -d "$MODPATH/plugin" ]; then
  set_perm_recursive "$MODPATH/plugin" 0 0 0755 0644
fi
if [ -d "$MODPATH/webroot" ]; then
  set_perm_recursive "$MODPATH/webroot" 0 0 0755 0644
fi

# 仅在系统正常启动（BOOTMODE=true）且存在 Binder 服务时安装内嵌工作组件，避免 Recovery 环境阻塞
PKG="com.free.llmrouter.wkroot"
APK="$MODPATH/plugin/worker.apk"
if [ "${BOOTMODE:-true}" = "true" ] && [ -f "$APK" ]; then
  ui_print "- 正在安装内置无界面工作组件 ($PKG)..."
  APK_SZ=$(wc -c < "$APK" 2>/dev/null | tr -d ' \r\n')
  case "$APK_SZ" in ''|*[!0-9]*) APK_SZ=0 ;; esac
  if [ "$APK_SZ" -gt 0 ]; then
    # stdin 流式安装：绕开 Android 10–17 system_server 无权访问 /data/adb（0700 / adb_data_file）的限制
    if command -v timeout >/dev/null 2>&1; then
      INSTALL_OUT=$(timeout 25 pm install -r -S "$APK_SZ" < "$APK" 2>&1 || true)
    else
      INSTALL_OUT=$(pm install -r -S "$APK_SZ" < "$APK" 2>&1 || true)
    fi
  else
    INSTALL_OUT="invalid apk size"
  fi
  if pm path "$PKG" >/dev/null 2>&1; then
    ui_print "√ 工作组件已就绪（v1.0.2）"
    cmd deviceidle whitelist "+$PKG" >/dev/null 2>&1 || true
    cmd appops set "$PKG" RUN_IN_BACKGROUND allow >/dev/null 2>&1 || true
    cmd appops set "$PKG" RUN_ANY_IN_BACKGROUND allow >/dev/null 2>&1 || true
    cmd appops set "$PKG" SCHEDULE_EXACT_ALARM allow >/dev/null 2>&1 || true
    cmd appops set "$PKG" AUTO_START allow >/dev/null 2>&1 || true
  else
    ERR_TAIL=$(printf '%s' "$INSTALL_OUT" | tr '\r\n' '  ' | cut -c 1-100)
    ui_print "! 提示：工作组件暂未自动安装成功（${ERR_TAIL:-unknown}），首次刷票时会自动重试安装。"
  fi
fi

[ -f "$MODPATH/service.sh" ] && set_perm "$MODPATH/service.sh" 0 0 0755
[ -f "$MODPATH/action.sh" ] && set_perm "$MODPATH/action.sh" 0 0 0755
[ -f "$MODPATH/uninstall.sh" ] && set_perm "$MODPATH/uninstall.sh" 0 0 0755

# 持久化配置目录放在 /data/adb/flr_wb_token（0700），升级模块不丢配置
PERSIST_DIR=/data/adb/flr_wb_token
mkdir -p "$PERSIST_DIR"
chmod 0700 "$PERSIST_DIR"
chown 0:0 "$PERSIST_DIR"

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
ui_print "- 下一步: 重启手机生效；在 KernelSU/SukiSU 模块列表打开 WebUI 配置网关与密钥。"
ui_print "- 提示: 只需手机已安装官方 WorkBuddy（无需打开、无需登录），即可自动刷票。"
