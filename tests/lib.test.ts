import { afterEach, describe, expect, it, vi } from 'vitest';
import { annotateLines, parseDiff, sha1 } from '../lib/diff';
import { lineUrl, type JumpTarget } from '../lib/page';
import { getAll, getDiffs, parseMrUrl, type ApiGet } from '../lib/gitlab';
import { describeImport, importConfig, missingSecrets, parseConfig, redact } from '../lib/config';
import { extractCitations, plainCitations } from '../lib/citations';
import { buildMaterial, buildScope } from '../lib/context';
import { FINAL_NOTE, fitHistory, runAgent } from '../lib/agent';
import type { ChatMessage } from '../lib/llm';
import { loadMr } from '../lib/mr';
import { runTool, TOOLS } from '../lib/tools';
import { bindTools, compactJson, McpClient, setToolMode, toolKind, toolMode, type McpServerState } from '../lib/mcp';
import { autoSkills, globMatch } from '../lib/skills';
import { attachText, issueKeys } from '../lib/context';
import { adfToText, htmlToText } from '../lib/richtext';
import { issueToText, linksIn, pageToText, parseRefs, readRef, refMessages, suggestPages } from '../lib/refs';
import { emptyReview, escapeQuickActions, findingsText, commentBlock, commentMessages, isHidden, locateFinding, mentions, nextUnviewed, notePosition, POST_PATH, recordFindings, setViewed, viewState } from '../lib/review';
import { findMenu } from '../lib/menu';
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
    : /commits|pipelines/.test(p) ? [{ title: 'c1', status: 'failed' }] : { title: 'T', project_id: 7, source_project_id: 8, target_project_id: 7, diff_refs: { head_sha: 'H', base_sha: 'B', start_sha: 'S' } };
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
  const run = (exec = async () => 'R', signal = new AbortController().signal) => runAgent({ llm, prefix: [{ role: 'system', content: 'S' }], history: [], question: 'Q', tools: TOOLS, maxRounds: 3, exec, signal, on: { onDelta() {}, onRound() {}, onTool() {}, onUsage() {} } });

  it('执行工具后作答，工具出错也能继续', async () => {
    const f = vi.fn().mockResolvedValueOnce(call('1')).mockResolvedValueOnce(text('答'));
    vi.stubGlobal('fetch', f);
    const r = await run(async () => { throw new Error('断网'); });
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(r.messages[2]!.content).toBe('错误：断网');
    expect(JSON.parse(f.mock.calls[1]![1].body).messages).toHaveLength(4);
  });
  const sent = (f: ReturnType<typeof vi.fn>, i: number) => JSON.parse((f.mock.calls[i] as any)[1].body);
  it('到达轮数上限后要求直接作答', async () => {
    const f = vi.fn().mockImplementation(async () => (f.mock.calls.length > 3 ? text('答') : call('x')));
    vi.stubGlobal('fetch', f);
    const r = await run();
    expect(r.limited).toBe(true);
    expect(f).toHaveBeenCalledTimes(4);
    expect(sent(f, 2).tool_choice).toBeUndefined();
    expect(sent(f, 3)).toMatchObject({ tool_choice: 'none' });
    expect(sent(f, 3).tools.length).toBeGreaterThan(0);
    expect(sent(f, 3).messages.at(-1)).toEqual({ role: 'user', content: FINAL_NOTE });
    expect(JSON.stringify(r.messages)).not.toContain('查找次数已用完');
  });
  it('收尾时仍只要工具：再要一次，仍不行则报错', async () => {
    const f = vi.fn(async () => call('x'));
    vi.stubGlobal('fetch', f);
    await expect(run()).rejects.toThrow('次数过多');
    expect(f).toHaveBeenCalledTimes(5);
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

describe('MCP 权限', () => {
  const T = (name: string, annotations = {}) => ({ name, annotations });
  const c = { id: 'j', url: 'http://h/mcp' };
  it('按名称区分查询与修改', () => {
    for (const n of ['jira_get_issue_links', 'confluence_search', 'listUsers', 'jira_get_transitions']) expect(toolKind(T(n)), n).toBe('query');
    for (const n of ['jira_transition_issue', 'jira_link_issues', 'jira_add_comment', 'deletePage', 'jira_move_issues_to_sprint']) expect(toolKind(T(n)), n).toBe('mutate');
    expect(toolKind(T('foo'))).toBe('unknown');
    expect(toolKind(T('foo', { readOnlyHint: true }))).toBe('query');
    expect(toolKind(T('get_x', { destructiveHint: true }))).toBe('mutate');
  });
  it('修改类工具即使写入免确认清单，仍需确认', () => {
    expect(toolMode(c, T('get_a'))).toBe('auto');
    expect(toolMode(c, T('delete_a'))).toBe('off');
    expect(toolMode({ ...c, enabledTools: ['delete_a'], autoApprove: ['delete_a'] }, T('delete_a'))).toBe('confirm');
    expect(toolMode({ ...c, enabledTools: ['get_a'], autoApprove: [] }, T('get_a'))).toBe('confirm');
  });
  it('修改单个工具不影响其他工具', () => {
    const all = [T('get_a'), T('get_b'), T('add_c')];
    const n = setToolMode(c, all, 'get_a', 'off');
    expect(all.map((t) => toolMode(n, t))).toEqual(['off', 'auto', 'off']);
    expect(all.map((t) => toolMode(setToolMode(n, all, 'add_c', 'confirm'), t))).toEqual(['off', 'auto', 'confirm']);
  });
  it('绑定名称唯一且可还原', () => {
    const st = (id: string, tools: string[]): McpServerState => ({ config: { id, url: c.url }, client: null as never, status: 'ok', tools: tools.map((x) => T(x)) });
    const long = 'get_' + 'x'.repeat(80);
    const { defs, map } = bindTools([st('a', ['get_a', long + '1', long + '2']), st('中文', ['get_a'])]);
    expect(new Set(defs.map((d) => d.function.name)).size).toBe(4);
    expect(defs.every((d) => /^[\w-]{1,64}$/.test(d.function.name))).toBe(true);
    expect(map.get('mcp2_get_a')!.server.config.id).toBe('中文');
  });
  it('精简 JSON，非 JSON 原样保留', () => {
    expect(compactJson('{"a":1,"self":"u","b":null,"c":{"avatarUrls":{"x":1}},"d":[{},0,false]}')).toBe('{"a":1,"d":[0,false]}');
    expect(compactJson('hello')).toBe('hello');
  });
  it('会话过期时重新握手并重试一次', async () => {
    let n = 0; const log: string[] = [];
    vi.stubGlobal('fetch', async (_: string, i: RequestInit) => {
      const m = JSON.parse(i.body as string), sid = (i.headers as Record<string, string>)['Mcp-Session-Id'];
      log.push(m.method);
      if (m.method === 'initialize') return new Response(JSON.stringify({ id: m.id, result: { protocolVersion: '2025-06-18' } }), { headers: { 'content-type': 'application/json', 'mcp-session-id': `s${++n}` } });
      if (m.id === undefined) return new Response(null, { status: 202 });
      if (sid === 's1') return new Response('', { status: 404 });
      return new Response(`data: ${JSON.stringify({ id: m.id, result: { isError: true, content: [{ type: 'text', text: '无权限' }] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    });
    expect(await new McpClient(c).callTool('get_a', {}, new AbortController().signal)).toBe('错误：无权限');
    expect(log.filter((x) => x === 'tools/call')).toHaveLength(2);
    vi.unstubAllGlobals();
  });
});

describe('SKILL 与输入菜单', () => {
  it('路径匹配', () => {
    const yes = [['**/order/**', 'src/order/a.ts'], ['**/order/**', 'order/a/b.ts'], ['*.ts', 'x/y/a.ts'], ['src/*/a.?s', 'src/m/a.ts'], ['**/*.{ts,sql}', 'a.sql'], ['src/', 'src/a/b']];
    const no = [['**/order/**', 'src/orderx/a.ts'], ['src/*.ts', 'src/a/b.ts'], ['*.ts', 'a.tsx'], ['', 'a']];
    for (const [g, p] of yes) expect(globMatch(g!, p!), `${g} ${p}`).toBe(true);
    for (const [g, p] of no) expect(globMatch(g!, p!), `${g} ${p}`).toBe(false);
  });
  it('恶意模式不会卡死', () => { const t = performance.now(); globMatch('**/'.repeat(60) + '*a*a*a*a*b', 'a/'.repeat(60) + 'a'.repeat(200)); expect(performance.now() - t).toBeLessThan(200); });
  it('只有启用且匹配的才自动生效；配置缺指令时报错', () => {
    const s = cfg({ skills: [{ id: 'a', match: ['*.ts'], instructions: 'x' }, { id: 'b', match: ['*.ts'], instructions: 'x', enabled: false }, { id: 'c', instructions: 'x' }] }).skills;
    expect(autoSkills(s, ['q/a.ts']).map((x) => x.id)).toEqual(['a']);
    expect(() => cfg({ skills: [{ id: 'a' }] })).toThrow('instructions');
  });
  it('触发位置', () => {
    expect(findMenu('/', 1)).toEqual({ kind: '/', start: 0, query: '' });
    expect(findMenu('看 @Serv', 7)).toEqual({ kind: '@', start: 2, query: 'serv' });
    expect(findMenu('看 @src/a', 8)).toMatchObject({ kind: '@', query: 'src/a' });
    for (const t of ['a@b', 'src/a', '1 / 2', '/a b']) expect(findMenu(t, t.length), t).toBeNull();
  });
  it('提取单号与指定文件', async () => {
    const ix = await load();
    expect(issueKeys({ ...ix, title: 'ORDER-12 用 UTF-8', source: 'feature/ABC-3-x' })).toEqual(['ORDER-12', 'ABC-3']);
    expect(attachText([ix.files[0]!], true)).not.toContain('| c');
    expect(attachText([ix.files[0]!, ix.files[3]!], false)).toMatch(/\+11\| c[\s\S]*big\.ts（无可用 diff/);
  });
});

describe('参考资料', () => {
  const PAGE = 'https://x.atlassian.net/wiki/spaces/DEMO/pages/1234567890/DEMO-1234+order-service+%E6%96%87%E6%A1%A3';
  const doc = (...content: object[]) => ({ type: 'doc', version: 1, content });
  const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const T = (name: string, arg: string) => ({ name, inputSchema: { type: 'object', properties: { [arg]: { type: 'string' }, limit: {}, includeBody: {} }, required: [arg] } });
  const server = (call: (n: string, a: any) => { isError: boolean; text: string }, tools = [T('jira_get_issue', 'issueKey'), T('jira_get_issue_links', 'issueKey'), T('confluence_get_page', 'pageIdOrUrl'), T('confluence_search', 'cql')]): McpServerState[] =>
    [{ config: { id: 'j', url: 'http://h' }, status: 'ok', tools, client: { callRaw: async (n: string, a: any) => call(n, a) } as never }];
  const sig = new AbortController().signal;

  it('识别链接与单号', () => {
    const r = parseRefs(`${PAGE}，demo-1234 https://x.atlassian.net/browse/ABC-1?x=1 https://x.atlassian.net/jira/boards/1?selectedIssue=ABC-2 https://evil.com/a 你好 ABC-1`);
    expect(r.items.map((x) => [x.kind, x.id, x.title])).toEqual([['page', '1234567890', 'DEMO-1234 order-service 文档'], ['jira', 'DEMO-1234', 'DEMO-1234'], ['jira', 'ABC-1', 'ABC-1'], ['jira', 'ABC-2', 'ABC-2']]);
    expect(r.unknown).toEqual(['https://evil.com/a', '你好']);
    expect(parseRefs('javascript:alert(1)').items).toEqual([]);
    expect(linksIn(`见 [文档](${PAGE}) 和 https://a.com`).map((x) => x.id)).toEqual(['1234567890']);
  });
  it('ADF 转文本', () => {
    const li = (...c: object[]) => ({ type: 'listItem', content: c });
    expect(adfToText(doc({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] }, { type: 'bulletList', content: [li(p('a'), { type: 'bulletList', content: [li(p('b'))] })] },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [p('x'), p('y')] }, { type: 'tableCell', content: [p('z')] }] }] }))).toBe('## 标题\n- a\n  - b\n\n| x y | z |');
  });
  it('Confluence 存储格式转文本', () => {
    const t = htmlToText('<h2>规则</h2><p>金额 &gt;= 10&nbsp;元 <a href="https://a.b/c">链接</a></p><ul><li>一</li><li>二</li></ul><table><tbody><tr><th><p>列1</p></th><th>列2</th></tr><tr><td><p>a</p><p>b</p></td><td>c</td></tr></tbody></table><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">cs</ac:parameter><ac:plain-text-body><![CDATA[if (a < b && c > d) {\n  x();\n}]]></ac:plain-text-body></ac:structured-macro><script>evil()</script>');
    expect(t).toContain('## 规则');
    expect(t).toContain('金额 >= 10 元 链接（https://a.b/c）');
    expect(t).toMatch(/- 一\n- 二/);
    expect(t).toMatch(/\| 列1 \| 列2 \|\n\| a b \| c \|/);
    expect(t).toContain('if (a < b && c > d) {\n  x();\n}');
    expect(t).not.toMatch(/evil|language|<\/?t/);
  });
  it('Jira 单只提取有用字段', () => {
    const r = issueToText({ issue: { key: 'A-1', names: { customfield_1: '验收标准' }, fields: { summary: '标题', status: { name: '进行中' }, description: doc(p('做这个')), customfield_1: doc(p('必须幂等')), customfield_2: { id: 3 }, comment: { comments: [{ author: { displayName: 'X' }, created: '2026-01-02T', body: doc(p('改为 B')) }] }, issuelinks: [{ type: { outward: '阻塞' }, outwardIssue: { key: 'A-2', fields: { summary: 's' } } }] } } })!;
    expect(r.title).toBe('A-1 标题');
    for (const x of ['做这个', '## 验收标准\n必须幂等', '【X 2026-01-02】改为 B', '阻塞 A-2 s']) expect(r.text).toContain(x);
    expect(r.text).not.toContain('customfield');
  });
  it('兼容多种页面返回格式', () => {
    const html = '<p>正文内容</p>';
    for (const s of [JSON.stringify({ page: { id: '1', title: 'T', body: { storage: { value: html } } } }), JSON.stringify({ title: 'T', content: html }), JSON.stringify({ title: 'T', body: { atlas_doc_format: { value: JSON.stringify(doc(p('正文内容'))) } } }), JSON.stringify({ title: 'T', body: doc(p('正文内容')) })]) expect(pageToText(s), s).toEqual({ title: 'T', text: '正文内容' });
    expect(pageToText('# 直接是 Markdown').text).toBe('# 直接是 Markdown');
  });
  it('body_text 按纯文本读取；被服务端截断时标为部分内容', async () => {
    const get = (body_text: string) => readRef(server(() => ({ isError: false, text: JSON.stringify({ page: { id: '7', title: '文档', body_text, body_html: '' } }) })), { kind: 'page', id: '7', title: 'x' }, sig);
    expect(await get('参数 <id> 与 <reason>')).toMatchObject({ status: 'full', title: '文档', content: '参数 <id> 与 <reason>' });
    const r = await get('开头\n[… truncated at 60000 chars]');
    expect(r.status).toBe('partial');
    expect(r.note).toContain('60000 字处');
    expect(refMessages([r])[0]!.content).toContain('只是部分内容');
  });
  it('读不到全文时退回搜索摘要，并标明不完整', async () => {
    const calls: any[] = [];
    const s = server((n, a) => { calls.push([n, a]); return n === 'confluence_get_page' ? { isError: true, text: 'Jira API Error [410]: gone' } : { isError: false, text: JSON.stringify({ search: { results: [{ id: '7', title: '文档', excerpt: '开头' }] } }) }; });
    const r = await readRef(s, { kind: 'page', id: '7', title: 'x' }, sig);
    expect(r).toMatchObject({ status: 'partial', content: '开头', title: '文档' });
    expect(r.note).toContain('410');
    expect(calls).toEqual([['confluence_get_page', { pageIdOrUrl: '7' }], ['confluence_search', { cql: 'id = 7', limit: 5, includeBody: true }]]);
    expect(refMessages([r])[0]!.content).toContain('不能据此断定');
  });
  it('粘贴的全文优先，且不调用 MCP；没有 MCP 时给出原因', async () => {
    const none = server(() => { throw new Error('不应调用'); });
    expect(await readRef(none, { kind: 'page', id: '7', title: 'x', text: '全文' }, sig)).toMatchObject({ status: 'full', content: '全文' });
    const e = await readRef([], { kind: 'jira', id: 'A-1', title: 'A-1' }, sig);
    expect(e).toMatchObject({ status: 'error', content: '' });
    expect(refMessages([e])[0]!.content).toContain('未能读取');
    expect(refMessages([])).toEqual([]);
  });
  it('按单号推荐页面', async () => {
    const s = server((_, a) => ({ isError: false, text: JSON.stringify({ search: { results: [{ id: '9', title: a.cql }] } }) }));
    expect(await suggestPages(s, ['AB-1', '" OR 1'], sig)).toEqual([{ kind: 'page', id: '9', title: 'type = page AND title ~ "AB-1"' }]);
  });
});

describe('疑点、进度与评论', () => {
  let n = 0;
  const id = () => `f${++n}`;
  const item = (o = {}) => ({ title: '问题', path: 'src/a.ts', line: 11, severity: 'high', detail: 'd', comment: 'c', ...o });
  it('只收位置真实的疑点，不重复，误报不再提出', async () => {
    const ix = await load();
    const a = recordFindings(ix, emptyReview(), { findings: [item(), item({ line: 999 }), item({ title: '' }), item({ line: 11, deleted: true, title: '旧行' }), item({ title: '重复' })] }, true, id);
    expect(a.added).toBe(2);
    expect(a.review.findings.map((f) => [f.title, f.old, f.text])).toEqual([['问题', false, 'c'], ['旧行', true, 'b']]);
    expect(a.message).toContain('不在本 MR 的 diff 中');
    const judged = { ...a.review, findings: a.review.findings.map((f) => ({ ...f, status: 'false' as const })) };
    const b = recordFindings(ix, judged, { findings: [item()] }, true, id);
    expect(b.added).toBe(0);
    expect(b.message).toMatch(/^错误：.*误报/);
    expect(findingsText(judged.findings)).toContain('[用户判定为误报] src/a.ts:11');
    expect(recordFindings(ix, judged, { findings: 'x' }, true, id).message).toContain('不能为空');
  });
  it('新提交后按内容重新定位', async () => {
    const ix = await load(), f = recordFindings(ix, emptyReview(), { findings: [item()] }, true, id).review.findings[0]!;
    const lines = ix.files[0]!.lines.map((l) => ({ ...l, newNo: l.newNo + 5 }));
    const v2 = { ...ix, headSha: 'H2', files: [{ ...ix.files[0]!, lines }, ...ix.files.slice(1)] };
    expect(locateFinding(v2, f)).toMatchObject({ from: 16, line: { text: 'c' } });
    expect(locateFinding({ ...v2, files: [{ ...ix.files[0]!, lines: [] }] }, f).line).toBeUndefined();
  });
  it('进度：改动变化后需重看，锁文件不计入，循环查找下一个', async () => {
    const ix = await load(), [a, b, lock, big] = ix.files as [any, any, any, any];
    let r = setViewed(ix, emptyReview(), [a], true);
    expect([viewState(ix, r, a), viewState(ix, r, b)]).toEqual(['viewed', 'none']);
    expect(viewState(ix, r, { ...a, diff: a.diff + '+x' })).toBe('changed');
    expect(nextUnviewed(ix, r)?.path).toBe('src/b.ts');
    r = setViewed(ix, r, [b], true);
    expect(nextUnviewed(ix, r, b.hash)?.path).toBe('big.ts');
    expect(nextUnviewed(ix, setViewed(ix, r, [big], true), lock.hash)).toBeUndefined();
    expect(viewState({ ...ix, headSha: 'H2' }, setViewed(ix, r, [big], true), big)).toBe('changed');
  });
  it('先人后 AI：看完文件前隐藏', async () => {
    const ix = await load(), r = recordFindings(ix, emptyReview(), { findings: [item()] }, true, id).review, f = r.findings[0]!;
    expect(isHidden(ix, r, f, true)).toBe(true);
    expect(isHidden(ix, r, f, false)).toBe(false);
    expect(isHidden(ix, r, { ...f, fromMr: false }, true)).toBe(false);
    expect(isHidden(ix, setViewed(ix, r, [ix.files[0]!], true), f, true)).toBe(false);
    expect(isHidden({ ...ix, files: [{ ...ix.files[0]!, noise: true }] }, r, f, true)).toBe(false);
  });
  it('转义后不存在任何会被 GitLab 执行的快捷命令', () => {
    for (const s of ['/approve', 'a\n/merge\nb', 'a\r/close', 'a\r\n/merge', '```\n/merge\n```', '```\n/a\n```\n/merge', '~~~\n```\n~~~\n/merge', 'x\u2028/merge', '```\n未闭合\n/approve']) {
      expect(escapeQuickActions(s), JSON.stringify(s)).not.toMatch(/(^|[\r\n\u2028\u2029])\//);
    }
    expect(escapeQuickActions('/merge\n```\n/api/x\n```')).toBe('\\/merge\n```\n /api/x\n```');
    expect(escapeQuickActions('见 src/a.ts 和 a/b')).toBe('见 src/a.ts 和 a/b');
  });
  it('识别会通知的人，忽略代码', () => expect(mentions('@all 请看 a@b.com `@Inject` @li.si\n```\n@Test\n```')).toEqual(['@all', '@li.si']));
  it('评论位置：新增、删除、上下文行', async () => {
    const ix = await load(), f = ix.files[0]!, at = (i: number) => notePosition(ix, { path: f.path, from: 1, to: 1, old: false, file: f, line: f.lines[i] }) as any;
    expect(at(2)).toEqual({ position_type: 'text', base_sha: 'B', start_sha: 'S', head_sha: 'H', old_path: 'src/a.ts', new_path: 'src/a.ts', new_line: 11 });
    expect([at(1).new_line, at(1).old_line]).toEqual([undefined, 11]);
    expect([at(4).new_line, at(4).old_line]).toEqual([13, 12]);
    expect(notePosition({ ...ix, startSha: '' }, { path: '', from: 1, to: 1, old: false, file: f, line: f.lines[0] })).toBeNull();
  });
  it('页面侧只放行两个评论接口', () => {
    expect(POST_PATH.test('/api/v4/projects/a%2Fb/merge_requests/1/draft_notes')).toBe(true);
    for (const p of ['/api/v4/projects/a%2Fb/merge_requests/1/approve', '/api/v4/projects/1/merge_requests/1/merge', '/api/v4/projects/1/merge_requests/1/draft_notes/bulk_publish', '/api/v4/projects/1/merge_requests/1/discussions?x', 'https://e.com/api/v4/projects/1/merge_requests/1/discussions']) expect(POST_PATH.test(p), p).toBe(false);
  });
  it('只把标记为 comment 的代码块当作评论，代码不算', () => {
    expect(commentBlock('问题代码：\n```ts\nconst a = 1;\n```\n建议：\n```comment\n缺少校验。\n请补上。\n```\n')).toBe('缺少校验。\n请补上。');
    for (const s of ['```ts\nconst a = 1;\n```', '```\nx\n```', '无']) expect(commentBlock(s), s).toBe('');
  });
  it('生成评论的要求：简短、直指问题，并指明所在行', () => {
    const [sys, user] = commentMessages('有什么问题', '分析'.repeat(20_000), 'zh-CN', { path: 'a.ts', line: 3, text: '  pay();' });
    expect(sys!.content).toContain('不超过 3 句');
    expect(sys!.content).toContain('使用语言：zh-CN');
    expect(user!.content).toContain('a.ts:3 这一行：pay();');
    expect((user!.content as string).length).toBeLessThan(21_000);
  });
});
