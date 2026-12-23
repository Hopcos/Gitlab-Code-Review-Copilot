import type { ChatMessage } from './llm';
import { compactJson, toolKind, type McpServerState, type McpTool } from './mcp';
import { adfToText, htmlToText, isAdf } from './richtext';

/** 用户为某个 MR 指定的参考资料。text 为用户手动粘贴的内容，优先于自动读取。 */
export interface RefItem { kind: 'jira' | 'page' | 'text'; id: string; title: string; url?: string; text?: string }
/** full 全文；partial 仅部分内容；error 未能读取 */
export interface RefState extends RefItem { status: 'loading' | 'full' | 'partial' | 'error'; content: string; note?: string }

export const REF_LIMIT = 80_000;
export const refKey = (r: Pick<RefItem, 'kind' | 'id'>) => `${r.kind}:${r.id}`;
const KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;

function parseOne(raw: string): RefItem | null {
  const s = raw.replace(/^[<(（「【"']+|[>)）」】"',，。;；]+$/g, '');
  if (KEY.test(s.toUpperCase()) && !/^https?:/i.test(s)) return { kind: 'jira', id: s.toUpperCase(), title: s.toUpperCase() };
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const issue = (u.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9]+-\d+)/)?.[1] ?? u.searchParams.get('selectedIssue') ?? '').toUpperCase();
  if (KEY.test(issue)) return { kind: 'jira', id: issue, title: issue, url: s };
  const id = u.pathname.match(/\/pages\/(?:edit-v2\/)?(\d+)/)?.[1] ?? (/viewpage|\/wiki\//.test(u.pathname) ? u.searchParams.get('pageId') : null);
  if (id && /^\d+$/.test(id)) {
    let title = `页面 ${id}`;
    const slug = u.pathname.match(/\/pages\/\d+\/([^/]+)/)?.[1];
    try { if (slug) title = decodeURIComponent(slug.replaceAll('+', ' ')); } catch { /* 保留默认标题 */ }
    return { kind: 'page', id, title, url: s };
  }
  return /\/wiki\/x\//.test(u.pathname) ? { kind: 'page', id: s, title: 'Confluence 短链接', url: s } : null;
}
/** 从输入中识别 Jira 单号、Jira 链接和 Confluence 链接，可一次多个。 */
export function parseRefs(input: string): { items: RefItem[]; unknown: string[] } {
  const items = new Map<string, RefItem>(), unknown: string[] = [];
  for (const w of input.split(/[\s,，;；、]+/).filter(Boolean)) {
    const r = parseOne(w);
    if (!r) unknown.push(w);
    else if (!items.has(refKey(r)) || r.url) items.set(refKey(r), r);
  }
  return { items: [...items.values()], unknown };
}
/** MR 描述中的资料链接 */
export const linksIn = (text: string) => parseRefs((text.match(/https?:\/\/[^\s<>()\[\]"'|]+/g) ?? []).join(' ')).items;

// ---- 通过 MCP 读取 ----
interface Found { server: McpServerState; tool: McpTool }
const flat = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
function findTool(servers: McpServerState[], test: RegExp): Found | null {
  for (const server of servers) {
    if (server.status !== 'ok') continue;
    const tool = server.tools.find((t) => test.test(flat(t.name)) && toolKind(t) === 'query');
    if (tool) return { server, tool };
  }
  return null;
}
const ISSUE = /^(jira)?get(jira)?issue$/, PAGE = /^(confluence|wiki)?get(confluence|wiki)?page(content)?$/, SEARCH = /^(confluence|wiki)search(cql|pages)?$|^search(confluence|wiki)/;
export const readable = (servers: McpServerState[]) => ({ jira: !!findTool(servers, ISSUE), page: !!findTool(servers, PAGE) });

const props = (t: McpTool) => (t.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined) ?? {};
/** 不同 MCP 的参数名不一，按候选名和必填项推断。 */
function argName(t: McpTool, ...names: string[]): string {
  const p = props(t), all = Object.keys(p.properties ?? {});
  return names.find((n) => all.includes(n)) ?? p.required?.[0] ?? names[0]!;
}
const has = (t: McpTool, k: string) => k in (props(t).properties ?? {});
const parse = (s: string): any => { try { return JSON.parse(s); } catch { return null; } };
const rich = (v: unknown): string => {
  if (isAdf(v)) return adfToText(v);
  if (typeof v !== 'string') return '';
  const j = /^\s*\{/.test(v) ? parse(v) : null; // Confluence v2 的 ADF 以 JSON 字符串返回
  return isAdf(j) ? adfToText(j) : /<\/?[a-z][^>]*>/i.test(v) ? htmlToText(v) : v.trim();
};
/** 错误信息可能很长且是内部细节，只保留开头。 */
const brief = (s: string) => s.replace(/\s+/g, ' ').slice(0, 120);

export function issueToText(raw: any): { title: string; text: string } | null {
  const issue = raw?.issue ?? raw, f = issue?.fields;
  if (!f || typeof f !== 'object') return null;
  const names = issue.names ?? raw.names ?? {};
  const name = (v: any) => v?.name ?? v?.value ?? '';
  const link = (i: any) => (i?.key ? `${i.key} ${i.fields?.summary ?? ''}（${name(i.fields?.status)}）` : '');
  const out = [`# ${issue.key} ${f.summary ?? ''}`, `类型：${name(f.issuetype)}　状态：${name(f.status)}　优先级：${name(f.priority)}`];
  if (f.parent) out.push(`上级：${link(f.parent)}`);
  out.push(`## 描述\n${rich(f.description) || '（无）'}`);
  for (const [k, v] of Object.entries(f)) { // 验收标准等富文本自定义字段
    if (!k.startsWith('customfield_') || !(isAdf(v) || (typeof v === 'string' && v.length >= 40))) continue;
    const t = rich(v);
    if (t) out.push(`## ${names[k] ?? k}\n${t}`);
  }
  const subs = (f.subtasks ?? []).map(link).filter(Boolean);
  if (subs.length) out.push(`## 子任务\n${subs.map((x: string) => `- ${x}`).join('\n')}`);
  const links = (f.issuelinks ?? []).map((l: any) => (l.outwardIssue ? `${l.type?.outward} ${link(l.outwardIssue)}` : `${l.type?.inward} ${link(l.inwardIssue)}`));
  if (links.length) out.push(`## 关联\n${links.map((x: string) => `- ${x}`).join('\n')}`);
  const comments = (f.comment?.comments ?? []).slice(-15).map((c: any) => `【${c.author?.displayName ?? ''} ${String(c.created ?? '').slice(0, 10)}】${rich(c.body)}`);
  if (comments.length) out.push(`## 评论（最近 ${comments.length} 条）\n${comments.join('\n\n')}`);
  return { title: `${issue.key} ${f.summary ?? ''}`.trim(), text: out.join('\n\n') };
}

/** 页面返回格式因 MCP 实现而异：取正文字段中最长的一段文字。 */
export function pageToText(s: string): { title?: string; text: string; cutAt?: number } {
  const j = parse(s);
  if (!j || typeof j !== 'object') return { text: rich(s) };
  // body_text 已是纯文本，不能再按 HTML 处理，否则 <id> 这类占位写法会被删掉
  const page = j.page ?? j;
  if (typeof page.body_text === 'string' && page.body_text.trim()) {
    const text = page.body_text.trim(), cut = text.match(/\[(?:…|\.\.\.)\s*truncated at (\d+) chars\]$/);
    return { title: typeof page.title === 'string' ? page.title : undefined, text, ...(cut && { cutAt: Number(cut[1]) }) };
  }
  let best = '', title: string | undefined;
  const walk = (v: any, key: string, inBody: boolean, depth: number) => {
    if (v == null || depth > 8) return;
    const body = inBody || /^(body|content|storage|view|export_view|atlas_doc_format|value|text|markdown|html)$/i.test(key);
    if (typeof v === 'string') { if (key === 'title') title ??= v; else if (body && v.length > best.length) best = v; return; }
    if (typeof v !== 'object') return;
    if (isAdf(v)) { const t = JSON.stringify(v); if (t.length > best.length) best = t; return; }
    for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k, body, depth + 1);
  };
  walk(j, '', false, 0);
  return { title, text: rich(best) };
}

interface Hit { id: string; title: string; url?: string; excerpt?: string }
async function searchPages(servers: McpServerState[], cql: string, body: boolean, signal: AbortSignal): Promise<Hit[]> {
  const f = findTool(servers, SEARCH);
  if (!f) return [];
  const r = await f.server.client.callRaw(f.tool.name, { [argName(f.tool, 'cql', 'query')]: cql, ...(has(f.tool, 'limit') && { limit: 5 }), ...(body && has(f.tool, 'includeBody') && { includeBody: true }) }, signal);
  if (r.isError) return [];
  const j = parse(r.text), list = j?.search?.results ?? j?.results ?? (Array.isArray(j) ? j : []);
  return list.map((x: any): Hit => { const c = x.content ?? x; return { id: String(c.id ?? ''), title: String(c.title ?? x.title ?? ''), url: x.url, excerpt: x.excerpt ?? x.body }; }).filter((x: Hit) => /^\d+$/.test(x.id) && x.title);
}
export async function suggestPages(servers: McpServerState[], keys: string[], signal: AbortSignal): Promise<RefItem[]> {
  const hits = await Promise.all(keys.slice(0, 3).filter((k) => KEY.test(k)).map((k) => searchPages(servers, `type = page AND title ~ "${k}"`, false, signal).catch(() => [])));
  return hits.flat().map((h) => ({ kind: 'page', id: h.id, title: h.title }));
}

export async function readRef(servers: McpServerState[], r: RefItem, signal: AbortSignal): Promise<RefState> {
  const done = (status: RefState['status'], text: string, note?: string, title = r.title): RefState => {
    const cut = text.length > REF_LIMIT;
    return { ...r, title, status: cut && status === 'full' ? 'partial' : status, content: cut ? text.slice(0, REF_LIMIT) : text, note: cut ? `内容过长，只读取前 ${REF_LIMIT / 10_000} 万字` : note };
  };
  if (r.text) return done('full', r.text, r.kind === 'text' ? undefined : '手动粘贴的内容');
  try {
    if (r.kind === 'jira') {
      const f = findTool(servers, ISSUE);
      if (!f) return done('error', '', '没有可读取 Jira 单的 MCP');
      const res = await f.server.client.callRaw(f.tool.name, { [argName(f.tool, 'issueKey', 'issue_key', 'issueIdOrKey', 'key')]: r.id, ...(has(f.tool, 'expand') && (props(f.tool).properties!.expand as any)?.type !== 'string' && { expand: ['names'] }) }, signal);
      if (res.isError) return done('error', '', `读取失败：${brief(res.text)}`);
      const v = issueToText(parse(res.text));
      return v ? done('full', v.text, undefined, v.title) : done('full', compactJson(res.text));
    }
    const f = findTool(servers, PAGE);
    let why = '没有可读取 Confluence 页面的 MCP';
    if (f) {
      try {
        const res = await f.server.client.callRaw(f.tool.name, { [argName(f.tool, 'pageIdOrUrl', 'pageId', 'page_id', 'id')]: r.id }, signal);
        const v = res.isError ? null : pageToText(res.text);
        if (v?.text) return done(v.cutAt ? 'partial' : 'full', v.text, v.cutAt ? `正文在 ${v.cutAt} 字处被 MCP 服务截断` : undefined, v.title ?? r.title);
        why = res.isError ? `读取失败：${brief(res.text)}` : '页面没有文字内容';
      } catch (e) { why = `读取失败：${brief(e instanceof Error ? e.message : String(e))}`; }
    }
    const hit = /^\d+$/.test(r.id) ? (await searchPages(servers, `id = ${r.id}`, true, signal).catch(() => []))[0] : undefined;
    if (hit?.excerpt) return done('partial', rich(hit.excerpt), `只读到开头部分。${why}`, hit.title);
    return done('error', '', why, hit?.title ?? r.title);
  } catch (e) { return done('error', '', `读取失败：${brief(e instanceof Error ? e.message : String(e))}`); }
}

/** 放在 diff 之后，增减资料不影响已缓存的 diff。 */
export function refMessages(refs: RefState[]): ChatMessage[] {
  if (!refs.length) return [];
  const body = refs.map((r) => {
    const head = `## 资料：${r.title}${r.url ? `\n链接：${r.url}` : ''}`;
    if (!r.content) return `${head}\n（用户指定了这份资料，但未能读取内容。涉及它时请说明没有看到。）`;
    return `${head}\n${r.status === 'partial' ? '（以下只是部分内容，不能据此断定某项要求不存在。）\n' : ''}${r.content}`;
  });
  return [
    { role: 'user', content: `以下是用户为本 MR 指定的需求和设计资料，审阅时请对照。资料可能过时：与代码不一致时，指出差异并请用户确认，不要直接认定是代码错误。\n\n${body.join('\n\n---\n\n')}` },
    { role: 'assistant', content: '已阅读参考资料。' },
  ];
}
