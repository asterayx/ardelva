import { api } from "./api";
import type { ForumSettings, ForumPage, ForumDetail } from "../../src/org/forumTypes";

export type { ForumSettings, ForumPage, ForumDetail, ForumTopic, ForumReply, ForumBoard } from "../../src/org/forumTypes";

export type ForumQuery = {
  filter: "all" | "open" | "solved" | "mine";
  board: string;
  q: string;
};

export function forumQuery(search: string): ForumQuery {
  const params = new URLSearchParams(search);
  const filter = params.get("filter");
  return {
    filter: filter === "open" || filter === "solved" || filter === "mine" ? filter : "all",
    board: params.get("board") ?? "",
    q: (params.get("q") ?? "").trim().slice(0, 100),
  };
}

export function forumSearch(query?: Partial<ForumQuery>, cursor = "") {
  const p = new URLSearchParams();
  if (query?.filter && query.filter !== "all") p.set("filter", query.filter);
  if (query?.board) p.set("board", query.board);
  if (query?.q) p.set("q", query.q);
  if (cursor) p.set("cursor", cursor);
  return p.size ? "?" + p.toString() : "";
}

type Saved = { id: string };
type Changed = { ok: true };

export function forumAPI(org: string) {
  const path = "/o/" + encodeURIComponent(org) + "/forum";
  const topic = (id: string) => path + "/topics/" + encodeURIComponent(id);
  return {
    settings: (signal: AbortSignal) => api<ForumSettings>("GET", path + "/settings", undefined, {signal}),
    enable: (enabled: boolean) => api<ForumSettings>("PUT", path + "/settings", {enabled}),
    addBoard: (name: string) => api<ForumSettings>("POST", path + "/boards", {name}),
    list: (query: ForumQuery, cursor: string, signal: AbortSignal) =>
      api<ForumPage>("GET", path + "/topics" + forumSearch(query,cursor), undefined, {signal}),
    detail: (id: string, cursor: string, signal: AbortSignal) =>
      api<ForumDetail>("GET", topic(id) + forumSearch(undefined,cursor), undefined, {signal}),
    create: (board: string, title: string, body: string, requestId: string) =>
      api<Saved>("POST", path + "/topics", {board,title,body,requestId}),
    reply: (id: string, body: string, requestId: string, quote?: string) =>
      api<Saved>("POST", topic(id) + "/replies", {body,quote,requestId}),
    accept: (id: string, topicVersion:number, reply: string | null, replyVersion:number) =>
      api<Changed>("PUT", topic(id) + "/accept", {reply,topicVersion,replyVersion}),
    editTopic: (id: string, version: number, title: string, body: string) =>
      api<Changed>("PUT", topic(id), {title,body,version}),
    editReply: (id: string, reply: string, version: number, body: string) =>
      api<Changed>("PUT", topic(id) + "/replies/" + encodeURIComponent(reply), {body,version}),
  };
}

export type ForumAPI = ReturnType<typeof forumAPI>;
