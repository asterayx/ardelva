// Model-facing shorthand only. The same authorized Org endpoint and Python
// validator execute both forms. Never infer a filter, field or permission.
type Form = Record<string, unknown>;
export const isForm = (x:unknown):x is Form => !!x && typeof x==="object" && !Array.isArray(x);
export const aggregateHelp = '统计用 {"tableId":"表ID","query":{"groupBy":["分组字段ID"],"metrics":["count","sum:数值字段ID"],"filters":[{"column":"字段ID","op":"in","value":["值1","值2"]}]}}。count 统计明细行，count_distinct:字段ID 去重。先以 {"limit":1} 查看 columns，再用实际字段 id，不要猜测。';

export function analyticsPlan(a:Form): Form|string {
  const q=a.query;
  if(Object.keys(a).some(k=>!["list","org","space","tableId","query"].includes(k)))
    return "请把 filters、metrics 等放在 query 内。"+aggregateHelp;
  if(a.list===true)return q===undefined && a.tableId===undefined ? a : "列出表和查询明细须分开执行";
  if(!isForm(q)||typeof a.tableId!=="string"||!a.tableId)return aggregateHelp;
  if(q.limit!==undefined && (!Number.isInteger(q.limit)||Number(q.limit)<1||Number(q.limit)>20))
    return "limit 仅支持 1 至 20 的整数，分页用 offset";
  if(q.sorts!==undefined && (!Array.isArray(q.sorts)||q.sorts.length>1))return "sorts 只支持单个排序字段";
  if(q.filters!==undefined && (!Array.isArray(q.filters)||q.filters.some(f=>
    !isForm(f)||typeof f.column!=="string"||typeof f.op!=="string"||
    (f.op==="in" && (!Array.isArray(f.value)||!f.value.length)))))
    return "filters 须为 column、op 和 value 的对象数组，in 的 value 必须是非空数组";
  if(q.metrics===undefined && q.groupBy===undefined && q.kind!=="aggregate")return a;
  if(q.kind!==undefined && q.kind!=="aggregate")return "分组与指标只能用于 aggregate";
  if(q.columns!==undefined||q.cursor!==undefined)return "聚合不接受 columns 或 cursor，请只传分组、指标及查询条件";
  const groups=q.groupBy===undefined?[]:q.groupBy;
  if(!Array.isArray(groups)||groups.length>5||!Array.isArray(q.metrics)||!q.metrics.length||q.metrics.length>10)
    return "groupBy 最多五项，metrics 需一至十项。"+aggregateHelp;
  const groupBy=groups.map(g=>typeof g==="string"?{columnId:g}:g);
  if(groupBy.some(g=>!isForm(g)||typeof g.columnId!=="string"||!g.columnId))return "groupBy 请使用字段 ID 数组";
  const ids=new Set(groupBy.map(g=>g.columnId));
  const metrics:Form[]=[];
  for(const [i,raw] of q.metrics.entries()){
    // Parenthesized names are parsed, never passed through as SQL.
    const short=typeof raw==="string" && (/^(count|sum|avg|min|max|count_distinct)(?::([^:]+))?$/.exec(raw)
      || /^(count|sum|avg|min|max|count_distinct)\(([\w.]+|\*)\)$/i.exec(raw));
    const m:unknown=short ? {fn:short[1].toLowerCase(),...(short[2]?{columnId:short[2]}:{})} : isForm(raw)?{...raw}:raw;
    if(!isForm(m)||typeof m.fn!=="string"||!["count","sum","avg","min","max","count_distinct"].includes(m.fn))
      return "指标函数支持 count、count_distinct、sum、avg、min、max。"+aggregateHelp;
    if(m.columnId==="*" && m.fn==="count")delete m.columnId;
    if((m.fn!=="count"||m.columnId!==undefined) && (typeof m.columnId!=="string"||!m.columnId))
      return "此指标必须指定 columnId。"+aggregateHelp;
    const id=m.id===undefined ? m.fn+(i+1) : m.id;
    if(typeof id!=="string"||!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(id)||ids.has(id))
      return "指标 id 请使用唯一的英文别名，不可与分组字段重名";
    ids.add(id);
    metrics.push({...m,id});
  }
  return {...a,query:{...q,kind:"aggregate",groupBy,metrics}};
}
