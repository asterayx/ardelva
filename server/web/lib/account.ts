// 只在 /me 验证成功后使用该账号的导航记录。旧版无归属的记录不能自动上传。
let account = "";
export function bindAccount(id: string) { account = id; }
export function accountKey(key: string) {
  return JSON.stringify([key, account]);
}
