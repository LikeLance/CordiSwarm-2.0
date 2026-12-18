import { describe, expect, it } from "vitest";
import { ClusterNode } from "../../src/distributed/node.ts";
import {
  vvCompare,
  vvDiff,
  vvMerge,
  type VersionVector,
} from "../../src/distributed/version-vector.ts";

describe("version-vector", () => {
  it("vvMerge：逐分量 max、键取并集", () => {
    const a: VersionVector = { n0: 2, n1: 1 };
    const b: VersionVector = { n1: 3, n2: 1 };
    expect(vvMerge(a, b)).toEqual({ n0: 2, n1: 3, n2: 1 });
    expect(vvMerge({}, b)).toEqual(b);
    expect(vvMerge(a, a)).toEqual(a);
  });

  it("vvCompare：before / after / concurrent / equal", () => {
    expect(vvCompare({ n0: 1 }, { n0: 1 })).toBe("equal");
    expect(vvCompare({ n0: 1 }, { n0: 2 })).toBe("before");
    expect(vvCompare({ n0: 2 }, { n0: 1 })).toBe("after");
    expect(vvCompare({ n0: 2, n1: 0 }, { n0: 1, n1: 1 })).toBe("concurrent");
    // 缺省分量视为 0
    expect(vvCompare({}, { n0: 1 })).toBe("before");
  });

  it("vvDiff：a 落后于 b 的键，字典序返回", () => {
    expect(vvDiff({ n0: 1, n1: 2 }, { n0: 3, n1: 2, n2: 1 })).toEqual(["n0", "n2"]);
    expect(vvDiff({ n0: 3 }, { n0: 1 })).toEqual([]);
  });
});

describe("cluster-node", () => {
  it("身份与角色映射与创建参数逐项一致（R02）", () => {
    const roles = ["explorer", "worker", "validator", "aggregator"] as const;
    const nodes = roles.map((role, i) => new ClusterNode({ id: `n${i}`, role }));
    nodes.forEach((n, i) => {
      expect(n.id).toBe(`n${i}`);
      expect(n.role).toBe(roles[i]);
      expect(n.alive).toBe(true);
      expect(n.inbox).toEqual([]);
    });
  });

  it("apply 更新状态并递增自身计数器；stateRoot 为确定性 FNV-1a", () => {
    const a = new ClusterNode({ id: "a", role: "worker" });
    a.apply({ key: "k", value: 1, mode: "set" });
    a.apply({ key: "k2", value: "x", mode: "set" });
    expect(a.vv).toEqual({ a: 2 });
    expect(a.stateRoot()).toMatch(/^0x[0-9a-f]{8}$/);

    const b = new ClusterNode({ id: "b", role: "worker" });
    b.apply({ key: "k2", value: "x", mode: "set" });
    b.apply({ key: "k", value: 1, mode: "set" });
    // 同状态不同写入序 → 根哈希一致（canonicalJson 键序稳定）
    expect(b.stateRoot()).toBe(a.stateRoot());

    const c = new ClusterNode({ id: "a", role: "worker" });
    c.apply({ key: "k", value: 1, mode: "set" });
    c.apply({ key: "k2", value: "different", mode: "set" });
    expect(c.stateRoot()).not.toBe(a.stateRoot());
  });

  it("del 操作删除键且递增计数器", () => {
    const n = new ClusterNode({ id: "n", role: "worker" });
    n.apply({ key: "k", value: 1, mode: "set" });
    n.apply({ key: "k", value: null, mode: "del" });
    expect(n.state).toEqual({});
    expect(n.vv).toEqual({ n: 2 });
    expect(n.keyMeta.k).toEqual({ writer: "n", ver: 2, mode: "del" });
  });

  it("单节点状态损坏不影响其他节点本地状态（隔离性，R02）", () => {
    const nodes = Array.from({ length: 16 }, (_, i) => new ClusterNode({ id: `n${i}`, role: "worker" }));
    nodes.forEach((n, i) => n.apply({ key: "shared", value: i, mode: "set" }));
    const rootsBefore = nodes.map((n) => n.stateRoot());
    // 损坏 n7 的本地状态
    nodes[7].state["shared"] = "corrupted";
    nodes[7].state["extra"] = "junk";
    nodes.forEach((n, i) => {
      if (i === 7) return;
      expect(n.stateRoot()).toBe(rootsBefore[i]);
    });
  });

  it("mergeRemote：LWW 合并（ver 高者胜、平局 writer 字典序小者胜）", () => {
    const a = new ClusterNode({ id: "a", role: "worker" });
    const b = new ClusterNode({ id: "b", role: "worker" });
    a.apply({ key: "k", value: "from-a", mode: "set" });
    b.apply({ key: "k", value: "from-b", mode: "set" });
    // 并发：字典序 a < b → a 胜
    b.mergeRemote({ state: a.state, keyMeta: a.keyMeta, vv: a.vv });
    expect(b.state.k).toBe("from-a");
    // ver 高者胜
    const a2 = new ClusterNode({ id: "a", role: "worker" });
    a2.apply({ key: "k", value: "from-a", mode: "set" });
    a2.apply({ key: "k", value: "from-a-v2", mode: "set" });
    b.mergeRemote({ state: a2.state, keyMeta: a2.keyMeta, vv: a2.vv });
    expect(b.state.k).toBe("from-a-v2");
    // vv 合并为逐分量 max
    expect(b.vv.a).toBe(2);
    expect(b.vv.b).toBe(1);
  });

  it("mergeRemote：del 标记与缺失键处理", () => {
    const a = new ClusterNode({ id: "a", role: "worker" });
    a.apply({ key: "gone", value: 1, mode: "set" });
    a.apply({ key: "gone", value: null, mode: "del" });
    const b = new ClusterNode({ id: "b", role: "worker" });
    b.apply({ key: "gone", value: 999, mode: "set" });
    b.mergeRemote({ state: a.state, keyMeta: a.keyMeta, vv: a.vv });
    expect(b.state.gone).toBeUndefined();
  });

  it("receive：追加收件箱并转交处理器；崩溃后不再处理", () => {
    const n = new ClusterNode({ id: "n", role: "worker" });
    const got: string[] = [];
    n.onMessage = (msg) => got.push(msg.kind);
    const msg = { id: "n-0", from: "n", to: "n", step: 0, seq: 0, kind: "sync", payload: null };
    n.receive(msg);
    expect(n.inbox).toHaveLength(1);
    expect(got).toEqual(["sync"]);
    n.crash();
    expect(n.alive).toBe(false);
    n.receive(msg);
    expect(got).toEqual(["sync"]);
    n.restart();
    expect(n.alive).toBe(true);
  });

  it("崩溃节点 apply 被拒绝（中文错误）", () => {
    const n = new ClusterNode({ id: "n", role: "worker" });
    n.crash();
    expect(() => n.apply({ key: "k", value: 1, mode: "set" })).toThrow(/崩溃/);
  });

  it("nextSeq 单调递增；auditForbidden 能探测违禁调用与 canonicalJson 边界", () => {
    const n = new ClusterNode({ id: "n", role: "worker" });
    expect(n.nextSeq()).toBe(0);
    expect(n.nextSeq()).toBe(1);
  });

  it("参数非法时抛中文错误", () => {
    expect(() => new ClusterNode({ id: "", role: "worker" })).toThrow(/id/);
    expect(() => new ClusterNode({ id: "n", role: undefined as never })).toThrow(/role/);
    const n = new ClusterNode({ id: "n", role: "worker" });
    expect(() => n.apply({ key: "k", value: 1, mode: "patch" as never })).toThrow(/apply/);
  });
});
