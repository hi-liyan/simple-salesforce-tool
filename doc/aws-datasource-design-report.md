# AWS 数据源功能开发报告

> 版本：v2.0（成熟产品对标版）
> 日期：2026-12-15
> 关联约束：`AGENTS.md`（多数据源抽象、零硬编码分支、异步命令、凭证安全、Islands 浮岛 UI 规范）

---

## 1. 背景与产品目标

### 1.1 背景

当前应用已通过 `DataSourceDriver` Trait（后端）与 `src/drivers/<kind>/`（前端）完成多数据源抽象，并接入了 Salesforce（REST/SOQL + `sf` CLI 同步）与 MySQL（连接池 + SQL）。

本次需求新增 **AWS 数据源**，底层复用本机 `aws` CLI（与 Salesforce CLI 托管模式一致），图形化完成 `aws configure sso` 配置与 SSO 登录，在左侧树中展示专属 **AWS 徽标** 与分层资源节点（EC2、ECS、CloudWatch、Lambda、IAM 等），并在右侧以**表格、专用结构化视图与图形化拓扑**协同呈现。

### 1.2 产品目标（对标成熟同类产品）

> **核心原则**：本模块的目标是**对标成熟的同类产品**（如 **AWS Toolkit、Lens、Datadog Infrastructure Map、CloudMapper、DataGrip** 的交互深度与工程完成度），**而不是做 MVP 或临时应付的 demo**。所有抽象、数据结构、渲染引擎与安全边界都按可长期演进的生产级标准设计。

| 对标维度 | 目标标准 | 对应成熟产品参考 |
| --- | --- | --- |
| **认证与多账号管理** | 完整图形化 SSO 配置与登录生命周期（创建、导入、健康探测、过期感知、一键重登、取消与超时），多 Profile / 多 Region 丝滑切换，无明文密钥落盘 | AWS Toolkit / `aws-vault` |
| **资源浏览与检索** | 统一分层树 + 按需懒加载 + 增量刷新 + 跨资源关键词搜索与筛选；列表视图复用高性能 `DataGrid`（支持排序、筛选、列宽记忆、大字段按需加载、一键复制） | DataGrip / Lens |
| **专有视图体验** | 拒绝“万物皆表格/原始 JSON 堆砌”：CloudWatch 日志流提供时间线检索与分页，Lambda 提供摘要+环境变量+配置分栏，IAM 策略提供语法高亮文档视图 | CloudWatch Console / AWS Toolkit |
| **图形化拓扑可视化** | 对资源间依赖与网络归属提供**统一抽象图模型 + 资源图形标识体系 + Canvas 2D 高性能拓扑画布**，支持缩放平移、嵌套容器分组、关联高亮、详情联动与高清导出 | Datadog / CloudMapper / AWS Infrastructure Composer |
| **架构扩展性** | 严格遵循 `DataSourceDriver` 前后端契约，新资源服务、新图标标识与新拓扑场景可插拔扩展，零硬编码分支、单文件体量可控 | 平台级插件化架构 |
| **性能与稳定性** | 首帧秒开无启动阻塞；后端全异步 `spawn_blocking` 执行；大规模拓扑节点（500+）与长列表保持 60fps 流畅交互；CLI 命令可审计、可取消、无窗口闪烁 | 桌面端专业运维工具标准 |
| **安全与可观测** | 默认只读保护，防命令注入，敏感值脱敏；每次 CLI 调用透明展示 `executedCommand` 并记录耗时与审计日志 | 企业级云运维安全规范 |

---

## 2. 现有架构对齐与强制约束

在设计前已完成本地代码检索，确认以下复用点与强制边界：

| 层级 | 现有权威文件 / 模块 | AWS 接入方式与约束 |
| --- | --- | --- |
| 后端驱动契约 | `src-tauri/src/drivers/mod.rs` | 在 `src-tauri/src/drivers/aws/` 实现 `DataSourceDriver` Trait 并注册到 `DriverRegistry` |
| 后端 CLI 参考 | `src-tauri/src/sf_cli.rs` | 新增 `src-tauri/src/aws_cli.rs`，复用 Windows `CREATE_NO_WINDOW` 隐藏窗口、候选路径探测、取消令牌与超时控制 |
| 后端命令入口 | `src-tauri/src/commands/` | 新增 `aws_commands.rs`，所有命令必须为 `pub async fn` + `spawn_blocking` 异步执行 |
| 前端驱动契约 | `src/drivers/types.ts`、`src/drivers/registry.ts` | 新增 `src/drivers/aws/index.ts` 实现 `capabilities`、`treeConfig`、`gridAdapter`、`connectionSchema` 并注册 |
| 连接表单弹窗 | `src/features/source-manager/SourceConnectionModal.tsx` | **禁止**新建独立 AWS 连接弹窗，统一由 `connectionSchema` 驱动渲染 |
| 左侧数据源树 | `src/features/main/QueryPanel/logic/sourceTreeProviders.ts`、`QuerySourceTree.tsx`、`queryTreeVisuals.ts` | 通过 `treeConfig` 声明分组与徽标元数据，不在通用组件硬编码 `sourceType === "aws"` |
| 右侧工作区 Tab | `src/features/main/QueryPanel/logic/workspaceTabs.ts`、`QueryPanel/index.tsx` | 扩展通用 `resource` Tab 类型与驱动视图注册表，避免在 `QueryPanel/index.tsx` 中耦合特定数据源组件 |
| 数据表格 | `src/components/DataGrid/` | 仅通过 `awsDriver.gridAdapter` 适配只读展示、空值占位与主键定位 |

**严格禁止**：
- 在 `commands/`、`services/`、`storage/` 或通用前端组件中新增 `if source_type == "aws"` 硬编码分支。
- 直接调用交互式 `aws configure sso`（会阻塞 stdin，在 Windows GUI 模式下极易挂起）。
- 将 AWS Access Key / SSO Token 明文写入 SQLite 业务表。

---

## 3. 核心功能设计

### 3.1 图形化 `aws configure sso` 与认证流程

采用 **“非交互式写入 `~/.aws/config` + 调用 `aws sso login` + `sts get-caller-identity` 校验”** 的三步链路：

```mermaid
sequenceDiagram
    participant U as 用户
    participant M as SourceConnectionModal
    participant T as Tauri Command (async)
    participant C as aws_cli.rs
    participant F as ~/.aws/config
    participant B as 系统浏览器 (AWS SSO)

    U->>M: 选择 AWS 驱动，填写 Profile / Start URL / Region 等
    U->>M: 点击“SSO 登录并保存”
    M->>T: invoke("aws_configure_sso_and_login", payload)
    T->>C: 探测 aws CLI 路径与版本
    C->>F: 原子写入/更新 [sso-session] 与 [profile <name>]
    C->>B: 执行 aws sso login --profile <name>（支持取消与超时）
    B-->>C: 用户完成授权，CLI 自动写入本地 SSO Cache
    C->>C: 执行 aws sts get-caller-identity --profile <name> --output json
    C-->>T: 返回 Account ID / ARN / UserId
    T-->>M: 持久化数据源记录（id = aws-cli-<profile>）并返回
    M-->>U: 刷新数据源列表，展示 AWS 徽标节点
```

**写入 `~/.aws/config` 示例**：

```ini
[sso-session staging1-sso]
sso_start_url = https://my-org.awsapps.com/start
sso_region = ap-northeast-1
sso_registration_scopes = sso:account:access

[profile staging1]
sso_session = staging1-sso
sso_account_id = 123456789012
sso_role_name = AdministratorAccess
region = ap-northeast-1
output = json
```

**支持三种认证模式（已确认全部纳入）**：

| 认证模式 (`authMode`) | 适用场景 | 凭证托管与执行方式 |
| --- | --- | --- |
| **SSO (`sso`)** | 企业 IAM Identity Center 团队账号 | 原子写入 `~/.aws/config`（`[sso-session]` + `[profile]`），拉起 `aws sso login --profile <name>` 浏览器授权；支持扫描导入本地已有 SSO Profile |
| **静态 Access Key (`access_key`)** | 个人/测试账号或无 SSO 环境 | `accessKeyId` / `secretAccessKey` / 可选 `sessionToken` 通过应用 **Keyring + AEAD 加密** 落盘；执行 CLI 时通过**子进程环境变量**临时注入（**严禁**写入命令行参数或明文 SQLite） |
| **IAM Role Assume (`assume_role`)** | 跨账号访问、最小权限临时凭证 | 绑定源 Profile 或静态凭证，填写 `roleArn`、可选 `externalId`、`sessionName`、`durationSeconds`；通过 `aws sts assume-role` 换取临时凭证并内存缓存，过期自动续期 |

**补充能力**：
- **本地 Profile 自动扫描**：参考 `sync_cli_sources`，支持扫描 `~/.aws/config` 中已有的 SSO / 普通 Profile，一键导入数据源列表。
- **SSO / 临时凭证过期感知**：检测到 `Token has expired` / `Error loading SSO Token` / `ExpiredToken` 时，针对 SSO 提示“重新 SSO 登录”，针对 Assume Role 自动尝试重新换取临时凭证。
- **数据源 ID 约定**：CLI Profile 托管源为 `aws-cli-<profile>`，手工 Access Key / Assume Role 源为 `aws-<uuid>`（与现有数据源风格保持一致）。

### 3.2 后端架构设计

#### 新增/修改文件规划

```text
src-tauri/src/
├── aws_cli.rs                   # AWS CLI 封装（路径探测、config 读写、SSO 登录、通用 JSON 调用）
├── drivers/
│   ├── mod.rs                   # 注册 aws 驱动；按需扩展 ProviderCapabilities / 可选方法
│   └── aws/
│       ├── mod.rs               # AwsDriver 实现 DataSourceDriver Trait
│       ├── parser.rs            # EC2/ECS/CloudWatch/Lambda/IAM JSON 标准化映射
│       └── catalog.rs           # AWS 服务资源目录与默认区域清单
├── commands/
│   ├── mod.rs                   # 注册 aws_commands
│   └── aws_commands.rs          # 异步 #[tauri::command] 入口
└── services/
    └── source_service.rs        # 复用现有数据源 CRUD，无需新增 aws 分支
```

#### 核心能力设计

1. **`aws_cli.rs` 通用执行器**
   - 候选路径探测：优先读取应用设置中的自定义 AWS CLI 路径 -> 环境变量 `AWS_CLI_PATH` -> `aws` / `aws.exe` -> Windows 常见安装路径（`C:\Program Files\Amazon\AWSCLIV2\aws.exe`）。
   - 子进程安全：统一通过参数数组 `Command::args([...])` 传参，**严禁**拼接 shell 字符串，防止命令注入。
   - 隐藏窗口：Windows 下设置 `CREATE_NO_WINDOW = 0x0800_0000`。
   - 超时与取消：SSO 登录支持用户手动取消与默认超时（如 180 秒）；普通查询命令默认超时（如 30 秒）。
   - 输出解析：强制附加 `--output json --no-cli-pager`，兼容 stdout/stderr 结构化错误提取。

2. **统一资源查询模型**
   - 扩展 `DataSourceDriver` 或提供驱动级资源命令，定义统一返回结构：
     - 列表型资源：返回 `columns`（字段定义 + 类型 + 标签）与 `rows`（标准化记录数组），天然兼容前端 `DataGrid`。
     - 文档/流式资源：返回专用结构化载荷（如 CloudWatch `logEvents` + `nextToken`，IAM Policy JSON，Lambda 配置与环境变量）。
   - 大字段控制：遵循 `MAX_INLINE_CELL_CHARS = 4096` 截断规则，超出部分附加 `__truncatedFields`，由详情视图或按需拉取展示完整内容。

3. **审计与日志**
   - 所有 AWS CLI 调用结果（服务名、操作名、Profile、Region、耗时、成功/失败、错误信息）写入 `system_logs`，敏感信息（如临时凭证、环境变量敏感值）脱敏后记录。

### 3.3 前端架构设计

#### 新增/修改文件规划

```text
src/
├── components/
│   ├── ResourceIconRegistry/        # 通用资源图形标识注册表（DOM SVG + Canvas Path2D 共用）
│   └── ResourceTopologyCanvas/      # 通用 HTML5 Canvas 2D 分层拓扑渲染引擎（数据源无关）
└── drivers/
    ├── registry.ts                  # 注册 awsDriver
    ├── types.ts                     # 扩展可选 resourceView / authAction / treeIcon 配置
    └── aws/
        ├── index.ts                 # AwsDriver 定义（badgeLabel: "AWS"、connectionSchema、treeConfig、gridAdapter）
        ├── catalog.ts               # 服务分组与资源类型元数据
        ├── icons.ts                 # AWS 资源节点 24×24 矢量 Path2D 标识定义
        ├── AwsResourceView.tsx      # AWS 混合视图分发壳（复用 DataGrid + 专用视图 + 拓扑视图）
        └── views/
            ├── CloudWatchLogViewer.tsx  # CloudWatch 日志流时间线查看器
            ├── LambdaDetailView.tsx     # Lambda 摘要卡片 + 环境变量 + 配置 JSON
            ├── JsonDocumentView.tsx     # IAM 策略 / 资源原始 JSON 只读视图（复用 CodeMirror）
            ├── AwsTopologyView.tsx      # AWS 拓扑场景视图（VPC / ECS / Lambda / Alarm）
            └── ResourceDetailDrawer.tsx # EC2/ECS 通用行详情抽屉（Key-Value + Tags + 网络信息）
```

> 所有新增前端组件严格控制在 **400 行以内**，采用 **Islands 大圆角浮岛风格**（`rounded-xl`、`1px` 极细边框、`6px–8px` 呼吸间隙），并保持中文注释与 UTF-8（无 BOM）编码。

### 3.4 左侧资源树结构与交互

```text
AWS · staging1 (123456789012 · ap-northeast-1)   [AWS]
├── EC2
│   ├── Instances                (表格视图)
│   ├── Security Groups          (表格视图)
│   └── Volumes                  (表格视图)
├── ECS
│   ├── Clusters                 (表格视图)
│   ├── Services                 (表格视图)
│   └── Tasks                    (表格视图)
├── CloudWatch
│   ├── Log Groups               (表格列表 → 点击日志组打开日志流视图)
│   └── Alarms                   (表格视图)
├── Lambda
│   └── Functions                (表格列表 → 点击函数打开详情视图)
└── IAM
    ├── Users                    (表格视图)
    ├── Roles                    (表格列表 → 点击角色打开策略文档视图)
    └── Policies                 (表格列表 → 点击策略打开 JSON 文档视图)
```

**树交互设计**：
- **徽标展示**：在 `queryTreeVisuals.ts` 中新增 `source-aws` 视觉类型，渲染橙色系 `AWS` 徽标（`border-orange-300 bg-orange-50 text-orange-700`）；服务分组使用紧凑字母徽标（如 `EC2`、`ECS`、`CW`、`λ`、`IAM`）。
- **按需懒加载**：展开根节点时仅加载服务分组骨架（本地目录，秒开无网络阻塞）；展开具体分组或双击资源节点时才调用对应 AWS CLI。
- **Region 切换**：数据源右键菜单及右侧工作区工具栏支持切换当前 Region（如 `ap-northeast-1`、`us-east-1`、`eu-west-1`），切换后按 Region 刷新当前资源视图。
- **右键菜单**：
  - 根节点：刷新资源树、切换默认 Region、重新 SSO 登录、编辑连接、复制 Account ID / Profile、删除数据源。
  - 服务/资源节点：打开视图、刷新列表、复制 CLI 命令（如 `aws ec2 describe-instances --profile staging1 --region ap-northeast-1`）。

### 3.5 右侧工作区渲染策略（表格 + 非表格混合）

在 `workspaceTabs.ts` 中新增通用 Tab 类型 `resource`（如 `resource:<sourceId>:<service>:<resourceType>:<resourceId?>`），保持工作区与具体数据源解耦：

| 资源类型 | 展示形态 | 核心组件 | 关键功能 |
| --- | --- | --- | --- |
| EC2 Instances | 表格 + 详情抽屉 | `DataGrid` + `ResourceDetailDrawer` | 实例 ID、名称 Tag、状态徽标、类型、私有/公有 IP、AZ、启动时间；筛选/搜索/复制 |
| EC2 Security Groups / Volumes | 表格 + 详情抽屉 | `DataGrid` + `ResourceDetailDrawer` | 入站/出站规则摘要、容量、挂载实例、加密状态 |
| ECS Clusters / Services / Tasks | 表格 + 详情抽屉 | `DataGrid` + `ResourceDetailDrawer` | 运行/期望任务数、启动类型（FARGATE/EC2）、部署状态、任务定义 ARN |
| CloudWatch Alarms | 表格 | `DataGrid` | 告警名称、状态（OK/ALARM/INSUFFICIENT_DATA）、指标、命名空间、更新时间 |
| CloudWatch Log Groups | 表格 → 钻取 | `DataGrid` | 日志组名、保留天数、存储大小；双击/操作进入日志流查看器 |
| **CloudWatch Log Streams / Events** | **专用日志流视图** | `CloudWatchLogViewer` | 时间范围预设（15m/1h/24h/自定义）、Filter Pattern 筛选、分页加载更多、等宽高亮与复制 |
| Lambda Functions | 表格 → 钻取 | `DataGrid` | 函数名、Runtime、内存、超时、包大小、最后修改时间 |
| **Lambda Function 详情** | **专用分栏详情视图** | `LambdaDetailView` | 顶部摘要卡片 + 环境变量 Key-Value 表 + VPC/Role 配置 + 完整 JSON 预览 |
| IAM Users / Roles / Policies | 表格 → 钻取 | `DataGrid` | 名称、ARN、路径、创建时间、附加策略数量 |
| **IAM Policy / AssumeRole 文档** | **专用 JSON 文档视图** | `JsonDocumentView`（CodeMirror） | 语法高亮、格式化、折叠、一键复制与搜索 |

> 注：所有表格视图统一使用 `awsDriver.gridAdapter`（只读模式：`supportsCreate = false`、`supportsUpdate = false`、`supportsDelete = false`、`nullPlaceholder = "-"`），并保留列宽调整、排序、筛选、复制单元格/整行等既有能力。

---

## 4. 资源抽象与 Canvas 图形拓扑设计

### 4.1 渲染引擎选型：为什么采用 HTML5 Canvas 2D

项目当前已内置高性能 Canvas 表格引擎 `@glideapps/glide-data-grid`，且**未引入** React Flow / Cytoscape / D3 等重型图库。针对“云资源拓扑可视化”，对比评估如下：

| 评估维度 | **HTML5 Canvas 2D（推荐）** | SVG / DOM（如 `@xyflow/react`） |
| --- | --- | --- |
| **大规模性能** | **500–2000+ 节点与连线保持 60fps**，仅绘制视口内元素 | 节点上千时易触发 DOM 重排与卡顿 |
| **包体积与依赖** | **零额外重型依赖**，与 `glide-data-grid` 理念一致 | 增加额外依赖与分包体积 |
| **矢量图标复用** | 通过 `Path2D` + 离屏 `ImageBitmap` 缓存，图标锐利且绘制极快 | 原生 JSX/SVG，编写更直观 |
| **缩略图与导出** | 原生 `toDataURL` / `toBlob` 导出高清 PNG，Minimap 直接复用绘制函数 | 导出图片需额外序列化 SVG/DOM |
| **交互开发成本** | 需自行封装 HiDPI 缩放、平移、命中检测（Hit-testing）与悬浮状态 | 内置拖拽、选区、HTML 覆盖层较省心 |

**结论**：采用 **HTML5 Canvas 2D 分层渲染架构** 非常合适。同时通过**抽象图模型 + 统一渲染器接口**保持解耦——业务数据采集层、布局算法层与节点标识层完全不依赖 Canvas API，未来若出现画布内嵌复杂表单编辑场景，可在不影响业务层的前提下平滑替换渲染后端。

### 4.2 抽象拓扑图模型（数据源无关）

在设计画布前，先将所有云资源抽象为统一的图结构，供 AWS 及未来其它云/数据库数据源（如表关系 ER 图、K8s 集群拓扑）复用：

```ts
// 拓扑节点分类：决定图标语义与分类色系。
export type ResourceNodeCategory =
  | "compute"      // 计算（EC2、ECS、Lambda）
  | "network"      // 网络（VPC、Subnet、ALB、NAT、IGW、Security Group）
  | "storage"      // 存储（EBS、S3）
  | "observability"// 可观测性（CloudWatch Alarm / Log Group）
  | "security"     // 身份与安全（IAM Role / User / Policy）
  | "container";   // 容器编排（Cluster / Service / Task）

// 资源健康/运行状态：统一映射到节点角标颜色。
export type ResourceNodeStatus = "running" | "stopped" | "pending" | "warning" | "error" | "unknown";

// 抽象拓扑容器（如 VPC、Availability Zone、Subnet、ECS Cluster）。
export interface ResourceGraphGroup {
  id: string;
  label: string;
  kind: string;             // e.g. "aws:vpc" | "aws:subnet" | "aws:ecs:cluster"
  iconKey: string;          // 对应 ResourceIconRegistry 中的标识
  parentGroupId?: string;   // 支持多层嵌套
  meta?: Record<string, string>;
}

// 抽象拓扑节点。
export interface ResourceGraphNode {
  id: string;               // 全局唯一 ARN 或资源 ID
  label: string;            // 展示名（如实例 Name Tag）
  subLabel?: string;        // 辅助信息（如 instanceId / CIDR / runtime）
  kind: string;             // 标准化类型键，如 "aws:ec2:instance"
  category: ResourceNodeCategory;
  iconKey: string;          // 对应 ResourceIconRegistry
  status: ResourceNodeStatus;
  groupId?: string;         // 所属容器 ID
  badges?: string[];        // 紧凑角标（如 "FARGATE" / "PUBLIC"）
  data?: Record<string, unknown>; // 原始摘要，供点击联动右侧详情抽屉
}

// 抽象拓扑连线。
export interface ResourceGraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  label?: string;           // 关系标签（如 "routes" / "attaches" / "triggers" / "assumes"）
  kind: "network" | "dependency" | "permission" | "telemetry" | "storage";
  directed?: boolean;
  dashed?: boolean;
}

// 完整拓扑图载荷。
export interface ResourceGraph {
  id: string;
  title: string;
  region?: string;
  groups: ResourceGraphGroup[];
  nodes: ResourceGraphNode[];
  edges: ResourceGraphEdge[];
  generatedAt: string;
  executedCommands: string[]; // 采集该拓扑所执行的脱敏 CLI 命令清单
}
```

### 4.3 资源节点图形标识抽象（`ResourceIconRegistry`）

**“一处抽象，多端绘制”**：每个资源节点先在 `src/components/ResourceIconRegistry/`（或 `src/drivers/aws/icons.ts`）中以**标准化 24×24 矢量路径（SVG Path 字符串）+ 分类主题色**定义，禁止在不同视图里重复画两套图标：

| 资源类型键 (`iconKey`) | 分类色系 | 图形语义（24×24 几何抽象） | 复用场景 |
| --- | --- | --- | --- |
| `aws:ec2:instance` | Compute 橙 (`#EA580C`) | 芯片/处理器方块 + 引脚 | 树节点、表格、Canvas 节点、详情头 |
| `aws:ec2:sg` | Network 紫 (`#7C3AED`) | 盾牌轮廓 + 规则横线 | 同上 |
| `aws:ec2:volume` | Storage 绿 (`#16A34A`) | 柱状磁盘堆叠 | 同上 |
| `aws:ecs:cluster` | Container 橙 (`#F97316`) | 六边形集群框 + 内部节点 | 同上 |
| `aws:ecs:service` / `task` | Container 橙 (`#F97316`) | 立方体容器单元 | 同上 |
| `aws:lambda:function` | Compute 橙 (`#EA580C`) | 极简 `λ` 几何符号 | 同上 |
| `aws:cw:log-group` | Observability 粉 (`#DB2777`) | 文本流波浪线 + 时钟角标 | 同上 |
| `aws:cw:alarm` | Observability 粉 (`#DB2777`) | 铃铛/脉冲折线 | 同上 |
| `aws:iam:user` / `role` / `policy` | Security 红 (`#DC2626`) | 钥匙 / 徽章盾 / 文档锁 | 同上 |
| `aws:vpc` / `subnet` | Network 紫 (`#7C3AED`) | 云框 / 虚线子网边界 | Canvas 容器标题栏 |

- **DOM 渲染**：封装通用 `<ResourceIcon iconKey="..." size={16} />`，直接以 `<svg>` 渲染。
- **Canvas 渲染**：启动时懒编译为 `Path2D`（或按 DPR 光栅化缓存为离屏 Canvas / `ImageBitmap`），单节点图标绘制耗时 < 0.01ms。

### 4.4 Canvas 拓扑分层渲染架构

```mermaid
flowchart TD
    A["CLI 数据采集 (aws_cli.rs)"] --> B["图模型构建器 (ResourceGraph)"]
    B --> C["布局引擎 (Layered DAG / 嵌套容器)"]
    C --> D["Viewport 变换矩阵 (Pan / Zoom / Fit)"]
    D --> L1["Layer 1: 点阵网格背景层"]
    D --> L2["Layer 2: 嵌套容器层 (VPC / Subnet / Cluster)"]
    D --> L3["Layer 3: 正交/贝塞尔连线与关系标签层"]
    D --> L4["Layer 4: 节点卡片层 (Path2D 图标 + 状态点 + 角标)"]
    D --> L5["Layer 5: 交互覆盖层 (Hover 高亮路径 / 选中框 / Minimap)"]
    L5 --> E["Hit-Testing (空间索引) → 点击联动详情抽屉 / 双击钻取"]
```

**关键交互与工程指标**：
1. **HiDPI 清晰度**：按 `window.devicePixelRatio` 动态缩放 backing store，避免 Retina/高分屏发虚。
2. **流畅导航**：滚轮以光标为中心无级缩放（25%–250%）、拖拽平移、`Fit to View` 一键居中、右下角 `Minimap` 缩略图导航。
3. **关联路径高亮**：Hover 或选中任意节点时，高亮其上下游一跳/多跳关联边与节点，其余元素自动降透明度（`0.22`），直观排查依赖瓶颈。
4. **节点状态反馈**：右上角渲染运行态圆点（绿色运行 / 灰色停止 / 黄色过渡 / 红色告警），与 AWS 控制台语义一致。
5. **联动与导出**：单击节点打开右侧 `ResourceDetailDrawer`；双击节点钻取到对应详情视图（如 Lambda 详情 / CloudWatch 日志流）；支持一键导出高清 PNG 与复制 JSON 图数据。

### 4.5 典型拓扑场景规划

1. **VPC 网络与计算拓扑**：`VPC -> Subnet (Public/Private) -> EC2 / NAT / IGW / Security Group / EBS Volume` 归属与挂载关系。
2. **ECS 容器编排拓扑**：`Cluster -> Service -> Task -> TaskDefinition / Security Group / Log Group` 部署与日志链路。
3. **Lambda 事件与权限拓扑**：`Trigger Source -> Lambda Function -> IAM Role (Policies) -> CloudWatch Log Group` 完整调用与权限边界。
4. **CloudWatch 告警关联视图**：以 `Alarm` 为中心展示被监控指标对应的 `EC2 / ECS / Lambda` 目标资源与当前状态传播。

---

## 5. 接口契约与数据结构草案

### 5.1 后端 Tauri 命令清单（`aws_commands.rs`）

| 命令名 | 入参 | 返回值 | 说明 |
| --- | --- | --- | --- |
| `detect_aws_cli` | `custom_path?: string` | `CliPathSettings` | 探测本地 `aws` CLI 路径与版本 |
| `list_aws_local_profiles` | - | `Vec<AwsProfileSummary>` | 解析 `~/.aws/config` 列出已有 Profile |
| `aws_configure_sso_and_login` | `AwsSsoConfigPayload` | `SalesforceSource` | 写入 `~/.aws/config`、执行 SSO 登录、校验 STS 身份并入库 |
| `aws_verify_identity` | `source_id` 或临时认证载荷 | `AwsIdentity` | 统一校验 SSO / Access Key / Assume Role 的 STS 身份（Account ID / ARN） |
| `aws_sso_login` | `source_id: string` | `AwsIdentity` | 对已有 SSO 数据源重新触发 `aws sso login` |
| `cancel_aws_sso_login` | - | `()` | 取消进行中的 SSO 登录子进程 |
| `aws_list_resources` | `source_id, region, service, resource_type, filters?, next_token?` | `AwsResourceTableResult` | 拉取列表型资源，返回标准化表格结构 |
| `aws_get_resource_detail` | `source_id, region, service, resource_type, resource_id` | `Value` | 获取单个资源完整详情 JSON（EC2/VPC/Lambda/IAM Policy 等） |
| `aws_query_log_events` | `source_id, region, log_group, start_time?, end_time?, filter_pattern?, next_token?` | `AwsLogEventsResult` | 分页拉取 CloudWatch 日志事件 |
| `aws_get_resource_topology` | `source_id, region, scope, root_id?` | `ResourceGraph` | 采集并组装指定作用域的抽象拓扑图（VPC/ECS/Lambda/Alarm） |

### 5.2 关键 TypeScript / Rust 类型草案

```ts
// AWS 认证模式。
export type AwsAuthMode = "sso" | "access_key" | "assume_role";

// AWS 数据源 configJson 结构（严禁存放 SecretAccessKey / SessionToken 明文）。
export interface AwsSourceConfig {
  authMode: AwsAuthMode;
  profile?: string;          // authMode === "sso" 或 AssumeRole 引用源 Profile 时必填
  ssoStartUrl?: string;      // SSO 门户 URL
  ssoRegion?: string;        // SSO 所在区域
  accountId?: string;        // AWS Account ID（12 位）
  roleName?: string;         // SSO Role Name
  roleArn?: string;          // authMode === "assume_role" 时目标角色 ARN
  externalId?: string;       // AssumeRole 可选 External ID（敏感时走 Keyring）
  sourceProfileOrId?: string;// AssumeRole 依赖的基础源
  sessionName?: string;      // AssumeRole 会话名
  defaultRegion: string;     // 默认工作区域，如 "ap-northeast-1"
  availableRegions?: string[]; // 可选常用区域列表
  environment?: "default" | "staging" | "prod";
  readOnly: true;            // 已确认：严格只读浏览模式
  color?: string;            // 标签颜色
}

// 统一资源表格返回结构（直接喂给现有 DataGrid）
export interface AwsResourceTableResult {
  service: string;
  resourceType: string;
  region: string;
  columns: Array<{
    name: string;
    label: string;
    dataType: string;
  }>;
  rows: Array<Record<string, unknown>>;
  nextToken?: string | null;
  executedCommand: string;  // 脱敏后的实际执行命令，提升透明性
  elapsedMs: number;
}

// CloudWatch 日志事件返回结构
export interface AwsLogEventsResult {
  logGroup: string;
  region: string;
  events: Array<{
    eventId: string;
    timestamp: number;
    ingestionTime?: number;
    logStreamName: string;
    message: string;
  }>;
  nextToken?: string | null;
  executedCommand: string;
}
```

---

## 6. 数据持久化与五级状态边界

严格遵守 `AGENTS.md` 状态分级要求：

1. **外壳与布局偏好**（`app_settings`）：仅存 AWS CLI 自定义路径 `aws_cli_path`、常用区域偏好。
2. **工作区 Tab 与草稿**：新增的 `resource` Tab 仅持久化轻量路由信息（`sourceId`、`region`、`service`、`resourceType`、`resourceId`），**不持久化**大体积资源列表、日志正文或拓扑快照。
3. **重型结果集**：资源列表、日志流、策略文档与拓扑图均按需拉取，切换非激活 Tab 时保留内存或懒加载。
4. **插件状态**：不涉及。
5. **瞬态 UI 状态**：SSO 登录进度、加载中 Spinner、筛选关键词、日志流滚动位置、Canvas 缩放/平移坐标与 Hover 状态仅存内存，禁止写盘。

---

## 7. 安全、错误处理与降级策略

| 场景 | 处理策略 |
| --- | --- |
| 本机未安装 `aws` CLI | 在连接向导顶部与树节点错误态明确提示，并提供自定义 CLI 路径配置入口 |
| SSO Token 过期 | 识别 `Error loading SSO Token` / `Token has expired` / `ExpiredToken`，展示“会话已过期”状态卡片与一键“重新 SSO 登录”按钮 |
| 权限不足（`AccessDenied`） | 保留清晰的服务与 Action 错误提示，不影响其它服务节点正常浏览 |
| Windows 子进程弹窗 / 挂起 | 强制 `CREATE_NO_WINDOW`、`--no-cli-pager`、超时强杀与取消令牌 |
| 命令注入风险 | 严格使用 `Command::args` 数组传参；校验 `profile`、`region`、`resource_id` 合法字符集 |
| 生产环境写操作（如未来扩展） | 默认开启 `readOnly = true`；任何启停/删除操作必须经过二次确认弹窗并记录审计日志 |
| 敏感信息泄漏 | 不在日志与前端回显 `AWS_SECRET_ACCESS_KEY` 或 SSO Token；Lambda 环境变量默认提供显隐切换 |

---

## 8. 面向成熟产品的分里程碑路线图与验收标准

> 每个里程碑均按生产级代码质量、完整抽象边界与单元测试覆盖交付，避免产生需要推倒重来的临时代码。按已确认策略：**先完整打磨 EC2（含 Canvas 拓扑），再逐个扩展其它服务；全程严格只读浏览**。

### M1：生产级驱动内核、三重认证与图标抽象
- [ ] 后端：`aws_cli.rs`（路径探测、原子读写 `~/.aws/config`、`aws sso login`、环境变量安全注入静态凭证、`sts assume-role` 临时凭证缓存与续期、取消与超时、`sts get-caller-identity`）
- [ ] 后端：`src-tauri/src/drivers/aws/` 实现 `DataSourceDriver`（硬锁定只读能力矩阵）并注册到 `DriverRegistry`
- [ ] 后端：`aws_commands.rs` 全异步 `spawn_blocking` 命令与审计日志接入
- [ ] 前端：`src/drivers/aws/`（`connectionSchema` 支持 SSO / Access Key / Assume Role 切换、`treeConfig`、`gridAdapter`、AWS 徽标）
- [ ] 前端：`ResourceIconRegistry` 抽象与 24×24 矢量图标定义（同时支持 DOM SVG 与 Canvas `Path2D`）
- [ ] 前端：扩展 `workspaceTabs.ts` 支持通用 `resource` Tab 与只读 `DataGrid` 适配

### M2：EC2 标杆服务深度打磨 + Canvas 2D 拓扑引擎落地
- [ ] **EC2 表格与详情**：Instances / Security Groups / Volumes 列表（复用 `DataGrid`）+ `ResourceDetailDrawer`（网络/安全组规则/标签/块存储/原始 JSON）
- [ ] **Region 切换器**：工具栏与右键菜单快速切换区域
- [ ] **通用抽象图模型与 Canvas 2D 分层渲染器**：HiDPI、点阵背景、嵌套容器（VPC/AZ/Subnet）、正交/贝塞尔连线与箭头、`Path2D` 图标缓存、状态圆点、无级缩放平移、`Fit to View`、Minimap、Hover 关联高亮、Hit-Testing 联动详情抽屉、PNG 导出
- [ ] **EC2/VPC 拓扑场景**：`aws_get_resource_topology` 并行采集并绘制 `VPC -> Subnet -> EC2 Instance / Security Group / EBS Volume` 完整归属与挂载拓扑

### M3：逐个扩展其余核心云服务（只读）
- [ ] **ECS**：Clusters / Services / Tasks 表格 + 详情抽屉 + 编排拓扑
- [ ] **CloudWatch**：Alarms / Log Groups 表格 + **`CloudWatchLogViewer` 日志流查看器**（时间范围 + Filter Pattern + 分页）+ 告警关联拓扑
- [ ] **Lambda**：Functions 表格 + **`LambdaDetailView`**（摘要卡片 + 环境变量 + 配置 JSON）+ 事件与权限拓扑
- [ ] **IAM**：Users / Roles / Policies 表格 + **`JsonDocumentView`**（CodeMirror 语法高亮）

### M4：体验打磨与服务生态扩展（严格只读）
- [ ] SSO 会话健康后台探测与一键批量同步本地 `~/.aws/config` Profile
- [ ] 跨服务全局搜索与快速跳转（按实例 ID / Name Tag / ARN 定位）
- [ ] 扩展更多只读 AWS 服务与图标（**S3**、**RDS**、**SQS/SNS**、**API Gateway**）

### 交付验证要求（遵循 `AGENTS.md`）
- `npm run build`（`tsc && vite build`）通过，零类型错误。
- `cargo check`、`cargo test` 通过，无新增全局警告抑制。
- 补充 `aws_cli.rs` 配置读写/JSON 解析、`ResourceIconRegistry`、图布局算法及 `awsDriver` 适配器单元测试。

---

## 9. 已确认决策记录

| # | 决策项 | 已确认结论 |
| --- | --- | --- |
| 1 | **认证方式范围** | 同时支持 **SSO（`aws configure sso` + 本地 Profile 导入）**、**静态 Access Key（Keyring + AEAD 加密）** 与 **IAM Role Assume（`sts assume-role` 临时凭证）** |
| 2 | **首期服务范围** | 逐个服务深度打磨，**首期聚焦 EC2**（含 Instances / Security Groups / Volumes / 详情抽屉 / Canvas VPC-EC2 拓扑），后续按 ECS → CloudWatch → Lambda → IAM 依次推进 |
| 3 | **写操作权限** | **严格只读浏览与排查**（所有能力矩阵锁定只读，不提供启停、修改、删除等写操作） |
