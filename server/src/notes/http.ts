import {inboxPath,organize,type Action} from "./gtd";
import type { NotesService } from "./index";
import { NoteError } from "./errors";
import { withTitle } from "./print";
import { CHAT_HEADING } from "./journal";
import { importSizeLimit } from "./importer";
import { baseName } from "./paths";

export async function handleNotesHTTP(notes: NotesService, req: Request, seg: string[], url: URL, device: string | null, session: string | null = null): Promise<Response> {
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json; charset=utf-8" } });
  const q = url.searchParams;
  const m = req.method;
  const ref = () => ({ id: q.get("id"), path: q.get("path") });
  try {
    const sub = seg[1] ?? "";
    if (!sub && m === "GET") {
      const page = notes.changes(Number(q.get("since")) || 0, Number(q.get("limit")), q.get("content") === "1");
      return json(q.has("replica") ? {...page, prefs:notes.noteSettings()} : page);
    }
    if (sub === "file") {
      if (m === "GET") {
        const r = notes.read(ref());
        return json({ note: r.note, content: r.content });
      }
      if (m === "PUT") {
        const b = await req.json() as Parameters<NotesService["saveMd"]>[0];
        // 客户端标识：登录会话（每台设备一个），网页每个标签页再带上自己的 client
        const input = { ...b, client: session ? `${session}${typeof b.client === "string" && b.client ? `:${b.client}` : ""}` : null };
        const res = await notes.saveMd(input, device);
        notes.userEdited(input, res);
        notes.notify();
        return json(res);
      }
      if (m === "DELETE") {
        const out = await notes.remove(ref(), Number(q.get("baseRev")) || null, device, q.get("emptyOnly") === "1");
        return json({ deleted: out });
      }
    }
    if (sub === "blob" && m === "PUT") {
      const type = (req.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
      return json({ note: await notes.saveBlob(q.get("path") ?? "", new Uint8Array(await req.arrayBuffer()), type, device, q.get("id"), q.has("baseRev") ? Number(q.get("baseRev")) : undefined) });
    }
    if (sub === "raw" && m === "GET") {
      const r = notes.read(ref());
      if (r.note.kind === "md") return new Response(r.content ?? "", { headers: { "content-type": "text/markdown; charset=utf-8" } });
      if (!r.blobKey) throw new NoteError("文件不存在", 404);
      // 同一个 id 的附件可以被覆盖：地址里带了当前内容的哈希（v=）才让浏览器长期缓存，
      // 否则每次带 ETag 来问一下（没变就 304，不重新下载），替换图片后不会一直显示旧图
      const etag = `"${r.note.hash}"`;
      const pinned = q.get("v") === r.note.hash;
      const cache = pinned ? "private, max-age=31536000, immutable" : "private, no-cache";
      if (q.has("hash") && q.get("hash") !== r.note.hash) throw new NoteError("文件已更新",409);
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag, "cache-control": cache } });
      // Ignore unsupported units and multipart ranges, serving the full representation.
      const pair = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.get("range")?.trim() ?? "");
      let range: {offset:number;length:number} | undefined;
      if (pair && (pair[1] || pair[2])) {
        const size = r.note.size;
        const offset = pair[1] ? Number(pair[1]) : Math.max(0,size-Number(pair[2]));
        const end = pair[1] && pair[2] ? Math.min(size-1,Number(pair[2])) : size-1;
        if (offset > end)
          return new Response(null,{status:416,headers:{"content-range":"bytes */"+size}});
        range = {offset,length:end-offset+1};
      }
      const obj = await notes.readBlob(r.blobKey,range);
      if (!obj) throw new NoteError("文件不存在", 404);
      const type = obj.httpMetadata?.contentType ?? "application/octet-stream";
      const inline = /^image\/|^application\/pdf$|^audio\/|^video\//.test(type) && q.get("download") !== "1";
      return new Response(obj.body, {
        status:range ? 206 : 200,
        headers: {
          "accept-ranges":"bytes",
          ...(range ? {"content-range":"bytes "+range.offset+"-"+(range.offset+range.length-1)+"/"+r.note.size,"content-length":String(range.length)} : {}),
          "content-type": type,
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(baseName(r.note.path))}`,
          "content-security-policy": "sandbox", "x-content-type-options": "nosniff",
          "cache-control": cache,
          etag,
        },
      });
    }
    if (sub === "pdf" && m === "GET") {
      // 旧版客户端：同步等生成完（新版用下面的 pdf-export 后台任务）
      const r = notes.read(ref());
      if (r.note.kind !== "md" || r.content == null) throw new NoteError("只能导出 Markdown 笔记");
      if (!notes.pdfEnabled) throw new NoteError("服务器没有启用沙盒，不能生成 PDF", 503);
      const out = await notes.renderPdf(r.note.id, r.content).catch((e) => { throw new NoteError(e instanceof Error ? e.message : String(e), 502); });
      return new Response(out.pdf, {
        headers: {
          "content-type": "application/pdf", "cache-control": "no-store",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(out.name)}`,
        },
      });
    }
    if (sub === "pdf-export") {
      // 后台导出 PDF：POST 提交（马上返回任务），GET ?id=<笔记> 查最近一次，GET /<任务>/file 下载
      const ex = notes.pdfExports;
      if (!ex) throw new NoteError("服务器没有启用沙盒，不能生成 PDF", 503);
      if (m === "POST" && !seg[2]) {
        const b = await req.json<{ id?: string; path?: string; force?: boolean; revisions?: Record<string,number> }>();
        const brand = await notes.currentPdfBrandKey();
        if (b.revisions && !notes.matchesVersions(b.revisions)) throw new NoteError("文件已变化，请同步后重试",409);
        const r = notes.read({ id: b.id ?? null, path: b.path ?? null });
        if (r.note.kind !== "md" || r.content == null) throw new NoteError("只能导出 Markdown 笔记");
        const job = ex.submit({ id: r.note.id, path: r.note.path, title: withTitle(r.content, r.note.path).title, content: r.content, hash: r.note.hash },
          req.headers.get("x-session-id"), b.force === true, brand);
        return json({ job });
      }
      if (m === "GET" && !seg[2]) return json({ job: ex.latest(q.get("id") ?? notes.read(ref()).note.id, await notes.currentPdfBrandKey()) });
      if (m === "GET" && seg[3] === "file") {
        const f = await ex.file(seg[2]);
        if (!f) throw new NoteError("PDF 不存在或已过期，请重新导出", 404);
        return new Response(f.body, {
          headers: {
            "content-type": "application/pdf", "content-length": String(f.size), "cache-control": "private, no-store",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
          },
        });
      }
    }
    if (sub === "folder-icon" && m === "POST") {
      const b = await req.json<{ path?: string; icon?: string | null }>();
      return json({ note: notes.setFolderIcon(b.path ?? "", b.icon ?? null, device) });
    }
    if(sub==="reading" && (m==="GET" || m==="POST")) {
      if(m==="GET")return json(notes.reading(q.get("id")??"",q.get("hash")??""));
      const b=await req.json<{id:string;hash:string;change:import("./reading").ReadingChange}>();
      if(!b || typeof b.id!=="string" || typeof b.hash!=="string" || !b.change) throw new NoteError("阅读记录无效");
      return json(notes.reading(b.id,b.hash,b.change));
    }
    if (sub === "brief" && m === "POST") {
      const b = await req.json<{id: string; hash: string; lang?: string; retry?: boolean}>();
      if (typeof b.id !== "string" || typeof b.hash !== "string") throw new NoteError("缺少文件版本");
      return json(await notes.documentBrief(b.id, b.hash, b.lang === "en", b.retry === true));
    }
    if (sub === "import" && m === "POST") {
      // 导入文档：请求体是文件本身（.md、.docx 或 .zip），?name=文件名&folder=导入到的文件夹
      const len = Number(req.headers.get("content-length")) || 0;
      const limit = importSizeLimit(q.get("name") ?? "");
      if (len > limit) throw new NoteError(`文件超过 ${limit / 1024 / 1024} MiB`, 413);
      return json(await notes.importFile(q.get("name") ?? "", new Uint8Array(await req.arrayBuffer()), q.get("folder") ?? "", device, q.get("direct") === "1"));
    }
    if (sub === "dir" && m === "POST") {
      const b = await req.json<{ path?: string; id?: string }>();
      return json({ note: notes.mkdir(b.path ?? "", device, b.id) });
    }
    if (sub === "move" && m === "POST") {
      const b = await req.json<{ id?: string; from?: string; to?: string; baseRev?: number }>();
      return json(await notes.move({ id: b.id, from: b.from, baseRev: b.baseRev }, b.to ?? "", device));
    }
    if (sub === "backlinks" && m === "GET") return json(notes.backlinks(q.get("path") ?? ""));
    if (sub === "mentions" && m === "GET") return json(notes.unlinkedMentions(q.get("path") ?? ""));
    if (sub === "export" && m === "GET") {
      const fmt = (seg[2] ?? "").toLowerCase();
      if (fmt === "docx") {
        const out = notes.exportDocx(ref());
        return new Response(out.data, {
          headers: {
            "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "cache-control": "no-store",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(out.name)}`,
          },
        });
      }
      if (fmt === "zip") {
        const out = await notes.exportZip(ref());
        return new Response(out.data, {
          headers: {
            "content-type": "application/zip",
            "cache-control": "no-store",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(out.name)}`,
            ...(out.missing?.length ? { "x-export-missing": encodeURIComponent(out.missing.join(",")) } : {}),
          },
        });
      }
    }
    if (sub === "search" && m === "GET") return json(notes.search(q.get("q") ?? "", Math.min(Number(q.get("limit")) || 20, 100)));
    if (sub === "tags" && m === "GET") return json(notes.tags());
    if (sub === "trash") {
      const act = seg[2] ?? "";
      if (!act && m === "GET") { await notes.purgeExpired(); return json(notes.trash()); }
      if (!act && m === "DELETE") return json(await notes.purge());
      if (act === "file" && m === "GET") return json(notes.trashContent(q.get("id") ?? ""));
      if (act === "restore" && m === "POST") {
        const b = await req.json<{ ids?: string[] }>();
        return json(await notes.restore(Array.isArray(b.ids) ? b.ids.map(String) : [], device));
      }
      if (act === "purge" && m === "POST") {
        const b = await req.json<{ ids?: string[] }>();
        return json(await notes.purge(Array.isArray(b.ids) ? b.ids.map(String) : []));
      }
    }
    if (sub === "today" && m === "POST") return json({ note: await notes.ensureToday(device) });
    if (sub === "journal" && seg[2] === "chats" && m === "GET") return json(notes.journalChats(q.get("id") ?? ""));
    if (sub === "journal" && m === "POST") {
      const b = await req.json<{ text?: string }>();
      // 首页说的话：记进「随心聊」（「随手记」留给用户自己写）
      const res = await notes.jot(String(b.text ?? ""), device, CHAT_HEADING);
      notes.notify();
      return json(res);
    }
    if (sub === "seed-templates" && m === "POST") return json(await notes.seedTemplates(device, q.get("restore") === "1"));
    if (sub === "pages" && m === "GET") return json({ today: notes.today(), exclude: [notes.noteSettings().templateFolder, notes.folder("skills")], pages: notes.pageIndex() });
    if (sub === "types" && m === "GET") return json({ types: notes.pageTypes() });
    if (sub === "tasks") {
      const act = seg[2] ?? "";
      if (!act && m === "GET") {
        const all = notes.allTasks();
        return json({ today: notes.today(), tasks: q.get("all") === "1" ? all : all.filter((t) => !t.done && !t.cancelled) });
      }
      if (act === "add" && m === "POST") {
        const b = await req.json<{ text?: unknown; due?: unknown; defaultDue?: unknown; items?: unknown }>();
        const res = b.items !== undefined ? await notes.addPlannedTasks(b.items, device) : await notes.addTask(String(b.text ?? ""), typeof b.due === "string" && b.due ? b.due : null, device,
          typeof b.defaultDue === "string" && b.defaultDue ? b.defaultDue : null);
        notes.notify();
        return json(res);
      }
      if(act==="organize"&&m==="POST"){
        const a=await req.json<Action>();
        const path=a.id?undefined:inboxPath(a);
        const r=notes.find(a.id?{id:a.id}:{path});
        if(a.id&&!r||r&&(r.deleted||r.kind!=="md"))throw new NoteError("笔记不存在",404);
        const content=organize(r?.content??"",a);
        const result=await notes.saveMd({id:r?.id,path:r?.path??path!,baseRev:r?.rev??0,content},device,()=>{
          if(!r&&notes.occupied(path!))throw new NoteError("笔记已变化，请刷新",409);
        });
        notes.notify();return json(result);
      }
      if (act === "undo" && m === "POST") {
        const res = await notes.undoTask(await req.json(), device);
        notes.notify();
        return json(res);
      }
      if (act === "toggle" && m === "POST") {
        const res = await notes.toggleTaskIn(await req.json(), device);
        notes.notify();
        return json(res);
      }
      if (act === "date" && m === "POST") {
        const res = await notes.setTaskDateIn(await req.json(), device);
        notes.notify();
        return json(res);
      }
      if (act === "feed") {
        if (m === "GET") { return json({ url: notes.taskFeedURL() }); }
        if (m === "POST") return json({ url: notes.resetFeed(url.origin) });
        if (m === "DELETE") { notes.deleteTaskFeed(); return json({ url: null }); }
      }
    }
    if (sub === "revisions" && m === "GET") {
      const id = q.get("id") ?? "";
      const rev = Number(q.get("rev"));
      if (rev) {
        const c = notes.revision(id, rev);
        return c === null ? json({ error: "这个版本不存在" }, 404) : json({ rev, content: c });
      }
      return json(notes.revisions(id));
    }
    // 存一个附件（自动起不重复的名字，同样内容不重复存）：?filename= + 文件内容；或 JSON { key, filename } 复制对话里生成的文件
    if (sub === "attach" && m === "POST") {
      const type = (req.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
      if (type === "application/json") {
        const b = await req.json<{ key?: string; filename?: string }>();
        const name = await notes.copyChatFile(String(b.key ?? ""), String(b.filename ?? "文件"), device);
        if (!name) throw new NoteError("文件不存在", 404);
        return json({ name });
      }
      return json({ name: await notes.storeAttachment(new Uint8Array(await req.arrayBuffer()), q.get("filename") ?? "文件", type, device) });
    }
    if (sub === "clip" && m === "POST") {
      const b = await req.json<{ convId?: string; markdown?: string; title?: string; folder?: string; appendTo?: string }>();
      return json(await notes.clip({ ...b, markdown: String(b.markdown ?? "") }, device));
    }
    if (sub === "chat-files" && m === "POST") {
      const b = await req.json<{ convId?: string; messageId?: string }>();
      return json({ names: await notes.chatFilesToNotes(String(b.convId ?? ""), String(b.messageId ?? ""), device) });
    }
    if (sub === "from-chat" && m === "POST") {
      const res = await notes.fromChat(await req.json(), device);
      notes.notify();
      return json(res);
    }
    return json({ error: "接口不存在" }, 404);
  } catch (e) {
    if (e instanceof NoteError) return json({ error: e.message, ...e.extra }, e.status);
    if (e instanceof SyntaxError) return json({ error: "请求格式不对" }, 400);
    throw e;
  }
}
