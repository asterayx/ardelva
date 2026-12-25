// Load a single SQLite engine for this context (main thread, Web Worker, or Node test).
// Both WASM and asm.js builds use identical database bytes and transaction semantics.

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
  const isNode = typeof process !== "undefined" && !!(process.versions && process.versions.node);
  if (isNode) {
    return (await import("sql.js/dist/sql-asm.js")).default();
  }
  try {
    return await bounded(async () => {
      const [{ default: init }, { default: binary }] = await Promise.all([
        import("sql.js/dist/sql-wasm-browser.js"),
        import("sql.js/dist/sql-wasm-browser.wasm?url"),
      ]);
      return init({ locateFile: () => binary });
    }, 8000);
  } catch {
    // Some mobile browsers stall fetching or compiling WebAssembly. A late
    // WASM result cannot replace the selected engine or start a second writer.
    return bounded(async () => (await import("sql.js/dist/sql-asm.js")).default(), 20000);
  }
}
