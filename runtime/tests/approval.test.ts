/** src/swarm/approval.ts 单元测试：审批绑定、陈旧批准、重复确认与统一脱敏。 */

import { describe, expect, it } from "vitest";
import { FAKE_LIVE_KEY } from "./helpers/test-values.ts";
import {
  actionDigest,
  createApproval,
  decideApproval,
  planDigest,
  redactError,
  redactText,
  redactValue,
  registerSecrets,
  requireApproval,
} from "../src/swarm/approval.ts";
import { CapabilityRegistry } from "../src/capabilities/registry.ts";
import { RuntimeError } from "../src/swarm/types.ts";
import type { Approval, ResearchPlan } from "../src/swarm/types.ts";

function makePlan(version = 1, objective = "提升 TGRS 场景分割精度"): ResearchPlan {
  return {
    id: "plan-1",
    teamId: "t1",
    sessionId: "s1",
    version,
    intentVersion: 1,
    objective,
    hypotheses: [
      { id: "h1", statement: "多尺度注意力提升边界", rationale: "知识库 R001", sourceRefs: ["src1"], status: "proposed" },
    ],
    experiments: [
      {
        id: "e1",
        title: "基线 vs 多尺度",
        purpose: "comparison",
        datasetRef: "ds1",
        modelRef: "w1",
        codePath: "train.py",
        evaluationCommand: "python eval.py",
        metrics: ["miou"],
      },
    ],
    resourceAssignments: [{ id: "ra1", kind: "dataset", locator: "/data/ds1" }],
    evidenceCriteria: ["experiment.metrics"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("审批绑定与状态迁移", () => {
  it("计划摘要随版本或内容变化，相同内容稳定", () => {
    const plan = makePlan();
    expect(planDigest(plan)).toBe(planDigest({ ...plan }));
    expect(planDigest(plan)).not.toBe(planDigest(makePlan(2)));
    expect(planDigest(plan)).not.toBe(planDigest(makePlan(1, "改变后的目标")));
  });

  it("批准计划版本后状态与决策时间落库，陈旧版本返回 VERSION_CONFLICT", () => {
    const plan = makePlan(3);
    const approval = createApproval({
      id: "ap1",
      sessionId: "s1",
      teamId: "t1",
      kind: "plan",
      subjectVersion: plan.version,
      summary: "批准计划 v3",
      digest: planDigest(plan),
    });
    expect(approval.status).toBe("pending");

    const approved = decideApproval(approval, { decision: "approve", currentVersion: 3, now: "2026-01-02T00:00:00.000Z" });
    expect(approved.status).toBe("approved");
    expect(approved.decidedAt).toBe("2026-01-02T00:00:00.000Z");

    expect(errorCode(() => decideApproval(approval, { decision: "approve", currentVersion: 4 }))).toBe("VERSION_CONFLICT");
    expect(errorCode(() => decideApproval(approval, { decision: "approve", expectedDigest: "other" }))).toBe("VERSION_CONFLICT");
  });

  it("重复确认返回原结果，相反决策被拒绝为 INVALID_INPUT", () => {
    const approval = createApproval({
      id: "ap2",
      sessionId: "s1",
      kind: "plan",
      subjectVersion: 1,
      summary: "批准计划 v1",
      digest: planDigest(makePlan(1)),
      now: "2026-01-01T00:00:00.000Z",
    });
    const approved = decideApproval(approval, { decision: "approve", now: "2026-01-02T00:00:00.000Z" });
    const again = decideApproval(approved, { decision: "approve", now: "2026-01-03T00:00:00.000Z" });
    expect(again.decidedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(errorCode(() => decideApproval(approved, { decision: "reject" }))).toBe("INVALID_INPUT");

    const rejected = decideApproval(approval, { decision: "reject", feedback: "方向不对", now: "2026-01-02T00:00:00.000Z" });
    expect(rejected.status).toBe("rejected");
    expect(rejected.feedback).toBe("方向不对");
  });

  it("高风险操作摘要绑定命令、参数、路径与目标版本", () => {
    const base = { kind: "command" as const, command: "python", args: ["train.py"], paths: ["/ws/train.py"], targetVersion: 2, hostId: "local" };
    const digest = actionDigest(base);
    expect(actionDigest({ ...base })).toBe(digest);
    expect(actionDigest({ ...base, args: ["train.py", "--lr", "0.01"] })).not.toBe(digest);
    expect(actionDigest({ ...base, paths: ["/ws/other.py"] })).not.toBe(digest);
    expect(actionDigest({ ...base, targetVersion: 3 })).not.toBe(digest);
    expect(actionDigest({ ...base, command: "bash" })).not.toBe(digest);
  });

  it("requireApproval 区分缺失、待决、已拒绝与已批准", () => {
    const digest = actionDigest({ kind: "delete", paths: ["/ws/raw"] });
    const base: Approval = createApproval({
      id: "ap3",
      sessionId: "s1",
      kind: "destructive",
      subjectVersion: 2,
      summary: "删除原始数据 /ws/raw",
      digest,
    });

    expect(errorCode(() => requireApproval([], digest))).toBe("APPROVAL_REQUIRED");
    expect(errorCode(() => requireApproval([base], digest))).toBe("APPROVAL_REQUIRED");
    expect(errorCode(() => requireApproval([{ ...base, status: "rejected" }], digest))).toBe("ACCESS_DENIED");
    expect(requireApproval([{ ...base, status: "approved" }], digest).id).toBe("ap3");
  });
});

describe("统一脱敏", () => {
  it("已登记密钥与常见 Key 形态在文本中被替换", () => {
    registerSecrets([FAKE_LIVE_KEY]);
    const line = `请求 https://api.example.com/v1 Authorization: Bearer abcdefghijklmnop apiKey=${FAKE_LIVE_KEY}`;
    const redacted = redactText(line);
    expect(redacted).not.toContain(FAKE_LIVE_KEY);
    expect(redacted).toContain("***");
    expect(redacted).not.toContain("abcdefghijklmnop");
  });

  it("深层脱敏覆盖嵌套对象与敏感字段名", () => {
    registerSecrets([FAKE_LIVE_KEY]);
    const payload = {
      model: "local",
      headers: { authorization: `Bearer ${FAKE_LIVE_KEY}` },
      apiKey: FAKE_LIVE_KEY,
      nested: [{ token: FAKE_LIVE_KEY }],
    };
    const redacted = redactValue(payload);
    expect(redacted.apiKey).toBe("***");
    expect(redacted.nested[0]!.token).toBe("***");
    expect(redacted.model).toBe("local");
    expect(JSON.stringify(redacted)).not.toContain(FAKE_LIVE_KEY);
  });

  it("脱敏后的错误保留 RuntimeError 错误码", () => {
    registerSecrets([FAKE_LIVE_KEY]);
    const error = redactError(new RuntimeError("ACCESS_DENIED", `拒绝 key ${FAKE_LIVE_KEY}`));
    expect((error as { code?: string }).code).toBe("ACCESS_DENIED");
    expect(error.message).not.toContain(FAKE_LIVE_KEY);
  });

  it("能力调用 rails 观测到的参数已脱敏，provider 仍收到原参数", async () => {
    registerSecrets([FAKE_LIVE_KEY]);
    const registry = new CapabilityRegistry();
    const seen: unknown[] = [];
    let received: unknown[] = [];
    registry.register({
      name: "demo",
      def: { service: "demo.svc", methods: ["run"] },
      provider: { run: (...params: unknown[]) => { received = params; return params.length; } },
      rails: [{ hooks: { onCall: (event) => { seen.push(event.params); } } }],
    });
    await registry.mount("demo");

    const result = await registry.call("demo.svc.run", [{ apiKey: FAKE_LIVE_KEY, prompt: "hi" }]);
    expect(result).toBe(1);
    expect(JSON.stringify(seen)).not.toContain(FAKE_LIVE_KEY);
    expect(JSON.stringify(received)).toContain(FAKE_LIVE_KEY);
  });
});
