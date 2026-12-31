// 清除标记只能由服务端生成。浏览器与 App 内嵌网页共用同一条命令路由。
export function isTablePurge(method: string | undefined, path: string): boolean {
  if (method?.toUpperCase() !== "DELETE" || !/^\/tables\/[^/?]+\?/.test(path)) return false;
  return new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("permanent") === "1";
}
