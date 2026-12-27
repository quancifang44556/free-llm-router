package com.free.llmrouter.wkroot;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;

/**
 * 按需唤醒、用完自杀的无界面工作 Service。
 *
 * 工作流程（与模块 Root 脚本 bin/worker.sh 配合）：
 * 1. Root 脚本将任务参数写入本应用私有目录 files/job.conf（chown 本应用 UID、0600、restorecon 恢复 SELinux 标签），
 *    再执行 am start-foreground-service 唤醒本 Service（Intent extras 只传非敏感 seq，绝不传密钥）。
 * 2. 本 Service 读取 job.conf 后立即删除该文件（密钥在磁盘上仅存留毫秒级），在子线程生成 v3: 令牌并推送网关。
 * 3. 结果仅写脱敏摘要到 files/job_result.txt（绝不含 token 明文与密钥）。
 * 4. 完成后 200ms 内 stopSelf() + killProcess() 彻底退出进程，空闲期零 Java 进程常驻内存。
 *
 * 安全：Service exported="false"，无 Launcher 图标；单轮总超时 40s 硬兜底，杜绝原生 SDK 异常卡死常驻。
 */
public class WorkerService extends Service {
    private volatile boolean running = false;

    @Override
    public int onStartCommand(final Intent intent, int flags, int startId) {
        try {
            startForeground(7001, buildNotification("正在刷新设备令牌..."));
        } catch (Throwable ignore) {}

        if (running) {
            // 若上一轮尚未结束，立即删除新投递的 job.conf 防止密钥文件残留，本轮结果由其自身 seq 回写
            try { new File(getFilesDir(), "job.conf").delete(); } catch (Throwable ignore) {}
            return START_NOT_STICKY;
        }
        running = true;

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wl = null;
        if (pm != null) {
            try {
                wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wkroot:cycle");
                wl.acquire(50_000L);
            } catch (Throwable ignore) {}
        }
        final PowerManager.WakeLock fWl = wl;

        Thread outer = new Thread(new Runnable() {
            @Override
            public void run() {
                String seq = "0";
                String gw = "";
                String key = "";
                File filesDir = getFilesDir();
                File cfgFile = new File(filesDir, "job.conf");
                try {
                    String cfgText = readSmallFile(cfgFile);
                    seq = sanitize(readKey(cfgText, "seq", "0"), 40);
                    gw = readKey(cfgText, "gateway", "");
                    key = readKey(cfgText, "api_key", "");
                } catch (Throwable ignore) {
                } finally {
                    // 读完立即删除含密钥配置，绝不留盘
                    try { cfgFile.delete(); } catch (Throwable ignore) {}
                }
                final String fSeq = seq;
                final String fGw = gw;
                final String fKey = key;

                final String[] box = new String[3]; // [ok, gen, push]
                Thread job = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            if (fKey.isEmpty()) {
                                box[0] = "0";
                                box[1] = "失败：未配置 API_KEY";
                                box[2] = "未推送";
                                return;
                            }
                            TuringBridge.Result gen = TuringBridge.get(WorkerService.this).generate();
                            if (gen.ok) {
                                String genSummary = "成功（" + gen.token.length() + " 字符，前缀 v3:）";
                                TokenPusher.PushResult pr = TokenPusher.push(fGw, fKey, gen.token, 900, null);
                                box[0] = pr.ok ? "1" : "0";
                                box[1] = genSummary;
                                box[2] = sanitize(pr.message, 180);
                            } else {
                                box[0] = "0";
                                box[1] = "失败：" + sanitize(gen.message, 160);
                                box[2] = "未推送";
                            }
                        } catch (Throwable t) {
                            box[0] = "0";
                            box[1] = "异常：" + sanitize(String.valueOf(t.getMessage()), 120);
                            box[2] = "未推送";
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

                writeResultAtomic(filesDir, fSeq, "1".equals(ok), genS, pushS);

                if (fWl != null) {
                    try { fWl.release(); } catch (Throwable ignore) {}
                }
                // 立即退出整个进程（连同可能卡死的原生 SDK 线程一起回收），保证零常驻
                try { Thread.sleep(200); } catch (Throwable ignore) {}
                try { stopSelf(); } catch (Throwable ignore) {}
                android.os.Process.killProcess(android.os.Process.myPid());
                System.exit(0);
            }
        }, "wkroot-main");

        // 兜底看门狗：即使极端情况下外层也卡死，48 秒后强制结束本进程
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

    private static void writeResultAtomic(File dir, String seq, boolean ok, String gen, String push) {
        FileOutputStream fos = null;
        try {
            File tmp = new File(dir, "job_result.tmp");
            File dst = new File(dir, "job_result.txt");
            String txt = "seq=" + oneLine(seq) + "\n"
                    + "ok=" + (ok ? "1" : "0") + "\n"
                    + "gen=" + oneLine(gen) + "\n"
                    + "push=" + oneLine(push) + "\n"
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

    private static String oneLine(String s) {
        return s == null ? "" : s.replace("\r", " ").replace("\n", " ");
    }

    private static String sanitize(String s, int maxLen) {
        if (s == null) return "";
        String r = oneLine(s).replace("\"", "'").replace("\\", "/");
        // 过滤控制字符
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
