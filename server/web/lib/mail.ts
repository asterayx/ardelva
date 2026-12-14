// 邮件待办（/api/mail）：账户、设置、处理记录。服务器每 10 分钟检查一次，需要跟踪的邮件写成笔记里的待办。
import { api } from "./api";

// 和 src/mail/index.ts 一致
export interface MailAccount {
  id: string; preset: string; name: string; host: string; port: number; username: string; email: string;
  gmail: boolean;
  /// password：IMAP + 密码 / 授权码；google：Google 账号授权（Gmail API）
  auth: "password" | "google";
  error: string | null; checkedAt: number | null;
}
export interface MailPrefs { enabled: boolean; instructions: string; dailyLimit: number; folder: string; push: boolean }
export interface MailLogItem {
  id: string; account: string; at: number; from: string; subject: string;
  /// todo / followup / ignored / limit / failed
  verdict: string; category: string | null; reason: string | null; notePath: string | null; detailId?: string | null;
}

export interface MailSetup {
  accounts: MailAccount[];
  prefs: MailPrefs;
  log: MailLogItem[];
  today: Record<string, number>;
  presets: { id: string; name: string; host: string; port: number }[];
  /// 服务器配置了 Google 应用（可以用 Google 账号连 Gmail）
  google: boolean;
}

export const MailAPI = {
  setup: () => api<MailSetup>("GET", "/mail"),
  add: (b: { preset: string; host?: string; port?: number; username: string; password: string; name?: string }) => api<{ account: MailAccount }>("POST", "/mail/accounts", b),
  remove: (id: string) => api("DELETE", `/mail/accounts?id=${encodeURIComponent(id)}`),
  setPrefs: (p: Partial<MailPrefs>) => api<{ prefs: MailPrefs }>("PUT", "/mail/prefs", p),
  /// 用 Google 账号连 Gmail：返回授权地址；calendar 顺便连同一个账号的日历
  googleStart: (calendar: boolean, hint?: string) => api<{ url: string }>("POST", "/mail/google", { calendar, hint }),
  check: () => api<{ todos: number; processed: number }>("POST", "/mail/check"),
};
