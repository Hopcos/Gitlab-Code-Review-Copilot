import { resolveCitation, type Citation } from './citations';
import type { ChatMessage, ToolDef } from './llm';
import type { IndexedFile, MrIndex } from './mr';

export type Severity = 'high' | 'medium' | 'low';
export type FindingStatus = 'open' | 'confirmed' | 'false' | 'todo';
export interface Finding {
  id: string; title: string; detail: string; comment: string; severity: Severity;
  path: string; line: number; old: boolean; text: string; headSha: string;
  /** 来自针对整个 MR 的提问；「先人后 AI」模式下，看完对应文件前不显示 */
  fromMr: boolean; status: FindingStatus; at: number; published?: { kind: 'draft' | 'comment'; at: number };
}
/** viewed：文件路径 → 看完时的 diff 指纹，改动变化后自动失效 */
export interface Review { findings: Finding[]; viewed: Record<string, string> }
export const emptyReview = (): Review => ({ findings: [], viewed: {} });

export const FINDING_TOOL: ToolDef = {
  type: 'function', function: {
    name: 'record_findings', description: '把具体、可定位到代码行的疑点记入疑点清单，由用户逐条判断。只记录有依据的问题，不凑数，不记录风格偏好。',
    parameters: {
      type: 'object', required: ['findings'], properties: {
        findings: {
          type: 'array', items: {
            type: 'object', required: ['title', 'path', 'line', 'severity', 'detail', 'comment'], properties: {
              title: { type: 'string', description: '一句话概括问题，不超过 40 字' }, path: { type: 'string', description: '文件完整路径' },
              line: { type: 'integer', description: '最相关的一行，必须是 diff 中出现的行号' }, deleted: { type: 'boolean', description: '该行是被删除的行时为 true，行号用旧文件行号' },
              severity: { type: 'string', enum: ['high', 'medium', 'low'], description: 'high：可能造成资金、数据、安全或可用性问题；medium：特定条件下出错；low：影响较小' },
              detail: { type: 'string', description: '触发条件、影响和依据，可用 [[路径:行号]] 引用' }, comment: { type: 'string', description: '可以直接发给作者的评论：1 到 3 句，直接指出问题和建议，不超过 120 字，不贴代码' },
            },
          },
        },
      },
    },
  },
};

const sameSpot = (a: Finding, path: string, line: number, old: boolean) => a.path === path && a.line === line && a.old === old;

/** 校验并合并 AI 提交的疑点；位置不真实的一律不收。返回给 LLM 的结果说明每条的处理情况。 */
export function recordFindings(ix: MrIndex, r: Review, args: Record<string, unknown>, fromMr: boolean, newId: () => string): { review: Review; added: number; message: string } {
  const list = Array.isArray(args.findings) ? args.findings.slice(0, 20) : [];
  if (!list.length) return { review: r, added: 0, message: '错误：findings 不能为空' };
  const findings = [...r.findings], out: string[] = [];
  let added = 0;
  for (const raw of list) {
    const f = (raw ?? {}) as Record<string, unknown>, title = String(f.title ?? '').trim().slice(0, 200), line = Number(f.line), old = f.deleted === true;
    const c = Number.isInteger(line) ? resolveCitation(ix, String(f.path ?? ''), line, line, old) : null;
    if (!title) { out.push('未记录：缺少 title'); continue; }
    if (!c?.line || !c.file) { out.push(`未记录「${title}」：${f.path}:${f.line} 不在本 MR 的 diff 中，请核对行号后重新提交`); continue; }
    const dup = findings.find((x) => sameSpot(x, c.path, line, old) && x.headSha === ix.headSha);
    if (dup) { out.push(`未重复记录「${title}」：该行已有疑点${dup.status === 'false' ? '，且用户已判定为误报' : ''}`); continue; }
    findings.push({
      id: newId(), title, detail: String(f.detail ?? '').slice(0, 5000), comment: String(f.comment ?? '').slice(0, 5000),
      severity: f.severity === 'high' || f.severity === 'low' ? f.severity : 'medium', path: c.path, line, old, text: c.line.text, headSha: ix.headSha, fromMr, status: 'open', at: Date.now(),
    });
    added++;
    out.push(`已记录「${title}」`);
  }
  return { review: { ...r, findings }, added, message: (added ? '' : '错误：') + out.join('\n') };
}

/** MR 更新后按行内容重新定位；找不到说明代码已变化。 */
export function locateFinding(ix: MrIndex, f: Finding): Citation {
  if (f.headSha === ix.headSha) return resolveCitation(ix, f.path, f.line, f.line, f.old);
  const file = ix.files.find((x) => x.path === f.path), want = f.text.trim();
  const no = (l: { oldNo: number; newNo: number }) => (f.old ? l.oldNo : l.newNo);
  const hits = want ? (file?.lines ?? []).filter((l) => (f.old ? l.type !== 'add' : l.type !== 'del') && l.text.trim() === want) : [];
  const line = hits.sort((a, b) => Math.abs(no(a) - f.line) - Math.abs(no(b) - f.line))[0];
  return { path: f.path, from: line ? no(line) : f.line, to: line ? no(line) : f.line, old: f.old, file, line };
}

/** 供下一次提问参考，避免重复提出已判断过的疑点。 */
export function findingsText(list: Finding[]): string {
  if (!list.length) return '';
  const name: Record<FindingStatus, string> = { open: '待判断', confirmed: '用户已确认', false: '用户判定为误报', todo: '待跟进' };
  return `已记录的疑点（不要重复提出，尤其是误报）：\n${list.slice(-50).map((f) => `- [${name[f.status]}] ${f.path}:${f.line} ${f.title}`).join('\n')}`;
}

// ---- 审阅进度 ----
export function fingerprint(f: IndexedFile, headSha: string): string {
  const s = f.diff || headSha; // 没有 diff 的文件无从比较，版本变化即视为有更新
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return `${s.length}-${(h >>> 0).toString(36)}`;
}
export type ViewState = 'viewed' | 'changed' | 'none';
export function viewState(ix: MrIndex, r: Review, f: IndexedFile): ViewState {
  const v = r.viewed[f.path];
  return !v ? 'none' : v === fingerprint(f, ix.headSha) ? 'viewed' : 'changed';
}
export function setViewed(ix: MrIndex, r: Review, files: IndexedFile[], on: boolean): Review {
  const viewed = { ...r.viewed };
  for (const f of files) if (on) viewed[f.path] = fingerprint(f, ix.headSha); else delete viewed[f.path];
  return { ...r, viewed };
}
/** 从当前文件往后找下一个没看过的，到末尾后从头继续。 */
export function nextUnviewed(ix: MrIndex, r: Review, currentHash?: string): IndexedFile | undefined {
  const at = ix.files.findIndex((f) => f.hash === currentHash);
  const order = [...ix.files.slice(at + 1), ...ix.files.slice(0, at + 1)];
  return order.find((f) => !f.noise && viewState(ix, r, f) !== 'viewed');
}
export const isHidden = (ix: MrIndex, r: Review, f: Finding, reviewFirst: boolean) => {
  if (!reviewFirst || !f.fromMr || f.status !== 'open') return false;
  const file = ix.files.find((x) => x.path === f.path);
  return !!file && !file.noise && viewState(ix, r, file) !== 'viewed'; // 锁文件等不计入进度，不必等待
};

// ---- 发布评论 ----
/**
 * GitLab 会执行评论中以 / 开头的行（如 /approve、/merge）。必须转义，否则 AI 起草的内容可能触发批准或合并。
 * 代码块内改用前置空格，避免显示多余的反斜杠；两种写法都不匹配 GitLab 的 ^\/ 规则。
 */
export function escapeQuickActions(body: string): string {
  let fence = '';
  return body.replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, '\n').split('\n').map((l) => {
    const m = l.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (m) { if (!fence) fence = m; else if (m[0] === fence[0] && m.length >= fence.length) fence = ''; }
    return l.startsWith('/') ? (fence ? ' ' : '\\') + l : l;
  }).join('\n');
}
export const mentions = (body: string) => [...new Set(body.replace(/```[\s\S]*?```|`[^`\n]*`/g, '').match(/(?<![\w@/.])@[A-Za-z0-9_][\w./-]*/g) ?? [])];

export function notePosition(ix: MrIndex, c: Citation): object | null {
  if (!c.file || !c.line || !ix.baseSha || !ix.startSha || !ix.headSha) return null;
  const l = c.line;
  return {
    position_type: 'text', base_sha: ix.baseSha, start_sha: ix.startSha, head_sha: ix.headSha, old_path: c.file.old_path, new_path: c.file.new_path,
    ...(l.type !== 'del' && { new_line: l.newNo }), ...(l.type !== 'add' && { old_line: l.oldNo }),
  };
}
/** 页面侧只接受这两个写接口，其余一律拒绝。 */
export const POST_PATH = /^\/api\/v4\/projects\/[^/?#]+\/merge_requests\/\d+\/(draft_notes|discussions)$/;
/** 回答中标记为评论的代码块（```comment）。其他代码块是代码，不能当评论用。 */
export const commentBlock = (md: string) => md.match(/^(`{3,})comment[^\n]*\n([\s\S]*?)\n\1\s*$/m)?.[2]?.trim() ?? '';

export const NO_COMMENT = '无需评论';
/** 把一段分析改写成可以直接发给作者的简短评论。 */
export function commentMessages(question: string, answer: string, language: string, at?: { path: string; line: number; text: string }): ChatMessage[] {
  const system = `你在帮审阅者把一段分析改写成发给作者的 Code Review 评论。
要求：
- 只谈一个最重要的问题
- 直接说问题是什么、会导致什么，再给一句建议
- 不超过 3 句、120 字以内（英文不超过 80 词）
- 不贴代码块，不逐字引用代码；必要时只用反引号提一两个标识符
- 不寒暄，不加标题和列表，不提到 AI 或"以上分析"
- 只能使用分析内容里明确指出的问题，不要根据代码行自行推测新问题
- 分析只是解释或说明代码、没有指出任何问题时，视为没有值得提的问题
- 材料中没有值得提给作者的问题时，只回复"${NO_COMMENT}"
使用语言：${language}。只输出评论正文。`;
  const spot = at ? `\n\n评论将挂在 ${at.path}:${at.line} 这一行：${at.text.trim().slice(0, 500)}\n请优先针对与这一行相关的问题。` : '';
  return [{ role: 'system', content: system }, { role: 'user', content: `审阅者的问题：${question.slice(0, 2000)}\n\n分析内容：\n${answer.slice(0, 20_000)}${spot}` }];
}
