import type { SkillConfig } from './config';

/** 支持 ** * ? {a,b}。不含 / 的模式按文件名匹配，如 *.ts。 */
export function globMatch(glob: string, path: string): boolean {
  let g = glob.trim().replace(/^\.?\//, '');
  if (!g || g.length > 300) return false;
  if (!g.includes('/')) g = '**/' + g;
  if (g.endsWith('/')) g += '**';
  const alts = expand(g);
  return alts.some((a) => matchParts(a.split('/'), path.split('/')));
}
function expand(g: string): string[] {
  const m = g.match(/^(.*?)\{([^{}]*)\}(.*)$/s);
  if (!m) return [g];
  const out = m[2]!.split(',').flatMap((x) => expand(m[1] + x + m[3]));
  return out.slice(0, 100);
}
function matchParts(g: string[], p: string[]): boolean {
  // 动态规划，避免 ** 组合导致指数级回溯
  let row = Array<boolean>(p.length + 1).fill(false);
  row[0] = true;
  for (const part of g) {
    const next = Array<boolean>(p.length + 1).fill(false);
    if (part === '**') { let any = false; for (let i = 0; i <= p.length; i++) { any ||= row[i]!; next[i] = any; } }
    else for (let i = 0; i < p.length; i++) if (row[i] && matchSegment(part, p[i]!)) next[i + 1] = true;
    row = next;
  }
  return row[p.length]!;
}
function matchSegment(g: string, s: string): boolean {
  let gi = 0, si = 0, star = -1, mark = 0;
  while (si < s.length) {
    if (gi < g.length && g[gi] === '*') { star = gi++; mark = si; }
    else if (gi < g.length && (g[gi] === '?' || g[gi] === s[si])) { gi++; si++; }
    else if (star >= 0) { gi = star + 1; si = ++mark; }
    else return false;
  }
  while (g[gi] === '*') gi++;
  return gi === g.length;
}

/** 与提问范围内文件匹配、自动生效的 SKILL。 */
export const autoSkills = (skills: SkillConfig[], paths: string[]) =>
  skills.filter((s) => s.enabled && s.match.some((g) => paths.some((p) => globMatch(g, p))));

export function skillText(skills: SkillConfig[]): string {
  return skills.map((s) => `【SKILL：${s.name}】${s.description ? `\n用途：${s.description}` : ''}\n${s.instructions.trim()}${s.tools.length ? `\n建议使用的工具：${s.tools.join('、')}` : ''}`).join('\n\n');
}
