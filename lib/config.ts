export interface LlmConfig {
  id: string; baseUrl: string; model: string; apiKey: string;
  contextWindow?: number; maxOutputTokens?: number; fullDiffTokens?: number;
}
export interface McpConfig { id: string; enabled?: boolean; url: string; headers?: Record<string, string> }
export interface Config {
  version: 1;
  gitlab: { baseUrl: string };
  activeLlm: string;
  llms: LlmConfig[];
  mcpServers: McpConfig[];
}

export function parseConfig(text: string): Config {
  const c = JSON.parse(text) as Config;
  if (c.version !== 1) throw new Error('version 必须为 1');
  if (!c.gitlab?.baseUrl) throw new Error('缺少 gitlab.baseUrl');
  if (!Array.isArray(c.llms) || !c.llms.some((l) => l.id === c.activeLlm)) throw new Error('activeLlm 未指向已配置的 LLM');
  c.mcpServers ??= [];
  return c;
}
