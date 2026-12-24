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
