/** server.ts 测试：startServer 随机端口、/rpc 方法路由（runtime.status / capability.mount / capability.list）、close 释放端口。 */

import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { startServer, VERSION, type ServerHandle } from "../src/server.ts";

const handles: ServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => undefined);
  }
});

describe("server.startServer", () => {
  it("port:0 获取随机可用端口", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);

    expect(handle.port).toBeGreaterThan(0);
    expect(handle.server).toBeDefined();
    expect(handle.registry).toBeDefined();
  });

  it("GET /health 返回 ok", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);

    const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("POST /rpc runtime.status 返回 ok:true 且 result.version", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);

    const res = await fetch(`http://127.0.0.1:${handle.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "runtime.status", params: {} }),
    });
    const body = (await res.json()) as { ok: boolean; result: { version: string; port: number; mounted: string[]; registered: unknown[] } };

    expect(body.ok).toBe(true);
    expect(body.result.version).toBe(VERSION);
    expect(body.result.port).toBe(handle.port);
    expect(Array.isArray(body.result.mounted)).toBe(true);
    expect(Array.isArray(body.result.registered)).toBe(true);
  });

  it("POST /rpc 拒绝空目标与非法能力参数，并返回结构化错误", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const base = `http://127.0.0.1:${handle.port}/rpc`;

    const emptyGoal = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "swarm.create_team", params: { goal: "   " } }),
    });
    const emptyGoalBody = (await emptyGoal.json()) as { ok: boolean; error?: string };
    expect(emptyGoalBody.ok).toBe(false);
    expect(emptyGoalBody.error).toContain("非空字符串");

    const invalidCapability = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "capability.mount", params: {} }),
    });
    const invalidCapabilityBody = (await invalidCapability.json()) as { ok: boolean; error?: string };
    expect(invalidCapabilityBody.ok).toBe(false);
    expect(invalidCapabilityBody.error).toContain("capability.mount");
  });

  it("capability.mount 后 capability.list 含新挂载能力", async () => {
    const handle = await startServer({ port: 0 });
    handles.push(handle);
    const base = `http://127.0.0.1:${handle.port}/rpc`;

    const before = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "capability.list", params: {} }),
    });
    const beforeBody = (await before.json()) as { ok: boolean; result: string[] };
    expect(beforeBody.ok).toBe(true);
    expect(beforeBody.result).not.toContain("kb-recipes");

    const mount = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "capability.mount", params: { name: "kb-recipes" } }),
    });
    const mountBody = (await mount.json()) as { ok: boolean; result: string[] };
    expect(mountBody.ok).toBe(true);
    expect(mountBody.result).toContain("kb-recipes");

    const after = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "capability.list", params: {} }),
    });
    const afterBody = (await after.json()) as { ok: boolean; result: string[] };
    expect(afterBody.ok).toBe(true);
    expect(afterBody.result).toContain("kb-recipes");

    const unmount = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "capability.unmount", params: { name: "kb-recipes" } }),
    });
    const unmountBody = (await unmount.json()) as { ok: boolean; result: string[] };
    expect(unmountBody.ok).toBe(true);
    expect(unmountBody.result).not.toContain("kb-recipes");
  });

  it("close() 后端口可被重新绑定（端口释放）", async () => {
    const handle = await startServer({ port: 0 });
    const port = handle.port;
    await handle.close();
    handles.splice(handles.indexOf(handle), 1);

    // 同一端口应能被新 server 绑定，说明已释放
    await new Promise<void>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(port, "127.0.0.1", () => {
        srv.close(() => resolve());
      });
    });
  });
});
