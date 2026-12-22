/** 把 Jira / Confluence 的富文本转成供 LLM 阅读的纯文本。结果只作为文本使用，不会渲染为 HTML。 */
const tidy = (s: string) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

export const isAdf = (v: unknown): v is { type: 'doc'; content?: unknown[] } => !!v && typeof v === 'object' && (v as any).type === 'doc' && Array.isArray((v as any).content);

/** Atlassian Document Format（JSON） */
export function adfToText(doc: unknown): string {
  const kids = (n: any, sep = ''): string => (n.content ?? []).map((c: any) => walk(c)).join(sep);
  const indent = (s: string) => s.trim().replace(/\n/g, '\n  ');
  const walk = (n: any): string => {
    if (!n || typeof n !== 'object') return '';
    switch (n.type) {
      case 'text': { const href = n.marks?.find((m: any) => m.type === 'link')?.attrs?.href; return href && href !== n.text ? `${n.text}（${href}）` : n.text ?? ''; }
      case 'hardBreak': return '\n';
      case 'paragraph': return kids(n) + '\n';
      case 'heading': return `\n${'#'.repeat(n.attrs?.level ?? 1)} ${kids(n)}\n`;
      case 'bulletList': case 'taskList': return (n.content ?? []).map((c: any) => `- ${indent(walk(c))}\n`).join('');
      case 'orderedList': return (n.content ?? []).map((c: any, i: number) => `${(n.attrs?.order ?? 1) + i}. ${indent(walk(c))}\n`).join('');
      case 'codeBlock': return `\n\`\`\`\n${kids(n)}\n\`\`\`\n`;
      case 'tableRow': return `| ${(n.content ?? []).map((c: any) => kids(c).trim().replace(/\n+/g, ' ')).join(' | ')} |\n`;
      case 'table': return `\n${kids(n)}\n`;
      case 'rule': return '\n---\n';
      case 'mention': case 'status': case 'emoji': return n.attrs?.text ?? '';
      case 'date': { const t = Number(n.attrs?.timestamp); return t ? new Date(t).toISOString().slice(0, 10) : ''; }
      case 'inlineCard': case 'blockCard': case 'embedCard': return n.attrs?.url ?? '';
      case 'media': return '[图片或附件，未读取]\n';
      default: return kids(n);
    }
  };
  return tidy(walk(doc));
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rarr: '→', larr: '←', ge: '≥', le: '≤', ne: '≠', times: '×', middot: '·', bull: '•', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const decode = (s: string) => s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (m, h, d, n) => {
  if (n) return ENT[n] ?? m;
  const c = h ? parseInt(h, 16) : +d;
  return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
});

/** Confluence 存储格式或普通 HTML */
export function htmlToText(html: string): string {
  const keep: string[] = [];
  const hold = (s: string) => `\u0000${keep.push(s) - 1}\u0000`;
  let s = html.replaceAll('\u0000', '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => hold(`\n\`\`\`\n${c}\n\`\`\`\n`)) // 代码宏
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<ac:parameter\b[^>]*ac:name="(?:title|name)"[^>]*>([^<]*)<\/ac:parameter>/g, ' $1 ')
    .replace(/<ac:parameter\b[^>]*>[^<]*<\/ac:parameter>/g, '')
    .replace(/<ac:image\b[\s\S]*?<\/ac:image>|<img\b[^>]*>/g, '[图片，未读取]')
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => hold(`\n\`\`\`\n${decode(c.replace(/<[^>]+>/g, ''))}\n\`\`\`\n`))
    .replace(/<a\b[^>]*?href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, u, t) => (t.replace(/<[^>]+>/g, '').trim() === decode(u) ? u : `${t}（${u}）`))
    .replace(/\s*\n\s*/g, ' ');
  // 单元格内的换行会破坏表格行，先压成空格
  s = s.replace(/<t([dh])\b[^>]*>([\s\S]*?)<\/t\1>/gi, (m, _t, c) => (/<table\b/i.test(c) ? m : ` ${c.replace(/<li\b[^>]*>/gi, ' · ').replace(/<\/?(p|div|br|ul|ol|li|h\d)\b[^>]*>/gi, ' ')} |`))
    .replace(/<tr\b[^>]*>/gi, '\n|').replace(/<\/table>/gi, '\n\n')
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n\n${'#'.repeat(+n)} `).replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|hr)\b[^>]*>|<\/(p|div|h[1-6]|ul|ol|blockquote|ac:structured-macro)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decode(s).replace(/[ \t]{2,}/g, ' ').replace(/\n +/g, '\n');
  return tidy(s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[+i]!));
}
