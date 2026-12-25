import { ClusterRuntime } from "../distributed/cluster.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";

/** 集群运行时操作面：与 ClusterRuntime 门面方法一一对应。 */
const OPERATIONS = [
  "step",
  "status",
  "snapshot",
  "topology",
  "nodeState",
  "consensusRun",
  "scheduleRun",
  "benchRun",
  "benchReport",
  "chaosInject",
  "chaosReport",
  "events",
  "checkpoint",
  "suspend",
  "resume",
  "isolate",
  "circuitStatus",
  "recovery",
  "recoveryReport",
  "diagRun",
  "diagReport",
  "diagEvolve",
  "traceExport",
  "diagLibrary",
  "evalRun",
  "evalReport",
  "driftRun",
  "evalEvolve",
  "evalSuite",
] as const;

/**
 * 能力插件 "cluster"：集群协同的唯一运行时由插件持有。
 *
 * - RPC（cluster.*）与 CLI 都经服务 cluster.runtime.<op> 调用同一实例；
 * - 挂载/卸载通过内核副作用与事件对外可见（ctx.effect / ctx.emit）。
 */
export function createClusterPlugin(): CapabilityPlugin {
  let runtime: ClusterRuntime | null = null;
  const instance = (): ClusterRuntime => (runtime ??= new ClusterRuntime());

  const provider: Record<string, (...params: unknown[]) => unknown> = {
    /** 当前集群运行时实例；尚未创建时按默认参数创建。 */
    instance: () => instance(),

    /** 推进若干步，返回当前调度时刻与本步投递/丢弃统计。 */
    run: (...params: unknown[]) => {
      const [steps] = params as [number | undefined];
      const runtime = instance();
      const result = runtime.step(steps ?? 1);
      return {
        step: runtime.scheduler.now(),
        delivered: result.reduce((sum, item) => sum + item.delivered, 0),
        dropped: result.reduce((sum, item) => sum + item.dropped, 0),
      };
    },

    /** 发布 Agent 团队集群成员状态：写入聚合节点后经状态共享层 gossip 收敛到全部存活节点。 */
    publishMembers: (...params: unknown[]) => {
      const [doc] = params as [Record<string, unknown> | undefined];
      if (!doc || typeof doc !== "object") {
        throw new Error("cluster.runtime.publishMembers 需要成员状态文档形如 Record<string, unknown>");
      }
      const runtime = instance();
      const writer =
        runtime.nodes.find((node) => node.alive && node.id === "n0") ?? runtime.nodes.find((node) => node.alive);
      if (!writer) throw new Error("cluster.runtime.publishMembers 失败：没有存活节点");
      writer.apply({ key: "agent-team", value: doc, mode: "set" });
      runtime.stateShare.syncRound();
      runtime.step(1);
      const metrics = runtime.stateShare.metrics();
      return {
        writer: writer.id,
        nodes: runtime.nodes.filter((node) => node.alive).length,
        messages: metrics.msgPerRound,
        consistent: runtime.stateShare.check().consistent,
        digest: runtime.status().digest,
      };
    },

    /** 按参数重建集群运行时，返回种子、节点数、拓扑与状态。 */
    create: (...params: unknown[]) => {
      const [options] = params as [{ seed?: number; nodeCount?: number } | undefined];
      runtime = new ClusterRuntime({
        ...(options?.seed === undefined ? {} : { seed: options.seed }),
        ...(options?.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
      });
      return {
        seed: runtime.seed,
        nodeCount: runtime.nodes.length,
        topology: runtime.topology(),
        status: runtime.status(),
      };
    },
  };

  for (const name of OPERATIONS) {
    provider[name] = (...params: unknown[]) =>
      (instance() as unknown as Record<string, (...args: unknown[]) => unknown>)[name](...params);
  }

  return {
    name: "cluster",
    def: {
      service: "cluster.runtime",
      methods: ["instance", "create", "publishMembers", ...OPERATIONS],
      description: "集群协同运行时：拓扑、共识、调度、断点恢复、诊断与评测",
      dock: [
        {
          id: "tasks",
          title: "任务管理",
          kind: "team",
          source: "swarm.team.members",
          params: { sessionId: "$session" },
          order: 10,
          defaultOpen: true,
        },
      ],
    },
    panel: {
      title: "集群协同",
      description: "拓扑、共识、调度、断点恢复与诊断",
      kind: "graph",
      source: "cluster.runtime.status",
    },
    provider,
    mount(ctx) {
      ctx?.emit("cluster.mounted", { nodeCount: instance().nodes.length });
      ctx?.effect(() => {
        runtime = null;
      });
    },
    unmount() {
      runtime = null;
    },
  };
}
