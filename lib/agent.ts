import type { LlmConfig } from './config';
import { isAcp } from './config';
import { streamChat, type ChatMessage, type ContentPart, type ToolDef, type Usage } from './llm';
import { estimateTokens } from './tokens';

const MARGIN = 4096;
const LOW_ROOM = 32_000; // 剩余上下文低于此值时不再继续查找
/** 只发给模型、不进入对话记录。实测仅靠 tool_choice 拦不住模型继续查找，须同时明确说明。 */
export const FINAL_NOTE = '查找次数已用完，现在不能再调用任何工具。请只依据已经读到的内容直接回答上面的问题，并说明哪些部分没能确认。';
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
  llm: LlmConfig; prefix: ChatMessage[]; history: ChatMessage[]; question: string | ContentPart[]; tools: ToolDef[]; maxRounds: number;
  exec: (name: string, args: Record<string, unknown>, id: string) => Promise<string>; signal: AbortSignal; on: AgentEvents;
}

/** 返回本轮新增的消息，供后续轮次使用；truncated 表示输出被长度上限截断，limited 表示查找被上限中止。 */
export async function runAgent(a: AgentInput): Promise<{ messages: ChatMessage[]; truncated: boolean; limited: boolean }> {
  const own: ChatMessage[] = [{ role: 'user', content: a.question }];
  const acp = isAcp(a.llm);
  let retried = false, forced = false;
  for (let round = 1; ; round++) {
    const messages = [...a.prefix, ...a.history, ...own];
    const room = a.llm.contextWindow - totalTokens(messages) - MARGIN;
    const final = forced || round > a.maxRounds || (round > 1 && room < Math.min(LOW_ROOM, a.llm.contextWindow / 8));
    const maxTokens = Math.min(a.llm.maxOutputTokens, room);
    if (maxTokens < 1024) throw new Error('内容已超出模型上下文上限，请新建对话或缩小范围');
    a.on.onRound();
    // 收尾时仍带工具定义，以免前缀缓存失效；本机代理由桥接程序限制调用次数，收尾时不再提供工具
    const r = await streamChat(a.llm, {
      messages: final ? [...messages, { role: 'user', content: FINAL_NOTE }] : messages,
      tools: acp && final ? [] : a.tools,
      ...(final && a.tools.length && { toolChoice: 'none' as const }),
      maxTokens, signal: a.signal, onDelta: a.on.onDelta,
      ...(acp && {
        acp: {
          maxRounds: a.maxRounds,
          exec: (n, args, id) => a.exec(n, args, id),
          onTool: (id, name, args, state) => a.on.onTool(id, name, args, state),
        },
      }),
    });
    if (r.usage) a.on.onUsage(r.usage);
    if (acp) {
      // 本机代理自己完成查找，一次问答即一轮；工具过程只做记录，不进对话内容
      if (r.content) { own.push({ role: 'assistant', content: r.content }); return { messages: own, truncated: r.finish === 'length', limited: final || !!r.limited }; }
      if (final) {
        if (retried) throw new Error('查找次数过多仍未得出结论，请缩小问题范围');
        retried = true; // 代理没有理会收尾要求，再要一次
        continue;
      }
      if (!r.limited) throw new Error('代理没有返回内容，请重试');
      forced = true; // 代理只查了工具没作答：不带工具再问一次（这次机会算在重试之内）
      retried = true;
      continue;
    }
    if (!r.toolCalls.length || final) {
      if (r.content) {
        own.push({ role: 'assistant', content: r.content });
        return { messages: own, truncated: r.finish === 'length', limited: final };
      }
      if (!final) throw new Error('LLM 没有返回内容，请重试');
      if (retried) throw new Error('查找次数过多仍未得出结论，请缩小问题范围');
      retried = true; // 模型没有理会收尾要求，再要一次
      continue;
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
    r.toolCalls.forEach((c, i) => own.push({ role: 'tool', tool_call_id: c.id, content: results[i]! }));
  }
}
