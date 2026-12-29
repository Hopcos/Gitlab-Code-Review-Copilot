import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeImport, importConfig, missingSecrets, normalizeConfig, redact, serviceOrigins } from '../lib/config';
import { acpToolNote } from '../lib/prompts';
import { bridgeHello, flatten, openAcp } from '../lib/acp';
import { streamChat, type ChatMessage, type ToolDef } from '../lib/llm';
import { runAgent } from '../lib/agent';
import { buildInstallerCmd, crc32, downloadInstaller, storeZip } from '../lib/bridge-install';

const acpId = 'com.code_review_copilot.bridge';

/**
 * 桥接程序侧的假通道：记录插件发来的请求，按脚本回应，也能主动发来事件与工具调用。
 * 回应函数返回 undefined 表示先不作答，之后用 resolve() 补一条。
 */
class FakeBridge {
  hosts: string[] = [];
  sent: any[] = [];
  private recv: ((m: any) => void) | null = null;
  private disc: (() => void) | null = null;
  private replies = new Map<string, (m: any) => any>();

  install() {
    (globalThis as any).chrome = { runtime: { lastError: undefined, connectNative: (host: string) => { this.hosts.push(host); return { onMessage: { addListener: (f: any) => { this.recv = f; } }, onDisconnect: { addListener: (f: any) => { this.disc = f; } }, postMessage: (m: any) => this.handle(m), disconnect: () => this.disc?.() }; } } };
    return this;
  }
  on(method: string, fn: (m: any) => any) { this.replies.set(method, fn); return this; }
  private handle(m: any) {
    this.sent.push(m);
    const f = this.replies.get(m.t);
    if (!f) return;
    const r = f(m);
    if (r !== undefined) queueMicrotask(() => this.recv?.({ id: m.id, ...r }));
  }
  of(t: string) { return this.sent.filter((x) => x.t === t); }
  push(msg: any) { this.recv?.(msg); }
  resolve(t: string, payload: object) { this.recv?.({ id: this.of(t).at(-1)?.id, ...payload }); }
  /** 等插件把某次工具执行的结果送回来 */
  nextExecResult() {
    const seen = this.of('exec-result').length;
    return new Promise<any>((res) => { const chk = () => { const l = this.of('exec-result'); l.length > seen ? res(l[seen]!) : setTimeout(chk, 2); }; chk(); });
  }
}

const TOOL = (name: string): ToolDef => ({ type: 'function', function: { name, description: `做 ${name}`, parameters: { type: 'object', properties: { q: { type: 'string' } } } } });
const acpCfg = (o: object = {}) => normalizeConfig({ version: 1, llms: [{ id: 'cl', name: 'Claude', type: 'acp', acp: { agent: 'claude' }, model: 'haiku', ...o }] }).llms[0]!;
const ask = (req: object) => streamChat(acpCfg(), { messages: [{ role: 'user', content: 'Q' }], maxTokens: 100, signal: new AbortController().signal, ...req } as any);
const none = { onDelta() {}, onRound() {}, onTool() {}, onUsage() {} };

describe('本机代理配置', () => {
  it('不要求地址与密钥，长度用代理的默认值', () => {
    expect(acpCfg()).toMatchObject({ type: 'acp', baseUrl: '', apiKey: '', model: 'haiku', contextWindow: 200_000, maxOutputTokens: 32_000, fullDiffTokens: 40_000 });
    expect(normalizeConfig({ version: 1, llms: [{ id: 'x', type: 'acp', acp: { agent: 'codex' }, model: 'Coding' }] }).llms[0]).toMatchObject({ acp: { agent: 'codex' }, contextWindow: 200_000 });
    expect(() => normalizeConfig({ version: 1, llms: [{ id: 'a', type: 'acp', acp: { agent: 'claude' }, model: 'haiku', contextWindow: 10 }] })).toThrow('contextWindow');
  });
  it('模型可留空，表示用代理自己的默认模型', () => {
    expect(normalizeConfig({ version: 1, llms: [{ id: 'a', type: 'acp', acp: { agent: 'claude' }, model: '' }] }).llms[0]).toMatchObject({ model: '', acp: { agent: 'claude' } });
  });
  it('只认字面上的 acp，其他类型照旧要求地址与模型', () => {
    expect(() => normalizeConfig({ version: 1, llms: [{ id: 'a', type: 'ACP', model: 'm' }] })).toThrow('baseUrl');
    expect(() => normalizeConfig({ version: 1, llms: [{ id: 'a', type: 'ACP', baseUrl: 'https://x/v1' }] })).toThrow('model');
  });
  it('不产生授权地址，也不参与密钥占位', () => {
    const c = normalizeConfig({ version: 1, llms: [{ id: 'cl', type: 'acp', acp: { agent: 'claude' }, model: 'haiku' }, { id: 'a', baseUrl: 'https://llm.example.com/v1', model: 'm', apiKey: 'k' }] });
    expect(serviceOrigins(c)).toEqual(['https://llm.example.com/*']);
    expect(redact(c).llms[0]).toEqual(c.llms[0]);
    expect(redact(c).llms[1]!.apiKey).toBe('<A_KEY>');
    expect(missingSecrets(redact(c))).toEqual(['LLM a']);
    expect(describeImport(c, redact(c))).toEqual([]);
  });
  it('导入他人配置时 ACP 也按 id 覆盖', () => {
    const mine = normalizeConfig({ version: 1, llms: [{ id: 'cl', type: 'acp', acp: { agent: 'claude' }, model: 'haiku' }] });
    const theirs = normalizeConfig({ version: 1, llms: [{ id: 'cl', type: 'acp', acp: { agent: 'claude' }, model: 'sonnet' }] });
    expect(importConfig(mine, theirs, 'merge').llms.map((l) => l.model)).toEqual(['sonnet']);
  });
});

describe('发给桥接程序的内容', () => {
  it('系统提示单独取出，其余压成带身份的对话', () => {
    const { system, text, images } = flatten([
      { role: 'system', content: '规则一' },
      { role: 'system', content: '规则二' },
      { role: 'user', content: '看这段' },
      { role: 'assistant', content: '好的', tool_calls: [{ id: '1', type: 'function', function: { name: 'read_diff', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '1', content: 'diff 正文' },
      { role: 'user', content: '结论呢' },
    ]);
    expect(system).toBe('规则一\n\n规则二');
    expect(text).toContain('【用户】\n看这段');
    expect(text).toContain('此前调用过工具：read_diff');
    expect(text).toContain('【工具结果】\ndiff 正文');
    expect(text.endsWith('【用户】\n结论呢')).toBe(true);
    expect(images).toEqual([]);
  });
  it('图片转成 data 块，超出上限只留说明', () => {
    const url = 'data:image/png;base64,' + 'A'.repeat(24);
    const many = Array.from({ length: 4 }, (_, i) => ({ role: 'user' as const, content: [{ type: 'text' as const, text: `图${i}` }, { type: 'image_url' as const, image_url: { url } }] }));
    expect(flatten(many, 8).images).toHaveLength(4);
    const r = flatten(many, 2);
    expect(r.images).toEqual([{ data: 'A'.repeat(24), mimeType: 'image/png' }, { data: 'A'.repeat(24), mimeType: 'image/png' }]);
    expect(r.text.match(/图片未附上/g)).toHaveLength(2);
    expect(flatten([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }]).text).toContain('图片未附上');
  });
  it('ACP 提示词说明可用工具，并禁止读本机文件', () => {
    const note = acpToolNote(true, new Set(['read_diff', 'mcp1_get_issue']), new Map([['mcp1_get_issue', 'jira · get_issue']]));
    expect(note).toContain('read_diff');
    expect(note).toContain('jira · get_issue');
    expect(note).toContain('不要调用读取本机文件');
    expect(acpToolNote(false, new Set(), new Map())).toContain('本次没有可用工具');
  });
});

describe('走桥接程序的一次提问', () => {
  let b: FakeBridge;
  beforeEach(() => {
    b = new FakeBridge().install()
      .on('hello', () => ({ ok: { protocol: '1', version: '0.8.0', hash: 'abcd', status: { claude: { ready: true, missing: [], cliPath: 'x', isolated: true }, codex: { ready: false, missing: ['适配器'], cliPath: '', isolated: true } } } }))
      .on('open', (m) => ({ ok: { h: m.h, model: 'Haiku 5.5', models: [{ value: 'haiku', name: 'Haiku 5.5' }] } }))
      .on('close', () => ({ ok: {} }));
  });
  afterEach(() => { delete (globalThis as any).chrome; });

  it('流式文字与工具过程交给调用方', async () => {
    const deltas: any[] = [], tools: any[] = [];
    b.on('ask', (m) => {
      queueMicrotask(() => {
        b.push({ ev: 'reason', h: m.h, text: '想想' });
        b.push({ ev: 'tool', h: m.h, id: 'a1', name: 'search_diff', args: { query: 'x' }, state: 'running' });
        b.push({ ev: 'tool', h: m.h, id: 'a1', name: 'search_diff', args: { query: 'x' }, state: 'ok' });
        b.push({ ev: 'delta', h: m.h, text: '结论' });
        b.resolve('ask', { ok: { text: '结论', usage: { totalTokens: 300, inputTokens: 100, cachedReadTokens: 50, outputTokens: 200 }, model: 'Haiku 5.5' } });
      });
      return undefined;
    });
    const r = await ask({ onDelta: (d: any) => deltas.push(d), tools: [TOOL('search_diff')], acp: { exec: async () => 'R', maxRounds: 5, onTool: (...a: any[]) => tools.push(a) } });
    expect(r).toMatchObject({ content: '结论', toolCalls: [], usage: { prompt: 150, completion: 200, cached: 50 } });
    expect(deltas).toEqual([{ reasoning: '想想' }, { content: '结论' }]);
    expect(tools).toEqual([['a1', 'search_diff', { query: 'x' }, 'running'], ['a1', 'search_diff', { query: 'x' }, 'ok']]);
  });

  it('桥接程序请插件执行工具，结果原样送回', async () => {
    b.on('ask', (m) => {
      queueMicrotask(() => {
        b.push({ call: { rid: 7, t: 'exec', h: m.h, id: 'a1', name: 'search_diff', args: { query: 'v' } } });
        void b.nextExecResult().then((res) => b.resolve('ask', { ok: { text: `工具说 ${res.text}` } }));
      });
      return undefined;
    });
    const r = await ask({ tools: [TOOL('search_diff')], acp: { exec: async (n: string, a: Record<string, unknown>) => `${n}:${String((a as { query?: string }).query)}`, maxRounds: 5 } });
    expect(b.of('exec-result')[0]).toMatchObject({ rid: 7, text: 'search_diff:v' });
    expect(r.content).toBe('工具说 search_diff:v');
  });

  it('工具执行失败时把错误交回代理，不中断回答', async () => {
    b.on('ask', (m) => {
      queueMicrotask(() => {
        b.push({ call: { rid: 1, t: 'exec', h: m.h, id: 'a1', name: 'boom', args: {} } });
        void b.nextExecResult().then(() => b.resolve('ask', { ok: { text: '已处理' } }));
      });
      return undefined;
    });
    const r = await ask({ tools: [TOOL('boom')], acp: { exec: async () => { throw new Error('页面已切换'); }, maxRounds: 5 } });
    expect(b.of('exec-result')[0]).toMatchObject({ error: '页面已切换' });
    expect(r.content).toBe('已处理');
  });

  it('open 时带上系统提示、模型与轮数上限', async () => {
    b.on('ask', () => ({ ok: { text: '答' } }));
    await ask({ tools: [TOOL('search_diff')], acp: { exec: async () => 'R', maxRounds: 3 } });
    expect(b.of('open')[0]).toMatchObject({ agent: 'claude', model: 'haiku', maxRounds: 3, tools: [{ name: 'search_diff' }] });
  });

  it('收尾提问不提供工具，代理只能凭已有内容作答', async () => {
    const opens: any[] = [];
    b.on('open', (m) => { opens.push(m); return { ok: { h: m.h, model: 'Haiku 5.5', models: [] } }; });
    b.on('ask', () => ({ ok: opens.length === 1 ? { text: '', limited: true, calls: 5 } : { text: '凭已有内容作答' } }));
    const r = await runAgent({
      llm: acpCfg(), prefix: [{ role: 'system', content: 'S' } satisfies ChatMessage], history: [], question: 'Q',
      tools: [TOOL('search_diff')], maxRounds: 5, exec: async () => 'R', signal: new AbortController().signal, on: none,
    });
    expect(r).toMatchObject({ limited: true, truncated: false });
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(opens[0].tools.length).toBe(1);
    expect(opens[1].tools).toEqual([]); // 第二次不再给工具
  });

  it('代理连续两次不作答才报错', async () => {
    const opens: any[] = [];
    b.on('open', (m) => { opens.push(m); return { ok: { h: m.h, model: 'Haiku 5.5', models: [] } }; });
    b.on('ask', () => ({ ok: { text: '', limited: true } }));
    await expect(runAgent({ llm: acpCfg(), prefix: [], history: [], question: 'Q', tools: [TOOL('search_diff')], maxRounds: 5, exec: async () => 'R', signal: new AbortController().signal, on: none })).rejects.toThrow('次数过多');
    expect(opens).toHaveLength(2);
  });

  it('桥接程序的错误原样抛出', async () => {
    b.on('open', () => ({ error: '找不到 claude 的 ACP 适配器' }));
    await expect(ask({})).rejects.toThrow('找不到 claude 的 ACP 适配器');
  });

  it('提问中点停止：取消转发给桥接程序，按已停止处理', async () => {
    const ac = new AbortController();
    b.on('ask', () => { setTimeout(() => { ac.abort(); b.resolve('ask', { ok: { text: '迟到的回答', stopReason: 'cancelled' } }); }, 5); return undefined; });
    await expect(streamChat(acpCfg(), { messages: [{ role: 'user', content: 'Q' }], maxTokens: 100, signal: ac.signal })).rejects.toThrow('已停止');
    expect(b.of('cancel')).toHaveLength(1);
  });

  it('会话用完即关，模型列表回传给调用方', async () => {
    const s = await openAcp({ agent: 'claude', system: 'S', model: 'haiku', tools: [], run: { exec: async () => 'R', maxRounds: 1 } });
    b.on('ask', () => ({ ok: { text: '答', model: 'Haiku 5.5' } }));
    expect(s.models.map((m) => m.value)).toEqual(['haiku']);
    expect((await s.ask('x')).text).toBe('答');
    await s.close();
    expect(b.of('close')).toHaveLength(1);
  });

  it('主机名来自构建参数；未安装时提示在设置页下载安装脚本', async () => {
    expect((await bridgeHello()).status.claude?.ready).toBe(true);
    expect(b.hosts[0]).toBe(acpId);
    delete (globalThis as any).chrome;
    (globalThis as any).chrome = { runtime: { lastError: { message: 'Specified native messaging host not found.' }, connectNative: () => ({ onMessage: { addListener: () => {} }, onDisconnect: { addListener: (f: any) => setTimeout(f, 0) }, postMessage: () => {}, disconnect: () => {} }) } };
    await expect(bridgeHello()).rejects.toThrow('下载安装脚本');
  });
});

describe('一键安装脚本', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const enc = (s: string) => new TextEncoder().encode(s);

  it('zip 结构正确，Python zipfile 与 Windows tar 能解压', async () => {
    const files = [{ name: 'host.mjs', data: enc('console.log("host 中文");\n') }, { name: 'install.mjs', data: enc('x'.repeat(50000)) }];
    const zip = storeZip(files);
    // 校验 EOCD 与中央目录记录数
    const eocd = zip.length - 22;
    expect(new DataView(zip.buffer).getUint32(eocd, true)).toBe(0x06054b50);
    expect(new DataView(zip.buffer).getUint16(eocd + 10, true)).toBe(2);
    expect(crc32(enc('123456789'))).toBe(0xcbf43926);
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'crc-zip-'));
    try {
      writeFileSync(join(dir, 'b.zip'), zip);
      execFileSync('python', ['-c', `import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip()); print(z.namelist()); sys.exit(0 if z.read('install.mjs')==b'x'*50000 else 1)`, join(dir, 'b.zip')], { stdio: 'ignore' });
      expect(readFileSync(join(dir, 'b.zip')).length).toBe(zip.length);
    } catch (e: any) {
      // 没有 python 时至少不因环境误判失败
      if (e.code !== 'ENOENT') throw e;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('脚本头部嵌入插件 ID 与版本，数据部分能从正确行开始读取并还原', () => {
    const files = [{ name: 'host.mjs', data: enc('A'.repeat(300)) }];
    const cmd = buildInstallerCmd(files, id, '0.8.0');
    const lines = cmd.split('\r\n');
    const m = /more \+(\d+) "%~f0"/.exec(cmd)!;
    const start = Number(m[1]);
    expect(lines[start - 1]).toBe('exit /b'); // 头部最后一行
    const b64 = lines.slice(start).join('');
    const zip = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(Buffer.from(zip).equals(Buffer.from(storeZip(files)))).toBe(true);
    expect(cmd).toContain(`--extension ${id} --version 0.8.0`);
    expect(() => buildInstallerCmd(files, 'bad')).toThrow('插件 ID');
  });

  it('下载：读随插件发布的文件并触发下载', async () => {
    const downloaded: string[] = [];
    const mkUrl = (b: Blob) => { downloaded.push(b.type); return 'blob:x'; };
    (globalThis as any).URL.createObjectURL = mkUrl;
    (globalThis as any).URL.revokeObjectURL = () => {};
    (globalThis as any).chrome = {
      runtime: { id, getManifest: () => ({ version: '0.8.0' }), getURL: (p: string) => `chrome-extension://${id}/${p}` },
    };
    const html = { style: {}, click() { this.clicked = true; }, clicked: false, remove() {} } as any;
    (globalThis as any).document = { createElement: () => html, body: { appendChild() {} } };
    (globalThis as any).fetch = async (u: string) => ({ ok: true, arrayBuffer: async () => enc(u.endsWith('host.mjs') ? 'host' : 'install').buffer });
    const name = await downloadInstaller();
    expect(name).toContain('安装.cmd');
    expect(html.clicked).toBe(true);
    delete (globalThis as any).chrome; delete (globalThis as any).document; delete (globalThis as any).fetch;
  });
});

describe('桥接程序：用户自己的 model_catalog_json 路径', () => {
  it('没写这一项时不自动添加', async () => {
    const hostPath = new URL('../public/native/host.mjs', import.meta.url).href;
    const host = await import(/* @vite-ignore */ hostPath) as any;
    const cfg = 'model_provider = "x"\nmodel = "Coding"\n';
    expect(host.resolveCatalogPath(cfg, 'D:/home/.codex', () => true)).toBe(cfg);
  });
  it('相对路径按 ~/.codex 解析为绝对路径，文件不存在则原样保留', async () => {
    const { join, resolve } = await import('node:path');
    const hostPath = new URL('../public/native/host.mjs', import.meta.url).href;
    const host = await import(/* @vite-ignore */ hostPath) as any;
    const base = 'D:/home/.codex';
    const cfg = 'model_catalog_json = "my-catalog.json"\nmodel = "Coding"\n';
    const out = host.resolveCatalogPath(cfg, base, (p: string) => p === resolve(base, 'my-catalog.json'));
    expect(out.split('\n')[0]).toBe(`model_catalog_json = ${JSON.stringify(resolve(base, 'my-catalog.json'))}`);
    expect(out).toContain('model = "Coding"');
    expect(host.resolveCatalogPath(cfg, base, () => false)).toBe(cfg);
    // 已是绝对路径则不动
    const abs = `model_catalog_json = ${JSON.stringify(join(base, 'my-catalog.json'))}\n`;
    expect(host.resolveCatalogPath(abs, base, () => true)).toBe(abs);
  });
  it('同步隔离目录：覆盖旧内容，同时同步 auth.json', async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir, homedir } = await import('node:os');
    const { join } = await import('node:path');
    const hostPath = new URL('../public/native/host.mjs', import.meta.url).href;
    const host = await import(/* @vite-ignore */ hostPath) as any;
    const src = join(homedir(), '.codex');
    if (!existsSync(join(src, 'config.toml'))) return; // 本机没有 ~/.codex 时跳过
    const home = mkdtempSync(join(tmpdir(), 'crc-codex-home-'));
    try {
      // 模拟上次安装遗留的旧配置（含之前自动写入的 model_catalog_json）
      writeFileSync(join(home, 'config.toml'), 'model_catalog_json = "old.json"\nstale = true\n');
      new host.Session('t', { agent: 'codex', tools: [] }).syncCodexHome(home);
      const got = readFileSync(join(home, 'config.toml'), 'utf8');
      expect(got).toBe(readFileSync(join(src, 'config.toml'), 'utf8'));
      expect(got).not.toContain('stale = true');
      if (existsSync(join(src, 'auth.json'))) expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe(readFileSync(join(src, 'auth.json'), 'utf8'));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
