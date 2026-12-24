import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { extractCitations } from '../../lib/citations';
import { MAX_ROUNDS } from '../../lib/agent';
import { TOOL_NAMES } from '../../lib/tools';
import { Answer, answerText, CopyButton, Md } from './Answer';
import { Composer } from './Composer';
import { commentBlock, isHidden, viewState } from '../../lib/review';
import { Thumbs } from './Images';
import { Refs } from './Refs';
import { Translate } from './Translate';
import { CommentEditor, Findings, Progress } from './Review';
import { store, type Tab, type Session, type Turn } from './store';

const fmt = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n));

/** 回答里已有评论草稿就直接用，否则现生成一条简短的。 */
function AnswerComment({ t, s, onDone }: { t: Turn; s: Session; onDone: () => void }) {
  const at = extractCitations(s.index!, t.answer).list.find((c) => c.line);
  const ready = answerText(commentBlock(t.answer));
  return <CommentEditor s={s} at={at} initial={ready} onDone={onDone}
    draft={ready ? undefined : async (signal, onText) => answerText(await store.draftComment(t, answerText(t.answer), at, signal, onText))} />;
}

function TurnView({ t, s, busy }: { t: Turn; s: Session; busy: boolean }) {
  const stale = !!s.index && t.headSha !== s.index.headSha;
  const running = t.status === 'running';
  const [edit, setEdit] = useState(false);
  return (
    <article className="turn">
      <div className="q">{t.scopeLabel && <span className="chip page" title={t.page?.url}>{t.scopeLabel}</span>}{t.skills?.map((x) => <span className="chip" key={x}>/{x}</span>)}{t.files?.map((x) => <span className="chip" key={x} title={x}>@{x.split('/').pop()}</span>)}{t.title ?? t.question}{t.images && <Thumbs images={t.images} />}</div>
      {stale && <div className="note">该回答基于旧版本代码，可能已过期</div>}
      {t.notice && <div className="note">{t.notice}</div>}
      {t.tools.length > 0 && (
        <details className="steps">
          <summary>{running && !t.answer ? '正在查找相关信息' : '查找过程'}（{t.tools.length} 步）</summary>
          <ul>{t.tools.map((x) => <li key={x.id} className={x.state}>{x.label ?? TOOL_NAMES[x.name] ?? x.name} <code>{x.detail}</code>{x.state === 'error' ? ' 未成功' : ''}</li>)}</ul>
        </details>
      )}
      {t.reasoning.trim() && !(t.fromMr && store.config.ui.reviewFirst) && <details className="steps"><summary>{running && !t.answer ? '正在思考' : '思考过程'}</summary><div className="think">{t.reasoning}</div></details>}
      {running && !t.answer && !t.reasoning && !t.tools.length && <div className="dim">正在等待 LLM 响应</div>}
      {t.answer && (s.index ? <Answer text={t.answer} index={s.index} stale={stale} /> : !s.ref && <Md text={t.answer} />)}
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
          {t.answer && s.ref && !stale && <button className="ghost" onClick={() => setEdit(!edit)}>写评论</button>}
          <button className="ghost" disabled={busy} onClick={() => store.retry(t)}>重试</button>
          {t.usage && <span className="dim" title={`其中 ${t.usage.cached} 命中缓存`}>输入 {fmt(t.usage.prompt)}，输出 {fmt(t.usage.completion)} tokens</span>}
        </footer>
      )}
      {edit && s.index && <AnswerComment t={t} s={s} onDone={() => setEdit(false)} />}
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

/** 非 MR 页面上的通用对话，按域名划分。 */
function WebChat({ s, list, stick }: { s: Session; list: RefObject<HTMLDivElement | null>; stick: RefObject<boolean> }) {
  const llm = store.llm, tab = store.tab === 'translate' ? 'translate' : 'chat';
  return (
    <>
      {tab === 'chat' && s.turns.length > 0 && <div className="status">
        <span className="cover">同一网站的页面共用这段对话</span>
        {llm && <span className="dim" title={`上下文上限 ${llm.contextWindow.toLocaleString()} tokens`}>上下文 {Math.max(1, Math.round((store.contextUse(s) / llm.contextWindow) * 100))}%</span>}
        <button className="ghost" onClick={() => store.clear()}>清空</button>
      </div>}
      <div className="tabs" role="tablist">{([['chat', '对话'], ['translate', '翻译']] as const).map(([k, n]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => store.setTab(k)}>{n}</button>)}</div>
      {tab === 'translate' && <Translate />}
      <div className="chat" hidden={tab !== 'chat'}>
        <div className="turns" ref={list} onScroll={(e) => { const x = e.currentTarget; stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40; }}>
          {!s.turns.length && <div className="hint">可以直接聊天。打开输入框上方的「带上本页」后，能针对当前网页或选中的文字提问。<p>在 GitLab Merge Request 页面会自动切换到代码审阅。</p></div>}
          {s.turns.map((t) => <TurnView key={t.id} t={t} s={s} busy={!!s.abort} />)}
        </div>
        <Composer key={s.key} s={s} />
      </div>
    </>
  );
}

export function Chat() {
  const s = store.current;
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { const e = list.current; if (e && stick.current) e.scrollTop = e.scrollHeight; });
  useEffect(() => { stick.current = true; }, [s?.key, s?.turns.length]);
  if (!s) return <div className="empty">正在加载</div>;
  if (!s.ref) return <WebChat s={s} list={list} stick={stick} />;
  if (s.error) return <div className="empty"><p className="err" role="alert">{s.error}</p><button onClick={() => void store.load(s)}>重试</button></div>;
  if (!s.index) return <div className="empty">正在读取 MR</div>;
  const llm = store.llm, tab = store.tab, ix = s.index;
  const files = ix.files.filter((f) => !f.noise), done = files.filter((f) => viewState(ix, s.review, f) === 'viewed').length;
  const open = s.review.findings.filter((f) => f.status === 'open' && !isHidden(ix, s.review, f, store.config.ui.reviewFirst)).length;
  const tabs: [Tab, string][] = [['chat', '对话'], ['findings', `疑点${open ? ` ${open}` : ''}`], ['progress', `进度 ${done}/${files.length}`], ['translate', '翻译']];
  const folded = !!store.prefs.topCollapsed;
  return (
    <>
      {!folded && tab !== 'translate' && <div className="status">
        <Coverage s={s} />
        {llm && <span className="dim" title={`上下文上限 ${llm.contextWindow.toLocaleString()} tokens`}>上下文 {Math.max(1, Math.round((store.contextUse(s) / llm.contextWindow) * 100))}%</span>}
        {s.turns.length > 0 && <button className="ghost" onClick={() => store.clear()}>清空</button>}
      </div>}
      {s.newSha && <div className="banner">MR 有新提交 <button disabled={s.loading || !!s.abort} onClick={() => void store.load(s)}>{s.loading ? '正在更新' : '更新'}</button></div>}
      <div className="tabs" role="tablist">{tabs.map(([k, n]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => store.setTab(k)}>{n}</button>)}
        <button className="fold" aria-expanded={!folded} title={folded ? '展开文件统计和参考资料' : '收起文件统计和参考资料'} onClick={() => store.setPrefs({ topCollapsed: !folded })}>{folded ? '▾ 展开' : '▴ 收起'}</button></div>
      {tab === 'findings' && <Findings s={s} />}
      {tab === 'progress' && <Progress s={s} />}
      {tab === 'translate' && <Translate />}
      <div className="chat" hidden={tab !== 'chat'}>
      {!folded && <Refs key={`refs:${s.key}`} s={s} />}
      <div className="turns" ref={list} onScroll={(e) => { const x = e.currentTarget; stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40; }}>
        {!s.turns.length && <div className="hint">滚动 MR 页面，下方的提问范围会跟着变化。也可以在页面上选中代码，再点「问副驾驶」。<p><button className="primary" disabled={!store.llm} onClick={() => store.guide()}>生成导读</button></p></div>}
        {s.turns.map((t) => <TurnView key={t.id} t={t} s={s} busy={!!s.abort} />)}
      </div>
      {s.canReturn && <button className="return" onClick={() => void store.back()}>返回刚才位置</button>}
      <Composer key={s.key} s={s} />
      </div>
    </>
  );
}
