export interface DiffLine { type: 'add' | 'del' | 'ctx'; oldNo: number; newNo: number; text: string; hunk: number }
export interface DiffFile {
  old_path: string; new_path: string; diff: string;
  new_file?: boolean; deleted_file?: boolean; renamed_file?: boolean;
  collapsed?: boolean; too_large?: boolean; generated_file?: boolean;
}

/**
 * oldNo / newNo 与 GitLab 旧版行锚点规则一致：两侧计数器在消费该行之前的值。
 * 因此新增行也带有 oldNo（旧文件的下一行号），删除行也带有 newNo。
 */
export function parseDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0, n = 0, hunk = -1;
  for (const raw of diff.split('\n')) {
    const h = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { o = +h[1]!; n = +h[2]!; hunk++; continue; }
    if (hunk < 0) continue;
    const c = raw[0], text = raw.slice(1);
    if (c === '+') out.push({ type: 'add', oldNo: o, newNo: n++, text, hunk });
    else if (c === '-') out.push({ type: 'del', oldNo: o++, newNo: n, text, hunk });
    else if (c === ' ') out.push({ type: 'ctx', oldNo: o++, newNo: n++, text, hunk });
    // "\ No newline at end of file" 与末尾空串忽略
  }
  return out;
}

export async function sha1(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const filePath = (f: DiffFile) => f.new_path || f.old_path;

/** 供 LLM 阅读的带行号文本：新增/上下文行用新行号，删除行用旧行号。 */
export function annotateLines(lines: DiffLine[]): string {
  let prev = lines[0]?.hunk;
  return lines.map((l) => {
    const sep = l.hunk !== prev ? '...\n' : '';
    prev = l.hunk;
    return sep + (l.type === 'del' ? `-${l.oldNo}| ${l.text}` : `${l.type === 'add' ? '+' : ' '}${l.newNo}| ${l.text}`);
  }).join('\n');
}
export function fileTags(f: DiffFile): string {
  const t = [f.new_file && '新增', f.deleted_file && '删除', f.renamed_file && `重命名自 ${f.old_path}`].filter(Boolean);
  return t.length ? `（${t.join('，')}）` : '';
}
