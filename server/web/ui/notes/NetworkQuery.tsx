import { useEffect, useState, type ComponentProps } from "react";
import type { FolderIndex } from "../../../src/org/spaceTypes";
import { localToday } from "../../lib/todo";
import { errorText } from "../common";
import { t } from "../../lib/i18n";
import { TaskResults } from "./Todos";
import { PageResults } from "./PagesQuery";
import { type EmbedSource, useNetworkRevision } from "./TableEmbed";

export function NetworkQuery({
  source,
  query,
  open,
  self,
}: {
  source: EmbedSource;
  query: string;
  open: (path: string) => void;
  self?: ComponentProps<typeof PageResults>["self"];
}) {
  const revision = useNetworkRevision(source);
  const [data, set] = useState<FolderIndex>();
  const [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    set(undefined);
    fail("");
    source
      .index()
      .then((data) => {
        if (live) set(data);
      })
      .catch((e) => {
        if (live) fail(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [source, revision]);
  if (error) return <div role="alert">{error}</div>;
  if (!data) return <div className="muted">{t("正在载入…")}</div>;
  const today = localToday();
  return self === undefined ? (
    <TaskResults
      query={query}
      loaded
      readOnly
      tasks={data.tasks}
      today={today}
      onOpen={(task) => open(task.path)}
    />
  ) : (
    <PageResults
      query={query}
      loaded
      self={self}
      pages={data.pages}
      today={today}
      exclude={[]}
      onOpen={open}
    />
  );
}
