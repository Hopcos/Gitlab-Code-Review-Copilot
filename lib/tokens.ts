/** 粗略估算，偏保守：ASCII 约 3 字符一个 token，其他字符按 1 个计。 */
export function estimateTokens(s: string): number {
  let ascii = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 3 + (s.length - ascii));
}
