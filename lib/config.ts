import { TRANSLATE_PROMPT } from './prompts';
export type LlmKind = 'openai-compatible' | 'acp';
/** 本机的编程代理，通过 ACP 协议调用，沿用各自的登录状态，不需要 API Key */
export type AcpAgent = 'claude' | 'codex';
export const ACP_AGENT_NAMES: Record<AcpAgent, string> = { claude: 'Claude Code', codex: 'Codex CLI' };
export interface LlmConfig {
  id: string; name: string; type: LlmKind; baseUrl: string; model: string; apiKey: string;
  contextWindow: number; maxOutputTokens: number; fullDiffTokens: number;
  /** 模型能否识别图片 */
  multimodal?: boolean;
  /** type 为 acp 时必填；这里只有代理名称，不含任何命令或路径 */
  acp?: { agent: AcpAgent };
}
export interface McpConfig { id: string; enabled?: boolean; url: string; headers?: Record<string, string>; enabledTools?: string[]; autoApprove?: string[] }
export interface SkillConfig { id: string; name: string; description: string; match: string[]; instructions: string; tools: string[]; enabled: boolean }
export interface Config {
  version: 1;
  gitlab: { baseUrl: string };
  activeLlm: string;
  llms: LlmConfig[];
  mcpServers: McpConfig[];
  /** system 用于 MR 审阅，chat 用于通用会话，均追加在内置提示词之后 */
  prompts: { system: string; chat: string; language: string; translate: string };
  skills: SkillConfig[];
  /** maxRounds：单次提问最多连续调用工具的轮数 */
  ui: { autoJump: boolean; prewarm: boolean; reviewFirst: boolean; maxRounds: number };
}

export const LLM_DEFAULTS = { contextWindow: 1_048_576, maxOutputTokens: 393_216, fullDiffTokens: 200_000 };
/** 代理按套餐额度计费，默认少附 diff、按需读取；上限可按各家实际情况修改。 */
export const ACP_DEFAULTS: Record<AcpAgent, { model: string; contextWindow: number; maxOutputTokens: number; fullDiffTokens: number }> = {
  claude: { model: 'haiku', contextWindow: 200_000, maxOutputTokens: 32_000, fullDiffTokens: 40_000 },
  codex: { model: '', contextWindow: 200_000, maxOutputTokens: 32_000, fullDiffTokens: 40_000 },
};
export const isAcp = (l: LlmConfig) => l.type === 'acp';
declare const __GITLAB_URL__: string; // 构建时写入，见 wxt.config.ts
const GITLAB_URL = typeof __GITLAB_URL__ === 'string' ? __GITLAB_URL__ : 'https://gitlab.example.com';
export const DEFAULT_CONFIG: Config = {
  version: 1, gitlab: { baseUrl: GITLAB_URL }, activeLlm: '', llms: [], mcpServers: [],
  prompts: { system: '', chat: '', language: 'zh-CN', translate: TRANSLATE_PROMPT }, skills: [], ui: { autoJump: true, prewarm: true, reviewFirst: false, maxRounds: 50 },
};

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
function httpUrl(v: unknown, where: string): string {
  let u: URL;
  try { u = new URL(String(v)); } catch { throw new Error(`${where} 不是有效地址`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`${where} 必须以 http:// 或 https:// 开头`);
  if (u.username || u.password) throw new Error(`${where} 不能包含用户名或密码`);
  return String(v).trim().replace(/\/+$/, '');
}
function uniqueIds(list: { id: string }[], where: string) {
  const ids = list.map((x) => x.id);
  if (ids.some((x) => typeof x !== 'string' || !x)) throw new Error(`${where} 中有条目缺少 id`);
  const dup = ids.find((x, i) => ids.indexOf(x) !== i);
  if (dup) throw new Error(`${where} 中 id 重复：${dup}`);
}
function positiveInt(v: unknown, dflt: number, where: string, min = 1): number {
  if (v === undefined) return dflt;
  if (!Number.isInteger(v) || (v as number) < min) throw new Error(`${where} 必须是不小于 ${min} 的整数`);
  return v as number;
}

function strList(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${where} 必须是字符串数组`);
  return v;
}
/** 校验并补全默认值。错误信息不包含配置内容，避免带出密钥。 */
export function normalizeConfig(raw: unknown): Config {
  if (!isObj(raw)) throw new Error('配置必须是 JSON 对象');
  if (raw.version !== 1) throw new Error('version 必须为 1');
  for (const k of ['llms', 'mcpServers', 'skills']) if (raw[k] !== undefined && !Array.isArray(raw[k])) throw new Error(`${k} 必须是数组`);
  const llms: LlmConfig[] = (raw.llms ?? []).map((l: any, i: number) => {
    const at = `llms[${i}]`;
    if (!isObj(l)) throw new Error(`${at} 必须是对象`);
    const acp = l.type === 'acp';
    if (!acp && !l.model) throw new Error(`${at} 缺少 model`);
    const agent: AcpAgent = l.acp?.agent === 'codex' ? 'codex' : 'claude';
    const dflt = ACP_DEFAULTS[agent];
    const c = {
      ...l, id: l.id, name: l.name || l.id,
      // ACP 不使用地址与密钥，固定为空，避免带着它们去申请授权
      baseUrl: acp ? '' : httpUrl(l.baseUrl, `${at}.baseUrl`),
      model: String(l.model ?? ''), apiKey: acp ? '' : String(l.apiKey ?? ''), multimodal: l.multimodal === true,
      type: (acp ? 'acp' : 'openai-compatible') as LlmKind,
      ...(acp ? { acp: { agent } } : { acp: undefined }),
      contextWindow: positiveInt(l.contextWindow, acp ? dflt.contextWindow : LLM_DEFAULTS.contextWindow, `${at}.contextWindow`),
      maxOutputTokens: positiveInt(l.maxOutputTokens, acp ? dflt.maxOutputTokens : LLM_DEFAULTS.maxOutputTokens, `${at}.maxOutputTokens`),
      fullDiffTokens: positiveInt(l.fullDiffTokens, acp ? dflt.fullDiffTokens : LLM_DEFAULTS.fullDiffTokens, `${at}.fullDiffTokens`, 0),
    };
    if (c.maxOutputTokens >= c.contextWindow) throw new Error(`${at}.maxOutputTokens 必须小于 contextWindow`);
    return c;
  });
  const mcpServers: McpConfig[] = (raw.mcpServers ?? []).map((m: any, i: number) => {
    if (!isObj(m)) throw new Error(`mcpServers[${i}] 必须是对象`);
    const at = `mcpServers[${i}]`;
    if (m.headers !== undefined && (!isObj(m.headers) || Object.values(m.headers).some((v) => typeof v !== 'string'))) throw new Error(`${at}.headers 必须是文本键值对`);
    for (const k of ['enabledTools', 'autoApprove']) if (m[k] !== undefined) strList(m[k], `${at}.${k}`);
    return { ...m, id: m.id, url: httpUrl(m.url, `${at}.url`) };
  });
  const skills: SkillConfig[] = (raw.skills ?? []).map((s: any, i: number) => {
    const at = `skills[${i}]`;
    if (!isObj(s)) throw new Error(`${at} 必须是对象`);
    if (typeof s.instructions !== 'string' || !s.instructions.trim()) throw new Error(`${at} 缺少 instructions`);
    return { ...s, id: s.id, name: String(s.name || s.id), description: String(s.description ?? ''), instructions: s.instructions, match: strList(s.match ?? [], `${at}.match`), tools: strList(s.tools ?? [], `${at}.tools`), enabled: s.enabled !== false };
  });
  const prompts = { ...DEFAULT_CONFIG.prompts, ...raw.prompts };
  if (typeof prompts.translate !== 'string' || !prompts.translate.trim()) prompts.translate = TRANSLATE_PROMPT;
  if (typeof prompts.chat !== 'string') prompts.chat = '';
  uniqueIds(llms, 'llms'); uniqueIds(mcpServers, 'mcpServers'); uniqueIds(skills, 'skills');
  const activeLlm = raw.activeLlm || llms[0]?.id || '';
  if (activeLlm && !llms.some((l) => l.id === activeLlm)) throw new Error('activeLlm 未指向已配置的 LLM');
  return {
    version: 1, gitlab: { baseUrl: httpUrl(raw.gitlab?.baseUrl ?? DEFAULT_CONFIG.gitlab.baseUrl, 'gitlab.baseUrl') },
    activeLlm, llms, mcpServers, skills,
    prompts, ui: { ...DEFAULT_CONFIG.ui, ...raw.ui, maxRounds: positiveInt(raw.ui?.maxRounds, DEFAULT_CONFIG.ui.maxRounds, 'ui.maxRounds') },
  };
}
export function parseConfig(text: string): Config {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('不是有效的 JSON'); }
  return normalizeConfig(raw);
}

// ---- 密钥占位 ----
export const isPlaceholder = (v: string) => /^(Bearer\s+)?<[^<>]+>$/.test(v.trim());
const slot = (...p: string[]) => `<${p.join('_').replace(/[^\p{L}\p{N}]+/gu, '_').toUpperCase()}>`;

export function redact(c: Config): Config {
  return {
    ...c,
    llms: c.llms.map((l) => (isAcp(l) ? l : { ...l, apiKey: slot(l.id, 'KEY') })),
    mcpServers: c.mcpServers.map((m) => ({ ...m, ...(m.headers && { headers: Object.fromEntries(Object.keys(m.headers).map((k) => [k, slot(m.id, k)])) }) })),
  };
}
export function missingSecrets(c: Config): string[] {
  return [
    ...c.llms.filter((l) => !isAcp(l) && isPlaceholder(l.apiKey)).map((l) => `LLM ${l.id}`),
    ...c.mcpServers.filter((m) => Object.values(m.headers ?? {}).some(isPlaceholder)).map((m) => `MCP ${m.id}`),
  ];
}
/** 配置项在界面上的一句话说明。 */
export const llmAddress = (l: LlmConfig) => (isAcp(l) ? `本机代理 ${ACP_AGENT_NAMES[l.acp?.agent ?? 'claude']}` : l.baseUrl);

// ---- 导入 ----
/** 占位符沿用本机密钥，但仅当服务地址同源，防止密钥被导向新地址。 */
function keepSecrets(next: Config, cur: Config): Config {
  const same = (a: string, b: string) => !!a && !!b && new URL(a).origin === new URL(b).origin;
  return {
    ...next,
    llms: next.llms.map((l) => {
      const old = cur.llms.find((x) => x.id === l.id);
      return old && isPlaceholder(l.apiKey) && same(old.baseUrl, l.baseUrl) ? { ...l, apiKey: old.apiKey } : l;
    }),
    mcpServers: next.mcpServers.map((m) => {
      const old = cur.mcpServers.find((x) => x.id === m.id);
      if (!m.headers || !old?.headers || !same(old.url, m.url)) return m;
      return { ...m, headers: Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k, isPlaceholder(v) ? old.headers![k] ?? v : v])) };
    }),
  };
}
const mergeById = <T extends { id: string }>(a: T[], b: T[]) => [...a.map((x) => b.find((y) => y.id === x.id) ?? x), ...b.filter((y) => !a.some((x) => x.id === y.id))];

/** merge：同 id 以导入为准，其余保留；本机的启用项和界面偏好不变。 */
export function importConfig(cur: Config, incoming: Config, mode: 'merge' | 'replace'): Config {
  const inc = keepSecrets(incoming, cur);
  if (mode === 'replace') return inc;
  return normalizeConfig({
    ...inc,
    activeLlm: cur.activeLlm || inc.activeLlm,
    llms: mergeById(cur.llms, inc.llms), mcpServers: mergeById(cur.mcpServers, inc.mcpServers), skills: mergeById(cur.skills, inc.skills),
    // 导入方未改过的默认值，不覆盖本机的修改
    prompts: { ...(inc.prompts.system ? inc.prompts : cur.prompts), chat: inc.prompts.chat || cur.prompts.chat, translate: inc.prompts.translate !== TRANSLATE_PROMPT ? inc.prompts.translate : cur.prompts.translate }, ui: cur.llms.length ? cur.ui : inc.ui,
  });
}
export function describeImport(cur: Config, incoming: Config): string[] {
  const inc = keepSecrets(incoming, cur);
  const cmp = (kind: string, a: { id: string }[], b: { id: string }[], addr: (x: any) => string) => b.flatMap((y) => {
    const x = a.find((z) => z.id === y.id);
    if (!x) return [`新增 ${kind}：${y.id}${addr(y)}`];
    return JSON.stringify(x) === JSON.stringify(y) ? [] : [`变更 ${kind}：${y.id}${addr(y)}`];
  });
  return [
    ...cmp('LLM', cur.llms, inc.llms, (x) => `（${llmAddress(x)}）`), ...cmp('MCP', cur.mcpServers, inc.mcpServers, (x) => `（${x.url}）`),
    ...cmp('SKILL', cur.skills, inc.skills, () => ''),
    ...(inc.prompts.system && inc.prompts.system !== cur.prompts.system ? ['变更 MR 审阅补充要求'] : []),
    ...(inc.prompts.chat && inc.prompts.chat !== cur.prompts.chat ? ['变更 通用会话补充要求'] : []),
    ...(inc.prompts.translate !== TRANSLATE_PROMPT && inc.prompts.translate !== cur.prompts.translate ? ['变更 翻译提示词'] : []),
    ...missingSecrets(inc).map((s) => `需要补填密钥：${s}`),
  ];
}
export const serviceOrigins = (c: Config) => [...new Set([...c.llms.map((l) => l.baseUrl), ...c.mcpServers.filter((m) => m.enabled !== false).map((m) => m.url)].filter(Boolean).map((u) => { const x = new URL(u); return `${x.protocol}//${x.hostname}/*`; }))];
/** 由名称生成不重复的 id。 */
export function newId(name: string, used: string[], fallback: string): string {
  const base = name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || fallback;
  let id = base;
  for (let i = 2; used.includes(id); i++) id = `${base}-${i}`;
  return id;
}
