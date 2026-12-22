import { useState } from 'react';
import { isPlaceholder, newId, type McpConfig } from '../../lib/config';
import { setToolMode, toolKind, toolMode, type ToolMode } from '../../lib/mcp';
import { store } from './store';
import { errText, Field } from './ui';

function McpForm({ init, onDone }: { init?: McpConfig; onDone: () => void }) {
  const [name, setName] = useState(init?.id ?? '');
  const [url, setUrl] = useState(init?.url ?? '');
  const [headers, setHeaders] = useState<[string, string][]>(init ? Object.entries(init.headers ?? {}) : [['Authorization', '']]);
  const [msg, setMsg] = useState('');
  const edit = (i: number, j: 0 | 1, v: string) => setHeaders(headers.map((h, k) => (k === i ? (j ? [h[0], v] : [v, h[1]]) : h)));
  const save = async () => {
    try {
      const list = store.config.mcpServers;
      const kept = headers.filter(([k, v]) => k.trim() && v).map(([k, v]) => [k.trim(), v] as const);
      const item: McpConfig = { enabled: true, ...init, id: init?.id ?? newId(name, list.map((m) => m.id), 'mcp'), url, headers: Object.fromEntries(kept) };
      await store.saveConfig({ ...store.config, mcpServers: init ? list.map((m) => (m.id === init.id ? item : m)) : [...list, item] });
      onDone();
    } catch (e) { setMsg(errText(e)); }
  };
  return (
    <div className="card">
      <Field label="名称"><input value={name} disabled={!!init} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="地址（Streamable HTTP）"><input value={url} placeholder="http://主机:端口/mcp" onChange={(e) => setUrl(e.target.value)} /></Field>
      <div className="dim small">请求头</div>
      {headers.map(([k, v], i) => (
        <div className="pair" key={i}>
          <input value={k} aria-label="请求头名称" onChange={(e) => edit(i, 0, e.target.value)} />
          <input type="password" autoComplete="off" value={isPlaceholder(v) ? '' : v} aria-label={`${k || '请求头'} 的值`} placeholder={k === 'Authorization' ? 'Bearer …' : ''} onChange={(e) => edit(i, 1, e.target.value)} />
          <button className="ghost" onClick={() => setHeaders(headers.filter((_, j) => j !== i))}>移除</button>
        </div>
      ))}
      <button className="ghost" onClick={() => setHeaders([...headers, ['', '']])}>添加请求头</button>
      {msg && <p className="err" role="alert">{msg}</p>}
      <p><button className="primary" onClick={() => void save()}>保存</button> <button onClick={onDone}>取消</button></p>
    </div>
  );
}

function Tools({ id }: { id: string }) {
  const s = store.mcp.find((x) => x.config.id === id);
  if (!s || s.status !== 'ok') return null;
  const on = s.tools.filter((t) => toolMode(s.config, t) !== 'off').length;
  const set = (name: string, mode: ToolMode) => {
    const next = setToolMode(s.config, s.tools, name, mode);
    void store.patch({ mcpServers: store.config.mcpServers.map((m) => (m.id === id ? next : m)) });
  };
  return (
    <details className="tools">
      <summary>{s.tools.length} 个工具，已启用 {on} 个</summary>
      {s.tools.map((t) => {
        const kind = toolKind(t);
        return (
          <div className="tool" key={t.name}>
            <span className="ellipsis" title={t.description}>{t.name}{kind === 'mutate' && <em> 会修改数据</em>}</span>
            <select aria-label={`${t.name} 的权限`} value={toolMode(s.config, t)} onChange={(e) => set(t.name, e.target.value as ToolMode)}>
              <option value="off">关闭</option>
              <option value="confirm">每次确认</option>
              {kind !== 'mutate' && <option value="auto">免确认</option>}
            </select>
          </div>
        );
      })}
    </details>
  );
}

export function McpSettings() {
  const [edit, setEdit] = useState<string | null>(null);
  const list = store.config.mcpServers;
  const change = (id: string, p: Partial<McpConfig>) => void store.patch({ mcpServers: list.map((m) => (m.id === id ? { ...m, ...p } : m)) });
  return (
    <section>
      <h2>MCP（可同时启用多个）</h2>
      {list.map((m) => {
        if (edit === m.id) return <McpForm key={m.id} init={m} onDone={() => setEdit(null)} />;
        const s = store.mcp.find((x) => x.config.id === m.id);
        return (
          <div className="item" key={m.id}>
            <label><input type="checkbox" checked={m.enabled !== false} onChange={(e) => change(m.id, { enabled: e.target.checked })} /> {m.id}</label>
            <span className="dim ellipsis" title={m.url}>{m.url}</span>
            {s?.status === 'error' && <button className="ghost" onClick={() => { store.syncMcp(true); store.emit(); }}>重新连接</button>}
            <button className="ghost" onClick={() => setEdit(m.id)}>编辑</button>
            <button className="ghost" onClick={() => { if (confirm(`删除 MCP「${m.id}」？`)) void store.patch({ mcpServers: list.filter((x) => x.id !== m.id) }); }}>删除</button>
            {s?.status === 'loading' && <small>正在连接</small>}
            {s?.status === 'error' && <small className="err">{s.error}</small>}
            <Tools id={m.id} />
          </div>
        );
      })}
      {edit === '' ? <McpForm onDone={() => setEdit(null)} /> : <button onClick={() => setEdit('')}>添加 MCP</button>}
      <p className="dim small">查询类工具默认启用且免确认；会修改数据的工具默认关闭，启用后每次调用都要你确认。</p>
    </section>
  );
}
