// 从 App 打开的网页设置（/settings?embed=1#mail）：只显示那一节，不显示主菜单。
// 记在这个标签页的 sessionStorage 里：中途跳到 Google 授权再回来（地址里没有 embed）也保持
const KEY = "ardelva.embed";

(() => {
  const q = new URLSearchParams(location.search);
  if (q.get("embed") !== "1") return;
  try { sessionStorage.setItem(KEY, "1"); } catch { /* 无痕模式等 */ }
  q.delete("embed");
  const rest = q.toString();
  history.replaceState(history.state, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
})();

export function embedded(): boolean {
  try { return sessionStorage.getItem(KEY) === "1"; } catch { return false; }
}
