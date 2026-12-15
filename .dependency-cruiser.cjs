/**
 * dependency-cruiser 配置：在模块依赖图层面锁死架构边界。
 * 对应 AGENTS.md 第 1、3、7 条约束。
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-plugin-import-host-store",
      comment: "插件严禁直接导入宿主应用内部 Store，只能通过 PluginContext 通信。",
      severity: "error",
      from: {
        path: "^src/plugins/",
      },
      to: {
        path: "(Store|store)\\.(ts|tsx)$|useAppShellStore|queryWorkspaceStore",
        pathNot: "^src/plugins/",
      },
    },
    {
      name: "no-common-ui-import-specific-driver",
      comment: "纯 UI 通用组件（含 DataGrid）禁止反向导入特定数据源驱动实现，仅允许通过 registry/types 获取抽象。",
      severity: "error",
      from: {
        path: "^src/components/",
      },
      to: {
        path: "^src/drivers/(mysql|salesforce|oracle|postgres)/",
      },
    },
    {
      name: "no-types-import-runtime",
      comment: "src/types/ 必须保持为纯类型层，禁止导入运行时模块。",
      severity: "error",
      from: {
        path: "^src/types/",
      },
      to: {
        path: "^src/(api|components|drivers|features|layouts|pages|plugins|store|utils)/",
      },
    },
    {
      name: "no-utils-import-upper-layers",
      comment: "src/utils/ 为纯工具层，禁止反向依赖上层 UI、状态、API、驱动或业务模块。",
      severity: "error",
      from: {
        path: "^src/utils/",
      },
      to: {
        path: "^src/(api|components|drivers|features|layouts|pages|plugins|store)/",
      },
    },
    {
      name: "no-api-import-ui",
      comment: "src/api/ 仅负责 IPC 通信，禁止依赖 UI、布局、业务功能或页面层。",
      severity: "error",
      from: {
        path: "^src/api/",
      },
      to: {
        path: "^src/(components|features|layouts|pages|plugins)/",
      },
    },
    {
      name: "no-drivers-import-ui-or-features",
      comment: "src/drivers/ 仅承载数据源适配器，禁止反向依赖 UI 组件、布局、业务模块或页面。",
      severity: "error",
      from: {
        path: "^src/drivers/",
      },
      to: {
        path: "^src/(components|features|layouts|pages|plugins)/",
      },
    },
    {
      name: "no-components-import-features-or-pages",
      comment: "src/components/ 应保持为通用 UI 组件，禁止反向依赖业务功能域（features）或页面（pages）。",
      severity: "warn",
      from: {
        path: "^src/components/",
      },
      to: {
        path: "^src/(features|pages)/",
      },
    },
    {
      name: "no-layouts-import-features-or-pages",
      comment: "src/layouts/ 仅承载通用窗口壳与分栏布局，禁止依赖具体业务模块（features）或页面（pages）。",
      severity: "error",
      from: {
        path: "^src/layouts/",
      },
      to: {
        path: "^src/(features|pages)/",
      },
    },
    {
      name: "no-plugin-import-features-or-pages",
      comment: "src/plugins/ 禁止直接导入宿主业务功能域（features）或页面（pages），请通过 PluginContext 通信。",
      severity: "error",
      from: {
        path: "^src/plugins/",
      },
      to: {
        path: "^src/(features|pages)/",
      },
    },
    {
      name: "no-features-import-pages",
      comment: "src/features/ 业务模块禁止反向依赖入口页面层（pages）。",
      severity: "error",
      from: {
        path: "^src/features/",
      },
      to: {
        path: "^src/pages/",
      },
    },
    {
      name: "no-circular-in-core-and-drivers",
      comment: "禁止核心层与驱动层出现循环依赖。",
      severity: "warn",
      from: {
        path: "^src/(core|drivers|plugins/core)/",
      },
      to: {
        circular: true,
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
