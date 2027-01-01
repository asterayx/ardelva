// Authorized streaming CSV export. Each batch rechecks both the permissions
// and the snapshot revision. No direct file access or local admin required.
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { link, unlink } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { toCSV } from "../../src/tables/csv.ts";

const [, , base, org, space, table, file, json = "{}"] = process.argv;
const url = new URL(base);
if (
  !file ||
  !process.env.ARDELVA_TOKEN ||
  url.username ||
  url.password ||
  (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
)
  throw Error("Expected HTTPS origin, org, space, table, destination and ARDELVA_TOKEN");
for (const id of [org, space, table]) if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid scope");
url.pathname = "/api/o/" + org + "/spaces/" + space + "/analytics/" + table;
const query = JSON.parse(json);
if (query.join || query.kind === "aggregate") throw Error("Use a rows query on one table");
const temp = file + "." + crypto.randomUUID() + ".partial";
const output = createWriteStream(temp, { flags: "wx", mode: 0o600 });
await once(output, "open");
const done = finished(output);
done.catch(() => {});
let offset = 0,
  cursor,
  revision,
  columns;
try {
  do {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + process.env.ARDELVA_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ ...query, kind: "rows", limit: 100, offset, cursor }),
    });
    if (!response.ok) throw Error("Export failed: HTTP " + response.status);
    const data = await response.json();
    const selection = query.columns ?? data.columns.map((c) => c.id);
    if (!offset) {
      columns = selection;
      revision = data.revision;
      output.write(toCSV([columns.map((k) => data.columns.find((c) => c.id === k).name)]));
    }
    if (revision !== data.revision || JSON.stringify(columns) !== JSON.stringify(selection))
      throw Error("Revision or access changed");
    const batch = toCSV(data.rows.map((row) => columns.map((k) => String(row[k] ?? "")))).slice(1);
    if (data.rows.length && !output.write(batch)) await Promise.race([once(output, "drain"), done]);
    offset += data.rows.length;
    cursor = data.cursor;
    if (!cursor && offset !== data.total) throw Error("Incomplete export");
  } while (cursor);
  output.end();
  await done;
  await link(temp, file);
  console.log(JSON.stringify({ table, revision, offset }));
} finally {
  output.destroy();
  await unlink(temp);
}
