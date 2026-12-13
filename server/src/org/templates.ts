import { writingTemplates } from "../notes/writing";
// Templates are ordinary, editable Markdown documents in the all-hands space.
// Only add a new default once. A rename, edit or deletion is a user choice.
export const organizationTemplates = [
  [
    "会议纪要",
    "参会人：\n\n## 议题\n\n{{cursor}}\n\n## 决议\n\n\n## 行动项\n\n| 事项 | 负责人 | 截止日期 |\n| --- | --- | --- |\n| | | |",
  ],
  ["工作周报", "## 本周成果\n\n{{cursor}}\n\n## 风险与协助\n\n\n## 下周计划"],
  ["项目立项", "负责人：\n\n## 背景与目标\n\n{{cursor}}\n\n## 范围与交付物\n\n\n## 里程碑\n\n\n## 验收标准"],
  ["方案评审", "## 待决策事项\n\n{{cursor}}\n\n## 备选方案与取舍\n\n\n## 风险与依赖\n\n\n## 评审结论"],
  ["客户拜访", "客户：\n\n参与人：\n\n## 需求与现状\n\n{{cursor}}\n\n## 关键反馈\n\n\n## 后续跟进"],
  ["项目复盘", "## 目标与结果\n\n{{cursor}}\n\n## 关键节点\n\n\n## 原因分析\n\n\n## 改进行动"],
].map(([name, body]) => ({
  title: "模板/" + name,
  text: "---\ntype: " + name + "\n---\n\n# {{title}}\n\n{{date}}\n\n" + body + "\n",
})).concat(writingTemplates("zh").map(({name,content})=>({title:"模板/"+name,text:content})));
