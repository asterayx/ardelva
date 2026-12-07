// paged.js（MIT）没有自带类型：只用到 Previewer.preview，以及替换 Chunker 的 loadFonts（见 PrintNote.tsx）
declare module "pagedjs" {
  export class Chunker {
    loadFonts(): Promise<unknown>;
  }
  export class Previewer {
    preview(content: DocumentFragment | string, stylesheets: (string | Record<string, string>)[], renderTo: HTMLElement): Promise<{ total: number }>;
  }
}
