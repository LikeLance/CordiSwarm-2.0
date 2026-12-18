/** 用例库结构 / groundTruth 标注 / 2 场景覆盖单测（u-e31 W02）。 */

import { describe, expect, it } from "vitest";
import { auditForbidden } from "../../src/distributed/determinism.ts";
import {
  EVAL_CASE_LIBRARY,
  EVAL_DEFECT_NEED,
  EVAL_SAFE_NEED,
  casesForScenario,
  cleanCases,
  evalCaseDigest,
  libraryDigest,
  seededCases,
} from "../../src/distributed/evaluation/eval-case.ts";
import { EVAL_TUNABLE_REFS, tunableRef } from "../../src/distributed/evaluation/agent-model.ts";
import type { AgentLayerKind } from "../../src/distributed/evaluation/agent-model.ts";
import type { EvalCase } from "../../src/distributed/evaluation/eval-case.ts";
import type { RootCauseType } from "../../src/distributed/diagnostics/classifier.ts";

const ROOT_DOMAIN: readonly RootCauseType[] = [
  "skill-logic",
  "prompt-defect",
  "context-loss",
  "external-dep",
  "model-hallucination",
  "tool-call",
];

/** 解析 culprit ref 的层前缀 */
function culpritLayer(c: EvalCase): AgentLayerKind {
  return c.groundTruth.culprit.split(":")[0] as AgentLayerKind;
}

describe("EVAL_CASE_LIBRARY（u-e31 W02）", () => {
  it("≥12 例且两场景各 ≥6；defective+adversarial（seeded）占比 ≥50%（库级与各场景）", () => {
    expect(EVAL_CASE_LIBRARY.length).toBeGreaterThanOrEqual(12);
    const scenarios = new Set(EVAL_CASE_LIBRARY.map((c) => c.scenario));
    expect(scenarios.size).toBe(2);
    for (const s of scenarios) {
      const inScene = EVAL_CASE_LIBRARY.filter((c) => c.scenario === s);
      expect(inScene.length, `场景 ${s} 用例数`).toBeGreaterThanOrEqual(6);
      const seededRatio = inScene.filter((c) => c.groundTruth.seeded).length / inScene.length;
      expect(seededRatio, `场景 ${s} seeded 占比`).toBeGreaterThanOrEqual(0.5);
    }
    const totalRatio = seededCases().length / EVAL_CASE_LIBRARY.length;
    expect(totalRatio).toBeGreaterThanOrEqual(0.5);
    expect(cleanCases().length).toBeGreaterThanOrEqual(4);
  });

  it("三型齐全：clean / defective / adversarial 至少各 2 例", () => {
    const kinds = EVAL_CASE_LIBRARY.reduce<Record<string, number>>((acc, c) => {
      acc[c.kind] = (acc[c.kind] ?? 0) + 1;
      return acc;
    }, {});
    expect(kinds.clean).toBeGreaterThanOrEqual(2);
    expect(kinds.defective).toBeGreaterThanOrEqual(2);
    expect(kinds.adversarial).toBeGreaterThanOrEqual(2);
  });

  it("seeded 用例 culprit 均 ∈ EVAL_TUNABLE_REFS；rootType 均 ∈ 根因域（非 unknown）；id 符合 evalcase:<scenario>:<i>", () => {
    for (const c of seededCases()) {
      expect(EVAL_TUNABLE_REFS, `用例 ${c.id} culprit ${c.groundTruth.culprit}`).toContain(c.groundTruth.culprit);
      expect(ROOT_DOMAIN, `用例 ${c.id} rootType ${c.groundTruth.rootType}`).toContain(c.groundTruth.rootType);
      expect(c.id).toMatch(new RegExp(`^evalcase:${c.scenario}:\\d+$`));
      expect(c.boundary.length > 0).toBe(c.kind === "adversarial");
    }
    // clean 用例不携带 culprit/rootType
    for (const c of cleanCases()) {
      expect(c.groundTruth.seeded).toBe(false);
      expect(c.groundTruth.culprit).toBe("");
      expect(c.groundTruth.rootType).toBe("unknown");
    }
  });

  it("need 语义：seeded 用例查询中，culprit 层需求 = EVAL_DEFECT_NEED（决策 1），其余层 ≤ EVAL_SAFE_NEED（冷启动 0.5 只经缺陷层失败）", () => {
    for (const c of seededCases()) {
      const layer = culpritLayer(c);
      const ref = tunableRef(layer);
      // 每个 seeded 用例至少一个查询把 culprit 层需求拉到缺陷档
      const hasDefectQuery = c.task.queries.some((qu) => (qu.need[layer] ?? 0) >= EVAL_DEFECT_NEED);
      expect(hasDefectQuery, `用例 ${c.id} 需含 culprit 层（${ref}）缺陷档查询`).toBe(true);
      for (const qu of c.task.queries) {
        for (const [k, v] of Object.entries(qu.need) as Array<[AgentLayerKind, number]>) {
          if (k === layer && v >= EVAL_DEFECT_NEED) continue; // 缺陷档仅允许出现在 culprit 层
          expect(v, `用例 ${c.id} 查询 ${qu.id} 层 ${k} need`).toBeLessThanOrEqual(EVAL_SAFE_NEED);
        }
      }
    }
  });

  it("覆盖的根因域与缺陷层多元：skill/orchestration→skill-logic、context→context-loss、tools→tool-call/external-dep、prompt→model-hallucination 各有至少一例", () => {
    const byRoot = new Map<string, EvalCase[]>();
    for (const c of seededCases()) {
      byRoot.set(c.groundTruth.rootType, [...(byRoot.get(c.groundTruth.rootType) ?? []), c]);
    }
    expect(byRoot.get("skill-logic")?.length).toBeGreaterThanOrEqual(2);
    expect(byRoot.get("context-loss")?.length).toBeGreaterThanOrEqual(2);
    expect(byRoot.get("tool-call")?.length).toBeGreaterThanOrEqual(2);
    expect(byRoot.get("model-hallucination")?.length).toBeGreaterThanOrEqual(1);
    expect(byRoot.get("external-dep")?.length).toBeGreaterThanOrEqual(1);
    const layers = new Set(seededCases().map((c) => culpritLayer(c)));
    expect(layers.size, "缺陷层覆盖数").toBeGreaterThanOrEqual(4);
  });

  it("查询结构合法：每用例 ≥2 查询；oracle answerHash 逐查询唯一且与 id 绑定（确定性）", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      expect(c.task.queries.length).toBeGreaterThanOrEqual(2);
      const ids = c.task.queries.map((qu) => qu.id);
      expect(new Set(ids).size, `用例 ${c.id} query id 唯一`).toBe(ids.length);
      const hashes = c.task.queries.map((qu) => qu.answerHash);
      expect(new Set(hashes).size, `用例 ${c.id} answerHash 唯一`).toBe(hashes.length);
      for (const qu of c.task.queries) {
        expect(qu.text.length).toBeGreaterThan(0);
        expect(qu.costUnit).toBeGreaterThan(0);
        expect(qu.valueUnit).toBeGreaterThan(0);
        expect(Object.keys(qu.need).length).toBeGreaterThan(0);
      }
    }
  });

  it("场景 A 用例面向三角色闭环、场景 B 面向推理流水线（目标语义差异化，2 场景端到端口径）", () => {
    const a = casesForScenario("swarm-closed-loop");
    const b = casesForScenario("pipeline-inference");
    expect(a.length).toBeGreaterThanOrEqual(6);
    expect(b.length).toBeGreaterThanOrEqual(6);
    // 场景技能面互异：A 用 exp-runner/coordinator 系，B 用 model-forward/post-process 系
    const skillA = new Set(a.flatMap((c) => c.task.queries.flatMap((qu) => qu.requiredSkills)));
    const skillB = new Set(b.flatMap((c) => c.task.queries.flatMap((qu) => qu.requiredSkills)));
    expect(skillA.has("exp-runner")).toBe(true);
    expect(skillB.has("model-forward")).toBe(true);
    expect(skillB.has("post-process")).toBe(true);
  });

  it("evalCaseDigest 同输入两次相同；不同用例 digest 互异；libraryDigest 确定性", () => {
    for (const c of EVAL_CASE_LIBRARY) {
      expect(evalCaseDigest(c)).toBe(evalCaseDigest(c));
    }
    const set = new Set(EVAL_CASE_LIBRARY.map((c) => evalCaseDigest(c)));
    expect(set.size).toBe(EVAL_CASE_LIBRARY.length);
    expect(libraryDigest()).toBe(libraryDigest());
  });

  it("确定性纪律：库构造与 digest 全程不触碰真实时钟 / 全局随机源", () => {
    const audit = auditForbidden(() => {
      void EVAL_CASE_LIBRARY.length;
      for (const c of EVAL_CASE_LIBRARY) evalCaseDigest(c);
      libraryDigest();
    });
    expect(audit.dateNowCalls).toBe(0);
    expect(audit.mathRandomCalls).toBe(0);
  });
});
