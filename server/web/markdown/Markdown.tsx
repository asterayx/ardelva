import { isValidElement, memo, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { Check, Copy } from "lucide-react";
import { preprocessMath } from "./math";
import { highlight, cachedHighlight } from "./highlight";

/// Markdown 渲染：GFM（表格、任务列表、删除线、自动链接）+ 公式（KaTeX）+ 代码高亮（Shiki，按需加载）。
/// 不渲染原始 HTML（react-markdown 默认行为），链接只允许 http(s)/mailto 等安全协议。
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const source = useMemo(() => preprocessMath(text), [text]);
  return (
    <div className={`md ${className ?? ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: true }]]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: "ignore", trust: false, output: "htmlAndMathml" }]]}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});

const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>
  ),
  table: ({ children }) => (
    <div className="md-table"><table>{children}</table></div>
  ),
  img: ({ src, alt }) => (
    typeof src === "string" ? <img src={src} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" /> : null
  ),
  // 代码块：```围起来的（无论有没有语言、几行）。直接取子元素 <code> 的 class 和内容
  pre: ({ children }) => {
    const el = (Array.isArray(children) ? children[0] : children) as ReactElement<{ className?: string; children?: ReactNode }>;
    if (!isValidElement(el)) return <pre>{children}</pre>;
    const lang = /language-([\w+#.-]+)/.exec(el.props.className ?? "")?.[1];
    return <CodeBlock code={String(el.props.children ?? "").replace(/\n$/, "")} lang={lang} />;
  },
  code: ({ children }) => <code className="md-inline-code">{children}</code>,
};

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [html, setHtml] = useState<string | null>(() => cachedHighlight(code, lang));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    const hit = cachedHighlight(code, lang);
    if (hit) { setHtml(hit); return; }
    // 流式输出时代码还在变化：稍等一下再高亮，避免每个字都重新高亮
    const t = setTimeout(() => {
      highlight(code, lang).then((h) => { if (live) setHtml(h); }).catch(() => { /* 不认识的语言：保持纯文本 */ });
    }, 120);
    return () => { live = false; clearTimeout(t); };
  }, [code, lang]);

  const copy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="md-code">
      <div className="md-code-head">
        <span>{lang ? displayLang(lang) : "代码"}</span>
        <button type="button" className="md-code-copy" onClick={copy} aria-label="复制代码">
          {copied ? <><Check size={13} /> 已复制</> : <><Copy size={13} /> 复制</>}
        </button>
      </div>
      {html
        ? <div className="md-code-body" dangerouslySetInnerHTML={{ __html: html }} />
        : <pre className="md-code-body"><code>{code}</code></pre>}
    </div>
  );
}

function displayLang(l: string): ReactNode {
  const map: Record<string, string> = {
    js: "JavaScript", javascript: "JavaScript", ts: "TypeScript", typescript: "TypeScript", tsx: "TSX", jsx: "JSX",
    py: "Python", python: "Python", sh: "Shell", bash: "Bash", zsh: "Zsh", shell: "Shell", swift: "Swift",
    json: "JSON", yaml: "YAML", yml: "YAML", html: "HTML", css: "CSS", sql: "SQL", go: "Go", rust: "Rust", rs: "Rust",
    java: "Java", kotlin: "Kotlin", c: "C", cpp: "C++", "c++": "C++", csharp: "C#", cs: "C#", md: "Markdown",
    markdown: "Markdown", text: "文本", plaintext: "文本", diff: "Diff", toml: "TOML", xml: "XML", ruby: "Ruby", php: "PHP",
  };
  return map[l.toLowerCase()] ?? l;
}
