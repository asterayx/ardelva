import { Schema, type AgentToolDef } from "../tool";
import {
  ASK_USER_QUESTION_TOOL,
  formatAskUserQuestionDetail,
  parseAskUserQuestion,
  type AskUserQuestionPayload,
} from "./ask-user-schema";

export { ASK_USER_QUESTION_TOOL, formatAskUserQuestionDetail, parseAskUserQuestion, type AskUserQuestionPayload };

export const askUserQuestionTool: AgentToolDef = {
  name: ASK_USER_QUESTION_TOOL,
  description:
    "当任务存在关键歧义、多种可行方案或需要用户明确偏好时，向用户展示一张结构化选项卡片请用户快速点选（2–5 个明确选项，支持单选或多选及简短补充）。只在确实无法通过工具自行确认且决定会影响结果时使用；简单的日常追问直接文字回复即可，定时任务不要调用。",
  schema: Schema.object({
    question: Schema.string("需要用户确认的简明问题（不超过 300 字）"),
    options: Schema.array(Schema.string("选项文案（不超过 120 字）"), "2–5 个明确、互斥或可选的选项"),
    multi_select: Schema.boolean("可选：是否允许多选，默认 false（单选）"),
    allow_custom: Schema.boolean("可选：是否允许用户输入自定义补充，默认 true"),
  }, ["question", "options"]),
  where: "client",
  sideEffect: false,
  offline: true,
};
