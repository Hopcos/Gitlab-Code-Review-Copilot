import { PORT, type PageEvent, type PageRequest } from '../lib/messages';
import { goBack, isLegacyPage, jump, locate, watchUserScroll } from '../lib/page';

export default defineContentScript({
  matches: ['https://gitlab.example.com/*'],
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
      };
      run().then((v) => reply({ v }), (e) => reply({ e: String(e) }));
      return true;
    });

    watchUserScroll();

    // 只有侧边栏打开并连接时才计算和上报位置
    const ports = new Set<chrome.runtime.Port>();
    let last = '', timer = 0;
    const post = (e: PageEvent) => ports.forEach((p) => { try { p.postMessage(e); } catch { ports.delete(p); } });
    const report = () => {
      timer = 0;
      if (!ports.size) return;
      const loc = locate(), s = JSON.stringify(loc);
      if (s !== last) { last = s; post({ type: 'loc', loc }); }
    };
    const schedule = () => { if (ports.size && !timer) timer = window.setTimeout(report, 150); };
    chrome.runtime.onConnect.addListener((p) => {
      if (p.name !== PORT) return;
      ports.add(p);
      p.onDisconnect.addListener(() => ports.delete(p));
      last = '';
      report();
    });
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
      post({ type: 'ask' });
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
