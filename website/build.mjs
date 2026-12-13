// Static files only. The site has no account, storage or application bindings.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
mkdirSync("dist/en", { recursive: true });
for (const file of ["site.css", "site.js", "hills.svg", "_headers", "../server/web/symbol.svg"])
  copyFileSync(file, "dist/" + file.split("/").pop());

const icons = {
  shield: '<path d="M12 2 3.5 5.5V12Q4 18 12 22Q20 18 20.5 12V5.5ZM8.5 12l2.5 2.5 5-5"/>',
  connections: '<circle cx="5" cy="12" r="3"/><circle cx="18" cy="5" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8 10.5 7-4m-7 7 7 4"/>',
  globe: '<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M3 12h18"/>',
  external: '<path d="M5 19 19 5M6 5h13v13"/>',
  arrow: '<path d="M3 12h18m-7-7 7 7-7 7"/>',
  notes: '<rect x="5" y="3" width="15" height="18" rx="2"/><path d="M3 7h4m-4 5h4m-4 5h4M11 8h5m-5 4h4"/>',
  board: '<rect x="2.5" y="3" width="19" height="18" rx="3"/><path d="M7 7v9m5-9v6m5-6v4"/>',
  review: '<path d="M21 14a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4zM8 9h8m-8 4h5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  sparkle: '<path d="M10 4Q11 13 19 13Q11 14 10 22Q9 14 1 13Q9 12 10 4ZM19 2v6m-3-3h6"/>',
  cloud: '<path d="M7 19a5 5 0 0 1-1-10 7 7 0 0 1 13 2 4 4 0 0 1-1 8Z"/>',
  server: '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h2M7 17.5h2"/>',
};
const template = readFileSync("index.html", "utf8");
for (const [path, lang] of [["", "zh-CN"], ["en/", "en"]]) {
  const page = template.replaceAll("{lang}", lang).replaceAll("{path}", path)
    .replace(/⟦([^¦⟧]*)¦([^⟦⟧]*)⟧/g, (_, zh, en) => path ? en : zh)
    .replace(/\{(\w+)\}/g, (_, name) => {
      if (!Object.hasOwn(icons, name)) throw new Error("Unknown icon " + name);
      return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24">${icons[name]}</svg>`;
    });
  if (/[⟦⟧¦]/.test(page)) throw new Error("Incomplete translation");
  writeFileSync("dist/" + path + "index.html", page);
}
