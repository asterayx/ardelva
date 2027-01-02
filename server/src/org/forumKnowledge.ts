import { splitDocument } from "../library";
import { isAdmin, type OrgRole } from "./model";
import { check, short, SpaceError, type Form } from "./spaceError";
import type { Spaces } from "./spaces";
import { randomId } from "./stubs";
import type { ForumFeatures, ForumReference, ForumReply, ForumTopic } from "./forumTypes";
import type { ForumModeration } from "./forumModeration";

export interface ForumLibrary {
  space: string;
  spaces: Spaces;
  enabled: boolean;
  publish: boolean;
}

type Source = {board:string;topic:string;reply:string|null;post:string;version:number;body:string;author:string|null;licensed:number};
type Candidate = {
  seq:number; id:string; board:string; topic:string; reply:string|null; post:string;
  version:number; title:string; body:string; created:number; status:"pending"|"published";
  proposer:string; epoch:number; entry:string|null; revision:number|null;
};
type Reference = NonNullable<ForumReference>;
const PAGE = 30;
const active = "status IN ('pending','published')";

// All operations execute synchronously inside the same Org transaction as the
// forum request. A link stores only an ID. A nomination never enters Spaces or
// the AI corpus until the library publisher confirms the exact source version.
export class ForumKnowledge {
  constructor(
    private db: SqlStorage,
    private org: string,
    private actor: string,
    private epoch: number,
    private admin: boolean,
    private library: ForumLibrary,
    private audit: (action:string,target:string,detail:string)=>void,
  ) {
    if (db.exec("SELECT 1 FROM kv WHERE key='forum.knowledge'").toArray().length) return;
    db.exec(`CREATE TABLE forum_links(post TEXT PRIMARY KEY, item TEXT NOT NULL);
      CREATE TABLE forum_licenses(post TEXT PRIMARY KEY,version INTEGER NOT NULL);
      CREATE TABLE forum_features(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,
        board TEXT,topic TEXT,reply TEXT,post TEXT,version INTEGER,proposer TEXT,epoch INTEGER,
        title TEXT,body TEXT,created INTEGER,status TEXT,entry TEXT,revision INTEGER);
      CREATE UNIQUE INDEX forum_candidate ON forum_features(post) WHERE status='pending';
      CREATE UNIQUE INDEX forum_publication ON forum_features(post) WHERE status='published';
      CREATE INDEX forum_queue ON forum_features(board,seq) WHERE ${active};
      CREATE INDEX forum_sources ON forum_features(topic,post) WHERE ${active};`);
    db.exec("INSERT INTO kv(key,value) VALUES('forum.knowledge','1')");
  }

  private visible() {
    const {enabled,spaces,space} = this.library;
    return enabled && spaces.readableRooms(this.actor,false).some(s=>s.id===space);
  }

  private canPublish() {
    if (!this.admin || !this.library.publish) return false;
    const {spaces,space} = this.library;
    try {
      // The existing package-management gate checks the current space ACL
      // without writing data. Reuse it for display and every explicit action.
      spaces.run(this.actor,"POST",["spaces",space,"stage"],{},false,false,this.admin);
      return true;
    } catch (error) {
      if (error instanceof SpaceError && (error.status===403 || error.status===404)) return false;
      throw error;
    }
  }

  settings() {
    if (!this.visible()) return undefined;
    return {space:this.library.space,publish:this.canPublish()};
  }

  private references(ids: string[]) {
    const result = new Map<string,Reference>();
    if (!ids.length || !this.visible()) return result;
    const {space,spaces} = this.library;
    const denied = new Set(spaces.hidden(this.actor,false,space));
    const rows = this.db.exec<Reference>(`SELECT space,id,title FROM space_items
      WHERE space=? AND kind='note' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`,space,JSON.stringify(ids));
    for (const row of rows) if (!denied.has(row.id)) result.set(row.id,row);
    return result;
  }

  decorate(posts: (ForumTopic|ForumReply)[]) {
    if (!posts.length) return;
    const rows = this.db.exec<{post:string;item:string|null;license:number|null;entry:string|null}>(`
      SELECT j.value post,l.item,a.version license,f.entry FROM json_each(?) j
      LEFT JOIN forum_links l ON l.post=j.value LEFT JOIN forum_licenses a ON a.post=j.value
      LEFT JOIN forum_features f ON f.post=j.value AND f.status='published'`,
      JSON.stringify(posts.map(p=>p.id))).toArray();
    const refs = this.references(rows.flatMap(r=>[r.item,r.entry].filter((x):x is string=>!!x)));
    const byId = new Map(rows.map(r=>[r.post,r]));
    for (const post of posts) {
      const link = byId.get(post.id)!;
      if (link.item) post.reference = refs.get(link.item) ?? null;
      if (link.entry) post.feature = refs.get(link.entry) ?? null;
      if (this.library.enabled) {
        post.licensed = link.license === post.version;
        post.canRevoke = post.mine && link.license != null;
      }
    }
  }

  link(post: string, input: unknown, duplicate: boolean) {
    const item = input == null ? null : short(input,80);
    if (duplicate) {
      const prior = this.db.exec<{item:string}>("SELECT item FROM forum_links WHERE post=?",post).toArray()[0];
      check((prior?.item ?? null)===item,"请求编号已使用",409);
    } else if (item) {
      check(this.references([item]).has(item),"资料不可用",404);
      this.db.exec("INSERT INTO forum_links(post,item) VALUES(?,?)",post,item);
    }
  }

  private source(topic: string, reply: string|null) {
    const source = this.db.exec<Source>(`
      SELECT t.board,t.id topic,r.id reply,COALESCE(r.id,t.id) post,COALESCE(r.version,t.version) version,
        CASE WHEN r.id IS NULL THEN t.title||char(10)||t.body ELSE r.body END body,
        CASE WHEN m.user_id IS NOT NULL THEN a.id END author,
        COALESCE(l.version=COALESCE(r.version,t.version),0) licensed
      FROM forum_topics t LEFT JOIN forum_replies r ON r.topic=t.id AND r.id=? AND r.hidden=0
      JOIN forum_authors a ON a.id=COALESCE(r.author,t.author)
      LEFT JOIN members m ON m.user_id=a.uid AND m.member_epoch=a.epoch AND m.status='active'
      LEFT JOIN forum_licenses l ON l.post=COALESCE(r.id,t.id)
      WHERE t.id=? AND t.hidden=0 AND (? IS NULL OR r.id IS NOT NULL)`,reply,topic,reply).toArray()[0];
    check(source,"论坛来源不可用",404);
    return source;
  }

  license(topic: string, author: string, data: Form) {
    const source = this.source(topic,data.reply == null ? null : short(data.reply,64));
    check(author && source.author === author);
    check(typeof data.licensed === "boolean","无效的授权设置",400);
    check(source.version === data.version,"原文已更新，请重新确认",409);
    const grant = this.db.exec<{version:number}>("SELECT version FROM forum_licenses WHERE post=?",source.post).toArray()[0];
    if (data.licensed && grant?.version===source.version) return {ok:true};
    if (!data.licensed && !grant && !this.db.exec(
      "SELECT 1 FROM forum_features WHERE post=? AND "+active,source.post).toArray().length) return {ok:true};
    if (data.licensed) {
      check(this.visible(),"资料不可用",404);
      this.db.exec("INSERT OR REPLACE INTO forum_licenses(post,version) VALUES(?,?)",source.post,source.version);
    } else this.remove(topic,source.post);
    this.audit(data.licensed ? "forum.license" : "forum.revoke",source.post,String(source.version));
    return {ok:true};
  }

  nominate(moderation: ForumModeration, data: Form) {
    const source = this.source(short(data.topic,64),data.reply == null ? null : short(data.reply,64));
    moderation.requireModerator(source.board);
    check(this.visible(),"资料不可用",404);
    check(data.version===source.version,"原文已更新，请重新审核",409);
    check(source.author && source.licensed,"需要作者对当前版本的转载授权");
    const title = short(data.title,100), body = short(data.body,8000);
    check(splitDocument(body).content===body,"整理稿包含保留的文档元数据",400);
    check(!/[\\/\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(title) &&
      !/^\.{1,2}$/.test(title) && !body.includes("\0"),"无效的精选标题或正文",400);
    check(!this.db.exec(`SELECT 1 FROM forum_features WHERE post=? AND
      (status='pending' OR (status='published' AND version=?))`,source.post,source.version).toArray().length,
      "已提名或已发布，请刷新",409);
    const id = randomId("f-");
    this.db.exec(`INSERT INTO forum_features(id,board,topic,reply,post,version,proposer,epoch,title,body,created,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`,id,source.board,source.topic,source.reply,source.post,
      source.version,this.actor,this.epoch,title,body,Date.now());
    this.audit("forum.nominate",id,source.post+"@"+source.version);
    return {id};
  }

  private current(f: Candidate, source: Source) {
    if (!source.author || !source.licensed || f.version!==source.version || source.board!==f.board) return false;
    if (f.status==="published") return true;
    const proposer = this.db.exec<{role:OrgRole;moderator:number}>(`
      SELECT m.role,g.author IS NOT NULL moderator FROM members m
      LEFT JOIN forum_authors a ON a.uid=m.user_id AND a.epoch=m.member_epoch
      LEFT JOIN forum_moderators g ON g.author=a.id AND g.board=?
      WHERE m.user_id=? AND m.member_epoch=? AND m.status='active'
      AND NOT EXISTS (SELECT 1 FROM forum_mutes WHERE board=? AND uid=m.user_id AND until>?)`,
      f.board,f.proposer,f.epoch,f.board,Date.now()).toArray()[0];
    return !!proposer && (isAdmin(proposer.role) || !!proposer.moderator);
  }

  private indexed(f: Candidate) {
    return !!this.db.exec(`SELECT 1 FROM team_index_state s JOIN space_items i ON i.id=?
      WHERE i.rev=? AND i.deleted=0 AND s.signature<>'' AND NOT EXISTS(SELECT 1 FROM team_index_jobs WHERE id=i.id)
      AND EXISTS(SELECT 1 FROM team_passages p WHERE p.id=i.id AND p.rev=i.rev AND p.dense=1
        AND p.signature=s.signature AND p.vector IS NOT NULL)`,f.entry,f.revision).toArray().length;
  }

  private footer(f: Candidate) {
    const path = "/team/"+encodeURIComponent(this.org)+"/forum/"+f.topic;
    return "\n\n[论坛原文 · v"+f.version+"]("+path+")";
  }

  queue(board: string, cursor: string|null): ForumFeatures {
    check(this.visible(),"资料不可用",404);
    check(!cursor || /^\d{1,15}$/.test(cursor),"无效的分页参数",400);
    const rows = this.db.exec<Candidate>(`SELECT * FROM forum_features WHERE board=? AND ${active}
      AND seq>? ORDER BY seq LIMIT ${PAGE+1}`,board,Number(cursor)).toArray();
    const refs = this.references(rows.flatMap(f=>f.entry ? [f.entry] : []));
    const items = rows.slice(0,PAGE).map(f=>{
      let source: Source|undefined;
      try { source = this.source(f.topic,f.reply); }
      catch (e) { if (!(e instanceof SpaceError && e.status===404)) throw e; }
      const entry = f.entry ? refs.get(f.entry) ?? null : undefined;
      // Only drafts live here. For a publication the approved revision in
      // Spaces is authoritative; never cache a second copy in the forum.
      let title=f.title, body=f.body;
      if (entry) {
        title = entry.title.slice("社区精选/".length);
        const revision = this.db.exec<{text:string}>("SELECT text FROM space_versions WHERE item=? AND rev=?",
          entry.id,f.revision).toArray()[0];
        const text = revision?.text ?? "", suffix = this.footer(f);
        body = text.endsWith(suffix) ? text.slice(0,-suffix.length) : text;
      }
      return {id:f.id,topic:f.topic,reply:f.reply,version:f.version,created:f.created,
        title:source ? title : "",body:source ? body : "",source:source?.body ?? "",
        stale:!source || !this.current(f,source),licensed:!!source?.licensed,status:f.status,entry,indexed:!!entry && this.indexed(f)};
    });
    return {items,next:rows.length>PAGE ? String(rows[PAGE-1].seq) : null};
  }

  hasWithdrawals(author:string) {
    if (author && this.db.exec(`SELECT 1 FROM forum_topics t JOIN forum_licenses l ON l.post=t.id
      WHERE t.author=? AND t.hidden=0
      UNION ALL SELECT 1 FROM forum_replies r JOIN forum_topics t ON t.id=r.topic JOIN forum_licenses l ON l.post=r.id
      WHERE r.author=? AND r.hidden=0 AND t.hidden=0 LIMIT 1`,author,author).toArray().length) return true;
    return this.canPublish() && !!this.db.exec("SELECT 1 FROM forum_features WHERE status='published' LIMIT 1").toArray().length;
  }

  // Only the current author's own grants and currently published entries
  // available to the publisher. Never return a closed thread or draft.
  withdrawals(author:string,cursor:string|null) {
    check(!cursor || /^[a-z0-9-]{1,64}$/.test(cursor),"无效的分页参数",400);
    const publish = this.canPublish();
    const rows=this.db.exec<{key:string;topic:string;reply:string|null;version:number;label:string;entry:string|null}>(`
      SELECT * FROM (
        SELECT t.id key,t.id topic,NULL reply,t.version,substr(t.title,1,80) label,NULL entry
        FROM forum_topics t JOIN forum_licenses l ON l.post=t.id WHERE t.author=? AND t.hidden=0
        UNION ALL SELECT r.id,r.topic,r.id,r.version,substr(r.body,1,80),NULL
        FROM forum_replies r JOIN forum_topics t ON t.id=r.topic JOIN forum_licenses l ON l.post=r.id
        WHERE r.author=? AND r.hidden=0 AND t.hidden=0
        UNION ALL SELECT id,topic,reply,version,'',entry FROM forum_features WHERE ? AND status='published'
      ) WHERE key>? ORDER BY key LIMIT ${PAGE+1}`,author,author,Number(publish),cursor??"").toArray();
    const refs=this.references(rows.flatMap(row=>row.entry ? [row.entry] : []));
    const items=rows.slice(0,PAGE).map(({key,topic,reply,version,label,entry})=>entry
      ? {key,feature:true as const,label:refs.get(entry)?.title ?? key}
      : {key,feature:false as const,topic,reply,version,label});
    return {items,next:rows.length>PAGE ? rows[PAGE-1].key : null};
  }

  private write(post: string, action: string, item: string, body: Form) {
    const {spaces,space} = this.library;
    return spaces.run(this.actor,"POST",["spaces",space,action,item],body,
      false,false,this.admin,undefined,false,undefined,undefined,false,post) as {id:string;rev:number};
  }

  private publish(f: Candidate) {
    const source = this.source(f.topic,f.reply);
    check(this.current(f,source),"原文、提名人权限或转载授权已变更，请重新提名",409);
    const {space} = this.library;
    const old = this.db.exec<Candidate>("SELECT * FROM forum_features WHERE post=? AND status='published'",f.post).toArray()[0];
    const title = "社区精选/"+f.title;
    check(!this.db.exec(`SELECT 1 FROM space_items WHERE space=? AND deleted=0
      AND title=? COLLATE NOCASE AND id<>?`,space,title,old?.entry ?? "").toArray().length,"精选标题已存在",409);
    const text = f.body + this.footer(f);
    check(splitDocument(text).content===text,"整理稿包含保留的文档元数据",400);
    let item: string, rev: number;
    if (old?.entry && old.revision) {
      const previous = this.db.exec<{rev:number;title:string}>(`SELECT rev,title FROM space_items
        WHERE space=? AND id=? AND deleted=0`,space,old.entry).toArray()[0];
      check(previous?.rev===old.revision,"已发布条目已更改，请重新审核",409);
      item = old.entry;
      rev = old.revision;
      if (previous.title!==title) rev = this.write(f.post,"rename",item,{title,rev}).rev;
      rev = this.write(f.post,"save",item,{text,rev}).rev;
      this.db.exec("UPDATE forum_features SET status='superseded' WHERE id=?",old.id);
    } else {
      item = this.write(f.post,"create","",{kind:"note",title,text}).id;
      rev = 1;
    }
    this.db.exec("UPDATE forum_features SET status='published',entry=?,revision=?,title='',body='' WHERE id=?",item,rev,f.id);
    this.audit("forum.publish",f.id,item+"@"+rev);
  }

  private withdraw(f: Candidate) {
    check(f.entry && f.revision,"发布记录不完整",409);
    this.write(f.post,"delete",f.entry,{rev:f.revision});
    this.db.exec("UPDATE forum_features SET status='withdrawn' WHERE id=?",f.id);
    this.audit("forum.withdraw",f.id,f.entry);
  }

  // Never restore a previously distributed copy merely because a hide is
  // reversed. A fresh license, nomination and publication are required.
  remove(topic: string, post?: string) {
    const rows = this.db.exec<Candidate>(`SELECT * FROM forum_features WHERE topic=? AND ${active}
      AND (? IS NULL OR post=?)`,topic,post ?? null,post ?? null).toArray();
    for (const f of rows) {
      if (f.status==="published") this.withdraw(f);
      else this.db.exec("UPDATE forum_features SET status='rejected',title='',body='' WHERE id=?",f.id);
    }
    if (post) this.db.exec("DELETE FROM forum_licenses WHERE post=?",post);
    else this.db.exec(`DELETE FROM forum_licenses WHERE post=? OR post IN
      (SELECT id FROM forum_replies WHERE topic=?)`,topic,topic);
  }

  review(moderation: ForumModeration, id: string, data: Form) {
    const f = this.db.exec<Candidate>(`SELECT * FROM forum_features WHERE id=? AND ${active}`,id).toArray()[0];
    check(f,"该提名已处理",409);
    moderation.requireModerator(f.board);
    // Removal still requires the publisher role and space ACL below, even
    // when general knowledge browsing has been switched off.
    if (data.action!=="withdraw") check(this.visible(),"资料不可用",404);
    const reason = short(data.reason,300);
    if (data.action==="reject") {
      check(f.status==="pending","只能退回待审提名",409);
      this.db.exec("UPDATE forum_features SET status='rejected',title='',body='' WHERE id=?",id);
    } else {
      check(this.canPublish(),"需要知识库发布权限");
      if (data.action==="publish") {
        if (f.status==="published") return {ok:true};
        this.publish(f);
      } else {
        check(data.action==="withdraw","无效的审核操作",400);
        check(f.status==="published","该提名尚未发布",409);
        this.withdraw(f);
      }
    }
    this.audit("forum.review."+data.action,id,reason);
    return {ok:true};
  }
}
