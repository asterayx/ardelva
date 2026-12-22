import {test} from "node:test";
import assert from "node:assert/strict";
import {searchLeads} from "../src/apps/search";
import {defaultConfig, DEFAULT_SEARCH_MCP} from "../src/defaults";
import {MCPClient} from "../src/tools/mcp";

test("默认账号使用预置 Parallel，关闭后使用 Exa，不跨服务重试",async t=>{
  const cfg=defaultConfig();
  const calls:string[]=[];
  const keys:string[]=[];
  const search=()=>searchLeads(cfg,"industrial suppliers",{},false,async k=>{keys.push(k);return "";});
  const mock=t.mock.method(MCPClient.prototype,"callTool",async(name:string,args:Record<string,unknown>)=>{
    calls.push(name);
    if(name==="web_search"){
      assert.deepEqual(args.search_queries,["industrial suppliers"]);
      return {text:JSON.stringify({results:[{title:"A",url:"https://a.example",excerpts:["dealer"]}]}),isError:false};
    }
    assert.equal(args.numResults,10);
    return {text:"Title: B\nURL: https://b.example\nHighlights: distributor",isError:false};
  });
  assert.equal((await search())[0].title,"A");
  cfg.mcpServers[0].enabled=false;
  assert.equal((await search())[0].title,"B");
  assert.deepEqual(calls,["web_search","web_search_exa"]);
  assert.deepEqual(keys,DEFAULT_SEARCH_MCP.map(s=>"mcp."+s.id));
  cfg.mcpServers[0].enabled=true;
  mock.mock.mockImplementation(async()=>{throw Error("unavailable");});
  await assert.rejects(search(),/网页搜索失败/);
  assert.equal(mock.mock.callCount(),3);
});

test("部署关闭、受限账号、禁用和需额外审批时不能调用预置搜索",async()=>{
  const cfg=defaultConfig();
  const search=(restricted=false,env={})=>searchLeads(cfg,"test",env,restricted,async()=>assert.fail());
  await assert.rejects(search(true),/配置网页搜索/);
  await assert.rejects(search(false,{DEFAULT_SEARCH_MCP:"off",DEFAULT_EXA_API_KEY:"unused"}),/配置网页搜索/);
  cfg.settings.disabledBuiltins=["search"];
  await assert.rejects(search(),/已关闭/);
  cfg.settings.disabledBuiltins=[];
  cfg.mcpServers[0].requiresApproval=true;
  cfg.mcpServers[1].enabled=false;
  await assert.rejects(search(),/配置网页搜索/);
  cfg.mcpServers[0].requiresApproval=false;
  cfg.mcpServers[0].url="https://other.example";
  await assert.rejects(search(),/配置网页搜索/);
});
