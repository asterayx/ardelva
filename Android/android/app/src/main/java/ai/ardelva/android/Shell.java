package ai.ardelva.android;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.Base64;
import java.util.Locale;

/**
 * 不依赖 Android 的小工具（有单元测试）：服务器地址规范化、PKCE、设备工具里的时间格式。
 * 和 Windows 版 `Windows/src-tauri/src/lib.rs`、`device.rs` 的同名逻辑保持一致。
 */
public final class Shell {

    private Shell() {}

    /** 用户填的地址规范成源：补 https://，只保留协议、主机和端口（网页版的接口都是 /api、/auth 开头的绝对路径） */
    public static String normalizeServer(String input) throws IllegalArgumentException {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) throw new IllegalArgumentException("请填服务器地址");
        if (!s.contains("://")) s = "https://" + s;
        URI uri;
        try {
            uri = new URI(s);
        } catch (Exception e) {
            throw new IllegalArgumentException("地址格式不对");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("https") && !scheme.equals("http")) throw new IllegalArgumentException("只支持 http 和 https 地址");
        String host = uri.getHost();
        if (host == null || host.isEmpty()) throw new IllegalArgumentException("地址里缺少主机名");
        return origin(scheme, host, uri.getPort());
    }

    /** 某个地址的源（`scheme://host[:port]`，默认端口省略）；不是 http(s) 地址时返回 null */
    public static String originOf(String url) {
        if (url == null) return null;
        try {
            URI uri = new URI(url);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if ((!scheme.equals("https") && !scheme.equals("http")) || uri.getHost() == null) return null;
            return origin(scheme, uri.getHost(), uri.getPort());
        } catch (Exception e) {
            return null;
        }
    }

    private static String origin(String scheme, String host, int port) {
        host = host.toLowerCase(Locale.ROOT);
        boolean defaultPort = port == -1 || (scheme.equals("https") && port == 443) || (scheme.equals("http") && port == 80);
        return scheme + "://" + host + (defaultPort ? "" : ":" + port);
    }

    /** 站内路径（以 / 开头、不是 // 或 /\，且不含控制字符）；不是时返回 fallback，和服务器 return 参数的规则一致 */
    public static String sitePath(String path, String fallback) {
        if (path == null || !path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return fallback;
        for (int i = 0; i < path.length(); i++) {
            char c = path.charAt(i);
            if (c < 0x20 || c == 0x7f) return fallback;
        }
        return path;
    }

    /** URL 路径单段编码（仅保留 RFC 3986 unreserved 字符） */
    public static String encodePathSegment(String s) {
        if (s == null || s.isEmpty()) return "";
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        StringBuilder out = new StringBuilder(bytes.length);
        for (byte b : bytes) {
            int c = b & 0xff;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
                out.append((char) c);
            } else {
                out.append(String.format(Locale.ROOT, "%%%02X", c));
            }
        }
        return out.toString();
    }

    /**
     * R3-P1-03 / R5-P1-06：把 Android 本地/FCM 通知点击带入的 Intent 参数安全归一化为站内路径。
     * - assistant_inbox 永远落到 /team/<orgId>/contacts?inbox=<inboxId>（或显式合法审批路径），绝不跳转到原 DM 频道。
     * - 无任何推送跳转参数时返回 null。
     */
    public static String intentOpenPath(String openPath, String kind, String rawPath, String orgId, String channelId) {
        return intentOpenPath(openPath, kind, rawPath, orgId, channelId, null);
    }

    public static String intentOpenPath(String openPath, String kind, String rawPath, String orgId, String channelId, String inboxId) {
        if (openPath != null && !openPath.trim().isEmpty()) {
            return sitePath(openPath.trim(), "/");
        }
        String k = kind == null ? "" : kind.trim();
        String trimmedRaw = rawPath == null ? null : rawPath.trim();
        if ("assistant_inbox".equals(k)) {
            String cleanInbox = inboxId == null ? "" : inboxId.trim();
            String fallback = "/team";
            if (orgId != null && !orgId.trim().isEmpty()) {
                fallback = "/team/" + encodePathSegment(orgId.trim()) + "/contacts";
                if (!cleanInbox.isEmpty()) {
                    fallback += "?inbox=" + encodePathSegment(cleanInbox);
                }
            }
            if (trimmedRaw != null && trimmedRaw.startsWith("/team/") && !trimmedRaw.contains("/c/")) {
                String safe = sitePath(trimmedRaw, fallback);
                if (!cleanInbox.isEmpty() && !safe.contains("inbox=")) {
                    safe += (safe.contains("?") ? "&" : "?") + "inbox=" + encodePathSegment(cleanInbox);
                }
                return safe;
            }
            return fallback;
        }
        if ("im".equals(k) || "call_invite".equals(k)) {
            String fallback = (orgId != null && !orgId.trim().isEmpty() && channelId != null && !channelId.trim().isEmpty())
                ? "/team/" + encodePathSegment(orgId.trim()) + "/c/" + encodePathSegment(channelId.trim())
                : "/team";
            return sitePath(trimmedRaw, fallback);
        }
        if (trimmedRaw != null && !trimmedRaw.isEmpty()) {
            return sitePath(trimmedRaw, "/");
        }
        return null;
    }

    public static String randomVerifier() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    /** 服务器用 base64url(SHA-256(verifier))，43 位 */
    public static String challengeFor(String verifier) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static final String[] LOCAL_FORMATS = { "yyyy-MM-dd HH:mm", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd'T'HH:mm:ss" };

    /** 设备工具标准里的时间：本地时间 `yyyy-MM-dd HH:mm[:ss]`（也接受 T 分隔），或带时区的 ISO8601；看不懂返回 null */
    public static ZonedDateTime parseLocalTime(String s, ZoneId zone) {
        if (s == null) return null;
        s = s.trim();
        try {
            return OffsetDateTime.parse(s).atZoneSameInstant(zone);
        } catch (DateTimeParseException ignored) {}
        for (String f : LOCAL_FORMATS) {
            try {
                return LocalDateTime.parse(s, DateTimeFormatter.ofPattern(f)).atZone(zone);
            } catch (DateTimeParseException ignored) {}
        }
        return null;
    }

    /** 读剪贴板时最多交给模型的字符数（和网页版一致） */
    public static final int CLIPBOARD_LIMIT = 20_000;

    public static String truncate(String text, int limit) {
        if (text.codePointCount(0, text.length()) <= limit) return text;
        return text.substring(0, text.offsetByCodePoints(0, limit)) + "\n…（已截断）";
    }

    /** 放进 JS 源码的字符串字面量 */
    public static String js(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> b.append("\\\"");
                case '\\' -> b.append("\\\\");
                case '\n' -> b.append("\\n");
                case '\r' -> b.append("\\r");
                case '<' -> b.append("\\u003c");
                case ' ' -> b.append("\\u2028");
                case ' ' -> b.append("\\u2029");
                default -> {
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
                }
            }
        }
        return b.append('"').toString();
    }

    /** 单个文件保存上限（50 MB，避免桥接传超大 base64 撑爆内存） */
    public static final int MAX_SAVE_BYTES = 50 * 1024 * 1024;

    /** 解码前按 Base64 字符长度快速拦截超限数据，防止 Base64.getDecoder().decode 分配超大数组导致 OOM */
    public static boolean withinSaveBase64Limit(String base64) {
        if (base64 == null) return false;
        long maxChars = ((long) (MAX_SAVE_BYTES + 2) / 3) * 4;
        return base64.length() <= maxChars;
    }

    /** 清洗文件名：去掉路径分隔符、控制字符和开头的点，限制长度，空时退回 fallback */
    public static String sanitizeFilename(String raw, String fallback) {
        String fb = (fallback == null || fallback.trim().isEmpty()) ? "download" : fallback.trim();
        if (raw == null) return fb;
        String s = raw.trim();
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        if (slash >= 0) s = s.substring(slash + 1);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < 0x20 || c == 0x7f || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|') {
                out.append('_');
            } else {
                out.append(c);
            }
        }
        String cleaned = out.toString().replaceAll("\\s+", " ").trim();
        while (cleaned.startsWith(".")) cleaned = cleaned.substring(1).trim();
        if (cleaned.isEmpty()) return fb;
        if (cleaned.length() > 120) {
            int dot = cleaned.lastIndexOf('.');
            if (dot > 0 && cleaned.length() - dot <= 16) {
                String ext = cleaned.substring(dot);
                cleaned = cleaned.substring(0, 120 - ext.length()) + ext;
            } else {
                cleaned = cleaned.substring(0, 120);
            }
        }
        return cleaned;
    }

    /** 规范化 MIME 类型，非法时退回 application/octet-stream */
    public static String safeMimeType(String raw) {
        if (raw == null) return "application/octet-stream";
        String base = raw.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        if (base.matches("[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}")) return base;
        return "application/octet-stream";
    }

    /** 组装系统分享文本：校验可选链接必须是 http(s)，将正文与链接拼成非空文本 */
    public static String sharePayload(String text, String url) {
        String t = text == null ? "" : text.trim();
        String u = url == null ? "" : url.trim();
        if (!u.isEmpty() && originOf(u) == null) throw new IllegalArgumentException("只支持分享 http 和 https 链接");
        if (t.isEmpty() && u.isEmpty()) throw new IllegalArgumentException("没有可分享的内容");
        if (t.isEmpty()) return u;
        if (u.isEmpty()) return t;
        return t + "\n" + u;
    }

    /** 规范化 Android 通话音频输出路由（speaker / earpiece / bluetooth） */
    public static String normalizeAudioRoute(String raw) {
        if (raw == null) return "speaker";
        String s = raw.trim().toLowerCase(Locale.ROOT);
        return switch (s) {
            case "earpiece", "bluetooth", "speaker" -> s;
            default -> "speaker";
        };
    }

    /** 过滤 WebView 媒体权限请求：移动端严格只允许音频/视频采集，禁止屏幕采集（D13） */
    public static String[] filterHuddleResources(String[] resources) {
        if (resources == null || resources.length == 0) return new String[0];
        java.util.ArrayList<String> out = new java.util.ArrayList<>(2);
        for (String r : resources) {
            if ("android.webkit.resource.AUDIO_CAPTURE".equals(r) || "android.webkit.resource.VIDEO_CAPTURE".equals(r)) {
                out.add(r);
            }
        }
        return out.toArray(new String[0]);
    }
}
