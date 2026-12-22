export interface DiffLine { type: 'add' | 'del' | 'ctx'; oldNo: number; newNo: number; text: string }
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
  let o = 0, n = 0, inHunk = false;
  for (const raw of diff.split('\n')) {
    const h = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { o = +h[1]!; n = +h[2]!; inHunk = true; continue; }
    if (!inHunk) continue;
    const c = raw[0], text = raw.slice(1);
    if (c === '+') out.push({ type: 'add', oldNo: o, newNo: n++, text });
    else if (c === '-') out.push({ type: 'del', oldNo: o++, newNo: n, text });
    else if (c === ' ') out.push({ type: 'ctx', oldNo: o++, newNo: n++, text });
    // "\ No newline at end of file" 与末尾空串忽略
  }
  return out;
}

export async function sha1(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const filePath = (f: DiffFile) => f.new_path || f.old_path;

/** 供 LLM 阅读的带行号 diff：新增/上下文行用新行号，删除行用旧行号。 */
export function annotate(f: DiffFile): string {
  const body = parseDiff(f.diff).map((l) =>
    l.type === 'del' ? `-${l.oldNo}| ${l.text}` : `${l.type === 'add' ? '+' : ' '}${l.newNo}| ${l.text}`);
  return `### ${filePath(f)}\n${body.join('\n')}`;
}
