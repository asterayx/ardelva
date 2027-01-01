// 公开文章与个人博客底部的社媒转发栏：采用统一的圆形图标按钮，
// 微信转发按终端环境自动选择最优路径（微信内置浏览器引导右上角「···」；
// 手机系统浏览器优先直呼原生分享面板以一键选微信；桌面端展示微信扫码弹窗）。

import { useState } from "react";
import { Check, Copy, Link2, Share } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { t } from "../lib/i18n";
import { canShellShare, shellShare } from "../lib/shell";
import { Modal } from "./common";
import { useCopyFeedback } from "../lib/useCopyFeedback";

function XIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function LinkedInIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M6.94 8.5H3.56V19.5H6.94V8.5ZM5.25 3.5C4.14 3.5 3.25 4.39 3.25 5.5C3.25 6.6 4.14 7.5 5.25 7.5C6.35 7.5 7.25 6.6 7.25 5.5C7.25 4.39 6.35 3.5 5.25 3.5ZM20.44 13.02C20.44 9.88 18.76 8.22 16.22 8.22C14.43 8.22 13.48 9.2 13.02 9.93V8.5H9.65C9.7 9.45 9.65 19.5 9.65 19.5H13.02V13.36C13.02 13.02 13.05 12.69 13.15 12.45C13.42 11.78 14.03 11.09 15.06 11.09C16.41 11.09 17.07 12.12 17.07 13.63V19.5H20.44V13.02Z" />
    </svg>
  );
}

function TelegramIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M21.93 4.66a1.1 1.1 0 0 0-1.17-.18L2.63 11.5a1.05 1.05 0 0 0 .06 1.97l4.53 1.49 1.74 5.42a.95.95 0 0 0 1.56.4l2.57-2.46 4.55 3.35a1.1 1.1 0 0 0 1.73-.66l2.86-15.1a1.1 1.1 0 0 0-.3-1.25ZM9.85 15.32l-.38 3.24-1.25-3.9L18.4 8.3l-8.55 7.02Z" />
    </svg>
  );
}

function WeChatIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M9.15 4.25C4.98 4.25 1.75 7.08 1.75 10.6c0 2.02 1.07 3.82 2.75 5l-.7 2.25 2.48-1.24c.92.25 1.88.39 2.87.39.3 0 .6-.02.89-.05-.21-.59-.32-1.22-.32-1.88 0-3.32 3.1-5.98 6.95-5.98.26 0 .51.01.76.04-.69-2.82-3.57-4.88-8.28-4.88ZM6.7 8.4a.95.95 0 1 1 0-1.9.95.95 0 0 1 0 1.9Zm4.9 0a.95.95 0 1 1 0-1.9.95.95 0 0 1 0 1.9Z" />
      <path d="M16.55 10.25c-3.42 0-6.15 2.28-6.15 5.12 0 2.85 2.73 5.13 6.15 5.13.78 0 1.53-.12 2.23-.35l1.98 1-.55-1.83c1.31-.94 2.14-2.36 2.14-3.95 0-2.84-2.73-5.12-5.8-5.12Zm-2.02 4.18a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64Zm4.05 0a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64Z" />
    </svg>
  );
}

type WeChatModalMode = "desktop-qr" | "in-wechat" | "mobile-fallback";

function isWeChatBrowser(): boolean {
  return typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent);
}

function isMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function hasNativeShare(): boolean {
  return canShellShare() || (typeof navigator !== "undefined" && typeof navigator.share === "function");
}

async function triggerSystemShare(title: string, url: string): Promise<boolean> {
  if (canShellShare()) {
    return shellShare({ title, url });
  }
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    await navigator.share({ title, url });
    return true;
  }
  return false;
}

export function ReshareBar({ url, title }: { url: string; title: string }) {
  const [wechatModal, setWechatModal] = useState<WeChatModalMode | null>(null);
  const { result: copyState, copy } = useCopyFeedback();
  const canShare = hasNativeShare();

  async function onWeChatClick() {
    if (isWeChatBrowser()) {
      setWechatModal("in-wechat");
      return;
    }
    if (isMobileBrowser() && canShare) {
      try {
        const ok = await triggerSystemShare(title, url);
        if (ok) return;
      } catch (err) {
        if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") return;
      }
      setWechatModal("mobile-fallback");
      return;
    }
    setWechatModal(isMobileBrowser() ? "mobile-fallback" : "desktop-qr");
  }

  return (
    <>
      {wechatModal && (
        <Modal title={t("分享到微信")} onClose={() => setWechatModal(null)} closeButton>
          <div className="link-wechat-qr">
            {wechatModal === "in-wechat" && (
              <p className="hint">{t("点击右上角「···」，可直接发送给朋友或分享到朋友圈。")}</p>
            )}
            {wechatModal === "desktop-qr" && (
              <>
                <QRCodeSVG value={url} size={200} marginSize={4} />
                <p className="hint">{t("打开微信「扫一扫」进入文章，再点击右上角「···」转发给朋友或分享到朋友圈。")}</p>
              </>
            )}
            {wechatModal === "mobile-fallback" && (
              <>
                <p className="hint">{t("复制链接后打开微信，粘贴发送给好友或分享到朋友圈。")}</p>
                <details>
                  <summary>{t("显示二维码")}</summary>
                  <QRCodeSVG value={url} size={180} marginSize={4} />
                </details>
              </>
            )}
            {(wechatModal === "mobile-fallback" || copyState === "failed") && (
              <input
                className="input"
                aria-label={t("分享地址")}
                readOnly
                value={url}
                onFocus={(e) => e.target.select()}
              />
            )}
            <button type="button" className="btn primary" onClick={() => void copy(url)}>
              {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
              {copyState === "copied" ? t("已复制") : t("复制链接")}
            </button>
            {copyState === "failed" && (
              <p role="alert" className="error-text">
                {t("复制失败，请手动复制")}
              </p>
            )}
          </div>
        </Modal>
      )}
      <nav className="link-reshare" aria-label={t("转发到社媒")}>
        <span className="link-reshare-label">{t("转发到")}</span>
        <a
          className="link-reshare-btn"
          aria-label="X"
          title="X"
          href={`https://x.com/intent/tweet?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <XIcon />
        </a>
        <a
          className="link-reshare-btn"
          aria-label="LinkedIn"
          title="LinkedIn"
          href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <LinkedInIcon />
        </a>
        <a
          className="link-reshare-btn"
          aria-label="Telegram"
          title="Telegram"
          href={`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <TelegramIcon />
        </a>
        <button
          type="button"
          className="link-reshare-btn"
          aria-label={t("微信")}
          title={t("分享到微信")}
          onClick={() => void onWeChatClick()}
        >
          <WeChatIcon />
        </button>
        <span className="link-reshare-sep" aria-hidden="true" />
        <button
          type="button"
          className="link-reshare-btn"
          data-copied={copyState === "copied" ? "true" : undefined}
          aria-label={copyState === "copied" ? t("已复制") : t("复制链接")}
          title={copyState === "copied" ? t("已复制") : t("复制链接")}
          onClick={() => void copy(url)}
        >
          {copyState === "copied" ? <Check size={15} /> : <Link2 size={15} />}
        </button>
        {canShare && (
          <button
            type="button"
            className="link-reshare-btn"
            aria-label={t("系统分享")}
            title={t("系统分享")}
            onClick={() => void triggerSystemShare(title, url).catch(() => {})}
          >
            <Share size={15} />
          </button>
        )}
        {copyState === "copied" && (
          <span className="link-reshare-feedback" role="status">
            {t("已复制")}
          </span>
        )}
        {!wechatModal && copyState === "failed" && (
          <>
            <span className="link-reshare-feedback error" role="alert">
              {t("复制失败，请手动复制")}
            </span>
            <input
              className="input sm link-reshare-manual"
              aria-label={t("分享地址")}
              readOnly
              value={url}
              onFocus={(e) => e.target.select()}
            />
          </>
        )}
      </nav>
    </>
  );
}
