import { PORT, type PageEvent, type PageRequest, type PostResult } from '../lib/messages';
import { goBack, isLegacyPage, jump, locate, onPageViewed, setPageViewed, viewedHashes, watchUserScroll } from '../lib/page';
import { POST_PATH } from '../lib/review';

/** 从页面发出写请求：需要页面里的 CSRF 令牌，且与用户手动评论走同一条路径。 */
async function post(path: string, body: object): Promise<PostResult> {
  if (!POST_PATH.test(path)) throw new Error('不允许的接口');
  const token = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content;
  if (!token) return { status: 0, error: '页面缺少登录凭据，请刷新后重试' };
  const r = await fetch(path, { method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify(body) });
  const d = r.ok ? null : await r.json().catch(() => null);
  const e = d?.message ?? d?.error;
  return { status: r.status, ...(e && { error: (typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 300) }) };
}

export default defineContentScript({
  matches: ['https://gitlab.example.com/*'], // 构建时替换为真实地址，见 wxt.config.ts
  main() {
    const w = window as unknown as { __crc?: () => boolean };
    if (w.__crc?.()) return; // 已有存活的实例（插件更新后旧实例会失效，允许重新注入）
    const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
    w.__crc = alive;

    chrome.runtime.onMessage.addListener((m: PageRequest, sender, reply) => {
      if (sender.id !== chrome.runtime.id) return;
      const run = async () => {
        if (m.type === 'ping') return true;
        if (m.type === 'jump') return jump(m.target, m.idleSince);
        if (m.type === 'back') return goBack();
        if (m.type === 'isLegacy') return isLegacyPage();
        if (m.type === 'setViewed') return setPageViewed(m.hashes, m.on);
        if (m.type === 'post') return post(m.path, m.body);
      };
      run().then((v) => reply({ v }), (e) => reply({ e: String(e) }));
      return true;
    });

    watchUserScroll();

    // 只有侧边栏打开并连接时才计算和上报位置
    const ports = new Set<chrome.runtime.Port>();
    let last = '', timer = 0;
    const known = new Set<string>(); // 已上报过的 Viewed 文件
    const send = (e: PageEvent) => ports.forEach((p) => { try { p.postMessage(e); } catch { ports.delete(p); } });
    const report = () => {
      timer = 0;
      if (!ports.size) return;
      const loc = locate(), s = JSON.stringify(loc);
      if (s !== last) { last = s; send({ type: 'loc', loc }); }
      const fresh = viewedHashes().filter((h) => !known.has(h));
      if (fresh.length) { fresh.forEach((h) => known.add(h)); send({ type: 'viewed', hashes: fresh, on: true, initial: true }); }
    };
    const schedule = () => { if (ports.size && !timer) timer = window.setTimeout(report, 150); };
    chrome.runtime.onConnect.addListener((p) => {
      if (p.name !== PORT) return;
      ports.add(p);
      p.onDisconnect.addListener(() => ports.delete(p));
      last = '';
      known.clear();
      report();
    });
    onPageViewed((hash, on) => { on ? known.add(hash) : known.delete(hash); send({ type: 'viewed', hashes: [hash], on }); });
    addEventListener('scroll', schedule, { capture: true, passive: true });
    addEventListener('resize', schedule, { passive: true });
    document.addEventListener('selectionchange', schedule);
    // 流式加载 diff 期间没有滚动事件，低频补报
    const beat = setInterval(() => (alive() ? schedule() : clearInterval(beat)), 2000);

    // 选中代码后的「问副驾驶」按钮，置于 Shadow DOM 中，避免样式互相影响
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;z-index:9999;display:none';
    const btn = document.createElement('button');
    btn.textContent = '问副驾驶';
    btn.style.cssText = 'all:initial;font:12px system-ui,sans-serif;background:#1f75cb;color:#fff;padding:5px 10px;border-radius:4px;cursor:pointer;box-shadow:0 1px 4px #0005';
    host.attachShadow({ mode: 'closed' }).append(btn);
    document.documentElement.append(host);
    const hide = () => { host.style.display = 'none'; };
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // 保持选区
    btn.addEventListener('click', () => {
      hide();
      if (!alive()) return;
      chrome.runtime.sendMessage({ type: 'openPanel' }).catch(() => {});
      report();
      send({ type: 'ask' });
    });
    document.addEventListener('mouseup', (e) => {
      if (e.composedPath().includes(host)) return;
      setTimeout(() => {
        if (!alive() || !locate()?.selection) return hide();
        host.style.left = `${Math.min(e.clientX + 8, innerWidth - 90)}px`;
        host.style.top = `${Math.min(e.clientY + 12, innerHeight - 40)}px`;
        host.style.display = 'block';
      }, 0);
    });
    document.addEventListener('scroll', hide, { capture: true, passive: true });
    document.addEventListener('selectionchange', () => { if (getSelection()?.isCollapsed) hide(); });
  },
});
