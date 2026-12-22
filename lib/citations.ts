import type { DiffLine } from './diff';
import { findFileByPath, type IndexedFile, type MrIndex } from './mr';

export interface Citation { path: string; from: number; to: number; old: boolean; file?: IndexedFile; line?: DiffLine }
const RE = /`?\[\[([^\[\]\n]+?):(-?)L?(\d+)(?:\s*[-–]\s*-?L?(\d+))?\]\]`?/g;

/** 与真实 diff 核对：只有行号确实出现在 diff 中，line 才有值，才允许跳转。 */
export function resolveCitation(ix: MrIndex, path: string, from: number, to: number, old: boolean): Citation {
  const file = findFileByPath(ix, path);
  const line = file?.lines.find((l) => (old ? l.type !== 'add' && l.oldNo >= from && l.oldNo <= to : l.type !== 'del' && l.newNo >= from && l.newNo <= to));
  return { path: file?.path ?? path, from, to, old, file, line };
}

/** 把正文中的 [[路径:行号]] 换成内部链接，代码块内保持原样。 */
export function extractCitations(ix: MrIndex, md: string): { text: string; list: Citation[] } {
  const list: Citation[] = [];
  const text = md.split(/(^```[\s\S]*?(?:^```[^\n]*$|(?![\s\S])))/m).map((part, i) => (i % 2 ? part : part.replace(RE, (_, p, neg, a, b) => {
    const from = +a, to = b ? Math.max(from, +b) : from;
    list.push(resolveCitation(ix, p, from, to, neg === '-'));
    return `[引用](#cite-${list.length - 1})`;
  }))).join('');
  return { text, list };
}
export const plainCitations = (md: string) => md.replace(RE, (_, p, neg, a, b) => `${p}:${a}${b ? '-' + b : ''}${neg ? '（旧）' : ''}`);
