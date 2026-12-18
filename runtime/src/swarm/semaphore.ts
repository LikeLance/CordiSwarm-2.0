/** 全局并发闸门：限制同一 Runtime 内同时在飞的模型请求数量。 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  }

  /** 当前在飞数量 */
  get activeCount(): number {
    return this.active;
  }

  /** 当前排队数量 */
  get pendingCount(): number {
    return this.waiters.length;
  }

  /** 取得一个名额；返回释放函数。名额在排队者之间直接交接，先到先得。 */
  async acquire(): Promise<() => void> {
    if (this.waiters.length === 0 && this.active < this.limit) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return () => this.release();
  }

  /** 在闸门内执行一次调用。 */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active -= 1;
  }
}
