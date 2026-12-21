import type { Spaces } from "./spaces";
import { randomId } from "./stubs";

const departments = [
  ["产品", "试点反馈", "反馈表应去掉客户姓名，提交给产品负责人。", "林夏", "顾晨", "方宁", "闻溪", "简安"],
  ["研发", "回归测试", "移动端和桌面端测试全部通过，方可进入灰度。", "陈澄", "陆明", "齐舟", "陶然", "池远"],
  ["交付", "现场验收", "签字单和带日期的验收清单需要一同归档。", "叶航", "纪禾", "余杉", "曲哲", "乔木"],
  ["销售", "报价复核", "报价单必须写明有效期和对应合同编号。", "周岚", "钟言", "沈青", "程帆", "路遥"],
  ["财务", "费用报销", "报销需同时提交发票和审批记录。", "李思", "梁雪", "杜川", "许晴", "温然"],
  ["运营", "培训排期", "培训排期确定后，须提前三天在内部公告栏公示。", "赵欣", "唐微", "莫言之", "苏杭", "吴遥"],
];

// Runs only inside the first owner's join transaction. Sample rows are local
// directory entries, never authenticated users, invitations or UserAgent objects.
export function seedExample(db: SqlStorage, spaces: Spaces, owner: string, org: string) {
  const now = Date.now();
  for (const [d, [dept, project, policy, ...names]] of departments.entries()) {
    const group = randomId("g-", 12);
    db.exec("INSERT INTO groups (id,name,created) VALUES (?,?,?)", group, dept, now);
    const users = names.map((name, k) => {
      const index = 5*d + k;
      const id = index === 0 ? owner : "sample:" + org + ":" + index;
      if (index) db.exec(
        "INSERT INTO members (user_id,name,role,joined,status) VALUES (?,?,?,?,'sample')",
        id, name + " · 示例", [5,20].includes(index) ? "admin" : "member", now + index,
      );
      db.exec("INSERT INTO group_members (group_id,user_id) VALUES (?,?)", group, id);
      return id;
    });
    const { id } = spaces.run(owner, "POST", ["spaces"], { name: dept + "工作区" }) as {id:string};
    const run = (op: string, data: Record<string, unknown>, item = "") =>
      spaces.run(owner, "POST", ["spaces", id, op, item], data);
    const create = (kind: string, title: string, text: string, fields?: unknown[]) =>
      (run("create", {kind, title, text, fields}) as {id:string}).id;
    let version = 1;
    run("access", {version: version++, subject:"g:" + group, role:"commenter"});
    for (let k=0; k<4; k++) if (users[k] !== owner)
      run("access", {version: version++, subject:"u:" + users[k], role:k ? "editor" : "admin"});
    const code = "AX-" + (731+d);
    create("note", project + "指引", "## 适用范围\n海棠项目 · " + dept + "部\n\n## 操作规范\n" + policy + "\n\n流程编号 " + code);
    create("meeting", dept + "周会纪要", "## 决议\n" + names[1] + "负责" + project + "，本周五前完成。预算待审核。\n\n## 下次跟进\n核对流程 " + code + " 的交付材料并复盘实际工时。");
    create("note", project + "交接单", "## 交接清单\n- [ ] 核对" + project + "指引\n- [ ] 更新工时登记表\n- [ ] 在周会上确认预算状态");
    create("chat", project + "讨论", "");
    const table = create("table", dept + "工时登记", "", [
      "工序", "负责人", {name:"计划工时",type:"number"}, {name:"实际工时",type:"number"},
      {name:"差额",type:"formula",formula:"{实际工时}-{计划工时}"},
    ]);
    const [stage, assignee, plan, actual] = (run("page", {}, table) as {fields:{id:string}[]}).fields.map(f=>f.id);
    const rows = ["准备","执行","复盘"].map((label,k) => ({
      [stage]:label, [assignee]:names[k+1], [plan]:String((d+1)*10+5), [actual]:String((d+1)*10+[2,9,4][k]),
    }));
    run("append", {rows}, table);
  }
}
