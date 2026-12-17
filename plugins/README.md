# 外部插件开发工作区

本文是仓库内插件的入口。开发者与 AI 请先阅读[外部插件开发规范](../docs/plugin-development-guide.md)，其中包含最小可运行示例、Manifest 字段、权限、SDK、AI 工具与验收说明。

每个 `plugins/<名称>/` 保存一个插件的 `manifest.json` 和静态资源。`shared/sst-sdk.js` 是浏览器 SDK，不是独立插件；批量打包时会被放入每个归档的 `dist/sdk.js`。

从仓库根目录执行：

```sh
pnpm pack:plugins
```

产物默认输出到 `dist-plugins/`。在桌面端打开 **插件中心 → 安装 .sstplugin**，审批权限后运行。对于仓库外的插件，参阅规范中的「单独打包与更新」。
