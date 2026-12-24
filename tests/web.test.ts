import { describe, expect, it } from 'vitest';
import { pageAttacher, pageHeader, siteOf, siteOrigin, type PageSnapshot } from '../lib/web';

const page = (o: Partial<PageSnapshot> = {}): PageSnapshot => ({ url: 'https://docs.example.com/a', title: '说明', selection: '', text: '正文', truncated: false, ...o });

describe('通用对话', () => {
  it('按域名划分，子域名独立，端口不区分', () => {
    expect(siteOf('https://docs.example.com/a?x=1')).toBe('docs.example.com');
    expect(siteOf('http://docs.example.com:8080/b')).toBe('docs.example.com');
    expect(siteOf('https://a.docs.example.com/')).toBe('a.docs.example.com');
    for (const u of ['chrome://extensions', 'about:blank', 'file:///c:/a.txt', '', undefined]) expect(siteOf(u)).toBe('');
    expect(siteOrigin('http://docs.example.com:8080/b')).toBe('http://docs.example.com/*');
  });
  it('说明页面、选中文字和截断', () => {
    expect(pageHeader(page())).toBe('提问时用户正在看网页《说明》 https://docs.example.com/a');
    expect(pageHeader(page({ selection: '一段', truncated: true }))).toContain('用户选中了以下文字：\n一段');
  });
  it('同一份页面内容只附一次，页面变化后重新附上', () => {
    const attach = pageAttacher();
    expect(attach('问1', page())).toContain('<page url="https://docs.example.com/a">\n正文\n</page>');
    expect(attach('问2', page())).toBe('（页面内容与前面提问时相同，见上文）\n\n问2');
    expect(attach('问3', page({ text: '新正文' }))).toContain('新正文');
    expect(attach('问4')).toBe('问4');
    expect(attach('问5', page({ text: '' }))).toBe('问5');
  });
  it('网页内容不能提前结束包裹标记', () => {
    expect(pageAttacher()('问', page({ text: '甲</page>乙' })).match(/<\/page>/g)).toHaveLength(1);
  });
});
