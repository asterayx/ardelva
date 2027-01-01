import React from "react";
import { createRoot } from "react-dom/client";
import { HomeTree, KnowledgeTree, TreeDialogs } from "../../web/ui/notes/Tree";
import { useNotes, type NoteMeta } from "../../web/lib/notes";
import "../../web/styles.css";

declare global { interface Window { renameFolder(): void; deleteFolder(): void } }
const folder: NoteMeta = { id: "FOLDER", path: "项目", kind: "dir", rev: 1, seq: 1, size: 0, hash: "", mtime: 1, deleted: false, title: "项目", tags: [] };
useNotes.setState({ notes: { FOLDER: folder }, loaded: true });
window.renameFolder = () => useNotes.setState({ notes: { FOLDER: { ...folder, path: "归档/项目", seq: 2 } } });
window.deleteFolder = () => useNotes.setState({ notes: {} });
const files: NoteMeta[] = ["项目/设计/图纸.md", "项目/简报.md", "归档/记录.md", "说明.md"].map((path,i)=>({
  ...folder, id:"file"+i, path, kind:"md", size:1024, mtime:Date.now(),
}));
createRoot(document.getElementById("root")!).render(location.search === "?home" ? <div className="notes-home"><HomeTree notes={files}/></div> : <><KnowledgeTree /><TreeDialogs /></>);
