import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Code Review Copilot',
    description: '在 GitLab Merge Request 旁以对话方式辅助人工 Code Review',
    minimum_chrome_version: '123',
    permissions: ['sidePanel', 'storage', 'scripting'],
    host_permissions: [
      'https://gitlab.example.com/*',
      // 内部的 LLM 与 MCP，预先声明可免去首次使用的授权弹窗
      'https://llm.example.com/*',
      'https://mcp.example.com/*',
    ],
    // 用户自行添加的服务，保存配置时按具体地址申请
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    action: { default_title: '打开 Code Review Copilot' },
    commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+R' } } },
  },
});
