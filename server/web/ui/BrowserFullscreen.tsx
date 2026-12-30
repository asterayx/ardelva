import { useSyncExternalStore } from "react";
import { Maximize, Minimize } from "lucide-react";
import { embedded } from "../lib/embed";
import { t } from "../lib/i18n";
import { toast } from "./common";

type SafariDocument = Document & {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};
type SafariRoot = HTMLElement & { webkitRequestFullscreen?: () => void };

function subscribe(update: () => void) {
  document.addEventListener("fullscreenchange", update);
  document.addEventListener("webkitfullscreenchange", update);
  return () => {
    document.removeEventListener("fullscreenchange", update);
    document.removeEventListener("webkitfullscreenchange", update);
  };
}

function active() {
  const doc = document as SafariDocument;
  return (doc.fullscreenElement ?? doc.webkitFullscreenElement) === doc.documentElement;
}

// Target the whole document so dialogs and menus portaled to body stay visible.
export function BrowserFullscreen({ onMobileClose }: { onMobileClose?: () => void }) {
  const full = useSyncExternalStore(subscribe, active);
  const doc = document as SafariDocument;
  const root = doc.documentElement as SafariRoot;
  const standard = doc.fullscreenEnabled && !!root.requestFullscreen && !!doc.exitFullscreen;
  const safari = doc.webkitFullscreenEnabled && !!root.webkitRequestFullscreen && !!doc.webkitExitFullscreen;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone;
  const canEnter = standard || safari;
  if (embedded() || (typeof window !== "undefined" && !!window.ardelvaShell) || (!full && !canEnter && (!ios || standalone))) return null;

  const label = full ? t("退出浏览器全屏") : canEnter ? t("浏览器全屏") : t("如何全屏显示");
  const Icon = full ? Minimize : Maximize;
  const toggle = async () => {
    try {
      // Keep the request inside the trusted click, before any asynchronous work.
      if (full) {
        if (doc.webkitFullscreenElement && !doc.fullscreenElement) doc.webkitExitFullscreen?.();
        else await doc.exitFullscreen();
      }
      else if (standard) await root.requestFullscreen();
      else if (safari) root.webkitRequestFullscreen?.();
      else toast(t("在 Safari 中点分享，选择「添加到主屏幕」，再从主屏幕打开 Ardelva。"));
      onMobileClose?.();
    } catch {
      toast(t("浏览器未允许切换全屏，请使用浏览器菜单。"));
    }
  };
  return <button type="button" className={onMobileClose ? "mmenu-round" : "icon-btn"}
    aria-label={label} title={label} onClick={toggle}>
    <Icon size={onMobileClose ? 20 : 17} strokeWidth={1.75} />
  </button>;
}
