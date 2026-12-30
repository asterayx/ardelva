import { createRoot } from "react-dom/client";
import { App, RootBoundary } from "./App";
import { ConfirmHost } from "./ui/common";
import { OriginNotice } from "./ui/OriginNotice";
import { registerOfflineShell } from "./lib/offlineShell";

export function mountApp(el: HTMLElement) {
  registerOfflineShell();
  createRoot(el).render(<RootBoundary><OriginNotice /><App /><ConfirmHost /></RootBoundary>);
}
