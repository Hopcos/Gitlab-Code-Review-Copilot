// 用模拟 GitLab + 真实 Chromium 运行插件。LLM / MCP 使用 crc-config.local.json 中的真实内网服务。
// 注意：模拟页面的结构是按 GitLab 已知结构编写的，不能替代在真实 GitLab 上的验证。
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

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
const page = (scene) => `<!doctype html><title>MR</title><style>body{margin:0}diff-file{display:block;margin-bottom:16px}tr{height:20px}.rd-diff-file[data-virtual]{content-visibility:auto;contain-intrinsic-size:auto 100px}</style><body>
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
  d.innerHTML='<article class="rd-diff-file" data-virtual="x"><details data-file-body '+(has('viewed')&&f===files[0]?'':'open')+'><summary></summary>'
    +(closed?'<button data-click="showChanges">Show changes</button>':body(f))+'</details></article>';
  const b=d.querySelector('[data-click]');if(b)b.onclick=()=>setTimeout(()=>d.replaceWith(make(f,true)),200);return d}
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

const server = createServer({ key: readFileSync(join(tmp, 'k.pem')), cert: readFileSync(join(tmp, 'c.pem')) }, (req, res) => {
  const u = new URL(req.url, 'https://gitlab.example.com');
  const json = (d, h = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(d)); };
  if (u.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': '_gitlab_session=t; path=/; Secure; HttpOnly; SameSite=None' }); return res.end('ok'); }
  if (!u.pathname.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(u.searchParams.get('scene'))); }
  if (!/_gitlab_session=t/.test(req.headers.cookie ?? '')) { res.writeHead(401); return res.end('{}'); }
  const pageNo = +(u.searchParams.get('page') ?? 1), per = +(u.searchParams.get('per_page') ?? 20);
  const list = (a) => json(a.slice((pageNo - 1) * per, pageNo * per), { 'x-total': a.length, 'x-next-page': pageNo * per < a.length ? pageNo + 1 : '' });
  if (u.pathname.endsWith('/user')) return json({ id: 1 });
  if (u.pathname.endsWith('/version')) return json({ version: 'mock' });
  if (u.pathname.endsWith('/diffs')) return list(files);
  if (/\/(discussions|commits|pipelines|versions)$/.test(u.pathname)) return list([{}]);
  if (u.pathname.endsWith('/demo%2Forder-service/merge_requests/1')) return json({ diff_refs: { head_sha: 'x' } });
  res.writeHead(404); res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const ext = resolve('.output/chrome-mv3');
const ctx = await chromium.launchPersistentContext(join(tmp, 'profile'), {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--ignore-certificate-errors',
    `--host-resolver-rules=MAP gitlab.example.com:443 127.0.0.1:${server.address().port}`],
});
let code = 1;
try {
  mark(`Chromium ${ctx.browser()?.version() ?? ''} 已启动`);
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 10_000 }));
  const id = new URL(sw.url()).host;
  const login = await ctx.newPage();
  await login.goto('https://gitlab.example.com/login');
  const runScene = async (scene, pageOnly) => {
    const mr = await ctx.newPage();
    await mr.goto(`https://gitlab.example.com/demo/order-service/-/merge_requests/1/diffs?scene=${scene}`);
    const tabId = await sw.evaluate(async (s) => (await chrome.tabs.query({})).find((t) => t.url?.endsWith('scene=' + s))?.id, scene);
    const panel = await ctx.newPage();
    panel.on('pageerror', (e) => console.log('pageerror', e.message));
    await panel.goto(`chrome-extension://${id}/sidepanel.html?tabId=${tabId}${pageOnly ? '&pageOnly' : ''}`);
    await panel.locator('#cfg summary').click();
    await panel.fill('#json', readFileSync('crc-config.local.json', 'utf8'));
    await panel.click('#save');
    await panel.waitForFunction(() => document.querySelector('#msg').textContent === '配置已保存');
    await panel.click('#run');
    await panel.waitForFunction(() => document.querySelector('#run').disabled === false, null, { timeout: 100_000 });
    const rows = await panel.locator('#list li').evaluateAll((e) => e.map((x) => [x.className, x.textContent]));
    const done = await panel.evaluate(() => document.body.dataset.done === '1');
    const jumps = rows.filter(([, t]) => t.includes('行跳转'));
    const ok = done && jumps.length === 5 && rows.every(([c]) => c === 'ok') && (pageOnly || rows.length >= 13);
    mark(`场景 ${scene}：${ok ? '通过' : '未通过'}\n` + rows.map(([, t]) => '    ' + t).join('\n'));
    return ok;
  };
  // 各场景互不依赖，并行执行；只有一个场景访问真实 LLM / MCP
  const oks = await Promise.all(Object.keys(SCENES).map((s, i) => runScene(s, i > 0)));
  code = oks.every(Boolean) ? 0 : 1;
} finally {
  await ctx.close();
  mark('浏览器已关闭');
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(code ? 'E2E 未全部通过' : 'E2E 全部通过');
process.exit(code);
