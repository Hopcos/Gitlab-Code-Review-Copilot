import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { store } from './store';

const MAX_SIDE = 1568, PNG_LIMIT = 500_000;
/** 缩小并压缩粘贴的图片：对话记录只能保存在约 10MB 的内存存储中。 */
export async function readImage(file: Blob): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bmp.width * k)); canvas.height = Math.max(1, Math.round(bmp.height * k));
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height); // JPEG 没有透明度
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const png = canvas.toDataURL('image/png');
  return png.length <= PNG_LIMIT ? png : canvas.toDataURL('image/jpeg', 0.85);
}

export function Thumbs({ images, onRemove }: { images: string[]; onRemove?: (i: number) => void }) {
  return (
    <div className="thumbs">
      {images.map((src, i) => (
        <span className="thumb" key={i}>
          <button type="button" aria-label={`查看图片 ${i + 1}`} title="点击放大" onClick={() => store.view(images, i)}><img src={src} alt={`图片 ${i + 1}`} /></button>
          {onRemove && <button type="button" className="x" aria-label={`移除图片 ${i + 1}`} onClick={() => onRemove(i)}>×</button>}
        </span>
      ))}
    </div>
  );
}

const clamp = (v: number) => Math.min(8, Math.max(0.2, v));
function Viewer({ images, start }: { images: string[]; start: number }) {
  const [i, setI] = useState(start);
  const [zoom, setZoom] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const reset = () => { setZoom(1); setPos({ x: 0, y: 0 }); };
  const go = (d: number) => { setI((v) => (v + d + images.length) % images.length); reset(); };
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    box.current?.focus();
    return () => back?.focus?.();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') store.view(null);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === '+' || e.key === '=') setZoom((z) => clamp(z * 1.25));
      else if (e.key === '-') setZoom((z) => clamp(z / 1.25));
      else if (e.key === '0') reset();
      else return;
      e.preventDefault();
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="查看图片" tabIndex={-1} ref={box}>
      <div className="viewer-bar">
        <button onClick={() => setZoom(clamp(zoom / 1.25))} aria-label="缩小">−</button>
        <button onClick={reset} title="恢复适应窗口">{Math.round(zoom * 100)}%</button>
        <button onClick={() => setZoom(clamp(zoom * 1.25))} aria-label="放大">＋</button>
        {images.length > 1 && <><button onClick={() => go(-1)} aria-label="上一张">‹</button><span>{i + 1}/{images.length}</span><button onClick={() => go(1)} aria-label="下一张">›</button></>}
        <button className="close" onClick={() => store.view(null)}>关闭 Esc</button>
      </div>
      <div className="stage"
        onWheel={(e) => setZoom((z) => clamp(e.deltaY < 0 ? z * 1.15 : z / 1.15))}
        onPointerDown={(e) => { if (e.target === e.currentTarget) return store.view(null); drag.current = { x: e.clientX - pos.x, y: e.clientY - pos.y }; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => { if (drag.current) setPos({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y }); }}
        onPointerUp={() => { drag.current = null; }}>
        <img src={images[i]} alt={`图片 ${i + 1}`} draggable={false} style={{ transform: `translate(${pos.x}px, ${pos.y}px) scale(${zoom})` }} />
      </div>
    </div>
  );
}
export function Lightbox() {
  useSyncExternalStore(store.subscribe, store.snapshot);
  const v = store.viewer;
  return v ? <Viewer images={v.images} start={v.index} /> : null;
}
