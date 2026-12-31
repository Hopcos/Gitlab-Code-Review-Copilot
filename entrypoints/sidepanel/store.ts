import { runAgent, fitHistory, totalTokens } from '../../lib/agent';
import { bridgeHello, type Hello } from '../../lib/acp';
import { downloadInstaller } from '../../lib/bridge-install';
import { extractCitations, type Citation } from '../../lib/citations';
import { DEFAULT_CONFIG, isAcp, isPlaceholder, normalizeConfig, parseConfig, serviceOrigins, type Config, type LlmConfig, type McpConfig, type SkillConfig } from '../../lib/config';
import { attachText, buildMaterial, buildScope, issueKeys, type Material, type Scope } from '../../lib/context';
import { ApiError, mrPath, parseMrUrl, type ApiGet, type MrRef } from '../../lib/gitlab';
import { streamChat, userContent, type ChatMessage, type Usage } from '../../lib/llm';
import { bindTools, McpClient, toolKind, type McpServerState } from '../../lib/mcp';
import { PORT, type PageEvent, type PageRequest, type PostResult } from '../../lib/messages';
import { loadHeadSha, loadMr, type IndexedFile, type MrIndex } from '../../lib/mr';
import { createFetcher } from '../../lib/net';
import { lineUrl, type JumpResult, type JumpTarget, type Loc } from '../../lib/page';
import { acpToolNote, guidePrompt, ISSUES_PROMPT, PAGE_ANSWER_PROMPT, REVIEW_FIRST_NOTE, webSystem } from '../../lib/prompts';
import { chunkTexts, pageApplyTexts, pageCollectTexts, pageRestoreTexts, pageTranslateMessages, parseTranslations } from '../../lib/page-translate';
import { linksIn, readRef, refKey, refMessages, suggestPages, type RefItem, type RefState } from '../../lib/refs';
import { translateMessages, type Target } from '../../lib/translate';
import { commentMessages, emptyReview, escapeQuickActions, FINDING_TOOL, findingsText, isHidden, nextUnviewed, notePosition, recordFindings, setViewed, viewState, type Finding, type FindingStatus, type Review } from '../../lib/review';
import { autoSkills, skillText } from '../../lib/skills';
import { estimateTokens } from '../../lib/tokens';
import { runTool, TOOLS } from '../../lib/tools';
import { pageAttacher, pageHeader, readPage, siteOf, siteOrigin, type PageSnapshot } from '../../lib/web';

export interface ToolRun { id: string; name: string; label?: string; detail: string; state: 'running' | 'ok' | 'error' }
/** 等待用户确认的 MCP 调用 */
export interface Approval { id: string; server: string; tool: string; args: string; decide: (ok: boolean) => void }
export interface AskOptions { scope?: Scope; noJump?: boolean; title?: string; skills?: SkillConfig[]; files?: IndexedFile[]; images?: string[]; wantPage?: boolean }
export interface Turn {
  id: string; question: string; scopeLabel: string; scopeText: string; headSha: string;
  answer: string; reasoning: string; tools: ToolRun[]; status: 'running' | 'done' | 'stopped' | 'error';
  error?: string; notice?: string; usage?: Usage; model: string; messages: ChatMessage[]; skills: string[]; files: string[]; noJump?: boolean; title?: string; fromMr?: boolean;
  /** 粘贴的图片；skipped 表示提问时模型不支持图片，未发给模型 */
  images?: string[]; imagesSkipped?: boolean;
  /** 通用对话：是否要读取当前页面，以及读到的内容 */
  wantPage?: boolean; page?: PageSnapshot;
}
export type Tab = 'chat' | 'findings' | 'progress' | 'translate';
/** 本机界面习惯，不随配置分享 */
export interface Prefs { topCollapsed?: boolean; bottomCollapsed?: boolean; translateLlm?: string; pageSites?: string[] }
export interface Translation { source: string; output: string; target: Target; busy: boolean; error?: string }
export type Translated = Pick<Translation, 'source' | 'output' | 'target'>;
/** 网页翻译：原地替换当前网页文字后的状态，按当前会话记一份（不写入磁盘）。 */
export interface PageTranslation { lang: 'zh' | 'en'; busy: boolean; done: number; total: number; applied?: boolean }
const HISTORY_MAX = 20;
export interface Session {
  /** ref 为空表示通用对话，此时 site 是域名（浏览器内置页面等为空字符串） */
  key: string; ref: MrRef | null; site: string; index?: MrIndex; loading: boolean; error?: string; newSha?: string;
  turns: Turn[]; abort?: AbortController; canReturn: boolean; warm?: string; material?: { key: string; m: Material }; approvals: Approval[];
  /** 未定义表示尚未从本机读取 */
  refs?: RefState[]; found: RefItem[]; dismissed: string[]; refsReady: Promise<unknown>;
  review: Review;
}

const PAGE_MAX = 100_000;
const SESSION_PREFIX = 'session:', REFS_PREFIX = 'refs:', REVIEW_PREFIX = 'review:';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

class Store {
  config: Config = DEFAULT_CONFIG;
  ready = false;
  sessions = new Map<string, Session>();
  current: Session | null = null;
  tabId: number | null = null;
  loc: Loc | null = null;
  /** 通用对话下当前标签页的网页 */
  page: { url: string; title: string } | null = null;
  scopeMode: 'auto' | Scope = 'auto';
  pinned: Loc | null = null;
  mcp: McpServerState[] = [];
  tab: Tab = 'chat';
  /** 本机桥接程序状态：undefined 表示正在检测，null 表示没连上 */
  bridge: Hello | null | undefined = undefined;
  bridgeBusy = false;
  update = ''; // 已下载、等待生效的新版本
  private writer = crypto.randomUUID(); // 区分审阅记录是否由本窗口写入
  toast = '';
  prefs: Prefs = {};
  translation: Translation = { source: '', output: '', target: 'auto', busy: false };
  /** 当前网页的翻译状态；tabId 与 url 标识所属页面，切到别的页面时按钮按它判断 */
  pageTr: (PageTranslation & { tabId: number; url: string }) | null = null;
  private pageTrAbort?: AbortController;
  /** 最近的翻译，最新的在前 */
  history: Translated[] = [];
  viewer: { images: string[]; index: number } | null = null;
  private translating?: AbortController;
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

  view(images: string[] | null, index = 0) { this.viewer = images && { images, index }; this.emit(); }
  setPrefs(p: Partial<Prefs>) { this.prefs = { ...this.prefs, ...p }; this.emit(); void chrome.storage.local.set({ prefs: this.prefs }); }

  // ---- 翻译：独立于 MR 与对话 ----
  /** 原文与译文存本机，关闭侧边栏后重新打开仍在。 */
  setTranslation(p: Partial<Translation>) {
    this.translation = { ...this.translation, ...p };
    this.emit();
    const { source, output, target } = this.translation;
    void chrome.storage.local.set({ translation: { source, output, target } }).catch(() => this.say('翻译内容未能保存到本机'));
  }
  /** 放到历史最前面；原文和目标语言相同的旧记录被替换。 */
  private remember({ source, output, target }: Translated) {
    this.history = [{ source, output, target }, ...this.history.filter((h) => h.source !== source || h.target !== target)].slice(0, HISTORY_MAX);
    this.emit();
    void chrome.storage.local.set({ translations: this.history }).catch(() => this.say('翻译历史未能保存到本机'));
  }
  /** 从历史取回原文与译文，并作为最近一次翻译。 */
  recall(h: Translated) {
    this.translating?.abort();
    this.translating = undefined;
    this.setTranslation({ ...h, busy: false, error: undefined });
    this.remember(h);
  }
  stopTranslate() { this.translating?.abort(); }
  async translate() {
    const { source, target } = this.translation;
    const llm = this.translateLlm();
    if (!source.trim()) return;
    if (!llm) return this.say('请先配置 LLM');
    if (isPlaceholder(llm.apiKey)) return this.say(`请先填写 LLM「${llm.name}」的密钥`);
    this.translating?.abort();
    const abort = (this.translating = new AbortController());
    this.setTranslation({ output: '', error: undefined, busy: true });
    try {
      const r = await this.runTranslation(llm, target, source, abort.signal, (output) => { if (abort === this.translating) { this.translation.output = output; this.emitSoon(); } });
      if (abort !== this.translating) return;
      this.setTranslation({ output: r.text, busy: false, error: r.truncated ? '达到长度上限，译文可能不完整' : undefined });
      this.remember({ source, output: r.text, target });
    } catch (e) {
      if (abort === this.translating) this.setTranslation({ busy: false, error: abort.signal.aborted ? undefined : errText(e) });
    }
  }

  // ---- 启动与标签页跟随 ----
  async init() {
    const local = await chrome.storage.local.get(['config', 'prefs', 'translation', 'translations']);
    this.prefs = (local.prefs as Prefs | undefined) ?? {};
    this.translation = { ...this.translation, ...(local.translation as Translated | undefined) };
    this.history = (local.translations as Translated[] | undefined) ?? [];
    try { if (local.config) this.config = parseConfig(local.config as string); } catch (e) { this.say(`已保存的配置无法读取：${errText(e)}`); }
    this.ready = true;
    this.syncMcp();
    chrome.tabs.onActivated.addListener(() => void this.syncTab());
    chrome.tabs.onUpdated.addListener((id, info) => { if (id === this.tabId && (info.url || info.title || info.status === 'complete')) void this.syncTab(info.status === 'complete'); });
    chrome.windows.onFocusChanged.addListener(() => void this.syncTab());
    chrome.storage.onChanged.addListener((c, area) => { // 其他窗口的侧边栏修改了配置
      if (area === 'session') return this.syncWebSessions(c);
      if (area !== 'local') return;
      for (const s of this.sessions.values()) { // 其他窗口更新了疑点或进度
        const v = c[REVIEW_PREFIX + s.key]?.newValue as { by?: string; review?: Review } | undefined;
        if (v?.review && v.by !== this.writer) { s.review = v.review; this.emit(); }
      }
      if (c.translations) { this.history = (c.translations.newValue as Translated[] | undefined) ?? []; this.emit(); }
      if (!c.config?.newValue) return;
      try { this.config = parseConfig(c.config.newValue as string); this.syncMcp(); this.emit(); this.checkBridge(); } catch { /* 忽略 */ }
    });
    // 侧边栏打开时更新不会自动生效，由用户决定时机；不处理则在关闭侧边栏后生效
    chrome.runtime.onUpdateAvailable.addListener((d) => { this.update = d.version; this.emit(); });
    setInterval(() => void this.checkNewCommits(), 60_000);
    // 运行完安装脚本回到侧边栏时自动重新检测，不用手动点
    window.addEventListener('focus', () => { if (this.bridge === null && this.config.llms.some(isAcp)) this.checkBridge(); });
    await this.syncTab();
    this.emit();
    this.checkBridge();
  }

  /** 检测本机桥接程序；配置了本机代理时在启动、保存与切换 LLM 后自动调用。 */
  async checkBridge(): Promise<void> {
    if (!this.config.llms.some(isAcp)) { if (this.bridge !== undefined) { this.bridge = undefined; this.emit(); } return; }
    try { this.bridge = await bridgeHello(); } catch { this.bridge = null; }
    this.emit();
  }
  /** 下载一键安装脚本（自解压 .cmd），用户双击即可完成注册与适配器安装。 */
  async downloadBridgeInstaller(): Promise<void> {
    this.bridgeBusy = true; this.emit();
    try {
      const name = await downloadInstaller();
      this.say(`已下载「${name}」，请双击运行后点「重新检测」`);
    } catch (e) { this.say(`下载失败：${errText(e)}`); }
    finally { this.bridgeBusy = false; this.emit(); }
  }

  /** 仅由服务器统一安装的版本带有升级地址。 */
  async checkUpdate(): Promise<string> {
    const r = await chrome.runtime.requestUpdateCheck();
    if (r.status === 'update_available') { this.update = r.version ?? this.update; this.emit(); return '发现新版本，下载完成后会在顶部提示'; }
    // 连不上升级服务器时 Chrome 同样返回 no_update，不能断言已是最新
    return r.status === 'throttled' ? '检查过于频繁，请稍后再试' : '没有发现新版本';
  }

  private syncSeq = 0;
  private async syncTab(reconnect = false) {
    const seq = ++this.syncSeq;
    const tab = this.forcedTab ? await chrome.tabs.get(this.forcedTab) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    const mr = tab?.url ? parseMrUrl(tab.url) : null;
    const ref = mr && mr.origin === new URL(this.config.gitlab.baseUrl).origin ? mr : null;
    const site = ref ? '' : siteOf(tab?.url);
    const key = ref ? `${ref.origin}/${ref.project}!${ref.iid}` : `web:${site}`;
    let restored: Turn[] = [], review = emptyReview();
    if (!this.sessions.has(key)) {
      const k = SESSION_PREFIX + key;
      restored = ((await chrome.storage.session.get(k))[k] as { turns: Turn[] } | undefined)?.turns ?? [];
      if (ref) {
        const rk = REVIEW_PREFIX + key;
        review = { ...review, ...((await chrome.storage.local.get(rk))[rk] as { review?: Review } | undefined)?.review };
      }
    }
    if (seq !== this.syncSeq) return; // 等待期间又切换了标签页
    const sameTab = tab?.id === this.tabId;
    this.tabId = tab?.id ?? null;
    if (!sameTab || reconnect || !ref) { this.port?.disconnect(); this.port = null; if (!sameTab || !ref) { this.loc = null; this.pinned = null; } }
    const page = !ref && site ? { url: tab!.url!, title: tab!.title ?? '' } : null;
    const moved = page?.url !== this.page?.url || page?.title !== this.page?.title;
    // 页面跳转或刷新后，已替换的文字不复存在：若正在翻译则停止（只按地址、标签页判断）
    if ((page?.url !== this.page?.url || !sameTab) && this.pageTr) {
      const tr = this.pageTr;
      this.pageTr = null;
      if (tr.busy) this.pageTrAbort?.abort();
      this.emit();
    }
    this.page = page;
    if (key !== this.current?.key) {
      this.pinned = null; this.scopeMode = 'auto';
      let s = this.sessions.get(key);
      if (!s) {
        s = { key, ref, site, loading: false, canReturn: false, turns: restored, approvals: [], found: [], dismissed: [], refsReady: Promise.resolve(), review };
        this.sessions.set(key, s);
      }
      this.current = s;
      this.emit();
    } else if (moved) this.emit();
    if (!this.current?.ref) return;
    if (!this.port) void this.connect();
    if (!this.current.index && !this.current.loading && !this.current.error) void this.load(this.current);
  }
  /** 同一网站的对话可能同时开在两个窗口，以另一窗口刚保存的内容为准。 */
  private syncWebSessions(changes: Record<string, chrome.storage.StorageChange>) {
    for (const [k, c] of Object.entries(changes)) {
      const s = k.startsWith(SESSION_PREFIX) ? this.sessions.get(k.slice(SESSION_PREFIX.length)) : undefined;
      const v = c.newValue as { by?: string; turns: Turn[] } | undefined;
      if (s && !s.ref && !s.abort && v && v.by !== this.writer) { s.turns = v.turns; this.emit(); }
    }
  }

  private async connect() {
    const tabId = this.tabId!;
    try {
      await this.ensureContentScript(tabId);
      if (this.tabId !== tabId || this.port) return;
      const p = chrome.tabs.connect(tabId, { name: PORT });
      this.port = p;
      p.onMessage.addListener((e: PageEvent) => {
        if (p !== this.port || !this.current?.ref) return;
        if (e.type === 'loc') this.loc = e.loc;
        if (e.type === 'ask') { this.scopeMode = 'auto'; this.pinned = null; this.tab = 'chat'; this.focusTick++; }
        if (e.type === 'viewed') return this.pageViewed(e.hashes, e.on, e.initial);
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
    const ref = s.ref;
    if (!ref) return;
    s.loading = true; s.error = undefined; this.emit();
    try {
      s.index = await loadMr(this.api(ref).get, ref);
      s.newSha = undefined; s.material = undefined; s.warm = undefined;
    } catch (e) {
      s.error = e instanceof ApiError && [401, 403, 404].includes(e.status) ? '无法读取该 MR，请确认已登录 GitLab 且有权限' : `读取 MR 失败：${errText(e)}`;
    }
    s.loading = false; this.emit();
    if (!s.index || s.error) return;
    this.pendingViewed = this.pendingViewed.filter(([x, h, on, initial]) => (x === s ? (s === this.current && this.pageViewed(h, on, initial), false) : true));
    if (!s.refs) s.refsReady = this.initRefs(s, s.index);
    void this.prewarm(s);
  }
  private async checkNewCommits() {
    const s = this.current;
    if (document.hidden || !s?.ref || !s.index || s.loading || s.newSha) return;
    try {
      const sha = await loadHeadSha(this.api(s.ref).get, s.ref);
      if (s.index && sha && sha !== s.index.headSha) { s.newSha = sha; this.emit(); }
    } catch { /* 下次再试 */ }
  }

  // ---- MCP ----
  private mcpReady: Promise<unknown> = Promise.resolve();
  /** 地址或请求头变化时重新连接，仅工具权限变化时沿用现有连接。 */
  syncMcp(force = false) {
    const same = (a: McpConfig, b: McpConfig) => a.url === b.url && JSON.stringify(a.headers) === JSON.stringify(b.headers);
    const jobs: Promise<void>[] = [];
    this.mcp = this.config.mcpServers.filter((m) => m.enabled !== false).map((config) => {
      const old = this.mcp.find((s) => s.config.id === config.id && same(s.config, config));
      if (old && !(force && old.status === 'error')) { old.config = config; return old; }
      const s: McpServerState = { config, client: new McpClient(config), status: 'loading', tools: [] };
      const missing = Object.values(config.headers ?? {}).some(isPlaceholder);
      jobs.push((missing ? Promise.reject(new Error('缺少密钥')) : s.client.listTools())
        .then((tools) => { s.tools = tools; s.status = 'ok'; }, (e) => { s.status = 'error'; s.error = errText(e); }).then(() => this.emit()));
      return s;
    });
    if (jobs.length) this.mcpReady = Promise.all([this.mcpReady, ...jobs]).then(() => this.mcpConnected());
  }

  // ---- 参考资料 ----
  /** 只保存链接、标题和手动粘贴的文字；读取到的内容不落盘。 */
  private async initRefs(s: Session, ix: MrIndex) {
    const k = REFS_PREFIX + s.key;
    const saved = (await chrome.storage.local.get(k))[k] as { items: RefItem[]; dismissed?: string[] } | undefined;
    s.refs = (saved?.items ?? []).map((r) => ({ ...r, status: 'loading', content: '' }));
    s.dismissed = saved?.dismissed ?? [];
    this.emit();
    await this.mcpReady;
    this.suggest(s, ix);
    await Promise.all(s.refs.map((r) => this.fetchRef(s, refKey(r))));
  }
  private suggest(s: Session, ix: MrIndex) {
    const keys = issueKeys(ix);
    const base = (s.found = [...keys.map((x): RefItem => ({ kind: 'jira', id: x, title: x })), ...linksIn(ix.description)]);
    this.emit();
    void suggestPages(this.mcp, keys, AbortSignal.timeout(20_000)).then((p) => { if (s.found === base) { s.found = [...base, ...p]; this.emit(); } });
  }
  /** MCP 新连上或恢复后：重新查找推荐，并重读之前没读全的资料。 */
  private mcpConnected() {
    for (const s of this.sessions.values()) {
      if (!s.index || !s.refs) continue;
      this.suggest(s, s.index);
      const retry = s.refs.filter((r) => !r.text && (r.status === 'error' || r.status === 'partial')).map(refKey);
      if (retry.length) this.refsChanged(s, retry);
    }
  }
  suggestions(s: Session): RefItem[] {
    const skip = new Set([...s.dismissed, ...(s.refs ?? []).map(refKey)]);
    return s.found.filter((r) => { const k = refKey(r); return !skip.has(k) && !!skip.add(k); }).slice(0, 8);
  }
  private async fetchRef(s: Session, key: string) {
    const r = s.refs?.find((x) => refKey(x) === key);
    if (!r) return;
    const { status, content, note, ...item } = r;
    const next = await readRef(this.mcp, item, AbortSignal.timeout(60_000));
    // 读取期间可能已被移除或替换
    s.refs = s.refs!.map((x) => (x === r ? next : x));
    this.emit();
  }
  private refsChanged(s: Session, keys: string[]) {
    this.emit();
    void this.saveRefs(s); // 先保存，读取到标题后再更新一次
    const jobs = this.mcpReady.then(() => Promise.all(keys.map((k) => this.fetchRef(s, k)))).then(() => this.saveRefs(s));
    s.refsReady = Promise.all([s.refsReady, jobs]);
    this.prewarmSoon();
  }
  addRefs(s: Session, items: RefItem[]) {
    const cur = s.refs ?? [], fresh = items.map((r): RefState => ({ ...r, status: 'loading', content: '' }));
    const byKey = new Map(fresh.map((r) => [refKey(r), r]));
    // 已存在的资料仅在补充粘贴内容时替换
    const update = cur.filter((r) => byKey.get(refKey(r))?.text).map(refKey);
    const added = [...byKey.values()].filter((r) => !cur.some((x) => refKey(x) === refKey(r)));
    s.refs = [...cur.map((r) => (update.includes(refKey(r)) ? byKey.get(refKey(r))! : r)), ...added];
    this.refsChanged(s, [...update, ...added.map(refKey)]);
  }
  removeRef(s: Session, key: string) { s.refs = s.refs?.filter((r) => refKey(r) !== key); this.refsChanged(s, []); }
  /** 重新从 MCP 读取，放弃手动粘贴的内容。 */
  reloadRef(s: Session, key: string) {
    s.refs = s.refs?.map((r) => { if (refKey(r) !== key) return r; const { text, note, ...x } = r; return { ...x, status: 'loading', content: '' }; });
    if (this.mcp.some((m) => m.status === 'error')) this.syncMcp(true);
    this.refsChanged(s, [key]);
  }
  dismissRef(s: Session, key: string) { s.dismissed = [...s.dismissed, key]; void this.saveRefs(s); this.emit(); }
  private async saveRefs(s: Session) {
    const k = REFS_PREFIX + s.key;
    const items = (s.refs ?? []).map(({ kind, id, title, url, text }): RefItem => ({ kind, id, title, ...(url && { url }), ...(text && { text }) }));
    if (!items.length && !s.dismissed.length) return chrome.storage.local.remove(k);
    try { await chrome.storage.local.set({ [k]: { at: Date.now(), items, dismissed: s.dismissed } }); } catch { return this.say('参考资料未能保存到本机，本次仍可使用'); }
    // 只保留最近 200 个 MR 的记录
    const all = (await chrome.storage.local.get(null)) as Record<string, { at: number }>;
    const old = Object.keys(all).filter((x) => x.startsWith(REFS_PREFIX)).sort((a, b) => all[b]!.at - all[a]!.at).slice(200);
    if (old.length) await chrome.storage.local.remove(old);
  }

  // ---- 疑点与审阅进度 ----
  setTab(t: Tab) { this.tab = t; this.emit(); }
  private setReview(s: Session, r: Review) {
    s.review = r;
    this.emit();
    void this.saveReview(s);
  }
  private async saveReview(s: Session) {
    await chrome.storage.local.set({ [REVIEW_PREFIX + s.key]: { at: Date.now(), by: this.writer, review: s.review } }).catch(() => this.say('审阅记录未能保存到本机'));
    const all = (await chrome.storage.local.get(null)) as Record<string, { at: number }>;
    const old = Object.keys(all).filter((x) => x.startsWith(REVIEW_PREFIX)).sort((a, b) => all[b]!.at - all[a]!.at).slice(200);
    if (old.length) await chrome.storage.local.remove(old);
  }
  markFinding(s: Session, id: string, status: FindingStatus) { this.setReview(s, { ...s.review, findings: s.review.findings.map((f) => (f.id === id ? { ...f, status } : f)) }); }
  /** 只清疑点，审阅进度和对话保留。 */
  clearFindings(s: Session) { this.setReview(s, { ...s.review, findings: [] }); }
  findIssues() { this.ask(ISSUES_PROMPT, { scope: 'mr', noJump: true, title: '检查整个 MR' }); }
  /** 仅统计本机记录，不上传。 */
  async stats(): Promise<Record<FindingStatus, number>> {
    const n: Record<FindingStatus, number> = { open: 0, confirmed: 0, false: 0, todo: 0 };
    for (const [k, v] of Object.entries(await chrome.storage.local.get(null))) if (k.startsWith(REVIEW_PREFIX)) (v as { review: Review }).review.findings.forEach((f) => { n[f.status]++; });
    return n;
  }
  setViewed(s: Session, files: IndexedFile[], on: boolean) {
    this.setReview(s, setViewed(s.index!, s.review, files, on));
    if (this.tabId != null) void this.send(this.tabId, { type: 'setViewed', hashes: files.map((f) => f.hash), on }).catch(() => {});
  }
  /** initial：页面上已有的勾选。页面可能仍停留在旧版本，因此不能据此认定改动过的文件已重新看过。 */
  private pageViewed(hashes: string[], on: boolean, initial = false) {
    const s = this.current;
    if (!s) return;
    if (!s.index) { // 索引未完成时先记下，完成后再合并
      this.pendingViewed.push([s, hashes, on, initial]);
      return;
    }
    const files = hashes.map((h) => s.index!.byHash.get(h)).filter((f): f is IndexedFile => {
      const v = f && viewState(s.index!, s.review, f);
      return !!v && (initial ? v === 'none' : (v === 'viewed') !== on);
    });
    if (files.length) this.setReview(s, setViewed(s.index, s.review, files, on));
  }
  private pendingViewed: [Session, string[], boolean, boolean][] = [];
  openFile(f: IndexedFile) {
    const line = f.lines.find((l) => l.type !== 'ctx') ?? f.lines[0];
    const no = line?.type === 'del' ? line.oldNo : line?.newNo;
    if (line && no != null) void this.goto({ path: f.path, from: no, to: no, old: line.type === 'del', file: f, line });
  }
  nextFile(s: Session) {
    const f = nextUnviewed(s.index!, s.review, this.loc?.hash);
    if (!f) return this.say('所有文件都看完了');
    if (f.lines.length) this.openFile(f); else this.say(`${f.path} 没有可用 diff，请在页面上查看`);
  }
  /** 由用户在编辑框中确认后调用。 */
  async publish(s: Session, kind: 'draft' | 'comment', text: string, at?: Citation, finding?: Finding) {
    const ix = s.index, tabId = this.tabId;
    if (!ix || !s.ref || tabId == null || s !== this.current) throw new Error('请先回到该 MR 的页面');
    if (s.newSha) throw new Error('MR 有新提交，请先更新');
    const position = at ? notePosition(ix, at) : null;
    if (at && !position) throw new Error('无法确定评论位置，可取消勾选后作为整体评论发布');
    const body = escapeQuickActions(text.trim());
    await this.ensureContentScript(tabId);
    let r: PostResult;
    try {
      r = await this.send<PostResult>(tabId, { type: 'post', path: `${mrPath(s.ref)}/${kind === 'draft' ? 'draft_notes' : 'discussions'}`, body: { [kind === 'draft' ? 'note' : 'body']: body, ...(position && { position }) } });
    } catch { throw new Error('没有收到 GitLab 的响应，评论可能已经发出，请刷新页面确认后再重试'); }
    if (r.status < 200 || r.status >= 300) {
      throw new Error(r.status === 401 || r.status === 403 ? '没有评论权限，或登录已过期' : `GitLab 未接受评论${r.status ? `（HTTP ${r.status}）` : ''}：${r.error ?? '未知原因'}`);
    }
    if (finding) this.setReview(s, { ...s.review, findings: s.review.findings.map((f) => (f.id === finding.id ? { ...f, status: f.status === 'open' ? 'confirmed' : f.status, published: { kind, at: Date.now() } } : f)) });
    this.say(kind === 'draft' ? '已存为待提交评论，刷新页面后可见；在 GitLab 提交审阅后其他人才能看到' : '评论已发布，刷新页面后可见');
  }

  /** 把回答改写成简短评论；只在用户点「写评论」时调用。 */
  async draftComment(t: Turn, answer: string, at: Citation | undefined, signal: AbortSignal, onText: (s: string) => void): Promise<string> {
    const llm = this.llm;
    if (!llm) throw new Error('请先配置 LLM');
    if (isPlaceholder(llm.apiKey)) throw new Error(`请先填写 LLM「${llm.name}」的密钥`);
    const messages = commentMessages(t.title ?? t.question, answer, this.config.prompts.language, at?.line ? { path: at.path, line: at.from, text: at.line.text } : undefined);
    let out = '';
    const r = await streamChat(llm, { messages, maxTokens: Math.min(llm.maxOutputTokens, 8000), signal, onDelta: (d) => { if (d.content) { out += d.content; onText(out); } } });
    return r.content.trim();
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
    await this.mcpReady; // 工具定义和参考资料也属于缓存前缀，需先就绪
    await s.refsReady;
    if (!this.config.ui.prewarm || !llm || !m || isAcp(llm) || isPlaceholder(llm.apiKey) || s.abort) return;
    const tools = [...TOOLS, FINDING_TOOL, ...bindTools(this.mcp).defs];
    const refs = refMessages(s.refs ?? []);
    const messages = refs.length ? [...m.messages, refs[0]!] : m.messages.slice(0, 2);
    const id = llm.id + s.material!.key + (refs[0]?.content ?? '') + tools.map((t) => t.function.name).join();
    if (s.warm === id) return;
    s.warm = id;
    await streamChat(llm, { messages, tools, maxTokens: 1, signal: AbortSignal.timeout(180_000) }).catch(() => {});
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
  autoSkills() { return autoSkills(this.config.skills, this.scopeInfo()?.paths ?? []); }

  /** 「带上本页」按网站记住。打开时需在用户点击事件中直接调用，否则 Chrome 不会弹出授权。 */
  get pageOn() { return !!this.page && !!this.prefs.pageSites?.includes(siteOf(this.page.url)); }
  async togglePage() {
    const page = this.page;
    if (!page) return;
    const site = siteOf(page.url), others = (this.prefs.pageSites ?? []).filter((x) => x !== site);
    if (this.pageOn) return this.setPrefs({ pageSites: others });
    if (!(await chrome.permissions.request({ origins: [siteOrigin(page.url)] }))) return this.say('未授权读取该网站');
    this.setPrefs({ pageSites: [...others, site] });
  }
  /** 翻译模型：翻译页单独选的优先，否则跟随对话模型。 */
  private translateLlm(): LlmConfig | undefined { return this.config.llms.find((l) => l.id === this.prefs.translateLlm) ?? this.llm; }
  /** 跑一段翻译提示词；返回完整译文与是否被长度截断。 */
  private async runTranslation(llm: LlmConfig, target: Target, text: string, signal: AbortSignal, onDelta: (t: string) => void): Promise<{ text: string; truncated: boolean }> {
    if (isPlaceholder(llm.apiKey)) throw new Error(`请先填写 LLM「${llm.name}」的密钥`);
    const messages = translateMessages(this.config.prompts.translate, text, target);
    const maxTokens = Math.min(llm.maxOutputTokens, llm.contextWindow - totalTokens(messages) - 4096);
    if (maxTokens < 256) throw new Error('原文过长，超出模型上下文上限');
    let out = '';
    const r = await streamChat(llm, { messages, maxTokens, signal, onDelta: (d) => { if (d.content) { out += d.content; onDelta(out); } } });
    if (!r.content) throw new Error('LLM 没有返回内容，请重试');
    return { text: r.content, truncated: r.finish === 'length' };
  }
  /** 当前网页是否正在翻译。 */
  get pageTrHere(): PageTranslation | null { return this.pageTr && this.page && this.pageTr.tabId === this.tabId && this.pageTr.url === this.page.url ? this.pageTr : null; }
  /**
   * 把当前网页文字原地翻译为英/中文。翻译中再点则停止并还原；已翻译过再点会先还原原文，
   * 再把此刻页面上的内容（如 SPA 切换后的新题目）重新收集并翻译。
   */
  async translatePage(lang: 'zh' | 'en') {
    const s = this.current, page = this.page, tabId = this.tabId;
    if (!s || s.ref || !page || tabId == null) return;
    const here = this.pageTrHere;
    if (here?.busy) { this.pageTrAbort?.abort(); this.pageTr = null; this.emit(); return; }
    const llm = this.translateLlm();
    if (!llm) return this.say('请先配置 LLM');
    if (isPlaceholder(llm.apiKey)) return this.say(`请先填写 LLM「${llm.name}」的密钥`);
    if (!(await chrome.permissions.contains({ origins: [siteOrigin(page.url)] }))) return this.say('没有读取该网站的权限，请先勾选「带上本页」');
    this.pageTrAbort?.abort();
    const url = page.url, abort = (this.pageTrAbort = new AbortController());
    // 记录翻译进度与完成态（完成后保留，供「还原」使用）
    const set = (p: Partial<PageTranslation>) => {
      if (abort !== this.pageTrAbort) return;
      const base: PageTranslation = this.pageTrHere ?? { busy: true, done: 0, total: 0, lang };
      this.pageTr = { ...base, tabId, url, lang, ...p };
      this.emit();
    };
    set({ busy: true, done: 0, total: 0, lang, applied: false });
    try {
      const got = await chrome.scripting.executeScript({ target: { tabId }, func: pageCollectTexts });
      const texts = (got[0]?.result as { texts?: string[] } | undefined)?.texts ?? [];
      if (!texts.length) throw new Error('没有读到可翻译的文字');
      const chunks = chunkTexts(texts);
      if (abort !== this.pageTrAbort) return;
      set({ total: chunks.length });
      for (let n = 0; n < chunks.length; n++) {
        const [a, b] = chunks[n]!;
        const msgs = pageTranslateMessages(lang, texts.slice(a, b));
        const maxTokens = Math.min(llm.maxOutputTokens, llm.contextWindow - totalTokens(msgs) - 4096);
        if (maxTokens < 256) throw new Error('页面文字过长，超出模型上下文上限');
        const r = await streamChat(llm, { messages: msgs, maxTokens, signal: abort.signal });
        abort.signal.throwIfAborted();
        if (!r.content) throw new Error('LLM 没有返回内容，请重试');
        const vals = parseTranslations(r.content, b - a);
        const applied = await chrome.scripting.executeScript({ target: { tabId }, func: pageApplyTexts, args: [a, vals] });
        if (!(applied[0]?.result as { ok?: boolean } | undefined)?.ok) throw new Error('页面已切换或刷新，请重试');
        set({ done: n + 1 });
      }
      // 完成：保留状态，使「还原」可用；再次点「译英」「译中」会先还原再翻译页面新内容
      if (abort === this.pageTrAbort) set({ busy: false, applied: true });
    } catch (e) {
      if (abort !== this.pageTrAbort) return;
      this.pageTr = null; this.emit();
      if (!abort.signal.aborted) this.say(errText(e));
      try { await chrome.scripting.executeScript({ target: { tabId }, func: pageRestoreTexts }); } catch { /* 页面已关闭或跳转 */ }
    } finally { if (abort === this.pageTrAbort) this.pageTrAbort = undefined; }
  }
  /** 直接还原网页原文：不请求模型，只把已写入的译文按记录的原文写回。翻译中也调用它来停止。 */
  async restorePage() {
    const tabId = this.tabId;
    if (!this.pageTrHere && !this.pageTrAbort) return;
    this.pageTrAbort?.abort();
    this.pageTr = null;
    this.emit();
    if (tabId == null) return;
    try { await chrome.scripting.executeScript({ target: { tabId }, func: pageRestoreTexts }); } catch { /* 页面已关闭或跳转 */ }
  }
  /** 答题：把当前页面（题目）交给模型作答，始终带上页面内容，不依赖「带上本页」开关。 */
  answerPage() {
    this.ask(PAGE_ANSWER_PROMPT, { title: '答题', wantPage: true });
  }
  private askWeb(s: Session, question: string, o: AskOptions) {
    if (!this.llm) return this.say('请先配置 LLM');
    const skills = o.skills ?? [];
    void this.run(s, { question, scopeLabel: '', scopeText: skills.length ? `请同时遵循以下团队规范：\n${skillText(skills)}` : '', skills: skills.map((x) => x.name), files: [], title: o.title, images: o.images, wantPage: o.wantPage ?? this.pageOn });
  }

  ask(question: string, o: AskOptions = {}) {
    const s = this.current;
    if (!s || s.abort || !question.trim()) return;
    if (!s.ref) return this.askWeb(s, question.trim(), o);
    if (!s.index) return;
    if (!this.llm) return this.say('请先配置 LLM');
    const full = this.material(s)?.full ?? false, files = o.files ?? [];
    const info = o.scope ? buildScope(s.index, o.scope, this.effectiveLoc(), full) : this.scopeInfo()!;
    const picked = o.skills ?? [], first = this.config.ui.reviewFirst;
    const auto = autoSkills(this.config.skills, [...info.paths, ...files.map((f) => f.path)]).filter((x) => !picked.some((p) => p.id === x.id));
    const skills = [...picked, ...auto];
    const text = [info.text, attachText(files, full), skills.length && `请同时遵循以下团队规范：\n${skillText(skills)}`,
      findingsText(s.review.findings.filter((f) => !isHidden(s.index!, s.review, f, first))), first && info.scope === 'mr' && REVIEW_FIRST_NOTE].filter(Boolean).join('\n\n');
    void this.run(s, { question: question.trim(), scopeLabel: info.label, scopeText: text, skills: skills.map((x) => x.name), files: files.map((f) => f.path), noJump: o.noJump, title: o.title, fromMr: info.scope === 'mr', images: o.images });
  }
  guide() { this.ask(guidePrompt(!!this.current?.refs?.length, this.config.ui.reviewFirst), { scope: 'mr', noJump: true, title: '生成导读' }); }
  retry(turn: Turn) {
    const s = this.current;
    if (!s || s.abort) return;
    s.turns = s.turns.filter((t) => t !== turn);
    void this.run(s, turn);
  }
  stop() { this.current?.abort?.abort(); }
  clear() { const s = this.current; if (!s) return; s.abort?.abort(); s.turns = []; this.persist(s); this.emit(); }

  private async run(s: Session, q: Pick<Turn, 'question' | 'scopeLabel' | 'scopeText' | 'skills' | 'files' | 'noJump' | 'title' | 'fromMr' | 'images' | 'wantPage' | 'page'>) {
    const { question, scopeLabel, scopeText, noJump } = q;
    const web = !s.ref, llm = this.llm, ix = s.index, material = this.material(s);
    if (!llm || (!web && !material)) return this.say('请先配置 LLM');
    const headSha = ix?.headSha ?? '';
    if (isPlaceholder(llm.apiKey)) return this.say(`请先填写 LLM「${llm.name}」的密钥`);
    const abort = (s.abort = new AbortController());
    const started = Date.now(), tabId = this.tabId;
    const turn: Turn = { id: crypto.randomUUID(), question, scopeLabel, scopeText, headSha, answer: '', reasoning: '', tools: [], status: 'running', model: llm.name, messages: [], skills: q.skills ?? [], files: q.files ?? [], noJump, title: q.title, fromMr: q.fromMr, wantPage: q.wantPage, page: q.page };
    const images = q.images ?? [];
    if (images.length) {
      turn.images = images;
      if (!llm.multimodal) { turn.imagesSkipped = true; turn.notice = `当前模型不支持图片，已忽略 ${images.length} 张图片`; }
    }
    const ask = () => (turn.scopeText ? `${turn.scopeText}\n\n问题：${question}` : `问题：${question}`);
    // 旧版本代码上的对话不再作为依据，避免行号混淆
    const earlier = s.turns.filter((t) => t.headSha === headSha && t.messages.length);
    s.turns = [...s.turns, turn];
    this.emit();

    // 回答完成后再跳：查找过程中的中间文字也可能带引用，过早跳转会跳错
    const autoJump = () => {
      // 只有针对整个 MR 的提问才自动跳转：针对某段代码提问时，用户正看着它，不应把页面带走
      if (!ix || !this.config.ui.autoJump || noJump || !q.fromMr || this.config.ui.reviewFirst || s !== this.current || tabId !== this.tabId) return;
      const c = extractCitations(ix, turn.answer).list.find((x) => x.line);
      if (c) void this.goto(c, started);
    };
    const api = s.ref && this.api(s.ref);
    /** 会修改数据等需确认的调用，停在这里等用户决定；停止回答视为拒绝。 */
    const approve = (id: string, server: string, tool: string, args: object) => new Promise<boolean>((resolve) => {
      const decide = (ok: boolean) => { s.approvals = s.approvals.filter((a) => a.id !== id); abort.signal.removeEventListener('abort', deny); resolve(ok); this.emit(); };
      const deny = () => decide(false);
      if (abort.signal.aborted) return resolve(false);
      abort.signal.addEventListener('abort', deny);
      s.approvals = [...s.approvals, { id, server, tool, args: JSON.stringify(args, null, 2), decide }];
      this.emit();
    });
    try {
      await Promise.race([Promise.all([this.mcpReady, s.refsReady]), new Promise((r) => setTimeout(r, 8000))]);
      abort.signal.throwIfAborted();
      if (q.wantPage && !turn.page) {
        await this.attachPage(s, turn, tabId, Math.min(PAGE_MAX, Math.floor(llm.contextWindow / 2)));
        abort.signal.throwIfAborted();
        this.emit();
      }
      const mcp = bindTools(this.mcp);
      const down = this.mcp.filter((m) => m.status !== 'ok').map((m) => m.config.id);
      if (down.length) turn.notice = [turn.notice, `MCP 未连接，本次未使用：${down.join('、')}`].filter(Boolean).join('；');
      const language = this.config.prompts.language;
      const prefix: ChatMessage[] = material ? [...material.messages, ...refMessages(s.refs ?? [])] : [{ role: 'system', content: webSystem(language, this.config.prompts.chat) }];
      const mcpNames = new Map<string, string>();
      for (const t of mcp.defs) { const b = mcp.map.get(t.function.name); if (b) mcpNames.set(t.function.name, `${b.server.config.id} · ${b.tool.name}`); }
      const tools = [...(web ? [] : [...TOOLS, FINDING_TOOL]), ...mcp.defs];
      // 本机代理把资料与历史压成一条提问，需要说明工具结果来自哪里
      const acpNames = new Set(tools.map((t) => t.function.name));
      if (isAcp(llm)) prefix.push({ role: 'system', content: acpToolNote(!!material, acpNames, mcpNames) });
      // 工具定义同样占用上下文，先从总量中扣除
      const budget = { ...llm, contextWindow: llm.contextWindow - estimateTokens(JSON.stringify(tools)) };
      // 图片和网页正文只在提问记录中保存一份，发送时再附到该轮提问上
      const build = (list: Turn[]) => {
        const attach = pageAttacher();
        const past = list.map((t) => {
          const [first, ...rest] = t.messages;
          if (first?.role !== 'user' || typeof first.content !== 'string') return t.messages;
          const pics = llm.multimodal && !t.imagesSkipped ? t.images ?? [] : [];
          return [{ role: 'user' as const, content: userContent(attach(first.content, t.page), pics) }, ...rest];
        });
        return { past, asked: userContent(attach(ask(), turn.page), llm.multimodal ? images : []) };
      };
      // 丢弃较早的轮次后重新组装，避免「见上文」指向已丢弃的内容
      let dropped = 0, built = build(earlier), history: ChatMessage[];
      for (;;) {
        const fit = fitHistory(prefix, built.past, [{ role: 'user', content: built.asked }], budget);
        history = fit.history;
        if (!fit.dropped) break;
        dropped += fit.dropped;
        built = build(earlier.slice(dropped));
      }
      if (dropped) turn.notice = [turn.notice, `对话较长，最早的 ${dropped} 轮未带入本次提问`].filter(Boolean).join('；');
      const sawPage = [...earlier.slice(dropped), turn].some((t) => t.page);
      const r = await runAgent({
        llm: budget, prefix, history, question: built.asked, maxRounds: this.config.ui.maxRounds, tools, signal: abort.signal,
        exec: async (name, args, id) => {
          if (ix && name === FINDING_TOOL.function.name) {
            const x = recordFindings(ix, s.review, args, !!q.fromMr, () => crypto.randomUUID());
            if (x.added) this.setReview(s, x.review);
            return x.message;
          }
          const b = mcp.map.get(name);
          if (!b) return ix && api ? runTool(ix, api.readFile, name, args) : `错误：未知工具 ${name}`;
          // 对话里有网页内容时，只有明确的查询类工具能免确认，避免网页中的文字诱导改动数据
          if ((b.mode !== 'auto' || (sawPage && toolKind(b.tool) !== 'query')) && !(await approve(id, b.server.config.id, b.tool.name, args))) return '错误：用户拒绝了这次调用，不要重试，请基于已有信息继续。';
          return b.server.client.callTool(b.tool.name, args, abort.signal);
        },
        on: {
          onRound: () => { if (turn.answer) { turn.reasoning += `\n${turn.answer}\n`; turn.answer = ''; } },
          onDelta: (d) => { if (d.content) { turn.answer += d.content; } if (d.reasoning) turn.reasoning += d.reasoning; this.emitSoon(); },
          onTool: (id, name, args, state) => {
            const cur = turn.tools.find((t) => t.id === id);
            const b = mcp.map.get(name);
            const detail = b ? Object.entries(args).filter(([, v]) => v != null).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ').slice(0, 200) : String(args.query ?? args.path ?? '');
            if (cur) cur.state = state; else turn.tools.push({ id, name, state, detail, ...(b && { label: `${b.server.config.id} · ${b.tool.name}` }) });
            this.emitSoon();
          },
          onUsage: (u) => { turn.usage = { prompt: u.prompt, cached: u.cached, completion: (turn.usage?.completion ?? 0) + u.completion }; },
        },
      });
      turn.messages = [{ role: 'user', content: ask() }, ...r.messages.slice(1)];
      turn.status = 'done';
      if (r.limited) turn.notice = [turn.notice, '查找次数已到上限，以下回答只依据已查到的内容'].filter(Boolean).join('；');
      if (r.truncated) turn.notice = '回答达到长度上限，可能不完整';
      autoJump();
    } catch (e) {
      turn.status = abort.signal.aborted ? 'stopped' : 'error';
      if (turn.status === 'error') turn.error = errText(e);
      if (turn.answer) turn.messages = [{ role: 'user', content: ask() }, { role: 'assistant', content: turn.answer }];
      turn.tools.forEach((t) => { if (t.state === 'running') t.state = 'error'; });
    }
    if (s.abort === abort) s.abort = undefined;
    this.persist(s);
    this.emit();
  }
  /** 读取当前页面；只在用户提问时调用。 */
  private async attachPage(s: Session, turn: Turn, tabId: number | null, max: number) {
    const tab = tabId == null ? undefined : await chrome.tabs.get(tabId);
    if (!tab?.url || siteOf(tab.url) !== s.site) throw new Error('页面已切换，请回到原页面后重试');
    if (!(await chrome.permissions.contains({ origins: [siteOrigin(tab.url)] }))) throw new Error('没有读取该网站的权限，请关闭「带上本页」后重新打开');
    let page: PageSnapshot | undefined;
    try { page = (await chrome.scripting.executeScript({ target: { tabId: tab.id! }, func: readPage, args: [max], injectImmediately: true }))[0]?.result; } catch { /* 下面统一提示 */ }
    if (!page || (!page.text && !page.selection)) throw new Error('读不到本页的文字（浏览器内置页面、应用商店、PDF 和画布类页面暂不支持）。关闭「带上本页」后可以正常聊天');
    turn.page = page;
    turn.scopeText = [pageHeader(page), turn.scopeText].filter(Boolean).join('\n\n');
    turn.scopeLabel = `${page.selection ? '选中文字 · ' : ''}${page.title || s.site}`;
  }
  /** 每个 MR 单独存一项，多个窗口的侧边栏互不覆盖。storage.session 只在内存中，关闭浏览器即清除。 */
  private persist(s: Session) {
    const key = SESSION_PREFIX + s.key;
    const value = { at: Date.now(), by: this.writer, turns: s.turns.filter((t) => t.status !== 'running') };
    let stripped = 0;
    const write = async (): Promise<void> => {
      try { await chrome.storage.session.set({ [key]: value }); } catch { // 超出配额：丢弃最久未用的会话后重试
        const all = (await chrome.storage.session.get(null)) as Record<string, { at: number }>;
        const old = Object.keys(all).filter((k) => k.startsWith(SESSION_PREFIX) && k !== key).sort((a, b) => all[a]!.at - all[b]!.at)[0];
        if (old) await chrome.storage.session.remove(old);
        else { // 只剩本会话仍超额：从最早的提问开始不再保存图片和网页正文
          const i = value.turns.findIndex((t, n) => n >= stripped && (t.images?.length || t.page?.text));
          if (i < 0) return;
          value.turns = value.turns.map((t, n) => (n === i ? { ...t, images: undefined, page: t.page && { ...t.page, text: '' } } : t));
          stripped = i + 1;
        }
        return write();
      }
    };
    void write();
  }

  // ---- 跳转 ----
  async goto(c: Citation, idleSince?: number) {
    const s = this.current, tabId = this.tabId;
    if (!s?.ref || !c.file || !c.line || tabId == null) return;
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
    this.syncMcp(true);
    await chrome.storage.local.set({ config: JSON.stringify(c) });
    if (gitlabChanged) await this.syncTab();
    this.emit();
    this.checkBridge();
    if (this.current?.index) void this.prewarm(this.current);
  }
  private warmTimer: ReturnType<typeof setTimeout> | undefined;
  /** 只改启用项或开关，不涉及新地址，无需授权。 */
  async patch(p: Partial<Config>) {
    this.config = normalizeConfig({ ...this.config, ...p });
    this.syncMcp();
    this.emit();
    await chrome.storage.local.set({ config: JSON.stringify(this.config) });
    this.emit();
    this.prewarmSoon();
  }
  /** 连续调整多项时，只在停下后预热一次。 */
  private prewarmSoon() {
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => { if (this.current?.index) void this.prewarm(this.current); }, 3000);
  }
  contextUse(s: Session): number {
    const last = [...s.turns].reverse().find((t) => t.usage && t.model === this.llm?.name);
    return last?.usage?.prompt ?? totalTokens(this.material(s)?.messages ?? []);
  }
}
export const store = new Store();
