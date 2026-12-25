import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDesktopUpdate, cleanInstalledUpdates, DesktopInstallerCache } from "../src/desktop-updates.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const win = "CordiSwarm-Setup-x64.exe";
const mac = "CordiSwarm-macOS-universal.dmg";
function github(overrides: object = {}) {
  return async () => Response.json({
    tag_name: "v2.0.10", prerelease: false, draft: false, body: "- 示例\n- https://example.org",
    assets: [win, mac].map(name => ({ name, size: 1024, state: "uploaded", browser_download_url: "https://example.org" })),
    ...overrides,
  });
}
describe("desktop updates", () => {
  it.each([["win32", win], ["darwin", mac]] as const)("selects a pinned %s installer", async (platform, name) => {
    const result = await checkDesktopUpdate("2.0.9", platform, github());
    expect(result).toMatchObject({
      version: "2.0.10", notes: ["示例"],
      downloadUrl: "https://github.com/LikeLance/CordiSwarm-2.0/releases/download/v2.0.10/" + name,
    });
  });
  it.each(["2.0.10", "2.1.0", "3.0.0"])("does not downgrade %s", async version => {
    expect(await checkDesktopUpdate(version, "win32", github())).toBeNull();
  });
  it.each([{ prerelease: true }, { draft: true }])("ignores unpublished builds %o", async flags => {
    expect(await checkDesktopUpdate("2.0.3", "darwin", github(flags))).toBeNull();
  });
  it("distinguishes unavailable installers and network errors from an up-to-date client", async () => {
    await expect(checkDesktopUpdate("2.0.3", "darwin", github({ assets: [] }))).rejects.toThrow("Installer");
    await expect(checkDesktopUpdate("2.0.3", "win32", async () => new Response("", { status: 403 }))).rejects.toThrow("403");
  });
});

describe("managed installer cache", () => {
  let directory: string;
  let cache: DesktopInstallerCache | undefined;
  afterEach(async () => {
    await cache?.close();
    vi.unstubAllGlobals();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  it("downloads once, keeps pending updates, and removes packages after successful upgrade", async () => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-installers-"));
    const offer = (await checkDesktopUpdate("2.0.9", "win32", github()))!;
    const request = vi.fn(async () => new Response(new Uint8Array(1024)));
    vi.stubGlobal("fetch", request);
    cache = new DesktopInstallerCache(directory, "2.0.9", "win32");
    expect(request).not.toHaveBeenCalled();
    cache.start(offer);
    cache.start(offer);
    await cache.settled();
    expect(cache.status).toMatchObject({ state: "ready", bytes: 1024, version: "2.0.10" });
    expect(request).toHaveBeenCalledTimes(1);
    const file = path.join(directory, "2.0.10", win);
    expect(readFileSync(file).byteLength).toBe(1024);
    cache.start(offer);
    await cache.settled();
    expect(request).toHaveBeenCalledTimes(1);
    cleanInstalledUpdates(directory, "2.0.9");
    expect(existsSync(file)).toBe(true);
    await cache.close();
    cache = new DesktopInstallerCache(directory, "2.0.10", "win32");
    expect(existsSync(file)).toBe(false);
  });
  it.each(["win32", "darwin"] as const)("cleans only managed installed packages on %s", async platform => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-cleanup-"));
    const offer = (await checkDesktopUpdate("2.0.9", platform, github()))!;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(1024))));
    cache = new DesktopInstallerCache(directory, "2.0.9", platform);
    cache.start(offer);
    await cache.settled();
    const folder = path.join(directory, "2.0.10");
    const userFile = path.join(folder, "notes.txt");
    writeFileSync(userFile, "保留");
    const future = path.join(directory, "2.1.0");
    mkdirSync(future);
    writeFileSync(path.join(future, win), "newer");
    const downloads = path.join(directory, "Downloads");
    mkdirSync(downloads);
    writeFileSync(path.join(downloads, win), "manual");
    cleanInstalledUpdates(directory, "2.0.10");
    expect(existsSync(path.join(folder, platform === "darwin" ? mac : win))).toBe(false);
    expect(readFileSync(userFile, "utf8")).toBe("保留");
    expect(existsSync(path.join(future, win))).toBe(true);
    expect(existsSync(path.join(downloads, win))).toBe(true);
  });
  it("removes partial downloads and retries without claiming success", async () => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-retry-"));
    const offer = (await checkDesktopUpdate("2.0.9", "darwin", github()))!;
    const request = vi.fn().mockResolvedValueOnce(new Response("short"))
      .mockResolvedValueOnce(new Response(new Uint8Array(1024)));
    vi.stubGlobal("fetch", request);
    cache = new DesktopInstallerCache(directory, "2.0.9", "darwin");
    cache.start(offer);
    await cache.settled();
    expect(cache.status.state).toBe("error");
    expect(existsSync(path.join(directory, "2.0.10", mac + ".part"))).toBe(false);
    cache.start(offer);
    await cache.settled();
    expect(cache.status.state).toBe("ready");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("downloads multiple ranges in parallel and joins out-of-order responses", async () => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-ranges-"));
    const data = Buffer.alloc(5 * 1024 * 1024 + 77);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const offer = (await checkDesktopUpdate("2.0.9", "win32", github({
      assets: [{ name: win, id: 32, state: "uploaded", size: data.length }],
    })))!;
    let active = 0, peak = 0;
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("range")!;
      const [start, end] = range.slice(6).split("-").map(Number);
      const payload = data.subarray(start, end + 1);
      const body = new ReadableStream({
        async start(controller) {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setTimeout(resolve, start === 0 ? 50 : 5));
          controller.enqueue(payload);
          controller.close();
          active--;
        },
      });
      return new Response(body, { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${data.length}` } });
    });
    vi.stubGlobal("fetch", request);
    cache = new DesktopInstallerCache(directory, "2.0.9", "win32");
    cache.start(offer);
    await cache.settled();
    expect(peak).toBeGreaterThan(1);
    expect(cache.status).toMatchObject({ state: "ready", bytes: data.length });
    expect(readFileSync(path.join(directory, offer.version, win)).equals(data)).toBe(true);
  });

  it("keeps downloaded bytes across a restart and retries a truncated range from its last byte", async () => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-resume-"));
    const offer = (await checkDesktopUpdate("2.0.9", "win32", github()))!;
    const ranges: string[] = [];
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("range")!;
      ranges.push(range);
      const bytes = ranges.length === 1 ? 300 : ranges.length === 2 ? 400 : 324;
      return new Response(new Uint8Array(bytes).fill(ranges.length), {
        status: 206, headers: { "Content-Range": "bytes " + range.slice(6) + "/1024" },
      });
    });
    vi.stubGlobal("fetch", request);
    cache = new DesktopInstallerCache(directory, "2.0.9", "win32");
    cache.start(offer);
    await vi.waitFor(() => expect(cache?.status.bytes).toBe(300));
    await cache.close();
    cache = new DesktopInstallerCache(directory, "2.0.9", "win32");
    cache.start(offer);
    await cache.settled();
    expect(ranges).toEqual(["bytes=0-1023", "bytes=300-1023", "bytes=700-1023"]);
    expect(cache.status).toMatchObject({ state: "ready", bytes: 1024 });
    expect(readFileSync(path.join(directory, offer.version, win))).toEqual(
      Buffer.concat([Buffer.alloc(300, 1), Buffer.alloc(400, 2), Buffer.alloc(324, 3)]),
    );
  });

  it("rejects mismatched ranges and removes installed partial chunks only", async () => {
    directory = mkdtempSync(path.join(tmpdir(), "cordi-invalid-range-"));
    const offer = (await checkDesktopUpdate("2.0.9", "win32", github()))!;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(1024), {
      status: 206, headers: { "Content-Range": "bytes 1-1024/1025" },
    })));
    cache = new DesktopInstallerCache(directory, "2.0.9", "win32");
    cache.start(offer);
    await cache.settled();
    expect(cache.status.state).toBe("error");
    const file = path.join(directory, offer.version, win);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file + ".part-22-0", "partial");
    writeFileSync(file + ".part-old", "user");
    cleanInstalledUpdates(directory, offer.version);
    expect(existsSync(file + ".part-22-0")).toBe(false);
    expect(existsSync(file + ".part-old")).toBe(true);
  });
});
