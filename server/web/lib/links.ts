/// 打开笔记或对话里的外部链接：只放行常见的安全协议，其他（javascript:、data:、file: 等）一律不打开
const SAFE = /^(https?|mailto|tel|sms|facetime|webcal|zoommtg|msteams):/i;

export const isExternalLink = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href);

export function openExternal(href: string): boolean {
  if (!SAFE.test(href.trim())) return false;
  window.open(href.trim(), "_blank", "noopener,noreferrer");
  return true;
}
