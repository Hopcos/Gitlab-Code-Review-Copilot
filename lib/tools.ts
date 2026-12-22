import { annotateLines } from './diff';
import type { ToolDef } from './llm';
import { findFileByPath, type MrIndex } from './mr';

const def = (name: string, description: string, properties: object, required: string[] = []): ToolDef =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });

export const TOOLS: ToolDef[] = [
  def('search_diff', '在本 MR 的 diff 中查找文本（不区分大小写，非正则），返回匹配行及位置。', { query: str('要查找的文本') }, ['query']),
  def('read_diff', '读取本 MR 中某个文件的 diff。', { path: str('文件完整路径') }, ['path']),
  def('read_file', '读取仓库中某个文件的完整内容，可以是未改动的文件。用于查看 diff 之外的上下文。', {
    path: str('文件完整路径'), version: { type: 'string', enum: ['after', 'before'], description: '改动后（默认）或改动前' },
    start_line: int('起始行，默认 1'), end_line: int('结束行，单次最多 800 行'),
  }, ['path']),
  def('get_discussions', '读取本 MR 已有的讨论。', { path: str('只看某个文件的讨论，可省略') }),
];
export const TOOL_NAMES: Record<string, string> = { record_findings: '记录疑点', search_diff: '搜索 diff', read_diff: '读取 diff', read_file: '读取文件', get_discussions: '读取讨论' };

const LIMIT = 60_000;
const cut = (s: string) => (s.length > LIMIT ? s.slice(0, LIMIT) + '\n…（内容过长，已截断）' : s);
export type ReadFile = (projectId: number, path: string, sha: string) => Promise<{ status: number; text: string }>;

export async function runTool(ix: MrIndex, readFile: ReadFile, name: string, a: Record<string, unknown>): Promise<string> {
  const path = String(a.path ?? '').trim();
  switch (name) {
    case 'search_diff': {
      const q = String(a.query ?? '').toLowerCase();
      if (!q.trim()) return '错误：query 不能为空';
      const hits: string[] = [];
      let total = 0;
      for (const f of ix.files) for (const l of f.lines) {
        if (!l.text.toLowerCase().includes(q)) continue;
        if (++total <= 80) hits.push(`${f.path} ${annotateLines([l]).slice(0, 300)}`);
      }
      return total ? `共 ${total} 处${total > 80 ? '，仅列出前 80 处' : ''}：\n${hits.join('\n')}` : '没有匹配。可用 read_file 查看未改动的代码。';
    }
    case 'read_diff': {
      const f = findFileByPath(ix, path);
      if (!f) return `错误：本 MR 没有改动 ${path}`;
      return f.lines.length ? cut(`${f.path}\n${annotateLines(f.lines)}`) : `${f.path} 没有可用 diff，请改用 read_file。`;
    }
    case 'read_file': {
      if (!path) return '错误：path 不能为空';
      const before = a.version === 'before';
      const f = findFileByPath(ix, path);
      const p = f ? (before ? f.old_path : f.new_path) : path;
      const r = await readFile(before ? ix.targetProjectId : ix.sourceProjectId, p, before ? ix.baseSha : ix.headSha);
      if (r.status === 404) return `错误：文件不存在：${p}`;
      if (r.status !== 200) return `错误：读取失败，HTTP ${r.status}`;
      if (r.text.slice(0, 8000).includes('\0')) return '错误：这是二进制文件';
      const lines = r.text.split(/\r?\n/);
      const from = Math.max(1, Math.trunc(Number(a.start_line)) || 1);
      const to = Math.min(lines.length, Math.trunc(Number(a.end_line)) || Infinity, from + 799);
      if (from > lines.length) return `错误：文件只有 ${lines.length} 行`;
      return cut(`${p}（第 ${from}-${to} 行，共 ${lines.length} 行）\n${lines.slice(from - 1, to).map((l, i) => `${from + i}| ${l}`).join('\n')}`);
    }
    case 'get_discussions': {
      const ds = path ? ix.discussions.filter((d) => d.path === path) : ix.discussions;
      if (!ds.length) return '没有讨论。';
      return cut(ds.map((d) => `[${d.resolved == null ? '普通评论' : d.resolved ? '已解决' : '未解决'}]${d.path ? ` ${d.path}:${d.line ?? ''}` : ''}\n${d.notes.map((n) => `${n.author}：${n.body}`).join('\n')}`).join('\n\n'));
    }
  }
  return `错误：未知工具 ${name}`;
}
