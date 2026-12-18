/** brain.ts 测试：DeterministicBrain 模板决策、LLMBrain 降级与解析、createDefaultBrain 工厂选择。 */

import { describe, expect, it } from "vitest";
import {
  assessResearchGoal,
  DeterministicBrain,
  LLMBrain,
  createDefaultBrain,
  type LlmClient,
} from "../src/swarm/brain.ts";
import type { BrainInput, Role } from "../src/swarm/types.ts";
import { loadConfig } from "../src/config.ts";

/** 构造合法 BrainInput：空黑板快照 */
function makeInput(role: Role, goal = "验证医学影像分类模型的对比实验"): BrainInput {
  return {
    role,
    goal,
    stageContext: "stage",
    context: {
      knowledge: { entryCount: 0, principles: 0, recipes: 0 },
      tasks: [],
      attempts: [],
      recentEvents: [],
    },
  };
}

describe("DeterministicBrain", () => {
  const brain = new DeterministicBrain();

  it("explorer → advance，且 target 来自 goal", async () => {
    const d = await brain.decide(makeInput("explorer", "探索目标"));
    expect(d.role).toBe("explorer");
    expect(d.action).toBe("advance");
    expect(d.target).toBe("探索目标");
  });

  it("worker → submit", async () => {
    const d = await brain.decide(makeInput("worker"));
    expect(d.role).toBe("worker");
    expect(d.action).toBe("submit");
  });

  it("validator → approve，且 score 为数字", async () => {
    const d = await brain.decide(makeInput("validator"));
    expect(d.role).toBe("validator");
    expect(d.action).toBe("approve");
    expect(typeof d.score).toBe("number");
  });

  it("非科研目标不进入 approve：目标体检不合格时返回 revise", async () => {
    const d = await brain.decide(makeInput("validator", "你好"));
    expect(d.action).toBe("revise");
    expect(d.score).toBeLessThan(0.6);
  });

  it("目标语义体检：可验证科研目标通过，寒暄/过短目标拒绝", () => {
    expect(assessResearchGoal("验证批量大小对收敛的影响实验").ok).toBe(true);
    expect(assessResearchGoal("你好").ok).toBe(false);
    expect(assessResearchGoal("test").ok).toBe(false);
    expect(assessResearchGoal("短").ok).toBe(false);
  });
});

describe("LLMBrain", () => {
  it("无 apiKey 无 client → 降级返回 deterministic 模板（worker → submit）", async () => {
    const brain = new LLMBrain({ apiKey: "" });
    const d = await brain.decide(makeInput("worker"));
    expect(d.action).toBe("submit");
  });

  it("client 抛错 → 降级返回 fallback 决策且不 throw", async () => {
    const throwing: LlmClient = async () => {
      throw new Error("boom");
    };
    const brain = new LLMBrain({ client: throwing });
    await expect(brain.decide(makeInput("worker"))).resolves.toMatchObject({
      action: "submit",
    });
  });

  it("client 返回非法字符串 → 降级返回 fallback 决策且不 throw", async () => {
    const bad: LlmClient = async () => "not json";
    const brain = new LLMBrain({ client: bad });
    await expect(brain.decide(makeInput("explorer"))).resolves.toMatchObject({
      action: "advance",
    });
  });

  it("client 返回 DeepSeek chat 响应体 → 解析 role/action/score/summary", async () => {
    const good: LlmClient = async () => ({
      choices: [
        {
          message: {
            content:
              '{"role":"validator","action":"revise","score":0.4,"summary":"s"}',
          },
        },
      ],
    });
    const brain = new LLMBrain({ client: good });
    const d = await brain.decide(makeInput("worker"));
    expect(d.role).toBe("validator");
    expect(d.action).toBe("revise");
    expect(d.score).toBe(0.4);
    expect(d.summary).toBe("s");
  });

  it("client 返回思考前缀包裹的 JSON → 仍解析决策", async () => {
    const thinking: LlmClient = async () => ({
      choices: [
        {
          message: {
            content: '<think>先检查门禁条件</think>```json\n{"role":"validator","action":"approve","summary":"通过"}\n```',
          },
        },
      ],
    });
    const brain = new LLMBrain({ client: thinking });
    await expect(brain.decide(makeInput("validator"))).resolves.toMatchObject({
      role: "validator",
      action: "approve",
      summary: "通过",
    });
  });
});

describe("createDefaultBrain", () => {
  it("无 key 无 client → kind 为 deterministic（真返回 DeterministicBrain）", () => {
    // 显式传入无 key 配置，避免受模块加载时 DEEPSEEK_API_KEY 影响
    const cfg = loadConfig({ deepseekApiKey: "" });
    const brain = createDefaultBrain(cfg);
    expect(brain.kind).toBe("deterministic");
    expect(brain).toBeInstanceOf(DeterministicBrain);
  });
});