package com.free.llmrouter.tokentool;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        if (!Prefs.autoEnabled(context)) return;
        try {
            TokenService.start(context);
        } catch (Throwable ignore) {
            // Android 14/15 严格后台 FGS 限制下兜底预约闹钟，避免开机或覆盖升级崩溃
            AlarmScheduler.schedule(context, 60_000L);
        }
    }
}
