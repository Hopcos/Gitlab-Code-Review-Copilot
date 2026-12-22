import { filePath, parseDiff, sha1, type DiffFile, type DiffLine } from './diff';
import { ApiError, getAll, getDiffs, mrPath, type ApiGet, type MrRef } from './gitlab';

export interface IndexedFile extends DiffFile { path: string; hash: string; lines: DiffLine[]; noise: boolean }
export interface MrIndex {
  ref: MrRef; title: string; description: string; author: string; source: string; target: string;
  headSha: string; baseSha: string; startSha: string; sourceProjectId: number; targetProjectId: number;
  files: IndexedFile[]; byHash: Map<string, IndexedFile>;
  commits: { title: string; message: string }[]; pipeline: string | null;
  discussions: Discussion[];
}
export interface Discussion { resolved: boolean | null; path?: string; line?: number; notes: { author: string; body: string }[] }

const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|packages\.lock\.json|composer\.lock|Cargo\.lock|go\.sum|poetry\.lock)$|\.(min\.(js|css)|map|snap|svg)$|(^|\/)(dist|node_modules)\//;

export async function loadHeadSha(get: ApiGet, ref: MrRef): Promise<string> {
  const r = await get(mrPath(ref));
  if (r.status !== 200) throw new ApiError(r.status, mrPath(ref));
  return r.data.diff_refs?.head_sha ?? r.data.sha;
}

export async function loadMr(get: ApiGet, ref: MrRef): Promise<MrIndex> {
  const base = mrPath(ref);
  // 讨论、提交、流水线属于辅助信息，失败时不影响主流程
  const soft = <T>(p: string) => getAll<T>(get, base + p, 100).catch(() => [] as T[]);
  const [mr, diffs, disc, commits, pipes] = await Promise.all([
    get(base), getDiffs(get, ref), soft<any>('/discussions'), soft<any>('/commits'),
    get(`${base}/pipelines?per_page=1`).catch(() => null),
  ]);
  if (mr.status !== 200) throw new ApiError(mr.status, base);
  const m = mr.data;
  const files = await Promise.all(diffs.files.map(async (f): Promise<IndexedFile> => {
    const path = filePath(f);
    return { ...f, path, hash: await sha1(path), lines: parseDiff(f.diff ?? ''), noise: !!f.generated_file || NOISE.test(path) };
  }));
  return {
    ref, title: m.title ?? '', description: m.description ?? '', author: m.author?.name ?? '', source: m.source_branch ?? '', target: m.target_branch ?? '',
    headSha: m.diff_refs?.head_sha ?? m.sha ?? '', baseSha: m.diff_refs?.base_sha ?? '', startSha: m.diff_refs?.start_sha ?? '',
    sourceProjectId: m.source_project_id ?? m.project_id, targetProjectId: m.target_project_id ?? m.project_id,
    files, byHash: new Map(files.map((f) => [f.hash, f])),
    commits: commits.map((c) => ({ title: c.title ?? '', message: c.message ?? '' })), pipeline: pipes?.data?.[0]?.status ?? null,
    discussions: disc.map((d): Discussion => {
      const notes = (d.notes ?? []).filter((n: any) => !n.system);
      const res = notes.filter((n: any) => n.resolvable);
      const pos = notes[0]?.position;
      return {
        resolved: res.length ? res.every((n: any) => n.resolved) : null, path: pos?.new_path ?? pos?.old_path, line: pos?.new_line ?? pos?.old_line ?? undefined,
        notes: notes.map((n: any) => ({ author: n.author?.name ?? '', body: n.body ?? '' })),
      };
    }).filter((d) => d.notes.length),
  };
}

export function findFileByPath(index: MrIndex, path: string): IndexedFile | undefined {
  const p = path.trim().replace(/^\.?\//, '');
  const exact = index.files.find((f) => f.path === p) ?? index.files.find((f) => f.old_path === p);
  if (exact || !p) return exact;
  const tail = index.files.filter((f) => f.path.endsWith('/' + p));
  return tail.length === 1 ? tail[0] : undefined; // 仅在唯一匹配时接受缩写路径
}
