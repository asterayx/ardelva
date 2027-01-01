import { accountKey } from "../../lib/account";
import { auth } from "../../lib/api";
import { t } from "../../lib/i18n";
import { useNotes } from "../../lib/notes";
import { usePages } from "../../lib/pages";
import { populateTemplates } from "./Templates";

// Sidebar warm-up and the first creation dialog share one write. Always read back
// through the library replica, even when another tab seeded the same account.
let startup: { owner: string; ready: Promise<void> } | undefined;
export function ensurePersonalTemplates(): Promise<void> {
  const owner = accountKey("templates");
  if (startup?.owner === owner) return startup.ready;
  const check = () => {
    if (auth.changed() || accountKey("templates") !== owner) throw Error(t("加载失败"));
  };
  const ready = (async () => {
    if (!useNotes.getState().loaded) await useNotes.getState().refresh();
    check();
    if (!useNotes.getState().loaded) throw Error(t("加载失败"));
    await populateTemplates();
    check();
    await useNotes.getState().refresh();
    check();
    if (useNotes.getState().error) throw Error(t("加载失败"));
  })();
  startup = { owner, ready };
  ready.catch(() => { if (startup?.ready === ready) startup = undefined; });
  return ready;
}

// A request already in flight may have read the index before the seed.
// Wait for it, then fetch once more only if its cursor is still behind.
export async function preparePageTemplates() {
  await ensurePersonalTemplates();
  const { seq } = useNotes.getState();
  for (let i = 0; i < 2 && usePages.getState().seq < seq; i++) {
    await usePages.getState().refresh();
  }
}
