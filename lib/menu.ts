export interface Menu { kind: '/' | '@'; start: number; query: string }
/** 光标前是否正在输入 /技能 或 @文件。触发符须位于开头或空白之后，避免误触发路径和邮箱。 */
export function findMenu(text: string, caret: number): Menu | null {
  const m = text.slice(0, caret).match(/(^|\s)([/@])([^\s/@][^\s@]*|)$/);
  return m ? { kind: m[2] as '/' | '@', start: caret - m[3]!.length - 1, query: m[3]!.toLowerCase() } : null;
}
