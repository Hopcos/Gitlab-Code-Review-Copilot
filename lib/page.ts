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
export interface JumpResult { ok: boolean; steps: string[]; ms: number; textOk?: boolean; followOk?: boolean; reason?: string }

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

/** 视野内的文件，按可见高度降序；第一个即「当前文件」。 */
export function filesInView(): string[] {
  return [...document.querySelectorAll<HTMLElement>(FILE)]
    .map((e) => { const r = e.getBoundingClientRect(); return { id: e.id, h: Math.min(r.bottom, innerHeight) - Math.max(r.top, 0) }; })
    .filter((x) => x.h > 0).sort((a, b) => b.h - a.h).map((x) => x.id);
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

export async function jump(t: JumpTarget): Promise<JumpResult> {
  const t0 = performance.now();
  const steps: string[] = [];
  const done = (r: Omit<JumpResult, 'steps' | 'ms'>): JumpResult => ({ ...r, steps, ms: Math.round(performance.now() - t0) });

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
    if (!row) {
      const f = findFile(t);
      const n = f?.querySelectorAll('[data-line-number], [data-linenumber]').length ?? 0;
      return done({ ok: false, reason: `找到文件但找不到目标行（${f && isRapid(f) ? 'rapid' : 'legacy'}，${n} 个行号）` });
    }
  }
  // 懒渲染会改变高度，滚动后复查；连续两次在视野内才算稳定
  let inView = false;
  for (let i = 0; i < 8; i++) {
    row = findRow(t) ?? row;
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    await new Promise((r) => setTimeout(r, 120));
    const b = (findRow(t) ?? row).getBoundingClientRect();
    const now = b.height > 0 && b.top >= 0 && b.bottom <= innerHeight;
    if (now && inView) break;
    inView = now;
  }
  steps.push('定位行');
  highlight(row);
  const textOk = (row.textContent ?? '').includes(t.text.trim());
  const reason = !inView ? '目标行未稳定在视野内' : !textOk ? '跳到的行内容与 diff 不符' : undefined;
  return done({ ok: !reason, textOk, followOk: filesInView().includes(t.hash), reason });
}

/** 只采集结构信息，不含代码、路径或用户名。 */
export function domInfo() {
  const count = (s: string) => document.querySelectorAll(s).length;
  return {
    renderer: document.querySelector('[data-rapid-diffs], diff-file') ? 'rapid' : count('.diff-file') ? 'legacy' : 'unknown',
    files: count(FILE), lineNumbers: count('[data-line-number], [data-linenumber]'), treeRows: count('[data-file-row]'),
    closed: count('details[data-file-body]:not([open])'), showChanges: count('[data-click="showChanges"]'),
    parallel: count('.rd-hunk-lines-parallel') > 0, fileByFile: count('[data-testid="file-by-file-navigation"]') > 0,
  };
}
export type DomInfo = ReturnType<typeof domInfo>;
