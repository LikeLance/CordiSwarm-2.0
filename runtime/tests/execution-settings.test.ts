import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseExecutionSettings, readExecutionSettings } from "../src/swarm/execution-settings.ts";
import { writeJsonAtomic } from "../src/shared/json-store.ts";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe("Agent execution settings", () => {
  it("defaults to unlimited and reads a persisted user limit on every call", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cordi-execution-"));
    directories.push(dir);
    expect(readExecutionSettings(dir)).toEqual({ toolRoundLimit: 0 });
    writeJsonAtomic(path.join(dir, "agent-execution.json"), { toolRoundLimit: 37 });
    expect(readExecutionSettings(dir)).toEqual({ toolRoundLimit: 37 });
    writeJsonAtomic(path.join(dir, "agent-execution.json"), { toolRoundLimit: 0 });
    expect(readExecutionSettings(dir)).toEqual({ toolRoundLimit: 0 });
    expect(parseExecutionSettings({ toolRoundLimit: 500000 })).toEqual({ toolRoundLimit: 500000 });
  });
  it.each([-1, 1.5, "4", undefined])("rejects invalid user limit %s", toolRoundLimit => {
    expect(() => parseExecutionSettings({ toolRoundLimit })).toThrow("非负整数");
  });
});
