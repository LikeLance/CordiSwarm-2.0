/** DSH 插件包兼容层（dsh-compat）的结构化错误。 */

/** 兼容层错误码。 */
export type DshCompatCode =
  | "UNSUPPORTED_API"
  | "ACCESS_DENIED"
  | "PACKAGE_NOT_FOUND"
  | "MANIFEST_INVALID"
  | "IMPORT_FAILED"
  | "PLUGIN_SHAPE_INVALID"
  | "INVALID_DEFINITION"
  | "PLUGIN_ALREADY_LOADED"
  | "PLUGIN_NOT_LOADED"
  | "HOST_NOT_MOUNTED";

/**
 * 带错误码的兼容层错误。
 *
 * 不支持的 DSH 宿主 API 一律以 code = "UNSUPPORTED_API" 抛出，绝不静默降级为空实现；
 * api 字段记录触发点（如 "ctx.llm"）与 DSH 出处，便于定位缺口。
 */
export class DshCompatError extends Error {
  readonly code: DshCompatCode;
  /** 触发错误的 DSH API 路径；非 API 触发的失败为 undefined。 */
  readonly api?: string;

  constructor(code: DshCompatCode, message: string, api?: string) {
    super(message);
    this.name = "DshCompatError";
    this.code = code;
    this.api = api;
  }
}

/** 构造 UNSUPPORTED_API：消息携带 API 路径与 DSH 出处。 */
export function unsupportedApi(api: string, dshRef?: string): DshCompatError {
  const ref = dshRef === undefined ? "" : "（DSH " + dshRef + "）";
  return new DshCompatError("UNSUPPORTED_API", "UNSUPPORTED_API: " + api + " 未实现：dsh-compat 无对应 shim" + ref, api);
}

/** 构造 ACCESS_DENIED：文件系统访问越出会话工作区 / 允许根。 */
export function accessDenied(api: string, target: string, roots: readonly string[]): DshCompatError {
  return new DshCompatError(
    "ACCESS_DENIED",
    "ACCESS_DENIED: " + api + " 拒绝访问工作区外的路径 " + target + "（允许根：" + roots.join(", ") + "）",
    api,
  );
}

/** DSH FsErrorCode（packages/fs/fs/src/types.ts:175-188）。 */
export type FsErrorCode =
  | "FS_NOT_FOUND"
  | "FS_NOT_DIRECTORY"
  | "FS_NOT_TEXT"
  | "FS_NOT_REGULAR_FILE"
  | "FS_TOO_LARGE"
  | "FS_PERMISSION_DENIED"
  | "FS_SANDBOX_DENIED"
  | "FS_IO_ERROR"
  | "FS_STALE_VERSION"
  | "FS_NOT_OBSERVED"
  | "FS_AMBIGUOUS_EDIT"
  | "FS_EDIT_NOT_FOUND"
  | "FS_ABORTED";

/**
 * FsError 的本地等价物（packages/fs/fs/src/types.ts:196-203）：name 与 code 与 DSH 一致，
 * 使按 error.code 分支的插件代码可用。
 */
export class FsCompatError extends Error {
  readonly code: FsErrorCode;

  constructor(message: string, code: FsErrorCode, options?: ErrorOptions) {
    super(message, options);
    this.name = "FsError";
    this.code = code;
  }
}

/** 错误 → 单行文本。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
