import { defineConfig } from "vitest/config";

/**
 * 测试分层（R32）：tests/ 根目录与 tests/unit|integration|property|chaos|e2e/
 * 子目录统一纳入一次运行。
 *
 * 覆盖率门禁（R35）：v8 provider。
 * - 全局阈值：按既有代码基线锁定（statements/lines/functions 85/85/88，branches 77）；
 * - src/distributed/**：statements/lines/functions 90，branches 89（实测基线，防回归）。
 */
export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 30000,
    setupFiles: ["tests/helpers/hermetic-env.ts"],
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/distributed/types.ts"],
      reporter: ["text", "json", "json-summary"],
      thresholds: {
        global: {
          statements: 85,
          branches: 77,
          functions: 88,
          lines: 85,
        },
        "src/distributed/**": {
          statements: 90,
          branches: 89,
          functions: 90,
          lines: 90,
        },
      },
    },
  },
});
