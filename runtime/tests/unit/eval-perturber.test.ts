/** 扰动/对抗自动生成确定性单测（u-e31 W06）。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import { EVAL_SEED, buildEvaluableAgents } from "../../src/distributed/evaluation/agent-model.ts";
import type { EvaluableAgent } from "../../src/distributed/evaluation/agent-model.ts";
import { EVAL_CASE_LIBRARY } from "../../src/distributed/evaluation/eval-case.ts";
import { runAgentCase } from "../../src/distributed/evaluation/executor.ts";
import {
  ADVERSARIAL_CATEGORIES,
  ADVERSARIAL_NEED,
  ScenarioPerturber,
  adversarialCategoryOf,
} from "../../src/distributed/evaluation/perturber.ts";
import type { PerturbedCase } from "../../src/distributed/evaluation/perturber.ts";

const SEED = EVAL_SEED;

function referenceAgent(agents: EvaluableAgent[], scenario: "swarm-closed-loop" | "pipeline-inference"): EvaluableAgent {
  const a = agents.find(
    (x) => x.id.startsWith(`evalagent:${scenario}:`) && x.modelTier === "model-a" && x.frameworkTier === "framework-x",
  );
  if (a === undefined) throw new Error(`场景 ${scenario} 缺少 model-a×framework-x 参考候选`);
  return a;
}

/** 对抗类别 → 边界文本关键词（与 perturber.boundaryText 对应） */
const CATEGORY_KEYWORD: Record<string, string> = {
  "missing-constraint": "缺约束",
  "conflicting-constraint": "冲突约束",
  "empty-tool-result": "空工具结果",
  "overlong-context": "超长上下文",
};

describe("ScenarioPerturber（u-e31 W06）", () => {
  const perturber = new ScenarioPerturber(SEED);

  it("seed 校验：非法 seed 抛错；同 seed 两次生成逐项相同（全库）", () => {
    expect(() => new ScenarioPerturber(-1)).toThrow();
    expect(() => new ScenarioPerturber(1.5)).toThrow();
    for (const c of EVAL_CASE_LIBRARY) {
      const a = perturber.perturb(c);
      const b = perturber.perturb(c);
      expect(a, `用例 ${c.id} 同 seed 两次一致`).toEqual(b);
    }
  });

  it("每用例 ≥3 变体且 kind 覆盖 input-shift/env-config/benign/adversarial；perturbKey 形如 perturb:<kind>:<caseId>", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      const variants = perturber.perturb(c);
      expect(variants.length).toBeGreaterThanOrEqual(3);
      const kinds = new Set(variants.map((v) => v.kind));
      expect(kinds.has("input-shift")).toBe(true);
      expect(kinds.has("env-config")).toBe(true);
      expect(kinds.has("benign")).toBe(true);
      expect(kinds.has("adversarial")).toBe(true);
      for (const v of variants) {
        expect(v.caseId).toBe(c.id);
        expect(v.perturbKey).toBe(`perturb:${v.kind}:${c.id}`);
        expect(v.case.id).toBe(c.id);
        expect(v.case.scenario).toBe(c.scenario);
        expect(v.case.kind).toBe(c.kind);
        expect(v.case.groundTruth.seeded).toBe(c.groundTruth.seeded);
      }
    }
  });

  it("benign 变体不改 oracle 答案语义：与源用例 query 逐 id 的 answerHash/tools/skills/need 一致（仅措辞/顺序变体）", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      const p = perturber.perturb(c).find((v) => v.kind === "benign");
      expect(p, `用例 ${c.id} benign 变体存在`).toBeDefined();
      const srcByQueryId = new Map(c.task.queries.map((q) => [q.id, q]));
      expect(p?.case.task.queries.length, `用例 ${c.id} 查询数不变`).toBe(srcByQueryId.size);
      for (const q of p?.case.task.queries ?? []) {
        const orig = srcByQueryId.get(q.id);
        expect(orig, `用例 ${c.id} 查询 ${q.id} 存在`).toBeDefined();
        expect(q.answerHash, `用例 ${c.id} ${q.id} oracle 保留`).toBe(orig?.answerHash);
        expect(q.requiredTools).toEqual(orig?.requiredTools);
        expect(q.requiredSkills).toEqual(orig?.requiredSkills);
        expect(q.need).toEqual(orig?.need);
      }
    }
  });

  it("input-shift 保持 need/tools/skills/oracle 不变（仅措辞平移）；env-config 收紧 stepBudget 且只升不降需求档", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      for (const v of perturber.perturb(c)) {
        if (v.kind === "input-shift") {
          for (const q of v.case.task.queries) {
            const orig = c.task.queries.find((x) => x.id === q.id);
            expect(q.need).toEqual(orig?.need);
            expect(q.answerHash).toBe(orig?.answerHash);
            expect(q.requiredTools).toEqual(orig?.requiredTools);
          }
        }
        if (v.kind === "env-config") {
          expect(v.case.task.stepBudget, `用例 ${c.id} env 预算收紧`).toBeLessThan(c.task.stepBudget);
          for (const q of v.case.task.queries) {
            const orig = c.task.queries.find((x) => x.id === q.id);
            for (const [layer, val] of Object.entries(q.need)) {
              const origVal = orig?.need[layer as "context"] ?? 0;
              expect(val, `用例 ${c.id} ${q.id} ${layer} 需求档只升不降`).toBeGreaterThanOrEqual(origVal);
              // 只升不降且受注入档上限（ADVERSARIAL_NEED）约束；源需求已达上限则保持原值不动
              expect(val, `用例 ${c.id} ${q.id} ${layer} 需求档不越注入上限`).toBeLessThanOrEqual(Math.max(ADVERSARIAL_NEED, origVal));
            }
          }
        }
      }
    }
  });

  it("adversarial 库级覆盖 ≥3 类边界（缺约束/冲突约束/空工具结果/超长上下文），注入档 ≤ADVERSARIAL_NEED 且不降源需求", () => {
    const seen = new Set<string>();
    for (const c of EVAL_CASE_LIBRARY) {
      const adv = perturber.perturb(c).find((v) => v.kind === "adversarial") as PerturbedCase;
      expect(adv.case.boundary).toMatch(/对抗（生成：/);
      for (const cat of ADVERSARIAL_CATEGORIES) {
        if (adv.case.boundary.includes(CATEGORY_KEYWORD[cat])) seen.add(cat);
      }
      for (const q of adv.case.task.queries) {
        const orig = c.task.queries.find((x) => x.id === q.id);
        for (const [layer, val] of Object.entries(q.need)) {
          const v = val as number;
          const origVal = orig?.need[layer as "context"] ?? 0;
          expect(v).toBeGreaterThanOrEqual(origVal);
          expect(v).toBeLessThanOrEqual(Math.max(ADVERSARIAL_NEED, origVal));
        }
        // oracle 答案语义必须保留
        expect(q.answerHash).toBe(orig?.answerHash);
      }
    }
    expect(seen.size, `对抗类别覆盖 ${seen.size}/4`).toBeGreaterThanOrEqual(3);
    // categoryOf 确定性
    for (const c of EVAL_CASE_LIBRARY) {
      expect(adversarialCategoryOf(c.id)).toBe(adversarialCategoryOf(c.id));
    }
  });

  it("adversarial 边界类别在库内稳定分布（每类至少可被指定 seed 触发在 ≥1 用例上）", () => {
    const byCase = new Map(EVAL_CASE_LIBRARY.map((c) => [c.id, adversarialCategoryOf(c.id)]));
    const seen = new Set(byCase.values());
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it("确定性纪律：扰动生成全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      for (const c of EVAL_CASE_LIBRARY) {
        for (const v of perturber.perturb(c)) {
          void v.case.task.queries.length;
          void v.perturbKey;
        }
      }
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });

  it("变体行为可用于 consistency 口径：benign/input-shift 不变达成率、env/adversarial 可低于 base（参考 agent 降级探针）", () => {
    const agents = buildEvaluableAgents(SEED);
    // 选一个 clean 用例：base 达成率 = 1
    const c = EVAL_CASE_LIBRARY.find((x) => x.kind === "clean") as typeof EVAL_CASE_LIBRARY[number];
    const agent = referenceAgent(agents, c.scenario);
    const baseRate = runAgentCase(agent, c, { variantSeed: SEED }).matchedQueries;
    for (const v of perturber.perturb(c)) {
      const r = runAgentCase(agent, v.case, { variantSeed: SEED, perturbKey: v.perturbKey });
      if (v.kind === "benign" || v.kind === "input-shift") {
        expect(r.matchedQueries, `用例 ${c.id} ${v.kind} 保持达成`).toBe(baseRate);
      }
      if (v.kind === "adversarial") {
        expect(r.matchedQueries, `用例 ${c.id} adversarial 降级（冷启动参考 agent）`).toBeLessThan(baseRate);
      }
    }
  });
});
