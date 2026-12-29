import { useEffect, useState } from 'react';
import { ACP_AGENT_NAMES, ACP_DEFAULTS, describeImport, importConfig, isAcp, isPlaceholder, llmAddress, LLM_DEFAULTS, missingSecrets, newId, parseConfig, redact, type AcpAgent, type Config, type LlmConfig } from '../../lib/config';
import { streamChat, userContent } from '../../lib/llm';
import { McpSettings } from './McpSettings';
import { PromptSettings, SkillSettings } from './SkillSettings';
import { store } from './store';
import { errText, Field } from './ui';

function LlmForm({ init, onDone }: { init?: LlmConfig; onDone: () => void }) {
  const start = init ?? { id: '', name: '', type: 'openai-compatible', baseUrl: '', model: '', apiKey: '', ...LLM_DEFAULTS };
  const [acp, setAcp] = useState(init ? isAcp(init) : false);
  const [agent, setAgent] = useState<AcpAgent>(init?.acp?.agent ?? 'claude');
  const [v, set] = useState<LlmConfig>(start);
  const [msg, setMsg] = useState('');
  const text = (k: 'name' | 'baseUrl' | 'model') => <input value={v[k]} onChange={(e) => set({ ...v, [k]: e.target.value })} />;
  const num = (k: 'contextWindow' | 'maxOutputTokens' | 'fullDiffTokens') => <input type="number" value={v[k]} onChange={(e) => set({ ...v, [k]: Number(e.target.value) })} />;
  /** 切换类型或代理时补上对应的默认长度，避免沿用另一类的数值。 */
  const pick = (next: boolean, a: AcpAgent = agent) => {
    setAcp(next); setAgent(a);
    set({ ...v, ...(next ? { name: v.name || ACP_AGENT_NAMES[a], ...ACP_DEFAULTS[a], acp: { agent: a } } : { name: v.name, ...LLM_DEFAULTS, acp: undefined }) });
  };
  const save = async () => {
    try {
      const cfg = store.config;
      const id = v.id || newId(v.name || (acp ? ACP_AGENT_NAMES[agent] : v.model), cfg.llms.map((l) => l.id), acp ? 'acp' : 'llm');
      const item: LlmConfig = { ...v, id, type: acp ? 'acp' : 'openai-compatible', ...(acp ? { acp: { agent }, baseUrl: '', apiKey: '' } : { acp: undefined }) };
      await store.saveConfig({ ...cfg, activeLlm: cfg.activeLlm || id, llms: init ? cfg.llms.map((l) => (l.id === init.id ? item : l)) : [...cfg.llms, item] });
      onDone();
    } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div className="card">
      <Field label="类型">
        <select value={acp ? 'acp' : 'http'} onChange={(e) => pick(e.target.value === 'acp')}>
          <option value="http">OpenAI 兼容接口</option>
          <option value="acp">本机代理（用订阅额度，无需 API Key）</option>
        </select>
      </Field>
      {acp && <>
        <Field label="代理">
          <select value={agent} onChange={(e) => pick(true, e.target.value as AcpAgent)}>
            {Object.entries(ACP_AGENT_NAMES).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
          </select>
        </Field>
        <Field label="模型（留空用代理自己的默认模型）">{text('model')}</Field>
        <p className="dim small">Claude 可填 haiku、sonnet、opus；Codex 可填 config.toml 里的模型名。模型名只需包含关键词，例如 haiku 会匹配「Haiku 5.5」。</p>
        <p className="note">使用前需安装本机桥接程序：保存后在设置页顶部点「下载安装脚本」，双击运行即可。Claude 侧只能调用本插件提供的工具，不能读写本机文件、执行命令或联网，其余权限请求一律拒绝；Codex 的只读沙箱能读取本机任意文件（与从哪个目录发起无关），电脑上有不能给模型看的数据时请勿使用 Codex 代理（详见 README）。</p>
      </>}
      <Field label="名称">{text('name')}</Field>
      {!acp && <>
        <Field label="接口地址（OpenAI 兼容，通常以 /v1 结尾）">{text('baseUrl')}</Field>
        <Field label="模型">{text('model')}</Field>
        <Field label="密钥"><input type="password" autoComplete="off" value={isPlaceholder(v.apiKey) ? '' : v.apiKey} onChange={(e) => set({ ...v, apiKey: e.target.value })} /></Field>
      </>}
      <Field label="总上下文（tokens，输入与输出合计）">{num('contextWindow')}</Field>
      <Field label="最大输出（tokens）">{num('maxOutputTokens')}</Field>
      <Field label="附上全部 diff 的上限（tokens，0 为始终按需读取）">{num('fullDiffTokens')}</Field>
      <label className="check"><input type="checkbox" checked={!!v.multimodal} onChange={(e) => set({ ...v, multimodal: e.target.checked })} /> 支持图片（多模态）</label>
      {!init && <p className="dim">{acp ? `代理按额度计费，默认少附 diff、按需读取；长度默认值 ${ACP_DEFAULTS[agent].contextWindow.toLocaleString()}，若你的套餐上限更低请改小。` : '长度默认值按 1M 上下文的模型设置，其他模型请核对，填得过大会导致请求报错。'}</p>}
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
  const r = await streamChat(l, { messages: [{ role: 'user', content: userContent(images.length ? '图片是什么颜色？只回答颜色。' : '只回复 OK', images) }], maxTokens: 2000, signal: AbortSignal.timeout(180_000) });
  if (!r.content.trim()) throw new Error(isAcp(l) ? '代理没有返回内容，请查看桥接程序日志（CRC_BRIDGE_DEBUG=1 从命令行启动 native\\host.mjs）' : 'LLM 没有返回内容，请重试');
  const seen = !images.length || /红|red/i.test(r.content);
  return `连接正常，${Math.round(performance.now() - t)} ms${images.length ? (seen ? '，图片识别正常' : '，但模型没有认出测试图片') : ''}`;
}

/** 本机代理的可用性：连不上桥接程序不算错误，只显示提示与一键安装。 */
function BridgeNote() {
  const hello = store.bridge;
  const ins = (
    <button className="primary" disabled={store.bridgeBusy} onClick={() => void store.downloadBridgeInstaller()}>
      {store.bridgeBusy ? '正在准备' : '下载安装脚本'}
    </button>
  );
  const re = <button onClick={() => void store.checkBridge()}>重新检测</button>;
  if (hello === undefined) return <p className="dim small">正在检查本机桥接程序…</p>;
  if (!hello) return (
    <div className="note">
      <p>未连上本机桥接程序。点「下载安装脚本」，双击运行下载好的脚本（会自动注册并安装缺失的适配器），然后回到这里点「重新检测」。</p>
      <p>{ins} {re}</p>
    </div>
  );
  const bad = Object.entries(hello.status).filter(([, s]) => !s.ready);
  if (!bad.length) return <p className="dim small">桥接程序 {hello.version}（{hello.hash}）已就绪，两个代理都可用。 {re}</p>;
  return (
    <div className="note">
      <p>桥接程序 {hello.version}：{bad.map(([a, s]) => `${ACP_AGENT_NAMES[a as AcpAgent]} 缺${s.missing.join('、')}`).join('；')}。重新运行一次安装脚本即可补上。</p>
      <p>{ins} {re}</p>
    </div>
  );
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
  const hasAcp = c.llms.some(isAcp);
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
        {hasAcp && <BridgeNote />}
        {c.llms.map((l) => edit === l.id ? <LlmForm key={l.id} init={l} onDone={() => setEdit(null)} /> : (
          <div className="item" key={l.id}>
            <label><input type="radio" name="llm" checked={l.id === c.activeLlm} onChange={() => void store.patch({ activeLlm: l.id })} /> {l.name}</label>
            <span className="dim ellipsis" title={llmAddress(l)}>{isAcp(l) ? `${ACP_AGENT_NAMES[l.acp?.agent ?? 'claude']}${l.model ? ` · ${l.model}` : ''}` : l.model}</span>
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
