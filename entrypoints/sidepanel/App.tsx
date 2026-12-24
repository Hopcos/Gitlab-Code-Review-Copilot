import { useState, useSyncExternalStore } from 'react';
import { Chat } from './Chat';
import { Lightbox } from './Images';
import { Settings } from './Settings';
import { store } from './store';

export function App() {
  useSyncExternalStore(store.subscribe, store.snapshot);
  const [settings, setSettings] = useState(false);
  if (!store.ready) return null;
  const s = store.current, llms = store.config.llms;
  const needSetup = !llms.length;
  const showSettings = settings || needSetup;
  return (
    <div className="app">
      <header>
        <div className="title" title={s?.index?.title}>
          {s?.ref ? <><b>!{s.ref.iid}</b> {s.index?.title ?? s.ref.project}</> : s ? <><b>通用对话</b> {s.site || '其他页面'}</> : <b>Code Review Copilot</b>}
        </div>
        {llms.length > 0 && (
          <select aria-label="当前 LLM" value={store.config.activeLlm} disabled={!!s?.abort} onChange={(e) => void store.patch({ activeLlm: e.target.value })}>
            {llms.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        )}
        {!needSetup && <button className="ghost" aria-pressed={showSettings} onClick={() => setSettings(!settings)}>{showSettings ? '返回' : '设置'}</button>}
      </header>
      {store.update && (
        <div className="banner">新版本 {store.update} 已就绪，更新会关闭侧边栏并清空对话
          <button disabled={!!s?.abort} onClick={() => chrome.runtime.reload()}>立即更新</button>
          <button className="ghost" onClick={() => { store.update = ''; store.emit(); }}>稍后</button>
        </div>
      )}
      {showSettings ? <Settings first={needSetup} /> : <Chat />}
      <Lightbox />
      {store.toast && <div className="toast" role="status">{store.toast}</div>}
    </div>
  );
}
