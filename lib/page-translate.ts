import type { ChatMessage } from './llm';
import { PAGE_TRANSLATE_PROMPT } from './prompts';
import { TARGET_NAMES } from './translate';

/** 网页翻译的单批大小：字符数与段数都有限制，避免一次请求过长。 */
const MAX_CHARS = 2500, MAX_ITEMS = 40;

/** 把整页文字按顺序切成连续的批次，返回每批的 [起始, 结束) 下标。 */
export function chunkTexts(texts: string[], maxChars = MAX_CHARS, maxItems = MAX_ITEMS): [number, number][] {
  const out: [number, number][] = [];
  let start = 0, chars = 0;
  for (let i = 0; i < texts.length; i++) {
    const n = texts[i]!.length;
    if (i > start && (chars + n > maxChars || i - start >= maxItems)) { out.push([start, i]); start = i; chars = 0; }
    chars += n;
  }
  if (start < texts.length) out.push([start, texts.length]);
  return out;
}

/** 发给模型的请求：系统提示说明是 JSON 数组与目标语言，用户消息是待翻译的字符串数组。 */
export function pageTranslateMessages(target: 'zh' | 'en', texts: string[]): ChatMessage[] {
  return [
    { role: 'system', content: PAGE_TRANSLATE_PROMPT.replaceAll('{{target}}', TARGET_NAMES[target]) },
    { role: 'user', content: JSON.stringify(texts) },
  ];
}

/** 解析模型返回的 JSON 字符串数组；允许多包一层代码块；能容忍首尾多出的文字。 */
export function parseTranslations(content: string, expected: number): string[] {
  let text = content.trim();
  const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = fence[1]!.trim();
  let arr: unknown;
  try { arr = JSON.parse(text); } catch {
    // 有的模型会在数组前后加一句说明，取出最外层的 [ … ] 再试一次
    const a = text.indexOf('['), b = text.lastIndexOf(']');
    try { arr = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : undefined; } catch { arr = undefined; }
  }
  if (!Array.isArray(arr) || arr.length !== expected || arr.some((x) => typeof x !== 'string')) throw new Error(`翻译结果格式不对（原文 ${expected} 段），请重试`);
  return arr as string[];
}

/**
 * 注入页面：收集可见的文字节点，并把原值记在本页的隔离世界全局里，之后按同样顺序替换与还原。
 * 注意：这个函数会经 chrome.scripting.executeScript 注入，只能引用页面内的全局对象与自身，不能引用模块里的其他函数。
 * 若有上次写入的译文，先还原：只还原「当前内容仍是我们写入的那段译文」的节点，
 * 页面自己改过的节点（如 SPA 切换题目后框架写入的新文字）保持页面现状，不覆盖回旧原文。
 */
export function pageCollectTexts() {
  type St = { nodes: Text[]; orig: string[]; cur: string[]; applied: boolean };
  const g = window as unknown as { __crcPageTr?: St };
  const prev = g.__crcPageTr;
  if (prev?.applied) {
    for (let i = 0; i < prev.nodes.length; i++) {
      const x = prev.nodes[i];
      try { if (x && x.nodeValue === prev.cur[i]) x.nodeValue = prev.orig[i]!; } catch { /* 节点已被移除 */ }
    }
    prev.applied = false;
  }
  const docs: Document[] = [document];
  for (const f of document.querySelectorAll('iframe')) {
    try { if (f.contentDocument?.body) docs.push(f.contentDocument); } catch { /* 跨域内嵌页面读不到 */ }
  }
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP', 'SVG', 'MATH', 'TITLE']);
  const nodes: Text[] = [], cores: string[] = [], orig: string[] = [], cur: string[] = [];
  for (const d of docs) {
    if (!d.body) continue;
    const walker = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const el = n.parentElement;
      if (!el) continue;
      let skip = false;
      for (let e: Element | null = el; e; e = e.parentElement) {
        if (SKIP.has(e.tagName) || e.getAttribute('translate') === 'no' || e.classList?.contains('notranslate') || (e as HTMLElement).isContentEditable === true) { skip = true; break; }
      }
      if (skip) continue;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) continue;
      const raw = n.nodeValue ?? '';
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
      const core = m ? m[2]! : raw;
      if (!core || !/\p{L}/u.test(core)) continue;
      nodes.push(n); cores.push(core); orig.push(raw); cur.push(raw);
    }
  }
  g.__crcPageTr = { nodes, orig, cur, applied: false };
  return { texts: cores, count: nodes.length };
}

/** 注入页面：把一批译文按原节点的前后空白包回去写入。 */
export function pageApplyTexts(start: number, values: string[]) {
  type St = { nodes: Text[]; orig: string[]; cur: string[]; applied: boolean };
  const st = (window as unknown as { __crcPageTr?: St }).__crcPageTr;
  if (!st) return { ok: false };
  for (let i = 0; i < values.length; i++) {
    const n = st.nodes[start + i];
    if (!n) continue;
    const raw = st.orig[start + i] ?? '';
    const lead = /^\s*/.exec(raw)![0], trail = /\s*$/.exec(raw)![0];
    const text = lead + values[i]! + trail;
    n.nodeValue = text;
    st.cur[start + i] = text;
  }
  st.applied = true;
  return { ok: true };
}

/** 注入页面：把所有仍是我们写入的译文还原为原文（页面已自行改过的节点不动）。 */
export function pageRestoreTexts() {
  type St = { nodes: Text[]; orig: string[]; cur: string[]; applied: boolean };
  const st = (window as unknown as { __crcPageTr?: St }).__crcPageTr;
  if (!st?.applied) return { restored: false };
  for (let i = 0; i < st.nodes.length; i++) {
    const n = st.nodes[i];
    try { if (n && n.nodeValue === st.cur[i]) n.nodeValue = st.orig[i]!; } catch { /* 节点已被移除 */ }
  }
  st.applied = false;
  return { restored: true };
}
