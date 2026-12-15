# 前后端目录职责与依赖边界规范

> 本文档是仓库目录职责的权威映射，配合 `.dependency-cruiser.cjs`、`scripts/check-arch-boundaries.mjs` 与 `rules/*.yml` 构成**可执行硬门槛**。任何新功能开发或重构必须先确定文件归属，严禁在根目录或错误层级随意创建文件。

## 一、前端 `src/` 目录职责与分层

依赖方向遵循 **自上而下、单向依赖**：`pages → features / layouts → components / drivers / api / store → types / utils`。

| 目录 | 职责边界 | 允许依赖 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| `src/types/` | 纯 TypeScript 类型声明与 DTO | 仅 `types/` | 禁止导入运行时代码（React、store、api、UI） |
| `src/utils/` | 与业务/数据源无关的纯工具函数 | `types/`、`utils/` | 禁止导入 `components/`、`features/`、`pages/`、`store/`、`api/` |
| `src/api/` | Tauri `invoke` 通信封装层 | `types/`、`utils/` | 禁止导入 UI（`components/`、`layouts/`、`features/`、`pages/`） |
| `src/store/` | 宿主级跨页面 Zustand 状态 | `types/`、`utils/`、`api/`、`drivers/` | **禁止**把独立工具/插件的私有状态堆进宿主 `store/` |
| `src/drivers/` | 数据源抽象接口、注册表与 `<kind>/` 适配器 | `types/`、`utils/`、`api/` | 禁止反向依赖 `features/`、`pages/`、`layouts/`、`components/` |
| `src/components/` | 纯 UI 通用组件（无特定数据源耦合） | `types/`、`utils/`、`drivers/types`、`drivers/registry` | 禁止依赖 `features/`、`pages/`，禁止直引 `drivers/<specific>/` |
| `src/layouts/` | 窗口壳、分栏、自绘标题栏等通用布局 | `types/`、`utils/`、`components/` | 禁止依赖 `features/`、`pages/` |
| `src/features/` | 按业务域内聚的功能模块（`<domain>/`） | 下层所有目录 + 同域内部 | 避免跨业务域深度耦合，禁止依赖 `pages/` |
| `src/plugins/` | 插件核心（`core/`）与内置插件（`builtin/<id>/`） | `PluginContext`、`types/`、`utils/` | 禁止直引宿主 `store/`、`features/`、`pages/` |
| `src/pages/` | 窗口级路由/入口装配层（`MainPage` 等） | 除禁止规则外的所有下层目录 | 不承载可复用的底层算法或 SQL 拼接 |
| `src/styles/` | 全局样式与 Tailwind 主题 | — | — |
| `src/queries/` | 历史遗留查询层（*待收敛至 `drivers/` 或 `features/`*） | — | 禁止继续新增按单一数据源命名的文件 |

### 新功能放哪里？（决策速查）
* **新增数据源**：前端在 `src/drivers/<kind>/` 实现 `DataSourceDriver` 并注册到 `src/drivers/registry.ts`；后端在 `src-tauri/src/drivers/<kind>/` 实现 `DataSourceDriver` Trait。
* **新增业务模块**：在 `src/features/<domain>/` 新建目录（建议按 `components/`、`hooks/`、`logic/` 组织）。
* **新增辅助工具 / 面板**：在 `src/plugins/builtin/<plugin-id>/` 开发并仅通过 `PluginContext` 交互。
* **新增全局弹窗 / 设置分区**：设置分区放 `src/features/settings/sections/`；日志审计放 `src/features/logs/`；数据源连接表单统一复用 `src/features/source-manager/SourceConnectionModal.tsx`。

---

## 二、后端 `src-tauri/src/` 目录职责与分层

依赖方向遵循 **自上而下、单向依赖**：`commands → services → drivers / storage`。

| 目录 | 职责边界 | 文件命名规范 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| `commands/` | Tauri IPC 命令入口与参数解包/异步派发 | `*_commands.rs` | 禁止直接 `use rusqlite::`；禁止内嵌业务校验或 SQL 拼接；禁止同步阻塞 IO |
| `services/` | 核心业务编排、事务协调、SQL 安全网关、审计 | `*_service.rs`（或专职模块如 `sql_guard.rs`） | 禁止反向依赖 `commands/` |
| `drivers/` | 数据源驱动 Trait、注册表、`ConnectionManager` 与 `<kind>/` 实现 | `drivers/<kind>/` | 禁止反向依赖 `commands/`、`services/` |
| `storage/` | SQLite 建表、增量迁移与单表 Repository | `*_repo.rs`（基础设施除外） | 禁止反向依赖 `commands/`、`services/`、`drivers/`、`ai/`；禁止对外暴露裸连接锁 |
| `modules/` | 独立可复用的技术能力子模块（如 `sql_lsp/`） | 按模块建子目录 | 禁止反向依赖 `commands/` |
| `ai/` | AI 编排、Agent Loop、Tools 与 Provider 封装 | 按职责拆分 | 禁止反向依赖 `commands/` |
| `providers/` | *历史遗留目录，待统一收敛至 `drivers/`* | — | **禁止继续新增文件** |
| 根目录 `src-tauri/src/*.rs` | 仅保留入口与共享基础类型（`main.rs`、`app_state.rs`、`error.rs`、`models.rs`） | — | **禁止继续在根目录平铺新增业务文件**（`sf_cli.rs`、`lan_file_receiver.rs` 等属历史存量） |

---

## 三、自动化检查入口

| 命令 | 检查内容 |
| :--- | :--- |
| `pnpm lint` | `oxlint` 语法、正确性与 React Hooks 检查 |
| `pnpm lint:arch` | `dependency-cruiser` 前端分层依赖矩阵与循环依赖检查 |
| `pnpm lint:dirs` | `scripts/check-arch-boundaries.mjs` 前后端顶层目录白名单、Rust 分层依赖与命名规范检查 |
| `pnpm lint:ast` | `ast-grep` 跨语言（TS/TSX/Rust）红线模式检查 |
| `pnpm lint:size` | `scripts/check-file-size.mjs` 超 400 行文件行数棘轮检查 |
| `pnpm check` | 以上前端门禁 + `tsc && vite build` 一键串跑 |
