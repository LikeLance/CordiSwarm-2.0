import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync, renameSync } from "node:fs";
import { open } from "node:fs/promises";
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
  assets: Array<{ name: string; state: string; size: number }>;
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
    notes,
  };
}

type Offer = NonNullable<Awaited<ReturnType<typeof checkDesktopUpdate>>>;
const installerNames = ["CordiSwarm-Setup-x64.exe", "CordiSwarm-macOS-universal.dmg"];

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
    for (const name of installerNames.flatMap(name => [name, name + ".part"])) {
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
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(15 * 60_000)]);
    this.pending = this.download(offer, signal).catch(error => {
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
    try {
      const response = await fetch(offer.downloadUrl, { signal });
      if (!response.ok || !response.body) throw new Error(`安装包下载失败，HTTP ${response.status}`);
      const reader = response.body.getReader();
      const file = await open(partial, "w");
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await file.writeFile(value);
          this.status.bytes += value.byteLength;
        }
      } finally { await file.close(); reader.releaseLock(); }
      if (this.status.bytes !== offer.size) throw new Error("安装包下载不完整，请重试");
      renameSync(partial, this.file);
      this.status = { ...this.status, state: "ready" };
    } catch (error) {
      try { unlinkSync(partial); } catch { /* 下载失败时可能尚未创建文件。 */ }
      throw error;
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
