import { parseView, ViewError, VIEW_MESSAGES, type ViewSpecV1, type ViewResultV1 } from './protocol';

// Scan fences, including longer outer fences, so documentation examples stay code.
// Incomplete blocks are retained as source. Only closed, top-level view blocks execute.
export async function expandViewBlocks(md: string, resolve?: (spec: ViewSpecV1) => Promise<ViewResultV1>): Promise<string> {
  const lines = md.split('\n'), out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(lines[i]);
    if (!open) { out.push(lines[i]); continue; }
    let end = i + 1;
    const close = new RegExp('^ {0,3}' + open[1][0] + '{' + open[1].length + ',}[ \\t]*$');
    while (end < lines.length && !close.test(lines[end])) end++;
    if (end === lines.length || open[2].trim() !== 'view') {
      out.push(...lines.slice(i, Math.min(end + 1, lines.length))); i = end; continue;
    }
    try {
      const spec = parseView(lines.slice(i + 1, end).join('\n'));
      if (!resolve) throw new ViewError('SOURCE_UNAVAILABLE', 'source');
      out.push((await resolve(spec)).markdown);
    } catch (e) {
      // Do not expose arbitrary API/network error text or retain a previous snapshot.
      const code = e instanceof ViewError ? e.code : 'SOURCE_UNAVAILABLE';
      out.push(`> ${VIEW_MESSAGES[code]}`);
    }
    i = end;
  }
  return out.join('\n');
}
