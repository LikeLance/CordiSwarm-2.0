import { describe, expect, it } from "vitest";
import { checkDesktopUpdate } from "../src/desktop-updates.ts";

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
