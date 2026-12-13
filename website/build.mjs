// Static files only. The product site has no account, storage or application bindings.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
mkdirSync("dist/en", { recursive: true });
for (const file of ["site.css", "_headers", "../server/web/symbol.svg", "../docs/images/board.png", "../docs/images/mobile-review.png"])
  copyFileSync(file, "dist/" + file.split("/").pop());
const template = readFileSync("index.html", "utf8");
for (const [path, lang] of [["", "zh-CN"], ["en/", "en"]]) {
  const page = template.replaceAll("{lang}", lang).replaceAll("{path}", path)
    .replace(/⟦([^¦]+)¦([^⟧]+)⟧/g, (_, zh, en) => path ? en : zh);
  if (/[⟦⟧]/.test(page)) throw new Error("Incomplete translation");
  writeFileSync("dist/" + path + "index.html", page);
}

// Fine contour lines behind the product screenshots, drawn once at build time.
const lines = Array.from({ length: 42 }, (_, i) =>
  `<path d="M-10 ${72 + i * 9} C295 ${510 - 6 * i} 338 ${80 + i * 12} 750 305 S1190 ${-40 + i * 13} 1510 ${162 + i * 5}"/>`
).join("");
writeFileSync("dist/waves.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1500 550" preserveAspectRatio="none" fill="none" stroke="white" stroke-opacity=".58">${lines}</svg>`);
