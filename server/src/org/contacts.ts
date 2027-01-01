import { KNOWLEDGE_ID, type ContactKind, type ContactPolicy, type ContactState } from "./model";
import { check, short, type Form } from "./spaceError";

export function contactPolicy(org:string, stored:Partial<ContactPolicy>):ContactPolicy {
  const community=org===KNOWLEDGE_ID;
  const fallback=community?"consent":"allow";
  return {
    directory:stored.directory??(community?"private":"all"),
    directMessages:stored.directMessages??fallback,
    calls:stored.calls??fallback,
  };
}

export function initContacts(db:SqlStorage) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_codes(user TEXT PRIMARY KEY,code TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS contact_pairs(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, low TEXT NOT NULL, high TEXT NOT NULL,
      actor TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(kind,low,high)
    );
    CREATE TABLE IF NOT EXISTS contact_limits(user TEXT PRIMARY KEY,started INTEGER,hits INTEGER);
    CREATE TRIGGER IF NOT EXISTS contact_leave AFTER UPDATE OF status,member_epoch ON members
      WHEN NEW.status!='active' OR NEW.member_epoch!=OLD.member_epoch BEGIN
        DELETE FROM contact_pairs WHERE low=NEW.user_id OR high=NEW.user_id;
        DELETE FROM contact_codes WHERE user=NEW.user_id;
        DELETE FROM contact_limits WHERE user=NEW.user_id;
      END;
    CREATE TRIGGER IF NOT EXISTS contact_delete AFTER DELETE ON members BEGIN
        DELETE FROM contact_pairs WHERE low=OLD.user_id OR high=OLD.user_id;
        DELETE FROM contact_codes WHERE user=OLD.user_id;
        DELETE FROM contact_limits WHERE user=OLD.user_id;
      END;
  `);
}

type Pair={id:string;kind:ContactKind;low:string;high:string;actor:string;state:"pending"|"approved"|"blocked"};

export function permissions(db:SqlStorage,user:string,policy:ContactPolicy) {
  const grants:Record<ContactKind,string[]>={directMessages:[],calls:[]};
  if (user && (policy.directMessages==="consent" || policy.calls==="consent")) {
    for (const p of db.exec<Pair>("SELECT * FROM contact_pairs WHERE (low=? OR high=?) AND state='approved'",user,user).toArray())
      grants[p.kind].push(p.low===user?p.high:p.low);
  }
  return {policy,grants};
}

// No public profile lookup by guessed user ID when the directory is private.
// A member may instead share a revocable code out of band, even before a DM exists.
export function contacts(db:SqlStorage,user:string,admin:boolean,policy:ContactPolicy,body?:Form):ContactState & {found?:{userId:string;name:string}} {
  const action=body?.action;
  const visible=admin || policy.directory==="all";
  let found;
  if(body) {
    if (action==="code") {
      db.exec("INSERT OR REPLACE INTO contact_codes VALUES(?,?)",user,crypto.randomUUID());
    } else if (action==="find" || action==="request") {
      const input=short(body.query,256);
      const now=Date.now();
      db.exec(`INSERT INTO contact_limits VALUES(?,?,1) ON CONFLICT(user) DO UPDATE SET
        hits=CASE WHEN started<? THEN 1 ELSE hits+1 END, started=CASE WHEN started<? THEN ? ELSE started END`,
        user,now,now-60000,now-60000,now);
      check(db.exec<{hits:number}>("SELECT hits FROM contact_limits WHERE user=?",user).one().hits<=20,"请稍后重试",429);
      const matches=db.exec<{userId:string;name:string}>(`
        SELECT user_id userId,coalesce(nullif(name,''),user_id) name FROM members
        WHERE status='active' AND user_id<>? AND (
          user_id=(SELECT user FROM contact_codes WHERE code=?) OR
          (? AND (user_id=? OR name=?)) OR
          (user_id=? AND EXISTS (SELECT 1 FROM contact_pairs WHERE state='approved' AND
            ((low=? AND high=?) OR (low=? AND high=?))))
        ) LIMIT 2`,user,input,visible || policy.directory==="lookup"?1:0,input,input,input,user,input,input,user).toArray();
      check(matches.length===1,"请核对联系码或完整成员信息",404);
      found=matches[0];
      if (action==="request") {
        const kind=body.kind;
        check(kind==="directMessages" || kind==="calls","无效请求",400);
        check(policy[kind]==="consent","当前策略不接受此申请");
        const [low,high]=[user,found.userId].sort();
        const prev=db.exec<Pair>("SELECT * FROM contact_pairs WHERE kind=? AND low=? AND high=?",kind,low,high).toArray()[0];
        check(!prev,"无法重复发送申请",409);
        db.exec("INSERT INTO contact_pairs VALUES(?,?,?,?,?,'pending')",crypto.randomUUID(),kind,low,high,user);
      }
    } else {
      const p=db.exec<Pair>("SELECT * FROM contact_pairs WHERE id=? AND (low=? OR high=?)",short(body.id),user,user).toArray()[0];
      check(p,"申请已失效",404);
      if (action==="cancel" || action==="unblock") {
        check(p.actor===user && p.state===(action==="cancel"?"pending":"blocked"));
        db.exec("DELETE FROM contact_pairs WHERE id=?",p.id);
      } else {
        check((action==="revoke" && p.state==="approved") ||
          ((action==="accept" || action==="decline") && p.state==="pending" && p.actor!==user));
        check(action!=="accept" || policy[p.kind]==="consent");
        db.exec("UPDATE contact_pairs SET state=?, actor=? WHERE id=?",action==="accept"?"approved":"blocked",user,p.id);
      }
    }
  }
  const code=db.exec<{code:string}>("SELECT code FROM contact_codes WHERE user=?",user).toArray()[0]?.code;
  const rows=db.exec<Pair & {userId:string;name:string}>(`
    SELECT p.*,m.user_id userId,coalesce(nullif(m.name,''),m.user_id) name
    FROM contact_pairs p JOIN members m ON m.user_id=CASE WHEN p.low=? THEN p.high ELSE p.low END
    WHERE (low=? OR high=?) AND (state!='blocked' OR actor=?) AND m.status='active' ORDER BY p.rowid DESC
  `,user,user,user,user).toArray();
  return {policy,admin,code,found,contacts:rows.map(({id,kind,userId,name,state,actor})=>({
    id,kind,userId,name,status:state==="pending"?(actor===user?"sent":"received"):state,
  }))};
}
