import { describe, expect, it } from "vitest";
import { boardFromRun, buildTeamSnapshot, communicationLinks, CAPTAIN_LABEL } from "../src/swarm/team-snapshot.ts";
import { createMessage, discard } from "../src/swarm/team-mailbox.ts";
import { addTask, type BoardMember, type TeamBoardState } from "../src/swarm/team-board.ts";

const AT = Date.UTC(2026, 8, 22, 4, 0, 0);

function board(): TeamBoardState {
  const members: BoardMember[] = [
    { id: "m1", name: "阿墨", role: "执行者", model: "deepseek-flash", status: "working", joinedAt: AT },
    { id: "m2", name: "阿烛", role: "验证者", model: "deepseek-v4-pro", status: "idle", joinedAt: AT },
  ];
  return {
    teamId: "team1",
    name: "分割评测",
    captainSessionId: "sess1",
    phase: "running",
    taskSeq: 0,
    tasks: [],
    members,
    createdAt: AT,
    updatedAt: AT,
  };
}

describe("协作网络投影", () => {
  it("按收发双方聚合沟通条数，队长显示为「队长」", () => {
    const messages = [
      createMessage({ teamId: "team1", from: "captain", to: "阿墨", content: "开工" }, AT),
      createMessage({ teamId: "team1", from: "captain", to: "阿墨", content: "再确认一次" }, AT),
      createMessage({ teamId: "team1", from: "阿烛", to: "captain", content: "需求已通过" }, AT),
      createMessage({ teamId: "team1", from: "阿墨", to: "阿烛", content: "交接产物" }, AT),
      discard(createMessage({ teamId: "team1", from: "captain", to: "阿墨", content: "作废" }, AT), AT),
    ];
    const links = communicationLinks(board().members, messages);
    expect(links[0]).toEqual({ from: CAPTAIN_LABEL, to: "阿墨", count: 2 });
    expect(links).toContainEqual({ from: "阿烛", to: CAPTAIN_LABEL, count: 1 });
    expect(links).toContainEqual({ from: "阿墨", to: "阿烛", count: 1 });
    expect(links.reduce((sum, link) => sum + link.count, 0)).toBe(4);
  });

  it("忽略团队外参与者与丢弃消息，并按数量降序截断", () => {
    const messages = [
      createMessage({ teamId: "team1", from: "幽灵", to: "阿墨", content: "外部消息" }, AT),
      ...Array.from({ length: 5 }, (_, i) => createMessage({ teamId: "team1", from: "captain", to: "阿墨", content: `第 ${i} 条` }, AT)),
      createMessage({ teamId: "team1", from: "阿烛", to: "captain", content: "回报" }, AT),
    ];
    const links = communicationLinks(board().members, messages, 1);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ from: CAPTAIN_LABEL, to: "阿墨", count: 5 });
  });

  it("快照携带依赖标题、沟通连线与摘要收件箱", () => {
    const state = board();
    const first = addTask(state, { subject: "需求定义", kind: "requirements" }, AT);
    addTask(state, { subject: "实现脚本", kind: "implementation", dependencies: [first.id] }, AT);
    const messages = [
      createMessage({ teamId: "team1", from: "captain", to: "阿墨", content: "甲".repeat(200) }, AT),
      createMessage({ teamId: "team1", from: "阿烛", to: "captain", content: "乙".repeat(200) }, AT),
    ];
    const snapshot = buildTeamSnapshot(state, messages, { workspace: "CordiSwarm" });
    expect(snapshot.tasks[1]!.dependencySubjects).toEqual(["需求定义"]);
    expect(snapshot.links.length).toBe(2);
    expect(snapshot.captainInbox[0]!.content.length).toBeLessThan(200);
    expect(Object.keys(snapshot.tasks[0]!)).not.toContain("status");
  });

});

describe("真实运行投影", () => {
  it("把运行中的实验投影成任务，依赖与完成度取真实数据", () => {
    const board = boardFromRun({
      teamId: "run-team",
      sessionId: "sess1",
      title: "评估 nnU-Net 与 MedSAM",
      stage: "experiment",
      status: "running",
      activeOperation: "执行 baseline 实验",
      members: [
        { id: "m1", name: "主代理", kind: "main", status: "working" },
        { id: "m2", name: "执行者", kind: "subagent", status: "idle" },
      ],
      experiments: [
        { id: "exp1", title: "基线评测", purpose: "baseline" },
        { id: "exp2", title: "对比：以统计指标与置信区间管线内部五折 OOF 均值±std 加外部图像级 bootstrap 置信区间的做法改进基线", purpose: "comparison", dependsOn: ["exp1"] },
        { id: "exp3", title: "消融评测", purpose: "ablation", dependsOn: ["exp2"] },
      ],
      finishedExperimentIds: ["exp1"],
      updatedAt: AT,
    });
    expect(board.captainSessionId).toBe("sess1");
    expect(board.members.map((member) => member.role)).toEqual(["队长", "成员"]);
    expect(board.tasks[0]).toMatchObject({ status: "completed", kind: "implementation", subject: "基线评测" });
    expect(board.tasks[1]).toMatchObject({ status: "in_progress", kind: "verification", dependencies: ["exp1"] });
    expect(board.tasks[1]!.subject.length).toBeLessThanOrEqual(49);
    expect(board.tasks[2]).toMatchObject({ status: "in_progress", kind: "review", dependencies: ["exp2"] });

    const snapshot = buildTeamSnapshot(board, [], { workspace: "CordiSwarm" });
    expect(snapshot.tasks[1]!.dependencySubjects).toEqual(["基线评测"]);
    expect(snapshot.progress.running).toBe(2);
  });

  it("实验阶段之后的阶段，实验视为已完成", () => {
    const board = boardFromRun({
      teamId: "run-team",
      sessionId: "sess1",
      title: "论文产出",
      stage: "write",
      status: "running",
      members: [{ id: "m1", name: "主代理", kind: "main", status: "idle" }],
      experiments: [{ id: "exp1", title: "基线评测", purpose: "baseline" }],
      finishedExperimentIds: [],
      updatedAt: AT,
    });
    expect(board.tasks[0]!.status).toBe("completed");
  });
});
describe("研究运行的协作角色环", () => {
  it("无集群成员时按阶段生成角色，实验按种类归属到角色", () => {
    const board = boardFromRun({
      teamId: "run-team",
      sessionId: "sess1",
      title: "小样本分割评测",
      stage: "experiment",
      status: "running",
      members: [],
      experiments: [
        { id: "exp1", title: "基线评测", purpose: "baseline" },
        { id: "exp2", title: "对比评测", purpose: "comparison" },
        { id: "exp3", title: "消融评测", purpose: "ablation" },
      ],
      finishedExperimentIds: [],
      updatedAt: AT,
    });
    expect(board.members.map((member) => member.name)).toEqual(["探索者", "执行者", "验证者", "撰写者"]);
    expect(board.members.find((member) => member.name === "执行者")!.status).toBe("working");
    expect(board.members.find((member) => member.name === "撰写者")!.status).toBe("idle");
    expect(board.tasks.map((task) => task.assignee)).toEqual(["执行者", "验证者", "验证者"]);
  });

  it("成员环与任务一起进入快照，成员进度按名下任务统计", () => {
    const board = boardFromRun({
      teamId: "run-team",
      sessionId: "sess1",
      title: "小样本分割评测",
      stage: "validate",
      status: "running",
      members: [],
      experiments: [
        { id: "exp1", title: "基线评测", purpose: "baseline" },
        { id: "exp2", title: "对比评测", purpose: "comparison" },
      ],
      finishedExperimentIds: ["exp1"],
      updatedAt: AT,
    });
    const snapshot = buildTeamSnapshot(board, [], { workspace: "CordiSwarm" });
    const verifier = snapshot.members.find((member) => member.name === "验证者")!;
    expect(verifier.total).toBe(1);
    expect(snapshot.tasks.find((task) => task.assignee === "执行者")!.state).toBe("completed");
  });
});
