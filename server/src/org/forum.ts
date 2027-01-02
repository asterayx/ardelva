import { buildTextQuery, indexTokens, sqlSubstringSuperset } from "../rag/textSearch";
import { isAdmin, KNOWLEDGE_ID, type OrgRole } from "./model";
import { check, short, SpaceError, type Form } from "./spaceError";
import { randomId } from "./stubs";
import { ForumKnowledge, type ForumLibrary } from "./forumKnowledge";
import { ForumModeration, initModeration } from "./forumModeration";
import type { ForumDetail, ForumPage, ForumReply, ForumSettings, ForumTopic } from "./forumTypes";

const PAGE = 30;
type PostFields = "mine" | "licensed" | "canRevoke" | "feature" | "reference";
type Topic = Omit<ForumTopic, PostFields | "pinned" | "locked" | "following"> & {
  seq: number; pinned: number; locked: number; following: number;
};
type Reply = Omit<ForumReply, PostFields | "quotePreview"> & { seq: number; quotePreview: string | null };
type Member = { role: OrgRole; member_epoch: number };
const titleOf = (input: unknown, max = 120) => {
  const s = short(input, max);
  check(!/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(s), "标题包含无效字符", 400);
  return s;
};
function bodyOf(input: unknown) {
  const s = short(input, 8000);
  check(!s.includes("\0"), "正文包含无效字符", 400);
  return s;
}
function requestId(input: unknown) {
  check(typeof input === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(input), "无效的请求编号", 400);
  return input;
}

// Join the current membership at read time. No cached profile, account ID or
// email may appear in public responses, even when a member rejoins.
const authors = `JOIN forum_authors a ON a.id = p.author
  LEFT JOIN members m ON m.user_id = a.uid AND m.member_epoch = a.epoch AND m.status = 'active'`;
const postFields = `p.id,p.seq,p.created,p.body,p.version,
  CASE WHEN m.user_id IS NULL THEN '' ELSE p.author END AS author`;
const topics = `SELECT ${postFields}, p.title,p.board,p.updated,p.accepted,p.locked,p.pinned,
  EXISTS(SELECT 1 FROM forum_follows f WHERE f.author=? AND f.topic=p.id) following,
  (SELECT COUNT(*) FROM forum_replies r WHERE r.topic=p.id AND r.hidden=0) replies
  FROM forum_topics p ${authors}`;

// Construct and execute inside the Org's same synchronous transaction. The
// database is per organization. No IM group, Spaces entry or new seat is made.
export class Forum {
  private readonly member: Member;
  private readonly admin: boolean;
  private author = "";
  private fts = false;
  private knowledge?: ForumKnowledge;
  constructor(
    private db: SqlStorage,
    private org: string,
    private actor: string,
    private readOnly: boolean,
    private audit: (action: string, target: string, detail: string) => void,
    private library?: ForumLibrary,
    private deploymentAdmin = false,
  ) {
    const member = db.exec<Member>("SELECT role,member_epoch FROM members WHERE user_id=? AND status='active'", actor).toArray()[0];
    check(member, "组织不存在", 404);
    this.member = member;
    this.admin = !readOnly && isAdmin(member.role);
  }

  // Organization administrators can still moderate posts. Managing the
  // reserved Community itself also requires deployment ownership.
  private get globalAdmin() {
    return this.admin && (this.org !== KNOWLEDGE_ID || (this.member.role==="owner" && this.deploymentAdmin));
  }

  private value(key: string) {
    return this.db.exec<{value:string}>("SELECT value FROM kv WHERE key=?", key).toArray()[0]?.value;
  }

  // A disabled ordinary organization only reads a flag. Keep data on disable.
  private init() {
    const schema = this.value("forum.schema");
    if (schema) {
      this.fts = schema === "fts1";
    } else {
      this.db.exec(`CREATE TABLE IF NOT EXISTS forum_boards(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS forum_authors(
          uid TEXT NOT NULL, epoch INTEGER NOT NULL, id TEXT PRIMARY KEY, UNIQUE(uid,epoch));
        CREATE TABLE IF NOT EXISTS forum_limits(uid TEXT PRIMARY KEY, started INTEGER NOT NULL, writes INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS forum_topics(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,board TEXT NOT NULL,
          title TEXT NOT NULL,body TEXT NOT NULL,author TEXT NOT NULL,created INTEGER NOT NULL,
          updated INTEGER NOT NULL,accepted TEXT,version INTEGER NOT NULL DEFAULT 1,
          request_id TEXT NOT NULL,UNIQUE(author,request_id));
        CREATE INDEX IF NOT EXISTS forum_activity ON forum_topics(updated,id);
        CREATE INDEX IF NOT EXISTS forum_board_activity ON forum_topics(board,updated,id);
        CREATE INDEX IF NOT EXISTS forum_mine ON forum_topics(author,updated,id);
        CREATE TABLE IF NOT EXISTS forum_replies(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,topic TEXT NOT NULL,
          body TEXT NOT NULL,author TEXT NOT NULL,quote TEXT,created INTEGER NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,request_id TEXT NOT NULL,UNIQUE(author,request_id));
        CREATE INDEX IF NOT EXISTS forum_thread ON forum_replies(topic,seq);`);
      const defaults = this.org === KNOWLEDGE_ID
        ? [["qa","使用问答"],["corrections","知识勘误"],["feedback","产品反馈"]]
        : [["general","综合讨论"],["tech","技术讨论"],["sharing","经验分享"]];
      for (const [id,name] of defaults) this.db.exec("INSERT INTO forum_boards(id,name) VALUES(?,?)", id, name);
      // Isolated from both personal and team knowledge searches. Older SQLite
      // builds without contentless FTS use exact substring scans throughout.
      try {
        this.db.exec(`CREATE VIRTUAL TABLE forum_fts USING fts5(
          tokens, tokenize='ascii', content='', contentless_delete=1, detail=none)`);
        this.fts = true;
      } catch (e) {
        if (!/no such module|unrecognized option|no such tokenizer/i.test(String(e))) throw e;
      }
      this.db.exec("INSERT INTO kv(key,value) VALUES('forum.schema',?)", this.fts ? "fts1" : "scan1");
    }
    initModeration(this.db);
    this.loadIdentity();
  }

  private loadIdentity() {
    if (this.library) this.knowledge = new ForumKnowledge(this.db,this.org,this.actor,this.member.member_epoch,
      this.admin,this.library,this.audit);
    this.author = this.db.exec<{id:string}>("SELECT id FROM forum_authors WHERE uid=? AND epoch=?",
      this.actor, this.member.member_epoch).toArray()[0]?.id ?? "";
  }

  // Never allocate an identity just for opening the forum. Rotation on rejoin
  // prevents stale author rights and future subscriptions from carrying over.
  private writer() {
    if (!this.author) {
      this.author = randomId("", 10);
      this.db.exec("INSERT INTO forum_authors(uid,epoch,id) VALUES(?,?,?)", this.actor, this.member.member_epoch, this.author);
    }
    return this.author;
  }

  private limit() {
    const now = Date.now();
    const row = this.db.exec<{started:number; writes:number}>("SELECT started,writes FROM forum_limits WHERE uid=?", this.actor).toArray()[0];
    if (!row || row.started <= now - 60_000)
      this.db.exec("INSERT OR REPLACE INTO forum_limits(uid,started,writes) VALUES(?,?,1)", this.actor, now);
    else {
      check(row.writes < 12, "发言过于频繁，请稍后再试", 429);
      this.db.exec("UPDATE forum_limits SET writes=writes+1 WHERE uid=?", this.actor);
    }
  }

  private get governance() {
    return new ForumModeration(this.db, this.actor, this.author, this.admin, this.readOnly, this.audit);
  }

  private settings(enabled: boolean): ForumSettings {
    const boards = enabled ? this.governance.boards() : [];
    const knowledge = enabled ? this.knowledge?.settings() : undefined;
    if (!enabled && !this.readOnly && this.library && this.value("forum.knowledge")) this.loadIdentity();
    const withdrawals = !enabled && this.knowledge?.hasWithdrawals(this.author);
    return { enabled, boards, admin: this.globalAdmin, readOnly: this.readOnly, ...(knowledge ? {knowledge} : {}), ...(withdrawals ? {withdrawals:true} : {}) };
  }

  private addBoard(data: Form) {
    check(this.globalAdmin);
    const name = titleOf(data.name, 30);
    const boards = this.settings(true).boards;
    check(boards.length < 32, "版块数量已达上限", 409);
    check(!boards.some(b => b.name.toLowerCase() === name.toLowerCase()), "版块名称重复", 409);
    const id = randomId("b-");
    this.db.exec("INSERT INTO forum_boards(id,name) VALUES(?,?)", id, name);
    this.audit("forum.board.create", id, name);
    return this.settings(true);
  }

  private board(id: unknown): string {
    check(typeof id === "string" && this.db.exec("SELECT 1 FROM forum_boards WHERE id=?", id).toArray().length, "版块不存在", 404);
    return id;
  }

  // The two append-only sequences map to disjoint sets of positive FTS rowids.
  private index(seq: number, reply: boolean, body: string) {
    if (!this.fts) return;
    const id = 2 * seq + Number(reply);
    this.db.exec("DELETE FROM forum_fts WHERE rowid=?", id);
    this.db.exec("INSERT INTO forum_fts(rowid,tokens) VALUES(?,?)", id, indexTokens(body));
  }

  private publicTopic({seq, locked, pinned, following, ...topic}: Topic): ForumTopic {
    return {...topic, locked: !!locked, pinned: !!pinned, following: !!following, mine: !!this.author && topic.author === this.author};
  }

  private list(params: URLSearchParams): ForumPage {
    const board = params.get("board"), q = (params.get("q") ?? "").trim();
    const filter = params.get("filter") || "all", cursor = params.get("cursor");
    const where = ["p.hidden=0"];
    const args: (string|number)[] = [];
    check(q.length <= 100 && !q.includes("\0"), "无效的搜索词", 400);
    if (board) {
      where.push("p.board=?");
      args.push(this.board(board));
    }
    if (filter === "mine") {
      where.push("p.author=?");
      args.push(this.author);
    } else if (filter === "following") {
      where.push("EXISTS(SELECT 1 FROM forum_follows f WHERE f.author=? AND f.topic=p.id)");
      args.push(this.author);
    } else if (filter === "open") where.push("p.accepted IS NULL");
    else if (filter === "solved") where.push("p.accepted IS NOT NULL");
    else check(filter === "all", "无效的筛选条件", 400);
    if (cursor) {
      const key = /^(?:([01]):)?(\d{1,15}):(t-[a-z0-9]{20})$/.exec(cursor);
      check(key, "无效的分页参数", 400);
      where.push("(p.pinned,p.updated,p.id)<(?,?,?)");
      args.push(Number(key[1] ?? 0), Number(key[2]), key[3]);
    }
    if (q) {
      // FTS reduces candidates only. Recheck the authoritative title, body and
      // replies for literal matches, including punctuation and LIKE wildcards.
      const match = this.fts && buildTextQuery([q]);
      const needle = q.toLowerCase();
      if (!sqlSubstringSuperset(["title"],needle) || /[ik\u0307]/.test(needle)) {
        // SQLite lower() is ASCII-only. Keep FTS as a candidate filter and
        // stream Unicode comparisons without materializing entire post bodies.
        const hits = new Set<string>();
        for (const reply of [false,true]) {
          const fields = reply ? "topic id,'' title" : "id,title";
          const table = reply ? "forum_replies" : "forum_topics";
          const filter = match ? " AND seq IN (SELECT rowid/2 FROM forum_fts WHERE forum_fts MATCH ? AND rowid%2="+Number(reply)+")" : "";
          const superset = sqlSubstringSuperset(reply ? ["body"] : ["title","body"],needle);
          for (const row of this.db.exec<{id:string;title:string;body:string}>(
            "SELECT "+fields+",body FROM "+table+" WHERE hidden=0 AND "+(superset?.clause ?? "1")+filter,
            ...superset?.args ?? [], ...(match ? [match.all] : [])))
            if (row.title.toLowerCase().includes(needle) || row.body.toLowerCase().includes(needle)) hits.add(row.id);
        }
        where.push("p.id IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify([...hits]));
      } else {
        const candidates = (reply: boolean) => {
          if (!match) return "";
          args.push(match.all);
          return `seq IN (SELECT rowid/2 FROM forum_fts WHERE forum_fts MATCH ? AND rowid%2=${Number(reply)}) AND `;
        };
        const first = candidates(false);
        args.push(q,q);
        const rest = candidates(true);
        args.push(q);
        where.push(`p.id IN (
          SELECT id FROM forum_topics WHERE hidden=0 AND ${first}(instr(lower(title),lower(?)) OR instr(lower(body),lower(?)))
          UNION SELECT topic FROM forum_replies WHERE hidden=0 AND ${rest}instr(lower(body),lower(?)))`);
      }
    }
    const rows = this.db.exec<Topic>(`${topics} WHERE ${where.join(" AND ")}
      ORDER BY p.pinned DESC,p.updated DESC,p.id DESC LIMIT ${PAGE + 1}`, this.author, ...args).toArray();
    const end = rows[PAGE - 1];
    const page = rows.slice(0,PAGE).map(row => this.publicTopic(row));
    this.knowledge?.decorate(page);
    return {topics: page, next: rows.length > PAGE ? end.pinned + ":" + end.updated + ":" + end.id : null};
  }

  private topic(id: string): Topic {
    const topic = this.db.exec<Topic>(topics + " WHERE p.id=? AND p.hidden=0", this.author, id).toArray()[0];
    check(topic, "主题不存在", 404);
    return topic;
  }

  private detail(topic: Topic, cursor: string | null, focus:string|null): ForumDetail {
    if (!cursor && focus) {
      // A stale notification must not hide a still-visible topic. An absent,
      // hidden or unrelated focus yields no cursor, just like a first-page read.
      const prior=this.db.exec<{seq:number}>(`SELECT seq FROM forum_replies
        WHERE topic=? AND hidden=0 AND seq<=(
          SELECT seq FROM forum_replies WHERE id=? AND topic=? AND hidden=0
        ) ORDER BY seq DESC LIMIT 1 OFFSET ${PAGE}`,topic.id,focus,topic.id).toArray()[0];
      if (prior) cursor=String(prior.seq);
    }
    check(!cursor || /^\d{1,15}$/.test(cursor), "无效的分页参数", 400);
    const rows = this.db.exec<Reply>(`SELECT ${postFields},q.id AS quote,substr(q.body,1,120) quotePreview
      FROM forum_replies p ${authors} LEFT JOIN forum_replies q ON q.id=p.quote AND q.topic=p.topic AND q.hidden=0
      WHERE p.hidden=0 AND p.topic=? AND p.seq>? ORDER BY p.seq LIMIT ${PAGE + 1}`, topic.id, Number(cursor)).toArray();
    const replies = rows.slice(0,PAGE).map(({seq, quotePreview, ...r}) => ({
      ...r, mine: !!this.author && r.author === this.author, ...(quotePreview ? {quotePreview} : {}),
    }));
    const current = this.publicTopic(topic);
    this.knowledge?.decorate([current,...replies]);
    return {topic: current, replies, next: rows.length > PAGE ? String(rows[PAGE-1].seq) : null};
  }

  private postTopic(data: Form) {
    const board = this.board(data.board), title = titleOf(data.title), body = bodyOf(data.body), request = requestId(data.requestId);
    this.governance.requirePosting(board);
    const author = this.writer();
    const old = this.db.exec<{id:string;hidden:number;board:string;title:string;body:string}>(
      "SELECT id,hidden,board,title,body FROM forum_topics WHERE author=? AND request_id=?", author, request).toArray()[0];
    if (old) {
      check(!old.hidden, "主题不存在", 404);
      check(old.title === title && old.board === board && old.body === body, "请求编号已使用", 409);
      this.knowledge?.link(old.id,data.reference,true);
      return {id: old.id};
    }
    this.limit();
    const id = randomId("t-"), now = Date.now();
    const {seq} = this.db.exec<{seq:number}>(`INSERT INTO forum_topics(id,board,title,body,author,created,updated,request_id)
      VALUES(?,?,?,?,?,?,?,?) RETURNING seq`, id,board,title,body,author,now,now,request).one();
    this.knowledge?.link(id,data.reference,false);
    this.index(seq, false, title + "\n" + body);
    return {id};
  }

  private postReply(topic: Topic, data: Form) {
    this.governance.requirePosting(topic.board, topic.locked);
    const body = bodyOf(data.body), request = requestId(data.requestId);
    const quote = data.quote == null ? null : short(data.quote, 64);
    if (quote) this.reply(topic, quote);
    const author = this.writer();
    const old = this.db.exec<{id:string;hidden:number;topic:string;body:string;quote:string|null}>(
      "SELECT id,hidden,topic,body,quote FROM forum_replies WHERE author=? AND request_id=?", author, request).toArray()[0];
    if (old) {
      check(!old.hidden, "回复不存在", 404);
      check(old.topic === topic.id && old.quote === quote && old.body === body, "请求编号已使用", 409);
      this.knowledge?.link(old.id,data.reference,true);
      return {id: old.id};
    }
    this.limit();
    const id = randomId("r-"), now = Date.now();
    const {seq} = this.db.exec<{seq:number}>(`INSERT INTO forum_replies(id,topic,body,author,quote,created,request_id)
      VALUES(?,?,?,?,?,?,?) RETURNING seq`, id,topic.id,body,author,quote,now,request).one();
    this.knowledge?.link(id,data.reference,false);
    this.index(seq, true, body);
    this.db.exec("UPDATE forum_topics SET updated=? WHERE id=?", now, topic.id);
    return {id};
  }

  private reply(topic: Topic, id: string) {
    const reply = this.db.exec<{seq:number;author:string;version:number}>(
      "SELECT seq,author,version FROM forum_replies WHERE id=? AND topic=? AND hidden=0", id, topic.id).toArray()[0];
    check(reply, "回复不存在", 404);
    return reply;
  }

  private accept(topic: Topic, data: Form) {
    this.governance.requirePosting(topic.board, topic.locked);
    check(this.author && topic.author === this.author);
    const id = data.reply === null ? null : short(data.reply, 64);
    const answer = id ? this.reply(topic, id) : null;
    check(topic.version === data.topicVersion && (!answer || answer.version === data.replyVersion),
      "内容已更新，请刷新后重试", 409);
    if (id !== topic.accepted) {
      this.limit();
      this.db.exec("UPDATE forum_topics SET accepted=? WHERE id=?", id, topic.id);
    }
    return {ok:true};
  }

  private edit(topic: Topic, replyId: string | undefined, data: Form) {
    this.governance.requirePosting(topic.board, topic.locked);
    const post = replyId ? this.reply(topic, replyId) : topic;
    check(this.author && post.author === this.author);
    check(post.version === data.version, "内容已更新，请刷新后重试", 409);
    const body = bodyOf(data.body);
    this.limit();
    // An accepted answer is specific to the reviewed question and answer.
    if (replyId) {
      this.db.exec("UPDATE forum_replies SET body=?,version=version+1 WHERE id=?", body, replyId);
      this.index(post.seq, true, body);
      if (topic.accepted === replyId) this.db.exec("UPDATE forum_topics SET accepted=NULL WHERE id=?", topic.id);
    } else {
      const title = titleOf(data.title);
      this.db.exec("UPDATE forum_topics SET title=?,body=?,version=version+1,accepted=NULL WHERE id=?", title, body, topic.id);
      this.index(post.seq, false, title + "\n" + body);
    }
    return {ok:true};
  }

  run(method: string, path: string[], params: URLSearchParams, input: unknown) {
    check(input && typeof input === "object" && !Array.isArray(input), "无效请求", 400);
    const data = input as Form;
    check(!this.readOnly || method === "GET", "演示组织仅供查看", 403);
    const [section, id, action, target] = path;
    const setting = section === "settings" && path.length === 1;
    let enabled = (this.value("forum.enabled") ?? (this.org === KNOWLEDGE_ID ? "1" : "0")) === "1";
    if (setting && method === "PUT") {
      check(this.globalAdmin);
      check(typeof data.enabled === "boolean", "无效的论坛设置", 400);
      if (enabled !== data.enabled) {
        enabled = data.enabled;
        this.db.exec("INSERT OR REPLACE INTO kv(key,value) VALUES('forum.enabled',?)", enabled ? "1" : "0");
        this.audit("forum.enable", this.org, String(enabled));
      }
    }
    if (enabled) this.init();
    if (setting && (method === "GET" || method === "PUT")) return this.settings(enabled);
    // Closing discussion must not trap existing grants or published notes.
    // No general reads, new consent, nominations or publication while closed.
    if (!enabled && !this.readOnly && this.library && this.value("forum.knowledge")) {
      const list = method==="GET" && path.length===1 && section==="withdrawals";
      const revoke = method==="PUT" && path.length===3 && section==="topics" && action==="license" && data.licensed===false;
      const withdraw = method==="PUT" && path.length===2 && section==="features" && data.action==="withdraw";
      if (list || revoke || withdraw) {
        this.init();
        if (list) return this.knowledge!.withdrawals(this.author,params.get("cursor"));
        if (revoke) return this.knowledge!.license(id,this.author,data);
        return this.knowledge!.review(this.governance,id,data);
      }
    }
    check(enabled, "论坛未开启", 404);
    if (method==="POST" && data.reference!=null) check(this.knowledge,"资料不可用",404);
    if (section==="features" && this.knowledge) {
      if (path.length===1 && method==="GET") {
        const board = this.board(params.get("board"));
        this.governance.requireModerator(board);
        return this.knowledge.queue(board,params.get("cursor"));
      }
      if (path.length===1 && method==="POST") {
        this.limit();
        return this.knowledge.nominate(this.governance,data);
      }
      if (path.length===2 && method==="PUT") {
        if (data.action!=="withdraw") this.limit();
        return this.knowledge.review(this.governance,id,data);
      }
    }
    if (path.length === 1) {
      if (section === "boards" && method === "POST") return this.addBoard(data);
      if (section === "moderators" && method === "PUT") {
        check(this.globalAdmin);
        return this.governance.moderator(this.board(data.board), data);
      }
      if (section === "mutes" && method === "PUT") return this.governance.mute(this.board(data.board), data);
      if (section === "reports" && method === "POST") {
        this.limit();
        this.writer();
        return this.governance.report(data);
      }
      if (section === "moderation") {
        if (method === "GET") return this.governance.queue(this.board(params.get("board")), params.get("cursor"));
        if (method === "PUT") {
          const result = this.governance.moderate(data);
          if (data.action==="hide" && !this.knowledge && this.value("forum.knowledge"))
            check(false,"资料不可用",503);
          if (data.action==="hide") this.knowledge?.remove(short(data.topic,64),
            data.reply==null ? undefined : short(data.reply,64));
          return result;
        }
      }
      if (section === "notifications") {
        if (method === "GET") return this.governance.notifications(params.get("cursor"));
        if (method === "PUT") return this.governance.read(data);
      }
    }
    if (section === "topics") {
      if (!id && method === "GET") return this.list(params);
      if (!id && method === "POST") return this.postTopic(data);
      if (id) {
        const topic = this.topic(id);
        if (!action && method === "GET") return this.detail(topic, params.get("cursor"),params.get("reply"));
        if (!action && method === "PUT") return this.edit(topic, undefined, data);
        if (path.length===3 && action==="license" && method==="PUT" && this.knowledge) {
          // Never delay a takedown behind the posting rate limit.
          if (data.licensed!==false) this.limit();
          return this.knowledge.license(topic.id,this.author,data);
        }
        if (path.length === 3 && action === "follow" && method === "PUT") {
          this.limit();
          if (data.following===true) this.writer();
          if (!this.author && data.following===false) return {ok:true};
          return this.governance.follow(topic.id, data);
        }
        if (path.length === 3 && action === "accept" && method === "PUT") return this.accept(topic, data);
        if (path.length === 3 && action === "replies" && method === "POST") return this.postReply(topic, data);
        if (path.length === 4 && action === "replies" && method === "PUT") return this.edit(topic, target, data);
      }
    }
    throw new SpaceError("接口不存在", 404);
  }
}
