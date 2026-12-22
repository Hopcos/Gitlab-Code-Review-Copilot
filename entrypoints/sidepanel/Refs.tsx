import { useState } from 'react';
import { parseRefs, readable, refKey, type RefState } from '../../lib/refs';
import { store, type Session } from './store';

const STATUS = { loading: '正在读取', full: '全文', partial: '部分内容', error: '未读到' } as const;

function PasteForm({ s, target, onDone }: { s: Session; target?: RefState; onDone: () => void }) {
  const [title, setTitle] = useState(target?.title ?? '');
  const [text, setText] = useState('');
  const save = () => {
    if (!text.trim()) return;
    if (target) store.addRefs(s, [{ kind: target.kind, id: target.id, title: target.title, url: target.url, text }]);
    else store.addRefs(s, [{ kind: 'text', id: crypto.randomUUID(), title: title.trim() || '粘贴的资料', text }]);
    onDone();
  };
  return (
    <div className="card">
      {target ? <div className="dim small">粘贴「{target.title}」的全文</div> : <input value={title} placeholder="标题" aria-label="资料标题" onChange={(e) => setTitle(e.target.value)} />}
      <textarea rows={5} value={text} aria-label="资料内容" placeholder="粘贴文字内容" onChange={(e) => setText(e.target.value)} />
      <button className="primary" disabled={!text.trim()} onClick={save}>保存</button> <button onClick={onDone}>取消</button>
    </div>
  );
}

export function Refs({ s }: { s: Session }) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  const [paste, setPaste] = useState<string | null>(null); // '' 为新增，其余为要补全的资料
  const open = toggled ?? !s.turns.length;
  const refs = s.refs ?? [], tips = store.suggestions(s);
  const can = readable(store.mcp), loading = store.mcp.some((m) => m.status === 'loading');
  const bad = refs.filter((r) => r.status === 'partial' || r.status === 'error').length;
  const add = () => {
    const r = parseRefs(text);
    if (r.items.length) store.addRefs(s, r.items);
    setText(r.unknown.join(' '));
    setMsg(r.unknown.length ? '以上内容无法识别，请输入 Confluence 页面链接、Jira 链接或单号；其他资料可粘贴文字' : '');
  };
  return (
    <details className="refs" open={open}>
      <summary onClick={(e) => { e.preventDefault(); setToggled(!open); }}>
        参考资料{refs.length ? `（${refs.length}）` : ''}
        <span className="dim">{!refs.length ? (tips.length ? `，有 ${tips.length} 条推荐` : '，未添加') : bad ? `，${bad} 份不完整` : ''}</span>
      </summary>
      {!refs.length && <p className="dim">添加需求或设计文档后，AI 会在每次回答时对照。不添加也可以直接提问。</p>}
      {refs.map((r) => {
        const k = refKey(r);
        return (
          <div className="ref" key={k}>
            <div className="line">
              {r.url ? <a className="ellipsis" href={r.url} title={r.title} target="_blank" rel="noreferrer noopener">{r.title}</a> : <span className="ellipsis" title={r.title}>{r.title}</span>}
              <span className={`tag ${r.status}`}>{STATUS[r.status]}</span>
              {r.kind !== 'text' && r.status !== 'loading' && <button className="ghost" onClick={() => store.reloadRef(s, k)}>重读</button>}
              <button className="ghost" aria-label={`移除 ${r.title}`} onClick={() => store.removeRef(s, k)}>移除</button>
            </div>
            {r.note && r.status !== 'loading' && <div className="dim small">{r.note}{r.status !== 'full' && <> <button className="link" onClick={() => setPaste(k)}>粘贴全文</button></>}</div>}
            {paste === k && <PasteForm s={s} target={r} onDone={() => setPaste(null)} />}
          </div>
        );
      })}
      {tips.length > 0 && (
        <div className="tips">
          <div className="dim small">可能相关{tips.length > 1 && <> <button className="link" onClick={() => store.addRefs(s, tips)}>全部添加</button></>}</div>
          {tips.map((t) => (
            <div className="line" key={refKey(t)}>
              <span className="ellipsis" title={t.title}>{t.title}</span>
              <button className="ghost" aria-label={`添加 ${t.title}`} onClick={() => store.addRefs(s, [t])}>添加</button>
              <button className="ghost" aria-label={`忽略 ${t.title}`} onClick={() => store.dismissRef(s, refKey(t))}>忽略</button>
            </div>
          ))}
        </div>
      )}
      <div className="line">
        <input value={text} aria-label="添加参考资料" placeholder="Confluence 链接、Jira 链接或单号" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) add(); }} />
        <button disabled={!text.trim()} onClick={add}>添加</button>
        <button className="ghost" onClick={() => setPaste(paste === '' ? null : '')}>粘贴文字</button>
      </div>
      {msg && <p className="err small" role="alert">{msg}</p>}
      {!loading && !can.jira && !can.page && <p className="dim small">没有可读取 Jira 或 Confluence 的 MCP，可以改用粘贴文字。</p>}
      {paste === '' && <PasteForm s={s} onDone={() => setPaste(null)} />}
    </details>
  );
}
