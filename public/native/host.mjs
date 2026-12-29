#!/usr/bin/env node
// Code Review Copilot 的本机桥接程序（Chrome Native Messaging host）。
//
// 职责：被插件拉起，为每个会话启动一个 ACP 适配器子进程（Claude Code 或 Codex CLI），
// 在插件与子进程之间转发消息，并把插件提供的工具以 MCP-over-ACP 的方式交给代理使用。
//
// 安全约定（详见 README「本机代理」一节）：
//  - 启动什么完全由本机 host.json 决定，插件只能选 claude / codex 两个名称，传不进命令；
//  - 会话在一个专用的空工作目录里运行，不加载你本人的 settings.json、hooks 与 MCP；
//  - Claude 用独立配置目录（只放登录凭据）、禁掉内置工具、手动模式；
//  - Codex 用只读沙箱（能读本机文件，不能写入和联网）并隔离 CODEX_HOME；
//  - 除本程序通过 MCP 提供的工具外，其他权限请求一律拒绝。
//
// 调试：CRC_BRIDGE_DEBUG=1 时向标准错误输出简要日志。
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PROTOCOL = '1';
const MCP_VERSION = '2026-07-28';
const SERVER_ID = 'crc';
/** 单次工具结果的最大字符数。发往插件的每条消息必须小于 1MB，中文一个字最多 3 字节。 */
const MAX_TEXT = 200_000;
const KEEP_STDERR = 12_000;
const ASK_TIMEOUT_MS = 15 * 60_000;
const CALL_TIMEOUT_MS = 10 * 60_000;

const log = process.env.CRC_BRIDGE_DEBUG ? (...a) => process.stderr.write(`[桥接] ${a.join(' ')}\n`) : () => {};
const dump = process.env.CRC_BRIDGE_DEBUG === '2' ? (...a) => process.stderr.write(`[应答] ${a.join(' ')}\n`) : () => {};

// ---- 本机配置 ----
const appDir = process.env.CRC_BRIDGE_DIR ?? join(process.env.LOCALAPPDATA ?? homedir(), 'code-review-copilot');
const workRoot = process.env.CRC_BRIDGE_WORK ?? join(tmpdir(), 'crc-acp');
const selfPath = process.argv[1] ? resolve(process.argv[1]) : '';
let cfg = { agents: {} };
try { cfg = JSON.parse(readFileSync(join(appDir, 'host.json'), 'utf8')); } catch { cfg = { agents: {}, missing: true }; }
cfg.agents ??= {};
/** 只展开 ~ 和 %VAR%，不执行任何内容。 */
const expand = (p) => String(p ?? '').replace(/^~/, homedir()).replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? '');
const nodeBin = () => expand(cfg.node) || process.execPath;
/**
 * 读当前用户的环境变量：Chrome 里的值可能比注册表旧（Chrome 启动后才设置的变量读不到），
 * 所以取不到时再查一次注册表。只用于取网关密钥，结果按名称缓存。
 */
const envCache = new Map();
function userEnv(name) {
  if (envCache.has(name)) return envCache.get(name);
  let v = '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/m.exec(out);
    v = m ? m[1].trim() : '';
    if (v.includes('%')) v = v.replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? '');
  } catch { /* 没有这个变量 */ }
  envCache.set(name, v);
  return v;
}
/** 只允许小写字母、数字和下划线，避免代理把名称当成别的东西解析。 */
export function safeNames(list) {
  const used = new Set(), out = new Map();
  for (const t of list ?? []) {
    let n = String(t.name).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 60) || 'tool';
    for (let i = 2; used.has(n); i++) n = `${String(t.name).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 56)}_${i}`;
    used.add(n); out.set(n, t.name);
  }
  return out;
}

/** Claude Code 与 Codex 里的内置工具，全部由我们禁用；host.json 的 denyTools 可继续补充。 */
export const BUILTIN_TOOLS = ['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS', 'Agent', 'Task', 'Skill', 'ToolSearch', 'WebFetch', 'WebSearch', 'WebSearchRefill', 'ListAgents', 'SendMessage', 'Monitor', 'Workflow', 'Artifact', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'PushNotification', 'SaveMemory', 'EndConversation', 'KillShell', 'BashOutput', 'TodoWrite', 'RemoteTrigger', 'ShareOnboardingGuide', 'ReportFindings', 'AskUserQuestion', 'NotebookRead', 'ExitPlanModeAndCommit', 'MCPTool'];
const denyList = () => [...new Set([...BUILTIN_TOOLS, ...(cfg.denyTools ?? []).map(String)])];

/**
 * 用户自己写在 config.toml 里的 model_catalog_json 若为相对路径，改成按 baseDir 解析的绝对路径。
 * 会话工作目录是空目录，相对路径在那里会找不到文件。没写这一项时原样返回，不自动添加。
 */
export function resolveCatalogPath(text, baseDir, exists = existsSync) {
  const m = /^\s*model_catalog_json\s*=\s*(.+?)\s*$/m.exec(text);
  if (!m) return text;
  const raw = m[1].replace(/^["']|["']$/g, '');
  if (/^([A-Za-z]:[\\/]|\/)/.test(raw)) return text;
  const abs = resolve(baseDir, raw);
  return exists(abs) ? text.replace(m[0], `model_catalog_json = ${JSON.stringify(abs)}`) : text;
}

class Session {
  /** @param {object} opts { agent, system, model, tools, maxRounds } */
  constructor(id, opts = {}) {
    this.id = id; this.agent = opts.agent === 'codex' ? 'codex' : 'claude';
    this.opts = opts;
    this.tools = opts.tools ?? [];
    this.names = safeNames(this.tools);
    this.proc = null; this.rpcId = 0; this.pending = new Map();
    this.stderr = ''; this.sessionId = null; this.toolSeq = 0; this.calls = 0;
    this.mcpId = 0; this.mcpPending = new Map(); this.closed = false;
    /** 我们自己工具在代理侧的调用 id：过程由 tools/call 上报，更新里出现的同名记录要跳过。 */
    this.ownIds = new Set();
    this.text = ''; this.usage = null; this.askDone = null;
  }
  get spec() { return cfg.agents[this.agent] ?? {}; }

  /** 空工作目录，内含一份禁用内置工具的权限文件。 */
  prepareWork() {
    const dir = join(workRoot, `s${this.id}`);
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({
      permissions: { defaultMode: 'default', disableAutoMode: 'disable', disableBypassPermissionsMode: 'disable', deny: denyList() },
      disableAllHooks: true,
    }));
    return dir;
  }

  /** 只传必要的环境变量，避免把 ANTHROPIC_BASE_URL 之类的个人配置带进会话。 */
  env(dir) {
    const e = {
      PATH: process.env.PATH ?? '', PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', windir: process.env.windir ?? 'C:\\Windows',
      ComSpec: process.env.ComSpec ?? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      TEMP: tmpdir(), TMP: tmpdir(), USERPROFILE: homedir(), HOME: homedir(),
      APPDATA: process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      LOCALAPPDATA: process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
      HOMEDRIVE: 'C:', HOMEPATH: homedir().replace(/^[A-Za-z]:/, ''),
      USERNAME: process.env.USERNAME ?? '', USERDOMAIN: process.env.USERDOMAIN ?? '',
      NO_COLOR: '1', TERM: 'dumb',
    };
    const spec = this.spec;
    const cli = expand(spec.cli);
    if (this.agent === 'claude') {
      const confDir = expand(spec.configDir) || join(appDir, 'claude-config');
      mkdirSync(confDir, { recursive: true });
      const src = expand(spec.credentialSource) || join(homedir(), '.claude', '.credentials.json'), dst = join(confDir, '.credentials.json');
      // 每次会话前同步登录凭据；在 Claude Code 里退出登录后，桥接会随之提示未登录
      try { if (existsSync(src) && (!existsSync(dst) || statSync(src).mtimeMs > statSync(dst).mtimeMs)) cpSync(src, dst); } catch (x) { log(`凭据同步失败：${x.message}`); }
      e.CLAUDE_CONFIG_DIR = confDir;
      if (expand(spec.cli)) e.CLAUDE_CODE_EXECUTABLE = expand(spec.cli);
    } else {
      const home = expand(spec.home) || join(appDir, 'codex-home');
      mkdirSync(home, { recursive: true });
      this.syncCodexHome(home);
      e.CODEX_HOME = home;
      if (cli) e.CODEX_PATH = cli;
      const keyName = spec.envKey || 'LLM_CS_Codex_API_KEY';
      const v = process.env[keyName] ?? spec.keys?.[keyName] ?? userEnv(keyName);
      if (v) e[keyName] = String(v);
      if (expand(spec.modelCatalog)) e.CLI_MODEL_CATALOG_PATH = expand(spec.modelCatalog);
    }
    for (const [k, v] of Object.entries(spec.env ?? {})) if (/^[A-Z_][A-Z0-9_]*$/i.test(k)) e[k] = String(v);
    void dir;
    return e;
  }

  /**
   * 每次会话前把用户的 Codex 配置同步到隔离目录，这样手改 ~/.codex/config.toml 后下一次提问就生效。
   * 不自动添加 model_catalog_json：是否配置模型目录由用户自己决定。
   * 用户自己写的 model_catalog_json 若是相对路径，会按 ~/.codex 解析成绝对路径再写入——
   * 本会话的工作目录是空目录，相对路径在那里解析会找不到文件。
   */
  syncCodexHome(home) {
    const srcDir = join(homedir(), '.codex');
    try {
      for (const f of ['config.toml', 'auth.json']) {
        const p = join(srcDir, f);
        if (existsSync(p)) cpSync(p, join(home, f));
      }
      const cfgFile = join(home, 'config.toml');
      if (!existsSync(cfgFile)) return;
      const text = readFileSync(cfgFile, 'utf8');
      const next = resolveCatalogPath(text, srcDir);
      if (next !== text) writeFileSync(cfgFile, next);
    } catch (x) { log(`Codex 配置复制失败：${x.message}`); }
  }

  async start() {
    const spec = this.spec;
    const adapter = expand(spec.adapter);
    if (!adapter || !existsSync(adapter)) throw new Error(`找不到 ${this.agent} 的 ACP 适配器${adapter ? `：${adapter}` : '（未配置）'}。请重新运行安装脚本`);
    const cli = expand(spec.cli);
    if (spec.cli && !existsSync(cli)) throw new Error(`找不到 ${this.agent} 的命令行程序：${cli}。请先安装并登录，再重新运行安装脚本`);
    const dir = this.prepareWork(), env = this.env(dir);
    this.proc = spawn(nodeBin(), [adapter], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.on('error', (e) => this.fail(new Error(`无法启动 ${this.agent} 适配器：${e.message}`)));
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-KEEP_STDERR); });
    this.proc.on('exit', (code) => { if (!this.closed) this.fail(new Error(`${this.agent} 已退出（${code}）${this.tail() ? `：${this.tail()}` : ''}`)); });
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d;
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) { try { this.onMessage(JSON.parse(line)); } catch (e) { log(`子进程消息无法解析：${e.message}`); } }
      }
    });
    const init = await this.call('initialize', { protocolVersion: 1, clientCapabilities: { mcp: { acp: true } }, clientInfo: { name: 'code-review-copilot', title: 'Code Review Copilot', version: String(cfg.version ?? '1') } }, 30_000);
    this.agentInfo = init?.agentInfo ?? null;
    const newParams = { cwd: dir, mcpServers: [{ type: 'acp', name: SERVER_ID, serverId: SERVER_ID }] };
    const meta = { mcpToolNames: [...this.names.keys()] };
    if (this.agent === 'claude') {
      meta.claudeCode = { options: { settingSources: ['project'], strictMcpConfig: true, allowDangerouslySkipPermissions: false, disallowedTools: denyList(), includePartialMessages: true } };
      if (this.opts.system) newParams.systemPrompt = { mode: 'override', content: [{ type: 'text', text: this.opts.system }] }; // 完全替换，不带上 Claude 的编程助手设定
    } else if (this.opts.system) newParams.systemPrompt = { mode: 'append', content: [{ type: 'text', text: this.opts.system }] };
    newParams._meta = meta;
    const s = await this.call('session/new', newParams, 60_000);
    this.sessionId = s.sessionId;
    this.configOptions = s.configOptions ?? [];
    this.modelList = s.models ?? null;
    const modes = s.modes?.availableModes ?? [];
    const want = this.agent === 'claude' ? 'default' : 'read-only';
    if (modes.some((m) => m.id === want)) await this.call('session/set_mode', { sessionId: this.sessionId, modeId: want }, 15_000).catch((e) => log(`set_mode：${e.message}`));
    else if (this.agent === 'codex') throw new Error(`${this.agent} 没有只读模式，可用：${modes.map((m) => m.id).join('、') || '（无）'}`);
    this.model = await this.pickModel(this.opts.model);
    return { models: this.models(), model: this.model };
  }

  models() {
    const pick = (list) => (list ?? []).map((x) => ({ value: String(x.value ?? ''), name: String(x.name ?? x.value ?? '') }));
    const o = this.configOptions.find((c) => c.id === 'model')?.options ?? [];
    if (o.length) return pick(o);
    return pick(this.modelList?.availableModels).filter((m) => m.value);
  }
  /** 配置的模型名可以是别名（haiku）或列表中的名称；找不到时报错并列出可选项。 */
  async pickModel(want) {
    const cur = this.configOptions.find((c) => c.id === 'model')?.currentValue ?? this.modelList?.currentModelId ?? '';
    if (!want) return cur;
    const list = this.models();
    const w = String(want).toLowerCase();
    const hit = list.find((m) => m.value.toLowerCase() === w || m.name.toLowerCase() === w) ?? list.find((m) => m.value.toLowerCase().includes(w) || m.name.toLowerCase().includes(w));
    if (!hit) throw new Error(`${this.agent} 没有模型「${want}」，可选：${list.map((m) => m.name).join('、') || '（未列出）'}`);
    await this.call('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: hit.value }, 20_000).catch((e) => log(`设置模型：${e.message}`));
    return hit.name || hit.value;
  }

  tail() { return this.stderr.replace(/\s+/g, ' ').trim().slice(-300); }

  call(method, params, timeout = CALL_TIMEOUT_MS) {
    if (!this.proc?.stdin?.writable || this.closed) return Promise.reject(new Error('会话已结束'));
    const id = ++this.rpcId;
    return new Promise((res, rej) => {
      const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(`${this.agent} 对 ${method} 没有响应`)); }, timeout);
      this.pending.set(id, { res: done(res), rej: done(rej) });
      try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); } catch (e) { this.pending.delete(id); clearTimeout(timer); rej(e); }
    });
  }

  onMessage(m) {
    if (m.id !== undefined && this.pending.has(m.id)) {
      const p = this.pending.get(m.id); this.pending.delete(m.id);
      m.error ? p.rej(new Error(`${m.error.message ?? `错误 ${m.error.code}`}${typeof m.error.data === 'string' ? `：${m.error.data}` : ''}`.slice(0, 500))) : p.res(m.result ?? {});
      return;
    }
    if (m.method === 'session/update') return void this.onUpdate(m.params?.update);
    if (m.id !== undefined) log(`请求 ${m.method} ${JSON.stringify(m.params ?? {}).slice(0, 200)}`);
    if (m.id === undefined) return;
    if (m.method === 'mcp/message') return void this.onMcp(m);
    if (m.method === 'session/request_permission') return void this.onPermission(m);
    this.respond(m.id, null, { code: -32601, message: `桥接程序不处理 ${m.method}` });
  }

  onUpdate(u) {
    if (!u) return;
    const t = u.sessionUpdate;
    if (t === 'agent_message_chunk') { if (u.content?.type === 'text') { this.text += u.content.text; send({ ev: 'delta', h: this.id, text: u.content.text }); } return; }
    if (t === 'agent_thought_chunk') { if (u.content?.type === 'text') send({ ev: 'reason', h: this.id, text: u.content.text }); return; }
    if (t !== 'tool_call' && t !== 'tool_call_update') return;
    const id = u.toolCallId === undefined ? '' : String(u.toolCallId);
    if (id && this.ownIds.has(id)) return; // 我们自己工具的过程由 tools/call 上报
    const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null;
    // Codex 上报的调用形如 {server:'crc', tool:'echo', arguments:{}}，且不带工具名，按内容识别
    if (raw && String(raw.server ?? '') === SERVER_ID && this.names.has(String(raw.tool ?? ''))) return;
    const name = String(u.name ?? u._meta?.claudeCode?.toolName ?? '');
    if (name.startsWith(`mcp__${SERVER_ID}__`)) return;
    if (!name && u.status === undefined && raw === null) return;
    send({ ev: 'tool', h: this.id, id: id || name, name: name || String(u.title ?? '工具'), args: raw ?? {}, state: stateOf(u.status) });
  }

  /** 除本会话提供的工具外，一律拒绝：桥接程序不代替用户批准代理动手。 */
  onPermission(m) {
    const tc = m.params?.toolCall ?? {}, opts = m.params?.options ?? [];
    const name = String(tc.name ?? '');
    const mine = name.startsWith(`mcp__${SERVER_ID}__`) || m.params?._meta?.is_mcp_tool_approval === true || [...this.names.keys()].some((n) => name === n || name.endsWith(`__${n}`));
    if (mine && tc.toolCallId !== undefined) this.ownIds.add(String(tc.toolCallId));
    const pick = (kinds) => opts.find((o) => kinds.includes(o.kind)) ?? opts.find((o) => kinds.includes(o.optionId));
    const opt = mine ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
    log(`权限 ${name || '(mcp)'} → ${mine ? '允许' : '拒绝'}${opt ? ` ${opt.optionId}` : ''}`);
    this.respond(m.id, opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } });
  }

  async onMcp(m) {
    const p = m.params ?? {}, method = p.method;
    // mcp/message 的响应载体本身就是一层 { result } 或 { error }：插件侧的 projectOutcome 直接取 result
    if (method === 'server/discover') return void this.respond(m.id, { result: { protocolVersion: MCP_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_ID, version: String(cfg.version ?? '1') }, instructions: 'Code Review Copilot 在浏览器里提供的工具，用于读取本次审阅内容和记录疑点。', supportedVersions: [MCP_VERSION], cacheScope: 'private', ttlMs: 60_000, resultType: 'complete' } });
    if (method === 'tools/list') {
      const tools = [...this.names].map(([n, real]) => { const t = this.tools.find((x) => x.name === real); return { name: n, description: String(t?.description ?? '').slice(0, 2000), inputSchema: t?.inputSchema ?? { type: 'object', properties: {} } }; });
      return void this.respond(m.id, { result: { tools, cacheScope: 'private', ttlMs: 60_000, resultType: 'complete' } });
    }
    if (method === 'tools/call') return void this.onCall(m, p);
    if (method && method.startsWith('notifications/')) return void this.respond(m.id, {});
    this.respond(m.id, { error: { code: -32601, message: `桥接程序不支持 ${method}` } });
  }

  async onCall(m, p) {
    const name = p.params?.name;
    const real = this.names.get(name);
    if (!real) return void this.respond(m.id, { result: { content: [{ type: 'text', text: `错误：没有工具 ${name}` }], isError: true, resultType: 'complete' } });
    const args = p.params?.arguments && typeof p.params.arguments === 'object' ? p.params.arguments : {};
    const id = `t${this.toolSeq++}`;
    // Claude 把工具调用 id 放在 _meta；Codex 的审批请求里带 callId，两处都记下以便去重
    for (const k of [p._meta?.callId, p._meta?.['claudecode/toolUseId']]) if (k !== undefined) this.ownIds.add(String(k));
    if (this.opts.maxRounds && ++this.calls > this.opts.maxRounds) {
      this.limited = true;
      this.respond(m.id, { result: { content: [{ type: 'text', text: '错误：查找次数已到上限，请只用已经查到的内容直接回答。' }], isError: true, resultType: 'complete' } });
      return;
    }
    send({ ev: 'tool', h: this.id, id, name: real, args, state: 'running' });
    try {
      const r = await this.toExtension({ t: 'exec', h: this.id, id, name: real, args });
      const text = r?.error ? `错误：${r.error}` : String(r?.text ?? '（无内容）');
      const body = clamp(text);
      send({ ev: 'tool', h: this.id, id, name: real, args, state: body.startsWith('错误') ? 'error' : 'ok' });
      this.respond(m.id, { result: { content: [{ type: 'text', text: body }], ...(r?.error ? { isError: true } : {}), resultType: 'complete' } });
    } catch (e) {
      send({ ev: 'tool', h: this.id, id, name: real, args, state: 'error' });
      this.respond(m.id, { result: { content: [{ type: 'text', text: `错误：${e.message}` }], isError: true, resultType: 'complete' } });
    }
  }

  /** 请插件执行一件事，等它带同一个 rid 回来。 */
  toExtension(msg) {
    const rid = ++this.mcpId;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.mcpPending.delete(rid); rej(new Error('插件没有响应，可能已关闭侧边栏')); }, CALL_TIMEOUT_MS);
      this.mcpPending.set(rid, { res, rej, timer });
      send({ call: { rid, ...msg } });
    });
  }

  respond(id, result, error) {
    dump(JSON.stringify({ id, ...(error ? { error } : { result: result ?? {} }) }));
    if (id === undefined || id === null || !this.proc?.stdin?.writable) return;
    try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result: result ?? {} }) })}\n`); } catch { /* 已退出 */ }
  }

  /** 子进程没了或会话关闭：让所有等待立刻结束。 */
  fail(e) {
    for (const p of this.pending.values()) p.rej(e);
    this.pending.clear();
    for (const p of this.mcpPending.values()) { clearTimeout(p.timer); p.rej(e); }
    this.mcpPending.clear();
    this.askDone?.({ error: e.message });
    this.askDone = null;
  }

  /** 一次提问：text 中已带上全部历史与资料；结束时按提问统计用量。 */
  ask(text, images = []) {
    if (this.closed) return Promise.resolve({ error: '会话已关闭' });
    this.text = ''; this.calls = 0; this.limited = false;
    const prompt = [{ type: 'text', text }, ...(images ?? []).filter((i) => i?.data).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType || 'image/png' }))];
    return new Promise((res) => {
      let settled = false;
      const done = (v) => { if (settled) return; settled = true; this.askDone = null; res(v); };
      this.askDone = done;
      this.call('session/prompt', { sessionId: this.sessionId, prompt }, ASK_TIMEOUT_MS).then(
        (r) => done({ stopReason: r?.stopReason, usage: r?.usage ?? null, limited: this.limited === true, calls: this.calls, text: this.text, model: this.model ?? '' }),
        (e) => done({ error: e.message }),
      );
    });
  }

  /** session/cancel 是通知：请求停止当前提问，进行中的 prompt 会以 cancelled 等原因结束。 */
  cancel() {
    if (this.closed || !this.proc?.stdin?.writable) return Promise.resolve();
    try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })}\n`); } catch { /* 已退出 */ }
    return Promise.resolve();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.fail(new Error('会话已关闭'));
    if (this.proc?.stdin?.writable && this.sessionId) { try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++this.rpcId, method: 'session/close', params: { sessionId: this.sessionId } })}\n`); } catch { /* 忽略 */ } }
    const p = this.proc;
    this.proc = null;
    setTimeout(() => { try { p?.kill(); } catch { /* 忽略 */ } }, 1000).unref?.();
    try { p?.kill(); } catch { /* 忽略 */ }
  }
}

const stateOf = (s) => (s === 'completed' ? 'ok' : s === 'failed' ? 'error' : s === 'in_progress' || s == null ? 'running' : 'running');
const clamp = (s) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n…（内容过长，已截断）` : s);

// ---- 与插件之间的分帧通道（stdin/stdout 由 Chrome 打包，本机自行拆帧）----
const sessions = new Map();
let sink = null;
function send(obj) {
  if (!sink) return;
  const j = Buffer.from(JSON.stringify(obj));
  if (j.length > 1_000_000) { log(`消息过大 ${j.length}`); return; }
  const head = Buffer.alloc(4);
  head.writeUInt32LE(j.length);
  try { sink.write(Buffer.concat([head, j])); } catch (e) { log(`发送失败：${e.message}`); }
}

/** 各代理是否可用，供插件在设置页提示。 */
function agentStatus() {
  const out = {};
  for (const a of ['claude', 'codex']) {
    const spec = cfg.agents[a] ?? {};
    const adapter = expand(spec.adapter), cli = expand(spec.cli);
    const missing = [];
    if (!cfg.missing) { if (!adapter || !existsSync(adapter)) missing.push('适配器'); if (spec.cli && !existsSync(cli)) missing.push('命令行程序'); }
    out[a] = { ready: !missing.length && !cfg.missing, missing, cliPath: cli, adapterPath: adapter, isolated: cfg.isolated !== false };
  }
  return out;
}

export function handle(msg) {
  try {
    if (msg.t === 'hello') return send({ id: msg.id, ok: { protocol: PROTOCOL, version: String(cfg.version ?? ''), host: selfPath, hash: cfg.missing ? '' : createHash('sha1').update(readFileSync(selfPath)).digest('hex').slice(0, 8), status: agentStatus() } });
    if (msg.t === 'open') {
      if (cfg.missing) return send({ id: msg.id, error: `桥接程序尚未安装：找不到 ${join(appDir, 'host.json')}` });
      const s = new Session(msg.h ?? String(sessions.size + 1), msg);
      sessions.set(s.id, s);
      return void s.start().then((r) => send({ id: msg.id, ok: { h: s.id, ...r } }), (e) => { s.close(); sessions.delete(s.id); send({ id: msg.id, error: e.message }); });
    }
    const s = sessions.get(msg.h);
    if (msg.t === 'exec-result') {
      const p = s?.mcpPending.get(msg.rid);
      if (p) { s.mcpPending.delete(msg.rid); clearTimeout(p.timer); p.res({ text: msg.text, error: msg.error }); }
      return;
    }
    if (msg.t === 'ask') {
      if (!s) return send({ id: msg.id, error: '会话不存在，请重试' });
      return void s.ask(String(msg.text ?? ''), msg.images ?? []).then((v) => send({ id: msg.id, ok: v }));
    }
    if (msg.t === 'cancel') { void s?.cancel(); return send({ id: msg.id, ok: {} }); }
    if (msg.t === 'close') { s?.close(); if (s) sessions.delete(s.id); return send({ id: msg.id, ok: {} }); }
    send({ id: msg.id, error: `未知请求 ${msg.t}` });
  } catch (e) { send({ id: msg.id, error: e.message }); }
}

function main() {
  if (process.argv[2] === '--check') { // 命令行自检：node host.mjs --check
    process.stdout.write(`桥接程序 ${cfg.version ?? '?'}\n配置：${join(appDir, 'host.json')}${cfg.missing ? '（缺失）' : ''}\n${JSON.stringify(agentStatus(), null, 2)}\n`);
    return;
  }
  sink = { write: process.stdout.write.bind(process.stdout) };
  process.stdout.write = () => true; // 防止依赖库的打印破坏分帧
  let buf = Buffer.alloc(0);
  process.stdin.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 4) break;
      const len = buf.readUInt32LE(0);
      if (len === 0 || len > 4 * 1024 * 1024) { log(`消息长度不合法 ${len}`); return process.exit(0); }
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      if (body) { try { handle(JSON.parse(body)); } catch (e) { log(`消息无法解析：${e.message}`); } }
    }
  });
  process.stdin.on('end', () => { for (const s of sessions.values()) s.close(); process.exit(0); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const s of sessions.values()) s.close(); process.exit(0); });
  process.on('uncaughtException', (e) => log(`未捕获异常：${(e && (e.stack ?? e.message)) ?? e}`));
  log(`就绪：${Object.keys(cfg.agents).join('/')} ${cfg.missing ? '（无配置）' : ''}`);
}

if (selfPath && import.meta.url === pathToFileURL(selfPath).href) main();
export { Session, send, agentStatus, denyList, expand, cfg, appDir };
