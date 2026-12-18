/** 故障链路追踪（u-e30 V07）。
 *
 * 对每条异常 span，沿 parentId 从根因定位点回溯到轨迹根，构造
 * 「根因 → 影响」传播路径；统计影响范围（节点 / span / 任务）。
 * 全部确定性，不触碰真实时钟 / 全局随机源。
 *
 * 确定性纪律：本模块禁止 Date.now / Math.random / crypto.randomBytes。
 */

import type { Anomaly } from "./anomaly.ts";
import type { SpanKind, TraceSpan } from "./trace.ts";

/** 链路节点：路径上的一跳 */
export interface LinkNode {
  spanId: string;
  nodeId: string;
  kind: SpanKind;
  step: number;
  status: string;
}

/** 一条故障传播链（根因定位点 → 沿 parentId 向上回溯） */
export interface FaultLink {
  /** `link:<rootSpanId>` */
  id: string;
  /** 根因 span（异常定位点） */
  rootSpanId: string;
  rootNodeId: string;
  /** 根因 → 影响传播路径（path[0] = 根因 span，随后沿 parentId 向上） */
  path: LinkNode[];
  /** 传播跳数（path 长度 - 1） */
  hopCount: number;
  /** 路径置信度（根因 span 的异常分） */
  score: number;
}

/** 链路追踪结果 + 影响范围 */
export interface LinkTraceResult {
  traceId: string;
  links: FaultLink[];
  /** 影响范围：路径上全部节点 */
  impactedNodes: string[];
  impactedSpans: string[];
  impactedTasks: string[];
}

/** 故障链路追踪器（确定性） */
export class LinkTracer {
  /** 对每条异常构造传播链并汇总影响范围 */
  trace(spans: TraceSpan[], anomalies: Anomaly[]): LinkTraceResult {
    if (!Array.isArray(spans) || !Array.isArray(anomalies)) {
      throw new Error("LinkTracer.trace 需要 spans 形如 TraceSpan[] 且 anomalies 形如 Anomaly[]");
    }
    const traceId = spans.length > 0 ? spans[0].traceId : "";
    const byId = new Map(spans.map((s) => [s.spanId, s]));

    // 每个异常 span 只建一条链（多模式取最高分）
    const bestAnomaly = new Map<string, Anomaly>();
    for (const a of anomalies) {
      const prev = bestAnomaly.get(a.spanId);
      if (prev === undefined || a.score > prev.score) bestAnomaly.set(a.spanId, a);
    }

    const links: FaultLink[] = [];
    const impactedNodes = new Set<string>();
    const impactedSpans = new Set<string>();
    const impactedTasks = new Set<string>();
    for (const a of bestAnomaly.values()) {
      const path: LinkNode[] = [];
      let cur: TraceSpan | undefined = byId.get(a.spanId);
      const visited = new Set<string>();
      while (cur !== undefined && !visited.has(cur.spanId)) {
        visited.add(cur.spanId);
        path.push({ spanId: cur.spanId, nodeId: cur.nodeId, kind: cur.kind, step: cur.beginStep, status: cur.status });
        impactedNodes.add(cur.nodeId);
        impactedSpans.add(cur.spanId);
        if (cur.taskId) impactedTasks.add(cur.taskId);
        cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
      }
      links.push({
        id: `link:${a.spanId}`,
        rootSpanId: a.spanId,
        rootNodeId: a.nodeId,
        path,
        hopCount: path.length - 1,
        score: a.score,
      });
    }

    // 稳定排序（根因 spanId 字典序），保证 digest 确定性
    links.sort((x, y) => (x.rootSpanId < y.rootSpanId ? -1 : x.rootSpanId > y.rootSpanId ? 1 : 0));

    return {
      traceId,
      links,
      impactedNodes: [...impactedNodes].sort(),
      impactedSpans: [...impactedSpans].sort(),
      impactedTasks: [...impactedTasks].sort(),
    };
  }
}
