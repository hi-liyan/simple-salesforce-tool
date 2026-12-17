# 外部插件开发工作区

本文是仓库内插件的入口。开发者与 AI 请先阅读[外部插件开发规范](../docs/plugin-development-guide.md)，其中包含最小可运行示例、Manifest 字段、权限、SDK、AI 工具与验收说明。

每个 `plugins/<名称>/` 保存一个插件的 `manifest.json` 和静态资源。`shared/sst-sdk.js` 是浏览器 SDK，不是独立插件；批量打包时会被放入每个归档的 `dist/sdk.js`。

从仓库根目录执行：

```sh
pnpm pack:plugins
```

产物默认输出到 `dist-plugins/`。在桌面端打开 **插件中心 → 安装 .sstplugin**，审批权限后运行。对于仓库外的插件，参阅规范中的「单独打包与更新」。

## AWS SSO 与数据库隧道

运行 `pnpm build:aws-tunnel-plugin` 编译自包含脚本，再执行 `pnpm pack:plugins`。
安装 `com.datastudio.aws-sso-tunnel-1.0.0.sstplugin` 时需要支持 `cli:aws:*` 的宿主版本。插件只声明 `storage` 与 `terminal:send`。

- 在当前桌面用户的 PATH 安装 AWS CLI v2 和 Session Manager plugin；更新 PATH 后重启应用。托管节点须支持远端主机转发并能连接数据库，使用的 AWS 身份须有针对目标节点和会话文档的权限。
- 点击「新建 SSO Profile」会在新终端预填 `aws configure sso`。按 Enter 启动向导，浏览器授权后回终端选择已获授的账户和角色。角色不同可分别保存不同 Profile。已配置身份可点击「读取 Profile」「SSO 登录」「核验身份」。留空 Profile 时不传 `--profile`，实际身份由 AWS CLI 解析。
- 填写节点所在 Region、节点 ID、远端数据库、远端端口和本地端口；点击「保存预设」可复用，点击「启动转发」需在宿主确认。只有 Session Manager 报告本地监听就绪后才显示可连接；数据库仍需单独认证。切换预设不会改变已运行的会话。
- 标签关闭不停止隧道。「停止」会在宿主回收本地进程并尝试结束已知的 AWS 会话。禁用、卸载、升级插件和退出应用会清理其本地进程。若界面提示 AWS 远端会话状态无法确认，可在 AWS 控制台检查。Token、授权码和原始 CLI 日志不会回传插件或写进预设。
