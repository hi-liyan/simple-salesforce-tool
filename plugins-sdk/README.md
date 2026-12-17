# `.sstplugin` 插件 SDK 与单包打包

面向开发者与 AI 的唯一使用入口：[外部插件开发规范](../docs/plugin-development-guide.md)。包含完整示例、权限与 SDK 参考、AI 工具及验收清单。

- 当前新插件使用[浏览器 SDK v2](../plugins/shared/sst-sdk.js)，不要从旧版 `sdk.ts` 或旧版 `example-hello-sql` 复制 API 和 Manifest。
- 在仓库根目录运行 `pnpm pack:plugins`，批量打包 `plugins/` 并注入浏览器 SDK。
- `pack-plugin.mjs` 是**单包 ZIP 打包器**，不构建前端、不注入 SDK；用法见规范的「单独打包与更新」。
