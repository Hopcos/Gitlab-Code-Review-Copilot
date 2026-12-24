import { TARGET_NAMES, detectTarget, type Target } from '../../lib/translate';
import { CopyButton, Md } from './Answer';
import { store } from './store';

export function Translate() {
  const t = store.translation, llms = store.config.llms;
  const chosen = llms.some((l) => l.id === store.prefs.translateLlm) ? store.prefs.translateLlm! : '';
  const auto = t.source.trim() ? TARGET_NAMES[detectTarget(t.source)] : '';
  return (
    <div className="translate">
      <textarea className="src" value={t.source} aria-label="原文" placeholder="输入或粘贴原文。单个词语会给出详细解释和读音" onChange={(e) => store.setTranslation({ source: e.target.value })}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); void store.translate(); } }} />
      <div className="row">
        <select aria-label="目标语言" value={t.target} onChange={(e) => store.setTranslation({ target: e.target.value as Target })}>
          <option value="auto">自动{auto && `（${auto.replace(/（.*）/, '')}）`}</option>
          <option value="zh">译成中文</option>
          <option value="en">译成英文</option>
        </select>
        <select aria-label="翻译模型" value={chosen} onChange={(e) => store.setPrefs({ translateLlm: e.target.value })}>
          <option value="">跟随当前模型</option>
          {llms.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        {t.busy ? <button className="primary" onClick={() => store.stopTranslate()}>停止</button> : <button className="primary" disabled={!t.source.trim()} title="Ctrl+Enter" onClick={() => void store.translate()}>翻译</button>}
      </div>
      <div className="out" aria-label="译文" role="region">
        {t.error && <p className="err" role="alert">{t.error}</p>}
        {t.busy && !t.output && <p className="dim">正在翻译</p>}
        {t.output ? <Md text={t.output} /> : !t.busy && !t.error && <p className="dim">译文显示在这里。提示词可在设置中修改。</p>}
      </div>
      {t.output && !t.busy && <div className="row"><CopyButton text={() => t.output} label="复制译文" /></div>}
      {store.history.length > 0 && (
        <details className="history" open>
          <summary>最近翻译（{store.history.length}）</summary>
          <ul aria-label="翻译历史">
            {store.history.map((h) => (
              <li key={`${h.target}:${h.source}`}>
                <button aria-current={h.source === t.source && h.output === t.output} title={h.source.slice(0, 500)} onClick={() => store.recall(h)}>
                  <span>{h.source.slice(0, 200)}</span><span className="dim">{h.output.slice(0, 200)}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
