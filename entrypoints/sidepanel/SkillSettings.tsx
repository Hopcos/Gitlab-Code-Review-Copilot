import { useEffect, useState } from 'react';
import { TRANSLATE_PROMPT } from '../../lib/prompts';
import { newId, type SkillConfig } from '../../lib/config';
import { globMatch } from '../../lib/skills';
import { store } from './store';
import { errText, Field } from './ui';

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

function SkillForm({ init, onDone }: { init?: SkillConfig; onDone: () => void }) {
  const [v, set] = useState({ name: init?.name ?? '', description: init?.description ?? '', instructions: init?.instructions ?? '', match: init?.match.join('\n') ?? '', tools: init?.tools.join('\n') ?? '' });
  const [msg, setMsg] = useState('');
  const files = store.current?.index?.files ?? [], globs = lines(v.match);
  const hit = files.filter((f) => globs.some((g) => globMatch(g, f.path))).length;
  const save = async () => {
    try {
      if (!v.name.trim()) throw new Error('请填写名称');
      if (!v.instructions.trim()) throw new Error('请填写指令');
      const list = store.config.skills;
      const item: SkillConfig = { enabled: true, ...init, id: init?.id ?? newId(v.name, list.map((s) => s.id), 'skill'), name: v.name.trim(), description: v.description.trim(), instructions: v.instructions, match: globs, tools: lines(v.tools) };
      await store.patch({ skills: init ? list.map((s) => (s.id === init.id ? item : s)) : [...list, item] });
      onDone();
    } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div className="card">
      <Field label="名称"><input value={v.name} onChange={(e) => set({ ...v, name: e.target.value })} /></Field>
      <Field label="用途"><input value={v.description} onChange={(e) => set({ ...v, description: e.target.value })} /></Field>
      <Field label="指令"><textarea rows={7} value={v.instructions} placeholder={'例如：\n检查创建订单的代码是否幂等：\n1. 是否有唯一业务单号\n2. 重试时是否会重复下单'} onChange={(e) => set({ ...v, instructions: e.target.value })} /></Field>
      <Field label="自动生效的文件（每行一个，如 **/order/** 或 *.sql；留空则只能用 / 手动选择）"><textarea rows={3} value={v.match} onChange={(e) => set({ ...v, match: e.target.value })} /></Field>
      {globs.length > 0 && files.length > 0 && <p className="dim small">匹配当前 MR 中的 {hit} 个文件</p>}
      <Field label="建议使用的工具（每行一个，可留空）"><textarea rows={2} value={v.tools} onChange={(e) => set({ ...v, tools: e.target.value })} /></Field>
      {msg && <p className="err" role="alert">{msg}</p>}
      <button className="primary" onClick={() => void save()}>保存</button> <button onClick={onDone}>取消</button>
    </div>
  );
}

export function SkillSettings() {
  const [edit, setEdit] = useState<string | null>(null);
  const list = store.config.skills;
  return (
    <section>
      <h2>SKILL</h2>
      {list.map((k) => edit === k.id ? <SkillForm key={k.id} init={k} onDone={() => setEdit(null)} /> : (
        <div className="item" key={k.id}>
          <label><input type="checkbox" checked={k.enabled} onChange={(e) => void store.patch({ skills: list.map((x) => (x.id === k.id ? { ...x, enabled: e.target.checked } : x)) })} /> {k.name}</label>
          <span className="dim ellipsis" title={k.description}>{k.match.length ? k.match.join('、') : '手动选择'}</span>
          <button className="ghost" onClick={() => setEdit(k.id)}>编辑</button>
          <button className="ghost" onClick={() => { if (confirm(`删除 SKILL「${k.name}」？`)) void store.patch({ skills: list.filter((x) => x.id !== k.id) }); }}>删除</button>
        </div>
      ))}
      {edit === '' ? <SkillForm onDone={() => setEdit(null)} /> : <button onClick={() => setEdit('')}>添加 SKILL</button>}
    </section>
  );
}

export function PromptSettings() {
  const p = store.config.prompts;
  const [text, setText] = useState(p.system);
  const [chat, setChat] = useState(p.chat);
  const dirty = text !== p.system || chat !== p.chat;
  const [tr, setTr] = useState(p.translate);
  useEffect(() => setTr(p.translate), [p.translate]);
  const saveTr = (translate: string) => void store.patch({ prompts: { ...store.config.prompts, translate } }).then(() => { setTr(store.config.prompts.translate); store.say('翻译提示词已保存'); });
  return (
    <section>
      <h2>提示词</h2>
      <Field label="MR 审阅补充要求（附加在内置提示词之后，用于 Merge Request 页面的对话）"><textarea rows={4} value={text} placeholder="例如：后端使用 TypeScript；金额一律用整数分表示。" onChange={(e) => setText(e.target.value)} /></Field>
      <Field label="通用会话补充要求（附加在内置提示词之后，用于其他页面的对话）"><textarea rows={4} value={chat} placeholder="例如：回答尽量简短；总结页面时按结论、风险、待办分组。" onChange={(e) => setChat(e.target.value)} /></Field>
      <Field label="回答语言"><select value={p.language} onChange={(e) => void store.patch({ prompts: { ...p, language: e.target.value } })}><option value="zh-CN">简体中文</option><option value="en">English</option>{!['zh-CN', 'en'].includes(p.language) && <option>{p.language}</option>}</select></Field>
      {dirty && <><button className="primary" onClick={() => void store.patch({ prompts: { ...store.config.prompts, system: text, chat } }).then(() => store.say('提示词已保存'))}>保存</button> <button onClick={() => { setText(p.system); setChat(p.chat); }}>取消</button></>}
      <Field label="翻译提示词（{{target}} 会换成目标语言）"><textarea rows={8} value={tr} onChange={(e) => setTr(e.target.value)} /></Field>
      <div className="row">
        {tr !== p.translate && <><button className="primary" onClick={() => saveTr(tr)}>保存翻译提示词</button><button onClick={() => setTr(p.translate)}>取消</button></>}
        {p.translate !== TRANSLATE_PROMPT && <button className="ghost" onClick={() => saveTr(TRANSLATE_PROMPT)}>恢复默认</button>}
      </div>
    </section>
  );
}
