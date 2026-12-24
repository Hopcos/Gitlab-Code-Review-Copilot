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
