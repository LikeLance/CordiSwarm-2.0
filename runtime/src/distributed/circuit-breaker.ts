/** CircuitBreaker：跨 Agent 通信熔断三态机（u-e36 U05）。
 *
 * - 按目标 Agent 聚合的熔断粒度（主理人拍板：`breaker:<target>`）：
 *   closed（正常）→ 滑窗失败率 ≥ failureThreshold → open（熔断，消息队列隔离）；
 *   open 冷却 openCooldownSteps 步 → half-open（放行 halfOpenProbes 个探针）；
 *   探针全成功 → closed（自愈）；任一失败 → 回 open（冷却重新计时）；
 * - shouldSend()=false 时上层不投递消息（消息队列隔离），open 下 record() 亦被拒绝；
 * - 全部状态迁移由 record/tick 的 (ok, step) 驱动，步数一律取自 scheduler.now()，
 *   无 Date.now / Math.random —— 同 seed 两次运行迁移序列完全一致。
 */

/** 三态：closed（正常）/ open（熔断）/ half-open（半开探针） */
export type CircuitState = "closed" | "open" | "half-open";

/** 熔断参数：滑窗 / 失败率阈值 / 冷却 / 探针数（缺省值见设计文档 §7.3） */
export interface CircuitBreakerConfig {
  /** 滑窗步数，缺省 5 */
  windowSteps?: number;
  /** 失败率阈值 0-1，缺省 0.5 */
  failureThreshold?: number;
  /** open 停留步数，缺省 3 */
  openCooldownSteps?: number;
  /** half-open 探针数，缺省 2 */
  halfOpenProbes?: number;
}

/** 熔断快照（前端徽标与 RPC 数据源） */
export interface CircuitSnapshot {
  target: string;
  state: CircuitState;
  failureRate: number;
  failures: number;
  successes: number;
  lastFailureStep: number;
}

/** 单次发送结果样本（滑窗输入） */
interface Sample {
  step: number;
  ok: boolean;
}

export class CircuitBreaker {
  private readonly target: string;
  private readonly windowSteps: number;
  private readonly failureThreshold: number;
  private readonly openCooldownSteps: number;
  private readonly halfOpenProbes: number;
  private state: CircuitState = "closed";
  private readonly samples: Sample[] = [];
  /** 进入 open 的步（冷却计时起点） */
  private openStep = -1;
  /** half-open 已消耗探针数 */
  private halfOpenUsed = 0;
  private failures = 0;
  private successes = 0;
  private lastFailureStep = -1;
  private lastStep = -1;

  constructor(target: string, config?: CircuitBreakerConfig) {
    if (typeof target !== "string" || target.length === 0) {
      throw new Error("CircuitBreaker 需要 target 形如非空字符串（按目标 Agent 聚合）");
    }
    const c = config ?? {};
    const windowSteps = c.windowSteps ?? 5;
    const failureThreshold = c.failureThreshold ?? 0.5;
    const openCooldownSteps = c.openCooldownSteps ?? 3;
    const halfOpenProbes = c.halfOpenProbes ?? 2;
    if (!Number.isInteger(windowSteps) || windowSteps < 1) {
      throw new Error(`CircuitBreaker(${target}) 需要 windowSteps 形如正整数（收到：${String(windowSteps)}）`);
    }
    if (typeof failureThreshold !== "number" || failureThreshold < 0 || failureThreshold > 1) {
      throw new Error(`CircuitBreaker(${target}) 需要 failureThreshold 形如 0-1 数值（收到：${String(failureThreshold)}）`);
    }
    if (!Number.isInteger(openCooldownSteps) || openCooldownSteps < 0) {
      throw new Error(`CircuitBreaker(${target}) 需要 openCooldownSteps 形如非负整数（收到：${String(openCooldownSteps)}）`);
    }
    if (!Number.isInteger(halfOpenProbes) || halfOpenProbes < 1) {
      throw new Error(`CircuitBreaker(${target}) 需要 halfOpenProbes 形如正整数（收到：${String(halfOpenProbes)}）`);
    }
    this.target = target;
    this.windowSteps = windowSteps;
    this.failureThreshold = failureThreshold;
    this.openCooldownSteps = openCooldownSteps;
    this.halfOpenProbes = halfOpenProbes;
  }

  /** 记录一次发送结果；返回迁移后的状态。open 下拒绝记录（消息队列隔离）。 */
  record(ok: boolean, step: number): CircuitState {
    if (typeof ok !== "boolean") {
      throw new Error(`CircuitBreaker(${this.target}).record 需要 ok 形如 boolean`);
    }
    if (!Number.isInteger(step) || step < 0) {
      throw new Error(`CircuitBreaker(${this.target}).record 需要 step 形如非负整数（收到：${String(step)}）`);
    }
    if (this.state === "open") return this.state; // 熔断期间不接收新的发送结果
    this.lastStep = Math.max(this.lastStep, step);
    this.samples.push({ step, ok });

    if (ok) {
      this.successes += 1;
      if (this.state === "half-open") this.halfOpenUsed += 1;
    } else {
      this.failures += 1;
      this.lastFailureStep = step;
      if (this.state === "half-open") {
        // 半开探针失败：回 open，冷却重新计时
        this.state = "open";
        this.openStep = step;
        this.halfOpenUsed = 0;
        return this.state;
      }
      this.halfOpenUsed += 1;
    }

    if (this.state === "closed" && this.windowFailureRate(step) >= this.failureThreshold) {
      this.state = "open";
      this.openStep = step;
      return this.state;
    }
    if (this.state === "half-open" && this.halfOpenUsed >= this.halfOpenProbes) {
      // 探针用尽且无失败 → 自愈回 closed，清窗
      this.state = "closed";
      this.samples.length = 0;
    }
    return this.state;
  }

  /** 推进状态：open 冷却期满 → half-open（重置探针计数） */
  tick(step: number): CircuitState {
    if (!Number.isInteger(step) || step < 0) {
      throw new Error(`CircuitBreaker(${this.target}).tick 需要 step 形如非负整数（收到：${String(step)}）`);
    }
    this.lastStep = Math.max(this.lastStep, step);
    if (this.state === "open" && step - this.openStep >= this.openCooldownSteps) {
      this.state = "half-open";
      this.halfOpenUsed = 0;
    }
    return this.state;
  }

  /** open → false（消息队列隔离：上层不投递） */
  shouldSend(): boolean {
    return this.state !== "open";
  }

  /** 快照：滑窗失败率以最近记录步为基准 */
  snapshot(): CircuitSnapshot {
    return {
      target: this.target,
      state: this.state,
      failureRate: this.windowFailureRate(this.lastStep),
      failures: this.failures,
      successes: this.successes,
      lastFailureStep: this.lastFailureStep,
    };
  }

  /** 滑窗失败率：近 windowSteps 步内样本中失败占比（窗口为空 → 0） */
  private windowFailureRate(step: number): number {
    const from = step - this.windowSteps;
    const window = this.samples.filter((s) => s.step > from && s.step <= step);
    if (window.length === 0) return 0;
    return window.filter((s) => !s.ok).length / window.length;
  }
}

/** 熔断器注册表：按目标 Agent 聚合（`breaker:<target>`），懒创建 + 统一推进 */
export class CircuitBreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();

  /** 获取目标熔断器（不存在则创建） */
  breaker(target: string): CircuitBreaker {
    let b = this.breakers.get(target);
    if (!b) {
      b = new CircuitBreaker(target);
      this.breakers.set(target, b);
    }
    return b;
  }

  /** 记录目标一次发送结果（Registry 入口） */
  record(target: string, ok: boolean, step: number): void {
    this.breaker(target).record(ok, step);
  }

  /** 推进全部熔断器（返回各状态，供报告/前端） */
  tick(step: number): CircuitState[] {
    const out: CircuitState[] = [];
    for (const b of this.breakers.values()) out.push(b.tick(step));
    return out;
  }

  /** 全量状态映射：target → CircuitState（前端徽标数据源） */
  states(): Record<string, CircuitState> {
    const out: Record<string, CircuitState> = {};
    for (const [t, b] of this.breakers) out[t] = b.snapshot().state;
    return out;
  }

  /** 已注册目标清单（诊断/报告用） */
  targets(): string[] {
    return [...this.breakers.keys()];
  }
}
