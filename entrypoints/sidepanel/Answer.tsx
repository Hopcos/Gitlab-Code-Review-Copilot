import { memo, useMemo, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { extractCitations, plainCitations, type Citation } from '../../lib/citations';
import type { MrIndex } from '../../lib/mr';
import { Thumbs } from './Images';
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

/** 不渲染原始 HTML 和远程图片，避免借回答内容向外发送数据。内嵌的 data: 图片不发请求，可以显示。 */
export function Md({ text, cite }: { text: string; cite?: (i: number) => React.ReactNode }) {
  return (
    <div className="md">
      <Markdown remarkPlugins={[remarkGfm]} urlTransform={(url, key) => (key === 'src' && /^data:image\/(png|jpe?g|gif|webp);/i.test(url) ? url : defaultUrlTransform(url))} components={{
        a: ({ href, children }) => {
          const m = href?.match(/^#cite-(\d+)$/), c = m && cite?.(+m[1]!);
          if (c) return c;
          return /^https?:/.test(href ?? '') ? <a href={href} title={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
        },
        img: ({ src, alt }) => (typeof src === 'string' && src.startsWith('data:image/') ? <Thumbs images={[src]} /> : <span className="dim">[图片：{alt || '未显示'}]</span>),
        pre: ({ children }) => <Pre>{children}</Pre>,
      }}>{text}</Markdown>
    </div>
  );
}
export const Answer = memo(function Answer({ text, index, stale }: { text: string; index: MrIndex; stale: boolean }) {
  const { md, list } = useMemo(() => { const r = extractCitations(index, text); return { md: r.text, list: r.list }; }, [index, text]);
  return <Md text={md} cite={(i) => list[i] && <Cite c={list[i]} stale={stale} />} />;
});
export const answerText = plainCitations;
