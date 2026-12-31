import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SkillConfig } from '../../lib/config';
import { SCOPE_NAMES, type Scope } from '../../lib/context';
import { findMenu } from '../../lib/menu';
import type { IndexedFile } from '../../lib/mr';
import { COMPARE_PROMPT } from '../../lib/prompts';
import { viewState } from '../../lib/review';
import { readImage, Thumbs } from './Images';
import { store, type Session } from './store';

const QUICK: { name: string; q: string }[] = [
  { name: '解释这段', q: '解释这段改动做了什么、为什么这样改。' },
  { name: '影响范围', q: '这段改动会影响哪些调用方和功能？请查找相关代码后回答。' },
  { name: '潜在问题', q: '这段改动有哪些潜在问题？按严重程度排列，写明触发条件。' },
  { name: '缺少哪些测试', q: '这段改动缺少哪些测试？只列出有价值的用例，并说明本 MR 是否已覆盖。' },
  { name: '起草评论', q: '针对这段改动中最值得提出的一个问题，起草一条 Code Review 评论。直接指出问题和建议，不超过 3 句，不贴代码。把评论正文放在语言标记为 comment 的代码块中（```comment）；如果没有值得提的问题就直说。' },
];
const PAGE_QUICK: { name: string; q: string }[] = [
  { name: '总结本页', q: '总结这个页面的主要内容，分条列出。' },
  { name: '要点与待办', q: '从这个页面提取结论、待办和需要注意的事项，没有的项不写。' },
  { name: '解释选中内容', q: '解释我在页面上选中的文字；没有选中内容就说明。' },
];
/** 网页翻译按钮：译英、译中始终显示；「还原」直接恢复原文，不请求模型；翻译中显示进度并可停止。 */
function PageTranslate({ busy }: { busy: boolean }) {
  const tr = store.pageTrHere;
  return (
    <span className="page-tr" role="group" aria-label="网页翻译">
      <button disabled={busy || !!tr?.busy} title="把本页文字原地翻译为英文" onClick={() => void store.translatePage('en')}>译英</button>
      <button disabled={busy || !!tr?.busy} title="把本页文字原地翻译为中文" onClick={() => void store.translatePage('zh')}>译中</button>
      {tr?.busy
        ? <button title="停止并还原" onClick={() => void store.restorePage()}>停止 {tr.done}/{tr.total}</button>
        : <button disabled={busy || !tr?.applied} title={tr?.applied ? '把网页文字还原为原文，不请求模型' : '页面没有被翻译时无需还原'} onClick={() => void store.restorePage()}>还原</button>}
    </span>
  );
}
const base = (p: string) => p.split('/').pop()!;
const MAX_IMAGES = 6, IMAGE_ONLY = '请结合图片回答。';

export function Composer({ s }: { s: Session }) {
  const [text, setText] = useState('');
  const [skills, setSkills] = useState<SkillConfig[]>([]);
  const [files, setFiles] = useState<IndexedFile[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | null>(null);
  useEffect(() => { if (store.focusTick) box.current?.focus(); }, [store.focusTick]);
  useLayoutEffect(() => {
    if (nextCaret.current !== null) { box.current?.setSelectionRange(nextCaret.current, nextCaret.current); nextCaret.current = null; }
  }, [text]);

  const web = !s.ref, pageOn = web && store.pageOn, quicks = web ? (pageOn ? PAGE_QUICK : []) : QUICK;
  const info = store.scopeInfo(), scope = store.effectiveScope(), loc = store.effectiveLoc(), busy = !!s.abort;
  const cur = store.loc && s.index?.byHash.get(store.loc.hash);
  const auto = store.autoSkills().filter((x) => !skills.some((y) => y.id === x.id));
  const menu = closed ? null : findMenu(text, caret);
  const items = useMemo(() => {
    if (!menu) return [];
    if (menu.kind === '/') {
      return store.config.skills.filter((x) => x.enabled && !skills.some((y) => y.id === x.id) && `${x.name} ${x.id} ${x.description}`.toLowerCase().includes(menu.query))
        .map((x) => ({ key: x.id, title: x.name, sub: x.description, pick: () => setSkills([...skills, x]) }));
    }
    return (s.index?.files ?? []).filter((f) => !files.includes(f) && f.path.toLowerCase().includes(menu.query))
      .sort((a, b) => Number(base(b.path).toLowerCase().includes(menu.query)) - Number(base(a.path).toLowerCase().includes(menu.query)))
      .slice(0, 30).map((f) => ({ key: f.path, title: base(f.path), sub: f.path, pick: () => setFiles([...files, f]) }));
  }, [menu?.kind, menu?.query, skills, files, s.index, store.config.skills]);
  const at = Math.min(active, Math.max(0, items.length - 1));
  const choose = (i: number) => {
    if (!menu || !items[i]) return;
    items[i].pick();
    nextCaret.current = menu.start;
    setText(text.slice(0, menu.start) + text.slice(caret));
    setCaret(menu.start); setActive(0);
    box.current?.focus();
  };

  const clear = () => { setText(''); setSkills([]); setFiles([]); setImages([]); setCaret(0); };
  const ready = !!text.trim() || images.length > 0;
  const send = () => { if (busy || !ready || !store.llm) return; store.ask(text.trim() || IMAGE_ONLY, { skills, files, images }); clear(); };
  const quick = (q: string) => { store.ask(q, { skills, files, images }); setSkills([]); setFiles([]); setImages([]); };
  const addImages = async (list: Blob[]) => {
    try {
      const read = await Promise.all(list.slice(0, MAX_IMAGES).map(readImage));
      setImages((cur) => { if (cur.length + read.length > MAX_IMAGES) store.say(`每次最多 ${MAX_IMAGES} 张图片`); return [...cur, ...read].slice(0, MAX_IMAGES); });
    } catch { store.say('图片无法读取'); }
  };
  const folded = !!store.prefs.bottomCollapsed;
  const webPage = web && pageOn;
  // 没有快捷按钮、也没有在翻译网页时，发送按钮放在输入框旁
  const inline = folded || !quicks.length;
  const action = busy ? <button className="primary" onClick={() => store.stop()}>停止</button> : <button className="primary" disabled={!ready} onClick={send}>发送</button>;
  const avail = (k: Scope) => k === 'mr' || (k === 'selection' ? !!loc?.selection : !!loc);
  return (
    <div className="composer">
      {web ? (
        <div className="scopes">
          {store.page ? <>
            <label className="small" title="打开后，每次提问时读取本页文字和选中内容并发给 LLM。按网站记住"><input type="checkbox" checked={pageOn} onChange={() => void store.togglePage()} /> 带上本页</label>
            <span className="where ellipsis" title={store.page.url}>{store.page.title || s.site}</span>
            {webPage && <PageTranslate busy={busy} />}
          </> : <span className="where">本页不支持读取内容</span>}
          {(quicks.length > 0 || folded) && <span className="end"><button className="fold" aria-expanded={!folded} title={folded ? '展开快捷按钮' : '收起快捷按钮'} onClick={() => store.setPrefs({ bottomCollapsed: !folded })}>{folded ? '▴ 展开' : '▾ 收起'}</button></span>}
        </div>
      ) : <>
        <div className="scopes" role="group" aria-label="提问范围">
          {(Object.keys(SCOPE_NAMES) as Scope[]).filter((k) => k !== 'selection' || avail(k)).map((k) => (
            <button key={k} className="scope" aria-pressed={scope === k} disabled={!avail(k)} onClick={() => { store.scopeMode = store.scopeMode === k ? 'auto' : k; store.emit(); }}>{SCOPE_NAMES[k]}</button>
          ))}
          <span className="end">
            {loc && scope !== 'mr' && <button className="scope" aria-pressed={!!store.pinned} title="固定后，滚动页面不会改变提问范围" onClick={() => { store.pinned = store.pinned ? null : store.loc; store.emit(); }}>{store.pinned ? '已固定' : '固定'}</button>}
            <button className="fold" aria-expanded={!folded} title={folded ? '展开快捷按钮' : '收起快捷按钮'} onClick={() => store.setPrefs({ bottomCollapsed: !folded })}>{folded ? '▴ 展开' : '▾ 收起'}</button>
          </span>
        </div>
        <div className="line">
          <div className="where ellipsis" title={info?.label}>{scope === 'mr' ? '针对整个 MR 提问' : info?.label}</div>
          {cur && <label className="small" title={cur.path}><input type="checkbox" checked={viewState(s.index!, s.review, cur) === 'viewed'} onChange={(e) => store.setViewed(s, [cur], e.target.checked)} /> 已看完此文件</label>}
        </div>
      </>}
      {(skills.length > 0 || files.length > 0 || auto.length > 0) && (
        <div className="picks">
          {skills.map((x) => <button key={x.id} className="pick" title="点击移除" aria-label={`移除 SKILL ${x.name}`} onClick={() => setSkills(skills.filter((y) => y !== x))}>/{x.name} ×</button>)}
          {files.map((f) => <button key={f.path} className="pick" title={`${f.path}\n点击移除`} aria-label={`移除文件 ${f.path}`} onClick={() => setFiles(files.filter((y) => y !== f))}>@{base(f.path)} ×</button>)}
          {auto.map((x) => <span key={x.id} className="pick auto" title={`${x.description}\n按文件路径自动生效，可在设置中关闭`}>自动：{x.name}</span>)}
        </div>
      )}
      {images.length > 0 && <>
        <Thumbs images={images} onRemove={(i) => setImages(images.filter((_, n) => n !== i))} />
        {!store.llm?.multimodal && <div className="err small">当前模型未勾选「支持图片」，发送时将忽略图片。</div>}
      </>}
      <div className="input">
        {menu && (items.length > 0 || menu.kind === '/') && (
          <ul className="menu" role="listbox" id="crc-menu" aria-label={menu.kind === '/' ? 'SKILL' : '文件'}>
            {items.map((x, i) => (
              <li key={x.key} id={`crc-opt-${i}`} role="option" aria-selected={i === at} ref={i === at ? (e) => { e?.scrollIntoView({ block: 'nearest' }); } : undefined}
                onMouseDown={(e) => { e.preventDefault(); choose(i); }}><b>{x.title}</b> <span className="dim">{x.sub}</span></li>
            ))}
            {!items.length && <li className="dim">{store.config.skills.length ? '没有匹配的 SKILL' : '还没有 SKILL，可在设置中添加'}</li>}
          </ul>
        )}
        <textarea ref={box} rows={2} value={text} placeholder={web ? '输入问题，/ 选择 SKILL，可粘贴图片' : '输入问题，/ 选择 SKILL，@ 选择文件，可粘贴图片'} aria-label="问题" title="Enter 发送，Shift+Enter 换行"
          aria-expanded={!!menu && items.length > 0} aria-controls="crc-menu" aria-activedescendant={menu && items.length ? `crc-opt-${at}` : undefined}
          onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart); setClosed(false); setActive(0); }}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
            // 从表格等处复制时同时带有文字和截图，以文字为准
            if (!pasted.length || e.clipboardData.getData('text/plain')) return;
            e.preventDefault();
            void addImages(pasted);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onBlur={() => setClosed(true)} onFocus={() => setClosed(false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (menu && items.length) {
              const n = items.length;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); return setActive((at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n); }
              if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { e.preventDefault(); return choose(at); }
            }
            if (menu && e.key === 'Escape') { e.preventDefault(); return setClosed(true); }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
          }} />
        {inline && action}
      </div>
      {!inline && <div className="bar">
        <div className="quick">
          {quicks.map((q) => <button key={q.name} disabled={busy} onClick={() => quick(q.q)}>{q.name}</button>)}
          {webPage && <button disabled={busy} title="根据本页题目给出答案，始终带上本页内容" onClick={() => store.answerPage()}>答题</button>}
          {!web && <button disabled={busy} title="说明改动意图、建议阅读顺序和重点" onClick={() => store.guide()}>生成导读</button>}
          {!!s.refs?.length && <button disabled={busy} title="逐条核对参考资料中的要求" onClick={() => store.ask(COMPARE_PROMPT, { scope: 'mr', noJump: true, title: '需求对照' })}>需求对照</button>}
        </div>
        {action}
      </div>}
    </div>
  );
}
