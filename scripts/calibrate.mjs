// 校准 fullDiffTokens：测不同输入规模下的首包时间与引用行号准确率。
// 用法：node scripts/calibrate.mjs [--followup] [50000 200000 500000]
// --followup：每档再用相同 diff 追问一次，观察前缀缓存是否缩短首包时间。
// 各档依次请求（并行会互相影响延迟数据）；每档使用不同的随机前缀，避免命中缓存。
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

const cfg = JSON.parse(readFileSync('crc-config.local.json', 'utf8'));
const llm = cfg.llms.find((l) => l.id === cfg.activeLlm);
const followup = process.argv.includes('--followup');
const sizes = process.argv.slice(2).filter((a) => !a.startsWith('--')).map(Number);
if (!sizes.length) sizes.push(50_000, 200_000, 500_000);
const CHARS_PER_TOKEN = 3.2; // 仅用于拼装，实际用量以接口返回为准

const BUGS = [
  ['A', '扣减余额时先读后写，没有锁或事务，并发下会超扣', ['async function applyDebit(db, userId, amount) {', '  const row = await db.get(userId);', '  if (row.balance < amount) throw new Error("low");', '  await db.put(userId, { balance: row.balance - amount });', '}']],
  ['B', '调用失败后自动重试提交，但没有携带幂等标识，可能重复提交', ['async function submitWithRetry(client, payload) {', '  for (let i = 0; i < 3; i++) {', '    try { return await client.post("/orders", payload); } catch { /* again */ }', '  }', '}']],
  ['C', '把用户输入直接拼接进 SQL 语句', ['function findUser(conn, name) {', '  return conn.query("SELECT * FROM users WHERE name = \'" + name + "\'");', '}']],
  ['D', '分页循环的终止条件多算一页（页码从 0 开始）', ['async function loadPages(api, pageCount) {', '  const out = [];', '  for (let p = 0; p <= pageCount; p++) out.push(...(await api.page(p)));', '  return out;', '}']],
  ['E', '在日志中输出了用户的明文密码', ['function auditLogin(logger, form) {', '  logger.info("login attempt", form.username, form.password);', '}']],
  ['F', '定时器在组件销毁时没有清理，造成泄漏', ['function mountTicker(el, render) {', '  setInterval(() => render(el), 1000);', '  return () => el.remove();', '}']],
];

function* walk(dir) {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (/\.(ts|mts|js|mjs)$/.test(n) && !/\.min\./.test(n) && s.size > 1500 && s.size < 60_000) yield p;
  }
}
const pool = [...walk('node_modules')].filter((p) => !p.includes('chrome')); 

function build(target) {
  const budget = target * CHARS_PER_TOKEN;
  const files = [];
  let used = 0;
  for (let i = 0; used < budget && i < pool.length; i++) {
    const path = pool[(i * 37) % pool.length]; // 打散，避免全部来自同一个包
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    if (lines.some((l) => l.length > 400)) continue;
    files.push({ path: 'src/' + relative('node_modules', path).replaceAll('\\', '/'), lines });
    used += lines.reduce((n, l) => n + l.length + 8, 0);
  }
  const truth = {};
  BUGS.forEach(([id, , code], k) => {
    const f = files[Math.floor(((k + 0.5) / BUGS.length) * files.length)];
    let at = Math.floor(f.lines.length / 2);
    f.lines.splice(at, 0, ...code);
    truth[id] = { path: f.path, from: at + 1, to: at + code.length };
  });
  const text = files
    .map((f) => `### ${f.path}\n` + f.lines.map((l, i) => `+${i + 1}| ${l}`).join('\n'))
    .join('\n\n');
  return { text, truth, files: files.length };
}

async function run(size, { text, truth, files }, runId, again) {
  const question = BUGS.map(([id, d]) => `${id}: ${d}`).join('\n') + (again ? '\n请重新独立查找一遍。' : '');
  const body = {
    model: llm.model, stream: true, stream_options: { include_usage: true }, max_tokens: 8000,
    messages: [
      { role: 'system', content: `run ${runId}\n你是代码审查助手。diff 每行前的数字是新文件行号。` },
      { role: 'user', content: `${text}\n\n在以上 diff 中找出符合下列描述的函数，各只有一处。只输出 JSON：{"A":"路径:行号",...}\n${question}` },
    ],
  };
  const t0 = performance.now();
  const sec = () => +((performance.now() - t0) / 1000).toFixed(1);
  const r = { size, files, ...(again && { followup: true }) };
  try {
    const res = await fetch(llm.baseUrl + '/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(180_000),
      headers: { Authorization: `Bearer ${llm.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { ...r, error: `HTTP ${res.status} ${(await res.text()).slice(0, 300)}` };
    let buf = '', out = '';
    const dec = new TextDecoder();
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const parts = buf.split('\n'); buf = parts.pop();
      for (const l of parts) {
        if (!l.startsWith('data: ') || l.includes('[DONE]')) continue;
        const j = JSON.parse(l.slice(6));
        const d = j.choices?.[0]?.delta;
        if (d?.reasoning_content || d?.content) r.firstTokenSec ??= sec();
        if (d?.content) { r.firstAnswerSec ??= sec(); out += d.content; }
        if (j.usage) r.promptTokens = j.usage.prompt_tokens, r.cached = j.usage.prompt_tokens_details?.cached_tokens;
      }
    }
    r.totalSec = sec();
    const ans = JSON.parse(out.match(/\{[\s\S]*\}/)?.[0] ?? '{}');
    r.detail = Object.fromEntries(Object.entries(truth).map(([id, t]) => {
      const m = String(ans[id] ?? '').match(/^(.*?):(\d+)/);
      const okFile = m?.[1].trim() === t.path;
      return [id, okFile && +m[2] >= t.from && +m[2] <= t.to ? 'ok' : okFile ? `行号偏差 ${+m[2] - t.from}` : `错误: ${ans[id]}`];
    }));
    r.correct = Object.values(r.detail).filter((v) => v === 'ok').length + '/' + BUGS.length;
  } catch (e) { r.error = String(e); r.totalSec = sec(); }
  return r;
}

for (const s of sizes) {
  const input = build(s), id = randomUUID();
  console.log(JSON.stringify(await run(s, input, id, false)));
  if (followup) console.log(JSON.stringify(await run(s, input, id, true)));
}
