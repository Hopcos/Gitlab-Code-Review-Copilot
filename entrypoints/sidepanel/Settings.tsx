import { useEffect, useState } from 'react';
import { describeImport, importConfig, isPlaceholder, LLM_DEFAULTS, missingSecrets, newId, parseConfig, redact, type Config, type LlmConfig } from '../../lib/config';
import { streamChat, userContent } from '../../lib/llm';
import { McpSettings } from './McpSettings';
import { PromptSettings, SkillSettings } from './SkillSettings';
import { store } from './store';
import { errText, Field } from './ui';

function LlmForm({ init, onDone }: { init?: LlmConfig; onDone: () => void }) {
  const [v, set] = useState<LlmConfig>(init ?? { id: '', name: '', type: 'openai-compatible', baseUrl: '', model: '', apiKey: '', ...LLM_DEFAULTS });
  const [msg, setMsg] = useState('');
  const text = (k: 'name' | 'baseUrl' | 'model') => <input value={v[k]} onChange={(e) => set({ ...v, [k]: e.target.value })} />;
  const num = (k: 'contextWindow' | 'maxOutputTokens' | 'fullDiffTokens') => <input type="number" value={v[k]} onChange={(e) => set({ ...v, [k]: Number(e.target.value) })} />;
  const save = async () => {
    try {
      const cfg = store.config;
      const id = v.id || newId(v.name || v.model, cfg.llms.map((l) => l.id), 'llm');
      const item = { ...v, id };
      await store.saveConfig({ ...cfg, activeLlm: cfg.activeLlm || id, llms: init ? cfg.llms.map((l) => (l.id === init.id ? item : l)) : [...cfg.llms, item] });
      onDone();
    } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div className="card">
      <Field label="名称">{text('name')}</Field>
      <Field label="接口地址（OpenAI 兼容，通常以 /v1 结尾）">{text('baseUrl')}</Field>
      <Field label="模型">{text('model')}</Field>
      <Field label="密钥"><input type="password" autoComplete="off" value={isPlaceholder(v.apiKey) ? '' : v.apiKey} onChange={(e) => set({ ...v, apiKey: e.target.value })} /></Field>
      <Field label="总上下文（tokens，输入与输出合计）">{num('contextWindow')}</Field>
      <Field label="最大输出（tokens）">{num('maxOutputTokens')}</Field>
      <Field label="附上全部 diff 的上限（tokens，0 为始终按需读取）">{num('fullDiffTokens')}</Field>
      <label className="check"><input type="checkbox" checked={!!v.multimodal} onChange={(e) => set({ ...v, multimodal: e.target.checked })} /> 支持图片（多模态）</label>
      {!init && <p className="dim">长度默认值按 1M 上下文的模型设置，其他模型请核对，填得过大会导致请求报错。</p>}
      {msg && <p className="err" role="alert">{msg}</p>}
      <button className="primary" onClick={() => void save()}>保存</button> <button onClick={onDone}>取消</button>
    </div>
  );
}

/** 勾选了支持图片时，用一张纯红色图片确认模型确实能识别。 */
async function testLlm(l: LlmConfig): Promise<string> {
  const t = performance.now();
  let images: string[] = [];
  if (l.multimodal) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#ff0000'; g.fillRect(0, 0, 64, 64);
    images = [canvas.toDataURL('image/png')];
  }
  const r = await streamChat(l, { messages: [{ role: 'user', content: userContent(images.length ? '图片是什么颜色？只回答颜色。' : '只回复 OK', images) }], maxTokens: 2000, signal: AbortSignal.timeout(30_000) });
  const seen = !images.length || /红|red/i.test(r.content);
  return `连接正常，${Math.round(performance.now() - t)} ms${images.length ? (seen ? '，图片识别正常' : '，但模型没有认出测试图片') : ''}`;
}

function Stats() {
  const [n, set] = useState<Record<string, number> | null>(null);
  useEffect(() => { void store.stats().then(set); }, []);
  if (!n) return null;
  const judged = n.confirmed! + n.false!;
  return <p className="dim small">疑点统计（仅本机）：确认 {n.confirmed}，误报 {n.false}，待跟进 {n.todo}，待判断 {n.open}{judged > 0 && `；误报率 ${Math.round((n.false! / judged) * 100)}%`}</p>;
}

function Version() {
  const [msg, setMsg] = useState('');
  const m = chrome.runtime.getManifest();
  return (
    <section>
      <h2>版本</h2>
      <div className="row"><span>{m.version}</span>
        {m.update_url ? <button onClick={() => { setMsg('正在检查'); store.checkUpdate().then(setMsg, (e) => setMsg(errText(e))); }}>检查更新</button> : <span className="dim small">手动安装，不会自动更新</span>}
        {msg && <small role="status">{msg}</small>}</div>
    </section>
  );
}

function Share() {
  const copy = async (c: Config, msg: string) => { await navigator.clipboard.writeText(JSON.stringify(c, null, 2)); store.say(msg); };
  return (
    <section>
      <h2>分享配置</h2>
      <button className="primary" onClick={() => void copy(store.config, '已复制，内容包含密钥')}>复制配置（含密钥）</button>{' '}
      <button onClick={() => void copy(redact(store.config), '已复制，密钥已替换为占位符')}>复制为占位符</button>
    </section>
  );
}

function Import({ first }: { first: boolean }) {
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  let parsed: Config | null = null, err = '';
  if (text.trim()) try { parsed = parseConfig(text); } catch (e) { err = errText(e); }
  const changes = parsed ? describeImport(store.config, parsed) : [];
  const apply = async (mode: 'merge' | 'replace') => {
    try { await store.saveConfig(importConfig(store.config, parsed!, mode)); setText(''); setMsg(''); store.say('配置已导入'); } catch (e) { setMsg(errText(e)); }
  };
  return (
    <section>
      <h2>导入配置</h2>
      <textarea className="json" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} placeholder="粘贴同事分享的配置 JSON" aria-label="配置 JSON" />
      {(err || msg) && <p className="err" role="alert">{err || msg}</p>}
      {parsed && <ul className="changes">{changes.length ? changes.map((c) => <li key={c}>{c}</li>) : <li>与当前配置相同</li>}</ul>}
      {parsed && (first
        ? <button className="primary" onClick={() => void apply('replace')}>导入</button>
        : <><button className="primary" onClick={() => void apply('merge')}>合并到现有配置</button> <button onClick={() => void apply('replace')}>覆盖现有配置</button></>)}
    </section>
  );
}

function JsonEditor() {
  const [text, setText] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  if (text === null) return <section><h2>JSON</h2><p className="dim">直接编辑全部配置。内容会显示密钥。</p><button onClick={() => { setText(JSON.stringify(store.config, null, 2)); setMsg(''); }}>编辑 JSON</button></section>;
  return (
    <section>
      <h2>JSON</h2>
      <textarea className="json tall" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} aria-label="编辑配置 JSON" />
      {msg && <p className="err" role="alert">{msg}</p>}
      <button className="primary" onClick={async () => { try { await store.saveConfig(parseConfig(text)); setText(null); store.say('配置已保存'); } catch (e) { setMsg(errText(e)); } }}>保存</button>{' '}
      <button onClick={() => setText(null)}>取消</button>
    </section>
  );
}

export function Settings({ first }: { first: boolean }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, string>>({});
  const c = store.config, missing = missingSecrets(c);
  const test = async (key: string, fn: () => Promise<string>) => {
    setTests((t) => ({ ...t, [key]: '正在测试' }));
    let r: string;
    try { r = await fn(); } catch (e) { r = errText(e); }
    setTests((t) => ({ ...t, [key]: r }));
  };
  return (
    <div className="settings">
      {first && <p>先配置一个 LLM。可以粘贴同事分享的配置，也可以手动添加。</p>}
      {first && <Import first />}
      {missing.length > 0 && <p className="note">缺少密钥：{missing.join('、')}</p>}
      <section>
        <h2>LLM（同一时间启用一个）</h2>
        {c.llms.map((l) => edit === l.id ? <LlmForm key={l.id} init={l} onDone={() => setEdit(null)} /> : (
          <div className="item" key={l.id}>
            <label><input type="radio" name="llm" checked={l.id === c.activeLlm} onChange={() => void store.patch({ activeLlm: l.id })} /> {l.name}</label>
            <span className="dim ellipsis" title={l.baseUrl}>{l.model}</span>
            <button className="ghost" onClick={() => void test(l.id, () => testLlm(l))}>测试</button>
            <button className="ghost" onClick={() => setEdit(l.id)}>编辑</button>
            <button className="ghost" onClick={() => { if (confirm(`删除 LLM「${l.name}」？`)) { const llms = c.llms.filter((x) => x !== l); void store.patch({ llms, activeLlm: l.id === c.activeLlm ? llms[0]?.id ?? '' : c.activeLlm }); } }}>删除</button>
            {tests[l.id] && <small>{tests[l.id]}</small>}
          </div>
        ))}
        {edit === '' ? <LlmForm onDone={() => setEdit(null)} /> : <button onClick={() => setEdit('')}>添加 LLM</button>}
      </section>
      {!first && <>
        <McpSettings />
        <SkillSettings />
        <PromptSettings />
        <section>
          <h2>行为</h2>
          <label className="check"><input type="checkbox" checked={c.ui.autoJump} onChange={(e) => void store.patch({ ui: { ...c.ui, autoJump: e.target.checked } })} /> 针对整个 MR 提问后，自动跳到最相关的代码</label>
          <label className="check"><input type="checkbox" checked={c.ui.prewarm} onChange={(e) => void store.patch({ ui: { ...c.ui, prewarm: e.target.checked } })} /> 打开 MR 后预热，缩短首次提问的等待</label>
          <label className="check"><input type="checkbox" checked={c.ui.reviewFirst} onChange={(e) => void store.patch({ ui: { ...c.ui, reviewFirst: e.target.checked } })} /> 先人后 AI：检查整个 MR 得到的疑点，看完对应文件后才显示</label>
          <label className="field"><span>单次提问最多查找轮数（越大越能查全，耗时和用量也越多）</span>
            <input type="number" min={1} step={1} key={c.ui.maxRounds} defaultValue={c.ui.maxRounds} onBlur={(e) => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1) { if (n !== c.ui.maxRounds) void store.patch({ ui: { ...c.ui, maxRounds: n } }); } else e.target.value = String(c.ui.maxRounds); }} /></label>
          <Stats />
        </section>
        <Share />
        <Import first={false} />
        <JsonEditor />
        <Version />
      </>}
    </div>
  );
}
