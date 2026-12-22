import type { DiffFile } from './diff';

export interface MrRef { origin: string; project: string; iid: string }

export function parseMrUrl(url: string): MrRef | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const m = u.pathname.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/|$)/);
  return m ? { origin: u.origin, project: decodeURIComponent(m[1]!), iid: m[2]! } : null;
}

export interface ApiResult<T = any> { status: number; data: T; next?: string | null; total?: string | null }
export type ApiGet = (path: string) => Promise<ApiResult>;

export const mrPath = (r: MrRef) => `/api/v4/projects/${encodeURIComponent(r.project)}/merge_requests/${r.iid}`;

export class ApiError extends Error {
  constructor(public status: number, path: string) { super(`HTTP ${status} ${path.replace(/^.*\/merge_requests\/\d+/, 'MR')}`); }
}

/** 读取全部分页：首页串行得到页数，其余页限制并发。 */
export async function getAll<T>(get: ApiGet, path: string, perPage = 30, concurrency = 4): Promise<T[]> {
  const url = (p: number) => `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${p}`;
  const page = async (p: number) => {
    const r = await get(url(p));
    if (r.status !== 200) throw new ApiError(r.status, path);
    return r;
  };
  const first = await page(1);
  const out: T[][] = [first.data];
  if (first.total) {
    const pages = Math.ceil(+first.total / perPage);
    let next = 2;
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(0, pages - 1)) }, async () => {
      while (next <= pages) { const p = next++; out[p - 1] = (await page(p)).data; }
    }));
  } else {
    for (let n = first.next; n;) { const r = await page(+n); out.push(r.data); n = r.next; }
  }
  return out.flat();
}

export async function getDiffs(get: ApiGet, r: MrRef): Promise<{ files: DiffFile[]; via: string }> {
  try {
    return { files: await getAll<DiffFile>(get, mrPath(r) + '/diffs'), via: '/diffs' };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
    const res = await get(mrPath(r) + '/changes'); // GitLab < 15.7
    if (res.status !== 200) throw new ApiError(res.status, mrPath(r) + '/changes');
    return { files: res.data.changes, via: '/changes' };
  }
}
