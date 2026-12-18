import { describe, expect, it } from "vitest";
import {
  PROJECT_INIT_DIMENSIONS,
  PROJECT_INIT_MAX_TURNS,
  PROJECT_INIT_MIN_TURNS,
  askDimension,
  charterPrompt,
  createProjectInit,
  isConverged,
  nextDimension,
  parseCharter,
  parseQuestion,
  questionPrompt,
  recordAnswer,
} from "../src/swarm/project-init.ts";

const AT = "2026-09-18T00:00:00.000Z";

describe("项目初始化状态机", () => {
  it("六维按序提问，全部作答后收敛", () => {
    let state = createProjectInit();
    expect(state.phase).toBe("collecting");
    expect(state.idea).toBe("");
    expect(nextDimension(state)).toBe("goal");

    for (const dimension of PROJECT_INIT_DIMENSIONS.map((item) => item.key)) {
      expect(nextDimension(state)).toBe(dimension);
      state = askDimension(state, dimension, `问题-${dimension}`, [], AT);
      expect(state.phase).toBe("questioning");
      expect(state.pending?.dimension).toBe(dimension);
      state = recordAnswer(state, `回答-${dimension}`, AT);
      expect(state.pending).toBeNull();
    }

    expect(nextDimension(state)).toBeNull();
    expect(isConverged(state)).toBe(true);
    expect(state.entries).toHaveLength(PROJECT_INIT_DIMENSIONS.length);
    expect(PROJECT_INIT_MIN_TURNS).toBe(3);
    expect(PROJECT_INIT_MAX_TURNS).toBe(30);
  });

  it("提问与起草提示词带想法、维度与已确认信息", () => {
    const question = questionPrompt("goal", "做一个科研蜂群", ["knowledge:kb-1"]);
    expect(question).toContain("做一个科研蜂群");
    expect(question).toContain("目标与价值");
    expect(question).toContain("这是多选题");
    expect(question).toContain("其他看法");
    expect(question).not.toContain("knowledge:kb-1");

    expect(questionPrompt("budget", "做一个科研蜂群", [])).toContain("这是单选题");

    const prompt = charterPrompt("做一个科研蜂群", [
      { dimension: "goal", question: "目标", answer: "跑通闭环", sources: [], askedAt: AT, answeredAt: AT },
    ]);
    expect(prompt).toContain("跑通闭环");
    expect(prompt).toContain("\"acceptance\"");
  });

  it("题型按维度落到 pending，并在解析时回传", () => {
    const multi = askDimension(createProjectInit(), "goal", "目标是什么？", [], AT);
    expect(multi.pending?.multi).toBe(true);

    const single = askDimension(createProjectInit(), "budget", "预算多少？", [], AT);
    expect(single.pending?.multi).toBe(false);

    expect(parseQuestion('{"question":"选哪些？","options":[]}', "", true).multi).toBe(true);
    expect(parseQuestion('{"question":"选哪个？","options":[]}', "").multi).toBe(false);
  });

  it("解析模型 JSON 渲染七章 markdown，解析失败时用问答兜底", () => {
    const entries = [
      { dimension: "goal" as const, question: "目标", answer: "跑通闭环", sources: ["knowledge:kb-1"], askedAt: AT, answeredAt: AT },
    ];
    const ok = parseCharter(
      '```json\n{"title":"蜂群","goals":[{"name":"闭环","phase":"M1","milestones":["单团队跑通"]}],"scope":["初始化"],"acceptance":["能创建项目"],"budget":{"resources":["本机"],"limits":["并发≤4"]},"risks":["上下文丢失"],"milestones":["M1"],"sources":[]}\n```',
      entries,
      AT,
    );
    expect(ok.json.title).toBe("蜂群");
    expect(ok.json.sources).toEqual(["knowledge:kb-1"]);
    expect(ok.markdown).toContain("## 目标与价值");
    expect(ok.markdown).toContain("- 闭环（M1）");
    expect(ok.markdown).toContain("限制：并发≤4");
    expect(ok.markdown).toContain("## 来源");
    expect(ok.version).toBe(1);

    const fallback = parseCharter("模型这次没有给出 JSON", entries, AT);
    expect(fallback.json.title).toBe("未命名项目");
    expect(fallback.markdown).toContain("## 验收标准");
    expect(fallback.json.sources).toEqual(["knowledge:kb-1"]);
  });
});