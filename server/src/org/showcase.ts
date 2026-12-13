// These fictional records are safe to publish. Never serialize a live organization's data.
export const teams = [
  ["产品","产品经理","试点反馈","回收使用反馈并匿名整理","移除客户姓名后提交产品负责人","林溪"],
  ["研发","研发工程师","回归测试","核对移动端与桌面端的回归结果","两端全部通过后才能进入灰度","顾言"],
  ["交付","交付经理","现场验收","整理现场签字单和验收清单","签字单与验收清单均需标注日期","方舟"],
  ["销售","销售经理","报价复核","确认报价有效期和合同编号","缺少合同编号时不得提交报价","沈南"],
  ["财务","财务人员","费用报销","检查发票和审批记录","发票和审批记录缺一不可","许宁"],
  ["运营","运营专员","培训排期","确认培训场地和讲师","至少提前三天在内部公告栏公示","周禾"],
];
export const projects=["青岚试点","云杉交付","海棠升级"];
export const visitorRoles=["企业管理者",...teams.map(t=>t[1])];
export const visitorQuestions=["本期重点是什么？","哪些条件满足后才能交付？","根据项目进度生成一份交接摘要"];
export function portfolio(team:number) {
  const [dept,,subject,goal,rule,owner]=teams[team];
  return Array.from({length:12},(_,i)=>{
    const project=projects[i%3],phase=["准备","执行","验收","复盘"][Math.floor(i/3)];
    const title=project+" · "+phase;
    const ref="AX-"+(731+team)+"-"+(i+1);
    const brief=title+"。"+dept+"负责人"+owner+"负责"+goal+"。"+rule+"。";
    return {title,project,owner,ref,phase,days:77-i*7,
      docs:[{name:subject+"手册",text:brief+" 执行标准见 "+ref+"。"},
        {name:"项目交接单",text:"项目 "+project+" 进入"+phase+"。"+owner+"须在周五前完成"+goal+"，预算仍待复核。"},
        ...i%3===0?[{name:"风险清单",text:rule+"。若逾期须升级给值班主管，工单 OT-"+(911+team)+"。"}]:[]],
      meeting:i%2===1?brief+" 周五复查，预算暂未批准。":null,
      tasks:[goal,"向项目组同步"+phase+"结果"],
      reviews:[owner+"已提交"+subject+"记录。","请核对 "+ref+" 的依据。","复核意见已登记，下周会跟进。"],
      memory:rule+"。流程 "+ref+"。", hours:12+team*5+i*2};
  });
}
