#!/usr/bin/env node
// 安装或检查本机桥接程序。通常在插件的「设置 → 本机代理」里点「下载安装脚本」，双击运行即可；
// 也可以手动执行：
//   node native\install.mjs                        自动查找并注册（缺适配器会自动装到用户目录）
//   node native\install.mjs --extension <ID>       指定插件 ID（可重复）
//   node native\install.mjs --version <版本>       写进 host.json，供设置页显示
//   node native\install.mjs --claude-cli <路径>     指定 Claude Code 命令行程序
//   node native\install.mjs --codex-cli <路径>      指定 Codex 命令行程序
//   node native\install.mjs --check                只检查，不写入
//   node native\install.mjs --remove               取消注册
//
// 写入的内容都在当前用户目录下，不需要管理员权限：
//   %LOCALAPPDATA%\code-review-copilot\host.json   本机配置：要启动什么只写在这里
//   %LOCALAPPDATA%\code-review-copilot\host.cmd    Chrome 直接启动的包装脚本
//   %LOCALAPPDATA%\code-review-copilot\adapters\   缺失的 ACP 适配器自动装到这里
//   HKCU\Software\Google\Chrome\NativeMessagingHosts\com.code_review_copilot.bridge
// 插件配置里只会出现代理名称，不会成为可执行内容，因此导入别人的配置不会在你机器上运行程序。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOST = 'com.code_review_copilot.bridge';
const here = fileURLToPath(new URL('.', import.meta.url));
const hostFile = join(here, 'host.mjs');
/** 版本号：优先用 --version，其次构建产物中的 manifest.json，再其次仓库里的 package.json。 */
const versionOf = (given) => {
  if (given && /^\d+(\.\d+){1,3}$/.test(String(given))) return String(given);
  for (const p of [join(here, '..', 'manifest.json'), join(here, '..', '..', 'package.json')]) {
    try { return String(JSON.parse(readFileSync(p, 'utf8')).version ?? ''); } catch { /* 换一个 */ }
  }
  return '';
};
/** 与 host.mjs 一致：CRC_BRIDGE_DIR 可改位置，便于测试。 */
const appDirOf = () => process.env.CRC_BRIDGE_DIR ?? join(process.env.LOCALAPPDATA ?? homedir(), 'code-review-copilot');
/** 适配器装在用户目录，不动全局 npm，也不需要管理员权限；每个代理一个前缀目录，互不影响。 */
const adaptersDirOf = () => join(appDirOf(), 'adapters');
const adapterDirOf = (agent) => join(adaptersDirOf(), agent);
const expand = (p) => String(p ?? '').replace(/^~/, homedir()).replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? '');

/** 内置工具名单与桥接程序共用一份，避免两边写漏。 */
import { BUILTIN_TOOLS } from './host.mjs';
export { BUILTIN_TOOLS };

const argv = process.argv.slice(2);
const opts = (() => {
  const o = { extension: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2), val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (key === 'extension') o.extension.push(String(val)); else o[key] = val;
  }
  return o;
})();

/** 包入口文件：用户目录下的 adapters（每个代理一个前缀），以及全局 npm 目录（兼容手动全局安装）。 */
function findEntry(pkg) {
  const dirs = [
    join(adaptersDirOf(), 'claude', 'node_modules'),
    join(adaptersDirOf(), 'codex', 'node_modules'),
    join(adaptersDirOf(), 'node_modules'),
    join(process.env.APPDATA ?? '', 'npm', 'node_modules'),
    join(process.env.LOCALAPPDATA ?? '', 'npm', 'node_modules'),
    join(homedir(), '.npm-global', 'node_modules'),
    '/usr/local/lib/node_modules', '/usr/lib/node_modules',
  ];
  for (const d of dirs) {
    const one = join(d, pkg);
    if (!existsSync(one)) continue;
    const direct = join(one, 'dist', 'index.js');
    if (existsSync(direct)) return direct;
    try {
      const b = JSON.parse(readFileSync(join(one, 'package.json'), 'utf8')).bin;
      const rel = typeof b === 'string' ? b : Object.values(b ?? {})[0];
      if (rel && existsSync(join(one, rel))) return resolve(join(one, rel));
    } catch { /* 忽略 */ }
  }
  return '';
}
function findCli(names, guesses) {
  const dirs = (process.env.PATH ?? '').split(';').filter(Boolean);
  for (const n of names) for (const d of dirs) { const p = join(d, `${n}.exe`); if (existsSync(p)) return p; }
  for (const g of guesses) { const p = expand(g); if (p && existsSync(p)) return p; }
  return '';
}
/** npm 包里的二进制按平台放在子包里（如 @openai/codex 下的 codex-win32-x64），有限深度地找一遍。 */
function pkgExe(pkg, exe) {
  const root = join(process.env.APPDATA ?? '', 'npm', 'node_modules', pkg);
  if (!existsSync(root)) return '';
  const want = `${exe}.exe`, hits = [];
  const queue = [[root, 0]];
  while (queue.length) {
    const [dir, depth] = queue.shift();
    if (depth > 7 || hits.length > 20) continue;
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const f of items) {
      const p = join(dir, f.name);
      if (f.isFile() && f.name === want) hits.push(p);
      else if (f.isDirectory()) queue.push([p, depth + 1]);
    }
  }
  return hits.sort((a, b) => a.length - b.length)[0] ?? '';
}
/** 已加载的解压插件 ID：未打包插件的 ID 由路径决定，只能从浏览器配置里读（新版 Chrome 存在 Secure Preferences）。 */
function foundIds() {
  const base = join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data');
  if (!existsSync(base)) return [];
  const out = new Set();
  const files = ['Preferences', 'Secure Preferences'];
  const profiles = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  for (const p of profiles) {
    for (const f of files) {
      const file = join(base, p, f);
      if (!existsSync(file)) continue;
      let j; try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      for (const [id, v] of Object.entries(j?.extensions?.settings ?? {})) {
        if (!/^[a-p]{32}$/.test(id)) continue;
        if (/chrome-mv3/i.test(String(v?.path ?? '')) || /Code Review Copilot/i.test(String(v?.manifest?.name ?? v?.name ?? ''))) out.add(id);
      }
    }
  }
  return [...out];
}

/** 用户环境变量：Chrome 传给宿主的可能不完整，桥接程序会自己读注册表，检查时同样处理。 */
function envFromRegistry(name) {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/m.exec(out);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

/** 找到 npm 的入口脚本（用当前 Node 运行，避免 .cmd 在不同 shell 下的问题）。 */
function npmCli() {
  const dir = dirname(process.execPath);
  for (const p of [join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '/usr/local/lib/node_modules/npm/bin/npm-cli.js', '/usr/lib/node_modules/npm/bin/npm-cli.js']) {
    if (existsSync(p)) return p;
  }
  return '';
}

export function plan(o = opts) {
  const prev = (() => { try { return JSON.parse(readFileSync(join(appDirOf(), 'host.json'), 'utf8')); } catch { return {}; } })();
  const agents = { claude: {}, codex: {}, ...(prev.agents ?? {}) };
  const version = versionOf(o.version);
  const keep = (p) => { const e = expand(p); return e && existsSync(e) ? p : ''; };
  agents.claude = {
    cli: o['claude-cli'] || keep(agents.claude.cli) || findCli(['claude'], [join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')]) || pkgExe('@anthropic-ai/claude-code', 'claude'),
    adapter: o['claude-adapter'] || keep(agents.claude.adapter) || findEntry('@agentclientprotocol/claude-agent-acp'),
    configDir: o['claude-config'] || agents.claude.configDir || join(appDirOf(), 'claude-config'),
    credentialSource: agents.claude.credentialSource || join(homedir(), '.claude', '.credentials.json'),
    env: agents.claude.env ?? {},
  };
  agents.codex = {
    cli: o['codex-cli'] || keep(agents.codex.cli) || findCli(['codex'], []) || pkgExe('@openai/codex', 'codex'),
    adapter: o['codex-adapter'] || keep(agents.codex.adapter) || findEntry('@agentclientprotocol/codex-acp'),
    home: o['codex-home'] || agents.codex.home || join(appDirOf(), 'codex-home'),
    envKey: o['codex-env-key'] || agents.codex.envKey || 'LLM_CS_Codex_API_KEY',
    modelCatalog: o['codex-catalog'] || agents.codex.modelCatalog || '',
    keys: agents.codex.keys ?? {},
  };
  // 不把密钥抄进 host.json：桥接程序会自己读用户环境变量（含注册表里的）
  const ids = o.extension.length ? o.extension.map((x) => String(x).replace(/^chrome-extension:\/\//, '').replace(/\/$/, '')) : foundIds();
  return {
    version,
    node: o.node || prev.node || process.execPath,
    isolated: true,
    agents,
    denyTools: [...new Set([...(prev.denyTools ?? []), ...BUILTIN_TOOLS, ...String(o.deny ?? '').split(',').map((x) => x.trim()).filter(Boolean)])],
    origins: ids.map((x) => `chrome-extension://${x}/`),
  };
}

/**
 * 把一个缺失的 ACP 适配器装到用户目录（每个代理一个独立目录，不会互相清掉）。
 * 本机已有对应命令行程序时跳过平台二进制（--omit=optional），只装脚本部分，省下几百 MB。
 */
function installAdapter(agent, name, cliFound) {
  const cli = npmCli();
  if (!cli) return { ok: false, reason: '未找到 npm，可先安装 Node.js（自带 npm）' };
  const dir = adapterDirOf(agent);
  mkdirSync(dir, { recursive: true });
  const pkgFile = join(dir, 'package.json');
  const pkg = (() => { try { return JSON.parse(readFileSync(pkgFile, 'utf8')); } catch { return { name: `code-review-copilot-${agent}-adapter`, private: true }; } })();
  pkg.dependencies = { [name]: 'latest' };
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
  const args = ['install', '--prefix', dir, '--no-audit', '--no-fund'];
  if (cliFound) args.push('--omit=optional');
  try {
    console.log(`\n正在安装 ${name}（${cliFound ? '轻量安装，使用本机已有的命令行程序' : '完整安装，包含命令行程序'}）…`);
    execFileSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
    return { ok: true };
  } catch (e) { return { ok: false, reason: e.message }; }
}

const line = (ok, msg, extra = '') => console.log(`${ok ? '通过' : '注意'}　${msg}${extra ? `　${extra}` : ''}`);

function main() {
  const appDir = appDirOf(), cfgPath = join(appDir, 'host.json'), cmdPath = join(appDir, 'host.cmd'), manifestPath = join(appDir, `${HOST}.json`);
  if (opts.remove) {
    try { execFileSync('reg', ['delete', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`, '/f'], { stdio: 'ignore' }); } catch { /* 本来就没注册 */ }
    for (const f of [manifestPath, cmdPath]) { try { rmSync(f, { force: true }); } catch { /* 忽略 */ } }
    console.log(`已取消注册，并删除 ${basename(manifestPath)} 与 ${basename(cmdPath)}。\n${cfgPath} 所在目录保留：其中有 Claude 登录凭据和适配器，确认不再使用时请手动删除该目录。`);
    return;
  }
  let p = plan();
  if (opts.check) {
    line(!!p.agents.claude.cli, 'Claude Code 命令行', p.agents.claude.cli || '未找到，可用 --claude-cli 指定');
    line(!!p.agents.claude.adapter, 'claude-agent-acp', p.agents.claude.adapter || '未安装：运行安装脚本会自动装上');
    line(existsSync(p.agents.claude.credentialSource), 'Claude 登录凭据', p.agents.claude.credentialSource);
    line(!!p.agents.codex.cli, 'Codex 命令行', p.agents.codex.cli || '未找到，可用 --codex-cli 指定');
    line(!!p.agents.codex.adapter, 'codex-acp', p.agents.codex.adapter || '未安装：运行安装脚本会自动装上');
    const codexKey = p.agents.codex.envKey;
    line(!!(process.env[codexKey] || p.agents.codex.keys?.[codexKey] || envFromRegistry(codexKey)), codexKey, '（Codex 走本机网关时需要的密钥，可用 --codex-env-key 改名）');
    line(p.origins.length > 0, '插件 ID', p.origins.join(' ') || '未找到已加载的解压插件，请用 --extension <ID> 指定');
    process.exit(p.agents.claude.adapter && p.origins.length ? 0 : 1);
  }
  // 缺适配器就自动装到用户目录（不要求全局安装）
  if (!opts['no-adapters']) {
    if (!p.agents.claude.adapter) { const r = installAdapter('claude', '@agentclientprotocol/claude-agent-acp', !!p.agents.claude.cli); line(r.ok, 'claude-agent-acp 自动安装', r.ok ? '' : String(r.reason)); p = plan(); }
    if (!p.agents.codex.adapter) { const r = installAdapter('codex', '@agentclientprotocol/codex-acp', !!p.agents.codex.cli); line(r.ok, 'codex-acp 自动安装', r.ok ? '' : String(r.reason)); p = plan(); }
  }
  mkdirSync(appDir, { recursive: true });
  mkdirSync(p.agents.claude.configDir, { recursive: true });
  const { origins, ...rest } = p;
  writeFileSync(cfgPath, JSON.stringify(rest, null, 2));
  const wrap = `@echo off\r\n"${p.node}" "${hostFile}"\r\n`;
  if (!existsSync(cmdPath) || readFileSync(cmdPath, 'utf8') !== wrap) writeFileSync(cmdPath, wrap);
  writeFileSync(manifestPath, JSON.stringify({ name: HOST, description: 'Code Review Copilot 本机代理桥接', path: cmdPath, allowed_origins: origins, type: 'stdio' }, null, 2));
  execFileSync('reg', ['add', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`, '/ve', '/d', manifestPath, '/f'], { stdio: 'ignore' });

  console.log(`\n已写入 ${cfgPath}\n已注册 ${HOST}`);
  line(!!p.agents.claude.cli && !!p.agents.claude.adapter, 'Claude Code');
  line(!!p.agents.codex.cli && !!p.agents.codex.adapter, 'Codex CLI');
  if (origins.length) console.log(`已允许插件：${origins.join(' ')}`);
  else console.log('\n注意　没有确定插件 ID，manifest 的 allowed_origins 为空，插件连不上桥接程序。\n      在 chrome://extensions 打开开发者模式，复制插件卡片上的 ID，然后带 --extension <ID> 重新运行。\n      开发模式下重新构建可能改变 ID，届时需要再运行一次。');
  console.log('\n下一步：回到插件设置页，点击「重新检测」，然后在 LLM 中添加「本机代理」。');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
