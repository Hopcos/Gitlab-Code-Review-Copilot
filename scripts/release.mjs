// 生成签名的安装包与升级清单。用法见 docs/RELEASE.md。
//   npm run release:key -- <私钥路径>
//   npm run release -- --key <私钥路径> --base-url <下载目录的地址>
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hasLocalSite } from './site.mjs';
import { compareVersions, extensionId, packCrx, updateXml, verifyCrx, zip } from './crx.mjs';

const root = resolve(import.meta.dirname, '..');
const fail = (msg) => { console.error(`\n未完成：${msg}`); process.exit(1); };
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { key: { type: 'string' }, 'base-url': { type: 'string' } } });

if (positionals[0] === 'key') {
  if (!positionals[1]) fail('请指定私钥保存路径');
  const path = resolve(positionals[1]);
  if (!relative(root, path).startsWith('..') && !/^[a-z]:/i.test(relative(root, path))) fail('私钥不能放在项目目录内，避免误提交');
  if (existsSync(path)) fail('该文件已存在，不会覆盖');
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(path, pem, { flag: 'wx', mode: 0o600 });
  console.log(`私钥：${path}\n插件 ID：${extensionId(pem)}\n\n请立即把私钥备份到受控的位置。丢失后无法再升级已安装的插件；泄露后他人可以冒充本插件发布更新。`);
  process.exit(0);
}

const keyPath = o.key ?? process.env.CRC_KEY, baseArg = o['base-url'] ?? process.env.CRC_BASE_URL;
if (!keyPath || !baseArg) fail('需要 --key 和 --base-url');
if (!existsSync(keyPath)) fail(`找不到私钥：${keyPath}`);
let base;
try { base = new URL(baseArg.endsWith('/') ? baseArg : `${baseArg}/`); } catch { fail('--base-url 不是有效地址'); }
if (!/^https?:$/.test(base.protocol) || base.search || base.hash || base.username) fail('--base-url 须为不含参数和账号的 http(s) 地址');
const pem = readFileSync(keyPath, 'utf8'), id = extensionId(pem);
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!/^\d+(\.\d+){1,3}$/.test(version)) fail(`版本号须为纯数字：${version}`);

if (execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()) fail('有未提交的改动，请先提交，确保安装包能对应到代码版本');
if (!hasLocalSite()) fail('缺少 site.local.json，无法确定要用于哪个 GitLab');
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const releases = join(root, 'release'), out = join(releases, version);
for (const v of existsSync(releases) ? readdirSync(releases) : []) {
  const f = join(releases, v, 'updates.xml');
  if (!existsSync(f)) continue;
  if (compareVersions(version, v) <= 0) fail(`${v} 已打包过，请先提高版本号：npm version <新版本> --no-git-tag-version`);
  if (!readFileSync(f, 'utf8').includes(id)) fail(`私钥与 ${v} 使用的不同，已安装的插件将无法升级`);
}

const run = (name, script, env) => new Promise((ok, no) => {
  const p = spawn(process.execPath, script, { cwd: root, env: { ...process.env, ...env } });
  let log = '';
  p.stdout.on('data', (d) => { log += d; }); p.stderr.on('data', (d) => { log += d; });
  p.on('close', (c) => { if (c === 0) { console.log(`通过　${name}`); ok(); } else no(new Error(`${name}未通过\n${log.slice(-3000)}`)); });
});
const bin = (p) => join(root, 'node_modules', p);
try {
  // 依次构建：两者共用类型检查所需的 .wxt 目录
  await run('构建', [bin('wxt/bin/wxt.mjs'), 'build']);
  await run('构建测试版', [bin('wxt/bin/wxt.mjs'), 'build', '--mode', 'test']);
  await Promise.all([
    run('类型检查', [bin('typescript/bin/tsc'), '--noEmit']),
    run('单元测试', [bin('vitest/vitest.mjs'), 'run']),
    run('端到端测试', ['e2e/run.mjs'], { CRC_REAL: '0' }),
  ]);
} catch (e) { fail(e.message); }

const dir = join(root, '.output/chrome-mv3');
const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => { const p = join(f.parentPath, f.name); return [relative(dir, p).replaceAll('\\', '/'), readFileSync(p)]; });

// 安装包会分发给所有人，确认其中没有本机密钥
const local = join(root, 'crc-config.local.json');
if (existsSync(local)) {
  const c = JSON.parse(readFileSync(local, 'utf8'));
  const secrets = [...(c.llms ?? []).map((l) => l.apiKey), ...(c.mcpServers ?? []).flatMap((m) => Object.values(m.headers ?? {}))].flatMap((s) => (s ? [s, s.split(/\s+/).at(-1)] : [])).filter((s) => s.length >= 8);
  if (files.some(([, d]) => secrets.some((s) => d.includes(s)))) fail('安装包中含有本机密钥');
}

const manifest = JSON.parse(files.find(([p]) => p === 'manifest.json')[1]);
if (manifest.version !== version) fail('构建结果的版本号与 package.json 不一致');
const name = `code-review-copilot-${version}`, updateUrl = new URL('updates.xml', base).href;
const signed = files.map(([p, d]) => [p, p === 'manifest.json' ? Buffer.from(JSON.stringify({ ...manifest, update_url: updateUrl })) : d]);
const crx = packCrx(zip(signed), pem);
if (verifyCrx(crx).id !== id) fail('签名校验未通过');

rmSync(out, { recursive: true, force: true }); // 仅可能是上次中断留下的不完整结果
mkdirSync(out, { recursive: true });
const outputs = [
  [`${name}.crx`, crx],
  [`${name}.zip`, zip(files)],
  ['updates.xml', Buffer.from(updateXml({ id, version, codebase: new URL(`${name}.crx`, base).href, minChrome: manifest.minimum_chrome_version }))],
];
outputs.push(['SHA256SUMS', Buffer.from(outputs.map(([n, d]) => `${createHash('sha256').update(d).digest('hex')}  ${n}\n`).join(''))]);
for (const [n, d] of outputs) writeFileSync(join(out, n), d);
console.log(`
已生成 ${out}（提交 ${commit}）

插件 ID：${id}
策略 ExtensionInstallForcelist 的值：
  ${id};${updateUrl}

上传到 ${base.href}：先传 ${name}.crx，确认可以下载后，再覆盖 updates.xml。`);
