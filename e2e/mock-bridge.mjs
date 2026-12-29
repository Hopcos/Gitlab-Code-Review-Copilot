// 端到端测试用的假桥接程序：按 Native Messaging 的分帧方式与插件对话，不启动任何真实代理。
// 由 e2e/run.mjs 注册成测试专用主机名，插件在测试构建里也连这个名字，因此不会碰本机真实安装。
//
// 行为读自脚本文件（默认与本源文件同名的隐藏 JSON，可用 CRC_MOCK_BRIDGE 指定别的路径），
// 每条请求都重新读取，测试中途改脚本即可改变下一次回答：
//   { "answer": "…", "stream": true, "think": "…", "limited": false, "stopReason": "…",
//     "answers": [ {…}, {…} ],                       // 按提问次序给出多次回答（脚本改写后重新计数）
//     "tools": [{ "name": "search_diff", "args": {}, "echo": true }] }
// 收到的每条请求按行写入日志文件，测试据此检查插件实际发了什么。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Chrome 传给宿主的环境变量未必完整，路径默认放在源文件旁边，不依赖环境变量也能跑
const scriptPath = process.env.CRC_MOCK_BRIDGE ?? join(here, '.mock-bridge.json');
const logPath = process.env.CRC_MOCK_LOG ?? join(here, '.mock-bridge.log');
const statePath = `${scriptPath}.state`;

// 先把真正的 stdout 写入函数取出来，再屏蔽 process.stdout.write：
// 否则 console.log 一多出宿主就报错，但消息也发不出去了。
const write = process.stdout.write.bind(process.stdout);
const send = (obj) => {
  const b = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(b.length);
  try { write(Buffer.concat([head, b])); } catch { /* 插件已断开 */ }
};
process.stdout.write = () => true;

const record = (m) => { try { appendFileSync(logPath, JSON.stringify(m) + '\n'); } catch { /* 忽略 */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pending = new Map();
const cancelled = new Set();
let seq = 0;

/** 每次提问是一个新进程，提问序号记在状态文件里；脚本内容变了就重新计数。 */
function config(n) {
  let text = '';
  try { text = readFileSync(scriptPath, 'utf8'); } catch { return { answer: '模拟回答', tools: [] }; }
  let cfg;
  try { cfg = JSON.parse(text); } catch { return { answer: '模拟回答', tools: [] }; }
  const step = Array.isArray(cfg.answers) ? cfg.answers[Math.min(n, cfg.answers.length - 1)] : null;
  return { ...cfg, ...(step ?? {}) };
}

/** 只有真正提问才算一轮；open/close 只是会话开关。 */
function askNo() {
  let text = '';
  try { text = readFileSync(scriptPath, 'utf8'); } catch { /* 用默认脚本 */ }
  let st;
  try { st = JSON.parse(readFileSync(statePath, 'utf8')); } catch { st = null; }
  const n = st && st.script === text ? st.n : 0;
  try { writeFileSync(statePath, JSON.stringify({ script: text, n: n + 1 })); } catch { /* 忽略 */ }
  return n;
}

async function runAsk(m, cfg) {
  const h = m.h;
  const answer = cfg.answer ?? '模拟回答';
  // 与真桥接程序一致：正文靠 delta 送出，最后把累计内容作为回答返回
  let full = '';
  const delta = (text) => { full += text; send({ ev: 'delta', h, text }); };
  if (cfg.think) send({ ev: 'reason', h, text: cfg.think });
  for (const t of cfg.tools ?? []) {
    const id = t.id ?? 'a' + Math.random().toString(36).slice(2, 7);
    send({ ev: 'tool', h, id, name: t.name, args: t.args ?? {}, state: 'running' });
    // 与真桥接程序一致：发一条 call，等插件带同一个 rid 送回结果
    const rid = ++seq;
    const text = await new Promise((res) => {
      pending.set(rid, (r) => res(r?.error ? `错误：${r.error}` : String(r?.text ?? '')));
      send({ call: { rid, t: 'exec', h, id, name: t.name, args: t.args ?? {} } });
    });
    pending.delete(rid);
    send({ ev: 'tool', h, id, name: t.name, args: t.args ?? {}, state: text.startsWith('错误') ? 'error' : 'ok' });
    if (t.echo) delta(`查到：${text}\n`);
  }
  if (cfg.stream) for (const s of answer) { if (cancelled.has(h)) break; delta(s); await sleep(cfg.pace ?? 120); }
  else if (answer) delta(answer);
  return { text: full, stopReason: cancelled.has(h) ? 'cancelled' : (cfg.stopReason ?? 'end_turn'), limited: !!cfg.limited, model: cfg.model ?? 'haiku（模拟）', usage: cfg.usage ?? { totalTokens: 1234, inputTokens: 1000, cachedReadTokens: 200, outputTokens: 234 } };
}

async function dispatch(m) {
  record(m);
  if (m.t === 'exec-result') { pending.get(m.rid)?.(m); return; }
  if (m.t === 'cancel') { cancelled.add(m.h); return send({ id: m.id, ok: {} }); }
  if (m.t === 'close') { cancelled.delete(m.h); return send({ id: m.id, ok: {} }); }
  if (m.t === 'hello') return send({ id: m.id, ok: { protocol: '1', version: 'mock', host: scriptPath, hash: 'mock', status: { claude: { ready: true, missing: [], cliPath: '模拟', isolated: true }, codex: { ready: false, missing: ['适配器'], cliPath: '', isolated: true } } } });
  if (m.t === 'open') return send({ id: m.id, ok: { h: m.h, model: `${m.model || '默认'}（模拟）`, models: [{ value: 'haiku', name: 'Haiku 5.5' }] } });
  if (m.t !== 'ask') return send({ id: m.id, error: `模拟桥接程序不支持 ${String(m.t)}` });
  const cfg = config(askNo());
  cancelled.delete(m.h);
  try { send({ id: m.id, ok: await runAsk(m, cfg) }); } catch (e) { send({ id: m.id, error: e.message }); }
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    if (buf.length < 4) return;
    const n = buf.readUInt32LE(0);
    if (buf.length < 4 + n) return;
    const raw = buf.subarray(4, 4 + n).toString('utf8');
    buf = buf.subarray(4 + n);
    let m = null;
    try { m = JSON.parse(raw); } catch { /* 忽略坏帧 */ }
    if (m) void dispatch(m);
  }
});
