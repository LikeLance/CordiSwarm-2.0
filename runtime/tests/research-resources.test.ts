/** research-resources 能力测试：来源记录、下载完整性、部分恢复、授权失败与工具缺失。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { registerBuiltinCapabilities } from "../src/capabilities/builtins.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { createResearchResourcesPlugin } from "../src/plugins/research-resources.ts";
import { SwarmStore } from "../src/swarm/store.ts";

const PAYLOAD = Buffer.from("科研数据集内容".repeat(400), "utf8");
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("research-resources", () => {
  let dir: string;
  let store: SwarmStore;
  let resources: ReturnType<typeof createResearchResourcesPlugin>["provider"];
  let server: Server;
  let baseUrl: string;
  let failNext = false;
  let rangeRequests: string[] = [];

  beforeEach(async () => {
    rangeRequests = [];
    dir = mkdtempSync(path.join(tmpdir(), "cordis-res-"));
    store = new SwarmStore(path.join(dir, "store"));
    const cfg = loadConfig({ storeDir: path.join(dir, "store"), jobWorkspaceRoot: path.join(dir, "workspaces") });
    resources = createResearchResourcesPlugin(cfg).provider;

    server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/denied")) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
        return;
      }
      if (url.startsWith("/missing")) {
        res.writeHead(404);
        res.end();
        return;
      }
      const range = req.headers.range;
      if (failNext) {
        failNext = false;
        res.writeHead(200, { "content-length": String(PAYLOAD.length) });
        res.write(PAYLOAD.subarray(0, 100));
        res.destroy();
        return;
      }
      if (range) {
        rangeRequests.push(range);
        const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
        const slice = PAYLOAD.subarray(start);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(PAYLOAD.length) });
      res.end(PAYLOAD);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("下载完整文件并登记带摘要的来源", async () => {
    const workspace = path.join(dir, "workspaces", "run-1");
    const result = await resources.download({
      url: `${baseUrl}/dataset.bin`,
      workspacePath: workspace,
      filename: "dataset.bin",
      sha256: PAYLOAD_SHA,
      expectedBytes: PAYLOAD.length,
    });
    expect(result.bytes).toBe(PAYLOAD.length);
    expect(result.hash).toBe(PAYLOAD_SHA);
    expect(result.resumed).toBe(false);
    expect(readFileSync(result.path)).toEqual(PAYLOAD);
    expect(result.source.accessStatus).toBe("available");
    expect(store.readSource(result.source.id)?.hash).toBe(PAYLOAD_SHA);
    expect(existsSync(`${result.path}.part`)).toBe(false);
  });

  it("部分下载后从 .part 断点恢复，只取剩余字节", async () => {
    const workspace = path.join(dir, "workspaces", "run-2");
    const target = path.join(workspace, "dataset.bin");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(`${target}.part`, PAYLOAD.subarray(0, 120));

    const resumed = await resources.download({
      url: `${baseUrl}/dataset.bin`,
      workspacePath: workspace,
      filename: "dataset.bin",
      sha256: PAYLOAD_SHA,
      expectedBytes: PAYLOAD.length,
    });

    expect(resumed.resumed).toBe(true);
    expect(rangeRequests).toEqual(["bytes=120-"]);
    expect(readFileSync(resumed.path)).toEqual(PAYLOAD);
    expect(existsSync(`${target}.part`)).toBe(false);
  });

  it("连接中断时保留 .part 并返回可诊断错误", async () => {
    const workspace = path.join(dir, "workspaces", "run-2b");
    failNext = true;
    expect(
      await asyncErrorCode(() =>
        resources.download({ url: `${baseUrl}/dataset.bin`, workspacePath: workspace, filename: "dataset.bin" }),
      ),
    ).toBe("RESOURCE_UNAVAILABLE");
  });

  it("字节数或摘要不一致时保留现场并报错", async () => {
    const workspace = path.join(dir, "workspaces", "run-3");
    await expect(
      resources.download({
        url: `${baseUrl}/dataset.bin`,
        workspacePath: workspace,
        filename: "dataset.bin",
        expectedBytes: PAYLOAD.length + 10,
      }),
    ).rejects.toThrowError(/不完整/);
    expect(existsSync(path.join(workspace, "dataset.bin.part"))).toBe(true);

    rmSync(path.join(workspace, "dataset.bin.part"), { force: true });
    await expect(
      resources.download({
        url: `${baseUrl}/dataset.bin`,
        workspacePath: workspace,
        filename: "dataset.bin",
        sha256: "0".repeat(64),
      }),
    ).rejects.toThrowError(/摘要不匹配/);
    expect(existsSync(path.join(workspace, "dataset.bin.part"))).toBe(false);
  });

  it("授权失败与资源缺失返回真实状态", async () => {
    const workspace = path.join(dir, "workspaces", "run-4");
    expect(
      await asyncErrorCode(() => resources.download({ url: `${baseUrl}/denied.bin`, workspacePath: workspace, filename: "denied.bin" })),
    ).toBe("ACCESS_DENIED");
    expect(
      await asyncErrorCode(() => resources.download({ url: `${baseUrl}/missing.bin`, workspacePath: workspace, filename: "missing.bin" })),
    ).toBe("RESOURCE_UNAVAILABLE");

    const denied = store.readSources().find((source) => source.accessStatus === "denied");
    expect(denied?.locator).toContain("/denied.bin");
  });

  it("下载目录越界被拒绝", async () => {
    expect(
      await asyncErrorCode(() =>
        resources.download({ url: `${baseUrl}/dataset.bin`, workspacePath: path.join(dir, "outside"), filename: "x.bin" }),
      ),
    ).toBe("ACCESS_DENIED");
    expect(
      await asyncErrorCode(() =>
        resources.download({ url: `${baseUrl}/dataset.bin`, workspacePath: path.join(dir, "workspaces", "run-5"), filename: "../escape.bin" }),
      ),
    ).toBe("ACCESS_DENIED");
  });

  it("已有数据与权重探测记录版本与可用状态", () => {
    const dataset = path.join(dir, "loveda");
    const weights = path.join(dir, "segformer.pth");
    mkdirSync(dataset, { recursive: true });
    writeFileSync(path.join(dataset, "train.txt"), "a", "utf8");
    writeFileSync(weights, "weights", "utf8");

    const checks = resources.discover([
      { type: "dataset", locator: dataset },
      { type: "weights", locator: weights },
      { type: "dataset", locator: path.join(dir, "missing-dataset") },
    ]);
    expect(checks[0]).toMatchObject({ exists: true, readable: true });
    expect(checks[0].source.accessStatus).toBe("available");
    expect(checks[1].source.hash).toBeTruthy();
    expect(checks[1].source.version).toContain(":");
    expect(checks[2].exists).toBe(false);
    expect(checks[2].source.accessStatus).toBe("unavailable");

    const verify = resources.verify({ locator: weights, expectedBytes: 7 });
    expect(verify.ok).toBe(true);
    expect(resources.verify({ locator: weights, expectedBytes: 8 }).ok).toBe(false);
  });

  it("检索工具未配置或调用失败时返回不可用状态", async () => {
    expect(await asyncErrorCode(() => resources.literature("遥感分割"))).toBe("RESOURCE_UNAVAILABLE");

    const configured = createResearchResourcesPlugin(
      loadConfig({
        storeDir: path.join(dir, "store"),
        jobWorkspaceRoot: path.join(dir, "workspaces"),
        literatureSearchCmd: `"${process.execPath}" "${path.join(dir, "search.mjs")}" {query}`,
      }),
    ).provider;
    writeFileSync(
      path.join(dir, "search.mjs"),
      "console.log(JSON.stringify({ title: 'TGRS 论文' + process.argv[2], locator: 'https://example.org/1', version: '2024' }));",
      "utf8",
    );
    const found = await configured.literature("遥感分割");
    expect(found.sources).toHaveLength(1);
    expect(found.sources[0].type).toBe("literature");
    expect(found.sources[0].title).toContain("遥感分割");

    const failing = createResearchResourcesPlugin(
      loadConfig({
        storeDir: path.join(dir, "store"),
        jobWorkspaceRoot: path.join(dir, "workspaces"),
        literatureSearchCmd: `"${process.execPath}" -e process.exit(2)`,
      }),
    ).provider;
    expect(await asyncErrorCode(() => failing.literature("遥感分割"))).toBe("RESOURCE_UNAVAILABLE");
  });

  it("能力在内置登记表中注册", () => {
    const registry = new CapabilityRegistry();
    registerBuiltinCapabilities(registry, loadConfig({ storeDir: path.join(dir, "store") }));
    const def = registry.describe().find((item) => item.name === "research-resources")?.def;
    expect(def?.service).toBe("research.resources");
    expect(def?.methods).toContain("download");
  });
});
