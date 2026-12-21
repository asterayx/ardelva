// Display data only. Demo token IDs, SSO subjects and verified login addresses
// are separate from these contacts. Never use the example addresses for auth.
const staff = [
  ["demo-owner", "米安", "mi.an"],
  ["product-02", "顾言", "gu.yan"],
  ["product-03", "唐芮", "tang.rui"],
  ["product-04", "陆遥", "lu.yao"],
  ["product-05", "温晴", "wen.qing"],
  ["engineering-01", "林溪", "lin.xi"],
  ["engineering-02", "周宁", "zhou.ning"],
  ["engineering-03", "白桦", "bai.hua"],
  ["engineering-04", "郁晴", "yu.qing"],
  ["engineering-05", "沈柏", "shen.bai"],
  ["operations-01", "许昭", "xu.zhao"],
  ["operations-02", "朱妍", "zhu.yan"],
  ["operations-03", "钟庭", "zhong.ting"],
  ["operations-04", "程诺", "cheng.nuo"],
  ["operations-05", "陶朔", "tao.shuo"],
  ["sales-01", "陈晚", "chen.wan"],
  ["sales-02", "顾淮", "gu.huai"],
  ["sales-03", "罗杉", "luo.shan"],
  ["sales-04", "何清", "he.qing"],
  ["sales-05", "许言", "xu.yan"],
  ["finance-01", "叶澜", "ye.lan"],
  ["finance-02", "王蕴", "wang.yun"],
  ["finance-03", "徐嘉", "xu.jia"],
  ["finance-04", "方予", "fang.yu"],
  ["finance-05", "黎笙", "li.sheng"],
  ["delivery-01", "卢海", "lu.hai"],
  ["delivery-02", "简遥", "jian.yao"],
  ["delivery-03", "盛乐", "sheng.le"],
  ["delivery-04", "张乔", "zhang.qiao"],
  ["delivery-05", "左奕", "zuo.yi"],
] as const;

export type DemoContacts = ReadonlyMap<string, { name: string; email: string }>;
const contacts: DemoContacts = new Map(staff.map(([id, name, alias]) =>
  [id, { name, email: alias + "@xinglan.example" }]));

export const DEMO_ORG_ID = "o-3km0zd39qgzpuo6cy82u";
export function demoContacts(env: { DEMO_SSO?: string; ORG_SINGLE?: string }, orgId: string) {
  return env.DEMO_SSO === "on" && env.ORG_SINGLE === "on" && orgId === DEMO_ORG_ID
    ? contacts : undefined;
}

// Set display names in the source roster so grants, reviewers and generated
// department rows all resolve the same user. Never create or reassign a user.
export function applyDemoNames(sql: SqlStorage, people: DemoContacts) {
  sql.exec(`UPDATE members AS m SET name=p.name
    FROM (SELECT key AS id, json_extract(value,'$.name') AS name FROM json_each(?)) AS p
    WHERE m.user_id=p.id AND m.status='active' AND m.name IS NOT p.name`,
    JSON.stringify(Object.fromEntries(people)));
}
