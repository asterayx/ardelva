// Keep the engine outside the JS parse path. Embedded WebKit uses
// the bundled asm.js alias because its resources are served by the native app.
import init from "sql.js/dist/sql-wasm-browser.js";
import binary from "sql.js/dist/sql-wasm-browser.wasm?url";

export default function sqlite() {
  return init({ locateFile: () => binary });
}
