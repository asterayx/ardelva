package ai.ardelva.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import org.junit.Test;

public class ShellTest {

    @Test
    public void normalizesServerAddresses() {
        assertEquals("https://agent.ardelva.ai", Shell.normalizeServer("agent.ardelva.ai"));
        assertEquals("https://agent.ardelva.ai", Shell.normalizeServer(" https://Agent.Ardelva.ai/chat?x=1 "));
        assertEquals("http://10.0.0.5:8787", Shell.normalizeServer("http://10.0.0.5:8787/"));
        assertEquals("https://a.example", Shell.normalizeServer("https://a.example:443"));
        assertThrows(IllegalArgumentException.class, () -> Shell.normalizeServer("ftp://x"));
        assertThrows(IllegalArgumentException.class, () -> Shell.normalizeServer(""));
    }

    @Test
    public void originsMatchWebViewUrls() {
        assertEquals("https://agent.ardelva.ai", Shell.originOf("https://agent.ardelva.ai/c/123#x"));
        assertEquals("https://localhost", Shell.originOf("https://localhost/index.html"));
        assertNull(Shell.originOf("about:blank"));
        assertNull(Shell.originOf(null));
    }

    @Test
    public void onlySitePaths() {
        assertEquals("/c/1", Shell.sitePath("/c/1", "/"));
        assertEquals("/", Shell.sitePath("//evil.example", "/"));
        assertEquals("/", Shell.sitePath("/\\evil.example", "/"));
        assertEquals("/", Shell.sitePath("/c/1\nSet-Cookie: x", "/"));
        assertEquals("/", Shell.sitePath("https://evil.example", "/"));
        assertEquals("/", Shell.sitePath(null, "/"));
        assertTrue(Shell.withinSaveBase64Limit("YWJj"));
        assertEquals(false, Shell.withinSaveBase64Limit("A".repeat(((Shell.MAX_SAVE_BYTES + 2) / 3) * 4 + 4)));
    }

    @Test
    public void pkceChallengeMatchesServerFormat() {
        String v = Shell.randomVerifier();
        assertEquals(43, v.length());
        assertEquals(43, Shell.challengeFor(v).length());
        // 和服务器 sha256()（server/src/oidc.ts）、Windows 版对同一个字符串的结果一致
        assertEquals("lOiDq94PMVGkEQVSDfdNvfzUNyHwjkWxgnz5WXCXDCU", Shell.challengeFor("dBjftJeZ4CVP-mJ92K9qXbIfCgVCZFvD84d4ZdB8Ru0"));
    }

    @Test
    public void parsesStandardTimes() {
        ZoneId zone = ZoneId.of("Asia/Shanghai");
        ZonedDateTime t = Shell.parseLocalTime("2026-12-11 09:30", zone);
        assertNotNull(t);
        assertEquals(9, t.getHour());
        assertEquals(30, t.getMinute());
        assertNotNull(Shell.parseLocalTime("2026-12-11T09:30:15", zone));
        ZonedDateTime z = Shell.parseLocalTime("2026-12-11T01:30:00Z", zone);
        assertEquals(1, z.withZoneSameInstant(ZoneOffset.UTC).getHour());
        assertNull(Shell.parseLocalTime("明天早上", zone));
    }

    @Test
    public void truncatesAndEscapes() {
        assertEquals("abc", Shell.truncate("abc", 5));
        assertTrue(Shell.truncate("字".repeat(10), 3).startsWith("字字字\n"));
        assertEquals("\"a\\\"b\\n\\u003c/script>\"", Shell.js("a\"b\n</script>"));
    }

    @Test
    public void sanitizesFilenames() {
        assertEquals("report.pdf", Shell.sanitizeFilename("../../etc/report.pdf", "download"));
        assertEquals("b_c_.docx", Shell.sanitizeFilename("C:\\dir\\b:c?.docx", "download"));
        assertEquals("secret.txt", Shell.sanitizeFilename("...secret.txt", "download"));
        assertEquals("download", Shell.sanitizeFilename("   ", "download"));
        assertEquals("download", Shell.sanitizeFilename("...", "download"));
        String longName = "a".repeat(150) + ".pdf";
        String trimmed = Shell.sanitizeFilename(longName, "download");
        assertEquals(120, trimmed.length());
        assertTrue(trimmed.endsWith(".pdf"));
    }

    @Test
    public void validatesMimeTypes() {
        assertEquals("application/pdf", Shell.safeMimeType("application/pdf; charset=utf-8"));
        assertEquals("text/csv", Shell.safeMimeType("TEXT/CSV"));
        assertEquals(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            Shell.safeMimeType("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        );
        assertEquals("application/octet-stream", Shell.safeMimeType("not a mime"));
        assertEquals("application/octet-stream", Shell.safeMimeType(""));
        assertEquals("application/octet-stream", Shell.safeMimeType(null));
    }

    @Test
    public void validatesSharePayloads() {
        assertEquals("https://app.ardelva.com/s/abc", Shell.sharePayload("", "https://app.ardelva.com/s/abc"));
        assertEquals("会议纪要\nhttps://app.ardelva.com/s/abc", Shell.sharePayload("会议纪要", "https://app.ardelva.com/s/abc"));
        assertEquals("纯文本分享", Shell.sharePayload("纯文本分享", ""));
        assertThrows(IllegalArgumentException.class, () -> Shell.sharePayload("", "javascript:alert(1)"));
        assertThrows(IllegalArgumentException.class, () -> Shell.sharePayload("", "file:///etc/passwd"));
        assertThrows(IllegalArgumentException.class, () -> Shell.sharePayload("  ", "  "));
    }

    @Test
    public void normalizesAudioRoutesAndFiltersHuddleResources() {
        assertEquals("speaker", Shell.normalizeAudioRoute("speaker"));
        assertEquals("earpiece", Shell.normalizeAudioRoute("EARPIECE"));
        assertEquals("bluetooth", Shell.normalizeAudioRoute(" bluetooth "));
        assertEquals("speaker", Shell.normalizeAudioRoute("unknown"));
        assertEquals("speaker", Shell.normalizeAudioRoute(null));

        String[] allowed = Shell.filterHuddleResources(
            new String[] {
                "android.webkit.resource.AUDIO_CAPTURE",
                "android.webkit.resource.VIDEO_CAPTURE",
                "android.webkit.resource.PROTECTED_MEDIA_ID",
            }
        );
        assertEquals(2, allowed.length);
        assertEquals("android.webkit.resource.AUDIO_CAPTURE", allowed[0]);
        assertEquals("android.webkit.resource.VIDEO_CAPTURE", allowed[1]);
        assertEquals(0, Shell.filterHuddleResources(new String[] { "android.webkit.resource.MIDI_SYSEX" }).length);
    }

    @Test
    public void intentOpenPathRoutesAssistantInboxAndRejectsExternalRedirects() {
        // R3-P1-03 / R5-P1-06：审批箱推送直达 /team/<orgId>/contacts?inbox=<inboxId>，绝不跳转到原 DM 频道
        assertEquals(
            "/team/o-123/contacts",
            Shell.intentOpenPath(null, "assistant_inbox", null, "o-123", "dm-secret")
        );
        assertEquals(
            "/team/o-123/contacts?inbox=ib_42",
            Shell.intentOpenPath(null, "assistant_inbox", null, "o-123", "dm-secret", "ib_42")
        );
        assertEquals(
            "/team/o-123/contacts?inbox=ib_42",
            Shell.intentOpenPath(null, "assistant_inbox", "/team/o-123/contacts", "o-123", "dm-secret", "ib_42")
        );
        // 即使 rawPath 误带 /c/ 原 DM 频道，assistant_inbox 也强制回退到审批箱路径
        assertEquals(
            "/team/o-123/contacts?inbox=ib_42",
            Shell.intentOpenPath(null, "assistant_inbox", "/team/o-123/c/dm-secret", "o-123", "dm-secret", "ib_42")
        );
        // 恶意站外路径回退到安全审批箱路径
        assertEquals(
            "/team/o-123/contacts?inbox=ib_42",
            Shell.intentOpenPath(null, "assistant_inbox", "https://evil.example/phish", "o-123", "dm-secret", "ib_42")
        );
        assertEquals(
            "/team/o-123/contacts",
            Shell.intentOpenPath(null, "assistant_inbox", "//evil.example/phish", "o-123", "dm-secret")
        );
        // 普通 IM / 来电按 orgId + channelId 回退
        assertEquals(
            "/team/o-123/c/ch-9",
            Shell.intentOpenPath(null, "im", null, "o-123", "ch-9")
        );
        assertEquals(
            "/team/o-123/c/ch-9?acceptMeeting=mt-1",
            Shell.intentOpenPath("/team/o-123/c/ch-9?acceptMeeting=mt-1", "call_invite", null, "o-123", "ch-9")
        );
        assertNull(Shell.intentOpenPath(null, null, null, null, null));
    }

    @Test
    public void callHandledSuppressesOutOfOrderCallInvite() {
        DeviceTools.clearHandledMeetingsForTest();
        assertFalse(DeviceTools.isCallHandled("mt-ooo-1"));
        DeviceTools.markCallHandled("mt-ooo-1");
        assertTrue(DeviceTools.isCallHandled("mt-ooo-1"));
        assertFalse(DeviceTools.isCallHandled("mt-other-2"));
        DeviceTools.clearHandledMeetingsForTest();
    }
}
