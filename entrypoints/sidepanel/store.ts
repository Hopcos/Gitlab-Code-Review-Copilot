import { runAgent, fitHistory, totalTokens } from '../../lib/agent';
import { extractCitations, type Citation } from '../../lib/citations';
import { DEFAULT_CONFIG, isPlaceholder, normalizeConfig, parseConfig, serviceOrigins, type Config, type LlmConfig } from '../../lib/config';
import { buildMaterial, buildScope, type Material, type Scope } from '../../lib/context';
import { ApiError, parseMrUrl, type ApiGet, type MrRef } from '../../lib/gitlab';
import { streamChat, type ChatMessage, type Usage } from '../../lib/llm';
import { PORT, type PageEvent, type PageRequest } from '../../lib/messages';
import { loadHeadSha, loadMr, type MrIndex } from '../../lib/mr';
import { createFetcher } from '../../lib/net';
import { lineUrl, type JumpResult, type JumpTarget, type Loc } from '../../lib/page';
import { runTool, TOOLS } from '../../lib/tools';

export interface ToolRun { id: string; name: string; detail: string; state: 'running' | 'ok' | 'error' }
export interface Turn {
  id: string; question: string; scopeLabel: string; scopeText: string; headSha: string;
  answer: string; reasoning: string; tools: ToolRun[]; status: 'running' | 'done' | 'stopped' | 'error';
  error?: string; notice?: string; usage?: Usage; model: string; messages: ChatMessage[];
}
export interface Session {
  key: string; ref: MrRef; index?: MrIndex; loading: boolean; error?: string; newSha?: string;
  turns: Turn[]; abort?: AbortController; canReturn: boolean; warm?: string; material?: { key: string; m: Material };
}

const SESSION_PREFIX = 'session:';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

class Store {
  config: Config = DEFAULT_CONFIG;
  ready = false;
  sessions = new Map<string, Session>();
  current: Session | null = null;
  tabId: number | null = null;
  loc: Loc | null = null;
  scopeMode: 'auto' | Scope = 'auto';
  pinned: Loc | null = null;
  toast = '';
  focusTick = 0;

  private version = 0;
  private listeners = new Set<() => void>();
  private frame = 0;
  private port: chrome.runtime.Port | null = null;
  private forcedTab = Number(new URLSearchParams(location.search).get('tabId')) || null; // 仅供自动化测试

  subscribe = (f: () => void) => { this.listeners.add(f); return () => this.listeners.delete(f); };
  snapshot = () => this.version;
  emit = () => { this.version++; this.listeners.forEach((f) => f()); };
  /** 流式输出时合并到每帧一次；页面不可见时 rAF 不触发，改用定时器。 */
  private emitSoon = () => {
    if (this.frame) return;
    this.frame = 1;
    const run = () => { this.frame = 0; this.emit(); };
    document.hidden ? setTimeout(run, 200) : requestAnimationFrame(run);
  };
  say(msg: string) { this.toast = msg; this.emit(); setTimeout(() => { if (this.toast === msg) { this.toast = ''; this.emit(); } }, 3500); }

  // ---- 启动与标签页跟随 ----
  async init() {
    const local = await chrome.storage.local.get('config');
    try { if (local.config) this.config = parseConfig(local.config as string); } catch (e) { this.say(`已保存的配置无法读取：${errText(e)}`); }
    this.ready = true;
    chrome.tabs.onActivated.addListener(() => void this.syncTab());
    chrome.tabs.onUpdated.addListener((id, info) => { if (id === this.tabId && (info.url || info.status === 'complete')) void this.syncTab(info.status === 'complete'); });
    chrome.windows.onFocusChanged.addListener(() => void this.syncTab());
    chrome.storage.onChanged.addListener((c, area) => { // 其他窗口的侧边栏修改了配置
      if (area !== 'local' || !c.config?.newValue) return;
      try { this.config = parseConfig(c.config.newValue as string); this.emit(); } catch { /* 忽略 */ }
    });
    setInterval(() => void this.checkNewCommits(), 60_000);
    await this.syncTab();
    this.emit();
  }

  private syncSeq = 0;
  private async syncTab(reconnect = false) {
    const seq = ++this.syncSeq;
    const tab = this.forcedTab ? await chrome.tabs.get(this.forcedTab) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    const ref = tab?.url ? parseMrUrl(tab.url) : null;
    const ok = ref && ref.origin === new URL(this.config.gitlab.baseUrl).origin;
    const key = ok ? `${ref.origin}/${ref.project}!${ref.iid}` : null;
    let restored: Turn[] = [];
    if (key && !this.sessions.has(key)) {
      const k = SESSION_PREFIX + key;
      restored = ((await chrome.storage.session.get(k))[k] as { turns: Turn[] } | undefined)?.turns ?? [];
    }
    if (seq !== this.syncSeq) return; // 等待期间又切换了标签页
    const sameTab = tab?.id === this.tabId;
    this.tabId = tab?.id ?? null;
    if (!sameTab || reconnect) { this.port?.disconnect(); this.port = null; if (!sameTab) { this.loc = null; this.pinned = null; } }
    if (key !== (this.current?.key ?? null)) {
      this.pinned = null; this.scopeMode = 'auto';
      let s = key ? this.sessions.get(key) : null;
      if (key && !s) {
        s = { key, ref: ref!, loading: false, canReturn: false, turns: restored };
        this.sessions.set(key, s);
      }
      this.current = s ?? null;
      this.emit();
    }
    if (!this.current) return;
    if (!this.port) void this.connect();
    if (!this.current.index && !this.current.loading && !this.current.error) void this.load(this.current);
  }

  private async connect() {
    const tabId = this.tabId!;
    try {
      await this.ensureContentScript(tabId);
      if (this.tabId !== tabId || this.port) return;
      const p = chrome.tabs.connect(tabId, { name: PORT });
      this.port = p;
      p.onMessage.addListener((e: PageEvent) => {
        if (p !== this.port) return;
        if (e.type === 'loc') this.loc = e.loc;
        if (e.type === 'ask') { this.scopeMode = 'auto'; this.pinned = null; this.focusTick++; }
        this.emit();
      });
      p.onDisconnect.addListener(() => { void chrome.runtime.lastError; if (p === this.port) this.port = null; });
    } catch { /* 页面未就绪，加载完成时会重试 */ }
  }
  private async ensureContentScript(tabId: number) {
    try { await this.send(tabId, { type: 'ping' }); } catch {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['/content-scripts/gitlab.js'] });
    }
  }
  private async send<T>(tabId: number, msg: PageRequest): Promise<T> {
    const r = await chrome.tabs.sendMessage(tabId, msg);
    if (r?.e) throw new Error(r.e);
    if (!r) throw new Error('页面未响应');
    return r.v;
  }

  // ---- MR 数据 ----
  private api(ref: MrRef) {
    const f = createFetcher(ref.origin, {}, 'include');
    const get: ApiGet = async (p) => {
      const r = await f(ref.origin + p, { signal: AbortSignal.timeout(30_000) });
      return { status: r.status, data: r.ok ? await r.json() : null, next: r.headers.get('x-next-page'), total: r.headers.get('x-total') };
    };
    const readFile = async (projectId: number, path: string, sha: string) => {
      const r = await f(`${ref.origin}/api/v4/projects/${projectId}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(sha)}`, { signal: AbortSignal.timeout(30_000) });
      return { status: r.status, text: r.ok ? await r.text() : '' };
    };
    return { get, readFile };
  }
  async load(s: Session) {
    s.loading = true; s.error = undefined; this.emit();
    try {
      s.index = await loadMr(this.api(s.ref).get, s.ref);
      s.newSha = undefined; s.material = undefined; s.warm = undefined;
      void this.prewarm(s);
    } catch (e) {
      s.error = e instanceof ApiError && [401, 403, 404].includes(e.status) ? '无法读取该 MR，请确认已登录 GitLab 且有权限' : `读取 MR 失败：${errText(e)}`;
    }
    s.loading = false; this.emit();
  }
  private async checkNewCommits() {
    const s = this.current;
    if (document.hidden || !s?.index || s.loading || s.newSha) return;
    try {
      const sha = await loadHeadSha(this.api(s.ref).get, s.ref);
      if (s.index && sha && sha !== s.index.headSha) { s.newSha = sha; this.emit(); }
    } catch { /* 下次再试 */ }
  }

  // ---- LLM ----
  get llm(): LlmConfig | undefined { return this.config.llms.find((l) => l.id === this.config.activeLlm); }
  material(s: Session): Material | null {
    const llm = this.llm;
    if (!s.index || !llm) return null;
    const key = JSON.stringify([s.index.headSha, llm.fullDiffTokens, this.config.prompts]);
    if (s.material?.key !== key) s.material = { key, m: buildMaterial(s.index, llm, this.config.prompts.system, this.config.prompts.language) };
    return s.material.m;
  }
  /** 让 LLM 提前缓存 diff，缩短首次提问的等待。失败不提示，不影响使用。 */
  private async prewarm(s: Session) {
    const llm = this.llm, m = this.material(s);
    if (!this.config.ui.prewarm || !llm || !m || isPlaceholder(llm.apiKey) || s.abort) return;
    const id = llm.id + s.material!.key;
    if (s.warm === id) return;
    s.warm = id;
    await streamChat(llm, { messages: m.messages.slice(0, 2), tools: TOOLS, maxTokens: 1, signal: AbortSignal.timeout(180_000) }).catch(() => {});
  }

  effectiveLoc() { return this.pinned ?? this.loc; }
  effectiveScope(): Scope {
    const loc = this.effectiveLoc();
    if (this.scopeMode === 'selection' && !loc?.selection) return loc ? 'hunk' : 'mr';
    if (this.scopeMode !== 'auto') return this.scopeMode;
    return loc?.selection ? 'selection' : loc ? 'hunk' : 'mr';
  }
  scopeInfo() {
    const s = this.current;
    return s?.index ? buildScope(s.index, this.effectiveScope(), this.effectiveLoc(), this.material(s)?.full ?? false) : null;
  }

  ask(question: string, forceScope?: Scope) {
    const s = this.current;
    if (!s?.index || s.abort || !question.trim()) return;
    const info = forceScope ? buildScope(s.index, forceScope, this.effectiveLoc(), this.material(s)?.full ?? false) : this.scopeInfo()!;
    void this.run(s, question.trim(), info.label, info.text);
  }
  retry(turn: Turn) {
    const s = this.current;
    if (!s || s.abort) return;
    s.turns = s.turns.filter((t) => t !== turn);
    void this.run(s, turn.question, turn.scopeLabel, turn.scopeText);
  }
  stop() { this.current?.abort?.abort(); }
  clear() { const s = this.current; if (!s) return; s.abort?.abort(); s.turns = []; this.persist(s); this.emit(); }

  private async run(s: Session, question: string, scopeLabel: string, scopeText: string) {
    const llm = this.llm, ix = s.index!, material = this.material(s);
    if (!llm || !material) return this.say('请先配置 LLM');
    if (isPlaceholder(llm.apiKey)) return this.say(`请先填写 LLM「${llm.name}」的密钥`);
    const abort = (s.abort = new AbortController());
    const started = Date.now(), tabId = this.tabId;
    const turn: Turn = { id: crypto.randomUUID(), question, scopeLabel, scopeText, headSha: ix.headSha, answer: '', reasoning: '', tools: [], status: 'running', model: llm.name, messages: [] };
    const content = `${scopeText}\n\n问题：${question}`;
    // 旧版本代码上的对话不再作为依据，避免行号混淆
    const past = s.turns.filter((t) => t.headSha === ix.headSha && t.messages.length).map((t) => t.messages);
    const { history, dropped } = fitHistory(material.messages, past, [{ role: 'user', content }], llm);
    if (dropped) turn.notice = `对话较长，最早的 ${dropped} 轮未带入本次提问`;
    s.turns = [...s.turns, turn];
    this.emit();

    let jumped = !this.config.ui.autoJump;
    const tryJump = (final: boolean) => {
      if (jumped || s !== this.current || tabId !== this.tabId) return;
      if (!final && !turn.answer.includes(']]')) return;
      const c = extractCitations(ix, turn.answer).list.find((x) => x.line);
      if (!c) return;
      jumped = true;
      void this.goto(c, started);
    };
    const api = this.api(s.ref);
    try {
      const r = await runAgent({
        llm, prefix: material.messages, history, question: content, tools: TOOLS, signal: abort.signal,
        exec: (name, args) => runTool(ix, api.readFile, name, args),
        on: {
          onRound: () => { if (turn.answer) { turn.reasoning += `\n${turn.answer}\n`; turn.answer = ''; } },
          onDelta: (d) => { if (d.content) { turn.answer += d.content; } if (d.reasoning) turn.reasoning += d.reasoning; this.emitSoon(); },
          onTool: (id, name, args, state) => {
            const cur = turn.tools.find((t) => t.id === id);
            if (cur) cur.state = state; else turn.tools.push({ id, name, state, detail: String(args.query ?? args.path ?? '') });
            this.emitSoon();
          },
          onUsage: (u) => { turn.usage = { prompt: u.prompt, cached: u.cached, completion: (turn.usage?.completion ?? 0) + u.completion }; },
        },
      });
      turn.messages = r.messages;
      turn.status = 'done';
      if (r.truncated) turn.notice = '回答达到长度上限，可能不完整';
      tryJump(true);
    } catch (e) {
      turn.status = abort.signal.aborted ? 'stopped' : 'error';
      if (turn.status === 'error') turn.error = errText(e);
      if (turn.answer) turn.messages = [{ role: 'user', content }, { role: 'assistant', content: turn.answer }];
      turn.tools.forEach((t) => { if (t.state === 'running') t.state = 'error'; });
    }
    if (s.abort === abort) s.abort = undefined;
    this.persist(s);
    this.emit();
  }
  /** 每个 MR 单独存一项，多个窗口的侧边栏互不覆盖。storage.session 只在内存中，关闭浏览器即清除。 */
  private persist(s: Session) {
    const key = SESSION_PREFIX + s.key;
    const value = { at: Date.now(), turns: s.turns.filter((t) => t.status !== 'running') };
    const write = async (): Promise<void> => {
      try { await chrome.storage.session.set({ [key]: value }); } catch { // 超出配额：丢弃最久未用的会话后重试
        const all = (await chrome.storage.session.get(null)) as Record<string, { at: number }>;
        const old = Object.keys(all).filter((k) => k.startsWith(SESSION_PREFIX) && k !== key).sort((a, b) => all[a]!.at - all[b]!.at)[0];
        if (!old) return;
        await chrome.storage.session.remove(old);
        return write();
      }
    };
    void write();
  }

  // ---- 跳转 ----
  async goto(c: Citation, idleSince?: number) {
    const s = this.current, tabId = this.tabId;
    if (!s || !c.file || !c.line || tabId == null) return;
    const target: JumpTarget = { hash: c.file.hash, path: c.file.path, oldPath: c.file.old_path, type: c.line.type, oldNo: c.line.oldNo, newNo: c.line.newNo, text: c.line.text };
    try {
      await this.ensureContentScript(tabId);
      const r = await this.send<JumpResult>(tabId, { type: 'jump', target, idleSince });
      s.canReturn = !!r.canReturn;
      if (!r.ok && !r.skipped) {
        if (idleSince) this.say('未能自动定位，可点击引用重试');
        else if (r.textOk === false) this.say('页面内容与 diff 不一致，MR 可能已更新');
        else { // 退回 GitLab 自带的行链接
          const legacy = await this.send<boolean>(tabId, { type: 'isLegacy' });
          await chrome.tabs.update(tabId, { url: lineUrl(`${s.ref.origin}/${s.ref.project}/-/merge_requests/${s.ref.iid}/diffs`, target, !legacy) });
          s.canReturn = false;
        }
      }
    } catch { this.say('无法操作页面，请刷新 GitLab 页面后重试'); }
    this.emit();
  }
  async back() {
    const s = this.current;
    if (!s || this.tabId == null) return;
    s.canReturn = false; this.emit();
    const ok = await this.send<boolean>(this.tabId, { type: 'back' }).catch(() => false);
    if (!ok) this.say('原位置已不可用');
  }

  // ---- 配置 ----
  /** 需在用户点击事件中直接调用，否则 Chrome 不会弹出授权。 */
  async saveConfig(next: Config): Promise<void> {
    const c = normalizeConfig(next);
    const origins = serviceOrigins(c);
    if (origins.length && !(await chrome.permissions.request({ origins }))) throw new Error('未授权访问所配置的服务地址，配置未保存');
    const gitlabChanged = c.gitlab.baseUrl !== this.config.gitlab.baseUrl;
    this.config = c;
    await chrome.storage.local.set({ config: JSON.stringify(c) });
    if (gitlabChanged) await this.syncTab();
    this.emit();
    if (this.current?.index) void this.prewarm(this.current);
  }
  /** 只改启用项或开关，不涉及新地址，无需授权。 */
  async patch(p: Partial<Config>) {
    this.config = normalizeConfig({ ...this.config, ...p });
    await chrome.storage.local.set({ config: JSON.stringify(this.config) });
    this.emit();
    if (this.current?.index) void this.prewarm(this.current);
  }
  contextUse(s: Session): number {
    const last = [...s.turns].reverse().find((t) => t.usage && t.model === this.llm?.name);
    return last?.usage?.prompt ?? totalTokens(this.material(s)?.messages ?? []);
  }
}
export const store = new Store();
