/** 并发闸门契约：并发上限、先到先得与释放后交接。 */

import { describe, expect, it } from "vitest";
import { Semaphore } from "../../src/swarm/semaphore.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("Semaphore", () => {
  it("同时在飞的调用不超过上限", async () => {
    const gate = new Semaphore(2);
    let inflight = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        gate.run(async () => {
          inflight += 1;
          peak = Math.max(peak, inflight);
          await sleep(20);
          inflight -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(gate.activeCount).toBe(0);
    expect(gate.pendingCount).toBe(0);
  });

  it("排队调用按先到先得获得名额", async () => {
    const gate = new Semaphore(1);
    const order: number[] = [];
    const release = await gate.acquire();
    const pending = [1, 2, 3].map((id) =>
      gate.run(async () => {
        order.push(id);
      }),
    );
    await sleep(10);
    expect(order).toEqual([]);
    release();
    await Promise.all(pending);
    expect(order).toEqual([1, 2, 3]);
  });

  it("非法上限回落到 1", async () => {
    const gate = new Semaphore(0);
    let inflight = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3].map(() =>
        gate.run(async () => {
          inflight += 1;
          peak = Math.max(peak, inflight);
          await sleep(10);
          inflight -= 1;
        }),
      ),
    );
    expect(peak).toBe(1);
  });
});
