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
type Case = Omit<ForumCase,"hidden"|"canReview"|"reasons"> & { hidden:number; canReview:number; seq:number; reasons:string };

export function initModeration(db: SqlStorage) {
  const current = db.exec<{value:string}>("SELECT value FROM kv WHERE key='forum.moderation'").toArray()[0]?.value;
  if (current === "2") return;
  if (current) {
    db.exec("ALTER TABLE forum_reports ADD COLUMN reason TEXT");
    // A v1 case kept only the first reason, overwritten on hide. Preserve
    // that one reason where available without inventing additional ones.
    db.exec(`UPDATE forum_reports SET reason=(SELECT reason FROM forum_cases c WHERE c.id=case_id AND c.hidden=0)
      WHERE rowid IN (SELECT MIN(rowid) FROM forum_reports GROUP BY case_id)`);
  } else createModeration(db);
  db.exec(`CREATE INDEX forum_review_inbox ON forum_reviews(recipient,created,id);
    CREATE INDEX forum_quote_seq ON forum_replies(quote,seq) WHERE hidden=0;
    CREATE INDEX forum_active_mutes ON forum_mutes(board,until);`);
  db.exec("INSERT OR REPLACE INTO kv(key,value) VALUES('forum.moderation','2')");
}

function createModeration(db: SqlStorage) {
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
    CREATE TABLE forum_reports(case_id TEXT, reporter TEXT, reason TEXT, PRIMARY KEY(case_id,reporter));
    CREATE TABLE forum_reviews(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,recipient TEXT,
      topic TEXT,reply TEXT,created INTEGER);
    CREATE INDEX forum_reviews_recipient ON forum_reviews(recipient,seq);
    CREATE TABLE forum_follows(author TEXT, topic TEXT, since INTEGER, PRIMARY KEY(author,topic));
    CREATE TABLE forum_reads(author TEXT, notice TEXT, PRIMARY KEY(author,notice));
    CREATE TABLE forum_seen(author TEXT PRIMARY KEY, replies INTEGER, reviews INTEGER);`);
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

  boards(board?: string): ForumBoard[] {
    const rows = this.db.exec<{id:string;name:string;moderate:number;mutedUntil:number}>(`
      SELECT b.id,b.name,m.author IS NOT NULL AS moderate,COALESCE(s.until,0) AS mutedUntil
      FROM forum_boards b LEFT JOIN forum_moderators m ON m.board=b.id AND m.author=?
      LEFT JOIN forum_mutes s ON s.board=b.id AND s.uid=? AND s.until>?
      ${board == null ? "" : "WHERE b.id=?"} ORDER BY b.rowid`,
      this.author,this.actor,Date.now(),...(board == null ? [] : [board])).toArray();
    return rows.map(row=>({...row,moderate: !this.readOnly && (this.admin || (!!row.moderate && !row.mutedUntil))}));
  }

  private requireModerator(board: string) {
    check(this.boards(board)[0]?.moderate, "需要该版块的管理权限",403);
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
    if (data.enabled) check(!isAdmin(this.member(author).role),"组织管理员已有版块管理权限",409);
    const changed = this.db.exec(data.enabled
      ? "INSERT OR IGNORE INTO forum_moderators(board,author) VALUES(?,?) RETURNING 1"
      : "DELETE FROM forum_moderators WHERE board=? AND author=? RETURNING 1",board,author).toArray().length;
    if (changed) this.audit(data.enabled ? "forum.moderator.add" : "forum.moderator.remove",board,author);
    return {ok:true};
  }

  mute(board: string, data: Form) {
    this.requireModerator(board);
    const author = short(data.author,10), minutes = data.minutes, reason = reasonOf(data);
    check(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 0 && minutes <= 43200, "禁言时长无效",400);
    if (minutes === 0) {
      // A moderator may use the code recorded on the sanction or the
      // current active membership's public code. Do not link them in output.
      const mute = this.db.exec<{uid:string}>(`SELECT s.uid FROM forum_mutes s
        WHERE s.board=? AND s.until>? AND (s.author=? OR s.uid=(
          SELECT a.uid FROM forum_authors a JOIN members m ON m.user_id=a.uid
          WHERE a.id=? AND m.member_epoch=a.epoch AND m.status='active'))`,
        board,Date.now(),author,author).toArray()[0];
      check(mute,"没有有效的禁言记录",404);
      check(mute.uid!==this.actor);
      this.db.exec("DELETE FROM forum_mutes WHERE board=? AND uid=?",board,mute.uid);
    } else {
      const target = this.member(author);
      check(this.actor !== target.uid && !isAdmin(target.role));
      if (!this.admin) check(!this.db.exec("SELECT 1 FROM forum_moderators WHERE board=? AND author=?",
        board,author).toArray().length);
      // Unlike positive grants, a sanction survives leaving and rejoining.
      const changed = this.db.exec(`INSERT INTO forum_mutes(board,uid,author,until) VALUES(?,?,?,?)
        ON CONFLICT(board,uid) DO UPDATE SET author=excluded.author,until=excluded.until
        WHERE forum_mutes.until<>excluded.until RETURNING 1`,
        board,target.uid,author,Date.now()+minutes*60_000).toArray().length;
      if (!changed) return {ok:true};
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
    if (data.version!=null) check(target.version===data.version,"内容已更新，请刷新后重试",409);
    check(!this.db.exec("SELECT 1 FROM forum_authors WHERE id=? AND uid=?",target.author,this.actor).toArray().length);
    const id = target.caseId ?? randomId("case-");
    if (!target.caseId)
      this.db.exec(`INSERT INTO forum_cases(id,board,topic,reply,post,hidden,reason,created) VALUES(?,?,?,?,?,0,?,?)`,
        id,target.board,target.topic,target.reply,target.reply ?? target.topic,reason,Date.now());
    const added = this.db.exec(`INSERT OR IGNORE INTO forum_reports(case_id,reporter,reason)
      VALUES(?,?,?) RETURNING 1`,id,this.author,reason).toArray().length;
    if (added) this.audit("forum.report",id,target.board);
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
        (SELECT COUNT(*) FROM forum_reports f WHERE f.case_id=c.id) reportCount,
        (SELECT json_group_array(f.reason) FROM forum_reports f WHERE f.case_id=c.id AND f.reason IS NOT NULL) reasons,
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
    const cases = rows.slice(0,PAGE).map(({seq,hidden,canReview,reasons,...row})=>({
      ...row,hidden:!!hidden,canReview:!!canReview,reasons:JSON.parse(reasons) as string[],
    }));
    return {moderators,mutes,cases,next:rows.length>PAGE ? String(rows[PAGE-1].seq) : null};
  }

  moderate(data: Form) {
    const target = this.target(data);
    this.requireModerator(target.board);
    const {topic,reply,caseId} = target, post = reply ?? topic, action = data.action, reason = reasonOf(data);
    if (data.caseId != null) check(caseId === data.caseId,"审核项已更新，请刷新后重试",409);
    check(Number.isSafeInteger(data.version),"需要内容版本号",400);
    check(target.version === data.version,"内容已更新，请刷新后重试",409);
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
      const field = action==="lock" || action==="unlock" ? "locked" : "pinned";
      const value = Number(action==="lock" || action==="pin");
      const changed = this.db.exec(`UPDATE forum_topics SET ${field}=? WHERE id=? AND ${field}<>? RETURNING 1`,
        value,topic,value).toArray().length;
      if (!changed) return {ok:true};
    } else {
      if (action === "hide") {
        check(!target.hidden,"内容已隐藏",409);
        if (reply) {
          this.db.exec("UPDATE forum_replies SET hidden=1 WHERE id=?",reply);
          this.db.exec("UPDATE forum_topics SET accepted=NULL WHERE id=? AND accepted=?",topic,reply);
        } else this.db.exec("UPDATE forum_topics SET hidden=1 WHERE id=?",topic);
        if (caseId) {
          this.db.exec("UPDATE forum_cases SET hidden=1,reason=?,created=? WHERE id=?",reason,Date.now(),caseId);
          // A takedown acknowledgement must not lead back to hidden content.
          this.db.exec(`INSERT INTO forum_reviews(id,recipient,created)
            SELECT 'v-'||lower(hex(randomblob(16))),reporter,? FROM forum_reports WHERE case_id=?`,Date.now(),caseId);
        } else this.db.exec(`INSERT INTO forum_cases(id,board,topic,reply,post,hidden,reason,created) VALUES(?,?,?,?,?,1,?,?)`,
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
    const since = this.db.exec<{replies:number;reviews:number}>(
      "SELECT replies,reviews FROM forum_seen WHERE author=?",this.author).toArray()[0];
    const cutoff = key ? [Number(key[1]),key[2]] : [];
    const history: string[] = [];
    if (since?.replies) history.push(oldPage(replyNotices(incoming(true)),"r",!!key));
    if (since?.reviews) history.push(oldPage(reviewNotices("z.seq<=v.reviews","INDEXED BY forum_review_inbox"),"z",!!key));
    // Materialize only the tail above the last mark-all-read watermarks.
    // Page and count share that result. Older rows contribute at most one
    // indexed page per source, and are never visited to compute the count.
    const result = this.db.exec<Notice & {unread:number}>(`${viewer},
      recent AS MATERIALIZED (
        ${replyNotices(incoming(false))}
        UNION ALL ${reviewNotices("z.seq>(SELECT reviews FROM viewer)")}
      ), page AS (
        SELECT * FROM recent ${key ? "WHERE (created,id)<(?,?)" : ""}
        ${history.map(q=>"UNION ALL "+q).join(" ")}
        ORDER BY created DESC,id DESC LIMIT ${PAGE+1}
      )
      SELECT count.unread,page.* FROM (SELECT COUNT(*) unread FROM recent WHERE seen=0) count
        LEFT JOIN page ON 1 ORDER BY page.created DESC,page.id DESC`,
      this.author,since?.replies ?? 0,since?.reviews ?? 0,...cutoff,...history.flatMap(()=>cutoff)).toArray();
    const unread = result[0].unread;
    const rows = result[0].id ? result : [];
    const items = rows.slice(0,PAGE).map(({seen,unread,...row})=>({...row,read:!!seen}));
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
      const one = id.startsWith("r-") ? replyNotices("r.id=?") : reviewNotices("z.id=?");
      check(this.author && this.db.exec(viewer+" "+one,this.author,0,0,id).toArray().length, "通知不存在",404);
      this.db.exec("INSERT OR IGNORE INTO forum_reads(author,notice) VALUES(?,?)",this.author,id);
    }
    return {ok:true};
  }
}

// Select only the current membership's posts, visible quotes and subscriptions.
// The IN lookup de-duplicates replies that qualify through several paths.
const viewer = "WITH viewer AS (SELECT ? me,? replies,? reviews)";
// Start from the viewer for both sides of the watermark. Otherwise a
// member with few notifications has to scan the entire organization's inbox.
// IN de-duplicates matching paths and looks up the reply by integer primary key.
function incoming(archived: boolean) {
  const range = archived ? "r.seq<=v.replies" : "r.seq>v.replies";
  const followed = archived ? "r.seq>f.since AND r.seq<=v.replies" : "r.seq>MAX(f.since,v.replies)";
  return `r.seq IN (
    SELECT r.seq FROM viewer v CROSS JOIN forum_topics t INDEXED BY forum_mine ON t.author=v.me
      CROSS JOIN forum_replies r INDEXED BY forum_thread ON r.topic=t.id AND ${range} WHERE t.hidden=0 AND r.hidden=0
    UNION ALL SELECT r.seq FROM viewer v CROSS JOIN forum_replies q INDEXED BY forum_answers ON q.author=v.me
      CROSS JOIN forum_replies r INDEXED BY forum_quote_seq ON r.quote=q.id AND r.topic=q.topic AND ${range} WHERE q.hidden=0 AND r.hidden=0
    UNION ALL SELECT r.seq FROM viewer v CROSS JOIN forum_follows f ON f.author=v.me
      CROSS JOIN forum_replies r INDEXED BY forum_thread ON r.topic=f.topic AND ${followed} WHERE r.hidden=0
  )`;
}

// Use the same current-visibility check for recent, archived and individual
// notifications. A notice ID alone never grants access to its subject.
function replyNotices(filter: string) {
  return `SELECT r.id,t.id topic,t.title,r.id reply,r.created,
    CASE WHEN q.author=v.me THEN 'quote' WHEN t.author=v.me THEN 'reply' ELSE 'following' END kind,
    (r.seq<=v.replies OR x.notice IS NOT NULL) seen
    FROM forum_replies r CROSS JOIN forum_topics t ON t.id=r.topic CROSS JOIN viewer v
    LEFT JOIN forum_replies q ON q.id=r.quote AND q.topic=r.topic AND q.hidden=0
    LEFT JOIN forum_reads x ON x.author=v.me AND x.notice=r.id
    WHERE ${filter} AND t.hidden=0 AND r.hidden=0 AND r.author<>v.me
      AND (t.author=v.me OR q.author=v.me OR EXISTS (
        SELECT 1 FROM forum_follows f WHERE f.author=v.me AND f.topic=t.id AND f.since<r.seq))`;
}

function reviewNotices(filter: string, index = "") {
  return `SELECT z.id,z.topic,t.title,z.reply,z.created,CASE WHEN z.topic IS NULL THEN 'hidden' ELSE 'review' END kind,
    (z.seq<=v.reviews OR x.notice IS NOT NULL) seen
    FROM forum_reviews z ${index} CROSS JOIN viewer v LEFT JOIN forum_topics t ON t.id=z.topic
    LEFT JOIN forum_reads x ON x.author=v.me AND x.notice=z.id
    WHERE z.recipient=(SELECT me FROM viewer) AND ${filter} AND (z.topic IS NULL OR (t.hidden=0 AND (z.reply IS NULL OR EXISTS (
      SELECT 1 FROM forum_replies r WHERE r.id=z.reply AND r.topic=z.topic AND r.hidden=0))))`;
}

function oldPage(query: string, source: string, cursor: boolean) {
  const order = `${source}.created DESC,${source}.id DESC`;
  const cut = cursor ? `AND (${source}.created,${source}.id)<(?,?)` : "";
  return `SELECT * FROM (${query} ${cut} ORDER BY ${order} LIMIT ${PAGE+1})`;
}
