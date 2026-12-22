import { useEffect, useLayoutEffect, useRef } from 'react';
import { MAX_ROUNDS } from '../../lib/agent';
import { TOOL_NAMES } from '../../lib/tools';
import { Answer, answerText, CopyButton } from './Answer';
import { Composer, GUIDE_PROMPT } from './Composer';
import { store, type Session, type Turn } from './store';

const fmt = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n));

function TurnView({ t, s, busy }: { t: Turn; s: Session; busy: boolean }) {
  const stale = !!s.index && t.headSha !== s.index.headSha;
  const running = t.status === 'running';
  return (
    <article className="turn">
      <div className="q"><span className="chip">{t.scopeLabel}</span>{t.skills?.map((x) => <span className="chip" key={x}>/{x}</span>)}{t.files?.map((x) => <span className="chip" key={x} title={x}>@{x.split('/').pop()}</span>)}{t.question === GUIDE_PROMPT ? '生成导读' : t.question}</div>
      {stale && <div className="note">该回答基于旧版本代码，可能已过期</div>}
      {t.notice && <div className="note">{t.notice}</div>}
      {t.tools.length > 0 && (
        <details className="steps">
          <summary>{running && !t.answer ? '正在查找相关信息' : '查找过程'}（{t.tools.length} 步）</summary>
          <ul>{t.tools.map((x) => <li key={x.id} className={x.state}>{x.label ?? TOOL_NAMES[x.name] ?? x.name} <code>{x.detail}</code>{x.state === 'error' ? ' 未成功' : ''}</li>)}</ul>
        </details>
      )}
      {t.reasoning.trim() && <details className="steps"><summary>{running && !t.answer ? '正在思考' : '思考过程'}</summary><div className="think">{t.reasoning}</div></details>}
      {running && !t.answer && !t.reasoning && !t.tools.length && <div className="dim">正在等待 LLM 响应</div>}
      {t.answer && s.index && <Answer text={t.answer} index={s.index} stale={stale} />}
      {running && s.approvals.map((a) => (
        <div className="approve" key={a.id} role="group" aria-label="确认工具调用">
          <div>AI 请求调用 <b>{a.server} · {a.tool}</b></div>
          <pre>{a.args}</pre>
          <button className="primary" onClick={() => a.decide(true)}>允许这一次</button> <button onClick={() => a.decide(false)}>拒绝</button>
        </div>
      ))}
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
        {!s.turns.length && <div className="hint">滚动 MR 页面，下方的提问范围会跟着变化。也可以在页面上选中代码，再点「问副驾驶」。<p><button className="primary" disabled={!store.llm} onClick={() => store.ask(GUIDE_PROMPT, { scope: 'mr', noJump: true })}>生成导读</button></p></div>}
        {s.turns.map((t) => <TurnView key={t.id} t={t} s={s} busy={!!s.abort} />)}
      </div>
      {s.canReturn && <button className="return" onClick={() => void store.back()}>返回刚才位置</button>}
      <Composer key={s.key} s={s} />
    </>
  );
}
