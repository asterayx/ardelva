import React from "react";
import { createRoot } from "react-dom/client";
import { KnowledgeTree, TreeDialogs } from "../../web/ui/notes/Tree";
import { useNotes, type NoteMeta } from "../../web/lib/notes";
import "../../web/styles.css";

declare global { interface Window { renameFolder(): void; deleteFolder(): void } }
const folder: NoteMeta = { id: "FOLDER", path: "项目", kind: "dir", rev: 1, seq: 1, size: 0, hash: "", mtime: 1, deleted: false, title: "项目", tags: [] };
useNotes.setState({ notes: { FOLDER: folder }, loaded: true });
window.renameFolder = () => useNotes.setState({ notes: { FOLDER: { ...folder, path: "归档/项目", seq: 2 } } });
window.deleteFolder = () => useNotes.setState({ notes: {} });
createRoot(document.getElementById("root")!).render(<><KnowledgeTree /><TreeDialogs /></>);
