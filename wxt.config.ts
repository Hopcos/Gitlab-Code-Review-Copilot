import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'Code Review Copilot（阶段 0 验证）',
    description: '验证 GitLab 会话、行定位、内网 LLM 与 MCP 的可行性',
    minimum_chrome_version: '116',
    permissions: ['sidePanel', 'storage', 'scripting'],
    // 阶段 0 固定地址；阶段 1 改为按配置动态申请（optional_host_permissions）
    host_permissions: [
      'https://gitlab.example.com/*',
      'https://llm.example.com/*',
      'https://mcp.example.com/*',
    ],
    action: { default_title: '打开 Code Review Copilot' },
  },
});
