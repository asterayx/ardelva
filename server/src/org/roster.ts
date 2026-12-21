import { check, short, type Form } from "./spaceError";
import { randomId } from "./stubs";

// Both directory sheets are projections of these records. Never patch their
// generated cells directly or infer an identity from its display name.
export function initRoster(db:SqlStorage){
  db.exec("INSERT OR IGNORE INTO kv VALUES('roster.version','0')");
  for(const table of ["groups","group_members","members","team_tree","document_grants","space_grants"]){
    for(const op of ["INSERT","DELETE","UPDATE"]){
      const when=table==="members"&&op==="UPDATE"?
        "WHEN NEW.status IS NOT OLD.status OR NEW.name IS NOT OLD.name OR NEW.role IS NOT OLD.role":"";
      db.exec(`CREATE TRIGGER IF NOT EXISTS roster_${table}_${op} AFTER ${op} ON ${table} ${when}
        BEGIN UPDATE kv SET value=CAST(value AS INTEGER)+1 WHERE key='roster.version'; END;`);
    }
  }
}

export function rosterVersion(db:SqlStorage){
  return db.exec<{value:string}>("SELECT value FROM kv WHERE key='roster.version'").one().value;
}

export function dependencies(db:SqlStorage,id:string){
  return db.exec<{children:number;spaces:number;documents:number}>(`SELECT
    (SELECT COUNT(*) FROM team_tree WHERE parent=?) children,
    (SELECT COUNT(*) FROM space_grants WHERE subject=?) spaces,
    (SELECT COUNT(*) FROM document_grants WHERE subject=?) documents`,id,"g:"+id,"g:"+id).one();
}

export function deletionBlock(db:SqlStorage,id:string){
  const {children,spaces,documents}=dependencies(db,id);
  if(children)return "请先调整下级部门";
  if(spaces||documents)return "请先解除该部门的空间和文档授权";
}

export function removeGroup(db:SqlStorage,id:string){
  db.exec("DELETE FROM team_tree WHERE child=?",id);
  db.exec("DELETE FROM group_members WHERE group_id=?",id);
  db.exec("DELETE FROM groups WHERE id=?",id);
}

function ids(input:unknown,valid:Set<string>){
  check(Array.isArray(input)&&input.length<=valid.size&&input.every(id=>valid.has(id))&&
    new Set(input).size===input.length,"成员或部门已变更，请刷新",409);
  return input as string[];
}

// Called inside Org's synchronous write transaction, including audit and
// directory invalidation. A stale picker must never overwrite someone else's edit.
export function editRoster(db:SqlStorage,b:Form,link:(id:string,parent:string)=>void,
    audit:(action:string,id:string)=>void){
  check(b.version===rosterVersion(db),"通讯录已更新，请重新加载后再修改",409);
  const groups=new Map(db.exec<{id:string;name:string}>("SELECT id,name FROM groups").toArray().map(g=>[g.id,g.name]));
  const members=new Set(db.exec<{id:string}>("SELECT user_id id FROM members WHERE status IN ('active','sample')").toArray().map(m=>m.id));
  if(b.action==="assign"){
    const user=short(b.user,256);
    check(members.has(user),"成员不存在",404);
    const selected=ids(b.groups,new Set(groups.keys()));
    db.exec("DELETE FROM group_members WHERE user_id=? AND group_id NOT IN (SELECT value FROM json_each(?))",user,JSON.stringify(selected));
    db.exec("INSERT OR IGNORE INTO group_members(group_id,user_id) SELECT value,? FROM json_each(?)",user,JSON.stringify(selected));
    audit("member.departments",user);
    return {ok:true};
  }
  const creating=b.action==="create";
  const id=creating?randomId("g-",12):short(b.group);
  check(creating||groups.has(id),"部门不存在",404);
  if(b.action==="delete"){
    const blocked=deletionBlock(db,id);
    check(!blocked,blocked,409);
    removeGroup(db,id);
    audit("group.delete",id);
    return {ok:true};
  }
  check(creating||b.action==="update","无效操作",400);
  const name=short(b.name,60);
  check(![...groups].some(([key,n])=>key!==id&&n===name),"已有同名部门",400);
  const parent=b.parent===""?"":short(b.parent);
  check(!parent||groups.has(parent),"上级部门不存在",409);
  const selected=ids(b.members,members);
  if(creating){
    db.exec("INSERT INTO groups(id,name,created) VALUES(?,?,?)",id,name,Date.now());
    audit("group.create",id);
  }else if(groups.get(id)!==name){
    db.exec("UPDATE groups SET name=? WHERE id=?",name,id);
    audit("group.rename",id);
  }
  const old=db.exec<{parent:string}>("SELECT parent FROM team_tree WHERE child=?",id).toArray()[0]?.parent??"";
  if(parent!==old){
    link(id,parent);
    audit("group.organize",id);
  }
  const removed=db.exec("DELETE FROM group_members WHERE group_id=? AND user_id NOT IN (SELECT value FROM json_each(?))",id,JSON.stringify(selected)).rowsWritten;
  const added=db.exec("INSERT OR IGNORE INTO group_members(group_id,user_id) SELECT ?,value FROM json_each(?)",id,JSON.stringify(selected)).rowsWritten;
  if(removed||added)audit("group.members",id);
  return {ok:true,id};
}
