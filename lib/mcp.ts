import type { McpConfig } from './config';
import { createFetcher, sseData } from './net';

/** 最小 Streamable HTTP 客户端：握手并列出工具，不调用任何工具。 */
export async function listTools(c: McpConfig, signal: AbortSignal): Promise<string[]> {
  const f = createFetcher(c.url, { ...c.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
  const extra: Record<string, string> = {};
  let id = 0;
  const rpc = async (method: string, params?: unknown, notify = false): Promise<any> => {
    const reqId = ++id;
    const res = await f(c.url, { method: 'POST', signal, headers: extra, body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: reqId }), method, params }) });
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
    const sid = res.headers.get('mcp-session-id');
    if (sid) extra['Mcp-Session-Id'] = sid;
    if (notify) return;
    const pick = (m: any) => { if (m.error) throw new Error(`MCP ${m.error.code}`); return m.result; };
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return pick(await res.json());
    for await (const d of sseData(res)) { const m = JSON.parse(d); if (m.id === reqId) return pick(m); }
    throw new Error('MCP 未返回结果');
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'code-review-copilot', version: '0.0.1' } });
  extra['MCP-Protocol-Version'] = init.protocolVersion;
  await rpc('notifications/initialized', undefined, true);
  return (await rpc('tools/list')).tools.map((t: any) => t.name);
}
