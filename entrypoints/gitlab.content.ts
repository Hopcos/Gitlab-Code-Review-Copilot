import { domInfo, jump } from '../lib/page';

export default defineContentScript({
  matches: ['https://gitlab.example.com/*'],
  main() {
    const w = window as unknown as { __crc?: boolean };
    if (w.__crc) return; // 防止重复注入
    w.__crc = true;
    chrome.runtime.onMessage.addListener((m, sender, reply) => {
      if (sender.id !== chrome.runtime.id) return;
      const run = async () => {
        if (m.type === 'ping') return true;
        if (m.type === 'jump') return jump(m.target);
        if (m.type === 'domInfo') return domInfo();
        if (m.type === 'storageBlocked') return chrome.storage.local.get().then(() => false, () => true);
        if (m.type === 'apiStatus') return (await fetch('/api/v4/user', { redirect: 'error' })).status; // 备用通道
      };
      run().then((v) => reply({ v }), (e) => reply({ e: String(e) }));
      return true;
    });
  },
});
