import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_ROUNDS } from '../../lib/agent';
import { SCOPE_NAMES, type Scope } from '../../lib/context';
import { TOOL_NAMES } from '../../lib/tools';
import { Answer, answerText, CopyButton } from './Answer';
import { store, type Session, type Turn } from './store';

const QUICK: { name: string; q: string; scope?: Scope }[] = [
  { name: '解释这段', q: '解释这段改动做了什么、为什么这样改。' },
  { name: '影响范围', q: '这段改动会影响哪些调用方和功能？请查找相关代码后回答。' },
  { name: '潜在问题', q: '这段改动有哪些潜在问题？按严重程度排列，写明触发条件。' },
  { name: '缺少哪些测试', q: '这段改动缺少哪些测试？只列出有价值的用例，并说明本 MR 是否已覆盖。' },
  { name: '起草评论', q: '针对这段改动中最值得提出的一个问题，起草一条 Code Review 评论。语气友好、具体、可执行。把评论正文放在一个代码块中，方便我复制；如果没有值得提的问题就直说。' },
];
const fmt = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n));

function TurnView({ t, s, busy }: { t: Turn; s: Session; busy: boolean }) {
  const stale = !!s.index && t.headSha !== s.index.headSha;
  const running = t.status === 'running';
  return (
    <article className="turn">
      <div className="q"><span className="chip">{t.scopeLabel}</span>{t.question}</div>
      {stale && <div className="note">该回答基于旧版本代码，可能已过期</div>}
      {t.notice && <div className="note">{t.notice}</div>}
      {t.tools.length > 0 && (
        <details className="steps">
          <summary>{running && !t.answer ? '正在查找相关代码' : '查找过程'}（{t.tools.length} 步）</summary>
          <ul>{t.tools.map((x) => <li key={x.id} className={x.state}>{TOOL_NAMES[x.name] ?? x.name} <code>{x.detail}</code>{x.state === 'error' ? ' 未成功' : ''}</li>)}</ul>
        </details>
      )}
      {t.reasoning.trim() && <details className="steps"><summary>{running && !t.answer ? '正在思考' : '思考过程'}</summary><div className="think">{t.reasoning}</div></details>}
      {running && !t.answer && !t.reasoning && !t.tools.length && <div className="dim">正在等待 LLM 响应</div>}
      {t.answer && s.index && <Answer text={t.answer} index={s.index} stale={stale} />}
      {t.status === 'error' && <div className="err" role="alert">{t.error}</div>}
      {t.status === 'stopped' && <div className="dim">已停止</div>}
      {!running && (
        <footer>
          {t.answer && <CopyButton text={() => answerText(t.answer)} />}
          <button className="ghost" disabled={busy} onClick={() => store.retry(t)}>重试</button>
          {t.usage && <span className="dim" title={`其中 ${t.usage.cached} 命中缓存`}>输入 {fmt(t.usage.prompt)}，输出 {fmt(t.usage.completion)} tokens</span>}
        </footer>
      )}
    </article>
  );
}

function Coverage({ s }: { s: Session }) {
  const m = store.material(s), ix = s.index!;
  if (!m) return null;
  return (
    <details className="cover">
      <summary>{ix.files.length} 个文件，{m.full ? `已附上 ${m.included} 个文件的全部 diff` : 'diff 较大，由 AI 按需读取'}{m.omitted.length > 0 && `，${m.omitted.length} 个未附`}</summary>
      {m.omitted.length > 0 && <><p>以下文件为锁文件、生成代码，或 GitLab 未提供 diff，AI 默认看不到其内容：</p><ul>{m.omitted.map((p) => <li key={p}>{p}</li>)}</ul></>}
      <p>提问时 AI 最多连续查找 {MAX_ROUNDS} 轮代码。</p>
    </details>
  );
}

function Composer({ s }: { s: Session }) {
  const [text, setText] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (store.focusTick) box.current?.focus(); }, [store.focusTick]);
  useLayoutEffect(() => { const b = box.current; if (b) { b.style.height = 'auto'; b.style.height = `${Math.min(b.scrollHeight, 180)}px`; } }, [text]);
  const info = store.scopeInfo(), scope = store.effectiveScope(), loc = store.effectiveLoc();
  const busy = !!s.abort;
  const send = () => { if (busy || !text.trim()) return; store.ask(text); setText(''); };
  const avail = (k: Scope) => k === 'mr' || (k === 'selection' ? !!loc?.selection : !!loc);
  return (
    <div className="composer">
      <div className="scopes" role="group" aria-label="提问范围">
        {(Object.keys(SCOPE_NAMES) as Scope[]).filter((k) => k !== 'selection' || avail(k)).map((k) => (
          <button key={k} className="scope" aria-pressed={scope === k} disabled={!avail(k)} onClick={() => { store.scopeMode = store.scopeMode === k ? 'auto' : k; store.emit(); }}>{SCOPE_NAMES[k]}</button>
        ))}
        {loc && scope !== 'mr' && <button className="scope pin" aria-pressed={!!store.pinned} title="固定后，滚动页面不会改变提问范围" onClick={() => { store.pinned = store.pinned ? null : store.loc; store.emit(); }}>{store.pinned ? '已固定' : '固定'}</button>}
      </div>
      <div className="where" title={info?.label}>{scope === 'mr' ? '针对整个 MR 提问' : info?.label}</div>
      <textarea ref={box} rows={2} value={text} placeholder="输入问题，Enter 发送，Shift+Enter 换行" aria-label="问题"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); } }} />
      <div className="bar">
        <div className="quick">{QUICK.map((q) => <button key={q.name} disabled={busy} onClick={() => store.ask(q.q, q.scope)}>{q.name}</button>)}</div>
        {busy ? <button className="primary" onClick={() => store.stop()}>停止</button> : <button className="primary" disabled={!text.trim()} onClick={send}>发送</button>}
      </div>
    </div>
  );
}

export function Chat() {
  const s = store.current;
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { const e = list.current; if (e && stick.current) e.scrollTop = e.scrollHeight; });
  useEffect(() => { stick.current = true; }, [s?.key, s?.turns.length]);
  if (!s) return <div className="empty">打开一个 GitLab Merge Request 页面，这里会自动显示对应的对话。</div>;
  if (s.error) return <div className="empty"><p className="err" role="alert">{s.error}</p><button onClick={() => void store.load(s)}>重试</button></div>;
  if (!s.index) return <div className="empty">正在读取 MR</div>;
  const llm = store.llm;
  return (
    <>
      <div className="status">
        <Coverage s={s} />
        {llm && <span className="dim" title={`上下文上限 ${llm.contextWindow.toLocaleString()} tokens`}>上下文 {Math.max(1, Math.round((store.contextUse(s) / llm.contextWindow) * 100))}%</span>}
        {s.turns.length > 0 && <button className="ghost" onClick={() => store.clear()}>清空</button>}
      </div>
      {s.newSha && <div className="banner">MR 有新提交 <button disabled={s.loading || !!s.abort} onClick={() => void store.load(s)}>{s.loading ? '正在更新' : '更新'}</button></div>}
      <div className="turns" ref={list} onScroll={(e) => { const x = e.currentTarget; stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40; }}>
        {!s.turns.length && <div className="hint">滚动 MR 页面，下方的提问范围会跟着变化。也可以在页面上选中代码，再点「问副驾驶」。</div>}
        {s.turns.map((t) => <TurnView key={t.id} t={t} s={s} busy={!!s.abort} />)}
      </div>
      {s.canReturn && <button className="return" onClick={() => void store.back()}>返回刚才位置</button>}
      <Composer key={s.key} s={s} />
    </>
  );
}
