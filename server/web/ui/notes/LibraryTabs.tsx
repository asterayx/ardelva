import { useLibraryTab, chooseLibraryTab } from "../../lib/libraryNavigation";
import { t } from "../../lib/i18n";

export function LibraryTabs() {
  const tab = useLibraryTab();
  const tabs = [
    ["files", t("文件")],
    ["tables", t("表格")],
    ["tags", t("标签")],
  ] as const;
  return (
    <div className="segmented library-tabs" role="tablist" aria-label={t("知识库")}>
      {tabs.map(([id, label], index) => (
        <button
          key={id}
          role="tab"
          className={tab === id ? "on" : ""}
          aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => chooseLibraryTab(id)}
          onKeyDown={(e) => {
            const next =
              e.key === "ArrowRight"
                ? (index + 1) % 3
                : e.key === "ArrowLeft"
                  ? (index + 2) % 3
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? 2
                      : -1;
            if (next < 0) return;
            e.preventDefault();
            chooseLibraryTab(tabs[next][0]);
            (e.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
