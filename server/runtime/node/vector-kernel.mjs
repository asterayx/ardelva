// Source-tree tests and the build compile the same WAT. The offline image
// receives only its compiled bytes, with no WABT dependency or filesystem I/O.
import wabt from "wabt";
import { readFileSync } from "node:fs";

const path=new URL("./vector-kernel.wat",import.meta.url);
const mod=(await wabt()).parseWat("vector-kernel.wat",readFileSync(path,"utf8"));
mod.validate();
const {buffer}=mod.toBinary({});
mod.destroy();
export default buffer;
