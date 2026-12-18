/** swarm/feedback.ts 单元测试：Rank/Dedup/Limit + 签名 + 格式化 + 门禁反馈。 */

import { describe, expect, it } from "vitest";
import {
  errorFingerprint,
  FailureTracker,
  rankDedupLimit,
  feedbackSignature,
  formatFeedback,
  gateFeedback,
} from "../src/swarm/feedback.ts";
import type { FeedbackItem } from "../src/swarm/types.ts";

function item(partial: Partial<FeedbackItem> & { message: string }): FeedbackItem {
  return {
    source: partial.source ?? "gate",
    kind: partial.kind ?? "info",
    message: partial.message,
    priority: partial.priority,
    groupKey: partial.groupKey,
  };
}

describe("rankDedupLimit", () => {
  it("按优先级降序排列", () => {
    const r = rankDedupLimit([
      item({ message: "low", kind: "info" }),
      item({ message: "high", kind: "error" }),
      item({ message: "mid", kind: "warning" }),
    ]);
    expect(r.map((x) => x.message)).toEqual(["high", "mid", "low"]);
  });

  it("同 (source, groupKey) 去重保留首个", () => {
    const r = rankDedupLimit([
      item({ message: "dup-a", source: "gate", groupKey: "k1" }),
      item({ message: "dup-b", source: "gate", groupKey: "k1" }),
      item({ message: "other", source: "checker", groupKey: "k2" }),
    ]);
    expect(r).toHaveLength(2);
    expect(r[0].message).toBe("dup-a");
  });

  it("按来源限流且总量限流", () => {
    const items = [
      item({ message: "g1", source: "gate", kind: "error" }),
      item({ message: "g2", source: "gate", kind: "error" }),
      item({ message: "c1", source: "checker", kind: "warning" }),
      item({ message: "c2", source: "checker", kind: "warning" }),
      item({ message: "x", source: "reviewer", kind: "info" }),
    ];
    const r = rankDedupLimit(items, { perSource: 2, total: 4 });
    expect(r).toHaveLength(4);
    expect(r.filter((x) => x.source === "gate")).toHaveLength(2);
    expect(r.filter((x) => x.source === "checker")).toHaveLength(2);
    expect(r.filter((x) => x.source === "reviewer")).toHaveLength(0);
  });
});

describe("feedbackSignature / formatFeedback", () => {
  it("空反馈签名返回空串，非空签名幂等且不同内容签名不同", () => {
    expect(feedbackSignature([])).toBe("");
    const a = feedbackSignature([item({ message: "m1", source: "gate", kind: "error" })]);
    const b = feedbackSignature([item({ message: "m2", source: "gate", kind: "error" })]);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(feedbackSignature([item({ message: "m1", source: "gate", kind: "error" })])).toBe(a);
  });

  it("formatFeedback 输出可注入的 [source:kind] 文本", () => {
    const s = formatFeedback([
      item({ message: "mm", source: "gate", kind: "error" }),
      item({ message: "cc", source: "checker", kind: "warning" }),
    ]);
    expect(s).toBe("[gate:error] mm; [checker:warning] cc");
  });
});

describe("gateFeedback", () => {
  it("门禁通过返回空数组", () => {
    expect(gateFeedback({ pass: true, reasons: [] }, "e1")).toEqual([]);
  });

  it("门禁未通过时逐条转 error 并带 groupKey", () => {
    const r = gateFeedback({ pass: false, reasons: ["auc=0.5 < 0.7"] }, "e1");
    expect(r).toHaveLength(1);
    expect(r[0].source).toBe("gate");
    expect(r[0].kind).toBe("error");
    expect(r[0].groupKey).toBe("gate:e1:auc=0.5 < 0.7");
  });
});

describe("失败指纹与策略切换（T027）", () => {
  it("路径与数字差异归一为同一指纹", () => {
    const a = errorFingerprint("训练失败 exit=1 at C:\\runs\\exp1\\train.py epoch 3");
    const b = errorFingerprint("训练失败 exit=2 at C:\\runs\\exp2\\train.py epoch 9");
    expect(a).toBe(b);
    expect(errorFingerprint("另一种错误：数据缺失")).not.toBe(a);
  });

  it("连续 3 次相同失败切换策略，策略用尽后进入 blocked", () => {
    const tracker = new FailureTracker(3);
    const first = tracker.record("训练失败 exit=1 at /w/run1/train.py epoch 1");
    expect(first.action).toBe("retry");
    const second = tracker.record("训练失败 exit=1 at /w/run2/train.py epoch 2");
    expect(second.action).toBe("retry");
    const third = tracker.record("训练失败 exit=1 at /w/run3/train.py epoch 3");
    expect(third.action).toBe("switch_strategy");
    expect(third.strategy).toContain("学习率");
    expect(third.consecutive).toBe(3);

    const fourth = tracker.record("训练失败 exit=1 at /w/run4/train.py epoch 4");
    expect(fourth.action).toBe("switch_strategy");
    const fifth = tracker.record("训练失败 exit=1 at /w/run5/train.py epoch 5");
    expect(fifth.action).toBe("switch_strategy");
    const sixth = tracker.record("训练失败 exit=1 at /w/run6/train.py epoch 6");
    expect(sixth.action).toBe("blocked");
    expect(sixth.message).toContain("保存现场");

    tracker.reset("训练失败 exit=1 at /w/run7/train.py epoch 7");
    expect(tracker.snapshot()[sixth.fingerprint]).toBeUndefined();
  });
});
