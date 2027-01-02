// 账号下的配置编辑：服务商、外部服务、自定义工具、MCP、助理设置。
// 每次修改只把「改动」发给服务端（POST /api/config/ops），其他设备收到 config_changed 后自己拉取。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Info, RefreshCw, Check, ChevronDown, ChevronRight, ChevronUp, Pencil, Plus, Trash2 } from "lucide-react";
import { api, API, APIError, auth, newID, type ConfigState } from "../lib/api";
import type { AppSettings, CustomToolDef, CustomToolParam, MCPServer, Provider, ServiceCategory, ServiceConfig, ServiceKind } from "../../src/protocol";
import type { CommunityModes, CommunityRole } from "../../src/org/model";
import { isLoopbackService, localChat, serverEndpoint } from "../../src/localModels";
import { DEFAULT_SEARCH_MCP, isDefaultSearchMCP, usesDefaultSearch } from "../../src/defaults";
import { credentialProviders, linkedCredential } from "../../src/personalConnections";
import { useStore } from "../lib/store";
import { builtinCatalog, categories, kindCategory, kindFlags, kinds, providerPresets, servicePresets } from "../lib/presets";
import { defaultKinds, type Role } from "../../src/defaultRoles";
import { toast, Modal, useDraftClose, Toggle, errorText, useConfirm } from "./common";
import { t } from "../lib/i18n";
import { SearchIndexPanel } from "./Memory";
import { CallServiceSection } from "./CallService";

type Op = Record<string, unknown>;
type Apply = (ops: Op[], secrets?: Record<string, string>) => Promise<void>;
type CommunityModeSetter = (role: CommunityRole, mode: CommunityModes[CommunityRole]) => void;

function isValidHttpUrl(raw: string, allowTemplate = false): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const candidate = allowTemplate ? trimmed.replace(/\{\{[^}]*\}\}/g, "placeholder") : trimmed;
  try {
    const u = new URL(candidate);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
}

/// 当前账号的配置；别的设备改了会自动刷新
export function useConfigState() {
  const version = useStore((s) => s.configVersion);
  const [state, setState] = useState<ConfigState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    API.config().then(r => {
      if (current) { setState(old => old && old.rev > r.rev ? old : r); setError(null); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [version, reload]);
  const apply: Apply = useCallback(async (ops, secrets) => {
    try {
      const r = await API.configOps(ops, secrets, state?.rev);
      setState(old => old && old.rev > r.rev ? old : r);
    } catch (e) {
      if (e instanceof APIError && e.status === 409) {
        toast(errorText(e));
        setState(null);
        refresh(n => n + 1);
      }
      throw e;
    }
  }, [state?.rev]);
  return { state, error, apply };
}

export function ConfigSections({ section, initialCategory }: { initialCategory?: ServiceCategory; section?: "providers" | "assistant" | "services" | "tools" | "mcp" }) {
  const { state, error, apply } = useConfigState();
  if (error) return <div className="section"><p className="error-text">{error}</p></div>;
  if (!state) return <div className="section"><p className="hint">{t("正在载入配置…")}</p></div>;
  const org = state.org;
  return (
    <>
      {org && <div className="notice">
        {org.restricted
          ? t("组织「{name}」要求只使用组织配置的模型和服务：你自己添加的不会使用，也不能再添加（策略打开后恢复）。", { name: org.orgs.map((o) => o.name).join("、") })
          : t("标着组织名称的模型和服务由组织管理员配置，可以选用，不能修改，也看不到 Key。")}
      </div>}
      {(!section || section === "providers") && <ProvidersSection state={state} apply={apply} />}
      {(!section || section === "assistant") && <AssistantSection state={state} apply={apply} />}
      {(!section || section === "services") && <ServicesSection state={state} apply={apply} initialCategory={initialCategory} />}
      {(!section || section === "tools") && <ToolsSection state={state} apply={apply} />}
      {(!section || section === "mcp") && <MCPSection state={state} apply={apply} />}
    </>
  );
}

/// 组织配置（组织管理页用）：和个人的一样的编辑方式；「当前」就是组织的默认
export function OrgConfigSections({ state, apply, orgId, serviceCategory, onServiceCategoryChange, onCommunityMode, communityBusy }: {
  state: ConfigState; apply: Apply; orgId: string;
  serviceCategory?: ServiceCategory; onServiceCategoryChange?: (c: ServiceCategory) => void;
  onCommunityMode?: CommunityModeSetter; communityBusy?: boolean;
}) {
  return (
    <>
      {state.internalAI?.length === 0 && <p className="notice">{t("请由部署管理员配置 ORG_INTERNAL_AI_URLS，指定组织内部接口。")}</p>}
      <ProvidersSection state={state} apply={apply} orgId={orgId} onCommunityMode={onCommunityMode} communityBusy={communityBusy} />
      <CallServiceSection state={state} apply={apply} orgId={orgId} />
      <ServicesSection state={state} apply={apply} organization
        category={serviceCategory} onCategoryChange={onServiceCategoryChange}
        onCommunityMode={onCommunityMode} communityBusy={communityBusy} />
      <ToolsSection state={state} apply={apply} />
      <MCPSection state={state} apply={apply} />
    </>
  );
}

// MARK: - 通用小部件

/// 组织管理的条目：只读，标出组织名称
function ManagedChip({ by }: { by?: { id: string; name: string } | null }) {
  return by ? <span className="chip accent">{t("组织「{name}」", { name: by.name })}</span> : null;
}

function sharesKey(state: ConfigState, item: Provider | ServiceConfig): boolean {
  const {config, secretKeys} = state;
  const service = "kind" in item;
  const key = (service ? "service." : "provider.") + item.id;
  const owner = linkedCredential(config, key);
  if (owner && secretKeys.includes(owner)) return true;
  if (!service || !["openaiTTS", "openaiTranscription", "deepgram", "openaiEmbedding", "rerankAPI"].includes(item.kind)) return false;
  return credentialProviders(item, config).some(p => secretKeys.includes("provider." + p.id) || sharesKey(state, p));
}

// Only the deployment catalog can designate a keyless organization model.
// Other models on the same gateway still follow normal credential checks.
function catalogChat(state: ConfigState, p: Provider): boolean {
  if (p.format !== "openai" || !state.localCatalog) return false;
  const base = p.baseURL.trim().replace(/\/+$/, "");
  return state.localCatalog.chat.some(m => m.baseURL === base && m.model === p.model);
}

function KeyStatus({state, item}: {state: ConfigState; item: Provider | ServiceConfig}) {
  const service = "kind" in item;
  if (item.serverDefault || serverEndpoint(state.localAI, item.baseURL)) return <span className="chip">{t("服务器默认")}</span>;
  if (service && !kindFlags.acceptsKey(item.kind)) return null;
  const saved = state.secretKeys.includes((service ? "service." : "provider.") + item.id);
  if (saved) return <span className="chip">{t("已填 Key")}</span>;
  if (sharesKey(state, item)) return <span className="chip">{t("使用共享密钥")}</span>;
  if (item.managedBy) return null;
  if (!service && catalogChat(state, item)) return <span className="chip">{t("服务器本机")}</span>;
  if (!service) return <span className="chip">{t("无 API Key")}</span>;
  return kindFlags.needsKey(item.kind) ? <span className="chip danger">{t("缺少 API Key")}</span> : null;
}

/// 密钥输入：只写不读。null 表示不修改，"" 表示清除
function SecretField({ label, saved, shared, value, onChange, hint }: { label: string; saved: boolean; shared?: boolean; value: string | null; onChange: (v: string | null) => void; hint?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <div style={{ display: "flex", gap: 8 }}>
        <input className="input" type="password" autoComplete="new-password"
          placeholder={value === "" ? t("将清除已保存的密钥") : saved ? t("已保存，留空则不修改") : shared ? t("使用共享密钥") : t("未设置")}
          value={value ?? ""} onChange={(e) => onChange(e.target.value.trim() ? e.target.value : null)} />
        {saved && <button type="button" className="btn ghost sm" style={{ height: 36 }} onClick={() => onChange(value === "" ? null : "")}>{value === "" ? t("撤销") : t("清除")}</button>}
      </div>
      {hint && <div className="hint">{hint}</div>}
    </label>
  );
}

function Text({ label, value, onChange, placeholder, mono, type = "text", hint, min, invalid, error, disabled, title }: {
  label: string; value: string | number; onChange: (v: string) => void; placeholder?: string;
  mono?: boolean; type?: string; hint?: ReactNode; min?: number; invalid?: boolean; error?: string;
  disabled?: boolean; title?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input className={`input${mono ? " mono" : ""}`} type={type} min={min} disabled={disabled} title={title} aria-invalid={invalid || undefined} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {error && <div className="error-text" role="alert">{error}</div>}
      {hint && <div className="hint">{hint}</div>}
    </label>
  );
}

/// 额外请求头里像是放了密钥：提醒改填到 Key 里（Key 加密单独保存，请求头随配置明文同步到各设备）
const headerWarning = (text: string) =>
  text.split("\n").some((l) => {
    const name = l.split(":")[0].trim().toLowerCase();
    return !!name && (name === "authorization" || name === "cookie" || /key|token|secret|password/.test(name));
  }) ? <span style={{ color: "var(--warn)" }}>{t("这里的内容会以明文同步到各设备，密钥请填在上面的 API Key 里")}</span> : undefined;

function Area({ label, value, onChange, placeholder, hint, rows, disabled, title }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; hint?: ReactNode; rows?: number; disabled?: boolean; title?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <textarea className="textarea mono" rows={rows} disabled={disabled} title={title} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {hint && <div className="hint">{hint}</div>}
    </label>
  );
}

function Switch({ label, checked, onChange, hint, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string; disabled?: boolean }) {
  return (
    <div className="field" style={{ gridTemplateColumns: "1fr auto", alignItems: "center" }}>
      <div><div style={{ fontSize: 14 }}>{label}</div>{hint && <div className="hint">{hint}</div>}</div>
      <Toggle label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  );
}

/// 编辑弹窗的外壳：保存时调用 onSave，出错显示在底部
function EditModal({ title, onClose, onSave, children, disabled }: { title: string; onClose: () => void; onSave: () => Promise<void>; children: ReactNode; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setError(null);
    try { await onSave(); onClose(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose} actions={<>
      {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={busy || disabled} onClick={save}>{busy ? t("正在保存…") : t("保存")}</button>
    </>}>
      <div className="modal-scroll">{children}</div>
    </Modal>
  );
}

/// 预设选择：点「添加」后弹出的列表
function PresetPicker<T extends { name: string }>({ title, presets, describe, disabled, onPick, onClose }: { title: string; presets: T[]; disabled?: (p:T)=>boolean; describe: (p: T) => string; onPick: (p: T) => void; onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose}>
      <div className="list modal-scroll" style={{ marginTop: 4 }}>
        {presets.map((p, i) => (
          <button key={i} className="row row-button" disabled={disabled?.(p)} onClick={() => onPick(p)}>
            <div className="row-main"><div className="row-title">{p.name}</div><div className="row-meta">{disabled?.(p) ? t("部署策略未允许此服务商") : describe(p)}</div></div>
          </button>
        ))}
      </div>
    </Modal>
  );
}

function moveOp(coll: string, ids: string[], i: number, d: number): Op | null {
  const j = i + d;
  if (j < 0 || j >= ids.length) return null;
  const next = [...ids];
  [next[i], next[j]] = [next[j], next[i]];
  return { op: "move", coll, ids: next };
}

function useAct() {
  const [error, setError] = useState<string | null>(null);
  const act = async (f: () => Promise<unknown>) => { setError(null); try { await f(); } catch (e) { setError(errorText(e)); } };
  return { error, act };
}

const secretsOf = (key: string, v: string | null): Record<string, string> | undefined => (v === null ? undefined : { [key]: v });

function PersonalConnections({state,apply,category}:{state:ConfigState;apply:Apply;category?:ServiceCategory}) {
  const {config}=state;
  const demoLocked = auth.demoReader;
  const [choice,choose]=useState("");
  const [key,setKey]=useState<string|null>(null);
  const [activate,setActivate]=useState(false);
  const [accepted,accept]=useState(false);
  const bundles = [
    {name:"Voyage AI", models:["voyage-4-large","rerank-3-lite"]},
    {name:"Jina AI", models:["jina-embeddings-v4","jina-reranker-v3"]},
    {name:"ElevenLabs", models:["scribe_v3","eleven_v4_turbo"]},
  ];
  const available = bundles.filter(b => category && servicePresets[category].some(p => b.models.includes(p.model)));
  if (!available.length) return null;
  const bundle=available.find(b=>b.name===choice);
  const indexing=bundle?.models[0].includes("embedding") || choice==="Voyage AI";
  const close=()=>{choose("");setKey(null);setActivate(false);accept(false);};
  const save=async()=>{
    if(!bundle || !key?.trim()) return;
    const owner=newID();
    const ops: Op[]=[];
    for (const [i,model] of bundle.models.entries()) {
      const id=i===0 ? owner : newID();
      const credentialOwner=i===0 ? null : owner;
      const s=Object.values(servicePresets).flat().find(x=>x.model===model)!;
      const category=kindCategory[s.kind];
      ops.push({op:"put",coll:"services",item:{...s,id,credentialOwner}});
      if (activate || !config.services.some(x=>kindCategory[x.kind]===category))
        ops.push({op:"active",category,serviceID:id});
    }
    await apply(ops,{["service."+owner]:key.trim()});
  };
  return <div className="section">
    <div className="section-head"><h2>{t("个人库快速连接")}</h2></div>
    <div className="tabs" style={{flexWrap:"wrap"}}>{available.map(b=>
      <button key={b.name} disabled={demoLocked} title={demoLocked ? t("演示组织仅供查看") : undefined} onClick={()=>choose(b.name)}>+ {b.name}</button>)}</div>
    {bundle && <EditModal title={bundle.name} onClose={close} onSave={save} disabled={!key?.trim() || !accepted}>
      <p>{bundle.models.join(" · ")}</p>
      <p className="hint">{t("两个预设共用第一项的密钥，删除第一项会停用共享密钥。已有选择默认保留，未配置的功能会启用。")}</p>
      <p className="notice">{indexing ? t("启用检索会向该服务商发送历史记忆、知识库片段和查询，可能产生重建费用。") :
        t("语音识别会发送录音，朗读会发送待朗读的文字。")}</p>
      <SecretField label="API Key" saved={false} value={key} onChange={setKey}/>
      <Switch label={t("替换已有功能选择")} checked={activate} onChange={setActivate}/>
      <Switch label={t("同意向该服务商发送所需数据并承担 API 费用")} checked={accepted} onChange={accept}/>
    </EditModal>}
  </div>;
}

// MARK: - 模型服务商

type DefaultDraft = {
  kind?:ServiceKind|"free"; format?:string; name?:string; model?:string; baseURL?:string;
  language?:string; voice?:string; dimensions?:number; realtime?:boolean;
  allowPersonal?:boolean; qwenTemplate?:boolean;
};
type DefaultRecord = {config:DefaultDraft|null; version:string; hasKey:boolean; installed?:ConfigState["localCatalog"]};

function defaultPresets(role:Role,installed:DefaultRecord["installed"]) {
  const choices:{label:string;draft:DefaultDraft}[]=[];
  const label=(name:string,model:string,local=false)=>
    (local?t("服务器本机")+" · ":"")+name+(model&&!name.includes(model)?" · "+model:"");
  if (role==="chat") {
    for (const {name,model,baseURL} of installed?.chat??[])
      choices.push({label:label(name,model,true),draft:{format:"openai",name,model,baseURL}});
    for (const {name,model,baseURL,format} of providerPresets)
      choices.push({label:label(name,model),draft:{format,name,model:model||undefined,baseURL}});
  } else {
    if (role==="search") choices.push({label:"Parallel + Exa (MCP)",draft:{kind:"free"}});
    const local=installed?.services??[];
    for (const s of [...local,...servicePresets[role]]) {
      if (!defaultKinds[role].includes(s.kind)) continue;
      const draft:DefaultDraft={kind:s.kind,name:s.name,model:s.model||undefined,baseURL:s.baseURL||undefined};
      if (role==="speech") {draft.language=s.language||undefined;draft.realtime=s.realtime??undefined;}
      if (role==="embedding") draft.dimensions=s.dimensions??undefined;
      if (role==="embedding"||role==="rerank") draft.qwenTemplate=s.qwenTemplate??undefined;
      if (role==="tts") draft.voice=s.voice||undefined;
      choices.push({label:label(s.name,s.model,local.includes(s)),draft});
    }
  }
  return choices;
}
type Probe = {ok:boolean;ms:number;parallel?:boolean;exa?:boolean;dimensions?:number};

export function DefaultEditor({role}:{role:Role}) {
  const [record,setRecord]=useState<DefaultRecord>();
  const [busy,setBusy]=useState(false);
  const load=async()=>{
    setBusy(true);
    try { setRecord(await api<DefaultRecord>("GET","/config/defaults/"+role)); }
    catch(e) { toast(errorText(e)); }
    finally { setBusy(false); }
  };
  return <>
    <button className="btn sm" disabled={busy} onClick={load}><Pencil size={14}/>{t("配置服务器默认项")}</button>
    {record && <DefaultForm role={role} record={record} close={()=>setRecord(undefined)}/>}
  </>;
}

function DefaultForm({role,record,close}:{role:Role;record:DefaultRecord;close:()=>void}) {
  const [enabled,enable]=useState(!!record.config);
  const [form,edit]=useState<DefaultDraft>(record.config ?? (role==="chat" ? {} :
    {kind:role==="search" ? "free" : defaultKinds[role][0]}));
  const [key,setKey]=useState<string|null>(null);
  const [file,setFile]=useState<File>();
  const [busy,setBusy]=useState<"save"|"test">();
  const [error,setError]=useState("");
  const [result,setResult]=useState("");
  const [dirty,setDirty]=useState(false);
  const dismiss=useDraftClose(dirty,!!busy,close);
  const touch=()=>{setDirty(true);setError("");setResult("");};
  const set=(patch:DefaultDraft)=>{touch();edit({...form,...patch});};
  const presets=defaultPresets(role,record.installed);
  const kind=role==="chat" ? undefined : form.kind??defaultKinds[role][0];
  const device=kind==="appleTTS";
  const free=kind==="free";
  const usesKey=!free && !device && kind!=="localExtract";
  const usesURL=usesKey && !["parallelSearch","parallelExtract","deepgram"].includes(kind??"");
  const model=!device && role!=="search" && role!=="extract";
  const moved=form.kind!==record.config?.kind || form.format!==record.config?.format || form.baseURL!==record.config?.baseURL;
  const invalid=(model && !form.model?.trim()) || (usesURL && (!!form.baseURL || model || kind==="searxng") && !isValidHttpUrl(form.baseURL??""));
  const label=role==="chat" ? t("模型服务商") : categories.find(c=>c.id===role)!.title;
  const act=async(action:"test"|"save")=>{
    setBusy(action);setError("");setResult("");
    try {
      const data={config:enabled ? form : null,key,version:record.version};
      const path="/config/defaults/"+role+"/"+action;
      if (action==="save") {
        await api("POST",path,data);
        useStore.setState(x=>({configVersion:x.configVersion+1}));
        toast(t("服务器默认项已保存并生效"));
        close();
        return;
      }
      let audio;
      if (role==="speech") {
        if (!file || file.size>5*1024*1024) throw Error(t("请选择不超过 5 MB 的测试录音。"));
        audio=await new Promise<string>((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(String(reader.result).split(",")[1]);
          reader.onerror=()=>reject(reader.error);
          reader.readAsDataURL(file);
        });
      }
      const r=await api<Probe>("POST",path,{...data,audio,mime:file?.type});
      const status=(ok:boolean)=>ok?t("通过"):t("失败");
      const detail=r.parallel!==undefined ? "Parallel "+status(r.parallel)+" · Exa "+status(!!r.exa)
        : status(r.ok)+(r.dimensions?" · "+t("{n} 维",{n:r.dimensions}):"");
      (r.ok?setResult:setError)(detail+" · "+r.ms+" ms");
    } catch(e) { setError(errorText(e)); }
    finally { setBusy(undefined); }
  };
  return <Modal title={t("服务器默认")+" · "+label} onClose={dismiss} actions={<>
    {enabled && !device && <button className="btn" disabled={!!busy||invalid} onClick={()=>void act("test")}>{busy==="test"?t("正在检查…"):t("测试草稿")}</button>}
    <button className="btn ghost" disabled={!!busy} onClick={dismiss}>{t("取消")}</button>
    <button className="btn primary" disabled={!!busy || (enabled&&invalid)} onClick={()=>void act("save")}>{busy==="save"?t("正在保存…"):t("保存")}</button>
  </>}>
    <div className="modal-scroll">
      <fieldset disabled={!!busy} style={{border:0,margin:0,padding:0,minWidth:0}}>
        <Switch label={t("启用服务器默认项")} checked={enabled} onChange={v=>{touch();enable(v);}}/>
        <p className="hint">{enabled?t("测试只使用当前草稿。保存后所有使用此默认项的账号立即生效。"):t("保存后移除此默认项及其密钥，用户仍可使用个人 API。")}</p>
        {enabled && <>
          <label className="field"><span>{t("服务商预设")}</span>
            <select className="select" value="" onChange={e=>{
              if (!e.target.value) return;
              const preset=presets[Number(e.target.value)];
              touch();
              edit({...preset.draft,allowPersonal:form.allowPersonal});
              setKey(null);
              setFile(undefined);
            }}>
              <option value="">{t("选择预设以填入配置")}</option>
              {presets.map((p,i)=><option key={i} value={i}>{p.label}</option>)}
            </select>
          </label>
          {role==="chat" ? <label className="field"><span>{t("接口格式")}</span>
            <select className="select" value={form.format??"openai"} onChange={e=>{set({format:e.target.value});setKey(null);}}>
              <option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>
            </select></label> :
            <label className="field"><span>{t("服务类型")}</span>
              <select className="select" value={kind} onChange={e=>{
                touch();edit({kind:e.target.value as DefaultDraft["kind"],allowPersonal:form.allowPersonal});setKey(null);setFile(undefined);
              }}>{defaultKinds[role].map(k=><option key={k} value={k}>{k==="free"?"Parallel + Exa (MCP)":kinds[k].label}</option>)}</select>
            </label>}
          {free ? <p className="hint">{t("搜索词会发送给外部服务。可在「MCP 服务器」中分别开启或关闭。")}</p> :
            <Text label={t("名称")} value={form.name??""} onChange={v=>set({name:v||undefined})}/>}
          {usesURL && <Text label="Base URL" value={form.baseURL??""} mono onChange={v=>set({baseURL:v.trim()||undefined})} placeholder="https://…"/>}
          {model && <Text label={t("模型")} value={form.model??""} mono onChange={v=>set({model:v})}/>}
          {usesKey && <SecretField label="API Key" saved={record.hasKey&&!moved} value={key} onChange={v=>{touch();setKey(v);}}
            hint={moved&&record.hasKey?t("服务地址或类型已变更，原密钥不会转用。需要密钥时请重新填写。"):undefined}/>}
          {role==="speech" && <>
            <Text label={t("语言")} value={form.language??""} onChange={v=>set({language:v||undefined})}/>
            {kind==="openaiTranscription" && <Switch label={t("实时识别")} checked={form.realtime!==false} onChange={realtime=>set({realtime})}/>}
            <label className="field"><span>{t("选择测试录音，将发送到服务器默认转写服务，限 5 MB。")}</span>
              <input type="file" accept="audio/*" onChange={e=>{setFile(e.target.files?.[0]);setResult("");setError("");}}/></label>
          </>}
          {role==="embedding" && <Text label={t("截断维度")} type="number" min={1} value={form.dimensions??""} onChange={v=>set({dimensions:v?Number(v):undefined})}/>}
          {(role==="embedding"||role==="rerank") && <Switch label={t("套用 Qwen3 检索指令模板")} checked={!!form.qwenTemplate} onChange={qwenTemplate=>set({qwenTemplate})}/>}
          {kind==="openaiTTS" && <Text label={t("声音")} value={form.voice??""} onChange={v=>set({voice:v||undefined})}/>}
          {device && <p className="hint">{t("需在 Apple 设备上使用，网页端不支持")}</p>}
          <Switch label={t("允许个人 API")} checked={form.allowPersonal!==false} onChange={allowPersonal=>set({allowPersonal})}
            hint={t("关闭后暂时隐藏个人配置，重新允许后恢复。")}/>
        </>}
      </fieldset>
    </div>
    {error && <div className="error-text" role="alert">{error}</div>}
    {result && <div role="status">{result}</div>}
  </Modal>;
}

export function TestDefault({role}: {role: string}) {
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState("");
  const [choose,setChoose] = useState(false);
  const run = async (file?: File) => {
    if (file && file.size > 5*1024*1024) { setMessage(t("请选择不超过 5 MB 的测试录音。")); return; }
    setBusy(true);
    setMessage("");
    try {
      const r = await api<{ok:boolean;ms:number;parallel?:boolean;exa?:boolean;dimensions?:number}>(
        "POST", "/config/test-default/"+role, file);
      const status = (ok:boolean) => ok ? t("通过") : t("失败");
      const detail = r.parallel !== undefined ? "Parallel "+status(r.parallel)+" · Exa "+status(!!r.exa)
        : status(r.ok) + (r.dimensions ? " · "+t("{n} 维",{n:r.dimensions}) : "");
      setMessage(detail+" · "+r.ms+" ms");
    } catch (e) { setMessage(errorText(e)); }
    finally { setBusy(false); }
  };
  return <div className="row-meta">
    <button className="btn sm" disabled={busy} onClick={()=>role==="speech" ? setChoose(!choose) : void run()}>
      {busy ? t("正在检查…") : t("测试服务器默认项")}
    </button>
    {choose && <label className="field">{t("选择测试录音，将发送到服务器默认转写服务，限 5 MB。")}
      <input type="file" accept="audio/*" disabled={busy} onChange={e=>{
        const file=e.target.files?.[0];
        if (file) { setChoose(false); void run(file); }
      }}/>
    </label>}
    <span role="status">{message}</span>
  </div>;
}

function ServerModelInfo({state, provider}: {state: ConfigState; provider: Provider}) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<string[] | null>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setModels(undefined);
    api<{models: string[]}>("GET", "/config/local-models").then(
      r => { if (current) setModels(r.models); },
      () => { if (current) setModels(null); }
    );
    return () => { current = false; };
  }, [open, refresh]);
  const ai = state.localAI;
  if (!ai) return null;
  const pinned = localChat(ai, provider);
  return <>
    <button className="icon-btn" title={t("本机模型详情")} aria-label={t("本机模型详情")} onClick={() => setOpen(true)}><Info size={16}/></button>
    {open && <Modal closeButton title={t("本机模型详情")} onClose={() => setOpen(false)}
      actions={<button className="btn sm" disabled={models === undefined} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={14}/>{t("刷新")}</button>}>
      <div className="list">
        {ai.chat.map(m => <div className="row" key={m.id}>
          <div className="row-main">
            <div className="row-title">{m.name}</div>
            {pinned === m && <div className="row-meta">{t("服务器默认")}
              {provider.model !== m.id && <span>{t("调用别名 {alias}", {alias:provider.model})}</span>}</div>}
          </div>
          <span className={models?.includes(m.id) ? "chip ok" : "chip"}>
            {models === undefined ? t("正在检查…") : models === null ? t("状态未知") : models.includes(m.id) ? t("已加载") : t("未加载")}
          </span>
        </div>)}
      </div>
      <p className="hint">{models === null ? t("无法读取本机网关，请稍后刷新。") :
        t("本机模型由部署管理员统一管理。加载状态来自服务器网关。")}</p>
    </Modal>}
  </>;
}

function CommunityModeNotice({ role, mode, serverName, blocked, savedCount, disabled, onSwitch }: {
  role: CommunityRole; mode: "server" | "off"; serverName?: string; blocked?: boolean;
  savedCount: number; disabled?: boolean; onSwitch?: CommunityModeSetter;
}) {
  const serverSummary = blocked ? t("已被组织策略停用") : serverName ?? t("服务器未配置");
  return (
    <div className="list">
      <div className="row" style={{ alignItems: "center" }}>
        <div className="row-main">
          <div className="row-title">{mode === "server" ? t("当前跟随服务器：{name}", { name: serverSummary }) : t("当前已在社区中禁用")}</div>
          <div className="hint">
            {savedCount > 0
              ? t("已保留 {n} 项独立配置，改用独立配置后可继续使用。", { n: savedCount })
              : mode === "server"
                ? t("如需为本社区单独指定服务和密钥，请改用独立配置。")
                : t("社区停用此项服务，不会使用成员的个人 API。")}
          </div>
        </div>
        {onSwitch && <button type="button" className="btn sm" disabled={disabled} onClick={() => onSwitch(role, "custom")}>{t("改用独立配置")}</button>}
      </div>
    </div>
  );
}

function ProvidersSection({ state, apply, orgId, onCommunityMode, communityBusy }: {
  state: ConfigState; apply: Apply; orgId?: string;
  onCommunityMode?: CommunityModeSetter; communityBusy?: boolean;
}) {
  const { config, secretKeys } = state;
  const [editing, setEditing] = useState<Provider | null>(null);
  const [picking, setPicking] = useState(false);
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  const community = orgId ? state.community : undefined;
  const chatMode = community?.modes.chat;
  const chatInactive = chatMode === "server" || chatMode === "off";
  const selected = config.providers.find(p => p.id === config.selectedProviderID)?.id ?? config.providers[0]?.id;
  const ai = orgId ? undefined : state.localAI;
  const ids = config.providers.map((p) => p.id);
  const hasProviderKey = (p: Provider) => p.serverDefault || serverEndpoint(ai,p.baseURL) || catalogChat(state, p) || !!p.managedBy || secretKeys.includes("provider." + p.id) || sharesKey(state, p);

  return (
    <div className="section">
      <div className="section-head">
        <h2>{t("模型服务商")}</h2>
        {chatInactive
          ? <span className="chip">{chatMode === "server" ? t("跟随服务器") : t("禁用")}</span>
          : !state.org?.restricted && !state.deployment?.locked.includes("chat") && (!orgId || state.internalAI?.length !== 0) &&
            <button className="btn sm" disabled={demoLocked} title={demoTitle} onClick={() => setPicking(true)}><Plus size={14} />{ai || state.deployment ? t("添加外部 API") : t("添加")}</button>}
      </div>
      {chatInactive ? (
        <CommunityModeNotice role="chat" mode={chatMode} serverName={community?.names.chat}
          blocked={community?.blocked.includes("chat")} savedCount={config.providers.length}
          disabled={demoLocked || communityBusy} onSwitch={onCommunityMode} />
      ) : (
        <>
          <div className="list">
            {config.providers.length === 0 && <div className="empty">{t("还没有模型服务商")}</div>}
            {config.providers.map((p, i) => {
              const blockedByManaged = i > 0 && (!!config.providers[i - 1]?.managedBy || !!config.providers[i-1].serverDefault || serverEndpoint(ai, config.providers[i-1].baseURL));
              const fixed = p.serverDefault || serverEndpoint(ai, p.baseURL);
              const missingKey = !hasProviderKey(p);
              return (
              <div className="row" key={p.id} style={{ alignItems: "center" }}>
                <button className={`radio${p.id === selected ? " on" : ""}`} aria-pressed={p.id === selected} disabled={demoLocked || state.blocked?.includes("providers."+p.id)}
                  title={demoTitle ?? (missingKey ? t("请先为该模型配置 API Key") : t("设为当前模型"))}
                  aria-label={ai || state.deployment ? t("使用 {name}", {name:p.name}) : t("设为当前模型")}
                  onClick={() => {
                    if (demoLocked) return;
                    if (missingKey) {
                      toast(t("请先为该模型配置 API Key"));
                      return;
                    }
                    void act(() => apply([{ op: "select", providerID: p.id }]));
                  }}>{p.id === selected && <Check size={12} strokeWidth={3} />}</button>
                <div className="row-main">
                  <div className="row-title">{p.name}</div>
                  <div className="row-meta">
                    {(!fixed || (p.serverDefault && !localChat(ai,p) && p.name!==p.model)) && <span className="mono">{p.model || t("未填写模型")}</span>}
                    {(ai || state.deployment) && !fixed && !p.managedBy && <span className="chip">{t("个人外部 API")}</span>}
                    {!fixed && <span className="chip">{p.format === "anthropic" ? "Anthropic" : "OpenAI"}</span>}
                    <ManagedChip by={p.managedBy} />
                    {state.blocked?.includes("providers."+p.id) && <span className="chip danger">{t("已被组织策略停用")}</span>}
                    <KeyStatus state={state} item={p} />
                  </div>
                  {p.serverDefault && state.deployment?.canTest && <TestDefault role="chat"/>}
                </div>
                {fixed && localChat(ai,p) && !p.managedBy && <ServerModelInfo state={state} provider={p}/>}
                {!fixed && !p.managedBy && <div className="row-actions">
                  <button className="icon-btn" title={demoTitle ?? (blockedByManaged ? t("不能移到组织模型上方") : t("上移"))} aria-label={t("上移")} disabled={i === 0 || blockedByManaged || demoLocked} onClick={() => act(() => apply([moveOp("providers", ids, i, -1)!]))}><ChevronUp size={15} /></button>
                  <button className="icon-btn" title={demoTitle ?? t("下移")} aria-label={t("下移")} disabled={i === ids.length - 1 || demoLocked} onClick={() => act(() => apply([moveOp("providers", ids, i, 1)!]))}><ChevronDown size={15} /></button>
                  <button className="icon-btn" title={demoTitle ?? t("编辑")} aria-label={t("编辑")} disabled={demoLocked} onClick={() => setEditing(p)}><Pencil size={15} /></button>
                  <button className="icon-btn" title={demoTitle ?? t("删除")} aria-label={t("删除")} disabled={demoLocked} onClick={async () => {
                    if (await ask(t("删除「{name}」？", { name: p.name }), { body: t("它的 API Key 也会一起删除，所有设备同步生效。"), confirm: t("删除"), danger: true }))
                      void act(() => apply([{ op: "delete", coll: "providers", id: p.id }]));
                  }}><Trash2 size={15} /></button>
                </div>}
              </div>
              );
            })}
          </div>
          {community && config.providers.length > 1 && <p className="hint">{t("勾选的一项为社区当前使用的服务，其余条目仅作备用。")}</p>}
        </>
      )}
      {error && <p className="error-text">{error}</p>}
      {!orgId && config.providers.length > 0 && <label className="field">
        <span>{t("整理记忆用的模型")}</span>
        <select className="select" disabled={demoLocked} title={demoTitle} value={config.settings.memoryProviderID ?? ""} onChange={e => {
          const memoryProviderID = e.target.value || null;
          void act(() => apply([{ op: "settings", patch: { memoryProviderID } }]));
        }}>
          <option value="">{t("跟随当前模型")}</option>
          {config.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      {picking && <PresetPicker title={t("添加模型服务商")} presets={chatChoices(state)}
        disabled={p=>!!state.internalAI && !state.internalAI.includes(p.baseURL)}
        describe={p=>state.internalAI || state.localCatalog?.chat.some(m=>m.baseURL===p.baseURL)
          ? [p.format,p.model].filter(Boolean).join(" · ")
          : p.baseURL==="https://" ? t("填写自己的地址") : [p.baseURL,p.model].filter(Boolean).join(" · ")}
        onClose={() => setPicking(false)} onPick={(p) => { setPicking(false); setEditing({ ...p, id: "" }); }} />}
      {editing && <ProviderModal provider={editing} orgId={orgId} rev={state.rev} hasKey={secretKeys.includes(`provider.${editing.id}`)} configState={state} onClose={() => setEditing(null)}
        onSave={async (p, key) => {
          const id = p.id || newID();
          const ops: Op[] = [{ op: "put", coll: "providers", item: { ...p, id } }];
          if (!config.providers.length) ops.push({ op: "select", providerID: id });
          await apply(ops, secretsOf(`provider.${id}`, key));
        }} />}
      {node}
    </div>
  );
}

function ModelCatalog({ provider, orgId, rev, choose }: {
  provider: Provider; orgId?: string; rev: number; choose: (model: string) => void;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const load = async () => {
    fail("");
    setBusy(true);
    try {
      const path = (orgId ? "/o/" + encodeURIComponent(orgId) : "") + "/config/models";
      const result = await api<{ models: string[] }>("POST", path, {
        id: provider.id, baseURL: provider.baseURL, baseRev: rev,
      });
      setModels(result.models);
    } catch (e) {
      setModels([]);
      fail(errorText(e));
    } finally { setBusy(false); }
  };
  return <div className="field">
    <button className="btn sm" type="button" disabled={busy} onClick={load}>
      {busy ? t("正在加载…") : t("从服务器获取模型列表")}
    </button>
    {error && <span className="error-text" role="alert">{error}</span>}
    {!!models.length && <select className="select" aria-label={t("选择模型")}
      value={models.includes(provider.model) ? provider.model : ""} onChange={(e) => choose(e.target.value)}>
      <option disabled value="">{t("选择模型")}</option>
      {models.map((model) => <option key={model} value={model}>{model}</option>)}
    </select>}
  </div>;
}

function ProviderModal({ provider, hasKey, configState, onClose, onSave, orgId, rev }: { orgId?: string; rev: number; provider: Provider; hasKey: boolean; configState: ConfigState; onClose: () => void; onSave: (p: Provider, key: string | null) => Promise<void> }) {
  const [p, setP] = useState(provider);
  const [key, setKey] = useState<string | null>(null);
  const set = <K extends keyof Provider>(k: K, v: Provider[K]) => setP((x) => ({ ...x, [k]: v }));
  const anthropic = p.format === "anthropic";
  const addressChanged = provider.baseURL.trim().replace(/\/+$/, "") !== p.baseURL.trim().replace(/\/+$/, "");
  const saved = !!provider.id && key == null && provider.baseURL === p.baseURL &&
    provider.format === p.format && provider.extraHeaders === p.extraHeaders &&
    provider.authStyle === p.authStyle && provider.anthropicVersion === p.anthropicVersion;
  const reserved = serverEndpoint(configState.localAI, p.baseURL);
  const baseURLValid = !reserved && isValidHttpUrl(p.baseURL);
  const modelValid = p.model.trim().length > 0;
  return (
    <EditModal title={provider.id ? t("编辑服务商") : t("添加服务商")} onClose={onClose} onSave={() => onSave(p, key)} disabled={!p.name.trim() || !baseURLValid || !modelValid || (p.contextWindow != null && (!Number.isSafeInteger(p.contextWindow) || p.contextWindow <= 0))}>
      {(configState.localAI || configState.deployment) && <p className="hint">{t("选用个人 API 后，对话内容和相关上下文会发送给该服务商。密钥只保存在你的账号下。")}</p>}
      <Text label={t("名称")} value={p.name} onChange={(v) => set("name", v)} />
      <div className="field"><span>{t("接口格式")}</span>
        <div className="segmented" style={{ justifySelf: "start" }}>
          <button className={!anthropic ? "on" : ""} onClick={() => set("format", "openai")}>{t("OpenAI（Chat Completions）")}</button>
          <button className={anthropic ? "on" : ""} onClick={() => set("format", "anthropic")}>{t("Anthropic（Messages）")}</button>
        </div>
      </div>
      <Text label="Base URL" mono value={p.baseURL} onChange={(v) => set("baseURL", v)} placeholder="https://api.example.com/v1"
        invalid={!baseURLValid} error={reserved ? t("该地址由服务器管理，请填写外部 API 地址。") : !baseURLValid ? t("请输入有效的 http:// 或 https:// 地址") : undefined}
        hint={t("也可以直接填完整的 …/chat/completions 或 …/messages 地址")} />
      <Text label={t("模型")} mono value={p.model} onChange={(v) => set("model", v)}
        invalid={!modelValid} error={!modelValid ? t("请填写模型名称") : undefined} />
      {saved && <ModelCatalog key={rev} provider={p} orgId={orgId} rev={rev} choose={(id) => set("model", id)} />}
      {addressChanged && hasKey && key == null && <p className="notice">{t("更改地址会清除旧密钥。如需继续使用，请重新填写。")}</p>}
      <SecretField label="API Key" saved={hasKey} shared={sharesKey(configState, p)} value={key} onChange={setKey} hint={t("密钥加密保存在服务端，任何设备都读不回明文。")} />
      <Text label={t("模型总窗口（tokens）")} type="number" value={p.contextWindow ?? ""}
        onChange={(v) => set("contextWindow", v === "" ? null : Number(v))}
        hint={t("包含输入与输出。填写后按 UTF-8 字节保守估算文本，图片及 PDF 单独估算。留空使用兼容估算。")} />
      <Text label={t("最大输出 tokens")} type="number" value={p.maxTokens} onChange={(v) => set("maxTokens", Number(v) || 0)} hint={t("填 0 表示不发送 max_tokens，由模型服务决定（Anthropic 格式按 16000）")} />
      <Switch label={t("流式输出")} checked={p.stream} onChange={(v) => set("stream", v)} />
      <Switch label={t("支持图片输入")} checked={p.visionInput ?? true} onChange={(v) => set("visionInput", v)} hint={t("关闭后图片附件只发送文字说明")} />
      <label className="field"><span>{t("思考强度（effort）")}</span>
        <select className="select" value={p.effort} onChange={(e) => set("effort", e.target.value)}>
          <option value="">{t("默认（自动探测）")}</option>
          <option value="auto">{t("按问题自动")}</option>
          {["low", "medium", "high", "xhigh", "max"].map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
        <span className="hint">{t("按问题自动：简单的问题少想、复杂的任务多想（low / medium / high），回答更快。推理模型不指定时通常按 high 思考。OpenAI 格式发送 reasoning_effort，Anthropic 格式发送 output_config.effort；不支持的服务可能报 400，改回默认即可。")}</span>
      </label>
      <Area label={t("额外请求头")} rows={2} value={p.extraHeaders} onChange={(v) => set("extraHeaders", v)} placeholder={t("每行一个 Header-Name: value")} hint={headerWarning(p.extraHeaders)} />
      {anthropic && <>
        <Text label="anthropic-version" mono value={p.anthropicVersion} onChange={(v) => set("anthropicVersion", v)} />
        <div className="field"><span>{t("认证方式")}</span>
          <div className="segmented" style={{ justifySelf: "start" }}>
            <button className={p.authStyle === "xApiKey" ? "on" : ""} onClick={() => set("authStyle", "xApiKey")}>x-api-key</button>
            <button className={p.authStyle === "bearer" ? "on" : ""} onClick={() => set("authStyle", "bearer")}>Authorization: Bearer</button>
          </div>
        </div>
        <Switch label={t("显示思考摘要（adaptive thinking）")} checked={p.thinkingSummary} onChange={(v) => set("thinkingSummary", v)} />
        <Switch label={t("拒答时自动回退模型（仅官方 API）")} checked={p.refusalFallback} onChange={(v) => set("refusalFallback", v)} />
        <Switch label={t("服务端网页搜索 web_search")} checked={p.serverWebSearch} onChange={(v) => set("serverWebSearch", v)} />
        <Switch label={t("提示缓存（中转或网关支持 cache_control 时开启）")} checked={!!p.promptCache} onChange={(v) => set("promptCache", v)} />
        <p className="hint">{t("第三方 Anthropic 兼容服务或旧模型可能不支持思考摘要、web_search 等参数，若报 400 错误请关闭。")}</p>
      </>}
    </EditModal>
  );
}

// MARK: - 外部服务

function chatChoices(state:ConfigState) {
  const local=state.localCatalog?.chat.map(item=>({
    ...providerPresets.find(p=>p.format==="openai" && p.baseURL==="https://")!,
    ...item, name:t("服务器本机")+" · "+item.name, maxTokens:0,
  })) ?? [];
  const presets=state.internalAI ? [
    ...state.internalAI.flatMap((baseURL,i)=>providerPresets.filter(p=>p.baseURL==="https://")
      .map(p=>({...p,baseURL,name:t("内部接口 {n}",{n:i+1})+" · "+p.name}))),
    ...providerPresets.filter(p=>p.baseURL!=="https://")
  ] : providerPresets;
  return [...local,...presets];
}

function serviceChoices(cat:ServiceCategory,state:ConfigState) {
  const local=state.localCatalog?.services.filter(s=>kindCategory[s.kind]===cat)
    .map(s=>({...s,name:t("服务器本机")+" · "+s.name,extraHeaders:""})) ?? [];
  const presets=servicePresets[cat];
  const urls=state.internalAI;
  if (!urls || !["speech","embedding","rerank"].includes(cat)) return [...local,...presets];
  const kind=cat==="speech"?"openaiTranscription":cat==="embedding"?"openaiEmbedding":"rerankAPI";
  const custom=urls.map((baseURL,i)=>({
    name:t("内部接口 {n}",{n:i+1})+" · "+kinds[kind].label,baseURL,kind,
    model:"",language:"",extraHeaders:"",
  } as Omit<ServiceConfig,"id">));
  return [...local,...custom,...presets.filter(p=>p.baseURL!=="https://")];
}

function ServicesSection({ state, apply, organization, initialCategory, category, onCategoryChange, onCommunityMode, communityBusy }: {
  initialCategory?: ServiceCategory; category?: ServiceCategory; onCategoryChange?: (c: ServiceCategory) => void;
  state: ConfigState; apply: Apply; organization?: boolean;
  onCommunityMode?: CommunityModeSetter; communityBusy?: boolean;
}) {
  const { config, secretKeys } = state;
  const [localCat, setLocalCat] = useState<ServiceCategory>(initialCategory ?? "search");
  const cat = category ?? localCat;
  const setCat = (next: ServiceCategory) => { setLocalCat(next); onCategoryChange?.(next); };
  const [editing, setEditing] = useState<ServiceConfig | null>(null);
  const [picking, setPicking] = useState(false);
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  const community = organization ? state.community : undefined;
  const communityRole = community && cat in community.modes ? cat as CommunityRole : undefined;
  const communityMode = communityRole ? community?.modes[communityRole] : undefined;
  const communityInactive = communityMode === "server" || communityMode === "off";
  const list = config.services.filter((s) => kindCategory[s.kind as ServiceKind] === cat);
  const free = cat==="search" && state.deployment?.freeSearch;
  const locked = state.deployment?.locked.includes(cat);
  const hasAutoPair = !free && cat === "search" && !list.some(s => s.serverDefault)
    && list.some(s => s.kind === "parallelSearch") && list.some(s => s.kind === "exa");
  const active = list.find(s => s.id === config.activeServiceIDs[cat])?.id ??
    (!hasAutoPair && (!free || !usesDefaultSearch(config)) ? list[0]?.id : undefined);
  const searchDefaults = cat === "search" && usesDefaultSearch(config)
    ? config.mcpServers.filter(s => isDefaultSearchMCP(s) && s.enabled)
    : [];

  return (
    <div className="section">
      <div className="section-head">
        <h2>{t("外部服务")}</h2>
        {communityInactive
          ? <span className="chip">{communityMode === "server" ? t("跟随服务器") : t("禁用")}</span>
          : !state.org?.restricted && !locked && !(organization && ((cat === "tts" && !state.managedPersonal) || (state.internalAI?.length === 0 && ["embedding","rerank"].includes(cat)))) &&
            <button className="btn sm" disabled={demoLocked} title={demoTitle} onClick={() => setPicking(true)}><Plus size={14} />{t("添加")}</button>}
      </div>
      <div className="tabs" role="tablist" aria-label={t("外部服务")} style={{ flexWrap: "wrap", rowGap: 0 }}>
        {categories.filter(c => {
          // 音视频通话在组织设置里单独一块（CallServiceSection）
          if (c.id === "rtc") return false;
          return !organization || state.managedPersonal || c.id !== "tts" || config.services.some(s => kindCategory[s.kind] === "tts");
        }).map((c) => <button key={c.id} role="tab" aria-selected={cat === c.id} className={cat === c.id ? "on" : ""} onClick={() => setCat(c.id)}>{c.title}</button>)}
      </div>
      {organization && state.managedPersonal && cat === "tts" && <p className="hint">{t("组织提供的朗读服务仅供成员在个人库使用。")}</p>}
      {communityInactive && communityRole ? (
        <CommunityModeNotice role={communityRole} mode={communityMode} serverName={community?.names[communityRole]}
          blocked={community?.blocked.includes(communityRole)} savedCount={list.length}
          disabled={demoLocked || communityBusy} onSwitch={onCommunityMode} />
      ) : (
        <>
          <div className="list">
            {free && <div className="row">
              <button className={`radio${!active ? " on" : ""}`} disabled={demoLocked} aria-pressed={!active}
                aria-label={t("使用服务器默认搜索")} onClick={()=>act(()=>apply([{op:"active",category:"search",serviceID:DEFAULT_SEARCH_MCP[0].id}]))}>
                {!active && <Check size={12} strokeWidth={3}/>}
              </button>
              <div className="row-main">
                <div className="row-title">Parallel + Exa</div>
                <div className="row-meta"><span className="chip">{t("服务器默认")}</span>
                  {!config.mcpServers.some(s=>isDefaultSearchMCP(s) && s.enabled) && <span>{t("已关闭")}</span>}
                </div>
                <div className="hint">{t("搜索词会发送给外部服务。可在「MCP 服务器」中分别开启或关闭。")}</div>
                {state.deployment?.canTest && <TestDefault role="search"/>}
              </div>
            </div>}
            {hasAutoPair && <div className="row">
              <button className={`radio${!active ? " on" : ""}`} disabled={demoLocked} title={demoTitle} aria-label={t("恢复自动选择")}
                onClick={() => act(() => apply([{ op: "active", category: cat, serviceID: null }]))}>
                {!active && <Check size={12} strokeWidth={3} />}
              </button>
              <span>{t("自动选择（Parallel 优先于 Exa）")}</span>
            </div>}
            {!free && list.length === 0 && (searchDefaults.length ? (
              <div className="row">
                <div className="row-main">
                  <div className="row-title">{searchDefaults.map(s => s.name).join(" · ")}</div>
                  <div className="hint">{t("可在「MCP 服务器」中管理免费搜索。搜索词会发送给外部服务（{hosts}）。", { hosts: searchDefaults.map((s) => { try { return new URL(s.url).hostname; } catch { return s.url; } }).join("、") })}</div>
                </div>
              </div>
            ) : <div className="empty">{t("这一类还没有配置")}</div>)}
            {list.map((s) => (
              <div className="row" key={s.id} style={{ alignItems: "center" }}>
                <button className={`radio${s.id === active ? " on" : ""}`} disabled={demoLocked || state.blocked?.includes("services."+s.id)} title={demoTitle ?? (s.id === active && hasAutoPair ? t("恢复自动选择") : t("设为当前使用"))} aria-label={t("设为当前使用")}
                  onClick={async () => {
                    if (demoLocked) return;
                    if (!hasAutoPair && s.id === active) return;
                    if (!organization && (cat === "embedding" || cat === "rerank") &&
                      !await ask(t("启用检索会向该服务商发送历史记忆、知识库片段和查询，可能产生重建费用。"))) return;
                    await act(() => apply([{ op: "active", category: cat, serviceID: s.id === active ? null : s.id }]));
                  }}>{s.id === active && <Check size={12} strokeWidth={3} />}</button>
                <div className="row-main">
                  <div className="row-title">{s.name}</div>
                  <div className="row-meta">
                    <span>{kinds[s.kind as ServiceKind]?.label ?? s.kind}</span>
                    {(s.kind === "appleMaps" || s.kind==="appleTTS") && <span>{t("需在 Apple 设备上使用，网页端不支持")}</span>}
                    {s.model && <span className="mono">{s.model}</span>}
                    {s.serverDefault && (serverEndpoint(state.localAI,s.baseURL) || isLoopbackService(s.baseURL)) && <span className="chip">{t("服务器本机")}</span>}
                    {(state.localAI || state.deployment) && !s.serverDefault && !s.managedBy && !serverEndpoint(state.localAI, s.baseURL) &&
                      !["localExtract","appleSpeech","appleTTS","appleMaps"].includes(s.kind) && <span className="chip">{t("个人外部 API")}</span>}
                    <ManagedChip by={s.managedBy} />
                    {state.blocked?.includes("services."+s.id) && <span className="chip danger">{t("已被组织策略停用")}</span>}
                    <KeyStatus state={state} item={s} />
                  </div>
                  {s.serverDefault && s.kind!=="appleTTS" && state.deployment?.canTest && <TestDefault role={cat}/>}
                </div>
                {!s.managedBy && !s.serverDefault && !serverEndpoint(state.localAI,s.baseURL) && <div className="row-actions">
                  <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(s)}><Pencil size={15} /></button>
                  <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? t("删除")} aria-label={t("删除")} onClick={async () => {
                    if (await ask(t("删除「{name}」？", { name: s.name }), { confirm: t("删除"), danger: true })) void act(() => apply([{ op: "delete", coll: "services", id: s.id }]));
                  }}><Trash2 size={15} /></button>
                </div>}
              </div>
            ))}
          </div>
          {community && list.length > 1 && <p className="hint">{t("勾选的一项为社区当前使用的服务，其余条目仅作备用。")}</p>}
        </>
      )}
      {error && <p className="error-text">{error}</p>}
      {!organization && !locked && !state.org?.restricted &&
        <PersonalConnections key={cat} state={state} apply={apply} category={cat} />}
      {picking && <PresetPicker title={t("添加{category}服务", { category: categories.find((c) => c.id === cat)!.title })} presets={serviceChoices(cat,state)}
        disabled={p=>!!state.internalAI && ["speech","embedding","rerank"].includes(cat) &&
          p.kind!=="appleSpeech" && !state.internalAI.includes(p.kind==="deepgram" ? "https://api.deepgram.com/v1" : p.baseURL)}
        describe={p=>[kinds[p.kind].label,p.model!==p.name && p.model].filter(Boolean).join(" · ")}
        onClose={() => setPicking(false)} onPick={(p) => { setPicking(false); setEditing({ ...p, id: "" }); }} />}
      {editing && <ServiceModal rev={state.rev} organization={organization} service={editing} hasKey={secretKeys.includes(`service.${editing.id}`)} configState={state} onClose={() => setEditing(null)}
        onSave={async (s, key) => {
          const id = s.id || newID();
          const ops: Op[] = [{ op: "put", coll: "services", item: { ...s, id } }];
          // 这一类还没有在用的服务时，新加的直接启用
          const c = kindCategory[s.kind as ServiceKind];
          if (c !== "search" && !config.activeServiceIDs[c] && !config.services.some(x=>kindCategory[x.kind]===c)) ops.push({ op: "active", category: c, serviceID: id });
          await apply(ops, secretsOf(`service.${id}`, key));
        }} />}
      {node}
    </div>
  );
}

function TestService({service, rev}: {service: ServiceConfig; rev: number}) {
  const [input,setInput] = useState("");
  const [result,setResult] = useState("");
  const [busy,setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    try {
      const data = await api<{text:string}>("POST","/config/service-test",{id:service.id,baseRev:rev,input:input.trim()});
      setResult(data.text);
    } catch (e) { setResult(errorText(e)); }
    finally { setBusy(false); }
  };
  return <>
    <Text label={kindCategory[service.kind] === "maps" ? t("输入地址或地名") : t("输入要提取的网址")} value={input} onChange={setInput}/>
    <button type="button" className="btn sm" onClick={test} disabled={busy || !input.trim()}>{t("测试已保存的服务")}</button>
    {result && <p className="hint">{result}</p>}
  </>;
}

function ServiceModal({ rev, organization, service, hasKey, configState, onClose, onSave }: { rev: number; organization?: boolean; service: ServiceConfig; hasKey: boolean; configState: ConfigState; onClose: () => void; onSave: (s: ServiceConfig, key: string | null) => Promise<void> }) {
  const [s, setS] = useState(service);
  const [key, setKey] = useState<string | null>(null);
  const set = <K extends keyof ServiceConfig>(k: K, v: ServiceConfig[K]) => setS((x) => ({ ...x, [k]: v }));
  const k = s.kind as ServiceKind;
  const cat = kindCategory[k];
  const [confirmed,confirm]=useState(false);
  const retrieval = !organization && (cat === "embedding" || cat === "rerank") &&
    (!service.id || key !== null || s.model !== service.model || s.dimensions !== service.dimensions ||
      s.baseURL !== service.baseURL || s.extraHeaders !== service.extraHeaders || s.qwenTemplate !== service.qwenTemplate);
  useEffect(() => confirm(false), [s.model, s.dimensions, s.baseURL, s.extraHeaders, s.qwenTemplate, key]);
  const reserved = serverEndpoint(configState.localAI, s.baseURL);
  const baseURLValid = !reserved && (!kindFlags.usesBaseURL(k) || !s.baseURL.trim() || isValidHttpUrl(s.baseURL));
  return (
    <EditModal title={service.id ? t("编辑服务") : t("添加服务")} onClose={onClose} onSave={() => onSave(s, key)} disabled={!s.name.trim() || !baseURLValid || (retrieval && !confirmed)}>
      {!organization && service.id && (cat === "extract" || (cat === "maps" && k !== "appleMaps")) &&
        <TestService service={service} rev={rev}/>}
      {retrieval && <Switch label={t("启用检索会向该服务商发送历史记忆、知识库片段和查询，可能产生重建费用。")} checked={confirmed} onChange={confirm}/>}
      <p className="hint" style={{ marginTop: 0 }}>{kinds[k]?.hint}</p>
      <Text label={t("名称")} value={s.name} onChange={(v) => set("name", v)} />
      {kindFlags.usesBaseURL(k) && <Text label="Base URL" mono value={s.baseURL} onChange={(v) => set("baseURL", v)}
        invalid={!baseURLValid} error={reserved ? t("该地址由服务器管理，请填写外部 API 地址。") : !baseURLValid ? t("请输入有效的 http:// 或 https:// 地址") : undefined} />}
      {kindFlags.usesModel(k) && <Text label={t("模型")} mono value={s.model} onChange={(v) => set("model", v)} />}
      {kindFlags.usesVoice(k) && <Text label={t("声音")} mono value={s.voice ?? ""} onChange={(v) => set("voice", v)} placeholder="alloy" />}
      {kindFlags.usesLanguage(k) && <Text label={t("语言")} mono value={s.language} onChange={(v) => set("language", v)} placeholder={t("留空自动")} />}
      {kindFlags.acceptsKey(k) && <SecretField label={kindFlags.needsKey(k) ? "API Key" : t("API Key（可选）")} saved={hasKey} shared={sharesKey(configState, s)} value={key} onChange={setKey} />}
      {cat === "embedding" && <Text label={t("截断维度")} type="number" value={s.dimensions ?? ""} onChange={(v) => set("dimensions", Number(v) || null)} placeholder={t("不截断")} hint={t("Qwen3-Embedding 支持 MRL 截断，例如 1024")} />}
      {k === "openaiTranscription" && <Switch label={t("实时识别")} checked={s.realtime !== false} onChange={(v) => set("realtime", v)}
        hint={t("听写时边说边出灰字，需要识别服务有实时接口（例如 vLLM 部署的 Qwen3-ASR）。关掉后灰字改用整段识别的回显")} />}
      {k === "openaiTranscription" && s.realtime !== false && (
        <label className="field">
          <span>{t("灰字间隔")}</span>
          <select className="select" value={s.realtimeChunkSec ?? 2} onChange={(e) => set("realtimeChunkSec", Number(e.target.value))}>
            {[2, 3, 4, 5].map((n) => <option key={n} value={n}>{t("{n} 秒", { n })}</option>)}
          </select>
          <div className="hint">{t("实时识别每隔几秒出一段灰字。越短出字越快，但错字、漏字会多一些")}</div>
        </label>
      )}
      {(cat === "embedding" || cat === "rerank") && <Switch label={t("套用 Qwen3 检索指令模板")} checked={!!s.qwenTemplate} onChange={(v) => set("qwenTemplate", v)} />}
      {kindFlags.usesBaseURL(k) && <Area label={t("额外请求头")} rows={2} value={s.extraHeaders} onChange={(v) => set("extraHeaders", v)} placeholder={t("每行一个 Header-Name: value")} hint={headerWarning(s.extraHeaders)} />}
    </EditModal>
  );
}

// MARK: - 自定义工具

const emptyTool = (): CustomToolDef => ({ id: "", name: "", description: "", method: "GET", urlTemplate: "https://", headers: "", bodyTemplate: "", params: [], requiresApproval: false, enabled: true });

function ToolsSection({ state, apply }: { state: ConfigState; apply: Apply }) {
  const { config, secretKeys } = state;
  const [editing, setEditing] = useState<CustomToolDef | null>(null);
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  return (
    <div className="section">
      <div className="section-head"><h2>{t("自定义工具")}</h2>{!state.org?.restricted && <button className="btn sm" disabled={demoLocked} title={demoTitle} onClick={() => setEditing(emptyTool())}><Plus size={14} />{t("添加")}</button>}</div>
      <div className="list">
        {config.customTools.length === 0 && <div className="empty">{t("把任意 HTTP API 包装成助理可调用的工具")}</div>}
        {config.customTools.map((tl) => (
          <div className="row" key={tl.id} style={{ alignItems: "center" }}>
            <div className="row-main">
              <div className="row-title mono" style={{ color: tl.enabled ? undefined : "var(--ink-3)" }}>{tl.name}</div>
              <div className="row-meta"><span className="chip">{tl.method}</span><span>{tl.description || t("无描述")}</span>{secretKeys.includes(`tool.${tl.id}`) && <span className="chip">{t("已填 Key")}</span>}{tl.requiresApproval && <span className="chip">{t("需确认")}</span>}<ManagedChip by={tl.managedBy} /></div>
            </div>
            {!tl.managedBy && <div className="row-actions" style={{ alignItems: "center" }}>
              <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(tl)}><Pencil size={15} /></button>
              <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? t("删除")} aria-label={t("删除")} onClick={async () => {
                if (await ask(t("删除工具「{name}」？", { name: tl.name }), { confirm: t("删除"), danger: true })) void act(() => apply([{ op: "delete", coll: "customTools", id: tl.id }]));
              }}><Trash2 size={15} /></button>
            </div>}
            <Toggle checked={tl.enabled} disabled={!!tl.managedBy || demoLocked} onChange={(v) => act(() => apply([{ op: "put", coll: "customTools", item: { ...tl, enabled: v } }]))} />
          </div>
        ))}
      </div>
      {error && <p className="error-text">{error}</p>}
      {editing && <ToolModal tool={editing} hasKey={secretKeys.includes(`tool.${editing.id}`)} onClose={() => setEditing(null)}
        onSave={async (tl, key) => {
          const id = tl.id || newID();
          await apply([{ op: "put", coll: "customTools", item: { ...tl, id } }], secretsOf(`tool.${id}`, key));
        }} />}
      {node}
    </div>
  );
}

function ToolModal({ tool, hasKey, onClose, onSave }: { tool: CustomToolDef; hasKey: boolean; onClose: () => void; onSave: (tool: CustomToolDef, key: string | null) => Promise<void> }) {
  const [tl, setT] = useState(tool);
  const [key, setKey] = useState<string | null>(null);
  const set = <K extends keyof CustomToolDef>(k: K, v: CustomToolDef[K]) => setT((x) => ({ ...x, [k]: v }));
  const setParam = (i: number, patch: Partial<CustomToolParam>) => set("params", tl.params.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const validName = /^[a-zA-Z0-9_-]{1,64}$/.test(tl.name);
  const urlValid = isValidHttpUrl(tl.urlTemplate, true);
  return (
    <EditModal title={tool.id ? t("编辑工具") : t("添加工具")} onClose={onClose} onSave={() => onSave(tl, key)} disabled={!validName || !urlValid}>
      <Text label={t("工具名")} mono value={tl.name} onChange={(v) => set("name", v)} placeholder="get_weather" hint={t("字母、数字、下划线，模型按这个名字调用")} />
      <Area label={t("描述（告诉模型什么时候用它）")} rows={2} value={tl.description} onChange={(v) => set("description", v)} />
      <div className="cfg-tool-url">
        <label className="field"><span>{t("方法")}</span>
          <select className="select" value={tl.method} onChange={(e) => set("method", e.target.value)}>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => <option key={m}>{m}</option>)}
          </select>
        </label>
        <Text label={t("URL 模板")} mono value={tl.urlTemplate} onChange={(v) => set("urlTemplate", v)} placeholder="https://api.example.com/weather?city={{city}}"
          invalid={!urlValid} error={!urlValid ? t("请输入有效的 http:// 或 https:// 地址") : undefined} />
      </div>
      <Area label={t("请求头")} rows={2} value={tl.headers} onChange={(v) => set("headers", v)} placeholder={"Authorization: Bearer {{SECRET}}"} />
      {tl.method !== "GET" && <Area label={t("请求体模板")} rows={3} value={tl.bodyTemplate} onChange={(v) => set("bodyTemplate", v)} placeholder={'{"q": "{{query}}"}'} />}
      <SecretField label={t("密钥（可选）")} saved={hasKey} value={key} onChange={setKey} hint={t("在 URL、请求头或请求体中用 {{SECRET}} 引用")} />
      <div className="field"><span>{t("参数（用 {ref} 引用）", { ref: "{{" + t("参数名") + "}}" })}</span>
        {tl.params.map((p, i) => (
          <div key={p.id} className="cfg-param-row">
            <input className="input mono" placeholder={t("名称")} value={p.name} onChange={(e) => setParam(i, { name: e.target.value })} />
            <select className="select" value={p.type} onChange={(e) => setParam(i, { type: e.target.value })}>
              {["string", "number", "integer", "boolean"].map((x) => <option key={x}>{x}</option>)}
            </select>
            <input className="input" placeholder={t("说明")} value={p.description} onChange={(e) => setParam(i, { description: e.target.value })} />
            <label className="hint" style={{ display: "flex", gap: 4, alignItems: "center", whiteSpace: "nowrap" }}>
              <input type="checkbox" checked={p.required} onChange={(e) => setParam(i, { required: e.target.checked })} />{t("必填")}
            </label>
            <button className="icon-btn" title={t("移除")} aria-label={t("移除")} onClick={() => set("params", tl.params.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
          </div>
        ))}
        <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => set("params", [...tl.params, { id: newID(), name: "", type: "string", description: "", required: true }])}><Plus size={13} />{t("添加参数")}</button>
      </div>
      <Switch label={t("调用前需要确认")} checked={tl.requiresApproval} onChange={(v) => set("requiresApproval", v)} />
    </EditModal>
  );
}

// MARK: - MCP

const emptyMCP = (): MCPServer => ({ id: "", name: "", url: "https://", headers: "", enabled: true, requiresApproval: false });

function MCPSection({ state, apply }: { state: ConfigState; apply: Apply }) {
  const { config, secretKeys } = state;
  const [editing, setEditing] = useState<MCPServer | null>(null);
  const { ask, node } = useConfirm();
  const { error, act } = useAct();
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  return (
    <div className="section">
      <div className="section-head"><h2>{t("MCP 服务器")}</h2>{!state.org?.restricted && <button className="btn sm" disabled={demoLocked} title={demoTitle} onClick={() => setEditing(emptyMCP())}><Plus size={14} />{t("添加")}</button>}</div>
      <div className="list">
        {config.mcpServers.length === 0 && <div className="empty">{t("连接远程 MCP 服务器（Streamable HTTP）")}</div>}
        {config.mcpServers.map((s) => {
          // 预置的免费搜索（Exa / Parallel）：不能删除，只能填 Key、开关
          const preset = isDefaultSearchMCP(s);
          const saved = secretKeys.includes(`mcp.${s.id}`);
          const editLabel = preset && !saved ? t("填写 Key") : t("编辑");
          return (
          <div className="row" key={s.id} style={{ alignItems: "center" }}>
            <div className="row-main">
              <div className="row-title" style={{ color: s.enabled ? undefined : "var(--ink-3)" }}>{preset ? t(s.name) : s.name}</div>
              <div className="row-meta"><span className="mono">{s.url}</span>{s.requiresApproval && <span className="chip">{t("需确认")}</span>}{preset && <span className="chip">{t("默认搜索")}</span>}<ManagedChip by={s.managedBy} /></div>
              {saved ? <div className="hint">{t("已填 Key")}</div> : preset && !s.managedBy && <div className="hint">{t("可选填 Key 提高额度")}</div>}
            </div>
            {!s.managedBy && <div className="row-actions">
              <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? editLabel} aria-label={editLabel} onClick={() => setEditing(s)}><Pencil size={15} /></button>
              {!preset && <button className="icon-btn" disabled={demoLocked} title={demoTitle ?? t("删除")} aria-label={t("删除")} onClick={async () => {
                if (await ask(t("删除「{name}」？", { name: s.name }), { confirm: t("删除"), danger: true })) void act(() => apply([{ op: "delete", coll: "mcpServers", id: s.id }]));
              }}><Trash2 size={15} /></button>}
            </div>}
            <Toggle checked={s.enabled} disabled={!!s.managedBy || demoLocked} onChange={(v) => act(() => apply([{ op: "put", coll: "mcpServers", item: { ...s, enabled: v } }]))} />
          </div>
          );
        })}
      </div>
      {error && <p className="error-text">{error}</p>}
      {editing && <MCPModal server={editing} hasKey={secretKeys.includes(`mcp.${editing.id}`)} onClose={() => setEditing(null)}
        onSave={async (s, key) => {
          // 先试连（列一次工具）：连不上说明原因，用户确认后才保存，不再悄悄存下一个用不了的服务器
          if (!isDefaultSearchMCP(s)) {
            const problem = await api<{ ok: true; tools: number }>("POST", "/config/mcp-test", { id: s.id || undefined, url: s.url, headers: s.headers, key })
              .then(() => null, (e) => errorText(e));
            if (problem && !(await ask(t("连不上「{name}」", { name: s.name }), { body: <><p style={{ wordBreak: "break-word" }}>{problem}</p><p>{t("保存后助理用不了它的工具，直到它能连上。")}</p></>, confirm: t("仍然保存") })))
              throw new Error(t("没有保存：连不上这个 MCP 服务器"));
          }
          const id = s.id || newID();
          await apply([{ op: "put", coll: "mcpServers", item: { ...s, id } }], secretsOf(`mcp.${id}`, key));
        }} />}
      {node}
    </div>
  );
}

function MCPModal({ server, hasKey, onClose, onSave }: { server: MCPServer; hasKey: boolean; onClose: () => void; onSave: (s: MCPServer, key: string | null) => Promise<void> }) {
  const [s, setS] = useState(server);
  const [key, setKey] = useState<string | null>(null);
  const set = <K extends keyof MCPServer>(k: K, v: MCPServer[K]) => setS((x) => ({ ...x, [k]: v }));
  if (isDefaultSearchMCP(server)) {
    // 预置的免费搜索：名称和地址固定，只能填 Key（Exa 用 x-api-key 请求头发送，Parallel 用 Authorization: Bearer）
    const exa = /(^|\.)exa\.ai$/.test((() => { try { return new URL(server.url).hostname; } catch { return ""; } })());
    return (
      <EditModal title={t(server.name)} onClose={onClose} onSave={() => onSave(s, key)}>
        <p className="hint">{t("添加其他网页搜索服务后，默认搜索将暂停使用。")}</p>
        <label className="field"><span>URL</span><div className="mono" style={{ fontSize: 13, wordBreak: "break-all" }}>{server.url}</div></label>
        <SecretField label={t("API Key（可选）")} saved={hasKey} value={key} onChange={setKey}
          hint={exa ? t("作为 x-api-key 请求头发送") : t("作为 Authorization: Bearer 发送")} />
        <Switch label={t("调用前需要确认")} checked={s.requiresApproval} onChange={(v) => set("requiresApproval", v)} />
      </EditModal>
    );
  }
  const urlValid = isValidHttpUrl(s.url);
  return (
    <EditModal title={server.id ? t("编辑 MCP 服务器") : t("添加 MCP 服务器")} onClose={onClose} onSave={() => onSave(s, key)} disabled={!s.name.trim() || !urlValid}>
      <Text label={t("名称")} value={s.name} onChange={(v) => set("name", v)} />
      <Text label="URL" mono value={s.url} onChange={(v) => set("url", v)} placeholder="https://mcp.example.com/mcp"
        invalid={!urlValid} error={!urlValid ? t("请输入有效的 http:// 或 https:// 地址") : undefined} />
      <SecretField label={t("访问令牌（可选）")} saved={hasKey} value={key} onChange={setKey} hint={t("作为 Authorization: Bearer 发送")} />
      <Area label={t("额外请求头")} rows={2} value={s.headers} onChange={(v) => set("headers", v)} placeholder={t("每行一个 Header-Name: value")} />
      <Switch label={t("调用前需要确认")} checked={s.requiresApproval} onChange={(v) => set("requiresApproval", v)} />
    </EditModal>
  );
}

// MARK: - 助理设置

function AssistantSection({ state, apply }: { state: ConfigState; apply: Apply }) {
  const base = state.config.settings;
  const [draft, setDraft] = useState<AppSettings>(base);
  const [maxStepsText, setMaxStepsText] = useState(String(base.maxSteps));
  const [saved, setSaved] = useState(false);
  const { error, act } = useAct();
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  // 别的设备改了设置：没有在编辑的字段跟着更新
  const [seen, setSeen] = useState(base);
  if (seen !== base) {
    setSeen(base);
    if (maxStepsText === String(seen.maxSteps)) setMaxStepsText(String(base.maxSteps));
    setDraft((d) => {
      const next = { ...base };
      for (const k of Object.keys(d) as (keyof AppSettings)[]) if (JSON.stringify(d[k]) !== JSON.stringify(seen[k])) (next as Record<string, unknown>)[k] = d[k];
      return next;
    });
  }
  const parsedSteps = Number(maxStepsText.trim());
  const maxStepsValid = maxStepsText.trim() !== "" && Number.isInteger(parsedSteps) && parsedSteps >= 1;
  const patch = Object.fromEntries((Object.keys(draft) as (keyof AppSettings)[])
    .filter((k) => k !== "timeZone" && JSON.stringify(draft[k]) !== JSON.stringify(base[k])).map((k) => [k, draft[k]]));
  const dirty = Object.keys(patch).length > 0 || maxStepsText !== String(base.maxSteps);
  const set = <K extends keyof AppSettings>(k: K, v: AppSettings[K]) => { setSaved(false); setDraft((x) => ({ ...x, [k]: v })); };
  const disabled = new Set(draft.disabledBuiltins);
  const toggleBuiltin = (id: string, on: boolean) => set("disabledBuiltins", on ? draft.disabledBuiltins.filter((x) => x !== id) : [...draft.disabledBuiltins, id]);
  const providers = state.config.providers;

  return (
    <div className="section">
      <div className="section-head"><h2>{t("助理")}</h2></div>
      <div className="list" style={{ padding: "16px 16px 2px" }}>
        <Area label={t("系统提示词")} rows={4} disabled={demoLocked} title={demoTitle} value={draft.systemPrompt} onChange={(v) => set("systemPrompt", v)} placeholder={t("留空使用默认")} />
        <div className="cfg-grid-2">
          <Text label={t("每次回复最多工具轮数")} type="number" min={1} disabled={demoLocked} title={demoTitle} value={maxStepsText}
            invalid={!maxStepsValid} error={!maxStepsValid ? t("工具轮数至少为 1") : undefined}
            onChange={(v) => {
              setMaxStepsText(v);
              setSaved(false);
              const n = Number(v.trim());
              if (v.trim() !== "" && Number.isInteger(n) && n >= 1) setDraft((x) => ({ ...x, maxSteps: n }));
            }} />
          <Text label={t("上下文上限（tokens）")} type="number" disabled={demoLocked} title={demoTitle} value={draft.contextTokens ?? ""} onChange={(v) => set("contextTokens", Number(v) || null)} placeholder="60000" />
        </div>
        <Switch label={t("所有工具调用都需要确认")} disabled={demoLocked} checked={draft.confirmAllTools} onChange={(v) => set("confirmAllTools", v)} />
        <div className="field"><span>{t("内置工具")}</span>
          <div className="builtin-grid">
            {builtinCatalog.map((b) => (
              <label key={b.id} className="builtin" title={demoTitle ?? b.detail}>
                <input type="checkbox" disabled={demoLocked} checked={!disabled.has(b.id)} onChange={(e) => toggleBuiltin(b.id, e.target.checked)} />
                <span>{b.title}</span>
              </label>
            ))}
          </div>
        </div>
        {!disabled.has("http") && !draft.confirmAllTools && <p className="hint">{t("调用任意 HTTP API（非 GET 请求需确认）")}</p>}
        <div className="field"><span>{t("记忆")}</span></div>
        <Switch label={t("自动记住对话中的要点")} disabled={demoLocked} checked={draft.memoryAuto ?? true} onChange={(v) => set("memoryAuto", v)} />
        <Switch label={t("新记忆需要我确认")} disabled={demoLocked} checked={draft.memoryConfirm ?? false} onChange={(v) => set("memoryConfirm", v)} />
        <Switch label={t("对话里的事实直接写进页面和表格")} disabled={demoLocked} hint={t("关于人、组织、项目的事实写进知识库页面，该记进表格的事记进表格（页面有历史版本、表格有修改记录，都可以退回）。关掉后先放着，等你在页面或表格上确认。")}
          checked={draft.memoryPageEditsDirect ?? true} onChange={(v) => set("memoryPageEditsDirect", v)} />
        <Switch label={t("在对话里提示记住了什么")} disabled={demoLocked} checked={draft.memoryNotifyInChat ?? true} onChange={(v) => set("memoryNotifyInChat", v)} />
        <Switch label={t("每天整理一次记忆")} disabled={demoLocked} checked={draft.memoryDailyConsolidate ?? true} onChange={(v) => set("memoryDailyConsolidate", v)} />
        <Switch label={t("检索以前的对话")} disabled={demoLocked} checked={draft.memoryIndexConversations ?? true} onChange={(v) => set("memoryIndexConversations", v)} />
        <div className="cfg-grid-3">
          <Text label={t("记忆条数")} type="number" disabled={demoLocked} title={demoTitle} value={draft.memoryTopK ?? ""} onChange={(v) => set("memoryTopK", Number(v) || null)} placeholder={t("默认")} />
          <Text label={t("知识库片段数")} type="number" disabled={demoLocked} title={demoTitle} value={draft.knowledgeTopK ?? ""} onChange={(v) => set("knowledgeTopK", Number(v) || null)} placeholder={t("默认")} />
          <label className="field"><span>{t("整理记忆用的模型")}</span>
            <select className="select" disabled={demoLocked} title={demoTitle} value={draft.memoryProviderID ?? ""} onChange={(e) => set("memoryProviderID", e.target.value || null)}>
              <option value="">{t("跟随当前模型")}</option>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        </div>
        <details className="reasoning" style={{ margin: "0 0 14px" }}>
          <summary><ChevronRight size={14} className="chev" />{t("高级")}</summary>
          <div style={{ marginTop: 10 }}><SearchIndexPanel /></div>
        </details>
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10 }}>
        <button className="btn primary" disabled={!dirty || !maxStepsValid || demoLocked} title={demoTitle} onClick={() => act(async () => { await apply([{ op: "settings", patch }]); setSaved(true); })}>{t("保存助理设置")}</button>
        {dirty && <button className="btn ghost" disabled={demoLocked} title={demoTitle} onClick={() => { setDraft(base); setMaxStepsText(String(base.maxSteps)); }}>{t("放弃修改")}</button>}
        {saved && !dirty && <span className="hint">{t("已保存，所有设备同步生效")}</span>}
        {error && <span className="error-text">{error}</span>}
      </div>
      <p className="hint">{t("时区由各设备自动上报：{tz}", { tz: state.config.settings.timeZone ?? "—" })}</p>
    </div>
  );
}
