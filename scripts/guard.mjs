// 防止公司信息和密钥进入仓库。由 .githooks 调用，也可手动运行：
//   node scripts/guard.mjs staged | message <文件> | push（从标准输入读取引用）| all（全部 Git 对象）
// 敏感词清单 sensitive.local.txt 只放在本机；清单缺失时拒绝，避免在没有保护的情况下提交。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EMAIL = /@users\.noreply\.github\.com$/;
const PRIVATE_IP = /(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?![\d.])/;
const API_KEY = /\bsk-[A-Za-z0-9_-]{20,}|\bglpat-[\w-]{20,}|\bATATT[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** 规则：[名称, 正则]。本机配置中的地址和密钥自动加入，无需手工维护。 */
export function buildRules({ list, site, config }) {
  const esc = (s) => RegExp.escape?.(s) ?? s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  const rules = [['内网 IP', PRIVATE_IP], ['密钥', API_KEY]];
  for (const l of list.split(/\r?\n/).map((x) => x.trim())) if (l && !l.startsWith('#')) rules.push([`敏感词 ${l}`, new RegExp(l, 'iu')]);
  const urls = [site?.gitlabUrl, ...(site?.serviceUrls ?? []), site?.test?.docUrl, ...(config?.llms ?? []).map((l) => l.baseUrl), ...(config?.mcpServers ?? []).map((m) => m.url)].filter(Boolean);
  for (const h of new Set(urls.map((u) => new URL(u).hostname))) if (!/(^|\.)example\.(com|org|net)$|^localhost$|^127\./.test(h)) rules.push(['本机配置中的地址', new RegExp(esc(h), 'i')]);
  const secrets = [...(config?.llms ?? []).map((l) => l.apiKey), ...(config?.mcpServers ?? []).flatMap((m) => Object.values(m.headers ?? {}))].filter(Boolean).map((s) => s.split(/\s+/).at(-1));
  for (const s of new Set(secrets)) if (s.length >= 8 && !/^<.*>$/.test(s)) rules.push(['本机配置中的密钥', new RegExp(esc(s))]);
  return rules;
}
/** 返回命中位置；不输出原文，避免把密钥写进日志。 */
export function scan(where, text, rules) {
  return rules.flatMap(([name, re]) => {
    const m = re.exec(text);
    return m ? [`${where}:${text.slice(0, m.index).split('\n').length}　${name}`] : [];
  });
}
export const checkEmail = (where, email) => (EMAIL.test(email) ? [] : [`${where}　作者邮箱不是 GitHub 隐私邮箱`]);

function main([mode, arg]) {
  const root = resolve(import.meta.dirname, '..');
  const git = (...a) => execFileSync('git', a, { cwd: root, maxBuffer: 1 << 30 });
  const lines = (...a) => git('-c', 'core.quotepath=off', ...a).toString().split('\n').filter(Boolean);
  const read = (f) => { const p = join(root, f); return existsSync(p) ? readFileSync(p, 'utf8') : null; };
  const list = read('sensitive.local.txt');
  if (!list?.trim()) throw new Error('缺少敏感词清单 sensitive.local.txt。请在项目根目录创建，每行一个正则表达式');
  const json = (f) => { const t = read(f); return t && JSON.parse(t); };
  const rules = buildRules({ list, site: json('site.local.json'), config: json('crc-config.local.json') });
  const check = (where, buf) => scan(where, buf.toString('utf8'), rules);
  const commit = (sha) => {
    const raw = git('cat-file', 'commit', sha).toString();
    return [...check(`提交 ${sha.slice(0, 7)}`, raw), ...[...raw.matchAll(/^(?:author|committer) .*<(.*)>/gm)].slice(0, 2).flatMap((m) => checkEmail(`提交 ${sha.slice(0, 7)}`, m[1]))];
  };
  const object = (sha, name) => {
    const type = git('cat-file', '-t', sha).toString().trim();
    if (type === 'commit') return commit(sha);
    if (type === 'tree') return check(`目录 ${name || sha.slice(0, 7)}`, Buffer.from(lines('ls-tree', '--name-only', sha).join('\n')));
    return check(name || `${type} ${sha.slice(0, 7)}`, git('cat-file', type, sha));
  };
  if (mode === 'staged') {
    const who = ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].flatMap((v) => checkEmail('当前设置', git('var', v).toString().match(/<(.*)>/)[1]));
    const files = git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').toString().split('\0').filter(Boolean);
    return [...new Set(who), ...files.flatMap((f) => [...scan(`文件名 ${f}`, f, rules), ...check(f, git('show', `:${f}`))])];
  }
  if (mode === 'message') return check('提交信息', readFileSync(arg));
  if (mode === 'push') {
    return readFileSync(0, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
      const [ref, sha, , remote] = l.split(' ');
      if (/^0+$/.test(sha)) return []; // 删除远端分支
      let known = !/^0+$/.test(remote);
      if (known) try { git('cat-file', '-e', remote); } catch { known = false; }
      const tag = git('cat-file', '-t', sha).toString().trim() === 'tag' ? check(`标签 ${ref}`, git('cat-file', 'tag', sha)) : [];
      return [...scan('分支名', ref, rules), ...tag, ...lines('rev-list', '--objects', sha, ...(known ? [`^${remote}`] : [])).flatMap((o) => object(o.slice(0, 40), o.slice(41)))];
    });
  }
  if (mode === 'all') {
    const objects = lines('cat-file', '--batch-all-objects', '--batch-check=%(objectname)');
    console.log(`共 ${objects.length} 个 Git 对象`);
    return [...objects.flatMap((o) => object(o)), ...lines('for-each-ref', '--format=%(refname)').flatMap((r) => scan('引用', r, rules))];
  }
  throw new Error('用法：node scripts/guard.mjs staged | message <文件> | push | all');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let hits;
  try { hits = main(process.argv.slice(2)); } catch (e) { hits = [e.message]; }
  if (hits.length) { console.error(`\n已拒绝，发现不应公开的内容：\n${[...new Set(hits)].map((h) => `  ${h}`).join('\n')}\n`); process.exit(1); }
  console.log('扫描通过，未发现公司信息或密钥');
}
