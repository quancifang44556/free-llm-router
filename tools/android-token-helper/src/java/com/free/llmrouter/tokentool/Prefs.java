package com.free.llmrouter.tokentool;

import android.content.Context;
import android.content.SharedPreferences;

public final class Prefs {
    public static final String NAME = "token_helper_prefs";
    public static final String KEY_GATEWAY = "gateway_url";
    public static final String KEY_API_KEY = "api_key";
    public static final String KEY_INTERVAL = "interval_sec";
    public static final String KEY_ENABLED = "auto_enabled";
    public static final String KEY_LAST_GEN = "last_gen_summary";
    public static final String KEY_LAST_PUSH = "last_push_summary";
    public static final String KEY_LAST_SUCCESS_AT = "last_success_at";
    public static final String KEY_NEXT_RUN_AT = "next_run_at";
    public static final String KEY_CYCLE_RUNNING = "cycle_running";

    public static final String DEFAULT_GATEWAY = "http://127.0.0.1:11451";
    public static final int DEFAULT_INTERVAL_SEC = 180;

    private Prefs() {}

    public static SharedPreferences get(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(NAME, Context.MODE_PRIVATE);
    }

    public static String gateway(Context ctx) {
        return get(ctx).getString(KEY_GATEWAY, DEFAULT_GATEWAY);
    }

    public static String apiKey(Context ctx) {
        return get(ctx).getString(KEY_API_KEY, "");
    }

    public static int intervalSec(Context ctx) {
        int s = get(ctx).getInt(KEY_INTERVAL, DEFAULT_INTERVAL_SEC);
        if (s < 60) return 60;
        if (s > 1800) return 1800;
        return s;
    }

    public static boolean autoEnabled(Context ctx) {
        return get(ctx).getBoolean(KEY_ENABLED, false);
    }

    public static void setCycleRunning(Context ctx, boolean running) {
        get(ctx).edit().putBoolean(KEY_CYCLE_RUNNING, running).apply();
    }

    public static boolean isCycleRunning(Context ctx) {
        return get(ctx).getBoolean(KEY_CYCLE_RUNNING, false);
    }

    public static void saveConfig(Context ctx, String gw, String key, int intervalSec, boolean enabled) {
        String g = gw == null ? "" : gw.trim();
        while (g.endsWith("/")) g = g.substring(0, g.length() - 1);
        get(ctx).edit()
                .putString(KEY_GATEWAY, g.isEmpty() ? DEFAULT_GATEWAY : g)
                .putString(KEY_API_KEY, key == null ? "" : key.trim())
                .putInt(KEY_INTERVAL, Math.max(60, Math.min(1800, intervalSec)))
                .putBoolean(KEY_ENABLED, enabled)
                .apply();
    }

    public static void recordResult(Context ctx, String genSummary, String pushSummary, boolean pushOk, long nextRunAt) {
        SharedPreferences.Editor e = get(ctx).edit()
                .putString(KEY_LAST_GEN, genSummary)
                .putString(KEY_LAST_PUSH, pushSummary)
                .putBoolean(KEY_CYCLE_RUNNING, false);
        if (pushOk) e.putLong(KEY_LAST_SUCCESS_AT, System.currentTimeMillis());
        if (nextRunAt >= 0) e.putLong(KEY_NEXT_RUN_AT, nextRunAt);
        e.apply();
    }
}
