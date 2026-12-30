package com.free.llmrouter.wkroot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;

/**
 * 按需唤醒、优雅退场后退出进程的无界面工作 Service（v1.0.1）。
 *
 * 改进点：
 * - API 34+ 显式使用 3 参数 startForeground(..., FOREGROUND_SERVICE_TYPE_SPECIAL_USE)；
 * - 支持 job.conf 传入动态 ttl_seconds（默认 1800）与 next_alarm_ms（硬件 RTC 唤醒闹钟延迟毫秒）；
 * - job_result.txt 回写 http_code 供 ctl.sh 精准执行 401/403 退避与瞬时失败快补；
 * - 完成后先 stopForeground(STOP_FOREGROUND_REMOVE) + stopSelf()，延迟 800ms 让 AMS 注销 FGS 后再回收进程，
 *   避免 0ms killProcess 制造高频「FGS 异常死亡」记录。
 */
public class WorkerService extends Service {
    private volatile boolean running = false;

    @Override
    public int onStartCommand(final Intent intent, int flags, int startId) {
        try {
            Notification notif = buildNotification("正在刷新设备令牌...");
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(7001, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(7001, notif);
            }
        } catch (Throwable ignore) {}

        if (running) {
            try { new File(getFilesDir(), "job.conf").delete(); } catch (Throwable ignore) {}
            return START_NOT_STICKY;
        }
        running = true;

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wl = null;
        if (pm != null) {
            try {
                wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wkroot:cycle");
                wl.acquire(55_000L);
            } catch (Throwable ignore) {}
        }
        final PowerManager.WakeLock fWl = wl;

        Thread outer = new Thread(new Runnable() {
            @Override
            public void run() {
                String seq = "0";
                String gw = "";
                String key = "";
                int ttlSeconds = 1800;
                long nextAlarmMs = 0L;
                File filesDir = getFilesDir();
                File cfgFile = new File(filesDir, "job.conf");
                try {
                    String cfgText = readSmallFile(cfgFile);
                    seq = sanitize(readKey(cfgText, "seq", "0"), 40);
                    gw = readKey(cfgText, "gateway", "");
                    key = readKey(cfgText, "api_key", "");
                    ttlSeconds = clampInt(parseIntSafe(readKey(cfgText, "ttl_seconds", "1800"), 1800), 300, 86400);
                    nextAlarmMs = Math.max(0L, Math.min(3_600_000L, parseLongSafe(readKey(cfgText, "next_alarm_ms", "0"), 0L)));
                } catch (Throwable ignore) {
                } finally {
                    try { cfgFile.delete(); } catch (Throwable ignore) {}
                }
                final String fSeq = seq;
                final String fGw = gw;
                final String fKey = key;
                final int fTtl = ttlSeconds;

                final String[] box = new String[4]; // [ok, gen, push, httpCode]
                Thread job = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            if (fKey.isEmpty()) {
                                box[0] = "0";
                                box[1] = "失败：未配置 API_KEY";
                                box[2] = "未推送";
                                box[3] = "0";
                                return;
                            }
                            TuringBridge.Result gen = TuringBridge.get(WorkerService.this).generate();
                            if (gen.ok) {
                                String genSummary = "成功（" + gen.token.length() + " 字符，前缀 v3:）";
                                TokenPusher.PushResult pr = TokenPusher.push(fGw, fKey, gen.token, fTtl, null);
                                box[0] = pr.ok ? "1" : "0";
                                box[1] = genSummary;
                                box[2] = sanitize(pr.message, 180);
                                box[3] = String.valueOf(pr.httpCode);
                            } else {
                                box[0] = "0";
                                box[1] = "失败：" + sanitize(gen.message, 160);
                                box[2] = "未推送";
                                box[3] = "0";
                            }
                        } catch (Throwable t) {
                            box[0] = "0";
                            box[1] = "异常：" + sanitize(String.valueOf(t.getMessage()), 120);
                            box[2] = "未推送";
                            box[3] = "-1";
                        }
                    }
                }, "wkroot-job");

                try {
                    job.start();
                    job.join(40_000L);
                } catch (Throwable ignore) {}

                boolean done = !job.isAlive() && box[0] != null;
                String ok = done ? box[0] : "0";
                String genS = done ? box[1] : "失败：生成或推送超时（40s）";
                String pushS = done ? box[2] : "未推送";
                String httpS = done ? (box[3] != null ? box[3] : "0") : "-1";

                if (nextAlarmMs > 0L) {
                    // 加 12s 余量确保硬件 RTC 唤醒时守护脚本墙钟已严格到期；遇 401/403 对齐 600s 退避
                    long alarmDelay = nextAlarmMs + 12_000L;
                    if ("401".equals(httpS) || "403".equals(httpS)) {
                        alarmDelay = Math.max(alarmDelay, 612_000L);
                    }
                    WakeAlarmReceiver.scheduleNext(WorkerService.this, alarmDelay);
                } else {
                    WakeAlarmReceiver.cancel(WorkerService.this);
                }

                writeResultAtomic(filesDir, fSeq, "1".equals(ok), genS, pushS, httpS);

                // 先优雅撤掉前台服务通知与状态，等待 AMS 注销后再结束进程回收原生线程
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        stopForeground(STOP_FOREGROUND_REMOVE);
                    } else {
                        stopForeground(true);
                    }
                } catch (Throwable ignore) {}
                try { stopSelf(); } catch (Throwable ignore) {}
                if (fWl != null) {
                    try { fWl.release(); } catch (Throwable ignore) {}
                }
                try { Thread.sleep(800); } catch (Throwable ignore) {}
                android.os.Process.killProcess(android.os.Process.myPid());
                System.exit(0);
            }
        }, "wkroot-main");

        Thread watchdog = new Thread(new Runnable() {
            @Override
            public void run() {
                try { Thread.sleep(48_000L); } catch (Throwable ignore) {}
                try {
                    android.os.Process.killProcess(android.os.Process.myPid());
                    System.exit(0);
                } catch (Throwable ignore) {}
            }
        }, "wkroot-watchdog");
        watchdog.setDaemon(true);
        watchdog.start();
        outer.start();

        return START_NOT_STICKY;
    }

    private Notification buildNotification(String text) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel("wk_token_work", "WB Token Work", NotificationManager.IMPORTANCE_MIN);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, "wk_token_work")
                : new Notification.Builder(this);
        return b.setContentTitle("WB Token Worker")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setOngoing(true)
                .build();
    }

    private static void writeResultAtomic(File dir, String seq, boolean ok, String gen, String push, String httpCode) {
        FileOutputStream fos = null;
        try {
            File tmp = new File(dir, "job_result.tmp");
            File dst = new File(dir, "job_result.txt");
            String txt = "seq=" + oneLine(seq) + "\n"
                    + "ok=" + (ok ? "1" : "0") + "\n"
                    + "gen=" + oneLine(gen) + "\n"
                    + "push=" + oneLine(push) + "\n"
                    + "http_code=" + oneLine(httpCode) + "\n"
                    + "time=" + System.currentTimeMillis() + "\n";
            fos = new FileOutputStream(tmp);
            fos.write(txt.getBytes("UTF-8"));
            fos.getFD().sync();
            fos.close();
            fos = null;
            tmp.renameTo(dst);
        } catch (Throwable ignore) {
        } finally {
            if (fos != null) {
                try { fos.close(); } catch (Throwable ignore) {}
            }
        }
    }

    private static int parseIntSafe(String s, int def) {
        try { return Integer.parseInt(s.trim()); } catch (Throwable ignore) { return def; }
    }

    private static long parseLongSafe(String s, long def) {
        try { return Long.parseLong(s.trim()); } catch (Throwable ignore) { return def; }
    }

    private static int clampInt(int v, int lo, int hi) {
        if (v < lo) return lo;
        if (v > hi) return hi;
        return v;
    }

    private static String oneLine(String s) {
        return s == null ? "" : s.replace("\r", " ").replace("\n", " ");
    }

    private static String sanitize(String s, int maxLen) {
        if (s == null) return "";
        String r = oneLine(s).replace("\"", "'").replace("\\", "/");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < r.length() && sb.length() < maxLen; i++) {
            char c = r.charAt(i);
            if (c >= 0x20) sb.append(c);
        }
        return sb.toString();
    }

    private static String readSmallFile(File f) {
        FileInputStream fis = null;
        try {
            if (!f.isFile()) return "";
            fis = new FileInputStream(f);
            byte[] buf = new byte[8192];
            int n = fis.read(buf);
            return n > 0 ? new String(buf, 0, n, "UTF-8") : "";
        } catch (Throwable t) {
            return "";
        } finally {
            if (fis != null) {
                try { fis.close(); } catch (Throwable ignore) {}
            }
        }
    }

    private static String readKey(String txt, String key, String def) {
        for (String line : txt.split("\n")) {
            if (line.startsWith(key + "=")) return line.substring(key.length() + 1).trim();
        }
        return def;
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
