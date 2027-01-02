import {newMessage, type Provider, type ChatMessage} from "../types";
import {parseJSONObject, type CompleteOptions, type LLMClient, type LLMResult, type LLMToolSpec} from "./core";
import {completeAnswer} from "./ending";

export interface ReadTool extends LLMToolSpec {
  read(args:Record<string,unknown>):Promise<string>;
}

// The tool exchange stays in memory. Only the checked answer and its revision
// dependencies are persisted by the caller, never the temporary model transcript.
export function appendToolStep(messages:ChatMessage[], res:LLMResult, format:Provider["format"]) {
  messages.push(newMessage("assistant", {
    text:res.text,toolCalls:res.toolCalls,anthropicContent:res.rawAnthropicContent??null,sourceFormat:format,
  }));
}

export async function readLoop(client:LLMClient, provider:Provider, opts:CompleteOptions,
  tool:ReadTool, instruction?:string):Promise<LLMResult>{
  const messages=[...opts.messages];
  const {name,description,schema}=tool;
  let remaining=12;
  for(let step=0; ;step++){
    const final=step>=7 || remaining===0;
    const result=await completeAnswer(client,{...opts,messages,tools:[{name,description,schema}],
      toolChoice:final?"none":undefined},instruction);
    if(!result.toolCalls.length || result.notice)return result;
    if(final || result.toolCalls.length>remaining)throw new Error("查询超出限制");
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
