import type { LlmConfig } from './config';
import { streamChat, type ChatMessage, type ContentPart, type ToolDef, type Usage } from './llm';
import { estimateTokens } from './tokens';

export const MAX_ROUNDS = 12;
const MARGIN = 4096;
const IMAGE_TOKENS = 1600; // 按长边约 1500 像素的图片估计
const contentTokens = (c: ChatMessage['content']) => (Array.isArray(c) ? c.reduce((n, p) => n + (p.type === 'text' ? estimateTokens(p.text) : IMAGE_TOKENS), 0) : estimateTokens(c ?? ''));
const size = (m: ChatMessage) => contentTokens(m.content) + estimateTokens('tool_calls' in m && m.tool_calls ? JSON.stringify(m.tool_calls) : '') + 8;
export const totalTokens = (ms: ChatMessage[]) => ms.reduce((n, m) => n + size(m), 0);

/** 接近上下文上限时，从最早的一轮开始丢弃历史；固定前缀与当前轮始终保留。 */
export function fitHistory(prefix: ChatMessage[], turns: ChatMessage[][], current: ChatMessage[], llm: LlmConfig): { history: ChatMessage[]; dropped: number } {
  const reserve = Math.min(llm.maxOutputTokens, Math.floor(llm.contextWindow / 8)) + MARGIN;
  let room = llm.contextWindow - reserve - totalTokens(prefix) - totalTokens(current);
  let i = turns.length;
  while (i > 0) { const s = totalTokens(turns[i - 1]!); if (s > room) break; room -= s; i--; }
  return { history: turns.slice(i).flat(), dropped: i };
}

export interface AgentEvents {
  onDelta: (d: { content?: string; reasoning?: string }) => void;
  onRound: () => void;
  onTool: (id: string, name: string, args: Record<string, unknown>, state: 'running' | 'ok' | 'error') => void;
  onUsage: (u: Usage) => void;
}
export interface AgentInput {
  llm: LlmConfig; prefix: ChatMessage[]; history: ChatMessage[]; question: string | ContentPart[]; tools: ToolDef[];
  exec: (name: string, args: Record<string, unknown>, id: string) => Promise<string>; signal: AbortSignal; on: AgentEvents;
}

/** 返回本轮新增的消息，供后续轮次使用；truncated 表示输出被长度上限截断。 */
export async function runAgent(a: AgentInput): Promise<{ messages: ChatMessage[]; truncated: boolean }> {
  const own: ChatMessage[] = [{ role: 'user', content: a.question }];
  for (let round = 1; ; round++) {
    const messages = [...a.prefix, ...a.history, ...own];
    const maxTokens = Math.min(a.llm.maxOutputTokens, a.llm.contextWindow - totalTokens(messages) - MARGIN);
    if (maxTokens < 1024) throw new Error('内容已超出模型上下文上限，请新建对话或缩小范围');
    a.on.onRound();
    const r = await streamChat(a.llm, { messages, tools: a.tools, maxTokens, signal: a.signal, onDelta: a.on.onDelta });
    if (r.usage) a.on.onUsage(r.usage);
    if (!r.toolCalls.length || round > MAX_ROUNDS) {
      if (!r.content) throw new Error(r.toolCalls.length ? '查找次数过多仍未得出结论，请缩小问题范围' : 'LLM 没有返回内容，请重试');
      own.push({ role: 'assistant', content: r.content });
      return { messages: own, truncated: r.finish === 'length' };
    }
    own.push({ role: 'assistant', content: r.content || null, tool_calls: r.toolCalls });
    const results = await Promise.all(r.toolCalls.map(async (c) => {
      let args: Record<string, unknown> = {}, out: string;
      try {
        const v: unknown = JSON.parse(c.function.arguments || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError();
        args = v as Record<string, unknown>;
        a.on.onTool(c.id, c.function.name, args, 'running');
        out = await a.exec(c.function.name, args, c.id);
      } catch (e) { out = `错误：${e instanceof SyntaxError ? '参数不是有效 JSON' : e instanceof Error ? e.message : String(e)}`; }
      a.on.onTool(c.id, c.function.name, args, out.startsWith('错误') ? 'error' : 'ok');
      return out;
    }));
    a.signal.throwIfAborted();
    r.toolCalls.forEach((c, i) => own.push({ role: 'tool', tool_call_id: c.id, content: results[i]! + (round === MAX_ROUNDS && i === results.length - 1 ? '\n\n（已达到工具调用上限，请基于已有信息直接作答，并说明未能确认的部分。）' : '') }));
  }
}
