import type { McpConfig } from './config';
import type { ToolDef } from './llm';
import { createFetcher, sseData } from './net';

export interface McpTool { name: string; title?: string; description?: string; inputSchema?: object; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
export type ToolKind = 'query' | 'mutate' | 'unknown';
export type ToolMode = 'off' | 'confirm' | 'auto';

const QUERY = new Set('get list search read find fetch query describe lookup count view show check'.split(' '));
const MUTATE = new Set('create update delete remove add set put post patch write edit move link unlink transition assign send upload import merge approve close reopen archive restore execute exec run trigger start stop cancel publish rename insert drop'.split(' '));
/** 服务端声明优先；否则看名称中最先出现的动词，如 jira_get_issue_links 视为查询。 */
export function toolKind(t: McpTool): ToolKind {
  if (t.annotations?.destructiveHint === true) return 'mutate';
  for (const w of t.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/)) {
    if (MUTATE.has(w)) return 'mutate';
    if (QUERY.has(w)) return 'query';
  }
  return t.annotations?.readOnlyHint === true ? 'query' : 'unknown';
}
/** 未配置时：查询类工具启用且免确认，其余关闭。会修改数据的工具无论如何配置都需确认。 */
export function toolMode(c: McpConfig, t: McpTool): ToolMode {
  const kind = toolKind(t);
  if (!(c.enabledTools ? c.enabledTools.includes(t.name) : kind === 'query')) return 'off';
  if (kind === 'mutate') return 'confirm';
  return (c.autoApprove ? c.autoApprove.includes(t.name) : kind === 'query') ? 'auto' : 'confirm';
}
/** 在界面上修改一个工具的权限；首次修改时把默认规则固化为明确的清单。 */
export function setToolMode(c: McpConfig, all: McpTool[], name: string, mode: ToolMode): McpConfig {
  const modes = new Map(all.map((t) => [t.name, t.name === name ? mode : toolMode(c, t)]));
  // 服务暂时没有返回的工具，保留其原有设置
  const gone = (l?: string[]) => (l ?? []).filter((n) => !modes.has(n));
  const pick = (f: (m: ToolMode) => boolean) => [...modes].filter(([, m]) => f(m)).map(([n]) => n);
  return { ...c, enabledTools: [...pick((m) => m !== 'off'), ...gone(c.enabledTools)], autoApprove: [...pick((m) => m === 'auto'), ...gone(c.autoApprove)] };
}

class HttpError extends Error { constructor(public status: number) { super(status === 401 || status === 403 ? `认证失败（HTTP ${status}），请检查请求头` : `HTTP ${status}`); } }

/** Streamable HTTP 客户端。有会话 ID 的服务会自动携带，会话过期时重新握手一次。 */
export class McpClient {
  private session: Record<string, string> = {};
  private ready: Promise<void> | null = null;
  private id = 0;
  constructor(private c: McpConfig) {}

  private async rpc(method: string, params: unknown, signal: AbortSignal, notify = false): Promise<any> {
    const f = createFetcher(this.c.url, { ...this.c.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
    const id = ++this.id;
    let res: Response;
    try {
      res = await f(this.c.url, { method: 'POST', signal, headers: this.session, body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id }), method, params }) });
    } catch (e) {
      if (signal.aborted) throw signal.reason?.name === 'TimeoutError' ? new Error('连接超时') : e;
      throw new Error('无法连接，请检查地址和网络');
    }
    if (!res.ok) throw new HttpError(res.status);
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.session['Mcp-Session-Id'] = sid;
    if (notify) return;
    const pick = (m: any) => { if (m.error) throw new Error(`${m.error.message ?? '未知错误'}（${m.error.code}）`.slice(0, 500)); return m.result; };
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return pick(await res.json());
    for await (const d of sseData(res)) { if (!d) continue; const m = JSON.parse(d); if (m.id === id) return pick(m); }
    throw new Error('服务未返回结果');
  }
  private connect(): Promise<void> {
    return (this.ready ??= (async () => {
      this.session = {};
      const signal = AbortSignal.timeout(15_000);
      const r = await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'code-review-copilot', version: '0.2.0' } }, signal);
      this.session['MCP-Protocol-Version'] = r.protocolVersion;
      await this.rpc('notifications/initialized', undefined, signal, true);
    })().catch((e) => { this.ready = null; throw e; }));
  }
  private async call(method: string, params: unknown, signal: AbortSignal): Promise<any> {
    await this.connect();
    try { return await this.rpc(method, params, signal); } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 404 || !this.session['Mcp-Session-Id']) throw e;
      this.ready = null; // 404 表示会话已过期，服务端未处理该请求，可安全重试
      await this.connect();
      return this.rpc(method, params, signal);
    }
  }
  async listTools(): Promise<McpTool[]> {
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await this.call('tools/list', cursor ? { cursor } : {}, AbortSignal.timeout(15_000));
      out.push(...(r.tools ?? []));
      if (!(cursor = r.nextCursor)) break;
    }
    return out;
  }
  /** 原样返回文本，供程序解析。 */
  async callRaw(name: string, args: object, signal: AbortSignal): Promise<{ isError: boolean; text: string }> {
    const r = await this.call('tools/call', { name, arguments: args }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
    const text = (r.content ?? []).map((c: any) => (c.type === 'text' ? c.text : c.type === 'resource' && c.resource?.text ? c.resource.text : `[${c.type} 内容未显示]`)).join('\n')
      || (r.structuredContent ? JSON.stringify(r.structuredContent) : '');
    return { isError: !!r.isError, text };
  }
  /** 精简并截断后的结果，供 LLM 阅读。 */
  async callTool(name: string, args: object, signal: AbortSignal): Promise<string> {
    const r = await this.callRaw(name, args, signal);
    const text = compactJson(r.text) || '（无内容）';
    const cut = text.length > 40_000 ? text.slice(0, 40_000) + '\n…（内容过长，已截断；可缩小查询范围或指定字段）' : text;
    return r.isError ? `错误：${cut}` : cut;
  }
}

const NOISE_KEYS = new Set(['self', 'avatarUrls', 'iconUrl', 'avatarId', '_links', '_expandable']);
/** 去掉空值、头像等噪音，减少 token。非 JSON 原样返回。 */
export function compactJson(s: string): string {
  let v: unknown;
  try { v = JSON.parse(s); } catch { return s; }
  if (!v || typeof v !== 'object') return s;
  const empty = (x: unknown) => x == null || x === '' || (typeof x === 'object' && !Object.keys(x as object).length);
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk).filter((y) => !empty(y));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).filter(([k]) => !NOISE_KEYS.has(k)).map(([k, y]) => [k, walk(y)]).filter(([, y]) => !empty(y)));
    return x;
  };
  return JSON.stringify(walk(v));
}

export interface McpServerState { config: McpConfig; client: McpClient; status: 'loading' | 'ok' | 'error'; tools: McpTool[]; error?: string }
export interface BoundTool { server: McpServerState; tool: McpTool; mode: ToolMode }

/** 生成给 LLM 的工具定义。函数名限 64 个字符，用映射表对应回真实工具。 */
export function bindTools(servers: McpServerState[]): { defs: ToolDef[]; map: Map<string, BoundTool> } {
  const defs: ToolDef[] = [], map = new Map<string, BoundTool>();
  servers.forEach((s, i) => s.tools.forEach((t) => {
    const mode = toolMode(s.config, t);
    if (mode === 'off') return;
    const base = `mcp${i + 1}_${t.name.replace(/[^\w-]/g, '_')}`.slice(0, 60);
    let name = base;
    for (let n = 2; map.has(name); n++) name = `${base}_${n}`;
    map.set(name, { server: s, tool: t, mode });
    defs.push({ type: 'function', function: { name, description: `[${s.config.id}] ${t.description ?? t.title ?? t.name}`.slice(0, 1200), parameters: t.inputSchema ?? { type: 'object', properties: {} } } });
  }));
  return { defs, map };
}
