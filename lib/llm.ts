import type { LlmConfig } from './config';
import { createFetcher, sseData } from './net';

export interface ChatStats { firstTokenMs?: number; totalMs: number; promptTokens?: number; text: string }

export async function chat(c: LlmConfig, messages: { role: string; content: string }[], maxTokens: number, signal: AbortSignal): Promise<ChatStats> {
  const f = createFetcher(c.baseUrl, { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' });
  const t0 = performance.now();
  const res = await f(c.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST', signal,
    body: JSON.stringify({ model: c.model, stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens, messages }),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const s: ChatStats = { totalMs: 0, text: '' };
  for await (const d of sseData(res)) {
    if (d === '[DONE]') break;
    const j = JSON.parse(d);
    const delta = j.choices?.[0]?.delta;
    if (delta?.content || delta?.reasoning_content) s.firstTokenMs ??= Math.round(performance.now() - t0);
    if (delta?.content) s.text += delta.content;
    if (j.usage) s.promptTokens = j.usage.prompt_tokens;
  }
  s.totalMs = Math.round(performance.now() - t0);
  return s;
}
