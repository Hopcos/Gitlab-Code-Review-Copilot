import { useCallback, useEffect, useRef, useState } from 'react';
import type { Citation } from '../../lib/citations';
import { escapeQuickActions, isHidden, locateFinding, mentions, NO_COMMENT, viewState, type Finding, type FindingStatus } from '../../lib/review';
import { Answer } from './Answer';
import { store, type Session } from './store';
import { errText } from './ui';

const SEV = { high: '高', medium: '中', low: '低' } as const;
const STATUS: [FindingStatus, string][] = [['confirmed', '确认'], ['false', '误报'], ['todo', '待跟进']];
const base = (p: string) => p.split('/').pop()!;
const where = (c: Citation) => `${base(c.path)}:${c.from}${c.old ? '（旧）' : ''}`;

type Draft = (signal: AbortSignal, onText: (s: string) => void) => Promise<string>;
export function CommentEditor({ s, at, initial, draft, finding, onDone }: { s: Session; at?: Citation; initial: string; draft?: Draft; finding?: Finding; onDone: () => void }) {
  const [text, setText] = useState(initial);
  const [onLine, setOnLine] = useState(!!at?.line);
  const [arm, setArm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [writing, setWriting] = useState(false);
  const job = useRef<AbortController>(undefined);
  const make = useRef(draft);
  const generate = useCallback(async () => {
    if (!make.current) return;
    job.current?.abort();
    const abort = (job.current = new AbortController());
    setWriting(true); setMsg(''); setText(''); setArm(false);
    try {
      const out = await make.current(abort.signal, (t) => { if (abort === job.current) setText(t); });
      if (abort !== job.current) return;
      const none = !out || out.startsWith(NO_COMMENT);
      setText(none ? '' : out);
      if (none) setMsg('这条回答里没有需要提给作者的问题，可以自己填写');
    } catch (e) {
      if (abort === job.current && !abort.signal.aborted) setMsg(`草稿生成失败：${errText(e)}`);
    }
    if (abort === job.current) setWriting(false);
  }, []);
  useEffect(() => { void generate(); return () => job.current?.abort(); }, [generate]);
  const ping = mentions(text), slash = escapeQuickActions(text) !== text.replace(/\r\n?/g, '\n');
  const post = async (kind: 'draft' | 'comment') => {
    setBusy(true); setMsg('');
    try { await store.publish(s, kind, text, onLine ? at : undefined, finding); onDone(); } catch (e) { setMsg(errText(e)); setBusy(false); setArm(false); }
  };
  const off = busy || writing || !text.trim() || !!s.newSha;
  return (
    <div className="card">
      {at?.line ? <label className="check"><input type="checkbox" checked={onLine} onChange={(e) => setOnLine(e.target.checked)} /> 评论在 {where(at)} 这一行</label> : <div className="dim small">将作为 MR 的整体评论</div>}
      <textarea rows={6} value={text} aria-label="评论内容" readOnly={writing} placeholder={writing ? '正在生成评论草稿' : ''} onChange={(e) => { setText(e.target.value); setArm(false); }} />
      {draft && <div className="row small dim">{writing ? '正在根据回答生成简短评论' : <><span>草稿由 AI 生成，发布前请核对</span><button className="link" onClick={() => void generate()}>重新生成</button></>}</div>}
      {slash && <p className="dim small">以 / 开头的行会自动转义，避免触发 GitLab 快捷命令。</p>}
      {ping.length > 0 && <p className="err small">发布后会通知：{ping.join('、')}</p>}
      {s.newSha && <p className="err small">MR 有新提交，请先更新再评论。</p>}
      {msg && <p className="err" role="alert">{msg}</p>}
      <div className="row">
        <button className="primary" disabled={off} title="加入你的待提交审阅，提交前只有你能看到" onClick={() => void post('draft')}>存为待提交评论</button>
        <button disabled={off} onClick={() => (arm ? void post('comment') : setArm(true))}>{arm ? '确认发布，所有人可见' : '立即发布'}</button>
        <button className="ghost" disabled={busy} onClick={onDone}>取消</button>
      </div>
    </div>
  );
}

function Item({ s, f }: { s: Session; f: Finding }) {
  const [edit, setEdit] = useState(false);
  const c = locateFinding(s.index!, f), moved = f.headSha !== s.index!.headSha;
  return (
    <article className={`finding ${f.status}`}>
      <div><span className={`sev ${f.severity}`}>{SEV[f.severity]}</span> <b>{f.title}</b></div>
      <div className="small">
        {c.line ? <button className="cite" title={c.path} onClick={() => void store.goto(c)}>{where(c)}</button> : <span className="cite off" title={f.path}>{where(c)} 代码已变化</span>}
        {moved && c.line && <span className="dim"> 基于旧版本提出，请重新核对</span>}
      </div>
      <Answer text={f.detail} index={s.index!} stale={moved} />
      <div className="row">
        {STATUS.map(([k, n]) => <button key={k} className="scope" aria-pressed={f.status === k} onClick={() => store.markFinding(s, f.id, f.status === k ? 'open' : k)}>{n}</button>)}
        {f.published ? <span className="dim small">{f.published.kind === 'draft' ? '已存为待提交评论' : '已发布'}</span> : f.status !== 'false' && <button className="ghost" onClick={() => setEdit(!edit)}>写评论</button>}
      </div>
      {edit && !f.published && <CommentEditor s={s} at={c} initial={f.comment} finding={f} onDone={() => setEdit(false)} />}
    </article>
  );
}

export function Findings({ s }: { s: Session }) {
  const ix = s.index!, all = s.review.findings, first = store.config.ui.reviewFirst;
  const shown = all.filter((f) => !isHidden(ix, s.review, f, first)), hidden = all.length - shown.length;
  const rank = { high: 0, medium: 1, low: 2 }, of = (k: FindingStatus) => shown.filter((f) => f.status === k).sort((a, b) => rank[a.severity] - rank[b.severity]);
  const group = (k: FindingStatus, name: string, open = true) => {
    const l = of(k);
    return l.length > 0 && <details open={open} key={k}><summary>{name}（{l.length}）</summary>{l.map((f) => <Item key={f.id} s={s} f={f} />)}</details>;
  };
  const clear = () => {
    const judged = all.filter((f) => f.status !== 'open').length, posted = all.filter((f) => f.published).length;
    const lost = [judged && `${judged} 条你的判断`, posted && `${posted} 条评论记录`].filter(Boolean).join('和 ');
    if (confirm(`清除本 MR 的全部 ${all.length} 条疑点？${lost ? `其中的 ${lost}会一并删除。` : ''}\n审阅进度、对话和已发到 GitLab 的评论不受影响。想让 AI 完全从头检查，请同时清空对话。`)) store.clearFindings(s);
  };
  return (
    <div className="pane">
      {all.length > 0 && <div className="row end"><button className="ghost" disabled={!!s.abort} onClick={clear}>清除疑点</button></div>}
      {hidden > 0 && <div className="note">有 {hidden} 条 AI 疑点暂不显示，看完对应文件后出现。</div>}
      {!all.length && <div className="hint">AI 发现的具体疑点会列在这里，由你逐条判断。<p><button className="primary" disabled={!!s.abort || !store.llm} onClick={() => { store.setTab('chat'); store.findIssues(); }}>检查整个 MR</button></p></div>}
      {group('open', '待判断')}{group('todo', '待跟进')}{group('confirmed', '已确认')}{group('false', '误报', false)}
    </div>
  );
}

export function Progress({ s }: { s: Session }) {
  const ix = s.index!, files = ix.files.filter((f) => !f.noise), noise = ix.files.length - files.length;
  const done = files.filter((f) => viewState(ix, s.review, f) === 'viewed').length;
  const count = (path: string) => s.review.findings.filter((f) => f.path === path && (f.status === 'open' || f.status === 'todo') && !isHidden(ix, s.review, f, store.config.ui.reviewFirst));
  return (
    <div className="pane">
      <div className="row"><progress max={files.length || 1} value={done} aria-label="审阅进度" /><span>{done}/{files.length}</span>
        <button disabled={done === files.length} onClick={() => store.nextFile(s)}>下一个未看</button></div>
      {noise > 0 && <p className="dim small">另有 {noise} 个锁文件或生成文件未计入。</p>}
      <ul className="files">
        {files.map((f) => {
          const v = viewState(ix, s.review, f), n = count(f.path), high = n.some((x) => x.severity === 'high');
          return (
            <li key={f.path} aria-current={store.loc?.hash === f.hash || undefined}>
              <input type="checkbox" checked={v === 'viewed'} aria-label={`已看完 ${f.path}`} onChange={(e) => store.setViewed(s, [f], e.target.checked)} />
              <button className="link ellipsis" title={f.path} disabled={!f.lines.length} onClick={() => store.openFile(f)}>{base(f.path)} <span className="dim">{f.path.slice(0, -base(f.path).length)}</span></button>
              {v === 'changed' && <span className="tag error">有更新</span>}
              {n.length > 0 && <span className={`tag ${high && v !== 'viewed' ? 'error' : ''}`}>{n.length} 条疑点</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
