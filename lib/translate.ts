import type { ChatMessage } from './llm';

export type Target = 'auto' | 'zh' | 'en';
export const TARGET_NAMES = { zh: '简体中文', en: 'English（英语）' } as const;

/** 中文译成英文，其他语言译成中文。夹杂代码标识符的中文仍按中文处理。 */
export function detectTarget(text: string): 'zh' | 'en' {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return 'zh';
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = text.match(/[A-Za-z\u00C0-\u024F]+/g)?.length ?? 0;
  return han > 0 && han >= words ? 'en' : 'zh';
}

export function translateMessages(prompt: string, text: string, target: Target): ChatMessage[] {
  const name = TARGET_NAMES[target === 'auto' ? detectTarget(text) : target];
  const system = prompt.includes('{{target}}') ? prompt.replaceAll('{{target}}', name) : `${prompt}\n\n目标语言：${name}。`;
  return [{ role: 'system', content: system }, { role: 'user', content: text }];
}
