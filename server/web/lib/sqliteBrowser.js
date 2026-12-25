// Load a single SQLite engine for this page. Both builds use the same database
// bytes and transaction path. Native WebKit already uses the asm.js build.
import init from "sql.js/dist/sql-wasm-browser.js";
import binary from "sql.js/dist/sql-wasm-browser.wasm?url";

async function bounded(load, ms) {
  let timer;
  try {
    return await Promise.race([
      load(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("本机数据库引擎加载超时，请刷新页面")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export default async function sqlite() {
  try {
    return await bounded(() => init({ locateFile: () => binary }), 8000);
  } catch {
    // Some mobile browsers stall fetching or compiling WebAssembly. A late
    // WASM result cannot replace the selected engine or start a second writer.
    return bounded(async () => (await import("sql.js/dist/sql-asm.js")).default(), 20000);
  }
}
