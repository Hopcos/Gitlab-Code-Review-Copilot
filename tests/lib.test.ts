import { describe, expect, it } from 'vitest';
import { annotate, parseDiff, sha1 } from '../lib/diff';
import { lineUrl, type JumpTarget } from '../lib/page';
import { getAll, getDiffs, parseMrUrl, type ApiGet } from '../lib/gitlab';
import { parseConfig } from '../lib/config';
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
    expect(annotate({ old_path: 'a', new_path: 'a', diff: D })).toContain('-11| b\n+11| c');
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
describe('安全与配置', () => {
  it('拒绝跨 origin 请求', () => expect(() => createFetcher('http://a:1/v1')('http://a:2/x')).toThrow('已阻止'));
  it('activeLlm 必须存在', () => expect(() => parseConfig('{"version":1,"gitlab":{"baseUrl":"https://g"},"activeLlm":"x","llms":[]}')).toThrow('activeLlm'));
});
