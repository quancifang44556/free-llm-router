package com.free.llmrouter.tokentool;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final int BG = Color.rgb(245, 245, 247);
    private static final int SURFACE = Color.WHITE;
    private static final int TEXT_MAIN = Color.rgb(29, 29, 31);
    private static final int TEXT_SUB = Color.rgb(110, 110, 115);
    private static final int BLUE = Color.rgb(0, 113, 227);
    private static final int GREEN = Color.rgb(48, 209, 88);
    private static final int ORANGE = Color.rgb(255, 159, 10);
    private static final int RED = Color.rgb(255, 69, 58);

    private TextView wbStatusVal, genStatusVal, pushStatusVal, lastTimeVal, lastErrText, nextRunText;
    private EditText gwInput, keyInput, intervalInput;
    private Switch autoSwitch;
    private Button primaryBtn, stopBtn, saveBtn, batteryBtn, exactAlarmBtn;
    private boolean updatingSwitch = false;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private FrameLayout rootFrame;
    private View hudToast;
    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { refreshStatus(); }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);

        rootFrame = new FrameLayout(this);
        rootFrame.setBackgroundColor(BG);

        ScrollView sv = new ScrollView(this);
        sv.setBackgroundColor(BG);
        sv.setClipToPadding(false);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        content.setPadding(pad, dp(26), pad, dp(40));
        sv.addView(content);
        rootFrame.addView(sv, new FrameLayout.LayoutParams(-1, -1));

        // Header
        TextView title = text("WorkBuddy Token 助手", 24, TEXT_MAIN, true);
        content.addView(title);
        TextView subtitle = text("本机图灵盾直出 · 无需 Root · 自动续期 X-Device-Token", 13, TEXT_SUB, false);
        LinearLayout.LayoutParams subLp = lp(-1, -2);
        subLp.setMargins(0, dp(6), 0, dp(20));
        content.addView(subtitle, subLp);

        // Status Bento 2x2
        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        wbStatusVal = makeBentoCard(row1, "官方 WorkBuddy", "检测中...", 0, true);
        genStatusVal = makeBentoCard(row1, "最近一次生成", "尚未生成", 1, true);
        content.addView(row1, lp(-1, -2));

        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        pushStatusVal = makeBentoCard(row2, "网关推送状态", "待配置", 0, false);
        lastTimeVal = makeBentoCard(row2, "最近成功时间", "--:--:--", 1, false);
        LinearLayout.LayoutParams r2lp = lp(-1, -2);
        r2lp.setMargins(0, dp(12), 0, dp(20));
        content.addView(row2, r2lp);

        // Config Card
        LinearLayout card = cardContainer();
        LinearLayout.LayoutParams cardLp = lp(-1, -2);
        cardLp.setMargins(0, 0, 0, dp(16));
        content.addView(card, cardLp);

        card.addView(text("网关推送配置", 16, TEXT_MAIN, true));
        TextView tip = text("支持本机 chroot 网关（127.0.0.1:11451），也支持推给电脑局域网 IP 或远程公网网关。", 12, TEXT_SUB, false);
        tip.setPadding(0, dp(4), 0, dp(14));
        card.addView(tip);

        card.addView(label("网关地址"));
        gwInput = input(Prefs.gateway(this), InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false);
        card.addView(gwInput, lp(-1, dp(46)));

        card.addView(label("网关 API_KEY（Bearer 管理密钥）"));
        keyInput = input(Prefs.apiKey(this), InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, true);
        card.addView(keyInput, lp(-1, dp(46)));

        card.addView(label("自动刷新间隔（秒，建议 180 秒；动态 TTL 最低 30 分钟）"));
        intervalInput = input(String.valueOf(Prefs.intervalSec(this)), InputType.TYPE_CLASS_NUMBER, false);
        card.addView(intervalInput, lp(-1, dp(46)));

        LinearLayout switchRow = new LinearLayout(this);
        switchRow.setOrientation(LinearLayout.HORIZONTAL);
        switchRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams srLp = lp(-1, -2);
        srLp.setMargins(0, dp(14), 0, dp(10));
        TextView swLabel = text("开启后台自动续期守护（含开机/升级自启）", 14, TEXT_MAIN, false);
        switchRow.addView(swLabel, new LinearLayout.LayoutParams(0, -2, 1f));
        autoSwitch = new Switch(this);
        autoSwitch.setChecked(Prefs.autoEnabled(this));
        autoSwitch.setOnCheckedChangeListener((buttonView, isChecked) -> {
            if (updatingSwitch) return;
            String gw = gwInput.getText().toString().trim();
            if (isChecked && TokenPusher.isInsecurePublicHttp(gw)) {
                showHud("警告：公网网关请使用 https:// 防止主密钥明文传输");
            }
            saveInputsQuietly(isChecked);
            if (isChecked) TokenService.start(this);
            else TokenService.stop(this);
            refreshStatus();
            showHud(isChecked ? "后台自动续期已开启" : "后台自动续期已关闭");
        });
        switchRow.addView(autoSwitch);
        card.addView(switchRow, srLp);

        // Buttons: 1 primary (#0071E3) + neutral secondary buttons
        primaryBtn = new Button(this);
        primaryBtn.setText("立即生成并推送一次");
        primaryBtn.setTextSize(15);
        primaryBtn.setTextColor(Color.WHITE);
        primaryBtn.setTypeface(Typeface.DEFAULT_BOLD);
        primaryBtn.setAllCaps(false);
        primaryBtn.setBackground(rounded(BLUE, dp(14)));
        LinearLayout.LayoutParams pBtnLp = lp(-1, dp(50));
        pBtnLp.setMargins(0, dp(10), 0, dp(10));
        primaryBtn.setOnClickListener(v -> {
            if (v.getWidth() > 0) {
                v.animate().scaleX(0.98f).scaleY(0.98f).setDuration(90).withEndAction(() ->
                        v.animate().scaleX(1f).scaleY(1f).setDuration(120).start()).start();
            }
            String gw = gwInput.getText().toString().trim();
            if (TokenPusher.isInsecurePublicHttp(gw)) {
                showHud("警告：公网网关请使用 https:// 防止主密钥明文传输");
            }
            saveInputsQuietly(autoSwitch.isChecked());
            primaryBtn.setText("正在生成并推送...");
            primaryBtn.setEnabled(false);
            TokenService.runNow(this);
        });
        card.addView(primaryBtn, pBtnLp);

        LinearLayout secRow = new LinearLayout(this);
        secRow.setOrientation(LinearLayout.HORIZONTAL);
        saveBtn = secondaryButton("仅保存配置");
        saveBtn.setOnClickListener(v -> {
            String gw = gwInput.getText().toString().trim();
            saveInputsQuietly(autoSwitch.isChecked());
            if (TokenPusher.isInsecurePublicHttp(gw)) {
                showHud("已保存（警告：公网地址请改用 https://）");
            } else {
                showHud("配置已保存");
            }
            refreshStatus();
        });
        LinearLayout.LayoutParams s1 = new LinearLayout.LayoutParams(0, dp(44), 1f);
        s1.setMargins(0, 0, dp(8), 0);
        secRow.addView(saveBtn, s1);

        stopBtn = secondaryButton("停止守护");
        stopBtn.setOnClickListener(v -> {
            TokenService.stop(this);
            updatingSwitch = true;
            autoSwitch.setChecked(false);
            updatingSwitch = false;
            refreshStatus();
            showHud("已停止后台守护");
        });
        LinearLayout.LayoutParams s2 = new LinearLayout.LayoutParams(0, dp(44), 1f);
        s2.setMargins(dp(8), 0, 0, 0);
        secRow.addView(stopBtn, s2);
        card.addView(secRow, lp(-1, -2));

        // Status details card
        LinearLayout detail = cardContainer();
        LinearLayout.LayoutParams dLp = lp(-1, -2);
        dLp.setMargins(0, 0, 0, dp(16));
        content.addView(detail, dLp);
        detail.addView(text("运行详情", 16, TEXT_MAIN, true));
        lastErrText = text("", 13, TEXT_SUB, false);
        lastErrText.setPadding(0, dp(10), 0, dp(6));
        lastErrText.setTextIsSelectable(true);
        detail.addView(lastErrText);
        nextRunText = text("", 12, TEXT_SUB, false);
        detail.addView(nextRunText);

        // Battery whitelist
        batteryBtn = secondaryButton("检查并申请忽略电池优化（防杀后台）");
        batteryBtn.setOnClickListener(v -> {
            try {
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent i = new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    i.setData(android.net.Uri.parse("package:" + getPackageName()));
                    startActivity(i);
                } else {
                    showHud("已在电池优化白名单中");
                }
            } catch (Throwable t) {
                showHud("请手动前往系统设置允许后台运行");
            }
        });
        content.addView(batteryBtn, lp(-1, dp(44)));

        // OEM autostart settings shortcut (MIUI / OriginOS / ColorOS / HarmonyOS)
        Button autostartBtn = secondaryButton("打开系统自启动设置（小米/vivo/OPPO/华为必开）");
        LinearLayout.LayoutParams asLp = lp(-1, dp(44));
        asLp.setMargins(0, dp(10), 0, 0);
        autostartBtn.setOnClickListener(v -> openAutostartSettings());
        content.addView(autostartBtn, asLp);

        // Android 12+ exact alarm permission shortcut
        exactAlarmBtn = secondaryButton("允许精确闹钟（闹钟和提醒，Android 14+ 必开）");
        LinearLayout.LayoutParams eaLp = lp(-1, dp(44));
        eaLp.setMargins(0, dp(10), 0, 0);
        exactAlarmBtn.setOnClickListener(v -> openExactAlarmSettings());
        content.addView(exactAlarmBtn, eaLp);

        // Xiaomi MIUI / HyperOS powerkeeper unrestricted shortcut
        Button miuiPowerBtn = secondaryButton("省电策略设为无限制（小米 HyperOS 必设）");
        LinearLayout.LayoutParams mpLp = lp(-1, dp(44));
        mpLp.setMargins(0, dp(10), 0, 0);
        miuiPowerBtn.setOnClickListener(v -> openMiuiPowerSettings());
        content.addView(miuiPowerBtn, mpLp);

        // Notes card
        LinearLayout notes = cardContainer();
        LinearLayout.LayoutParams nLp = lp(-1, -2);
        nLp.setMargins(0, dp(16), 0, 0);
        content.addView(notes, nLp);
        notes.addView(text("使用须知", 14, TEXT_MAIN, true));
        String[] lines = new String[]{
            "1. 必须安装官方 WorkBuddy：本工具只有约 62 KB，是在本机内存中直接调用官方 WorkBuddy App 内置的国内图灵盾库（libturingbase.so）来生成完整令牌。手机上必须安装官方 WorkBuddy 且不要卸载，但无需打开官方 App、官方 App 内也无需登录！",
            "2. 本工具自身无需登录：生成的是手机设备级风控令牌，不需要登录任何第三方或腾讯账号。",
            "3. 推给本机网关：与手机 chroot 同机时填 http://127.0.0.1:11451；推给电脑/服务器：同一 Wi-Fi 填电脑局域网 IP（如 http://192.168.1.5:11451），异地填公网域名 https://你的域名。",
            "4. API_KEY：填目标网关的主密钥（chroot 内执行 cat /opt/free-llm-router/.env 可查看）。注意若网关配置了 DEVICE_TOKEN_FILE 文件刷票，文件优先级高于手机推送。",
            "5. 网关账号登录说明：Token 助手无需登录，但如果网关面板里的国内版（CN）账号此前已失效/被吊销，首次推送成功后请到网关面板重新微信扫码登录一次以绑定有效令牌；后续保持本工具在线即可自动续期。",
            "6. 后台保活说明：请同时开启「自动续期开关」+「忽略电池优化」+「系统自启动」。小米/vivo/OPPO/华为等国产 ROM 必须在系统设置中手动允许自启动，并在最近任务卡片下拉锁定本 App；不要手动「强行停止」本应用（强行停止会禁用闹钟与开机自启，直到下次手动打开）。",
            "7. 不影响原有用法：若你的 Windows 电脑已用桌面 WorkBuddy 自动刷票，或网关已用 wine 定时刷 DEVICE_TOKEN_FILE，可保持原状独立运行，不必对同一网关混用多个来源。"
        };
        for (String s : lines) {
            TextView t = text(s, 12, TEXT_SUB, false);
            t.setPadding(0, dp(8), 0, 0);
            t.setLineSpacing(dp(3), 1.0f);
            notes.addView(t);
        }

        setContentView(rootFrame);
        handleLaunchIntent(getIntent());

        refreshStatus();

        IntentFilter filter = new IntentFilter(TokenService.BROADCAST_STATUS);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, filter);
        }

        // Request notification permission on Android 13+
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1);
            }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLaunchIntent(intent);
        refreshStatus();
    }

    private void handleLaunchIntent(Intent launch) {
        // 安全红线：MainActivity 是 exported 组件，严禁外部 App 通过 Intent 静默覆盖 gateway / api_key
        // 或远程触发前台服务与 WakeLock（防范本地 DoS）。所有操作仅在 App 界面内手动触发。
    }

    private void saveInputsQuietly(boolean enabled) {
        String gw = gwInput.getText().toString().trim();
        String key = keyInput.getText().toString().trim();
        int interval = Prefs.DEFAULT_INTERVAL_SEC;
        try { interval = Integer.parseInt(intervalInput.getText().toString().trim()); } catch (Throwable ignore) {}
        Prefs.saveConfig(this, gw, key, interval, enabled);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshStatus();
        uiHandler.postDelayed(autoPoll, 1500);
    }

    @Override
    protected void onPause() {
        super.onPause();
        uiHandler.removeCallbacks(autoPoll);
    }

    private final Runnable autoPoll = new Runnable() {
        @Override public void run() {
            refreshStatus();
            uiHandler.postDelayed(this, 2000);
        }
    };

    @Override
    protected void onDestroy() {
        super.onDestroy();
        try { unregisterReceiver(statusReceiver); } catch (Throwable ignore) {}
        uiHandler.removeCallbacksAndMessages(null);
    }

    private void refreshStatus() {
        boolean wbInstalled = false;
        try {
            getPackageManager().getApplicationInfo("com.tencent.workbuddy.app", 0);
            wbInstalled = true;
        } catch (Throwable ignore) {}
        wbStatusVal.setText(wbInstalled ? "已安装" : "未安装");
        wbStatusVal.setTextColor(wbInstalled ? TEXT_MAIN : RED);

        android.content.SharedPreferences p = Prefs.get(this);
        String gen = p.getString(Prefs.KEY_LAST_GEN, "尚未生成");
        genStatusVal.setText(gen.startsWith("成功") ? "正常" : (gen.startsWith("失败") ? "失败" : "未生成"));
        genStatusVal.setTextColor(gen.startsWith("成功") ? TEXT_MAIN : (gen.startsWith("失败") ? RED : TEXT_SUB));

        String push = p.getString(Prefs.KEY_LAST_PUSH, "尚未推送");
        pushStatusVal.setText(push.contains("成功") ? "已就绪" : (push.startsWith("未") ? "待推送" : "异常"));
        pushStatusVal.setTextColor(push.contains("成功") ? TEXT_MAIN : (push.contains("失败") ? RED : TEXT_SUB));

        long lastOk = p.getLong(Prefs.KEY_LAST_SUCCESS_AT, 0L);
        if (lastOk > 0) {
            lastTimeVal.setText(new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date(lastOk)));
            lastTimeVal.setTextColor(System.currentTimeMillis() - lastOk < 15 * 60_000L ? TEXT_MAIN : ORANGE);
        } else {
            lastTimeVal.setText("--:--:--");
            lastTimeVal.setTextColor(TEXT_SUB);
        }

        lastErrText.setText("最近一次生成详情：" + gen + "\n最近一次推送详情：" + push);
        long nextAt = p.getLong(Prefs.KEY_NEXT_RUN_AT, 0L);
        if (p.getBoolean(Prefs.KEY_ENABLED, false) && nextAt > System.currentTimeMillis()) {
            long sec = Math.max(0, (nextAt - System.currentTimeMillis()) / 1000);
            nextRunText.setText("下次自动续期倒计时：" + sec + " 秒");
        } else {
            nextRunText.setText(p.getBoolean(Prefs.KEY_ENABLED, false) ? "自动续期已开启（等待任务调度）" : "当前未开启自动续期");
        }

        boolean runningCycle = p.getBoolean(Prefs.KEY_CYCLE_RUNNING, false);
        if (runningCycle) {
            primaryBtn.setEnabled(false);
            primaryBtn.setText("正在生成并推送...");
        } else {
            primaryBtn.setEnabled(true);
            primaryBtn.setText("立即生成并推送一次");
        }
        if (exactAlarmBtn != null) {
            boolean exactOk = AlarmScheduler.canScheduleExact(this);
            exactAlarmBtn.setText(exactOk ? "精确闹钟权限：已允许" : "允许精确闹钟（未授权 · Android 14+ 必开）");
            exactAlarmBtn.setTextColor(exactOk ? TEXT_MAIN : ORANGE);
        }
        updatingSwitch = true;
        autoSwitch.setChecked(p.getBoolean(Prefs.KEY_ENABLED, false));
        updatingSwitch = false;
    }

    private void openExactAlarmSettings() {
        if (AlarmScheduler.canScheduleExact(this)) {
            showHud("已拥有精确闹钟权限");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                Intent i = new Intent(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                i.setData(android.net.Uri.parse("package:" + getPackageName()));
                startActivity(i);
                showHud("请开启「允许设置闹钟和提醒」");
                return;
            }
        } catch (Throwable ignore) {}
        try {
            Intent details = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            details.setData(android.net.Uri.parse("package:" + getPackageName()));
            startActivity(details);
            showHud("请在应用详情中允许「闹钟和提醒」");
        } catch (Throwable t) {
            showHud("请前往系统设置 -> 特殊应用权限 -> 闹钟和提醒 手动开启");
        }
    }

    private void openMiuiPowerSettings() {
        try {
            Intent i = new Intent();
            i.setClassName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity");
            i.putExtra("package_name", getPackageName());
            i.putExtra("package_label", "Token 助手");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            showHud("请选择「无限制」");
            return;
        } catch (Throwable ignore) {}
        try {
            Intent details = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            details.setData(android.net.Uri.parse("package:" + getPackageName()));
            startActivity(details);
            showHud("请在「省电策略 / 耗电管理」中设为「无限制」");
        } catch (Throwable t) {
            showHud("请前往系统应用详情将省电策略设为「无限制」");
        }
    }

    private void openAutostartSettings() {
        String mfr = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase();
        Intent intent = new Intent();
        try {
            if (mfr.contains("xiaomi") || mfr.contains("redmi")) {
                intent.setClassName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity");
            } else if (mfr.contains("vivo") || mfr.contains("iqoo")) {
                intent.setClassName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity");
            } else if (mfr.contains("oppo") || mfr.contains("realme") || mfr.contains("oneplus")) {
                intent.setClassName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity");
            } else if (mfr.contains("huawei") || mfr.contains("honor")) {
                intent.setClassName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity");
            } else if (mfr.contains("samsung")) {
                intent.setClassName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity");
            }
            if (intent.getComponent() != null) {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                showHud("请在列表中找到「Token 助手」并允许自启动");
                return;
            }
        } catch (Throwable ignore) {}
        try {
            Intent details = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            details.setData(android.net.Uri.parse("package:" + getPackageName()));
            startActivity(details);
            showHud("未找到专用自启动页，请在应用详情中开启后台运行权限");
        } catch (Throwable t) {
            showHud("请前往系统设置手动开启 Token 助手自启动");
        }
    }

    private void showHud(String msg) {
        if (rootFrame == null) return;
        if (hudToast != null) rootFrame.removeView(hudToast);
        TextView tv = new TextView(this);
        tv.setText(msg);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(14);
        tv.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        tv.setPadding(dp(20), dp(11), dp(20), dp(11));
        GradientDrawable bg = rounded(Color.rgb(28, 28, 30), dp(30));
        bg.setAlpha(235);
        tv.setBackground(bg);
        tv.setGravity(Gravity.CENTER);

        FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        flp.setMargins(0, dp(48), 0, 0);
        rootFrame.addView(tv, flp);
        hudToast = tv;
        tv.setAlpha(0f);
        tv.setTranslationY(-dp(8));
        tv.animate().alpha(1f).translationY(0f).setDuration(200).start();
        tv.postDelayed(() -> {
            if (hudToast == tv) {
                tv.animate().alpha(0f).setDuration(200).withEndAction(() -> rootFrame.removeView(tv)).start();
            }
        }, 2200);
    }

    // ── UI Helpers ──
    private TextView makeBentoCard(LinearLayout parent, String label, String val, int index, boolean isFirstRow) {
        LinearLayout box = cardContainer();
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0, -2, 1f);
        if (index == 0) p.setMargins(0, isFirstRow ? 0 : dp(12), dp(6), 0);
        else p.setMargins(dp(6), isFirstRow ? 0 : dp(12), 0, 0);

        TextView l = text(label, 12, TEXT_SUB, false);
        box.addView(l);
        TextView v = text(val, 22, TEXT_MAIN, true);
        v.setTypeface(Typeface.SANS_SERIF);
        v.getPaint().setSubpixelText(true);
        LinearLayout.LayoutParams vLp = lp(-1, -2);
        vLp.setMargins(0, dp(8), 0, 0);
        box.addView(v, vLp);
        parent.addView(box, p);
        return v;
    }

    private LinearLayout cardContainer() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = rounded(SURFACE, dp(16));
        bg.setStroke(dp(1), Color.argb(15, 0, 0, 0));
        l.setBackground(bg);
        l.setPadding(dp(16), dp(16), dp(16), dp(16));
        l.setElevation(dp(1));
        return l;
    }

    private TextView label(String s) {
        TextView t = text(s, 12, TEXT_SUB, false);
        t.setPadding(0, dp(10), 0, dp(6));
        return t;
    }

    private EditText input(String text, int inputType, boolean mask) {
        EditText e = new EditText(this);
        e.setText(text);
        e.setTextSize(14);
        e.setTextColor(TEXT_MAIN);
        e.setHintTextColor(TEXT_SUB);
        e.setInputType(inputType);
        if (mask) {
            e.setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance());
        }
        e.setPadding(dp(12), 0, dp(12), 0);
        GradientDrawable bg = rounded(Color.rgb(245, 245, 247), dp(10));
        bg.setStroke(dp(1), Color.argb(20, 0, 0, 0));
        e.setBackground(bg);
        return e;
    }

    private Button secondaryButton(String label) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextSize(13);
        b.setTextColor(TEXT_MAIN);
        b.setAllCaps(false);
        b.setBackground(rounded(Color.WHITE, dp(12)));
        GradientDrawable bg = rounded(Color.WHITE, dp(12));
        bg.setStroke(dp(1), Color.argb(32, 0, 0, 0));
        b.setBackground(bg);
        return b;
    }

    private TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private GradientDrawable rounded(int color, int radius) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radius);
        return g;
    }

    private LinearLayout.LayoutParams lp(int w, int h) {
        return new LinearLayout.LayoutParams(w, h);
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }
}
