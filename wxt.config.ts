import { defineConfig } from 'wxt';
import { hasLocalSite, hostPattern, siteFor } from './scripts/site.mjs';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: ({ mode }) => ({
    define: {
      __GITLAB_URL__: JSON.stringify(siteFor(mode).gitlabUrl),
      // 端到端测试用另一个主机名注册模拟桥接程序，不碰本机真实安装
      __NATIVE_HOST__: JSON.stringify(mode === 'test' ? 'com.code_review_copilot.bridge.test' : 'com.code_review_copilot.bridge'),
    },
  }),
  hooks: {
    'build:before': (wxt) => {
      if (!hasLocalSite() && wxt.config.mode !== 'test') wxt.logger.warn('没有 site.local.json，将使用示例地址构建。请复制 site.example.json 并填写真实地址');
    },
    // 源码中只写示例地址，构建时换成真实的 GitLab
    'build:manifestGenerated': (wxt, manifest) => {
      const gitlab = hostPattern(siteFor(wxt.config.mode).gitlabUrl);
      for (const c of manifest.content_scripts ?? []) c.matches = [gitlab];
    },
  },
  manifest: ({ mode }) => {
    const site = siteFor(mode);
    return {
      name: 'Code Review Copilot',
      description: '在 GitLab Merge Request 旁辅助人工 Code Review，也可在其他网页上对话',
      minimum_chrome_version: '123',
      // tabs 只用于读取标签页的网址和标题，以便按网站区分对话；网页内容须另行按网站授权
      permissions: ['sidePanel', 'storage', 'scripting', 'tabs', 'nativeMessaging'],
      // 预先声明内部服务，可免去首次使用的授权弹窗
      // 测试构建预先授权一个示例网站，自动化测试无法点击授权弹窗
      host_permissions: [...new Set([site.gitlabUrl, ...site.serviceUrls, ...(mode === 'test' ? ['https://docs.example.com'] : [])].map(hostPattern))],
      // 用户自行添加的服务，保存配置时按具体地址申请
      optional_host_permissions: ['http://*/*', 'https://*/*'],
      action: { default_title: '打开 Code Review Copilot' },
      commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+R' } } },
    };
  },
});
