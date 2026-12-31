import { describe, expect, it } from 'vitest';
import { fitHistory, totalTokens } from '../lib/agent';
import { describeImport, importConfig, normalizeConfig } from '../lib/config';
import { userContent, type ChatMessage } from '../lib/llm';
import { TRANSLATE_PROMPT } from '../lib/prompts';
import { detectTarget, translateMessages } from '../lib/translate';

const cfg = (o: object = {}) => normalizeConfig({ version: 1, llms: [{ id: 'a', baseUrl: 'https://llm.example.com/v1', model: 'm' }], ...o });

describe('翻译', () => {
  it('中文译成英文，其他译成中文', () => {
    for (const [s, want] of [['幂等', 'en'], ['画蛇添足', 'en'], ['这个 orderId 需要唯一索引，否则重试会重复', 'en'], ['idempotent', 'zh'], ['The order failed.', 'zh'], ['Set the title to 标题', 'zh'], ['これは日本語の文章です', 'zh'], ['123', 'zh']] as const) expect(detectTarget(s), s).toBe(want);
  });
  it('提示词换入目标语言，原文单独作为用户消息', () => {
    expect(translateMessages('译为 {{target}}', 'hi', 'auto')).toEqual([{ role: 'system', content: '译为 简体中文' }, { role: 'user', content: 'hi' }]);
    expect(translateMessages('自定义提示', 'hi', 'en')[0]!.content).toBe('自定义提示\n\n目标语言：English（英语）。');
    expect(TRANSLATE_PROMPT).toContain('{{target}}');
  });
  it('提示词写入配置，可修改，空白时回到默认', () => {
    expect(cfg().prompts.translate).toBe(TRANSLATE_PROMPT);
    expect(cfg({ prompts: { translate: '  ' } }).prompts.translate).toBe(TRANSLATE_PROMPT);
    expect(cfg({ prompts: { translate: 'x' } }).prompts.translate).toBe('x');
  });
  it('导入：对方未改过的默认提示词不覆盖本机修改', () => {
    const mine = cfg({ prompts: { translate: '我的' } });
    expect(importConfig(mine, cfg(), 'merge').prompts.translate).toBe('我的');
    expect(importConfig(mine, cfg({ prompts: { translate: '新的' } }), 'merge').prompts.translate).toBe('新的');
    expect(describeImport(mine, cfg({ prompts: { translate: '新的' } }))).toContain('变更 翻译提示词');
    expect(describeImport(mine, cfg())).not.toContain('变更 翻译提示词');
  });
});

describe('图片', () => {
  it('默认不支持多模态', () => {
    expect(cfg().llms[0]!.multimodal).toBe(false);
    expect(cfg({ llms: [{ id: 'a', baseUrl: 'https://llm.example.com/v1', model: 'm', multimodal: true }] }).llms[0]!.multimodal).toBe(true);
  });
  it('没有图片时内容保持纯文本', () => {
    expect(userContent('问', [])).toBe('问');
    expect(userContent('问', ['data:image/png;base64,AA'])).toEqual([{ type: 'text', text: '问' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }]);
  });
  it('图片按固定量计入上下文，而不是按编码长度', () => {
    const big = `data:image/png;base64,${'A'.repeat(900_000)}`;
    const m: ChatMessage = { role: 'user', content: userContent('问', [big]) };
    expect(totalTokens([m])).toBeGreaterThan(1500);
    expect(totalTokens([m])).toBeLessThan(2000);
    const llm = cfg().llms[0]!;
    expect(fitHistory([], [[m]], [], { ...llm, contextWindow: 20_000, maxOutputTokens: 8000 }).dropped).toBe(0);
  });
});

describe('网页翻译', () => {
  it('按字符数与段数切批，保持顺序且覆盖全部', async () => {
    const { chunkTexts } = await import('../lib/page-translate');
    expect(chunkTexts([])).toEqual([]);
    expect(chunkTexts(['a', 'b'])).toEqual([[0, 2]]);
    expect(chunkTexts(['aa', 'bb', 'cc'], 4, 10)).toEqual([[0, 2], [2, 3]]);
    expect(chunkTexts(['aa', 'bb', 'cc'], 3, 10)).toEqual([[0, 1], [1, 2], [2, 3]]);
    expect(chunkTexts(['a', 'b', 'c'], 100, 2)).toEqual([[0, 2], [2, 3]]);
    const all = ['x', 'y', 'z', 'w'];
    expect(chunkTexts(all, 2, 10).flatMap(([a, b]) => all.slice(a, b))).toEqual(all);
  });
  it('请求换成目标语言，原文以 JSON 数组发送', async () => {
    const { pageTranslateMessages } = await import('../lib/page-translate');
    const m = pageTranslateMessages('en', ['你好', '世界']);
    expect(m[0]!.content).toContain('English');
    expect(m[0]!.content).toContain('JSON');
    expect(m[1]!.content).toBe('["你好","世界"]');
    expect(pageTranslateMessages('zh', ['hi'])[0]!.content).toContain('简体中文');
  });
  it('解析译文：普通数组、代码块、带多余文字；长度不对或不是数组时报错', async () => {
    const { parseTranslations } = await import('../lib/page-translate');
    expect(parseTranslations('["a","b"]', 2)).toEqual(['a', 'b']);
    expect(parseTranslations('```json\n["a","b"]\n```', 2)).toEqual(['a', 'b']);
    expect(parseTranslations('结果如下：\n["a","b"]\n', 2)).toEqual(['a', 'b']);
    expect(() => parseTranslations('["a"]', 2)).toThrow('格式不对');
    expect(() => parseTranslations('{"a":1}', 1)).toThrow('格式不对');
    expect(() => parseTranslations('["a",1]', 2)).toThrow('格式不对');
    expect(() => parseTranslations('not json', 1)).toThrow('格式不对');
  });
  it('注入页面的函数只引用页面内对象，不引用模块里的其他函数', async () => {
    const m = await import('../lib/page-translate');
    for (const fn of [m.pageCollectTexts, m.pageApplyTexts, m.pageRestoreTexts]) {
      const src = fn.toString();
      expect(src).not.toMatch(/\b(undoTr|trGlobal|chunkTexts|parseTranslations|pageTranslateMessages)\b/);
    }
  });
});
