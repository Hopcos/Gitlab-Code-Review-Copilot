import { describe, expect, it } from 'vitest';
import { buildRules, checkEmail, scan } from '../scripts/guard.mjs';

const ip = [10, 1, 2, 3].join('.'), key = `sk-${'a1'.repeat(12)}`; // 拼接而成，避免本文件自身被拦截
const rules = buildRules({
  list: '# 注释\n\nacme\n\\bABCD-\\d+',
  site: { gitlabUrl: 'https://git.corp.test', serviceUrls: ['https://llm.example.com'] },
  config: { llms: [{ baseUrl: 'http://llm.corp.test:3000/v1', apiKey: 'my-real-key' }], mcpServers: [{ url: 'https://mcp.corp.test', headers: { Authorization: 'Bearer tok.en-123' } }] },
});
const hit = (s) => scan('f', s, rules).length > 0;
describe('公司信息扫描', () => {
  it('拦截敏感词、地址、内网 IP 和密钥', () => {
    for (const s of ['见 ACME 文档', 'ABCD-12', 'https://GIT.corp.test/x', 'llm.corp.test', `http://${ip}:80`, 'k=my-real-key', 'tok.en-123', key]) expect(hit(s), s).toBe(true);
  });
  it('放行示例内容', () => {
    for (const s of ['https://llm.example.com/v1', '127.0.0.1', '版本 110.1.2.3.4', 'XABCD-1', 'tokXen-123', '# 注释']) expect(hit(s), s).toBe(false);
  });
  it('指出位置但不输出原文', () => { const r = scan('a.ts', 'x\ny my-real-key', rules); expect(r).toEqual(['a.ts:2　本机配置中的密钥']); });
  it('只接受 GitHub 隐私邮箱', () => {
    expect(checkEmail('x', '1+a@users.noreply.github.com')).toEqual([]);
    expect(checkEmail('x', 'a@corp.test')).toHaveLength(1);
    expect(checkEmail('x', 'a@users.noreply.github.com.corp.test')).toHaveLength(1);
  });
});
