package com.free.llmrouter.wkroot;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.PowerManager;
import android.os.SystemClock;

/**
 * 极简硬件 RTC 唤醒接收器（用于 Root 模块在深度休眠 Suspend-to-RAM 下准时唤醒 CPU）。
 * 收到 ELAPSED_REALTIME_WAKEUP 闹钟后仅持有 8s 自动释放的 PARTIAL_WAKE_LOCK，
 * 让 Root 侧 ctl.sh 守护脚本醒来读取墙钟差值并立即执行新一轮刷票；绝不在 Receiver 内做耗时操作。
 */
public class WakeAlarmReceiver extends BroadcastReceiver {
    private static final int REQ_CODE = 0x574B;
    private static final String ACTION_RTC_WAKE = "com.free.llmrouter.wkroot.ACTION_RTC_WAKE";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null) return;
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wkroot:rtc-wake");
                wl.setReferenceCounted(false);
                wl.acquire(20_000L);
            }
        } catch (Throwable ignore) {}
    }

    public static void scheduleNext(Context ctx, long delayMs) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            PendingIntent pi = buildPendingIntent(ctx, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            am.cancel(pi);
            long safeDelay = Math.max(60_000L, Math.min(3_600_000L, delayMs));
            long triggerAt = SystemClock.elapsedRealtime() + safeDelay;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            } else {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
            }
        } catch (Throwable ignore) {}
    }

    public static void cancel(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            PendingIntent pi = buildPendingIntent(ctx, PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE);
            if (pi != null) {
                am.cancel(pi);
                pi.cancel();
            }
        } catch (Throwable ignore) {}
    }

    private static PendingIntent buildPendingIntent(Context ctx, int flags) {
        Intent i = new Intent(ctx, WakeAlarmReceiver.class);
        i.setAction(ACTION_RTC_WAKE);
        return PendingIntent.getBroadcast(ctx, REQ_CODE, i, flags);
    }
}
