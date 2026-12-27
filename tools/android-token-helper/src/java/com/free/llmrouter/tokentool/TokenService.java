package com.free.llmrouter.tokentool;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

public class TokenService extends Service {
    public static final String ACTION_START = "com.free.llmrouter.tokentool.ACTION_START";
    public static final String ACTION_STOP = "com.free.llmrouter.tokentool.ACTION_STOP";
    public static final String ACTION_RUN_NOW = "com.free.llmrouter.tokentool.ACTION_RUN_NOW";
    public static final String ACTION_TICK = "com.free.llmrouter.tokentool.ACTION_TICK";
    public static final String BROADCAST_STATUS = "com.free.llmrouter.tokentool.STATUS_CHANGED";

    private static final int NOTIF_ID = 4101;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean runningCycle = false;
    private volatile boolean serviceActive = false;
    private volatile boolean destroyed = false;
    private final Runnable retryRunNow = new Runnable() {
        @Override public void run() {
            if (!destroyed) runOneCycle(true, pendingCompletion);
        }
    };
    private Runnable pendingCompletion;
    private final Runnable periodicTask = new Runnable() {
        @Override
        public void run() {
            if (!serviceActive) return;
            runOneCycle(false, null);
            scheduleNext();
        }
    };

    public static void start(Context ctx) {
        Prefs.saveConfig(ctx, Prefs.gateway(ctx), Prefs.apiKey(ctx), Prefs.intervalSec(ctx), true);
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
        else ctx.startService(i);
        AlarmScheduler.schedule(ctx, Prefs.intervalSec(ctx) * 1000L);
    }

    public static void stop(Context ctx) {
        Prefs.saveConfig(ctx, Prefs.gateway(ctx), Prefs.apiKey(ctx), Prefs.intervalSec(ctx), false);
        AlarmScheduler.cancel(ctx);
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_STOP);
        ctx.startService(i);
    }

    public static void runNow(Context ctx) {
        Intent i = new Intent(ctx, TokenService.class);
        i.setAction(ACTION_RUN_NOW);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            serviceActive = false;
            pendingCompletion = null;
            mainHandler.removeCallbacks(retryRunNow);
            mainHandler.removeCallbacks(periodicTask);
            stopForeground(true);
            stopSelf();
            notifyUiChanged();
            return START_NOT_STICKY;
        }

        startForeground(NOTIF_ID, buildNotification("正在准备刷新设备令牌..."));

        if (Prefs.autoEnabled(this)) {
            serviceActive = true;
        }

        if (ACTION_RUN_NOW.equals(action)) {
            runOneCycle(false, new Runnable() {
                @Override public void run() {
                    if (serviceActive) scheduleNext();
                    else {
                        stopForeground(false);
                        stopSelf();
                    }
                }
            });
        } else if (ACTION_TICK.equals(action)) {
            runOneCycle(false, new Runnable() {
                @Override public void run() {
                    if (serviceActive) scheduleNext();
                    else {
                        stopForeground(false);
                        stopSelf();
                    }
                }
            });
        } else {
            if (serviceActive) {
                // 启动时先立即跑一次（若 60 秒内刚成功过则只排下一次）
                long lastOk = Prefs.get(this).getLong(Prefs.KEY_LAST_SUCCESS_AT, 0L);
                if (System.currentTimeMillis() - lastOk > 60_000L) {
                    runOneCycle(false, null);
                }
                scheduleNext();
            } else {
                stopForeground(false);
                stopSelf();
            }
        }
        return START_STICKY;
    }

    private void scheduleNext() {
        mainHandler.removeCallbacks(periodicTask);
        int intervalMs = Prefs.intervalSec(this) * 1000;
        long nextAt = System.currentTimeMillis() + intervalMs;
        Prefs.get(this).edit().putLong(Prefs.KEY_NEXT_RUN_AT, nextAt).apply();
        mainHandler.postDelayed(periodicTask, intervalMs);
        AlarmScheduler.schedule(this, intervalMs);
        notifyUiChanged();
    }

    private void runOneCycle(boolean force, final Runnable onComplete) {
        if (runningCycle) {
            if (onComplete != null) {
                pendingCompletion = onComplete;
                mainHandler.removeCallbacks(retryRunNow);
                mainHandler.postDelayed(retryRunNow, 800);
            }
            return;
        }
        runningCycle = true;
        updateNotification("正在本机生成图灵盾令牌...");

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
                    if (gen.ok) {
                        genSummary = "成功（" + gen.token.length() + " 字符，前缀 " + gen.token.substring(0, Math.min(3, gen.token.length())) + "）";
                        // TTL 设为 900 秒（15 分钟），按间隔自动续期
                        TokenPusher.PushResult pr = TokenPusher.push(
                                Prefs.gateway(TokenService.this),
                                Prefs.apiKey(TokenService.this),
                                gen.token,
                                900,
                                null);
                        pushOk = pr.ok;
                        pushSummary = pr.message;
                    } else {
                        genSummary = "失败：" + gen.message;
                        pushSummary = "未执行推送";
                    }

                    long nextAt = Prefs.autoEnabled(TokenService.this)
                            ? System.currentTimeMillis() + Prefs.intervalSec(TokenService.this) * 1000L
                            : 0L;
                    Prefs.recordResult(TokenService.this, genSummary, pushSummary, pushOk, nextAt);

                    final String notifText = (pushOk ? "最近推送成功 · " : "推送未完成 · ") + formatTime(System.currentTimeMillis());
                    mainHandler.post(new Runnable() {
                        @Override public void run() {
                            updateNotification(notifText);
                            notifyUiChanged();
                        }
                    });
                } finally {
                    runningCycle = false;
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

    private static String formatTime(long ms) {
        return new SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(new Date(ms));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    getString(R.string.channel_name),
                    getString(R.string.channel_name),
                    NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, getString(R.string.channel_name))
                : new Notification.Builder(this);
        return b.setContentTitle(getString(R.string.notification_title))
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(pi)
                .setOngoing(Prefs.autoEnabled(this))
                .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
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
        mainHandler.removeCallbacks(retryRunNow);
        mainHandler.removeCallbacks(periodicTask);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
