import { isAdmin, type OrgRole } from "./model";
import { check, short, type Form } from "./spaceError";
import { randomId } from "./stubs";
import type { ForumBoard, ForumCase, ForumNotice, ForumNotifications, ForumQueue } from "./forumTypes";

const PAGE = 30;
const reasonOf = (data: Form) => short(data.reason, 300);

type Target = {
  topic: string; board: string; reply: string|null; author: string;
  hidden: number; version: number; caseId: string|null;
};
type Notice = Omit<ForumNotice,"read"> & { seen:number };
type Case = Omit<ForumCase,"hidden"|"canReview"> & { hidden:number; canReview:number; seq:number };

export function initModeration(db: SqlStorage) {
  if (db.exec("SELECT 1 FROM kv WHERE key='forum.moderation'").toArray().length) return;
  // Migrated together with the marker in the caller's synchronous transaction.
  db.exec("ALTER TABLE forum_topics ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE forum_topics ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE forum_topics ADD COLUMN locked INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE forum_replies ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  db.exec(`CREATE INDEX forum_visible ON forum_topics(hidden,pinned,updated,id);
    CREATE INDEX forum_board_visible ON forum_topics(board,hidden,pinned,updated,id);
    CREATE INDEX forum_answers ON forum_replies(author,hidden);
    CREATE INDEX forum_quotes ON forum_replies(quote,topic);
    CREATE TABLE forum_moderators(board TEXT, author TEXT, PRIMARY KEY(board,author));
    CREATE TABLE forum_mutes(board TEXT, uid TEXT, author TEXT, until INTEGER, PRIMARY KEY(board,uid));
    CREATE TABLE forum_cases(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,board TEXT,topic TEXT,
      reply TEXT,post TEXT UNIQUE,hidden INTEGER,reason TEXT,created INTEGER);
    CREATE INDEX forum_pending ON forum_cases(board,seq);
    CREATE TABLE forum_reports(case_id TEXT, reporter TEXT, PRIMARY KEY(case_id,reporter));
    CREATE TABLE forum_reviews(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,recipient TEXT,
      topic TEXT,reply TEXT,created INTEGER);
    CREATE INDEX forum_reviews_recipient ON forum_reviews(recipient,seq);
    CREATE TABLE forum_follows(author TEXT, topic TEXT, since INTEGER, PRIMARY KEY(author,topic));
    CREATE TABLE forum_reads(author TEXT, notice TEXT, PRIMARY KEY(author,notice));
    CREATE TABLE forum_seen(author TEXT PRIMARY KEY, replies INTEGER, reviews INTEGER);`);
  db.exec("INSERT INTO kv(key,value) VALUES('forum.moderation','1')");
}

// The caller supplies the organization-local, tenure-bound public author ID.
// Never put a user ID, reporter ID or private profile in a public response.
export class ForumModeration {
  constructor(
    private db: SqlStorage,
    private actor: string,
    private author: string,
    private admin: boolean,
    private readOnly: boolean,
    private audit: (action: string, target: string, detail: string) => void,
  ) {}

  boards(): ForumBoard[] {
    const rows = this.db.exec<{id:string;name:string;moderate:number;mutedUntil:number}>(`
      SELECT b.id,b.name,m.author IS NOT NULL AS moderate,COALESCE(s.until,0) AS mutedUntil
      FROM forum_boards b LEFT JOIN forum_moderators m ON m.board=b.id AND m.author=?
      LEFT JOIN forum_mutes s ON s.board=b.id AND s.uid=? AND s.until>? ORDER BY b.rowid`,
      this.author,this.actor,Date.now()).toArray();
    return rows.map(row=>({...row,moderate: !this.readOnly && (this.admin || !!row.moderate)}));
  }

  private requireModerator(board: string) {
    check(!this.readOnly && (this.admin || this.db.exec(
      "SELECT 1 FROM forum_moderators WHERE board=? AND author=?",board,this.author).toArray().length),
      "需要该版块的管理权限",403);
  }

  requirePosting(board: string, locked = 0) {
    check(!locked, "主题已锁定", 403);
    check(!this.db.exec("SELECT 1 FROM forum_mutes WHERE board=? AND uid=? AND until>?",
      board,this.actor,Date.now()).toArray().length, "此版块已暂时限制发言", 403);
  }

  private member(author: string) {
    const member = this.db.exec<{uid:string;role:OrgRole}>(`
      SELECT a.uid,m.role FROM forum_authors a JOIN members m
      ON m.user_id=a.uid AND m.member_epoch=a.epoch AND m.status='active' WHERE a.id=?`,author).toArray()[0];
    check(member,"成员代号不存在",404);
    return member;
  }

  moderator(board: string, data: Form) {
    check(this.admin);
    const author = short(data.author, 10);
    check(typeof data.enabled === "boolean", "无效的版主设置",400);
    if (data.enabled) {
      check(!isAdmin(this.member(author).role),"组织管理员已有版块管理权限",409);
      this.db.exec("INSERT OR IGNORE INTO forum_moderators(board,author) VALUES(?,?)",board,author);
    } else this.db.exec("DELETE FROM forum_moderators WHERE board=? AND author=?",board,author);
    this.audit(data.enabled ? "forum.moderator.add" : "forum.moderator.remove",board,author);
    return {ok:true};
  }

  mute(board: string, data: Form) {
    this.requireModerator(board);
    const author = short(data.author,10), minutes = data.minutes, reason = reasonOf(data);
    check(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 0 && minutes <= 43200, "禁言时长无效",400);
    if (minutes === 0) {
      check(!this.db.exec("SELECT 1 FROM forum_mutes WHERE board=? AND author=? AND uid=?",
        board,author,this.actor).toArray().length);
      this.db.exec("DELETE FROM forum_mutes WHERE board=? AND author=?",board,author);
    } else {
      const target = this.member(author);
      check(this.actor !== target.uid && !isAdmin(target.role));
      if (!this.admin) check(!this.db.exec("SELECT 1 FROM forum_moderators WHERE board=? AND author=?",
        board,author).toArray().length);
      // Unlike positive grants, a sanction survives leaving and rejoining.
      this.db.exec("INSERT OR REPLACE INTO forum_mutes(board,uid,author,until) VALUES(?,?,?,?)",
        board,target.uid,author,Date.now()+minutes*60_000);
    }
    this.audit(minutes ? "forum.mute" : "forum.unmute",board,author+" · "+minutes+" · "+reason);
    return {ok:true};
  }

  private target(data: Form) {
    const topic = short(data.topic,64), reply = data.reply == null ? null : short(data.reply,64);
    const target = this.db.exec<Target>(`
      SELECT t.id topic,t.board,r.id reply,COALESCE(r.author,t.author) author,
        COALESCE(r.version,t.version) version,COALESCE(r.hidden,t.hidden) hidden,c.id caseId
      FROM forum_topics t LEFT JOIN forum_replies r ON r.topic=t.id AND r.id=?
      LEFT JOIN forum_cases c ON c.post=COALESCE(r.id,t.id)
      WHERE t.id=? AND (? IS NULL OR (r.id IS NOT NULL AND t.hidden=0))`,reply,topic,reply).toArray()[0];
    check(target, "主题或回复不存在",404);
    return target;
  }

  report(data: Form) {
    const target = this.target(data), reason = reasonOf(data);
    check(!target.hidden,"主题或回复不存在",404);
    check(!this.db.exec("SELECT 1 FROM forum_authors WHERE id=? AND uid=?",target.author,this.actor).toArray().length);
    const id = target.caseId ?? randomId("case-");
    if (!target.caseId)
      this.db.exec(`INSERT INTO forum_cases(id,board,topic,reply,post,hidden,reason,created) VALUES(?,?,?,?,?,0,?,?)`,
        id,target.board,target.topic,target.reply,target.reply ?? target.topic,reason,Date.now());
    this.db.exec("INSERT OR IGNORE INTO forum_reports(case_id,reporter) VALUES(?,?)",id,this.author);
    return {ok:true};
  }

  queue(board: string, cursor: string|null): ForumQueue {
    this.requireModerator(board);
    check(!cursor || /^\d{1,15}$/.test(cursor),"无效的分页参数",400);
    const moderators = this.db.exec<{author:string}>(`
      SELECT g.author FROM forum_moderators g JOIN forum_authors a ON a.id=g.author
      JOIN members m ON m.user_id=a.uid AND m.member_epoch=a.epoch AND m.status='active'
      WHERE g.board=? ORDER BY g.author`,board).toArray().map(row=>row.author);
    const mutes = this.db.exec<{author:string;until:number}>(`
      SELECT author,until FROM forum_mutes WHERE board=? AND until>? ORDER BY until`,board,Date.now()).toArray();
    const rows = this.db.exec<Case>(`
      SELECT c.seq,c.id,c.topic,c.reply,t.title,c.reason,c.created,c.hidden,
        COALESCE(r.body,t.body) body,COALESCE(r.version,t.version) version,
        CASE WHEN m.user_id IS NULL THEN '' ELSE a.id END author,
        a.uid<>? AND NOT EXISTS(SELECT 1 FROM forum_reports f JOIN forum_authors x ON x.id=f.reporter
          WHERE f.case_id=c.id AND x.uid=?) canReview
      FROM forum_cases c JOIN forum_topics t ON t.id=c.topic
      LEFT JOIN forum_replies r ON r.id=c.reply AND r.topic=t.id
      JOIN forum_authors a ON a.id=COALESCE(r.author,t.author)
      LEFT JOIN members m ON m.user_id=a.uid AND m.member_epoch=a.epoch AND m.status='active'
      WHERE c.board=? AND c.seq>? AND (c.reply IS NULL OR (r.id IS NOT NULL AND t.hidden=0))
      ORDER BY c.seq LIMIT ${PAGE + 1}`,this.actor,this.actor,board,Number(cursor)).toArray();
    const cases = rows.slice(0,PAGE).map(({seq,hidden,canReview,...row})=>({...row,hidden:!!hidden,canReview:!!canReview}));
    return {moderators,mutes,cases,next:rows.length>PAGE ? String(rows[PAGE-1].seq) : null};
  }

  moderate(data: Form) {
    const target = this.target(data);
    this.requireModerator(target.board);
    const {topic,reply,caseId} = target, post = reply ?? topic, action = data.action, reason = reasonOf(data);
    if (data.caseId != null) check(caseId === data.caseId,"审核项已更新，请刷新后重试",409);
    if (data.version != null) check(target.version === data.version,"内容已更新，请刷新后重试",409);
    const topicAction = action === "lock" || action === "unlock" || action === "pin" || action === "unpin";
    if (!topicAction || caseId) {
      // Compare account identities internally, so a new membership cannot
      // adjudicate a former tenure's own post or report.
      check(!this.db.exec("SELECT 1 FROM forum_authors WHERE id=? AND uid=?",target.author,this.actor).toArray().length);
      if (caseId) check(!this.db.exec(`SELECT 1 FROM forum_reports r JOIN forum_authors a ON a.id=r.reporter
        WHERE r.case_id=? AND a.uid=?`,caseId,this.actor).toArray().length);
    }
    if (topicAction) {
      check(!reply && !target.hidden, "请选择可见主题",400);
      if (action === "lock" || action === "unlock")
        this.db.exec("UPDATE forum_topics SET locked=? WHERE id=?",Number(action==="lock"),topic);
      else this.db.exec("UPDATE forum_topics SET pinned=? WHERE id=?",Number(action==="pin"),topic);
    } else {
      if (action === "hide") {
        check(!target.hidden,"内容已隐藏",409);
        if (reply) {
          this.db.exec("UPDATE forum_replies SET hidden=1 WHERE id=?",reply);
          this.db.exec("UPDATE forum_topics SET accepted=NULL WHERE id=? AND accepted=?",topic,reply);
        } else this.db.exec("UPDATE forum_topics SET hidden=1 WHERE id=?",topic);
        if (caseId) this.db.exec("UPDATE forum_cases SET hidden=1,reason=?,created=? WHERE id=?",reason,Date.now(),caseId);
        else this.db.exec(`INSERT INTO forum_cases(id,board,topic,reply,post,hidden,reason,created) VALUES(?,?,?,?,?,1,?,?)`,
          randomId("case-"),target.board,topic,reply,post,reason,Date.now());
      } else {
        check(action === "dismiss" || action === "restore","无效的审核操作",400);
        check(caseId && caseId===data.caseId && !!target.hidden === (action==="restore"),"审核项已更新，请刷新后重试",409);
        if (action==="restore") {
          if (reply) this.db.exec("UPDATE forum_replies SET hidden=0 WHERE id=?",reply);
          else this.db.exec("UPDATE forum_topics SET hidden=0 WHERE id=?",topic);
        }
        this.db.exec(`INSERT INTO forum_reviews(id,recipient,topic,reply,created)
          SELECT 'v-'||lower(hex(randomblob(16))),reporter,?,?,? FROM forum_reports WHERE case_id=?`,
          topic,reply,Date.now(),caseId);
        this.db.exec("DELETE FROM forum_reports WHERE case_id=?",caseId);
        this.db.exec("DELETE FROM forum_cases WHERE id=?",caseId);
      }
      if (reply) this.db.exec(`UPDATE forum_topics SET updated=COALESCE(
        (SELECT MAX(created) FROM forum_replies WHERE topic=? AND hidden=0),created) WHERE id=?`,topic,topic);
    }
    this.audit("forum."+action,post,reason);
    return {ok:true};
  }

  follow(topic: string, data: Form) {
    check(typeof data.following === "boolean","无效的关注设置",400);
    if (data.following) this.db.exec(`INSERT OR IGNORE INTO forum_follows(author,topic,since)
      VALUES(?,?,(SELECT COALESCE(MAX(seq),0) FROM forum_replies))`,this.author,topic);
    else this.db.exec("DELETE FROM forum_follows WHERE author=? AND topic=?",this.author,topic);
    return {ok:true};
  }

  notifications(cursor: string|null): ForumNotifications {
    const key = cursor && /^(\d{1,15}):([rv]-[a-z0-9]{20,32})$/.exec(cursor);
    check(!cursor || key,"无效的分页参数",400);
    if (!this.author) return {items:[],unread:0,next:null};
    const rows = this.db.exec<Notice>(notices + ` SELECT * FROM notices
      ${key ? "WHERE (created,id)<(?,?)" : ""} ORDER BY created DESC,id DESC LIMIT ${PAGE + 1}`,
      this.author,...(key ? [Number(key[1]),key[2]] : [])).toArray();
    const unread = this.db.exec<{n:number}>(notices+" SELECT COUNT(*) n FROM notices WHERE seen=0",this.author).one().n;
    const items = rows.slice(0,PAGE).map(({seen,...row})=>({...row,read:!!seen}));
    const last = rows[PAGE-1];
    return {items,unread,next:rows.length > PAGE ? last.created+":"+last.id : null};
  }

  read(data: Form) {
    if (data.all === true) {
      if (this.author) {
        this.db.exec(`INSERT OR REPLACE INTO forum_seen(author,replies,reviews)
          VALUES(?,(SELECT COALESCE(MAX(seq),0) FROM forum_replies),(SELECT COALESCE(MAX(seq),0) FROM forum_reviews))`,this.author);
        this.db.exec("DELETE FROM forum_reads WHERE author=?",this.author);
      }
    } else {
      const id = short(data.id,64);
      check(this.author && this.db.exec(notices+" SELECT 1 FROM notices WHERE id=?",this.author,id).toArray().length,
        "通知不存在",404);
      this.db.exec("INSERT OR IGNORE INTO forum_reads(author,notice) VALUES(?,?)",this.author,id);
    }
    return {ok:true};
  }
}

// Derive notifications from visible posts at read time. This avoids both
// per-follower writes and stale content after a hide, unfollow or rejoin.
// UNION de-duplicates a quote that also qualifies as a reply or a follow.
const notices = `WITH viewer AS (SELECT ? AS me), incoming(id) AS (
    SELECT r.id FROM viewer v JOIN forum_topics t ON t.author=v.me
      JOIN forum_replies r ON r.topic=t.id WHERE t.hidden=0
    UNION SELECT r.id FROM viewer v JOIN forum_replies q ON q.author=v.me
      JOIN forum_replies r ON r.quote=q.id AND r.topic=q.topic WHERE q.hidden=0
    UNION SELECT r.id FROM viewer v JOIN forum_follows f ON f.author=v.me
      JOIN forum_replies r ON r.topic=f.topic AND r.seq>f.since
  ), notices AS (
    SELECT r.id,t.id topic,t.title,r.id reply,r.created,
      CASE WHEN q.author=v.me THEN 'quote' WHEN t.author=v.me THEN 'reply' ELSE 'following' END kind,
      (r.seq<=COALESCE(s.replies,0) OR x.notice IS NOT NULL) seen
    FROM incoming i JOIN forum_replies r ON r.id=i.id JOIN forum_topics t ON t.id=r.topic CROSS JOIN viewer v
    LEFT JOIN forum_replies q ON q.id=r.quote AND q.topic=r.topic AND q.hidden=0
    LEFT JOIN forum_reads x ON x.author=v.me AND x.notice=r.id LEFT JOIN forum_seen s ON s.author=v.me
    WHERE t.hidden=0 AND r.hidden=0 AND r.author<>v.me
    UNION ALL SELECT z.id,z.topic,t.title,z.reply,z.created,'review',
      (z.seq<=COALESCE(s.reviews,0) OR x.notice IS NOT NULL)
    FROM viewer v JOIN forum_reviews z ON z.recipient=v.me JOIN forum_topics t ON t.id=z.topic
    LEFT JOIN forum_reads x ON x.author=v.me AND x.notice=z.id LEFT JOIN forum_seen s ON s.author=v.me
    WHERE t.hidden=0 AND (z.reply IS NULL OR EXISTS (
      SELECT 1 FROM forum_replies r WHERE r.id=z.reply AND r.topic=z.topic AND r.hidden=0))
  )`;
