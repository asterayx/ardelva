// 语音识别纠错的替换规则：服务器转写、流式听写，和 App 用系统识别时（经 core 的 speech.applyFixes）都用这一份

export interface SpeechFixRef { wrong: string; right: string; confirmed?: boolean }

/// 转写出来的文字按确认过的识别纠错替换：长的错误写法先换（免得短的先换掉一部分）；
/// 错误写法是英文字母、数字时只换整个词（「AI」不换掉「MAIL」里的 AI），中文按原样匹配
export function applySpeechFixes(text: string, fixes: SpeechFixRef[]): string {
  const rules = new Map<string, string>();
  for (const { wrong, right } of fixes) {
    if (wrong && right && wrong !== right && !rules.has(wrong)) rules.set(wrong, right);
  }
  if (!rules.size) return text;
  const patterns = [...rules.keys()].sort((a, b) => b.length - a.length).map((wrong) => {
    const esc = wrong.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /^[\x20-\x7e]+$/.test(wrong) ? `(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])` : esc;
  });
  // Match only the original transcript. A replacement must never trigger another rule.
  return text.replace(new RegExp(patterns.join("|"), "g"), (match) => rules.get(match)!);
}
