import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync, renameSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const repository = "LikeLance/CordiSwarm-2.0";

function parseVersion(value: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match?.slice(1).map(Number);
}

interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: Array<{ id?: number; name: string; state: string; size: number }>;
  body?: string;
}

/** Only offer the official installer for this platform, pinned to the version shown. */
export async function checkDesktopUpdate(current: string, platform = process.platform, request = fetch) {
  const response = await request(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "CordiSwarm-Desktop" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
  const release = await response.json() as Release;
  const tag = release.tag_name;
  const installed = parseVersion(current);
  const latest = parseVersion(tag);
  if (!installed || !latest) throw new Error("Invalid desktop version");
  if (release.draft || release.prerelease) return null;
  const different = latest.findIndex((n, i) => n !== installed[i]);
  if (different < 0 || latest[different] < installed[different]) return null;

  const filename = platform === "darwin" ? "CordiSwarm-macOS-universal.dmg" : "CordiSwarm-Setup-x64.exe";
  const asset = release.assets.find(item => item.name === filename && item.state === "uploaded" && item.size > 0);
  if (!asset) throw new Error("Installer is not available yet");
  const base = `https://github.com/${repository}/releases`;
  const notes = (release.body || "").split(/\r?\n/)
    .filter(line => /^[-*] /.test(line) && !line.includes("http"))
    .slice(0, 3).map(line => line.slice(2, 152).replace(/[*`]/g, ""));
  return {
    version: latest.join("."),
    releaseUrl: `${base}/tag/${tag}`,
    downloadUrl: `${base}/download/${tag}/${filename}`,
    size: asset.size,
    assetId: asset.id,
    notes,
  };
}

type Offer = NonNullable<Awaited<ReturnType<typeof checkDesktopUpdate>>>;
const installerNames = ["CordiSwarm-Setup-x64.exe", "CordiSwarm-macOS-universal.dmg"];
const chunkSize = 2 * 1024 * 1024;
const connections = 6;

/** 新版本启动后清理应用管理的已安装版本更新包，保留未安装的新版本。 */
export function cleanInstalledUpdates(directory: string, current: string): void {
  const installed = parseVersion(current);
  if (!installed || !existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+\.\d+\.\d+$/.test(entry.name)) continue;
    const candidate = parseVersion(entry.name)!;
    const different = candidate.findIndex((n, i) => n !== installed[i]);
    if (different >= 0 && candidate[different] > installed[different]) continue;
    const folder = path.join(directory, entry.name);
    for (const name of readdirSync(folder)) {
      if (!installerNames.some(base => name === base || name === base + ".part" ||
        (name.startsWith(base + ".part-") && /^\d+-\d+$/.test(name.slice(base.length + 6))))) continue;
      try { unlinkSync(path.join(folder, name)); } catch { /* 安装程序仍占用时下次清理。 */ }
    }
    try { rmdirSync(folder); } catch { /* 保留其他文件或尚未释放的安装包。 */ }
  }
}

export class DesktopInstallerCache {
  status: { state: "idle" | "downloading" | "ready" | "error"; version: string; bytes: number; total: number; error?: string } =
    { state: "idle", version: "", bytes: 0, total: 0 };
  private pending?: Promise<void>;
  private controller?: AbortController;
  private file = "";
  private cleanupTimer: ReturnType<typeof setTimeout>;
  readonly directory: string;
  readonly current: string;
  readonly platform: NodeJS.Platform;

  constructor(directory: string, current: string, platform = process.platform) {
    this.directory = directory;
    this.current = current;
    this.platform = platform;
    cleanInstalledUpdates(directory, current);
    // Windows 安装程序可在完成页启动新版，稍后再处理仍被安装进程占用的文件。
    this.cleanupTimer = setTimeout(() => cleanInstalledUpdates(directory, current), 30_000);
    this.cleanupTimer.unref();
  }

  start(offer: Offer): void {
    if (this.pending) return;
    const name = this.platform === "darwin" ? installerNames[1] : installerNames[0];
    if (!/^\d+\.\d+\.\d+$/.test(offer.version) || offer.downloadUrl !==
      `https://github.com/${repository}/releases/download/v${offer.version}/${name}`) throw new Error("更新地址无效");
    this.file = path.join(this.directory, offer.version, name);
    this.status = { state: "downloading", version: offer.version, bytes: 0, total: offer.size };
    this.controller = new AbortController();
    this.pending = this.download(offer, this.controller.signal).catch(error => {
      this.status = { ...this.status, state: "error", error: error instanceof Error ? error.message : String(error) };
    }).finally(() => { this.pending = undefined; });
  }

  private async download(offer: Offer, signal: AbortSignal): Promise<void> {
    if (existsSync(this.file) && statSync(this.file).size === offer.size) {
      this.status = { ...this.status, state: "ready", bytes: offer.size };
      return;
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const partial = this.file + ".part";
    // 每段独立追加。重新启动后，根据同一发布资产的实际文件长度继续。
    const parts = Array.from({ length: Math.ceil(offer.size / chunkSize) }, (_, index) => {
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, offer.size);
      const file = `${partial}-${offer.assetId ?? offer.size}-${index}`;
      const bytes = existsSync(file) ? statSync(file).size : 0;
      this.status.bytes += bytes;
      return { start, end, file, bytes };
    });
    const queue = parts.filter(part => part.start + part.bytes < part.end);
    let url = offer.downloadUrl;
    const request = async (part: typeof parts[number], timeout = 15 * 60_000) => {
      const start = part.start + part.bytes;
      const range = `${start}-${part.end - 1}`;
      return fetch(url, {
        headers: { Range: "bytes=" + range, "Accept-Encoding": "identity" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
    };
    const worker = async (first?: Response) => {
      while (queue.length) {
        signal.throwIfAborted();
        const part = queue.shift()!;
        for (let attempt = 0; ; attempt++) {
          try {
            const probe = first;
            const response = probe ?? await request(part, [12_000, 30_000, 180_000][attempt]);
            first = undefined;
            const expected = `bytes ${part.start + part.bytes}-${part.end - 1}/${offer.size}`;
            if (response.status !== 206 || response.headers.get("content-range") !== expected) {
              await response.body?.cancel();
              throw new Error(`更新分段响应异常，HTTP ${response.status}`);
            }
            await this.receive(response, part.file, part.end - part.start - part.bytes, n => { part.bytes += n; }, !!probe);
            break;
          } catch (error) {
            if (signal.aborted || attempt === 2) throw error;
            await delay(400 * (attempt + 1), undefined, { signal });
          }
        }
      }
    };
    try {
      // 首段同时探测分段支持。复用 GitHub 本次重定向地址，避免每段重新跳转。
      const first = queue.length ? await request(queue[0]).catch(async () => {
        await delay(400, undefined, { signal });
        return request(queue[0]);
      }) : undefined;
      if (first?.status === 200) {
        this.status.bytes = 0;
        await this.receive(first, partial, offer.size);
      } else {
        if (first?.url) url = first.url;
        const tasks = Array.from({ length: Math.min(connections, queue.length) }, (_, i) => worker(i === 0 ? first : undefined));
        try {
          await Promise.all(tasks);
        } catch (error) {
          this.controller?.abort();
          await Promise.allSettled(tasks);
          throw error;
        }
        const output = await open(partial, "w");
        try {
          for (const part of parts) await output.writeFile(await readFile(part.file));
        } finally { await output.close(); }
      }
      if (statSync(partial).size !== offer.size) throw new Error("安装包下载不完整，请重试");
      renameSync(partial, this.file);
      for (const part of parts) {
        try { unlinkSync(part.file); } catch { /* 升级后清理仍被占用的分段。 */ }
      }
      this.status = { ...this.status, state: "ready" };
    } catch (error) {
      try { unlinkSync(partial); } catch { /* 下载失败时可能尚未创建文件。 */ }
      throw error;
    }
  }

  private async receive(response: Response, file: string, remaining: number, onChunk?: (n: number) => void, probe = false) {
    if (!response.body) throw new Error("未收到安装包数据");
    const reader = response.body.getReader();
    const output = await open(file, onChunk ? "a" : "w");
    // 首次响应也可能是完整文件，确定为分段后才缩短等待时间。
    const timer = probe ? setTimeout(() => void reader.cancel().catch(() => {}), 12_000) : undefined;
    try {
      while (remaining) {
        const { done, value } = await reader.read();
        if (done || value.byteLength > remaining) throw new Error("安装包下载不完整");
        await output.writeFile(value);
        remaining -= value.byteLength;
        this.status.bytes += value.byteLength;
        onChunk?.(value.byteLength);
      }
    } finally {
      clearTimeout(timer);
      await output.close();
      reader.releaseLock();
    }
  }

  async reveal(): Promise<void> {
    if (this.status.state !== "ready" || !existsSync(this.file)) throw new Error("请先完成下载");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.platform === "darwin" ? "/usr/bin/open" : "explorer.exe",
        this.platform === "darwin" ? ["-R", this.file] : ["/select,", this.file],
        { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  }

  async settled(): Promise<void> { await this.pending; }
  async close(): Promise<void> {
    clearTimeout(this.cleanupTimer);
    this.controller?.abort();
    await this.pending;
  }
}
