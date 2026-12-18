import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import { writeJsonAtomic } from "../shared/json-store.ts";
import { resolveWithin } from "../shared/path-containment.ts";
import { RuntimeError } from "../swarm/types.ts";

/**
 * DSH hooks 协议桥能力 "hooks"：读取 DSH 形状的 hooks.json，真实执行 hook 命令，
 * 按 dsh-hook-protocol 的退出码 / stdout JSON 约定解析结果，并把每次真实执行落盘。
 *
 * - 事件名、payload 字段、退出码与超时语义取自 DSH 的 dsh-hooks-claude-code 桥
 *   （packages/hooks/hooks-claude-code/src/index.ts、packages/hooks/hook-protocol/src/{codec,runner,matcher}.ts）。
 * - 配置为 DSH 的 { hooks: { <EventName>: [ { matcher?, hooks: [ { type: "command", command, timeout? } ] } ] } }；
 *   timeout 单位为秒（DSH 线格式），缺省用 DSH 默认 600000ms。
 * - 每个 hook 独立执行：任一 hook 非零退出 / 无法启动 / 超时都只影响它自己的结果。
 */

/** DSH 支持的钩子事件名全集（与 dsh-hooks-claude-code/src/config.ts 的 CLAUDE_EVENTS 一致）。 */
export const DSH_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SubagentStart",
  "SubagentStop",
] as const;

/** 本桥实现的事件名。 */
export type DshHookEvent = (typeof DSH_HOOK_EVENTS)[number];

/** DSH 协议默认单钩子超时（毫秒）：dsh-hook-protocol/src/runner.ts 的 DEFAULT_HOOK_TIMEOUT_MS。 */
export const DSH_DEFAULT_HOOK_TIMEOUT_MS = 600_000;

/** DSH 的阻断退出码：stdout/stderr 里的原因进入模型可见信息。 */
const DSH_BLOCKING_EXIT_CODE = 2;

/** 单个输出流写入记录的上限，超出部分截断并标记。 */
const MAX_STREAM_CHARS = 65_536;

/** hooks 配置文件（相对 storeDir）与真实执行记录文件（相对 storeDir）。 */
export const HOOKS_CONFIG_FILE = "hooks.json";
export const HOOK_RUNS_FILE = "hook-runs.jsonl";

/** 决策收敛结果：DSH 的 allow/deny/modify 表达，无表态为 none。 */
export type HookDecision = "allow" | "deny" | "modify" | "none";

/** 列表条目：来自真实配置的一条 hook。 */
export interface HookListItem {
  id: string;
  event: DshHookEvent;
  matcher: string | null;
  command: string;
  source: string;
  enabled: boolean;
}

/** 配置里的一条 hook（含定位与启用状态）。 */
export interface HookEntry extends HookListItem {
  /** 超时秒数（DSH 线格式）；缺省用 DSH_DEFAULT_HOOK_TIMEOUT_MS。 */
  timeout?: number;
}

/** DSH 解析出的结构化输出字段（codec.ts 的 HookOutput 去掉原始流字段）。 */
export interface HookStructuredOutput {
  decision?: "approve" | "allow" | "block" | "deny" | "ask";
  reason?: string;
  continue?: boolean;
  stopReason?: string;
  hookEventName?: string;
  additionalContext?: string;
  systemMessage?: string;
  updatedInput?: Record<string, unknown>;
}

/** 单次真实执行结果。 */
export interface HookRunResult {
  hookId: string;
  /** 进程退出码；null 表示被信号终止或未能启动（DSH：无干净退出码，按非阻断错误处理）。 */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  decision: HookDecision;
  output?: HookStructuredOutput;
  durationMs: number;
  timedOut: boolean;
}

/** 落盘的一条真实执行记录。 */
export interface HookRunRecord extends HookRunResult {
  event: DshHookEvent;
  command: string;
  matcher: string | null;
  cwd: string;
  sessionId?: string;
  startedAt: string;
}

interface ParsedHookOutput extends HookStructuredOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** 事件是否属于 DSH 协议。 */
export function isDshHookEvent(value: unknown): value is DshHookEvent {
  return typeof value === "string" && (DSH_HOOK_EVENTS as readonly string[]).includes(value);
}

/** 匹配器通配符：缺省 / 空串 / "*" 匹配所有（matcher.ts 的 isMatchAll）。 */
function isMatchAll(matcher: string | null): boolean {
  return matcher === null || matcher === "" || matcher === "*";
}

/** Claude Code 方言的字面量匹配器：纯字母数字下划线加竖线，其余按正则解释。 */
const CLAUDE_LITERAL = /^[A-Za-z0-9_|]+$/;

function compileRegex(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

/** DSH 的 matcherDiagnostic：通配符与可编译模式有效，非法正则返回诊断文本。 */
function matcherDiagnostic(matcher: string | null): string | undefined {
  if (isMatchAll(matcher)) return undefined;
  const pattern = matcher as string;
  if (CLAUDE_LITERAL.test(pattern)) return undefined;
  return compileRegex(pattern) === undefined ? `非法的 claude-code 匹配器正则：${JSON.stringify(pattern)}` : undefined;
}

/** DSH 的 matchesMatcher（claude-code 方言）：字面量精确匹配竖线分隔项，否则无锚点正则；非法正则不匹配。 */
function matchesMatcher(matcher: string | null, query: string): boolean {
  if (isMatchAll(matcher)) return true;
  const pattern = matcher as string;
  if (CLAUDE_LITERAL.test(pattern)) return pattern.split("|").includes(query);
  return compileRegex(pattern)?.test(query) ?? false;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function str(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" ? value : undefined;
}

function bool(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key];
  return typeof value === "boolean" ? value : undefined;
}

/** 事件→匹配主体：DSH 在 UserPromptSubmit / Stop 上忽略 matcher。 */
function subjectOf(event: DshHookEvent, payload: Record<string, unknown>): string {
  if (event === "PreToolUse" || event === "PostToolUse") return str(payload, "tool_name") ?? "";
  if (event === "SessionStart") return str(payload, "source") ?? "";
  if (event === "SubagentStart" || event === "SubagentStop") return str(payload, "agent_type") ?? "";
  return "";
}

/** hook 命令的稳定 id：同一 (event, matcher, command, 重复序号) 始终得到同一 id。 */
function deriveHookId(event: string, matcher: string | null, command: string, ordinal: number): string {
  const digest = createHash("sha256").update(`${event}\u0000${matcher ?? ""}\u0000${command}\u0000${ordinal}`).digest("hex");
  return `hook-${digest.slice(0, 12)}`;
}

/** 读配置：DSH 的 { hooks: {...} } 包装或裸事件表；非法条目跳过，非 command 类型跳过。 */
function parseConfig(raw: unknown, source: string): HookEntry[] {
  const root = asObject(raw);
  const hooksMap = root ? asObject(root.hooks) ?? root : undefined;
  if (!hooksMap) return [];
  const entries: HookEntry[] = [];
  for (const event of DSH_HOOK_EVENTS) {
    const rawGroups = hooksMap[event];
    if (!Array.isArray(rawGroups)) continue;
    const seen = new Map<string, number>();
    for (const rawGroup of rawGroups) {
      const group = asObject(rawGroup);
      if (!group || !Array.isArray(group.hooks)) continue;
      // DSH 在 UserPromptSubmit / Stop 上丢弃 matcher（这两个事件没有匹配主体）。
      const matcher = event === "UserPromptSubmit" || event === "Stop"
        ? null
        : typeof group.matcher === "string" ? group.matcher : null;
      for (const rawHook of group.hooks) {
        const hook = asObject(rawHook);
        if (!hook) continue;
        const type = typeof hook.type === "string" ? hook.type : "command";
        if (type !== "command") continue;
        const command = str(hook, "command");
        if (command === undefined) continue;
        const timeout = typeof hook.timeout === "number" ? hook.timeout
          : typeof hook.timeoutSec === "number" ? hook.timeoutSec : undefined;
        const key = `${matcher ?? ""}\u0000${command}`;
        const ordinal = seen.get(key) ?? 0;
        seen.set(key, ordinal + 1);
        const id = typeof hook.id === "string" && hook.id.trim() !== "" ? hook.id : deriveHookId(event, matcher, command, ordinal);
        entries.push({
          id,
          event,
          matcher,
          command,
          source,
          enabled: hook.enabled === false ? false : true,
          ...(timeout !== undefined ? { timeout } : {}),
        });
      }
    }
  }
  return entries;
}

/** 配置条目→DSH 形状：按事件与 matcher 重新分组，保持顺序。 */
function buildConfig(entries: HookEntry[]): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const event of DSH_HOOK_EVENTS) {
    const ofEvent = entries.filter((entry) => entry.event === event);
    if (ofEvent.length === 0) continue;
    const groups = new Map<string | null, Array<Record<string, unknown>>>();
    for (const entry of ofEvent) {
      const list = groups.get(entry.matcher) ?? [];
      list.push({
        id: entry.id,
        type: "command",
        command: entry.command,
        ...(entry.timeout !== undefined ? { timeout: entry.timeout } : {}),
        ...(entry.enabled ? {} : { enabled: false }),
      });
      groups.set(entry.matcher, list);
    }
    hooks[event] = [...groups.entries()].map(([matcher, list]) => ({
      ...(matcher !== null ? { matcher } : {}),
      hooks: list,
    }));
  }
  return { hooks };
}

/** 截断单个输出流，标记被截断。 */
function capStream(text: string): string {
  return text.length > MAX_STREAM_CHARS ? `${text.slice(0, MAX_STREAM_CHARS)}…[truncated]` : text;
}

/** 旧版顶层 decision 只接受 approve/block。 */
function topLevelDecision(value: string | undefined): HookStructuredOutput["decision"] {
  return value === "approve" || value === "block" ? value : undefined;
}

/** hookSpecificOutput.permissionDecision 只接受 allow/deny/ask。 */
function permissionDecision(value: string | undefined): HookStructuredOutput["decision"] {
  return value === "allow" || value === "deny" || value === "ask" ? value : undefined;
}

/** codec.ts applyStructured：事件名不匹配时丢弃事件作用域字段。 */
function applyStructured(output: ParsedHookOutput, parsed: Record<string, unknown>, expectedEventName: string): void {
  const cont = bool(parsed, "continue");
  if (cont !== undefined) output.continue = cont;
  const stopReason = str(parsed, "stopReason");
  if (stopReason !== undefined) output.stopReason = stopReason;
  const systemMessage = str(parsed, "systemMessage");
  if (systemMessage !== undefined) output.systemMessage = systemMessage;

  const top = topLevelDecision(str(parsed, "decision"));
  if (top !== undefined) output.decision = top;
  const topReason = str(parsed, "reason");
  if (topReason !== undefined) output.reason = topReason;

  const hso = asObject(parsed.hookSpecificOutput);
  if (!hso) return;
  const eventName = str(hso, "hookEventName");
  if (eventName !== undefined) output.hookEventName = eventName;
  if (eventName !== expectedEventName) return;
  const permission = permissionDecision(str(hso, "permissionDecision"));
  if (permission !== undefined) output.decision = permission;
  const permissionReason = str(hso, "permissionDecisionReason");
  if (permissionReason !== undefined) output.reason = permissionReason;
  const additionalContext = str(hso, "additionalContext");
  if (additionalContext !== undefined) output.additionalContext = additionalContext;
  const updatedInput = asObject(hso.updatedInput);
  if (updatedInput !== undefined) output.updatedInput = updatedInput;
}

/** codec.ts parseHookOutput：退出码 2 阻断，退出码 0 才解析 stdout JSON，其余为非阻断错误。 */
function decodeHookOutput(exitCode: number | null, stdout: string, stderr: string, expectedEventName: string): ParsedHookOutput {
  const trimmedErr = stderr.trim();
  const trimmedOut = stdout.trim();
  const output: ParsedHookOutput = { exitCode, stdout: trimmedOut, stderr: trimmedErr };

  if (exitCode === DSH_BLOCKING_EXIT_CODE) {
    output.decision = "block";
    if (trimmedErr.length > 0) output.reason = trimmedErr;
  }

  if (exitCode === 0 && trimmedOut.startsWith("{")) {
    let raw: unknown;
    try {
      raw = JSON.parse(trimmedOut);
    } catch {
      raw = undefined;
    }
    const parsed = asObject(raw);
    if (parsed) applyStructured(output, parsed, expectedEventName);
  }

  return output;
}

/** 结构化字段：无任何字段时返回 undefined。 */
function structuredOutputOf(parsed: ParsedHookOutput): HookStructuredOutput | undefined {
  const output: HookStructuredOutput = {
    ...(parsed.decision !== undefined ? { decision: parsed.decision } : {}),
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    ...(parsed.continue !== undefined ? { continue: parsed.continue } : {}),
    ...(parsed.stopReason !== undefined ? { stopReason: parsed.stopReason } : {}),
    ...(parsed.hookEventName !== undefined ? { hookEventName: parsed.hookEventName } : {}),
    ...(parsed.additionalContext !== undefined ? { additionalContext: parsed.additionalContext } : {}),
    ...(parsed.systemMessage !== undefined ? { systemMessage: parsed.systemMessage } : {}),
    ...(parsed.updatedInput !== undefined ? { updatedInput: parsed.updatedInput } : {}),
  };
  return Object.keys(output).length > 0 ? output : undefined;
}

/** 收敛为桥接层决策：block/deny 与 ask 都按最严格侧记为 deny，输入改写记为 modify。 */
function foldDecision(parsed: ParsedHookOutput): HookDecision {
  if (parsed.decision === "deny" || parsed.decision === "block") return "deny";
  if (parsed.decision === "ask") return "deny";
  if (parsed.updatedInput !== undefined) return "modify";
  if (parsed.decision === "allow" || parsed.decision === "approve") return "allow";
  return "none";
}

/** 结束进程树：POSIX 杀进程组，Windows 用 taskkill /T（DSH 执行器的进程组取消语义）。 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill();
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* 进程组已退出 */
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* 进程已退出 */
  }
}

/** 单条记录的行数限制归一化。 */
function recentLimit(value: unknown): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 50;
  return Math.max(1, Math.min(parsed, 500));
}

/** 非对象参数按空对象处理，数组/标量拒绝。 */
function optionsOf(value: unknown, method: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeError("INVALID_INPUT", `hooks.bridge.${method} 参数必须是对象`);
  }
  return value as Record<string, unknown>;
}

/** 把 hook 命令串拆成 argv：按空白分段，单双引号内的空白与操作符作为字面量保留。 */
function hookArgv(command: string): string[] {
  const argv: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        argv.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) throw new Error(`hook 命令引号未闭合：${command}`);
  if (hasToken) argv.push(current);
  return argv;
}

export function createHooksPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const configFile = resolveWithin(cfg.storeDir, HOOKS_CONFIG_FILE);
  const runsFile = resolveWithin(cfg.storeDir, HOOK_RUNS_FILE);

  /** 宽容读取：文件缺失或损坏时没有可用 hook（DSH 桥同样是记录警告后不注册任何 hook）。 */
  const readEntries = (): HookEntry[] => {
    try {
      return parseConfig(JSON.parse(readFileSync(configFile, "utf8")) as unknown, configFile);
    } catch {
      return [];
    }
  };

  /** 写入前读取：文件存在但不是 DSH 事件表时拒绝覆盖，避免原子写抹掉原始配置。 */
  const readEntriesForWrite = (): HookEntry[] => {
    if (!existsSync(configFile)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(configFile, "utf8")) as unknown;
    } catch (error) {
      throw new RuntimeError("INVALID_INPUT", `hooks 配置无法解析：${configFile}（${error instanceof Error ? error.message : String(error)}）`);
    }
    const root = asObject(raw);
    const hooksMap = root ? asObject(root.hooks) ?? root : undefined;
    if (hooksMap === undefined) {
      throw new RuntimeError("INVALID_INPUT", `hooks 配置不是 DSH 事件表：${configFile}`);
    }
    return parseConfig(raw, configFile);
  };

  const persist = (entries: HookEntry[]): void => {
    writeJsonAtomic(configFile, buildConfig(entries));
  };

  const listItems = (entries: HookEntry[]): HookListItem[] =>
    entries.map((entry) => ({
      id: entry.id,
      event: entry.event,
      matcher: entry.matcher,
      command: entry.command,
      source: entry.source,
      enabled: entry.enabled,
    }));

  const requireEntry = (entries: HookEntry[], id: unknown): HookEntry => {
    if (typeof id !== "string" || id.trim() === "") {
      throw new RuntimeError("INVALID_INPUT", "hooks.bridge 需要非空 hookId");
    }
    const entry = entries.find((item) => item.id === id.trim());
    if (!entry) throw new RuntimeError("NOT_FOUND", `hook 不存在：${id}`);
    return entry;
  };

  /** 工作目录：取 DSH payload 的 cwd，非法目录按 DSH 执行器的不可用工作目录处理。 */
  const resolveCwd = (payload: Record<string, unknown>): { cwd: string; error?: string } => {
    const declared = str(payload, "cwd");
    if (declared === undefined || declared.trim() === "") {
      return { cwd: process.cwd() };
    }
    const resolved = path.resolve(declared);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      return { cwd: resolved, error: `工作目录不可用：${resolved}` };
    }
    return { cwd: resolved };
  };

  const appendRun = (record: HookRunRecord): void => {
    mkdirSync(path.dirname(runsFile), { recursive: true });
    appendFileSync(runsFile, `${JSON.stringify(record)}\n`, "utf8");
  };

  /** 真实执行一条 hook：stdin 写 DSH payload，超时按 DSH 的秒级 timeout，失败只影响自身。 */
  const runOne = (entry: HookEntry, event: DshHookEvent, payload: Record<string, unknown>): Promise<HookRunResult> => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const stdin = `${JSON.stringify(payload)}\n`;
    const timeoutMs = entry.timeout !== undefined ? entry.timeout * 1000 : DSH_DEFAULT_HOOK_TIMEOUT_MS;
    const { cwd, error } = resolveCwd(payload);
    const sessionId = str(payload, "session_id");

    return new Promise<HookRunResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;

      const finish = (exitCode: number | null, stdout: string, stderr: string): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        const decoded = decodeHookOutput(exitCode, stdout, stderr, event);
        const structured = structuredOutputOf(decoded);
        const durationMs = Date.now() - started;
        const result: HookRunResult = {
          hookId: entry.id,
          exitCode,
          stdout: capStream(decoded.stdout),
          stderr: capStream(decoded.stderr),
          decision: foldDecision(decoded),
          durationMs,
          timedOut,
          ...(structured !== undefined ? { output: structured } : {}),
        };
        appendRun({
          ...result,
          event,
          command: entry.command,
          matcher: entry.matcher,
          cwd,
          ...(sessionId !== undefined && sessionId !== "" ? { sessionId } : {}),
          startedAt,
        });
        resolve(result);
      };

      if (error !== undefined) {
        // 无法启动 = 非阻断错误：无退出码，失败信息记在 stderr（DSH runner 的 catch 分支）。
        finish(null, "", error);
        return;
      }

      let child: ChildProcess;
      try {
        const argv = hookArgv(entry.command);
        if (argv.length === 0) throw new Error("hook 命令为空");
        child = spawn(argv[0]!, argv.slice(1), {
          cwd,
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32",
          env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
        });
      } catch (spawnError) {
        finish(null, "", spawnError instanceof Error ? spawnError.message : String(spawnError));
        return;
      }

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.stdin?.on("error", () => { /* hook 提前退出时忽略写入失败 */ });
      child.stdin?.end(stdin);

      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);

      child.on("error", (spawnError: Error) => {
        finish(null, stdout, `${stderr}${stderr === "" ? "" : "\n"}${spawnError.message}`);
      });
      child.on("close", (code: number | null) => {
        // 超时先于退出：按 DSH 的首次原因分类，记无干净退出码。
        finish(timedOut ? null : code, stdout, stderr);
      });
    });
  };

  const provider: Record<string, (...params: unknown[]) => unknown> = {
    /** 真实配置里的 hook 列表。 */
    list: () => ({ hooks: listItems(readEntries()) }),

    /** 新增一条 hook：校验事件名与匹配器后原子写配置。 */
    add: (...params: unknown[]) => {
      const input = optionsOf(params[0], "add");
      const event = input.event;
      if (!isDshHookEvent(event)) {
        throw new RuntimeError("INVALID_INPUT", `未知的 DSH hook 事件：${String(event)}（可选：${DSH_HOOK_EVENTS.join(", ")}）`);
      }
      const command = input.command;
      if (typeof command !== "string" || command.trim() === "") {
        throw new RuntimeError("INVALID_INPUT", "hooks.bridge.add 需要非空 command");
      }
      const matcher = input.matcher === undefined || input.matcher === null ? null : String(input.matcher);
      const diagnostic = matcherDiagnostic(matcher);
      if (diagnostic !== undefined) throw new RuntimeError("INVALID_INPUT", diagnostic);
      if (input.timeout !== undefined && (typeof input.timeout !== "number" || !(input.timeout > 0))) {
        throw new RuntimeError("INVALID_INPUT", "hooks.bridge.add 的 timeout 必须是正数（秒）");
      }
      const source = typeof input.source === "string" && input.source.trim() !== "" ? input.source : configFile;
      const entries = readEntriesForWrite();
      const entry: HookEntry = {
        id: deriveHookId(event, matcher, command, entries.filter((item) => item.event === event).length),
        event,
        matcher,
        command,
        source,
        enabled: input.enabled === false ? false : true,
        ...(typeof input.timeout === "number" ? { timeout: input.timeout } : {}),
      };
      const next = [...entries, entry];
      persist(next);
      return { hook: listItems([entry])[0] };
    },

    /** 删除一条 hook：按 id 定位，原子写配置。 */
    remove: (...params: unknown[]) => {
      const input = optionsOf(params[0], "remove");
      const entries = readEntriesForWrite();
      const entry = requireEntry(entries, input.id);
      persist(entries.filter((item) => item.id !== entry.id));
      return { removed: entry.id };
    },

    /** 启用 / 停用一条 hook：原子写配置。 */
    setEnabled: (...params: unknown[]) => {
      const input = optionsOf(params[0], "setEnabled");
      if (typeof input.enabled !== "boolean") {
        throw new RuntimeError("INVALID_INPUT", "hooks.bridge.setEnabled 需要 enabled 布尔值");
      }
      const entries = readEntriesForWrite();
      const entry = requireEntry(entries, input.id);
      const next = entries.map((item) => (item.id === entry.id ? { ...item, enabled: input.enabled as boolean } : item));
      persist(next);
      return { hook: listItems(next.filter((item) => item.id === entry.id))[0] };
    },

    /** 触发某事件：真实执行全部匹配且启用的 hook，结果互不影响。 */
    fire: async (...params: unknown[]) => {
      const input = optionsOf(params[0], "fire");
      const event = input.event;
      if (!isDshHookEvent(event)) {
        throw new RuntimeError("INVALID_INPUT", `未知的 DSH hook 事件：${String(event)}（可选：${DSH_HOOK_EVENTS.join(", ")}）`);
      }
      const payload = asObject(input.payload);
      if (payload === undefined) {
        throw new RuntimeError("INVALID_INPUT", "hooks.bridge.fire 需要 payload 对象");
      }
      // 桥拥有触发事件：payload 按 DSH 形状带上 hook_event_name。
      const stdinPayload: Record<string, unknown> = { ...payload, hook_event_name: event };
      const subject = subjectOf(event, stdinPayload);
      const matched = readEntries().filter(
        (entry) => entry.enabled && entry.event === event && matchesMatcher(entry.matcher, subject),
      );
      const results = await Promise.all(matched.map((entry) => runOne(entry, event, stdinPayload)));
      return { results };
    },

    /** 最近的真实执行记录（新的在前）。 */
    recent: (...params: unknown[]) => {
      const input = optionsOf(params[0], "recent");
      const limit = recentLimit(input.limit);
      if (!existsSync(runsFile)) return { runs: [] };
      const lines = readFileSync(runsFile, "utf8").split("\n").filter((line) => line.trim() !== "");
      const runs: HookRunRecord[] = [];
      for (const line of lines.slice(-limit).reverse()) {
        try {
          runs.push(JSON.parse(line) as HookRunRecord);
        } catch {
          /* 跳过损坏行 */
        }
      }
      return { runs };
    },
  };

  return {
    name: "hooks",
    def: {
      service: "hooks.bridge",
      methods: ["list", "add", "remove", "setEnabled", "fire", "recent"],
      description: "DSH hooks 协议桥：真实执行 hook 命令并解析决策",
    },
    provider,
  };
}

export default createHooksPlugin;
