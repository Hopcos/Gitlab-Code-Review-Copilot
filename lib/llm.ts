import type { LlmConfig } from './config';
import { isAcp } from './config';
import { createFetcher, sseData } from './net';
import { streamChatAcp } from './acp';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export interface ToolDef { type: 'function'; function: { name: string; description: string; parameters: object } }
export interface Usage { prompt: number; completion: number; cached: number }
export interface ChatResult { content: string; toolCalls: ToolCall[]; usage?: Usage; finish?: string; limited?: boolean }
/** 本机代理的本地执行环境：工具仍在插件里跑，桥接程序按 maxRounds 限制调用次数。 */
export interface AcpRun {
  /** id 为桥接程序给出的调用编号，用于把过程与结果对上 */
  exec: (name: string, args: Record<string, unknown>, id: string) => Promise<string>;
  maxRounds: number;
  onTool?: (id: string, name: string, args: Record<string, unknown>, state: 'running' | 'ok' | 'error') => void;
}
export interface ChatRequest {
  messages: ChatMessage[]; tools?: ToolDef[]; toolChoice?: 'none'; maxTokens: number; signal: AbortSignal;
  onDelta?: (d: { content?: string; reasoning?: string }) => void;
  acp?: AcpRun;
}

/** 没有图片时保持纯文本，兼容不支持数组内容的服务。 */
export const userContent = (text: string, images: string[]): string | ContentPart[] =>
  images.length ? [{ type: 'text', text }, ...images.map((url): ContentPart => ({ type: 'image_url', image_url: { url } }))] : text;

const scrub = (s: string, key: string) => (key ? s.replaceAll(key, '***') : s);

export async function streamChat(c: LlmConfig, req: ChatRequest): Promise<ChatResult> {
  if (isAcp(c)) return streamChatAcp(c, req);
  const f = createFetcher(c.baseUrl, { ...(c.apiKey && { Authorization: `Bearer ${c.apiKey}` }), 'Content-Type': 'application/json' });
  let res: Response;
  try {
    res = await f(c.baseUrl + '/chat/completions', {
      method: 'POST', signal: req.signal,
      body: JSON.stringify({
        model: c.model, stream: true, stream_options: { include_usage: true }, max_tokens: req.maxTokens, messages: req.messages,
        ...(req.tools?.length && { tools: req.tools, ...(req.toolChoice && { tool_choice: req.toolChoice }) }),
      }),
    });
  } catch (e) {
    if (req.signal.aborted) throw e;
    throw new Error(`无法连接 LLM「${c.name}」，请检查地址和网络`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try { msg = JSON.parse(body).error?.message ?? body; } catch { /* 非 JSON */ }
    throw new Error(`LLM 返回 HTTP ${res.status}：${scrub(String(msg), c.apiKey).slice(0, 300)}`);
  }
  const out: ChatResult = { content: '', toolCalls: [] };
  for await (const d of sseData(res)) {
    if (d === '[DONE]') break;
    if (!d) continue;
    const j = JSON.parse(d);
    if (j.error) throw new Error(`LLM 出错：${scrub(String(j.error.message ?? '未知错误'), c.apiKey).slice(0, 300)}`);
    const ch = j.choices?.[0];
    const delta = ch?.delta;
    if (delta?.content) out.content += delta.content;
    if (delta?.content || delta?.reasoning_content) req.onDelta?.({ content: delta.content, reasoning: delta.reasoning_content });
    for (const t of delta?.tool_calls ?? []) {
      const cur = (out.toolCalls[t.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (t.id) cur.id = t.id;
      if (t.function?.name) cur.function.name += t.function.name;
      if (t.function?.arguments) cur.function.arguments += t.function.arguments;
    }
    if (ch?.finish_reason) out.finish = ch.finish_reason;
    if (j.usage) out.usage = { prompt: j.usage.prompt_tokens ?? 0, completion: j.usage.completion_tokens ?? 0, cached: j.usage.prompt_tokens_details?.cached_tokens ?? 0 };
  }
  out.toolCalls = out.toolCalls.filter((t) => t?.function.name);
  return out;
}
