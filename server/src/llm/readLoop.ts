import {newMessage, type Provider, type ChatMessage} from "../types";
import {parseJSONObject, type CompleteOptions, type LLMClient, type LLMResult, type LLMToolSpec} from "./core";
import {completeAnswer} from "./ending";

export interface ReadTool extends LLMToolSpec {
  stalled?:()=>boolean;
  read(args:Record<string,unknown>, origin?:"prefetch"):Promise<string>;
}

// The tool exchange stays in memory. Only the checked answer and its revision
// dependencies are persisted by the caller, never the temporary model transcript.
export function appendToolStep(messages:ChatMessage[], res:LLMResult, format:Provider["format"]) {
  messages.push(newMessage("assistant", {
    text:res.text,toolCalls:res.toolCalls,anthropicContent:res.rawAnthropicContent??null,sourceFormat:format,
  }));
}

// A response can contain prose *before* a tool call. Publish only the terminal
// answer, never intermediate prose, private tags or a runaway tool transcript.
const toolPlan=/^.{0,24}\bI (?:need|should|must|will|have to)\b[^.!?\n]{0,100}\b(?:company_search|tool calls?|query parameter|non-empty query|query non-empty|analytics parameter)\b/i;
export function checkedToolText(raw:string) {
  const text=raw.replace(/<think>[\s\S]*?<\/think>/gi,"").trim();
  if(!text || toolPlan.test(text) || /(?:[\s.…·。]){512,}/u.test(text) || /<\/?(?:think|tool_call|analysis)>/i.test(text) ||
    (text.length>1200 && (text.match(/\b(?:I (?:need to|should|can still|will try)|I'll (?:call|try|use)|tool call|Use tools)\b/gi)?.length??0)>=6))
    throw new Error("模型未能生成有效回答，请缩小查询范围后重试");
  return text;
}

export async function readLoop(client:LLMClient, provider:Provider, opts:CompleteOptions,
  tool:ReadTool, instruction?:string, onDraft?:()=>void):Promise<LLMResult>{
  const messages=[...opts.messages];
  const {name,description,schema}=tool;
  let remaining=12, repairing=false, allowLookup=false;
  for(let step=0; ;step++){
    const final:boolean=(repairing && !allowLookup) || step>=7 || remaining===0 || !!tool.stalled?.();
    const result=await completeAnswer(client,{...opts,messages,
      system:allowLookup?opts.system+"\n如需继续查询，请直接调用工具。分析表请求的外层 query 是查询说明，analytics 是完整的查询 JSON 字符串。不要输出计划。":
        repairing?opts.system+"\n只依据已核实的证据简短回答。依据不足时请明确说明，不输出推理过程、工具调用或重复符号。":opts.system,
      tools:[{name,description,schema}],
      onDelta:d=>{if(d.kind==="reasoning")opts.onDelta?.(d);else if(d.text)onDraft?.();},
      toolChoice:final?"none":undefined},instruction);
    opts.signal?.throwIfAborted();
    if(result.notice)return result;
    if(!result.toolCalls.length){
      let text:string;
      try { text=checkedToolText(result.text); }
      catch(error) {
        // Retry only the terminal generation, once, with the original
        // beforeSend ACL guard. Never feed malformed text back to the model.
        if(repairing)throw error;
        allowLookup=!final && toolPlan.test(result.text.trim());
        repairing=true;
        continue;
      }
      opts.onDelta?.({kind:"text",text});
      return {...result,text};
    }
    if(final || result.toolCalls.length>remaining)throw new Error("查询超出限制");
    allowLookup=false;
    appendToolStep(messages,result,provider.format);
    for(const call of result.toolCalls){
      opts.signal?.throwIfAborted();
      const args=parseJSONObject(call.arguments);
      const text=call.name===name && args ? await tool.read(args) : "仅可查询当前空间，请检查查询参数";
      messages.push(newMessage("tool",{toolCallId:call.id,toolName:call.name,text}));
      remaining--;
    }
  }
}
