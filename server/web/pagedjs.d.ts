// paged.js（MIT）没有自带类型：只用到 Previewer.preview
declare module "pagedjs" {
  export class Previewer {
    preview(content: DocumentFragment | string, stylesheets: (string | Record<string, string>)[], renderTo: HTMLElement): Promise<{ total: number }>;
  }
}
