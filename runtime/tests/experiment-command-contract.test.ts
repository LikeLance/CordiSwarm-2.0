import { describe, expect, it } from "vitest";
import { commandForExperiment, createTrainingCodeGenerator, modeOfExperimentArgs } from "../src/swarm/research-stages.ts";
import {
  evidenceCriteriaCoverAcceptance,
  objectList,
  orderExperimentsByDependencies,
  parseJsonObject,
  stringList,
  validateEvaluationCommand,
  validateExperimentArgs,
} from "../src/swarm/research-plan.ts";
import type { LlmProviderManager } from "../src/providers/registry.ts";

/** 捕获提示词的桩模型：只返回一段可执行脚本。 */
function stubLlm(captured: string[][]): LlmProviderManager {
  return {
    chat: async (messages: Array<{ role: string; content: string }>) => {
      captured.push(messages.map((message) => message.content));
      return { ok: true, content: "print('ok')" };
    },
  } as unknown as LlmProviderManager;
}

const EXPERIMENT = {
  id: "exp1",
  title: "基线：nnU-Net 与 MedSAM 对比",
  purpose: "baseline",
  datasetRef: "/data/cbct.csv",
  modelRef: "/weights/sam.pth",
  codePath: "baseline.py",
  evaluationCommand: "python baseline.py --metric dice --split test",
  args: ["--mode", "baseline"],
  metrics: ["dice"],
};

describe("实验命令行契约", () => {
  it("解析 --mode 取值，缺省与异常取值返回空串", () => {
    expect(modeOfExperimentArgs(["--mode", "baseline"])).toBe("baseline");
    expect(modeOfExperimentArgs(["--mode", "ablate"])).toBe("ablate");
    expect(modeOfExperimentArgs([])).toBe("");
    expect(modeOfExperimentArgs(["--mode"])).toBe("");
    expect(modeOfExperimentArgs(["--mode", "--verbose"])).toBe("");
  });

  it("评价命令必须直接调用计划中的 codePath", () => {
    expect(validateEvaluationCommand("experiments/baseline.py", "python experiments/baseline.py --mode baseline")).toEqual([
      "python",
      "experiments/baseline.py",
      "--mode",
      "baseline",
    ]);
    expect(validateEvaluationCommand("experiments/baseline.py", "python -u experiments/baseline.py --mode baseline")).toEqual([
      "python",
      "-u",
      "experiments/baseline.py",
      "--mode",
      "baseline",
    ]);
    expect(() => validateEvaluationCommand("experiments/baseline.py", "echo definitely-not-an-experiment")).toThrow(/codePath/);
    expect(() => validateEvaluationCommand("experiments/baseline.py", "python experiments/other.py")).toThrow(/直接调用 codePath/);
    expect(() => validateEvaluationCommand("experiments/baseline.py", "python -c print(1) experiments/baseline.py")).toThrow(/评价命令.*baseline\.py/);
  });

  it("实际作业命令合并 args、覆盖旧参数并保留 codePath", () => {
    const resolved = commandForExperiment({
      ...EXPERIMENT,
      evaluationCommand: "python baseline.py --metric dice --split test",
      args: ["--metric", "f1", "--mode", "baseline"],
    } as never);
    expect(resolved.executable).toBe(process.env.PYTHON_BIN || "python");
    expect(resolved.args).toEqual(["baseline.py", "--split", "test", "--metric", "f1", "--mode", "baseline"]);
    expect(resolved.command).toContain("baseline.py");
    expect(resolved.command).toContain("--metric");
    expect(resolved.command).not.toContain("--metric dice");
  });

  it("解析围栏后的完整 JSON，并规范化单对象与单字符串", () => {
    const parsed = parseJsonObject('前置说明\n```json\n{"hypotheses":{"statement":"目标"}}\n```\n后置说明含 }');
    expect(parsed.hypotheses).toEqual({ statement: "目标" });
    expect(objectList(parsed.hypotheses, "hypotheses")).toEqual([{ statement: "目标" }]);
    expect(stringList("mIoU 不低于 0.78", "evidenceCriteria")).toEqual(["mIoU 不低于 0.78"]);
  });

  it("调用参数不得重复脚本路径或携带 shell 控制符", () => {
    expect(() => validateExperimentArgs("baseline.py", ["--mode", "baseline"])).not.toThrow();
    expect(() => validateExperimentArgs("baseline.py", ["baseline.py"])).toThrow(/codePath/);
    expect(() => validateExperimentArgs("baseline.py", ["--output", "a|b"])).toThrow(/shell/);
  });

  it("按无环依赖图排序并拒绝循环", () => {
    const experiments = [
      { id: "compare", dependsOn: ["baseline"] },
      { id: "ablation", dependsOn: ["compare"] },
      { id: "baseline" },
    ];
    expect(orderExperimentsByDependencies(experiments).map((item) => item.id)).toEqual(["baseline", "compare", "ablation"]);
    expect(() => orderExperimentsByDependencies([
      { id: "baseline", dependsOn: ["compare"] },
      { id: "compare", dependsOn: ["baseline"] },
    ])).toThrow(/环/);
    expect(() => orderExperimentsByDependencies([
      { id: "baseline" },
      { id: "baseline" },
    ])).toThrow(/重复/);
  });

  it("验收证据必须保留指标阈值与比较方向", () => {
    expect(evidenceCriteriaCoverAcceptance(
      ["患者级划分不得泄漏", "Dice 不低于 0.85", "HD95 不高于 5.0"],
      ["患者级划分不得泄漏", "Dice 不低于 0.85", "HD95 不高于 5.0"],
    )).toBe(true);
    expect(evidenceCriteriaCoverAcceptance(
      ["患者级划分不得泄漏", "Dice", "HD95"],
      ["患者级划分不得泄漏", "Dice 不低于 0.85", "HD95 不高于 5.0"],
    )).toBe(false);
  });

  it("生成器提示词给出参数约定与资源环境变量", async () => {
    const captured: string[][] = [];
    const generate = createTrainingCodeGenerator(stubLlm(captured), {} as never);
    const generated = await generate({
      goal: "对比两个分割模型",
      experiment: EXPERIMENT as never,
      workspacePath: "/tmp/ws",
    });
    expect(generated.content).toContain("print('ok')");
    const [system, user] = captured[0]!;
    expect(system).toContain("--mode");
    expect(system).toContain("baseline、compare、ablate");
    expect(system).toContain("未识别的额外参数必须忽略");
    expect(system).toContain("CORDISWARM_MODE");
    expect(system).toContain("按表头取列");
    expect(system).toContain("上次失败原文");
    expect(user).toContain("脚本调用参数：--mode baseline");
  });

  it("失败原文按多行回灌并给出格式契约", async () => {
    const captured: string[][] = [];
    const generate = createTrainingCodeGenerator(stubLlm(captured), {} as never);
    await generate({
      goal: "对比两个分割模型",
      experiment: EXPERIMENT as never,
      workspacePath: "/tmp/ws",
      previousError: "ValueError: too many values to unpack (expected 2, got 5)",
    });
    const [, user] = captured[0]!;
    expect(user).toContain("上次失败原文：");
    expect(user).toContain("ValueError: too many values to unpack");
  });
});
