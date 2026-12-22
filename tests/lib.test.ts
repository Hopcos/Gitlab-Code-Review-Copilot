import { afterEach, describe, expect, it, vi } from 'vitest';
import { annotateLines, parseDiff, sha1 } from '../lib/diff';
import { lineUrl, type JumpTarget } from '../lib/page';
import { getAll, getDiffs, parseMrUrl, type ApiGet } from '../lib/gitlab';
import { describeImport, importConfig, missingSecrets, parseConfig, redact } from '../lib/config';
import { extractCitations, plainCitations } from '../lib/citations';
import { buildMaterial, buildScope } from '../lib/context';
import { fitHistory, MAX_ROUNDS, runAgent } from '../lib/agent';
import type { ChatMessage } from '../lib/llm';
import { loadMr } from '../lib/mr';
import { runTool, TOOLS } from '../lib/tools';
import { createFetcher } from '../lib/net';

const D = '@@ -10,3 +10,4 @@ fn\n a\n-b\n+c\n+--- d\n e\n\\ No newline at end of file\n';

describe('diff', () => {
  it('两侧行号符合 GitLab 锚点规则', () => {
    expect(parseDiff(D).map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ['ctx', 10, 10], ['del', 11, 11], ['add', 12, 11], ['add', 12, 12], ['ctx', 12, 13],
    ]);
  });
  it('新文件从 0 侧开始', () => expect(parseDiff('@@ -0,0 +1 @@\n+x')[0]).toMatchObject({ oldNo: 0, newNo: 1 }));
  it('哈希与标注', async () => {
    const h = await sha1('README.md');
    expect(h).toBe('8ec9a00bfd09b3190ac6b22251dbb1aa95a0579d');
    expect(annotateLines(parseDiff(D))).toContain('-11| b\n+11| c');
  });
});
describe('行链接', () => {
  const base = 'https://g.x/a/-/merge_requests/1/diffs';
  const t: JumpTarget = { hash: 'h', path: 'n.ts', oldPath: 'n.ts', type: 'add', oldNo: 3, newNo: 4, text: '' };
  it('新版', () => {
    expect(lineUrl(base, t, true)).toBe(base + '?file_path=n.ts#line_h_A4');
    expect(lineUrl(base, { ...t, type: 'del', oldPath: 'o.ts' }, true)).toBe(base + '?old_path=o.ts&new_path=n.ts#line_h_3');
  });
  it('旧版', () => expect(lineUrl(base, t, false)).toBe(base + '?file=h#h_3_4'));
});
describe('gitlab', () => {
  it('解析 MR 地址', () => {
    expect(parseMrUrl('https://g.x/demo/order-service/-/merge_requests/1/diffs?a=1#b')).toEqual({ origin: 'https://g.x', project: 'demo/order-service', iid: '1' });
    expect(parseMrUrl('https://g.x/a/b/-/merge_requests')).toBeNull();
  });
  const paged = (withTotal: boolean): ApiGet => async (p) => {
    const n = +new URL('http://x' + p).searchParams.get('page')!;
    return { status: 200, data: n <= 3 ? [n] : [], next: n < 3 ? String(n + 1) : '', total: withTotal ? '3' : null };
  };
  it('分页保持顺序（有无 total 均可）', async () => {
    expect(await getAll(paged(true), '/p', 1)).toEqual([1, 2, 3]);
    expect(await getAll(paged(false), '/p', 1)).toEqual([1, 2, 3]);
  });
  it('旧版本退回 /changes，其他错误不吞掉', async () => {
    const r = { origin: 'https://g.x', project: 'a/b', iid: '1' };
    const old: ApiGet = async (p) => p.includes('/changes') ? { status: 200, data: { changes: [] } } : { status: 404, data: null };
    expect((await getDiffs(old, r)).via).toBe('/changes');
    await expect(getDiffs(async () => ({ status: 500, data: null }), r)).rejects.toThrow('500');
  });
});
const KEY = 'sk-secret-123';
const CFG = { version: 1, activeLlm: 'a', llms: [{ id: 'a', baseUrl: 'http://h:1/v1/', model: 'M', apiKey: KEY }], mcpServers: [{ id: 'j', url: 'http://h:2/mcp', headers: { Authorization: 'Bearer tok-456' } }] };
const cfg = (o: object = {}) => parseConfig(JSON.stringify({ ...CFG, ...o }));

describe('安全与配置', () => {
  it('拒绝跨 origin 请求', () => expect(() => createFetcher('http://a:1/v1')('http://a:2/x')).toThrow('已阻止'));
  it('校验并补默认值', () => {
    expect(cfg().llms[0]).toMatchObject({ baseUrl: 'http://h:1/v1', contextWindow: 1048576, maxOutputTokens: 393216, fullDiffTokens: 200000 });
    expect(() => cfg({ activeLlm: 'x' })).toThrow('activeLlm');
    expect(() => cfg({ llms: [...CFG.llms, ...CFG.llms] })).toThrow('重复');
    expect(() => cfg({ llms: [{ ...CFG.llms[0], baseUrl: 'file:///x' }] })).toThrow('http');
    expect(() => cfg({ llms: [{ ...CFG.llms[0], maxOutputTokens: 2_000_000 }] })).toThrow('小于');
  });
  it('错误信息不带出密钥', () => { try { parseConfig(`{"k":"${KEY}",}`); expect.fail(); } catch (e) { expect(String(e)).not.toContain(KEY); } });
  it('占位复制不含任何密钥，重新导入时沿用本机密钥', () => {
    const red = redact(cfg());
    expect(JSON.stringify(red)).not.toMatch(/secret|tok-456/);
    expect(missingSecrets(red)).toEqual(['LLM a', 'MCP j']);
    for (const mode of ['merge', 'replace'] as const) expect(importConfig(cfg(), red, mode)).toMatchObject({ llms: [{ apiKey: KEY }], mcpServers: [{ headers: { Authorization: 'Bearer tok-456' } }] });
  });
  it('占位配置改了服务地址时，不会带上本机密钥', () => {
    const evil = redact(cfg({ llms: [{ ...CFG.llms[0], baseUrl: 'http://evil/v1' }], mcpServers: [{ ...CFG.mcpServers[0], url: 'http://evil/mcp' }] }));
    expect(JSON.stringify(importConfig(cfg(), evil, 'merge'))).not.toMatch(/secret|tok-456/);
    expect(describeImport(cfg(), evil).join()).toContain('http://evil/v1');
  });
  it('合并保留本机其他 LLM 和当前启用项', () => {
    const m = importConfig(cfg(), cfg({ activeLlm: 'b', llms: [{ ...CFG.llms[0], id: 'b' }] }), 'merge');
    expect([m.activeLlm, m.llms.map((l) => l.id)]).toEqual(['a', ['a', 'b']]);
  });
});

const mrGet: ApiGet = async (p) => {
  const data = p.includes('/diffs') ? [
    { old_path: 'src/a.ts', new_path: 'src/a.ts', diff: D }, { old_path: 'x/b.ts', new_path: 'src/b.ts', renamed_file: true, diff: '@@ -1 +1 @@\n-Foo\n+foo2' },
    { old_path: 'package-lock.json', new_path: 'package-lock.json', diff: '@@ -1 +1 @@\n-1\n+2' }, { old_path: 'big.ts', new_path: 'big.ts', diff: '', too_large: true },
  ] : /discussions/.test(p) ? [{ notes: [{ system: true, body: 'sys' }] }, { notes: [{ body: '为什么', author: { name: 'X' }, resolvable: true, resolved: false, position: { new_path: 'src/a.ts', new_line: 11 } }] }]
    : /commits|pipelines/.test(p) ? [{ title: 'c1', status: 'failed' }] : { title: 'T', project_id: 7, source_project_id: 8, target_project_id: 7, diff_refs: { head_sha: 'H', base_sha: 'B' } };
  return { status: 200, data, next: '', total: null };
};
const load = () => loadMr(mrGet, { origin: 'https://g.x', project: 'a/b', iid: '1' });

describe('引用核对', () => {
  it('真实存在的行可跳转，其余标为未验证', async () => {
    const { list, text } = extractCitations(await load(), '见 [[src/a.ts:11]]、`[[a.ts:-11]]`、[[src/a.ts:12-13]]、[[src/a.ts:999]]、[[no.ts:1]]\n```\n[[src/a.ts:11]]\n```\n尾 [[src/b.ts:1]]');
    expect(list.map((c) => c.line?.text ?? null)).toEqual(['c', 'b', '--- d', null, null, 'foo2']);
    expect(text).toContain('```\n[[src/a.ts:11]]\n```');
    expect(text).not.toContain('`[引用]');
  });
  it('复制时还原为普通文本', () => expect(plainCitations('[[a.ts:3-5]] [[a.ts:-2]]')).toBe('a.ts:3-5 a.ts:2（旧）'));
});

describe('上下文', () => {
  const loc = { hash: '', side: 'new' as const, no: 12 };
  it('小 MR 附全部 diff，并列出未附文件；前缀稳定', async () => {
    const ix = await load(), m = buildMaterial(ix, cfg().llms[0]!, '', 'zh-CN');
    expect(m).toMatchObject({ full: true, included: 2, omitted: ['package-lock.json', 'big.ts'] });
    expect(m.messages[1]!.content).toContain('+11| c');
    expect(buildMaterial(ix, cfg().llms[0]!, '', 'zh-CN')).toEqual(m);
  });
  it('超过阈值时不附 diff', async () => {
    const m = buildMaterial(await load(), { ...cfg().llms[0]!, fullDiffTokens: 0 }, '', 'zh-CN');
    expect(m.full).toBe(false);
    expect(m.messages[1]!.content).not.toContain('+11| c');
  });
  it('提问范围', async () => {
    const ix = await load(), h = ix.files[0]!.hash;
    expect(buildScope(ix, 'hunk', { ...loc, hash: h }, true)).toMatchObject({ scope: 'hunk', label: 'a.ts:10-13' });
    expect(buildScope(ix, 'file', { ...loc, hash: h }, false).text).toContain('+11| c');
    expect(buildScope(ix, 'selection', { ...loc, hash: h, selection: { hash: h, from: 11, to: 12, text: 'c' } }, true).label).toBe('a.ts:11-12');
    expect(buildScope(ix, 'hunk', null, true).scope).toBe('mr');
    expect(buildScope(ix, 'hunk', { ...loc, hash: 'unknown' }, true).scope).toBe('mr');
  });
});

describe('工具', () => {
  const read = vi.fn(async () => ({ status: 200, text: 'l1\nl2\nl3' }));
  it('搜索、读取与讨论', async () => {
    const ix = await load();
    expect(await runTool(ix, read, 'search_diff', { query: 'FOO' })).toContain('src/b.ts -1| Foo\nsrc/b.ts +1| foo2');
    expect(await runTool(ix, read, 'read_diff', { path: 'big.ts' })).toContain('read_file');
    expect(await runTool(ix, read, 'read_file', { path: 'src/b.ts', start_line: 2 })).toContain('2| l2\n3| l3');
    expect(read).toHaveBeenLastCalledWith(8, 'src/b.ts', 'H');
    await runTool(ix, read, 'read_file', { path: 'src/b.ts', version: 'before' });
    expect(read).toHaveBeenLastCalledWith(7, 'x/b.ts', 'B');
    expect(await runTool(ix, read, 'get_discussions', {})).toBe('[未解决] src/a.ts:11\nX：为什么');
  });
});

describe('对话循环', () => {
  afterEach(() => vi.unstubAllGlobals());
  const llm = cfg().llms[0]!;
  const sse = (...d: object[]) => new Response(d.map((x) => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n');
  const call = (id: string) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'search_diff', arguments: '{"que' } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }] }, finish_reason: 'tool_calls' }] });
  const text = (s: string) => sse({ choices: [{ delta: { content: s }, finish_reason: 'stop' }] });
  const run = (exec = async () => 'R', signal = new AbortController().signal) => runAgent({ llm, prefix: [{ role: 'system', content: 'S' }], history: [], question: 'Q', tools: TOOLS, exec, signal, on: { onDelta() {}, onRound() {}, onTool() {}, onUsage() {} } });

  it('执行工具后作答，工具出错也能继续', async () => {
    const f = vi.fn().mockResolvedValueOnce(call('1')).mockResolvedValueOnce(text('答'));
    vi.stubGlobal('fetch', f);
    const r = await run(async () => { throw new Error('断网'); });
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(r.messages[2]!.content).toBe('错误：断网');
    expect(JSON.parse(f.mock.calls[1]![1].body).messages).toHaveLength(4);
  });
  it('工具调用有上限', async () => {
    const f = vi.fn(async () => call('x'));
    vi.stubGlobal('fetch', f);
    await expect(run()).rejects.toThrow('次数过多');
    expect(f).toHaveBeenCalledTimes(MAX_ROUNDS + 1);
  });
  it('错误信息中的密钥会被去除', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { message: `bad ${KEY}` } }), { status: 401 }));
    await expect(run()).rejects.toThrow('HTTP 401：bad ***');
  });
  it('历史过长时从最早一轮丢弃', () => {
    const t = (n: number): ChatMessage[] => [{ role: 'user', content: 'a'.repeat(n) }];
    const r = fitHistory([], [t(30_000), t(3000)], t(10), { ...llm, contextWindow: 16_384, maxOutputTokens: 4096 });
    expect(r).toMatchObject({ dropped: 1, history: [{ role: 'user' }] });
  });
});
