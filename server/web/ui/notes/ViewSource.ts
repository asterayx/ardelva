import {useEffect,useState} from "react";
import type {ViewSpecV1,ViewResultV1} from "../../../src/views/protocol";
export interface EmbedSource {
  load(spec: ViewSpecV1, offset: number): Promise<ViewResultV1>;
  index(): Promise<import("../../../src/org/spaceTypes").FolderIndex>;
  subscribe(refresh: () => void): () => void;
  open(id: string): void;
}
export function useNetworkRevision(source?: EmbedSource) {
  const [revision, set] = useState(0);
  useEffect(() => source?.subscribe(() => set((r) => r + 1)), [source]);
  return revision;
}
