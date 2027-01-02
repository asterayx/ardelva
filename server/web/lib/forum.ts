import { api } from "./api";
import type { ForumSettings, ForumPage, ForumDetail, ForumAction, ForumNotifications, ForumQueue, ForumFeatures } from "../../src/org/forumTypes";

export type { ForumSettings, ForumPage, ForumDetail, ForumTopic, ForumReply, ForumBoard } from "../../src/org/forumTypes";

export type ForumQuery = {
  filter: "all" | "open" | "solved" | "mine" | "following";
  board: string;
  q: string;
};

export function forumQuery(search: string): ForumQuery {
  const params = new URLSearchParams(search);
  const filter = params.get("filter");
  return {
    filter: filter === "open" || filter === "solved" || filter === "mine" || filter === "following" ? filter : "all",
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
    detail: (id: string, cursor: string, signal: AbortSignal, focus:string|null) =>
      api<ForumDetail>("GET", topic(id) + (focus && !cursor ? "?reply="+encodeURIComponent(focus) : forumSearch(undefined,cursor)), undefined, {signal}),
    org,
    withdrawals:(cursor:string,signal:AbortSignal)=>api<{
      items:({key:string;label:string} & ({feature:true}|({feature:false}&Target)))[];next:string|null;
    }>("GET",path+"/withdrawals"+forumSearch({},cursor),undefined,{signal}),
    license: ({topic,reply,version}:Target,licensed:boolean) =>
      api<Changed>("PUT",path+"/topics/"+encodeURIComponent(topic)+"/license",{reply,version,licensed}),
    nominate: (target:Target,title:string,body:string)=>api<Saved>("POST",path+"/features",{...target,title,body}),
    features: (board:string,cursor:string,signal:AbortSignal)=>
      api<ForumFeatures>("GET",path+"/features"+forumSearch({board},cursor),undefined,{signal}),
    reviewFeature: (id:string,action:"publish"|"reject"|"withdraw",reason:string)=>
      api<Changed>("PUT",path+"/features/"+encodeURIComponent(id),{action,reason}),
    follow: (id:string, following:boolean) => api<Changed>("PUT",topic(id)+"/follow",{following}),
    report: (target:Target,reason:string) => api<Changed>("POST",path+"/reports",{...target,reason}),
    moderate: (target:Target,action:ForumAction,reason:string) =>
      api<Changed>("PUT",path+"/moderation",{...target,action,reason}),
    queue: (board:string,cursor:string,signal:AbortSignal) =>
      api<ForumQueue>("GET",path+"/moderation"+forumSearch({board},cursor),undefined,{signal}),
    moderator: (board:string,author:string,enabled:boolean) =>
      api<Changed>("PUT",path+"/moderators",{board,author,enabled}),
    mute: (board:string,author:string,minutes:number,reason:string) =>
      api<Changed>("PUT",path+"/mutes",{board,author,minutes,reason}),
    alerts: (cursor:string,signal:AbortSignal) =>
      api<ForumNotifications>("GET",path+"/notifications"+forumSearch({},cursor),undefined,{signal}),
    read: (id?:string) => api<Changed>("PUT",path+"/notifications",id ? {id} : {all:true}),
    create: (board: string, title: string, body: string, requestId: string, reference?:string) =>
      api<Saved>("POST", path + "/topics", {board,title,body,requestId,reference}),
    reply: (id: string, body: string, requestId: string, quote?: string, reference?:string) =>
      api<Saved>("POST", topic(id) + "/replies", {body,quote,requestId,reference}),
    accept: (id: string, topicVersion:number, reply: string | null, replyVersion:number) =>
      api<Changed>("PUT", topic(id) + "/accept", {reply,topicVersion,replyVersion}),
    editTopic: (id: string, version: number, title: string, body: string) =>
      api<Changed>("PUT", topic(id), {title,body,version}),
    editReply: (id: string, reply: string, version: number, body: string) =>
      api<Changed>("PUT", topic(id) + "/replies/" + encodeURIComponent(reply), {body,version}),
  };
}

export type ForumAPI = ReturnType<typeof forumAPI>;

export type Target = {topic:string; reply?:string|null; version:number; caseId?:string};
