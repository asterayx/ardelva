// 对话里渲染回答时提供当前对话 ID：代码块据此显示「存到笔记」（笔记里、别处渲染的 Markdown 不显示）
import { createContext } from "react";

export const ClipContext = createContext<string | null>(null);
