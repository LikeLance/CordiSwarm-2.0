import { npRun } from "../bridge.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";

/** 纪律校验结果：透传 verify 命令的退出码与输出，不因非零退出码抛错 */
export interface CheckerResult {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** 能力插件 "checkers"：经 np_run.py verify 做仓库纪律校验（状态 + 纪律两个门禁）。 */
export function createCheckersPlugin(): CapabilityPlugin {
  return {
    name: "checkers",
    def: { service: "check.gates", methods: ["checkState", "checkDiscipline"] },
    panel: {
      title: "质量门",
      description: "仓库状态与纪律校验门禁",
      kind: "summary",
    },
    provider: {
      async checkState(...params: unknown[]): Promise<CheckerResult> {
        const [project, opts] = params as [string, { strict?: boolean } | undefined];
        // np_run.py 的 --project 是主 parser 选项，须置于子命令之前
        const args = ["--project", project, "verify", ...(opts?.strict ? ["--strict"] : [])];
        const res = await npRun(args);
        return {
          command: `np_run.py verify ${project}${opts?.strict ? " --strict" : ""}`,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      },
      async checkDiscipline(...params: unknown[]): Promise<CheckerResult> {
        const [project] = params as [string];
        const args = ["--project", project, "verify", "--strict"];
        const res = await npRun(args);
        return {
          command: `np_run.py verify ${project} --strict`,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      },
    },
  };
}
