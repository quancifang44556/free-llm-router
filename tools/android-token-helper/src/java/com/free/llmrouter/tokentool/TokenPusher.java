package com.free.llmrouter.tokentool;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public final class TokenPusher {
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

    /** 推送令牌到 free-llm-router 网关 PUT /admin/device-token（绝不打印 token 正文）。 */
    public static PushResult push(String gatewayUrl, String apiKey, String token, int ttlSeconds, String targetUid) {
        HttpURLConnection conn = null;
        try {
            if (apiKey == null || apiKey.trim().isEmpty()) {
                return new PushResult(false, -1, "请填写网关 API_KEY（管理密钥）");
            }
            String base = gatewayUrl == null ? "" : gatewayUrl.trim();
            while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
            if (base.isEmpty()) return new PushResult(false, -1, "网关地址为空");

            String path = "/admin/device-token";
            if (targetUid != null && !targetUid.trim().isEmpty()) {
                path = "/admin/accounts/" + android.net.Uri.encode(targetUid.trim()) + "/device-token";
            }
            URL u = new URL(base + path);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("PUT");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            StringBuilder body = new StringBuilder();
            body.append("{\"token\":\"").append(escapeJson(token)).append("\",\"ttl_seconds\":").append(ttlSeconds).append('}');
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            OutputStream os = conn.getOutputStream();
            os.write(bytes);
            os.flush();
            os.close();

            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                return new PushResult(true, code, "推送成功（HTTP " + code + "）");
            }
            String errSnippet = "";
            try {
                java.io.InputStream es = conn.getErrorStream();
                if (es != null) {
                    byte[] buf = new byte[256];
                    int n = es.read(buf);
                    es.close();
                    if (n > 0) {
                        String s = new String(buf, 0, n, StandardCharsets.UTF_8);
                        // 只提取 error.message，避免任何意外内容
                        if (s.length() > 120) s = s.substring(0, 120);
                        errSnippet = " " + s;
                    }
                }
            } catch (Throwable ignore) {}
            return new PushResult(false, code, "推送失败 HTTP " + code + errSnippet);
        } catch (Throwable t) {
            return new PushResult(false, -1, "网络连接失败: " + String.valueOf(t.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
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
