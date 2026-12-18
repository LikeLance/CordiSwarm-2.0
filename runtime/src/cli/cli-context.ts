import { RuntimeRpcClient, resolveRpcUrl } from "../shared/rpc-client.ts";

/** 子命令共用的调用上下文：位置参数、取值旗标、--json 输出与退出码约定。 */
export interface CliContext {
  /** 是否输出原始 RPC JSON。 */
  readonly json: boolean;
  /** 命令位置参数：跳过 --flag 及其取值。 */
  readonly positional: string[];
  /** Runtime RPC 客户端。 */
  readonly client: RuntimeRpcClient;
  /** 读取取值旗标；缺失返回 undefined。 */
  flag(name: string): string | undefined;
  /** 读取数值旗标；缺失返回 undefined。 */
  numberFlag(name: string): number | undefined;
  /** 人读摘要或 --json 原始结果。 */
  emit(value: unknown): void;
  /** RPC 失败：打印真实错误码与消息，返回非零退出码。 */
  fail(reply: { error?: string; code?: string }): number;
  /** 用法错误：打印用法，返回非零退出码。 */
  usage(text: string): number;
  /** 幂等请求标识。 */
  requestId(): string;
}

/** 布尔旗标：只影响行为，不作为位置参数。 */
const BOOLEAN_FLAGS = new Set(["--json", "--follow", "--approve", "--revise"]);

/** 取值旗标：提取位置参数时跳过其取值，避免把 --url 等取值当成命令参数。 */
const VALUE_FLAGS = new Set([
  "--url", "--title", "--text", "--version", "--after", "--limit", "--offset", "--digest", "--feedback",
  "--session", "--workspace", "--query", "--content", "--description", "--tags", "--status",
  "--sandbox", "--approval", "--tool", "--args", "--timeout",
]);

/** 解析 argv：--url 决定端点，--json 决定输出格式。 */
export function createCliContext(argv: string[]): CliContext {
  const json = argv.includes("--json");
  const args = argv.filter((item) => !BOOLEAN_FLAGS.has(item));
  const client = new RuntimeRpcClient(resolveRpcUrl(argv));
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (VALUE_FLAGS.has(item)) {
      index += 1;
      continue;
    }
    if (item.startsWith("--")) continue;
    positional.push(item);
  }
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  return {
    json,
    positional,
    client,
    flag,
    numberFlag: (name) => {
      const value = flag(name);
      return value === undefined ? undefined : Number(value);
    },
    emit: (value) => {
      console.log(json ? JSON.stringify(value, null, 2) : formatCliResult(value));
    },
    fail: (reply) => {
      console.error("[cordiswarm] 失败：" + (reply.error ?? "未知错误") + (reply.code ? "（" + reply.code + "）" : ""));
      return 1;
    },
    usage: (text) => {
      console.error(text);
      return 1;
    },
    requestId: () => "cli-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
  };
}

/** 单行预览：折叠空白并截断，用于列表与详情的人读输出。 */
export function oneLine(text: unknown, max = 120): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max) + "…" : value;
}

/** 人类可读的 CLI 输出。 */
export function formatCliResult(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return String(value);
  const record = value as Record<string, unknown>;
  return Object.entries(record)
    .map(([key, item]) => key + ": " + (typeof item === "object" && item !== null ? JSON.stringify(item) : String(item)))
    .join("\n");
}
