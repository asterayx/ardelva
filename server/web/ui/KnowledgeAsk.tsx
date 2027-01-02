import { CompareEvidence } from "./CompareEvidence";
import { KnowledgeSourcePane, type KnowledgeSource } from "./KnowledgeSourcePane";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpen, History, LockKeyhole, Plus } from "lucide-react";
import { api, ndjson, type ChatMessage } from "../lib/api";
import { t } from "../lib/i18n";
import { MarkdownHost } from "../markdown/Markdown";
import { AgentFrame } from "./AgentFrame";
import { Composer, MessageList } from "./Chat";
import { Modal, errorText } from "./common";
import type { Space } from "../../src/org/spaceTypes";
import type { KnowledgeAnswer, KnowledgeTurn } from "../../src/org/knowledgeHistoryTypes";

type Page = {canCompare?:boolean; turns: KnowledgeTurn[]; before: number | null};
const message = (id: string, role: "user" | "assistant", text: string, createdAt: number, isError = false): ChatMessage =>
  ({id, role, text, createdAt, isError, isNote: false, toolCalls: []});

/// 服务器返回的检索方式（src/org/knowledge.ts 的 methods，中文原值）显示成界面文字
const METHODS: Record<string, string> = { 全文: "全文检索", 向量: "向量检索", 向量不可用: "向量检索不可用" };
const methodLabel = (m: string) => t(METHODS[m] ?? m);

// Older answers and streaming models may use a single soft break after a
// bold heading. Markdown joins those lines, putting the first verse in the title.
function readingText(text:string, sources?:KnowledgeSource[]) {
  if (!sources?.some(s=>s.title.startsWith("09. Chinese Literature/P09/诗词曲赋/"))) return text;
  return text.replace(/^(\*\*[^*\n]{0,72}《[^》\n]{1,50}》)(?:[ （(]*原序\s*\d+[，,]\s*ci\.song\.\d+\.json[）)]?)?((?:【[^】\n]{1,8}】)*\*\*(?:【[^】\n]{1,8}】)*)[ \t]*\n?(?=[^\s])/gm, "$1$2\n\n");
}

function sourceName(source:KnowledgeSource) {
  const match = /^09\. Chinese Literature\/P09\/诗词曲赋\/([^/]+)\/(索引-)?(\d+)\.md$/.exec(source.title);
  if (!match) return source.room + " / " + source.title;
  return "《" + match[1] + "》" + (match[2] ? t("作者索引") + " " + Number(match[3]) : t("第 {n} 册", {n:Number(match[3])}));
}

export function KnowledgeAsk({base,room,rooms,open,welcome}: {
  welcome: ReactNode;
  base: string; room: Space; rooms: Space[]; open: (id: string,item?: string) => void;
}) {
  const [source,showSource] = useState<KnowledgeSource>();
  const endpoint = base+"/"+room.id;
  const [compareFor, setCompareFor] = useState<string>();
  const [canCompare, setCanCompare] = useState<string>();
  const [archive, setArchive] = useState<KnowledgeTurn[]>([]);
  const [before, setBefore] = useState<number|null>(null);
  const [session, setSession] = useState<string>();
  const [scope, setScope] = useState("current");
  const [chosen, setChosen] = useState([room.id]);
  const [history, showHistory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [generating,setGenerating] = useState(false);
  const [draft, setDraft] = useState<{question:string; answer:string; sources?:KnowledgeSource[]}>();
  const [publishing, setPublishing] = useState<KnowledgeTurn>();
  const mounted = useRef(true);
  const active = useRef<AbortController|null>(null);
  const turns = archive.filter(turn => turn.session===session).sort((a,b)=>a.created-b.created);
  const available = rooms.filter(room => !room.archived);
  const selected = available.filter(room => chosen.includes(room.id)).map(room=>room.id);
  const scopeRooms = available.filter(candidate => scope === "all" || (scope === "custom"
    ? chosen.includes(candidate.id)
    : candidate.id === room.id || (scope === "common" && candidate.category === "common")));
  const selectable = scope === "all" || scope === "custom";
  function changeScope(next: string) {
    if(next === "custom")setChosen(scopeRooms.map(candidate=>candidate.id));
    newChat();setScope(next);
  }
  function toggleRoom(id: string, checked: boolean) {
    const ids = scopeRooms.map(candidate=>candidate.id);
    newChat();setScope("custom");setChosen(checked ? [...new Set([...ids,id])] : ids.filter(value=>value!==id));
  }

  const sessions = [...new Set(archive.map(turn=>turn.session))];
  function select(turn: KnowledgeTurn) {
    showSource(undefined); setSession(turn.session); setScope(turn.scope); setChosen(turn.rooms ?? []); showHistory(false); setError("");
  }
  useEffect(()=>{
    mounted.current=true;
    setCompareFor(undefined);
    setCanCompare(undefined);
    const controller = new AbortController();
    api<Page>("GET",endpoint+"/knowledge-history",undefined,{signal:controller.signal}).then(page=>{
      if(controller.signal.aborted)return;
      setCanCompare(page.canCompare ? endpoint : undefined);
      setArchive(page.turns); setBefore(page.before);
      // Opening a space always starts on its README. History is opt-in.
    }).catch(e=>{if(!controller.signal.aborted)setError(errorText(e));})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>{mounted.current=false;controller.abort();active.current?.abort();};
  },[endpoint]);
  async function earlier() {
    setLoading(true);
    try {
      const page = await api<Page>("GET",endpoint+"/knowledge-history?before="+before);
      setArchive(old=>[...old,...page.turns]); setBefore(page.before);
    } catch(e) {setError(errorText(e));}
    finally {setLoading(false);}
  }
  function newChat() {showSource(undefined); setSession(undefined); showHistory(false); setError("");}
  async function send(text: string) {
    if(active.current || loading || !text.trim() || (scope==="custom"&&!selected.length))return;
    const controller = active.current = new AbortController();
    setGenerating(false); showHistory(false); setBusy(true); setError(""); setDraft({question:text,answer:""});
    let meta: (Omit<KnowledgeAnswer,"answer"> & {turn:{id:string;session:string;created:number}})|undefined;
    try {
      const answer = await ndjson(endpoint+"/knowledge/"+room.id, {
        text, scope, rooms:scope==="custom"?selected:[], previous:turns.filter(turn=>turn.result).at(-1)?.result?.previous,
      }, {
        signal:controller.signal,
        onPhase:(_,sources)=>{
          if(controller.signal.aborted)return;
          setGenerating(true);
          if(sources)setDraft(old=>old&&({...old,sources:sources as KnowledgeSource[]}));
        },
        onMeta:value=>{meta=value as typeof meta;},
        onDelta:delta=>{if(!controller.signal.aborted)setDraft(old=>old&&({...old,answer:old.answer+delta}));},
      });
      controller.signal.throwIfAborted();
      if(!meta?.turn || !Array.isArray(meta.sources) || !answer.trim())throw Error(t("和服务器的连接中断了"));
      const turn: KnowledgeTurn = {...meta.turn,question:text,scope,rooms:scope==="custom"?selected:[],state:"complete",
        result:{answer,previous:meta.previous,sources:meta.sources,methods:meta.methods,partial:meta.partial}};
      // Replace the draft in the same render, even if history refresh is slow.
      setDraft(undefined);
      setArchive(old=>[turn,...old.filter(row=>row.id!==turn.id)]); setSession(turn.session);
    } catch(e) {
      if(!controller.signal.aborted)setError(errorText(e));
      // Composer restores the rejected prompt. This view owns the error
      // announcement and user cancellation needs no second alert.
      throw new DOMException("Question not completed","AbortError");
    } finally {
      // Includes interrupted requests; stopping does not erase the user's question.
      try {
        if(!mounted.current)return;
        const page = await api<Page>("GET",endpoint+"/knowledge-history");
        if(!mounted.current)return;
        setArchive(old=>[...page.turns,...old.filter(turn=>!page.turns.some(row=>row.id===turn.id))]);
        if(!session && page.turns[0]?.question===text && page.turns[0].result && !controller.signal.aborted)setSession(page.turns[0].session);
      } catch { /* Keep the visible error and allow a retry. */ }
      active.current=null;
      if(mounted.current){setBusy(false);setDraft(undefined);}
    }
  }
  async function publish(turn: KnowledgeTurn) {
    setBusy(true);
    try {
      const result = turn.result!;
      const saved = await api<{id:string}>("POST",endpoint+"/create",{kind:"note",title:turn.question.slice(0,200),
        text:readingText(result.answer,result.sources)+"\n\n"+result.sources.map(source=>source.title+" v"+source.rev).join("\n")});
      setPublishing(undefined);open(room.id,saved.id);
    } catch(e) {setError(errorText(e));}
    finally {setBusy(false);}
  }
  const messages = turns.flatMap(turn=>[
    message(turn.id+"-question","user",turn.question,turn.created),
    message(turn.id,"assistant",readingText(turn.result?.answer ?? t("本轮未完成，可重新提问"),turn.result?.sources),turn.created,!turn.result),
  ]);
  if(draft)messages.push(message("pending-question","user",draft.question,Date.now()),
    message("pending-answer","assistant",readingText(draft.answer,draft.sources)||(generating?t("正在生成回答…"):t("查找资料中…")),Date.now()));
  const title = turns[0]?.question ?? t("AI 助理");
  const recent = sessions.slice(0, 3).map(id=>archive.filter(turn=>turn.session===id).at(-1)!);
  return <div className={"knowledge-workspace"+(source?" with-source":"")}><AgentFrame embedded title={<>
    <button className="agent-title" disabled={busy} onClick={()=>showHistory(!history)} title={t("最近对话")}>
      <span>{title}</span><small>{sessions.length}<History size={12}/></small>
    </button>
    <button className="icon-btn sm" disabled={busy} onClick={newChat} title={t("新对话")} aria-label={t("新对话")}><Plus size={15}/></button>
  </>}>
    {history&&<div className="agent-list">
      {!sessions.length&&<div className="agent-list-empty">{t("还没有对话")}</div>}
      {sessions.map(id=>{const rows=archive.filter(turn=>turn.session===id);const first=rows.at(-1)!;return <button key={id}
        className={id===session?"active":""} onClick={()=>select(rows[0])}>
        <span>{first.question}</span><small>{new Date(rows[0].created).toLocaleDateString()}</small>
      </button>;})}
      {before!==null&&<button disabled={loading} onClick={()=>void earlier()}>{t("查看更早的消息")}</button>}
    </div>}
    {session&&before!==null&&!history&&<button className="btn sm ghost" disabled={loading||busy} onClick={()=>void earlier()}>{t("查看更早的消息")}</button>}
    {messages.length===0 ? <div className="space-welcome">
      {welcome}
      {recent.length>0 && <section className="space-recent-chats" aria-label={t("最近对话")}>
        <div className="space-recent-chats-head">
          <History size={14} aria-hidden/>
          <span>{t("继续上次对话")}</span>
        </div>
        <div className="space-recent-chats-list">
          {recent.map(turn=><button type="button" key={turn.session} className="space-recent-chat" disabled={busy}
            onClick={()=>select(turn)}>
            <span>{turn.question}</span>
            <small>{new Date(turn.created).toLocaleDateString()}</small>
          </button>)}
        </div>
      </section>}
    </div> : <MessageList messages={messages} run={null} loading={loading} onImage={()=>{}}
        wrapMessage={(message,content)=><MarkdownHost.Provider value={{image:alt=><span>{alt}</span>,view:source=><pre>{source}</pre>,openNote:title=>{
          const sources=(turns.find(turn=>turn.id===message.id)?.result?.sources??[]).filter(source=>source.title===title);
          const unique=[...new Map(sources.map(source=>[source.space+source.id,source])).values()];
          if(unique.length===1)showSource(unique[0]);else setError(t("请从下方引用中打开文档"));
        }}}>{content}</MarkdownHost.Provider>}
        renderAfter={m=>{
          const turn=turns.find(turn=>turn.id===m.id),result=turn?.result;
          const sources=m.id==="pending-answer" ? draft?.sources : result?.sources;
          if(!sources || (!result && !sources.length))return null;
          return <details className="ent-sources">
            <summary>{sources.length ? t("查看来源（{n}）",{n:sources.length}) : t("检索详情")}</summary>
            {result&&<p className="hint">{[...result.methods.map(methodLabel),...(result.partial?[t("仅覆盖部分资料")]:[])].join(" · ")}</p>}
            <div className="team-line">{sources.map(source=><button className="btn sm" key={source.space+source.id}
              title={source.title} onClick={()=>showSource(source)}>{sourceName(source)} · v{source.rev}</button>)}
              {turn&&result&&sources.length>0&&sources.every(source=>source.space===room.id)&&["owner","admin","editor"].includes(room.role)&&
                <button className="btn sm" disabled={busy} onClick={()=>setPublishing(turn)}>{t("保存为当前空间文档")}</button>}
            </div>
          </details>;}}/>}
    {error&&<p role="alert" className="error-text">{error}</p>}
    <Composer key={session??"new"} textOnly maxLength={500} running={busy} disabled={busy||loading||(scope==="custom"&&!selected.length)}
      onSend={send} onStop={()=>active.current?.abort()} autoFocus={false} placeholder={t("问助理，查找企业知识库中的资料…")}
      top={scope!=="current"&&<div className="agent-chips" role="group" aria-label={t("选择空间")}>
        {selectable ? available.map(candidate=><label key={candidate.id} className="agent-chip">
          <input type="checkbox" checked={scopeRooms.some(selected=>selected.id===candidate.id)} disabled={busy}
            onChange={event=>toggleRoom(candidate.id,event.target.checked)}/>{candidate.name}
        </label>) : scopeRooms.map(candidate=><span key={candidate.id} className="agent-chip"><BookOpen size={13}/>{candidate.name}</span>)}
      </div>}
      bottom={<><select className="agent-chip" value={scope} disabled={busy} aria-label={t("知识范围")} onChange={e=>changeScope(e.target.value)}>
        <option value="current">{t("仅当前空间")}</option><option value="common">{t("当前空间与全员空间")}</option>
        <option value="all">{t("所有我能访问的空间")}</option><option value="custom">{t("自选范围")}</option>
      </select><span className="agent-chip" title={t("仅自己可见")}><LockKeyhole size={12}/>{t("仅自己可见")}</span></>}/>
    {canCompare===endpoint&&<button className="btn sm ghost" disabled={busy} onClick={()=>setCompareFor(endpoint)}>{t("分开检索个人与组织资料")}</button>}
    {compareFor===endpoint&&canCompare===endpoint&&<CompareEvidence key={endpoint} endpoint={endpoint} room={room.name} close={()=>setCompareFor(undefined)}/>}
    {publishing&&<Modal title={t("向整个空间发布回答")} onClose={()=>setPublishing(undefined)}
      actions={<button className="btn primary" disabled={busy} onClick={()=>void publish(publishing)}>{t("确认发布")}</button>}>{publishing.result?.answer}</Modal>}
  </AgentFrame>
    {source && <KnowledgeSourcePane key={source.space+":"+source.id+":"+source.rev} base={base} source={source} close={()=>showSource(undefined)} open={open}/>}
  </div>;
}
