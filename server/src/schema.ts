// 表名、列定义仅来自本地建表代码。不要用捕获所有 ALTER 异常的方式判断列是否存在。
export function addMissingColumns(sql: SqlStorage, table: string, definitions: readonly string[]) {
  const columns = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(row => row.name));
  for (const definition of definitions) {
    if (!columns.has(definition.split(" ")[0])) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}
