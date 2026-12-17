/** 标准二维码图片的 PNG 数据 URL 前缀。 */
export const PNG_PREFIX = "data:image/png;base64,";

/** 已发布版本使用的存储键；升级时继续读取同一份草稿和历史。 */
export const STORAGE_KEY = "qrCodeState";

/** 本地历史的最大条数。 */
export const HISTORY_LIMIT = 20;

/** 默认纠错等级与每模块像素数。 */
export const DEFAULT_OPTIONS = Object.freeze({ errorCorrectionLevel: "M", scale: 8 });

/** 统一识别变量名：以字母或下划线开头，允许 Unicode 字母、数字和连字符。 */
const VARIABLE = /#\{([\p{L}_][\p{L}\p{N}_-]*)\}/gu;

/** 按首现顺序提取变量，重复引用共用一个输入框。 */
export function listVariables(template) {
  // matchAll 不修改正则的起点，可重复用于渲染与替换。
  return [...new Set(Array.from(template.matchAll(VARIABLE), (match) => match[1]))];
}

/** 单次替换，同时报告未填写的变量；不递归解释变量值，也不改写空格或 URL。 */
export function resolveTemplate(template, values) {
  const missing = new Set();
  const text = template.replace(VARIABLE, (token, name) => {
    // 使用回调逐字插入，保留 `$&` 等有特殊替换含义的文本。
    const value = values.get(name);
    if (value === undefined || value === "") {
      missing.add(name);
      return token;
    }
    return value;
  });
  return { text, missing: [...missing] };
}

/** 校验新版仍然提供的生成参数，不沿用可能影响扫描的旧配色或留白。 */
export function normalizeOptions(raw) {
  const scale = raw?.scale;
  return {
    errorCorrectionLevel: ["L", "M", "Q", "H"].includes(raw?.errorCorrectionLevel)
      ? raw.errorCorrectionLevel : DEFAULT_OPTIONS.errorCorrectionLevel,
    scale: Number.isInteger(scale) && scale >= 4 && scale <= 12 ? scale : DEFAULT_OPTIONS.scale
  };
}

/** 从旧版和新版持久化记录提取可用内容，不从历史读取变量值。 */
export function normalizeState(raw) {
  const history = Array.isArray(raw?.history) ? raw.history : [];
  return {
    inputText: typeof raw?.inputText === "string" ? raw.inputText : "",
    options: normalizeOptions(raw?.options),
    history: history.filter((item) =>
      typeof item?.id === "string" && typeof item.inputText === "string" &&
      typeof item.createdAt === "string" && item.id && item.inputText.trim()
    ).slice(0, HISTORY_LIMIT).map(({ id, inputText, createdAt, options }) => ({
      id, inputText, createdAt, options: normalizeOptions(options)
    }))
  };
}

/** 构造待保存快照，按原始模板去重，不提交解析后的内容、变量值或图片。 */
export function createSavedState(current, inputText, options, id, createdAt) {
  const history = inputText.trim()
    ? [{ id, inputText, options, createdAt }, ...current.history.filter((item) => item.inputText !== inputText)]
      .slice(0, HISTORY_LIMIT)
    : current.history;
  return { inputText, options, history };
}

/** 渲染标准黑白 PNG；四模块静区和整数倍模块像素同时适用于预览和导出。 */
export async function renderPng(encoder, text, options) {
  // 编码器自动选择版本及掩码；容量不足时抛错，不截断输入。
  const result = await encoder.toDataURL(text, {
    type: "image/png",
    errorCorrectionLevel: options.errorCorrectionLevel,
    scale: options.scale,
    margin: 4,
    color: { dark: "#000000", light: "#FFFFFF" }
  });
  if (!result.startsWith(PNG_PREFIX)) throw new Error("二维码编码器没有生成 PNG 图片。");
  return result;
}
