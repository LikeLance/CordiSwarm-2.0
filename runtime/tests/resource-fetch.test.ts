/** resource-fetch 能力测试：计划探测、断点续传、摘要校验、路径边界与进度/清单/校验。 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createResourceFetchPlugin } from "../src/plugins/resource-fetch.ts";
import type {
  ResourceDownloadRequest,
  ResourceDownloadResult,
  ResourceListItem,
  ResourcePlan,
  ResourcePlanRequest,
  ResourceProgress,
  ResourceProgressRequest,
  ResourceVerifyRequest,
  ResourceVerifyResult,
} from "../src/plugins/resource-fetch.ts";
import { SwarmStore } from "../src/swarm/store.ts";

const SESSION = "session-fetch-1";
const PAYLOAD = Buffer.from("权重与数据集二进制内容".repeat(300), "utf8");
const PAYLOAD_SHA = createHash("sha256").update(PAYLOAD).digest("hex");
const INTERRUPT_BYTES = 128;

interface FetchApi {
  plan(input: ResourcePlanRequest): Promise<ResourcePlan>;
  download(input: ResourceDownloadRequest): Promise<ResourceDownloadResult>;
  progress(input: ResourceProgressRequest): Promise<ResourceProgress>;
  list(input: { sessionId: string }): Promise<{ items: ResourceListItem[] }>;
  verify(input: ResourceVerifyRequest): Promise<ResourceVerifyResult>;
}

async function asyncErrorCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("resource-fetch", () => {
  let dir: string;
  let store: SwarmStore;
  let api: FetchApi;
  let workspace: string;
  let server: Server;
  let baseUrl: string;
  let failNext = false;
  let rangeRequests: string[] = [];

  beforeEach(async () => {
    rangeRequests = [];
    failNext = false;
    dir = mkdtempSync(path.join(tmpdir(), "cordis-fetch-"));
    workspace = path.join(dir, "workspaces", "sessions", SESSION);
    store = new SwarmStore(path.join(dir, "store"));
    api = createResourceFetchPlugin(
      loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces", "sessions"),
      }),
    ).provider as unknown as FetchApi;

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
      if (failNext) {
        failNext = false;
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(PAYLOAD.length) });
        res.write(PAYLOAD.subarray(0, INTERRUPT_BYTES));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      const range = req.headers.range;
      if (range) {
        if (range !== "bytes=0-0") rangeRequests.push(range);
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

  it("正常下载数据集并通过 sha256 校验，产物登记真实摘要", async () => {
    const url = `${baseUrl}/dataset.bin`;
    const planned = await api.plan({
      sessionId: SESSION,
      items: [
        { url, kind: "dataset", sha256: PAYLOAD_SHA },
        { url: `${baseUrl}/weights/model.bin`, kind: "weights", sha256: PAYLOAD_SHA, bytes: PAYLOAD.length },
      ],
    });
    expect(planned.items[0]).toMatchObject({ url, kind: "dataset", target: "datasets/dataset.bin", exists: false, sizeBytes: 0 });
    expect(planned.items[0].sha256Match).toBeUndefined();
    expect(planned.items[1].target).toBe("weights/model.bin");

    const result = await api.download({ sessionId: SESSION, url, kind: "dataset", sha256: PAYLOAD_SHA });
    expect(result).toMatchObject({ path: "datasets/dataset.bin", bytes: PAYLOAD.length, resumed: false, sha256: PAYLOAD_SHA });
    const target = path.join(workspace, "datasets", "dataset.bin");
    expect(readFileSync(target)).toEqual(PAYLOAD);
    expect(existsSync(`${target}.part`)).toBe(false);

    const artifacts = store.readArtifacts({ sessionId: SESSION });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      kind: "dataset",
      relativePath: "datasets/dataset.bin",
      hash: PAYLOAD_SHA,
      bytes: PAYLOAD.length,
      sourceRef: url,
    });

    const again = await api.plan({ sessionId: SESSION, items: [{ url, kind: "dataset", sha256: PAYLOAD_SHA }] });
    expect(again.items[0]).toMatchObject({ exists: true, sizeBytes: PAYLOAD.length, sha256Match: true });
    const wrong = await api.plan({ sessionId: SESSION, items: [{ url, kind: "dataset", sha256: "0".repeat(64) }] });
    expect(wrong.items[0].sha256Match).toBe(false);
  });

  it("连接中断保留 .part 且不落主文件，第二次请求按 Range 续传成功", async () => {
    const url = `${baseUrl}/dataset.bin`;
    const target = path.join(workspace, "datasets", "dataset.bin");
    failNext = true;
    expect(
      await asyncErrorCode(() => api.download({ sessionId: SESSION, url, kind: "dataset", sha256: PAYLOAD_SHA })),
    ).toBe("RESOURCE_UNAVAILABLE");
    expect(statSync(`${target}.part`).size).toBe(INTERRUPT_BYTES);
    expect(existsSync(target)).toBe(false);
    expect(store.readArtifacts({ sessionId: SESSION })).toHaveLength(0);

    const partBytes = statSync(`${target}.part`).size;
    const resumed = await api.download({ sessionId: SESSION, url, kind: "dataset", sha256: PAYLOAD_SHA });
    expect(rangeRequests).toEqual([`bytes=${partBytes}-`]);
    expect(resumed).toMatchObject({ path: "datasets/dataset.bin", bytes: PAYLOAD.length, resumed: true, sha256: PAYLOAD_SHA });
    expect(readFileSync(target)).toEqual(PAYLOAD);
    expect(existsSync(`${target}.part`)).toBe(false);
  });

  it("sha256 不一致报 CHECKSUM_MISMATCH 并清理 .part 且不登记产物", async () => {
    const url = `${baseUrl}/dataset.bin`;
    const target = path.join(workspace, "datasets", "dataset.bin");
    expect(
      await asyncErrorCode(() => api.download({ sessionId: SESSION, url, kind: "dataset", sha256: "0".repeat(64) })),
    ).toBe("CHECKSUM_MISMATCH");
    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}.part`)).toBe(false);
    expect(store.readArtifacts({ sessionId: SESSION })).toHaveLength(0);
  });

  it("非 http(s) URL 与越界目标返回结构化错误且不落盘", async () => {
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: "file:///tmp/a.bin", kind: "dataset" }))).toBe("INVALID_INPUT");
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: "ftp://host/a.bin", kind: "dataset" }))).toBe("INVALID_INPUT");
    expect(await asyncErrorCode(() => api.plan({ sessionId: SESSION, items: [{ url: "file:///tmp/a.bin", kind: "dataset" }] }))).toBe("INVALID_INPUT");
    expect(await asyncErrorCode(() => api.plan({ sessionId: SESSION, items: [] }))).toBe("INVALID_INPUT");

    const escape = `${baseUrl}/dataset.bin`;
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: escape, kind: "dataset", name: "../escape.bin" }))).toBe("ACCESS_DENIED");
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: escape, kind: "dataset", name: "sub/escape.bin" }))).toBe("ACCESS_DENIED");
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: escape, kind: "dataset", name: path.join(dir, "abs.bin") }))).toBe("ACCESS_DENIED");
    expect(await asyncErrorCode(() => api.verify({ sessionId: SESSION, path: path.join(dir, "outside.bin"), sha256: PAYLOAD_SHA }))).toBe("ACCESS_DENIED");
    expect(await asyncErrorCode(() => api.verify({ sessionId: SESSION, path: "../../store/x.bin", sha256: PAYLOAD_SHA }))).toBe("ACCESS_DENIED");
    expect(existsSync(path.join(workspace, "escape.bin"))).toBe(false);
    expect(existsSync(path.join(dir, "escape.bin"))).toBe(false);
    expect(existsSync(path.join(dir, "workspaces", "store"))).toBe(false);
    expect(existsSync(path.join(dir, "store", "x.bin"))).toBe(false);

    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: `${baseUrl}/denied.bin`, kind: "dataset" }))).toBe("ACCESS_DENIED");
    expect(await asyncErrorCode(() => api.download({ sessionId: SESSION, url: `${baseUrl}/missing.bin`, kind: "dataset" }))).toBe("RESOURCE_UNAVAILABLE");
    expect(await asyncErrorCode(() => api.verify({ sessionId: SESSION, path: "datasets/none.bin", sha256: PAYLOAD_SHA }))).toBe("NOT_FOUND");
  });

  it("progress/list/verify 反映真实文件状态", async () => {
    const url = `${baseUrl}/dataset.bin`;
    const target = path.join(workspace, "datasets", "dataset.bin");

    const idle = await api.progress({ sessionId: SESSION, url });
    expect(idle).toMatchObject({ bytes: 0, total: PAYLOAD.length, percent: 0, done: false, partPath: "datasets/dataset.bin.part" });
    expect((await api.list({ sessionId: SESSION })).items).toEqual([]);

    failNext = true;
    await asyncErrorCode(() => api.download({ sessionId: SESSION, url, kind: "dataset" }));
    const partBytes = statSync(`${target}.part`).size;
    const partial = await api.progress({ sessionId: SESSION, url });
    expect(partial).toMatchObject({
      bytes: partBytes,
      total: PAYLOAD.length,
      percent: Math.round((partBytes / PAYLOAD.length) * 100),
      done: false,
      partPath: "datasets/dataset.bin.part",
    });
    expect((await api.list({ sessionId: SESSION })).items).toEqual([]);

    await api.download({ sessionId: SESSION, url, kind: "dataset", sha256: PAYLOAD_SHA });
    const complete = await api.progress({ sessionId: SESSION, url });
    expect(complete).toMatchObject({ bytes: PAYLOAD.length, total: PAYLOAD.length, percent: 100, done: true });

    const items = (await api.list({ sessionId: SESSION })).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: "datasets/dataset.bin", kind: "dataset", bytes: PAYLOAD.length, sha256: PAYLOAD_SHA, verified: true });

    expect(await api.verify({ sessionId: SESSION, path: "datasets/dataset.bin", sha256: PAYLOAD_SHA })).toEqual({ ok: true, actual: PAYLOAD_SHA });
    expect(await api.verify({ sessionId: SESSION, path: "datasets/dataset.bin", sha256: "0".repeat(64) })).toEqual({ ok: false, actual: PAYLOAD_SHA });

    writeFileSync(target, "tampered", "utf8");
    const tampered = (await api.list({ sessionId: SESSION })).items;
    expect(tampered[0].verified).toBe(false);
    expect(tampered[0].sha256).not.toBe(PAYLOAD_SHA);
    expect(tampered[0].bytes).toBe(8);
  });
});
