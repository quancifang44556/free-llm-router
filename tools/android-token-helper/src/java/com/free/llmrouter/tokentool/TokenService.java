package com.free.llmrouter.tokentool;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 免 Root 后台设备令牌自动续期前台服务（v1.0.3）：
 * - 单一主调度：AlarmManager 精确到点触发，Handler 仅做 interval + 30s 兜底，杜绝亮屏双推风暴；
 * - 动态 TTL：max(1800, intervalSec * 3)，彻底防息屏抖动或长间隔过期断档；
 * - 401/403 熔断退避 10 分钟（防打爆网关面板限流），瞬时失败前 3 次 60s 快补；
 * - 网络连通性感知：离线跳过空转，恢复联网后按需立即补推。
 */
public class TokenService extends Service {
    public static final String ACTION_START = "com.free.llmrouter.tokentool.ACTION_START";
    public static final String ACTION_STOP = "com.free.llmrouter.tokentool.ACTION_STOP";
    public static final String ACTION_RUN_NOW = "com.free.llmrouter.tokentool.ACTION_RUN_NOW";
    public static final String ACTION_TICK = "com.free.llmrouter.tokentool.ACTION_TICK";
    public static final String BROADCAST_STATUS = "com.free.llmrouter.tokentool.STATUS_CHANGED";

    private static final int NOTIF_ID = 4101;
    private static final String CHANNEL_ID = "token_daemon";
    private static final long AUTH_BACKOFF_MS = 600_000L; // 10 分钟
    private static final long FAST_RETRY_MS = 60_000L;    // 60 秒
    private static final long HANDLER_FALLBACK_PAD_MS = 30_000L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean runningCycle = false;
    private volatile boolean serviceActive = false;
    private volatile boolean destroyed = false;
    private int consecutiveFailCount = 0;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    private final Runnable retryManualRun = new Runnable() {
        @Override public void run() {
            if (!destroyed) runOneCycle(true, pendingManualStartId, pendingCompletion);
        }
    };
    private int pendingManualStartId = -1;
    private Runnable pendingCompletion;

    private final Runnable fallbackTask = new Runnable() {
        @Override
        public void run() {
            if (!serviceActive || destroyed) return;
            if (!runningCycle) {
                runOneCycle(false, -1, new Runnable() {
                    @Override public void run() {
                        if (serviceActive && !destroyed) scheduleNext(nextScheduledDelayMs);
                    }
                });
            }
        }
    };

    private volatile long nextScheduledDelayMs = 180_000L;

    public static void start(Context ctx) {
        Prefs.saveConfig(ctx, Prefs.gateway(ctx), Prefs.apiKey(ctx), Prefs.intervalSec(ctx), true);
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_START);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            AlarmScheduler.schedule(ctx, 60_000L);
        }
    }

    public static void stop(Context ctx) {
        Prefs.saveConfig(ctx, Prefs.gateway(ctx), Prefs.apiKey(ctx), Prefs.intervalSec(ctx), false);
        Prefs.setCycleRunning(ctx, false);
        AlarmScheduler.cancel(ctx);
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_STOP);
        try {
            ctx.stopService(i);
        } catch (Throwable ignore) {}
    }

    public static void runNow(Context ctx) {
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_RUN_NOW);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable ignore) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        registerNetworkRecoveryCallback();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, final int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            serviceActive = false;
            pendingCompletion = null;
            mainHandler.removeCallbacks(retryManualRun);
            mainHandler.removeCallbacks(fallbackTask);
            Prefs.setCycleRunning(this, false);
            stopForegroundCompat(true);
            stopSelf();
            notifyUiChanged();
            return START_NOT_STICKY;
        }

        startForegroundCompat(buildNotification("正在准备刷新设备令牌..."));
        serviceActive = Prefs.autoEnabled(this);

        if (ACTION_RUN_NOW.equals(action)) {
            runOneCycle(true, startId, new Runnable() {
                @Override public void run() {
                    if (serviceActive && !destroyed) {
                        scheduleNext(nextScheduledDelayMs);
                    } else {
                        stopForegroundCompat(false);
                        stopSelf(startId);
                    }
                }
            });
        } else if (ACTION_TICK.equals(action)) {
            if (!serviceActive) {
                stopForegroundCompat(false);
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            long intervalMs = Prefs.intervalSec(this) * 1000L;
            long lastOk = Prefs.get(this).getLong(Prefs.KEY_LAST_SUCCESS_AT, 0L);
            long dedupeWindow = Math.min(30_000L, intervalMs / 3L);
            if (runningCycle || (System.currentTimeMillis() - lastOk < dedupeWindow)) {
                // 去重：当前正在运行或刚刚成功不久，不再重复双推
                scheduleNext(intervalMs);
                return START_STICKY;
            }
            runOneCycle(false, -1, new Runnable() {
                @Override public void run() {
                    if (serviceActive && !destroyed) scheduleNext(nextScheduledDelayMs);
                }
            });
        } else {
            if (serviceActive) {
                long intervalMs = Prefs.intervalSec(this) * 1000L;
                long lastOk = Prefs.get(this).getLong(Prefs.KEY_LAST_SUCCESS_AT, 0L);
                if (System.currentTimeMillis() - lastOk > 60_000L) {
                    runOneCycle(false, -1, new Runnable() {
                        @Override public void run() {
                            if (serviceActive && !destroyed) scheduleNext(nextScheduledDelayMs);
                        }
                    });
                } else {
                    scheduleNext(intervalMs);
                }
            } else {
                stopForegroundCompat(false);
                stopSelf(startId);
            }
        }
        return START_STICKY;
    }

    private void scheduleNext(long delayMs) {
        long clamped = Math.max(60_000L, delayMs);
        mainHandler.removeCallbacks(fallbackTask);
        long nextAt = System.currentTimeMillis() + clamped;
        Prefs.get(this).edit().putLong(Prefs.KEY_NEXT_RUN_AT, nextAt).apply();
        // 单一主调度走 AlarmManager；Handler 延迟多 30s 仅作闹钟丢失兜底，避免撞点双推
        AlarmScheduler.schedule(this, clamped);
        mainHandler.postDelayed(fallbackTask, clamped + HANDLER_FALLBACK_PAD_MS);
        notifyUiChanged();
    }

    private boolean isNetworkAvailable() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network nw = cm.getActiveNetwork();
                if (nw == null) return false;
                NetworkCapabilities caps = cm.getNetworkCapabilities(nw);
                return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            }
            android.net.NetworkInfo info = cm.getActiveNetworkInfo();
            return info != null && info.isConnected();
        } catch (Throwable ignore) {
            return true;
        }
    }

    private void registerNetworkRecoveryCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    mainHandler.postDelayed(new Runnable() {
                        @Override public void run() {
                            if (destroyed || !serviceActive || runningCycle) return;
                            long intervalMs = Prefs.intervalSec(TokenService.this) * 1000L;
                            long lastOk = Prefs.get(TokenService.this).getLong(Prefs.KEY_LAST_SUCCESS_AT, 0L);
                            if (System.currentTimeMillis() - lastOk > Math.max(60_000L, intervalMs / 2L)) {
                                runOneCycle(false, -1, new Runnable() {
                                    @Override public void run() {
                                        if (serviceActive && !destroyed) scheduleNext(nextScheduledDelayMs);
                                    }
                                });
                            }
                        }
                    }, 2_000L);
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Throwable ignore) {}
    }

    private void runOneCycle(final boolean manual, final int manualStartId, final Runnable onComplete) {
        if (runningCycle) {
            if (manual && onComplete != null) {
                pendingManualStartId = manualStartId;
                pendingCompletion = onComplete;
                mainHandler.removeCallbacks(retryManualRun);
                mainHandler.postDelayed(retryManualRun, 800);
            }
            return;
        }

        final int intervalSec = Prefs.intervalSec(this);
        final long intervalMs = intervalSec * 1000L;
        if (!manual && !isNetworkAvailable()) {
            nextScheduledDelayMs = intervalMs;
            Prefs.recordResult(this, "已跳过（无网络）", "当前无网络连接，等待联网后自动补推", false,
                    serviceActive ? System.currentTimeMillis() + intervalMs : 0L);
            updateNotification("当前无网络 · 等待恢复补推");
            notifyUiChanged();
            if (onComplete != null) {
                mainHandler.post(new Runnable() {
                    @Override public void run() {
                        if (!destroyed) onComplete.run();
                    }
                });
            }
            return;
        }

        runningCycle = true;
        Prefs.setCycleRunning(this, true);
        updateNotification("正在本机生成图灵盾令牌...");
        notifyUiChanged();

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wl = null;
        if (pm != null) {
            try {
                wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tokentool:gen");
                wl.acquire(60_000L);
            } catch (Throwable ignore) {}
        }
        final PowerManager.WakeLock fWl = wl;
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    TuringBridge.Result gen = TuringBridge.get(TokenService.this).generate();
                    String genSummary;
                    String pushSummary;
                    boolean pushOk = false;
                    int httpCode = 0;
                    if (gen.ok) {
                        genSummary = "成功（" + gen.token.length() + " 字符，前缀 v3:）";
                        // 动态 TTL：至少 1800s 或 3 倍刷新间隔，防止长间隔或 Doze 延迟断档
                        int ttlSeconds = Math.min(86400, Math.max(1800, intervalSec * 3));
                        TokenPusher.PushResult pr = TokenPusher.push(
                                Prefs.gateway(TokenService.this),
                                Prefs.apiKey(TokenService.this),
                                gen.token,
                                ttlSeconds,
                                null);
                        pushOk = pr.ok;
                        httpCode = pr.httpCode;
                        pushSummary = pr.message;
                    } else {
                        genSummary = "失败：" + gen.message;
                        pushSummary = "未执行推送";
                    }

                    long delayMs = intervalMs;
                    if (pushOk) {
                        consecutiveFailCount = 0;
                    } else if (httpCode == 401 || httpCode == 403) {
                        consecutiveFailCount += 1;
                        delayMs = AUTH_BACKOFF_MS;
                        pushSummary = "API_KEY 鉴权失败（HTTP " + httpCode + "），已退避 10 分钟防触发网关限流，请核对密钥";
                    } else {
                        consecutiveFailCount += 1;
                        if (consecutiveFailCount <= 3) {
                            delayMs = Math.min(intervalMs, FAST_RETRY_MS);
                        }
                    }
                    nextScheduledDelayMs = delayMs;

                    long nextAt = Prefs.autoEnabled(TokenService.this)
                            ? System.currentTimeMillis() + delayMs
                            : 0L;
                    Prefs.recordResult(TokenService.this, genSummary, pushSummary, pushOk, nextAt);

                    final String notifText = (pushOk
                            ? "最近推送成功 · "
                            : (httpCode == 401 || httpCode == 403 ? "鉴权失败已退避 · " : "推送未完成 · "))
                            + formatTime(System.currentTimeMillis());
                    mainHandler.post(new Runnable() {
                        @Override public void run() {
                            updateNotification(notifText);
                            notifyUiChanged();
                        }
                    });
                } finally {
                    runningCycle = false;
                    Prefs.setCycleRunning(TokenService.this, false);
                    if (fWl != null) {
                        try { fWl.release(); } catch (Throwable ignore) {}
                    }
                    if (onComplete != null) {
                        mainHandler.post(new Runnable() {
                            @Override public void run() {
                                if (!destroyed) onComplete.run();
                            }
                        });
                    }
                }
            }
        }, "token-gen-cycle");
        worker.start();
    }

    private void startForegroundCompat(Notification notif) {
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIF_ID, notif);
            }
        } catch (Throwable ignore) {}
    }

    private void stopForegroundCompat(boolean removeNotification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(removeNotification ? STOP_FOREGROUND_REMOVE : STOP_FOREGROUND_DETACH);
            } else {
                stopForeground(removeNotification);
            }
        } catch (Throwable ignore) {}
    }

    private static String formatTime(long ms) {
        return new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date(ms));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.channel_name),
                    NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        return b.setContentTitle("WorkBuddy Token 助手")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
        } catch (Throwable ignore) {}
    }

    private void notifyUiChanged() {
        Intent i = new Intent(BROADCAST_STATUS);
        i.setPackage(getPackageName());
        sendBroadcast(i);
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        serviceActive = false;
        pendingCompletion = null;
        Prefs.setCycleRunning(this, false);
        mainHandler.removeCallbacksAndMessages(null);
        if (connectivityManager != null && networkCallback != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try { connectivityManager.unregisterNetworkCallback(networkCallback); } catch (Throwable ignore) {}
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
