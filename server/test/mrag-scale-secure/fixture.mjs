import { Org, storage } from "./runtime.mjs";
import { materialize, signatureFor } from "../../src/org/knowledgeIndex.ts";

const teams=5;
export const uid=i=>"person-"+i;
const code=(tenant,g)=>"ORD-"+tenant+String(g).padStart(3,"0");
const source=(tenant,space,id,rev,text)=>({
  id,rev,space,part:0,title:"TITLE_"+tenant+"_"+id,
  text:"BODY_"+tenant+"_"+id+"_v"+rev+" "+text
});

export function fixture(tenant) {
  const store=storage();
  const {sql}=store, run=sql.exec;
  const service=(id,kind)=>({id,name:id,kind,baseURL:"https://"+tenant+".invalid/v1",model:id+"-"+tenant,dimensions:3});
  const embedding=service("embed","openaiEmbedding");
  const rerank=service("rank","rerankAPI");
  const org=new Org({storage:store,waitUntil(){}},{ORG_SINGLE:"on"});
  run("INSERT INTO kv VALUES('id',?),('config',?),('configRev','17')",tenant,
    JSON.stringify({services:[embedding,rerank]}));
  for(const room of ["main","project","board"])
    run("INSERT INTO spaces VALUES(?,?,'owner',0,1)",room,room);
  run("INSERT INTO space_grants VALUES('main','*','reader')");
  run("INSERT INTO members(user_id,role,joined) VALUES('owner','owner',1)");
  for(let g=0;g<teams;g++){
    run("INSERT INTO groups VALUES(?,?,1)","team"+g,"合成团队"+g);
    run("INSERT INTO groups VALUES(?,?,1)","sub"+g,"合成子组"+g);
    run("INSERT INTO team_tree VALUES(?,?,1)","sub"+g,"team"+g);
    run("INSERT INTO space_grants VALUES('project',?,'reader')","g:team"+g);
  }
  for(let i=0;i<50;i++){
    run("INSERT INTO members(user_id,role,joined) VALUES(?,'member',1)",uid(i));
    run("INSERT INTO group_members VALUES(?,?)","sub"+(i%teams),uid(i));
  }
  const save=(doc,extra={},kind="note")=>{
    run("INSERT INTO space_items VALUES(?,?,?,?,?,'owner',1,0,?)",
      doc.space,doc.id,doc.title,kind,doc.rev,JSON.stringify(extra));
    run("INSERT INTO space_versions VALUES(?,?,?,'owner',1)",doc.id,doc.rev,doc.text);
    materialize(sql,doc.id,doc.rev,doc.text);
    run("UPDATE team_passages SET signature=?,vector=? WHERE id=?",
      signatureFor(embedding),Float32Array.of(1,0,0).buffer,doc.id);
    return doc;
  };
  const anchors=[
    save(source(tenant,"main","manual",1,"采购合同适用指引")),
    save(source(tenant,"main","workflow",2,"审批进度与材料清单"))
  ];
  // Decoys deliberately match the target query but are prohibited by
  // different rules. Identical IDs in different organizations test routing.
  const allCodes=Array.from({length:teams},(_,g)=>code(tenant,g)).join(" ");
  save(source(tenant,"board","directors",1,allCodes));
  save(source(tenant,"project","expired",3,allCodes),{approved:true,approvedRev:3,effectiveUntil:1},"memory");
  save(source(tenant,"main","unsigned",4,allCodes),{approved:false},"memory");
  save(source(tenant,"main","stale",5,allCodes),{approved:true,approvedRev:4},"memory");
  save(source(tenant,"main","sealed",1,allCodes));
  run("INSERT INTO document_access VALUES('sealed',1,0)");
  const facts=Array.from({length:teams},(_,g)=>{
    const doc=save(source(tenant,"project","decision"+g,2,code(tenant,g)+" 审批结论"),
      {approved:true,approvedRev:2,approvedBy:"owner"},"memory");
    run("INSERT INTO document_access VALUES(?,1,0)",doc.id);
    run("INSERT INTO document_grants VALUES(?,?,'reader')",doc.id,"g:team"+g);
    return doc;
  });

  const call=async(actor,action,body,orgId=tenant)=>{
    const req=new Request("https://org.invalid/api/o/"+orgId+"/spaces/main/"+action,{
      method:"POST",headers:{"x-user-id":actor,"x-space-ai":"1","content-type":"application/json"},
      body:JSON.stringify(body)
    });
    const response=await org.fetch(req);
    return {status:response.status,body:await response.json()};
  };
  return {run,anchors,facts,tenant,code:g=>code(tenant,g),call,embedding,rerank,close:store.close};
}
