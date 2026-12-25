export const ASK_USER_QUESTION_TOOL = "ask_user_question";

export interface AskUserQuestionPayload {
  question: string;
  options: string[];
  multi_select: boolean;
  allow_custom: boolean;
}

const MAX_QUESTION_CHARS = 300;
const MAX_OPTION_CHARS = 120;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 5;

export function parseAskUserQuestion(
  raw: Record<string, unknown>,
): { ok: true; payload: AskUserQuestionPayload } | { ok: false; error: string } {
  const question = typeof raw.question === "string" ? raw.question.trim() : "";
  if (!question) return { ok: false, error: "ask_user_question 缺少非空的 question 问题文本。" };
  if (question.length > MAX_QUESTION_CHARS) {
    return { ok: false, error: `ask_user_question 的 question 不能超过 ${MAX_QUESTION_CHARS} 字。` };
  }
  if (!Array.isArray(raw.options)) {
    return { ok: false, error: `ask_user_question 需要提供 ${MIN_OPTIONS}–${MAX_OPTIONS} 个选项（options 数组）。` };
  }
  const seen = new Set<string>();
  const options: string[] = [];
  for (const item of raw.options) {
    if (typeof item !== "string") continue;
    const text = item.replace(/\s+/g, " ").trim();
    if (!text || text.length > MAX_OPTION_CHARS || seen.has(text)) continue;
    seen.add(text);
    options.push(text);
  }
  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
    return { ok: false, error: `ask_user_question 需要 ${MIN_OPTIONS}–${MAX_OPTIONS} 个互不重复的非空选项（每项不超过 ${MAX_OPTION_CHARS} 字）。` };
  }
  const multi_select = raw.multi_select === true;
  const allow_custom = raw.allow_custom !== false;
  return { ok: true, payload: { question, options, multi_select, allow_custom } };
}

export function formatAskUserQuestionDetail(p: AskUserQuestionPayload): string {
  const list = p.options.map((opt, idx) => `${idx + 1}. ${opt}`).join("\n");
  return `${p.question}\n${list}`;
}
