# 发布与部署

面向发布者和 IT。普通用户请看 [README](../README.md)。

**工作方式：** 发布者生成签名的安装包，放到内网静态服务器；IT 下发一条 Chrome 策略，之后安装和升级都由 Chrome 自动完成。

## 前提条件

| 项目 | 要求 |
|---|---|
| Windows 电脑 | 已加入 AD 域、Microsoft Entra ID，或已注册 Chrome Enterprise Core |
| macOS 电脑 | 由 MDM 管理，或已注册 Chrome Enterprise Core |
| 静态服务器 | 所有用户的电脑都能访问，**下载时不需要登录**；建议使用 HTTPS |

不满足条件的电脑无法强制安装商店以外的插件，只能[手动安装](../README.md#安装)。

可用以下命令查看 Windows 电脑的加入状态，`AzureAdJoined` 或 `DomainJoined` 为 `YES` 即可：

```powershell
dsregcmd /status
```

## 一次性准备

### 1. 生成签名私钥

```bash
npm run release:key -- D:/secure/code-review-copilot.pem
```

私钥决定插件 ID，所有版本必须使用同一个私钥。

- **丢失：** 无法再升级已安装的插件，只能换新 ID 重新下发，用户数据不会保留。
- **泄露：** 他人可以签出能被 Chrome 接受的假更新。

请存放在公司的密钥管理系统中，只允许少数发布者读取，不要通过聊天或邮件发送。

### 2. 准备静态服务器

准备一个目录，例如 `https://static.example.com/crc/`。以 nginx 为例：

```nginx
location /crc/ {
    types {
        application/x-chrome-extension crx;
        text/xml xml;
    }
    location ~ updates\.xml$ { add_header Cache-Control "no-cache"; }
}
```

该目录的地址会写入安装包，之后更换地址会影响升级，请一次选定。只允许发布者写入该目录。

### 3. 填写站点地址

按 [README](../README.md#站点地址) 准备 `site.local.json`。安装包中包含内部地址，**不要上传到公开仓库或 GitHub Releases**。

## 发布新版本

1. 提高版本号并提交代码：

   ```bash
   npm version 0.6.0 --no-git-tag-version
   git commit -am "chore: 发布 0.6.0"
   ```

2. 打包：

   ```bash
   npm run release -- --key D:/secure/code-review-copilot.pem --base-url https://static.example.com/crc/
   ```

   脚本会依次构建、运行全部测试、检查安装包中没有本机密钥，然后签名。任何一步不通过都不会生成文件。也可以用环境变量 `CRC_KEY` 和 `CRC_BASE_URL` 代替参数。

3. 把 `release/<版本>/` 中的文件上传到服务器。**先上传 `.crx`，确认能下载后，再覆盖 `updates.xml`。**

| 文件 | 用途 |
|---|---|
| `code-review-copilot-<版本>.crx` | 签名安装包 |
| `updates.xml` | 升级清单，覆盖后即开始升级 |
| `code-review-copilot-<版本>.zip` | 供手动安装，解压后加载，不需要上传 |
| `SHA256SUMS` | 文件校验值 |

请保留 `release` 目录：脚本用它防止版本号倒退和误用其他私钥。

## 下发策略

使用 Chrome 策略 `ExtensionInstallForcelist`，添加一项。具体的值由打包脚本输出，格式为：

```text
<插件 ID>;https://static.example.com/crc/updates.xml
```

- **组策略：** 导入 Chrome 的 ADMX 模板，在「Google Chrome → 扩展程序」中找到强制安装列表，添加上述值。
- **Intune：** 在设置目录中搜索 `ExtensionInstallForcelist`，添加上述值。

**请追加，不要覆盖列表中已有的插件。** 从列表中移除的插件会被 Chrome 自动卸载。

策略生效后，插件自动安装并获得所声明地址的访问权限。用户无法自行停用或卸载。用户自己添加的其他 LLM 或 MCP 地址仍会弹出授权。

策略和安装包中不包含 LLM 与 MCP 的密钥，用户首次使用时自行导入配置。

### 先试点

1. 选一到两台电脑下发策略。
2. 打开 `chrome://policy`，点击「重新加载政策」，确认策略出现且没有错误。
3. 打开 `chrome://extensions`，确认插件已安装，ID 与脚本输出一致。
4. 打开一个 MR，导入配置并提问。
5. 发布一个更高的版本，在插件「设置 → 版本」中点击「检查更新」，确认能够升级且配置仍在。
6. 确认无误后再扩大范围。

原来手动安装过的用户，请先按 [README](../README.md#从手动安装改为统一安装) 迁移，否则会同时存在两个插件。

## 升级行为

- Chrome 每隔几小时自动检查一次，也可在「设置 → 版本」中手动检查。
- 侧边栏打开时，会提示新版本已就绪，由用户选择时机；关闭侧边栏后自动生效。
- 升级保留配置、疑点、进度和参考资料，清空对话记录。
- 升级后，已打开的 GitLab 页面建议刷新一次。

## 回退

Chrome 不会安装更低的版本。需要回退时，把代码恢复到旧版本，再用**更高的版本号**重新发布。

如需紧急停止升级，把 `updates.xml` 恢复为上一版。已经升级的电脑不受影响。

## 停用

从策略中移除该项后，Chrome 会自动卸载插件，并删除其本机数据。

## 排查

| 现象 | 检查 |
|---|---|
| `chrome://policy` 中没有该策略 | 策略是否下发到这台电脑或用户 |
| 策略存在但没有安装 | 电脑是否满足前提条件；浏览器能否不登录直接打开 `updates.xml` 和 `.crx` |
| 安装包无法下载 | 服务器不要对 `.crx` 返回 `text/html` 等类型，建议使用 `application/x-chrome-extension` |
| 发布后没有升级 | 能否打开 `updates.xml`（连不上时插件也只显示「没有发现新版本」）；`updates.xml` 的版本号是否已提高、是否被缓存；ID 是否与已安装的一致 |
