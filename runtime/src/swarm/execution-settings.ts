import path from "node:path";
import { readJsonFile } from "../shared/json-store.ts";
import { RuntimeError } from "./types.ts";

export const EXECUTION_SETTINGS_KEY = "agent-execution";
export interface ExecutionSettings { toolRoundLimit: number }

export function parseExecutionSettings(value: unknown): ExecutionSettings {
  const limit = (value as Partial<ExecutionSettings> | null)?.toolRoundLimit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
    throw new RuntimeError("INVALID_INPUT", "工具轮次上限应为非负整数，0 表示不限制");
  }
  return { toolRoundLimit: limit };
}

export function readExecutionSettings(storeDir: string): ExecutionSettings {
  const saved = readJsonFile<ExecutionSettings | null>(path.join(storeDir, EXECUTION_SETTINGS_KEY + ".json"), null);
  return saved ? parseExecutionSettings(saved) : { toolRoundLimit: 0 };
}
