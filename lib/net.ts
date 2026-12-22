/** 唯一网络出口：只允许访问该服务自己的 origin，且拒绝重定向。 */
export function createFetcher(baseUrl: string, headers: Record<string, string> = {}, credentials: RequestCredentials = 'omit') {
  const origin = new URL(baseUrl).origin;
  return (url: string, init: RequestInit = {}) => {
    if (new URL(url).origin !== origin) throw new Error('已阻止：请求地址不属于该服务');
    return fetch(url, {
      ...init, credentials, redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { ...headers, ...(init.headers as Record<string, string>) },
    });
  };
}
export type Fetcher = ReturnType<typeof createFetcher>;

/** 解析 SSE，逐条产出 data 内容；提前退出时会中断连接。 */
export async function* sseData(res: Response): AsyncGenerator<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += done ? dec.decode() + '\n' : dec.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop()!;
      for (const l of lines) if (l.startsWith('data:')) yield l.slice(5).trimStart();
      if (done) return;
    }
  } finally { reader.cancel().catch(() => {}); }
}
