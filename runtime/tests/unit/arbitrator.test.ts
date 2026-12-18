import { describe, expect, it } from "vitest";
import { Arbitrator } from "../../src/distributed/consensus/arbitrator.ts";
import { mulberry32 } from "../../src/distributed/determinism.ts";

describe("arbitrator 基本语义", () => {
  it("空闲资源 claim 直接授予，租约字段完整", () => {
    const arb = new Arbitrator({ ttl: 8 });
    expect(arb.claim("r0", "n0", 5, 3)).toBe("granted");
    const rec = arb.records();
    expect(rec).toHaveLength(0); // 无冲突不产生裁决记录
    expect(arb.violations()).toBe(0);
  });

  it("被占资源 claim 排队，TTL 过期后下一 tick 裁决", () => {
    const arb = new Arbitrator({ ttl: 4 });
    expect(arb.claim("r0", "n0", 5, 0)).toBe("granted");
    expect(arb.claim("r0", "n1", 9, 1)).toBe("queued");
    // step 4：租约 [0,4) 已过期（expireStep=4 <= 4）→ 回收并裁决
    const recs = arb.tick(4);
    expect(recs).toHaveLength(1);
    expect(recs[0].resource).toBe("r0");
    expect(recs[0].winner).toBe("n1");
    expect(recs[0].claimants).toEqual(["n1"]);
    expect(recs[0].rounds).toBeLessThanOrEqual(3);
  });

  it("裁决排序：优先级 desc", () => {
    const arb = new Arbitrator({ ttl: 5 });
    arb.claim("r0", "n0", 1, 0);
    arb.claim("r0", "n1", 7, 1);
    arb.claim("r0", "n2", 3, 2);
    const recs = arb.tick(5);
    expect(recs[0].winner).toBe("n1");
    expect(recs[0].claimants).toEqual(["n1", "n2"]);
  });

  it("裁决排序：优先级并列时 claim 逻辑步 asc（先到先得）", () => {
    const arb = new Arbitrator({ ttl: 5 });
    arb.claim("r0", "n0", 5, 0);
    arb.claim("r0", "n1", 5, 3);
    arb.claim("r0", "n2", 5, 2);
    const recs = arb.tick(5);
    expect(recs[0].winner).toBe("n2"); // claim 步 2 < 3
  });

  it("裁决排序：优先级与 claim 步并列时 nodeId 字典序 asc", () => {
    const arb = new Arbitrator({ ttl: 5 });
    arb.claim("r0", "n0", 5, 0);
    arb.claim("r0", "n3", 5, 4);
    arb.claim("r0", "n1", 5, 4);
    const recs = arb.tick(5);
    expect(recs[0].winner).toBe("n1"); // n1 < n3
  });

  it("同节点重复 claim：未到期续租 granted，排队时更新参数不重复计票", () => {
    const arb = new Arbitrator({ ttl: 4 });
    expect(arb.claim("r0", "n0", 1, 0)).toBe("granted");
    expect(arb.claim("r0", "n0", 2, 2)).toBe("granted"); // 续租，到期步刷新为 6
    expect(arb.claim("r0", "n1", 3, 1)).toBe("queued");
    expect(arb.claim("r0", "n1", 6, 3)).toBe("queued"); // 更新优先级
    const recs = arb.tick(6); // 续租后到期步 = 6
    expect(recs[0].winner).toBe("n1");
    expect(recs[0].claimants).toEqual(["n1"]); // 去重后仅一条
  });

  it("正常路径互斥违规恒为 0", () => {
    const arb = new Arbitrator({ ttl: 3 });
    arb.claim("r0", "n0", 1, 0);
    arb.claim("r0", "n1", 2, 1);
    arb.tick(3);
    arb.claim("r0", "n2", 3, 4);
    arb.tick(6);
    arb.claim("r0", "n0", 9, 7);
    arb.tick(9);
    expect(arb.violations()).toBe(0);
  });
});

describe("arbitrator 随机场景（R12）", () => {
  it("100 场景 ×3 seed：互斥违规=0、消解 ≤3 轮、无死锁", () => {
    const nodes = ["n0", "n1", "n2", "n3", "n4"];
    const resources = ["r0", "r1", "r2"];
    for (const seed of [20260901, 20260902, 20260903]) {
      for (let scene = 0; scene < 100; scene++) {
        const rng = mulberry32((seed + scene * 7919) >>> 0);
        const arb = new Arbitrator({ ttl: 3 });
        let step = 0;
        for (let op = 0; op < 40; op++) {
          step += Math.floor(rng() * 2) + 1; // 每操作推进 1-2 步
          if (rng() < 0.75) {
            arb.claim(
              resources[Math.floor(rng() * resources.length)],
              nodes[Math.floor(rng() * nodes.length)],
              Math.floor(rng() * 5),
              step,
            );
          } else {
            for (const rec of arb.tick(step)) {
              if (rec.rounds > 3) throw new Error(`消解轮数违约：${rec.rounds}（seed=${seed} scene=${scene}）`);
            }
          }
        }
        // 收尾：推进至全部租约过期，连续 tick 清空队列
        step += 5;
        for (const rec of arb.tick(step)) {
          if (rec.rounds > 3) throw new Error(`消解轮数违约：${rec.rounds}（seed=${seed} scene=${scene}）`);
        }
        expect(arb.violations()).toBe(0);
        // 无死锁：队列应已清空；再排队即违约
        expect(arb.pendingClaims()).toBe(0);
        for (const r of resources) {
          // probe 步须晚于收尾 tick 授予的新租约到期步（ttl=3）
          expect(arb.claim(r, "probe", 99, step + 10)).toBe("granted");
        }
        expect(arb.violations()).toBe(0);
      }
    }
  });

  it("确定性：同 seed 同场景的裁决序列完全一致", () => {
    const run = (seed: number): string[] => {
      const rng = mulberry32((seed * 31 + 7) >>> 0);
      const arb = new Arbitrator({ ttl: 3 });
      let step = 0;
      for (let op = 0; op < 60; op++) {
        step += Math.floor(rng() * 2) + 1;
        if (rng() < 0.7) {
          arb.claim(`r${Math.floor(rng() * 2)}`, `n${Math.floor(rng() * 4)}`, Math.floor(rng() * 5), step);
        } else {
          arb.tick(step);
        }
      }
      step += 5;
      arb.tick(step);
      return arb.records().map((r) => `${r.step}:${r.resource}:${r.winner}:${r.claimants.join(",")}`);
    };
    expect(run(20260904)).toEqual(run(20260904));
  });
});
