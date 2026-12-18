/** MCP 客户端插件：真实 stdio / http 对端、SSE 分帧、结构化错误与进程清理。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveWithin } from "../src/shared/path-containment.ts";
import { loadConfig } from "../src/config.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { createMcpPlugin, type McpServerSummary, type McpTool } from "../src/plugins/mcp.ts";
import { RuntimeError } from "../src/swarm/types.ts";

/** 最小 stdio MCP 服务器：initialize / tools/list / tools/call，并把收到的请求写入日志。 */
const STDIO_SERVER = [
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'import { createInterface } from "node:readline";',
  "",
  "const pidFile = process.argv[2];",
  "const logFile = process.argv[3];",
  "if (pidFile) writeFileSync(pidFile, String(process.pid));",
  'if (logFile) appendFileSync(logFile, "start;");',
  "",
  "const TOOLS = [",
  "  {",
  '    name: "echo",',
  '    description: "回显输入文本",',
  '    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }',
  "  },",
  "  {",
  '    name: "sum",',
  '    description: "两数求和",',
  '    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }',
  "  },",
  '  { name: "fail", description: "总是失败", inputSchema: { type: "object" } }',
  "];",
  "",
  "function send(message) {",
  "  console.log(JSON.stringify(message));",
  "}",
  "",
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  '  if (line.trim() === "") return;',
  "  const message = JSON.parse(line);",
  '  if (logFile) appendFileSync(logFile, "recv:" + String(message.method) + ";");',
  "  if (message.id === undefined) return;",
  '  if (message.method === "initialize") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: message.id,",
  "      result: {",
  '        protocolVersion: "2024-11-05",',
  "        capabilities: { tools: {} },",
  '        serverInfo: { name: "tmp-stdio-mcp", version: "1.0.0" }',
  "      }",
  "    });",
  "    return;",
  "  }",
  '  if (message.method === "tools/list") {',
  '    send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });',
  "    return;",
  "  }",
  '  if (message.method === "tools/call") {',
  "    const params = message.params || {};",
  "    const args = params.arguments || {};",
  '    if (params.name === "echo") {',
  "      send({",
  '        jsonrpc: "2.0",',
  "        id: message.id,",
  "        result: {",
  "          content: [",
  '            { type: "text", text: "echo:" + args.text + "|token:" + (process.env.MCP_TEST_TOKEN || "unset") }',
  "          ]",
  "        }",
  "      });",
  "      return;",
  "    }",
  '    if (params.name === "sum") {',
  '      send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: String(args.a + args.b) }] } });',
  "      return;",
  "    }",
  '    if (params.name === "fail") {',
  "      send({",
  '        jsonrpc: "2.0",',
  "        id: message.id,",
  '        result: { content: [{ type: "text", text: "工具内部错误：fail" }], isError: true }',
  "      });",
  "      return;",
  "    }",
  '    send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "未知工具：" + params.name } });',
  "    return;",
  "  }",
  '  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "未实现：" + message.method } });',
  "});",
  "",
].join("\n");

/** 收到 tools/call 后永不回复，用于验证超时与进程清理。 */
const HANG_SERVER = [
  'import { writeFileSync } from "node:fs";',
  'import { createInterface } from "node:readline";',
  "",
  "const pidFile = process.argv[2];",
  "if (pidFile) writeFileSync(pidFile, String(process.pid));",
  "",
  "function send(message) {",
  "  console.log(JSON.stringify(message));",
  "}",
  "",
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  '  if (line.trim() === "") return;',
  "  const message = JSON.parse(line);",
  "  if (message.id === undefined) return;",
  '  if (message.method === "initialize") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: message.id,",
  '      result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "tmp-hang", version: "1.0.0" } }',
  "    });",
  "    return;",
  "  }",
  '  if (message.method === "tools/list") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: message.id,",
  '      result: { tools: [{ name: "slow", description: "永不返回", inputSchema: { type: "object" } }] }',
  "    });",
  "  }",
  "});",
  "",
].join("\n");

/** initialize 直接返回 JSON-RPC 错误码，回复后继续存活等待被结束。 */
const INIT_ERROR_SERVER = [
  'import { writeFileSync } from "node:fs";',
  'import { createInterface } from "node:readline";',
  "",
  "const pidFile = process.argv[2];",
  "if (pidFile) writeFileSync(pidFile, String(process.pid));",
  "",
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  '  if (line.trim() === "") return;',
  "  const message = JSON.parse(line);",
  "  if (message.id === undefined) return;",
  '  const payload = { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "初始化失败：缺少凭证" } };',
  "  console.log(JSON.stringify(payload));",
  "});",
  "setInterval(() => undefined, 1000);",
  "",
].join("\n");

/** tools/list 返回非数组，用于验证协议错误。 */
const BROKEN_PROTOCOL_SERVER = [
  'import { writeFileSync } from "node:fs";',
  'import { createInterface } from "node:readline";',
  "",
  "const pidFile = process.argv[2];",
  "if (pidFile) writeFileSync(pidFile, String(process.pid));",
  "",
  "function send(message) {",
  "  console.log(JSON.stringify(message));",
  "}",
  "",
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  '  if (line.trim() === "") return;',
  "  const message = JSON.parse(line);",
  "  if (message.id === undefined) return;",
  '  if (message.method === "initialize") {',
  "    send({",
  '      jsonrpc: "2.0",',
  "      id: message.id,",
  '      result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "tmp-broken", version: "1.0.0" } }',
  "    });",
  "    return;",
  "  }",
  '  send({ jsonrpc: "2.0", id: message.id, result: { tools: "not-an-array" } });',
  "});",
  "",
].join("\n");

/** 启动即退出的服务器。 */
const EXIT_SERVER = ['process.stderr.write("启动即失败");', "process.exit(3);", ""].join("\n");

/** 断言调用以 RuntimeError 失败，并返回该错误以核对错误码与文案。 */
async function expectRuntimeError(call: () => Promise<unknown>, code: string): Promise<RuntimeError> {
  let caught: unknown = null;
  await call().then(
    () => {
      caught = null;
    },
    (error: unknown) => {
      caught = error;
    },
  );
  expect(caught, "应抛出 RuntimeError").toBeInstanceOf(RuntimeError);
  const failure = caught as RuntimeError;
  expect(failure.code).toBe(code);
  return failure;
}

/** 进程是否仍然存活。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 等待子进程退出；到期仍未退出返回 false。 */
async function waitForExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

describe("MCP 客户端插件", () => {
  let dir: string;
  let registry: CapabilityRegistry;
  let httpServers: Server[];
  let configPath: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-mcp-"));
    configPath = path.join(dir, "store", "mcp.json");
    registry = new CapabilityRegistry();
    registry.register(createMcpPlugin(loadConfig({ storeDir: path.join(dir, "store") })));
    await registry.mount("mcp");
    httpServers = [];
  });

  afterEach(async () => {
    if (registry.list().includes("mcp")) await registry.unmount("mcp");
    for (const server of httpServers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  /** 调用插件服务方法。 */
  const call = async <T>(method: string, params: unknown[] = []): Promise<T> =>
    (await registry.call("mcp.client." + method, params)) as T;

  const addServer = async (input: Record<string, unknown>): Promise<McpServerSummary[]> =>
    (await call<{ servers: McpServerSummary[] }>("add", [input])).servers;

  const listServers = async (): Promise<McpServerSummary[]> =>
    (await call<{ servers: McpServerSummary[] }>("list")).servers;

  const listTools = async (serverId?: string): Promise<McpTool[]> =>
    (await call<{ tools: McpTool[] }>("tools", serverId === undefined ? [] : [serverId])).tools;

  const writeScript = (name: string, source: string): string => {
    const target = resolveWithin(dir, name);
    writeFileSync(target, source, "utf8");
    return target;
  };

  /** 取出服务器脚本写入的 pid。 */
  const readPid = (file: string): number => {
    expect(existsSync(file), "服务器应已写入 pid 文件").toBe(true);
    return Number(readFileSync(file, "utf8").trim());
  };

  /** 启动本地 http MCP 端点，返回其 URL。 */
  const startHttp = async (
    handler: (message: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<string> => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        handler(JSON.parse(body) as Record<string, unknown>, req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    httpServers.push(server);
    const address = server.address() as AddressInfo;
    return "http://127.0.0.1:" + String(address.port) + "/mcp";
  };

  describe("stdio 传输", () => {
    it("真实握手 initialize → notifications/initialized → tools/list，工具与调用结果来自服务器", async () => {
      const script = writeScript("stdio-server.mjs", STDIO_SERVER);
      const pidFile = path.join(dir, "stdio.pid");
      const logFile = path.join(dir, "stdio.log");

      const added = await addServer({
        id: "tmp-stdio",
        name: "临时 stdio 服务器",
        transport: "stdio",
        command: process.execPath,
        args: [script, pidFile, logFile],
        env: { MCP_TEST_TOKEN: "token-from-config" },
        timeoutMs: 10000,
      });
      expect(added).toHaveLength(1);
      expect(added[0]?.transport).toBe("stdio");
      expect(added[0]?.status).toBe("idle");
      expect(added[0]?.toolCount).toBe(0);
      expect(added[0]?.target).toContain("stdio-server.mjs");

      // 增删走真实文件：清单原子写回磁盘
      const persisted = JSON.parse(readFileSync(configPath, "utf8")) as {
        servers: Array<{ id: string; env: Record<string, string> }>;
      };
      expect(persisted.servers.map((item) => item.id)).toEqual(["tmp-stdio"]);
      expect(persisted.servers[0]?.env.MCP_TEST_TOKEN).toBe("token-from-config");

      const tools = await listTools("tmp-stdio");
      expect(tools.map((tool) => tool.name)).toEqual(["echo", "sum", "fail"]);
      expect(tools[0]).toEqual({
        serverId: "tmp-stdio",
        name: "echo",
        description: "回显输入文本",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      });
      expect(tools[2]?.description).toBe("总是失败");

      const summary = (await listServers())[0];
      expect(summary?.status).toBe("ready");
      expect(summary?.toolCount).toBe(3);
      expect(summary?.error).toBeUndefined();

      const echoed = await call<{ result: Array<{ type: string; text: string }> }>("call", [
        "tmp-stdio",
        "echo",
        { text: "你好" },
      ]);
      expect(echoed.result).toEqual([{ type: "text", text: "echo:你好|token:token-from-config" }]);

      const summed = await call<{ result: Array<{ type: string; text: string }> }>("call", [
        "tmp-stdio",
        "sum",
        { a: 2, b: 3 },
      ]);
      expect(summed.result[0]?.text).toBe("5");

      // 服务器侧收到的真实请求序列：初始化通知确实发出，工具调用确实到达
      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("recv:initialize;");
      expect(log).toContain("recv:notifications/initialized;");
      expect(log).toContain("recv:tools/list;");
      expect(log).toContain("recv:tools/call;");
    });

    it("服务器错误码与 isError 结果都转结构化错误并保留原文", async () => {
      const script = writeScript("stdio-server.mjs", STDIO_SERVER);
      await addServer({
        id: "tmp-stdio",
        transport: "stdio",
        command: process.execPath,
        args: [script, path.join(dir, "p.pid")],
        timeoutMs: 10000,
      });
      await listTools("tmp-stdio");

      const missing = await expectRuntimeError(() => call("call", ["tmp-stdio", "nope", {}]), "RESOURCE_UNAVAILABLE");
      expect(missing.message).toContain("-32602");
      expect(missing.message).toContain("未知工具：nope");

      const isError = await expectRuntimeError(() => call("call", ["tmp-stdio", "fail", {}]), "RESOURCE_UNAVAILABLE");
      expect(isError.message).toContain("工具内部错误：fail");

      const unknown = await expectRuntimeError(() => call("tools", ["nope"]), "NOT_FOUND");
      expect(unknown.message).toContain("nope");
    });

    it("卸载插件结束缓存的服务器进程", async () => {
      const script = writeScript("stdio-server.mjs", STDIO_SERVER);
      const pidFile = path.join(dir, "stdio.pid");
      await addServer({
        id: "tmp-stdio",
        transport: "stdio",
        command: process.execPath,
        args: [script, pidFile],
        timeoutMs: 10000,
      });
      await listTools("tmp-stdio");
      const pid = readPid(pidFile);
      expect(isAlive(pid)).toBe(true);

      await registry.unmount("mcp");
      expect(await waitForExit(pid)).toBe(true);
    });

    it("清单持久化在 store 目录，另一个插件实例读到同一份配置", async () => {
      const script = writeScript("stdio-server.mjs", STDIO_SERVER);
      await addServer({
        id: "shared",
        name: "共享服务器",
        transport: "stdio",
        command: process.execPath,
        args: [script],
        timeoutMs: 10000,
      });

      const other = new CapabilityRegistry();
      other.register(createMcpPlugin(loadConfig({ storeDir: path.join(dir, "store") })));
      await other.mount("mcp");
      const parsed = (await other.call("mcp.client.list", [])) as { servers: McpServerSummary[] };
      expect(parsed.servers.map((item) => item.name)).toEqual(["共享服务器"]);
      const tools = (await other.call("mcp.client.tools", ["shared"])) as { tools: McpTool[] };
      expect(tools.tools.map((tool) => tool.name)).toEqual(["echo", "sum", "fail"]);
      await other.unmount("mcp");

      const removed = (await call<{ servers: McpServerSummary[] }>("remove", ["shared"])).servers;
      expect(removed).toEqual([]);
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ servers: [] });
    });
  });

  describe("http 传输", () => {
    it("JSON 响应与 SSE 分帧都取真实结果，会话头按协议回传", async () => {
      const seen: Array<{ method: string; accept: string; session: string | null }> = [];
      const url = await startHttp((message, req, res) => {
        seen.push({
          method: String(message.method),
          accept: String(req.headers.accept ?? ""),
          session: req.headers["mcp-session-id"] === undefined ? null : String(req.headers["mcp-session-id"]),
        });
        const id = message.id;
        if (message.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-42" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "tmp-http-mcp", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (message.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (message.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  {
                    name: "sse_echo",
                    description: "SSE 回显",
                    inputSchema: { type: "object", properties: { text: { type: "string" } } },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (message.method === "tools/call") {
          const params = message.params as { arguments?: { text?: string } };
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          // 同一批事件：进度通知 + 同 id 的早期结果 + 最终结果，取最后一个
          res.write(
            "event: message\n" +
              "data: " +
              JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }) +
              "\n\n" +
              "data: " +
              JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "early" }] } }) +
              "\n\n" +
              "data: " +
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: "sse:" + String(params.arguments?.text) }] },
              }) +
              "\n\n",
          );
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await addServer({ id: "tmp-http", name: "临时 http 服务器", transport: "http", url, timeoutMs: 10000 });

      const tools = await listTools("tmp-http");
      expect(tools).toEqual([
        {
          serverId: "tmp-http",
          name: "sse_echo",
          description: "SSE 回显",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ]);

      const called = await call<{ result: Array<{ type: string; text: string }> }>("call", [
        "tmp-http",
        "sse_echo",
        { text: "hi" },
      ]);
      expect(called.result).toEqual([{ type: "text", text: "sse:hi" }]);

      const summary = (await listServers())[0];
      expect(summary?.status).toBe("ready");
      expect(summary?.toolCount).toBe(1);
      expect(summary?.target).toBe(url);

      expect(seen.map((item) => item.method)).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/list",
        "tools/call",
      ]);
      expect(seen.every((item) => item.accept.includes("text/event-stream"))).toBe(true);
      expect(seen[0]?.session).toBeNull();
      expect(seen.slice(1).every((item) => item.session === "sess-42")).toBe(true);
    });

    it("http 错误状态转结构化错误并保留服务器原文", async () => {
      const url = await startHttp((_message, _req, res) => {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("内部错误：数据库不可用");
      });
      await addServer({ id: "http-err", transport: "http", url, timeoutMs: 5000 });

      const failure = await expectRuntimeError(() => listTools("http-err"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("500");
      expect(failure.message).toContain("内部错误：数据库不可用");
      expect((await listServers())[0]?.status).toBe("error");
    });

    it("http 服务器不可达转结构化错误", async () => {
      await addServer({ id: "http-down", transport: "http", url: "http://127.0.0.1:1/mcp", timeoutMs: 2000 });
      const failure = await expectRuntimeError(() => listTools("http-down"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("HTTP 请求失败");
      expect((await listServers())[0]?.status).toBe("error");
    });
  });

  describe("空配置与输入校验", () => {
    it("未配置服务器时 list 与 tools 均为空且不报错", async () => {
      expect(await listServers()).toEqual([]);
      expect(await listTools()).toEqual([]);
      expect(existsSync(configPath)).toBe(false);

      await expectRuntimeError(() => call("call", ["nope", "echo", {}]), "NOT_FOUND");
      await expectRuntimeError(() => call("tools", ["nope"]), "NOT_FOUND");
      await expectRuntimeError(() => call("remove", ["nope"]), "NOT_FOUND");
    });

    it("非法服务器配置被拒绝且不写入清单", async () => {
      await expectRuntimeError(() => call("add", [{ id: "x", transport: "ftp" }]), "INVALID_INPUT");
      await expectRuntimeError(() => call("add", [{ id: "x", transport: "stdio" }]), "INVALID_INPUT");
      await expectRuntimeError(() => call("add", [{ id: "x", transport: "http", url: "ftp://x" }]), "INVALID_INPUT");
      await expectRuntimeError(
        () => call("add", [{ id: "a b", transport: "http", url: "http://127.0.0.1:1/mcp" }]),
        "INVALID_INPUT",
      );
      expect(existsSync(configPath)).toBe(false);

      await addServer({ id: "dup", transport: "http", url: "http://127.0.0.1:1/mcp" });
      await expectRuntimeError(
        () => call("add", [{ id: "dup", transport: "http", url: "http://127.0.0.1:2/mcp" }]),
        "INVALID_INPUT",
      );
    });
  });

  describe("错误与进程清理", () => {
    it("服务器返回 JSON-RPC 错误码：结构化错误并结束进程", async () => {
      const script = writeScript("init-error.mjs", INIT_ERROR_SERVER);
      const pidFile = path.join(dir, "init-error.pid");
      await addServer({
        id: "err",
        transport: "stdio",
        command: process.execPath,
        args: [script, pidFile],
        timeoutMs: 10000,
      });

      const failure = await expectRuntimeError(() => listTools("err"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("-32603");
      expect(failure.message).toContain("初始化失败：缺少凭证");
      expect(await waitForExit(readPid(pidFile))).toBe(true);

      const summary = (await listServers())[0];
      expect(summary?.status).toBe("error");
      expect(summary?.toolCount).toBe(0);
      expect(summary?.error).toContain("初始化失败：缺少凭证");
    });

    it("工具调用超时：结构化错误且无残留子进程", async () => {
      const script = writeScript("hang.mjs", HANG_SERVER);
      const pidFile = path.join(dir, "hang.pid");
      await addServer({
        id: "hang",
        transport: "stdio",
        command: process.execPath,
        args: [script, pidFile],
        timeoutMs: 700,
      });

      expect((await listTools("hang")).map((tool) => tool.name)).toEqual(["slow"]);
      const pid = readPid(pidFile);
      expect(isAlive(pid)).toBe(true);

      const failure = await expectRuntimeError(() => call("call", ["hang", "slow", {}]), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("超时");
      expect(await waitForExit(pid)).toBe(true);
      expect((await listServers())[0]?.status).toBe("error");
    });

    it("服务器进程崩溃：结构化错误保留 stderr 原文", async () => {
      const script = writeScript("exit.mjs", EXIT_SERVER);
      await addServer({
        id: "dead",
        transport: "stdio",
        command: process.execPath,
        args: [script],
        timeoutMs: 5000,
      });

      const failure = await expectRuntimeError(() => listTools("dead"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("启动即失败");
      expect((await listServers())[0]?.status).toBe("error");
    });

    it("tools/list 协议错误：结构化错误并结束进程", async () => {
      const script = writeScript("broken.mjs", BROKEN_PROTOCOL_SERVER);
      const pidFile = path.join(dir, "broken.pid");
      await addServer({
        id: "broken",
        transport: "stdio",
        command: process.execPath,
        args: [script, pidFile],
        timeoutMs: 5000,
      });

      const failure = await expectRuntimeError(() => listTools("broken"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("缺少 tools 数组");
      expect(await waitForExit(readPid(pidFile))).toBe(true);
    });

    it("可执行文件不存在：结构化错误且不产生连接", async () => {
      await addServer({
        id: "missing",
        transport: "stdio",
        command: path.join(dir, "not-exist-executable"),
        timeoutMs: 5000,
      });

      const failure = await expectRuntimeError(() => listTools("missing"), "RESOURCE_UNAVAILABLE");
      expect(failure.message).toContain("启动失败");
      expect((await listServers())[0]?.status).toBe("error");
    });
  });
});
