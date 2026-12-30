package com.free.llmrouter.tokentool;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

public final class TokenPusher {
    private static final int MAX_RESP_BYTES = 1024;
    private static final long TRANSIENT_RETRY_DELAY_MS = 3_000L;

    private TokenPusher() {}

    public static final class PushResult {
        public final boolean ok;
        public final int httpCode;
        public final String message;

        PushResult(boolean ok, int httpCode, String message) {
            this.ok = ok;
            this.httpCode = httpCode;
            this.message = message;
        }
    }

    /** 判断是否对公网地址使用了不安全的明文 http://（排除 localhost/回环/RFC1918 私网）。 */
    public static boolean isInsecurePublicHttp(String gatewayUrl) {
        if (gatewayUrl == null) return false;
        String trimmed = gatewayUrl.trim().toLowerCase(Locale.ROOT);
        if (!trimmed.startsWith("http://")) return false;
        try {
            URL u = new URL(trimmed);
            String host = u.getHost();
            if (host == null || host.isEmpty()) return false;
            if (host.startsWith("[") && host.endsWith("]")) {
                host = host.substring(1, host.length() - 1);
            }
            if ("localhost".equals(host) || "127.0.0.1".equals(host) || "::1".equals(host)) {
                return false;
            }
            if (host.startsWith("10.") || host.startsWith("192.168.")) return false;
            if (host.startsWith("172.")) {
                String[] parts = host.split("\\.");
                if (parts.length == 4) {
                    int second = Integer.parseInt(parts[1]);
                    if (second >= 16 && second <= 31) return false;
                }
            }
            return true;
        } catch (Throwable ignore) {
            return true;
        }
    }

    /** 推送令牌到 free-llm-router 网关 PUT /admin/device-token（含 1 次瞬时故障短重试，绝不打印 token）。 */
    public static PushResult push(String gatewayUrl, String apiKey, String token, int ttlSeconds, String targetUid) {
        PushResult first = pushOnce(gatewayUrl, apiKey, token, ttlSeconds, targetUid);
        if (first.ok) return first;
        // 仅对网络异常 / 408 / 429 / 5xx 重试 1 次；401 / 403 / 400 / 413 绝不重试
        boolean transientErr = first.httpCode == -1
                || first.httpCode == 408
                || first.httpCode == 429
                || (first.httpCode >= 500 && first.httpCode < 600);
        if (!transientErr) return first;
        try {
            Thread.sleep(TRANSIENT_RETRY_DELAY_MS);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            return first;
        }
        return pushOnce(gatewayUrl, apiKey, token, ttlSeconds, targetUid);
    }

    private static PushResult pushOnce(String gatewayUrl, String apiKey, String token, int ttlSeconds, String targetUid) {
        HttpURLConnection conn = null;
        try {
            if (apiKey == null || apiKey.trim().isEmpty()) {
                return new PushResult(false, -1, "请填写网关 API_KEY（管理密钥）");
            }
            String base = gatewayUrl == null ? "" : gatewayUrl.trim();
            while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
            if (base.isEmpty()) return new PushResult(false, -1, "网关地址为空");
            if (!base.startsWith("http://") && !base.startsWith("https://")) {
                return new PushResult(false, -1, "网关地址须以 https:// 或 http:// 开头");
            }

            String path = "/admin/device-token";
            if (targetUid != null && !targetUid.trim().isEmpty()) {
                path = "/admin/accounts/" + android.net.Uri.encode(targetUid.trim()) + "/device-token";
            }
            URL u = new URL(base + path);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("PUT");
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(15_000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            StringBuilder body = new StringBuilder(token.length() + 48);
            body.append("{\"token\":\"").append(escapeJson(token))
                    .append("\",\"ttl_seconds\":").append(ttlSeconds).append('}');
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            OutputStream os = conn.getOutputStream();
            os.write(bytes);
            os.flush();
            os.close();

            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                drainQuietly(conn.getInputStream());
                String warn = isInsecurePublicHttp(base) ? "（警告：公网使用了明文 http://，建议改用 https://）" : "";
                return new PushResult(true, code, "推送成功（HTTP " + code + "）" + warn);
            }
            String errBody = readBoundedUtf8(conn.getErrorStream(), MAX_RESP_BYTES);
            String msg = extractErrorMessage(errBody);
            if (!msg.isEmpty()) {
                return new PushResult(false, code, "推送失败 HTTP " + code + "：" + msg);
            }
            return new PushResult(false, code, "推送失败 HTTP " + code);
        } catch (Throwable t) {
            return new PushResult(false, -1, "网络连接失败: " + String.valueOf(t.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void drainQuietly(InputStream is) {
        if (is == null) return;
        try {
            byte[] buf = new byte[512];
            int total = 0;
            int n;
            while (total < 4096 && (n = is.read(buf)) >= 0) total += n;
        } catch (Throwable ignore) {
        } finally {
            try { is.close(); } catch (Throwable ignore) {}
        }
    }

    private static String readBoundedUtf8(InputStream is, int maxBytes) {
        if (is == null) return "";
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream(256);
            byte[] buf = new byte[256];
            int total = 0;
            int n;
            while ((n = is.read(buf)) >= 0) {
                int take = Math.min(n, maxBytes - total);
                if (take > 0) {
                    out.write(buf, 0, take);
                    total += take;
                }
                if (total >= maxBytes) break;
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable ignore) {
            return "";
        } finally {
            try { is.close(); } catch (Throwable ignore) {}
        }
    }

    private static String extractErrorMessage(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.isEmpty()) return "";
        if (s.startsWith("<")) return "网关返回异常页面（可能反代/网络不可达）";
        int keyIdx = s.indexOf("\"message\"");
        if (keyIdx < 0) keyIdx = s.indexOf("\"error\"");
        if (keyIdx >= 0) {
            int colon = s.indexOf(':', keyIdx);
            if (colon >= 0) {
                int q1 = s.indexOf('"', colon + 1);
                if (q1 >= 0) {
                    int q2 = s.indexOf('"', q1 + 1);
                    if (q2 > q1) {
                        String val = s.substring(q1 + 1, q2);
                        if (val.length() > 140) val = val.substring(0, 140);
                        return val.replace("\r", " ").replace("\n", " ");
                    }
                }
            }
        }
        s = s.replace("\r", " ").replace("\n", " ");
        return s.length() > 120 ? s.substring(0, 120) : s;
    }

    private static String escapeJson(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 8);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') sb.append('\\').append(c);
            else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.toString();
    }
}
