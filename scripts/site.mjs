// 站点地址：真实地址只放在被 Git 忽略的 site.local.json，仓库中只有示例。
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
export const hasLocalSite = () => existsSync(join(root, 'site.local.json'));
export function readSite(name) {
  const s = JSON.parse(readFileSync(join(root, name), 'utf8'));
  const origin = (v, at) => {
    let u;
    try { u = new URL(v); } catch { throw new Error(`${name} 的 ${at} 不是有效地址`); }
    if (!/^https?:$/.test(u.protocol)) throw new Error(`${name} 的 ${at} 须为 http(s) 地址`);
    return u.origin;
  };
  return { gitlabUrl: origin(s.gitlabUrl, 'gitlabUrl'), serviceUrls: (s.serviceUrls ?? []).map((u) => origin(u, 'serviceUrls')), test: s.test ?? {} };
}
/** 测试构建固定使用示例 GitLab 地址；内部服务地址仍取本机配置，供真实 LLM 场景使用。 */
export function siteFor(mode) {
  const example = readSite('site.example.json');
  if (!hasLocalSite()) return example;
  const local = readSite('site.local.json');
  return mode === 'test' ? { ...local, gitlabUrl: example.gitlabUrl } : local;
}
/** 匹配规则不含端口。 */
export const hostPattern = (url) => { const u = new URL(url); return `${u.protocol}//${u.hostname}/*`; };
