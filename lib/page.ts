/**
 * GitLab 页面适配层：所有依赖页面结构的选择器只出现在这里。
 * 支持两种 diff 渲染：
 *  - rapid：<diff-file id=hash>，行内有 [data-position=old|new] [data-line-number=N]（依据 GitLab 19.5 源码）
 *  - legacy：.diff-file#hash，行 id 为 <hash>_<old>_<new>
 */
export interface JumpTarget {
  hash: string; path: string; oldPath: string;
  type: 'add' | 'del' | 'ctx'; oldNo: number; newNo: number;
  /** 期望的行内容，仅用于核对 */
  text: string;
}
export interface JumpResult { ok: boolean; steps: string[]; ms: number; textOk?: boolean; canReturn?: boolean; skipped?: boolean; reason?: string }

/** 用户当前位置：视野中央的行，以及 diff 内的选区。 */
export interface Loc {
  hash: string; side: 'old' | 'new'; no: number | null;
  selection?: { hash: string; from: number; to: number; text: string };
}

const FILE = 'diff-file, .diff-file';
// checkVisibility 能识别收起的 <details>：其内部元素仍有坐标，getClientRects 会误判为可见
const visible = (e: Element | null | undefined): e is HTMLElement => !!e && e.checkVisibility() && e.getClientRects().length > 0;
const isRapid = (file: Element) => file.localName === 'diff-file';

async function waitFor<T>(fn: () => T | null | undefined | false, ms: number): Promise<T | null> {
  const end = performance.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() > end) return null;
    await new Promise((r) => setTimeout(r, 60));
  }
}

const anyFile = () => [...document.querySelectorAll(FILE)].find(visible);
function findFile(t: JumpTarget): HTMLElement | null {
  const el = document.getElementById(t.hash);
  return visible(el) && el.matches(FILE) ? el : null;
}
function findRow(t: JumpTarget): HTMLElement | null {
  const file = findFile(t);
  if (!file) return null;
  if (!isRapid(file)) {
    const el = document.getElementById(`${t.hash}_${t.oldNo}_${t.newNo}`);
    return visible(el) ? el : null;
  }
  // 并排视图的行 id 以左侧为准，新增行可能查不到，故按行号单元格查找
  const [side, no] = t.type === 'del' ? ['old', t.oldNo] : ['new', t.newNo];
  const row = file.querySelector(`[data-position="${side}"] [data-line-number="${no}"]`)?.closest<HTMLElement>('tr');
  return visible(row) ? row : null;
}
/** 展开被折叠的文件，返回执行的动作。 */
function expand(file: HTMLElement): string | null {
  if (isRapid(file)) {
    const show = file.querySelector<HTMLElement>('[data-click="showChanges"]');
    const body = file.querySelector<HTMLDetailsElement>('details[data-file-body]');
    let did: string | null = null;
    if (body && !body.open) { body.open = true; did = '展开文件'; } // 例如已勾选 Viewed 的文件
    if (show) { show.click(); did = '加载折叠的改动'; }
    return did;
  }
  const btn = file.querySelector<HTMLElement>('[data-testid="expand-button"], .click-to-expand, .js-click-to-expand');
  if (!visible(btn)) return null;
  btn.click();
  return '展开文件';
}

/** 当前文件：视野内可见高度最大的文件。 */
function currentFile(): HTMLElement | null {
  let best: HTMLElement | null = null, h = 0;
  for (const e of document.querySelectorAll<HTMLElement>(FILE)) {
    const r = e.getBoundingClientRect();
    if (r.top > innerHeight) { if (best) break; continue; }
    const v = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    if (v > h) { h = v; best = e; }
  }
  return best;
}
const ROW = 'tr[data-hunk-lines], [id]';
function rowOf(el: Element | null): HTMLElement | null {
  for (let e = el?.closest<HTMLElement>(ROW) ?? null; e; e = e.parentElement?.closest<HTMLElement>(ROW) ?? null) {
    if (e.matches('tr[data-hunk-lines]') || /^[0-9a-f]{40}_\d+_\d+$/.test(e.id)) return e;
  }
  return null;
}
function lineOf(row: HTMLElement): { side: 'old' | 'new'; no: number } | null {
  const get = (s: string) => Number(row.querySelector<HTMLElement>(`[data-position="${s}"] [data-line-number]`)?.dataset.lineNumber) || 0;
  const n = get('new'), o = get('old');
  if (n) return { side: 'new', no: n };
  if (o) return { side: 'old', no: o };
  const m = row.id.match(/_(\d+)$/); // 旧版页面只取新侧行号
  return m ? { side: 'new', no: +m[1]! } : null;
}
function rowAtCenter(file: HTMLElement): HTMLElement | null {
  const r = file.getBoundingClientRect();
  const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight), x = r.left + Math.min(r.width / 2, 300);
  for (const k of [0.5, 0.4, 0.6, 0.25, 0.75, 0.9]) {
    const row = rowOf(document.elementFromPoint(x, top + (bottom - top) * k));
    if (row && file.contains(row)) return row;
  }
  return null;
}
function readSelection(): Loc['selection'] {
  const s = getSelection();
  if (!s || s.isCollapsed || !s.rangeCount) return;
  const range = s.getRangeAt(0);
  const el = (n: Node) => (n instanceof Element ? n : n.parentElement);
  const file = el(range.startContainer)?.closest<HTMLElement>(FILE);
  if (!file || !file.contains(range.endContainer)) return;
  let rows = [...file.querySelectorAll<HTMLElement>('tr[data-hunk-lines]')].filter((r) => range.intersectsNode(r));
  if (!rows.length) rows = [...new Set([rowOf(el(range.startContainer)), rowOf(el(range.endContainer))])].filter((r): r is HTMLElement => !!r);
  const nos = rows.map(lineOf).filter((x): x is { side: 'old' | 'new'; no: number } => !!x);
  const text = s.toString().slice(0, 20_000);
  if (!nos.length || !text.trim()) return;
  const main = nos.some((x) => x.side === 'new') ? nos.filter((x) => x.side === 'new') : nos;
  return { hash: file.id, from: Math.min(...main.map((x) => x.no)), to: Math.max(...main.map((x) => x.no)), text };
}
/** 刚勾选看完的文件：折叠后只剩标题，按可见高度会误判为上一个文件，用户滚动前仍以它为准。 */
let pinned: { file: HTMLElement; at: number } | null = null;
function locatedFile(): HTMLElement | null {
  const file = currentFile();
  if (pinned && (lastUserScroll > pinned.at || !pinned.file.isConnected)) pinned = null;
  if (!file || !pinned) return file;
  const r = pinned.file.getBoundingClientRect(), seen = r.bottom > 0 && r.top < innerHeight;
  return seen && file.compareDocumentPosition(pinned.file) & Node.DOCUMENT_POSITION_FOLLOWING ? pinned.file : file;
}
export function locate(): Loc | null {
  const file = locatedFile();
  const selection = readSelection();
  if (!file) return null;
  const row = rowAtCenter(file);
  const line = row && lineOf(row);
  return { hash: file.id, side: line?.side ?? 'new', no: line?.no ?? null, ...(selection && { selection }) };
}

// ---- 用户滚动感知与返回 ----
let lastUserScroll = 0, jumpedAt = 0;
let motion = 0; // 每次由插件发起的滚动递增；新的取代旧的，避免互相争抢
let origin: { hash: string; row: HTMLElement; side: 'old' | 'new'; no: number; top: number } | null = null;
export function watchUserScroll() {
  const mark = () => { lastUserScroll = Date.now(); };
  const opt = { capture: true, passive: true } as const;
  addEventListener('wheel', mark, opt);
  addEventListener('touchmove', mark, opt);
  addEventListener('keydown', (e) => { if (/^(Arrow|Page|Home|End| )/.test(e.key)) mark(); }, opt);
  // 点在滚动条上时，事件目标就是滚动容器本身
  addEventListener('pointerdown', (e) => { const el = e.target; if (el instanceof HTMLElement && el.scrollHeight > el.clientHeight + 1 && e.offsetX >= el.clientWidth) mark(); }, opt);
}
function scroller(el: HTMLElement): Element {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight + 1 && /auto|scroll|overlay/.test(getComputedStyle(p).overflowY) && p !== document.body) return p;
  }
  return document.scrollingElement ?? document.documentElement;
}
function rememberOrigin() {
  const file = currentFile(), row = file && rowAtCenter(file), line = row && lineOf(row);
  if (row && line) origin = { hash: file.id, row, ...line, top: row.getBoundingClientRect().top };
}
export async function goBack(): Promise<boolean> {
  const o = origin;
  if (!o) return false;
  origin = null;
  pinned = null;
  const id = ++motion;
  const find = () => {
    const file = document.getElementById(o.hash);
    if (!file) return null;
    if (o.row.isConnected) return o.row;
    return file.querySelector(`[data-position="${o.side}"] [data-line-number="${o.no}"]`)?.closest<HTMLElement>('tr') ?? null;
  };
  let row = find();
  if (!row) { // 逐个文件模式：先切回原文件
    document.querySelector<HTMLElement>(`[data-file-row="${o.hash}"]`)?.click();
    row = await waitFor(find, 10_000);
  }
  if (!row) return false;
  for (let i = 0; i < 4 && id === motion; i++) { // 懒渲染会改变高度，多校正几次
    row.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    scroller(row).scrollBy({ top: row.getBoundingClientRect().top - o.top, behavior: 'instant' });
    await new Promise((res) => setTimeout(res, 80));
  }
  return true;
}

function highlight(el: HTMLElement) {
  const old = el.style.outline;
  el.style.outline = '2px solid #1f75cb';
  setTimeout(() => { el.style.outline = old; }, 2500);
}

/** 打开目标行的链接，用于页面内定位失败时的兜底。 */
export function lineUrl(diffsUrl: string, t: JumpTarget, rapid: boolean): string {
  const u = new URL(diffsUrl);
  if (!rapid) { u.searchParams.set('file', t.hash); u.hash = `${t.hash}_${t.oldNo}_${t.newNo}`; return u.href; }
  if (t.oldPath === t.path) u.searchParams.set('file_path', t.path);
  else { u.searchParams.set('old_path', t.oldPath); u.searchParams.set('new_path', t.path); }
  u.hash = `line_${t.hash}_${t.type === 'add' ? 'A' + t.newNo : t.oldNo}`;
  return u.href;
}

/** idleSince：用户在此时刻之后滚动过，则放弃（用于自动跳转）。 */
export async function jump(t: JumpTarget, idleSince?: number): Promise<JumpResult> {
  const t0 = performance.now();
  const steps: string[] = [];
  const done = (r: Omit<JumpResult, 'steps' | 'ms'>): JumpResult => ({ ...r, steps, ms: Math.round(performance.now() - t0) });

  if (idleSince && lastUserScroll > idleSince) return done({ ok: false, skipped: true, canReturn: !!origin });
  const id = ++motion, replaced = () => id !== motion;
  const giveUp = () => done({ ok: false, skipped: true, canReturn: !!origin });
  pinned = null;
  // 连续跳转时保留最初的位置；用户自己滚动过则以新位置为准
  if (!origin || !origin.row.isConnected || lastUserScroll > jumpedAt) rememberOrigin();
  if (!anyFile()) {
    const tab = document.querySelector<HTMLElement>('.diffs-tab a, a[data-action="diffs"]');
    if (tab) { tab.click(); steps.push('切换到 Changes'); }
    if (!(await waitFor(anyFile, 15_000))) return done({ ok: false, reason: 'Changes 中没有出现任何文件' });
  }
  let row = findRow(t);
  if (!row) {
    let file = findFile(t);
    if (!file) {
      // 逐个文件模式需点文件树；普通模式下文件仍在流式加载，等待即可
      const tree = () => document.querySelector<HTMLElement>(`[data-file-row="${t.hash}"]`);
      let clicked = false;
      file = await waitFor(() => {
        const row = tree();
        if (!clicked && visible(row) && !row.closest('.is-loading')) { row.click(); clicked = true; }
        return findFile(t);
      }, 15_000);
      steps.push(clicked ? '点击文件树' : '等待加载');
      if (replaced()) return giveUp();
      if (!file) return done({ ok: false, reason: clicked ? '点击文件树后文件仍未出现' : '文件未加载，且文件树中找不到该文件' });
    }
    file.scrollIntoView({ block: 'start', behavior: 'instant' });
    steps.push('定位文件');
    row = await waitFor(() => findRow(t), 800);
    if (!row) {
      const did = expand(findFile(t) ?? file);
      if (did) steps.push(did);
      row = await waitFor(() => findRow(t), did ? 10_000 : 3000);
    }
    if (replaced()) return giveUp();
    if (!row) {
      const f = findFile(t);
      const n = f?.querySelectorAll('[data-line-number], [data-linenumber]').length ?? 0;
      return done({ ok: false, reason: `找到文件但找不到目标行（${f && isRapid(f) ? 'rapid' : 'legacy'}，${n} 个行号）` });
    }
  }
  // 懒渲染会改变高度，滚动后复查；连续两次在视野内才算稳定
  let inView = false;
  for (let i = 0; i < 8; i++) {
    if (replaced()) return giveUp();
    row = findRow(t) ?? row;
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 120));
    const b = (findRow(t) ?? row).getBoundingClientRect();
    const now = b.height > 0 && b.top >= 0 && b.bottom <= innerHeight;
    if (now && inView) break;
    inView = now;
  }
  jumpedAt = Date.now();
  steps.push('定位行');
  highlight(row);
  const textOk = (row.textContent ?? '').includes(t.text.trim());
  const reason = !inView ? '目标行未稳定在视野内' : !textOk ? '跳到的行内容与 diff 不符' : undefined;
  return done({ ok: !reason, textOk, canReturn: !!origin, reason });
}

export const isLegacyPage = () => !document.querySelector('[data-rapid-diffs], diff-file') && !!document.querySelector('.diff-file');

// ---- GitLab 自带的 Viewed 勾选（仅新版页面） ----
const VIEWED = '[data-viewed-checkbox]';
export const viewedHashes = () => [...document.querySelectorAll<HTMLInputElement>(`diff-file ${VIEWED}`)].filter((c) => c.checked && !c.disabled).map((c) => c.closest('diff-file')!.id);
let syncing = false;
/** 让元素保持在视野中的同一高度，直到懒渲染稳定；用户滚动或发起跳转则放弃。 */
async function hold(el: HTMLElement, top: number) {
  const id = ++motion, t = Date.now();
  for (let i = 0; i < 5; i++) {
    if (id !== motion || lastUserScroll > t || !el.isConnected) return;
    const d = el.getBoundingClientRect().top - top;
    if (Math.abs(d) > 1) scroller(el).scrollBy({ top: d, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 80));
  }
}
export function setPageViewed(hashes: string[], on: boolean) {
  // GitLab 折叠文件时会把它滚入视野。勾选的不是正在看的文件时，页面应停在原位
  const file = locatedFile(), own = !!file && hashes.includes(file.id);
  const anchor = file && (own ? file : rowAtCenter(file) ?? file), top = anchor?.getBoundingClientRect().top ?? 0;
  syncing = true;
  for (const h of hashes) {
    const c = document.getElementById(h)?.querySelector<HTMLInputElement>(VIEWED);
    if (c && !c.disabled && c.checked !== on) c.click(); // 由 GitLab 自己处理保存与折叠
  }
  syncing = false;
  if (!file || !anchor) return;
  if (own && on) pinned = { file, at: Date.now() };
  void hold(anchor, own ? anchor.getBoundingClientRect().top : top);
}
export function onPageViewed(f: (hash: string, on: boolean) => void) {
  document.addEventListener('change', (e) => {
    const c = e.target;
    if (c instanceof HTMLInputElement && c.matches(VIEWED)) { 
      const file = c.closest<HTMLElement>('diff-file');
      if (!file) return;
      if (c.checked && !syncing) pinned = { file, at: Date.now() };
      f(file.id, c.checked);
    }
  }, true);
}
