import { memo, useMemo, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { extractCitations, plainCitations, type Citation } from '../../lib/citations';
import type { MrIndex } from '../../lib/mr';
import { store } from './store';

export function CopyButton({ text, label = '复制' }: { text: () => string; label?: string }) {
  const [ok, setOk] = useState(false);
  return <button className="ghost" onClick={async () => { await navigator.clipboard.writeText(text()); setOk(true); setTimeout(() => setOk(false), 1500); }}>{ok ? '已复制' : label}</button>;
}

function Cite({ c, stale }: { c: Citation; stale: boolean }) {
  const range = c.from === c.to ? c.from : `${c.from}-${c.to}`;
  const label = `${c.path.split('/').pop()}:${range}${c.old ? '（旧）' : ''}`;
  if (stale || !c.line) {
    const why = stale ? '该回答基于旧版本代码' : c.file ? '该行不在本 MR 的改动范围内，请自行核对' : '该文件不在本 MR 的改动中，请自行核对';
    return <span className="cite off" title={`${c.path}\n${why}`}>{label}{stale ? '' : ' 未验证'}</span>;
  }
  return <button className="cite" title={`${c.path}\n点击定位`} onClick={() => void store.goto(c)}>{label}</button>;
}
function Pre(props: ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  return <div className="pre"><CopyButton text={() => ref.current?.textContent ?? ''} /><pre ref={ref}>{props.children}</pre></div>;
}

/** 不渲染原始 HTML 和远程图片，避免借回答内容向外发送数据。 */
export const Answer = memo(function Answer({ text, index, stale }: { text: string; index: MrIndex; stale: boolean }) {
  const { md, list } = useMemo(() => { const r = extractCitations(index, text); return { md: r.text, list: r.list }; }, [index, text]);
  return (
    <div className="md">
      <Markdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => {
          const m = href?.match(/^#cite-(\d+)$/), c = m && list[+m[1]!];
          if (c) return <Cite c={c} stale={stale} />;
          return /^https?:/.test(href ?? '') ? <a href={href} title={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
        },
        img: ({ alt }) => <span className="dim">[图片：{alt || '未显示'}]</span>,
        pre: ({ children }) => <Pre>{children}</Pre>,
      }}>{md}</Markdown>
    </div>
  );
});
export const answerText = plainCitations;
