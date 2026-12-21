import { splitFrontmatterBlock } from "./properties";

export const writingModes = ["web", "images", "minutes", "long"] as const;
export type WritingMode = typeof writingModes[number];
const names = {
  zh: ["网页翻译", "图文对照", "讨论纪要", "分章长文"],
  en: ["Web translation", "Bilingual article", "Discussion notes", "Long-form article"],
};

export function writingTemplates(lang: "zh" | "en") {
  return writingModes.map((mode, i) => {
    const name = names[lang][i];
    const content = ["---", "type: "+name, "writing: "+mode, "openAssistant: true",
      "scope: document", "---", "", "# {{title}}", "", "{{cursor}}", ""].join("\n");
    return { name, content };
  });
}

// These fields only suggest a workflow. Never execute a prompt or follow a URL on open.
export function writingSettings(md: string) {
  const block = splitFrontmatterBlock(md);
  if (!block) return;
  const field = (name: string) => block.fm.split(/\r?\n/).find(x=>x.startsWith(name+":"))?.slice(name.length+1).trim();
  const mode = writingModes.find(x=>x===field("writing"));
  if (!mode) return;
  return {mode, open: field("openAssistant")==="true", prompt: field("writingPrompt")??"",
    skill:field("suggestedSkill")??"", format:field("outputFormat")??"", scope:field("scope")==="none"?"none":"document"};
}
