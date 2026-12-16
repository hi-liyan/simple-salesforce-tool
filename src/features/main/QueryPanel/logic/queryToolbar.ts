// 分页常量与归一化逻辑已下沉至 DataGrid 公共层，此处保留 re-export 以兼容旧导入。
export {
  normalizeQueryPageSize,
  PAGE_SIZE_MAX,
  PAGE_SIZE_PRESET_VALUES,
  resolveQueryPageSizeOption
} from "../../../../components/DataGrid/logic/queryPagination.ts";
export type { QueryPageSizeOption } from "../../../../components/DataGrid/logic/queryPagination.ts";
