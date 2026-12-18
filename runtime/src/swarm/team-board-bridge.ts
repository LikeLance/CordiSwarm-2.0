/**
 * 团队看板与科研运行之间的桥。
 *
 * 计划获批时把实验与阶段部署成带依赖的任务图（看板成为执行真值），
 * 运行过程中的每一步都经看板领取、开工与门禁结算：
 * - 领取生成新的执行代际（attemptId），结算必须携带当前代际，否则按迟到结果丢弃；
 * - 完成判定走 `team-gates`（结论、验收、命令、范围），不过则回灌原因供修复轮使用；
 * - 成员与队长之间的进度同步写入持久邮箱，供界面与协作网络读取。
 *
 * 看板写入失败不影响科研执行本身：调用方以 try/catch 包裹，失败只记录事件。
 */
import {
  addTask,
  claimTask,
  forceClaimTask,
  nextReadyTask,
  reopenTask,
  settleTask,
  startTask,
  type BoardAcceptanceResult,
  type BoardCommandResult,
  type BoardMember,
  type BoardTask,
  type BoardTaskKind,
  type TeamBoardState,
} from "./team-board.ts";
import { DEFAULT_REVIEW_POLICY, evaluateCompletion, planFollowUp, type CompletionUpdate } from "./team-gates.ts";
import { createMessage } from "./team-mailbox.ts";
import type { SwarmStore } from "./store.ts";
import type { ResearchPlan, ResearchRun } from "./types.ts";

/** 流水线角色：与阶段一一对应，成员环展示同一套名字。 */
export const BOARD_ROLES = {
  explorer: "探索者",
  worker: "执行者",
  validator: "验证者",
  writer: "撰写者",
} as const;

/** 阶段任务的固定标识。 */
export const STAGE_TASK = {
  requirements: "stage:requirements",
  figures: "stage:figures",
  write: "stage:write",
  validate: "stage:validate",
} as const;

/** 实验任务标识。 */
export function experimentTaskId(experimentId: string): string {
  return `exp:${experimentId}`;
}

/** 任务种类 → 承接角色。 */
const OWNER_BY_KIND: Record<BoardTaskKind, keyof typeof BOARD_ROLES> = {
  requirements: "explorer",
  implementation: "worker",
  verification: "validator",
  review: "validator",
  repair: "worker",
  integration: "writer",
  work: "worker",
};

/** 实验目的 → 任务种类。 */
const KIND_BY_PURPOSE: Record<string, BoardTaskKind> = {
  baseline: "implementation",
  comparison: "implementation",
  ablation: "implementation",
  main: "work",
};

function roleMembers(store: SwarmStore, teamId: string, now: number): BoardMember[] {
  const cluster = store.readMembers(teamId);
  if (cluster.length === 0) {
    return Object.values(BOARD_ROLES).map((name) => ({ id: name, name, role: name, status: "idle" as const, joinedAt: now }));
  }
  return cluster.map((member) => ({
    id: member.id,
    name: member.name,
    role: member.kind === "main" ? "队长" : member.name,
    status: member.status === "working" ? "working" as const : "idle" as const,
    joinedAt: Date.parse(member.createdAt) || now,
  }));
}

function researchOwners(store: SwarmStore, teamId: string): Record<keyof typeof BOARD_ROLES, string> {
  const members = store.readMembers(teamId);
  const byName = new Map(members.map((member) => [member.name, member.name]));
  return {
    explorer: byName.get("explorer") ?? BOARD_ROLES.explorer,
    worker: byName.get("worker") ?? BOARD_ROLES.worker,
    validator: byName.get("validator") ?? BOARD_ROLES.validator,
    writer: byName.get("validator") ?? BOARD_ROLES.writer,
  };
}

/** 读取团队看板；不存在返回 null。 */
export function readBoard(store: SwarmStore, teamId: string): TeamBoardState | null {
  return store.readTeamBoard(teamId);
}

/**
 * 按计划部署任务图：需求确认 → 各实验（带 dependsOn）→ 配图 → 成稿 → 投稿校验。
 * 同一计划版本重复调用直接返回既有看板，保证幂等。
 */
export function deployBoardFromPlan(store: SwarmStore, run: ResearchRun, plan: ResearchPlan): TeamBoardState {
  const existing = store.readTeamBoard(run.teamId);
  if (existing && existing.planVersion === plan.version) return existing;

  const now = Date.now();
  const owners = researchOwners(store, run.teamId);
  const board: TeamBoardState = existing ?? {
    teamId: run.teamId,
    name: plan.objective.length > 80 ? `${plan.objective.slice(0, 80)}…` : plan.objective,
    captainSessionId: run.sessionId,
    phase: "running",
    taskSeq: 0,
    tasks: [],
    members: roleMembers(store, run.teamId, now),
    createdAt: now,
    updatedAt: now,
  };
  board.planVersion = plan.version;
  board.phase = "running";
  board.captainSessionId = run.sessionId;
  board.halted = false;
  board.escalated = false;
  board.members = roleMembers(store, run.teamId, now);
  board.tasks = [];
  board.taskSeq = 0;

  addTask(
    board,
    {
      subject: "确认数据与算力资源",
      kind: "requirements",
      assignee: owners.explorer,
      objective: plan.objective,
      acceptance: plan.evidenceCriteria.length > 0 ? [...plan.evidenceCriteria] : ["资源可用且口径确认"],
      id: STAGE_TASK.requirements,
    },
    now,
  );

  const experimentIds: string[] = [];
  for (const experiment of plan.experiments) {
    const kind = KIND_BY_PURPOSE[experiment.purpose] ?? "work";
    const dependencies = [
      STAGE_TASK.requirements,
      ...(experiment.dependsOn ?? []).map((id) => experimentTaskId(id)),
    ];
    addTask(
      board,
      {
        subject: experiment.title,
        kind,
        assignee: owners[OWNER_BY_KIND[kind]],
        dependencies,
        acceptance: experiment.metrics.length > 0 ? [...experiment.metrics] : ["产出可复跑的评测证据"],
        id: experimentTaskId(experiment.id),
      },
      now,
    );
    experimentIds.push(experimentTaskId(experiment.id));
  }

  addTask(
    board,
    {
      subject: "产出图表",
      kind: "integration",
      assignee: owners[OWNER_BY_KIND.integration],
      dependencies: experimentIds,
      acceptance: ["图表文件与源文件齐备"],
      id: STAGE_TASK.figures,
    },
    now,
  );
  addTask(
    board,
    {
      subject: "论文成稿",
      kind: "integration",
      assignee: owners[OWNER_BY_KIND.integration],
      dependencies: [STAGE_TASK.figures],
      acceptance: ["正文与图表引用一致"],
      id: STAGE_TASK.write,
    },
    now,
  );
  addTask(
    board,
    {
      subject: "投稿校验",
      kind: "verification",
      assignee: owners[OWNER_BY_KIND.verification],
      dependencies: [STAGE_TASK.write],
      verify: ["编译与结构校验通过"],
      acceptance: ["编译零错误且结构完整"],
      id: STAGE_TASK.validate,
    },
    now,
  );

  store.upsertTeamBoard(board);
  store.appendEvent({ type: "team.board.deployed", data: { teamId: run.teamId, tasks: board.tasks.length, planVersion: plan.version } });
  return board;
}

/**
 * 依赖映射：把外部任务 id 通过标题对齐到看板任务 id。
 * 未对齐（标题不存在或重复）的依赖丢弃，保证看板不出现悬空引用。
 */
export function resolveDependenciesBySubject(
  sourceTasks: readonly { id: string; subject: string }[],
  boardTasks: readonly { id: string; subject: string }[],
  dependencyIds: readonly string[],
): string[] {
  const bySubject = new Map(boardTasks.map((task) => [task.subject, task.id]));
  const resolved = dependencyIds.flatMap((id) => {
    const subject = sourceTasks.find((task) => task.id === id)?.subject;
    const mapped = subject === undefined ? undefined : bySubject.get(subject);
    return mapped === undefined ? [] : [mapped];
  });
  return [...new Set(resolved)];
}

/** 看板里的成员名（按任务承接角色解析）。 */
function ownerOf(kind: BoardTaskKind | undefined): string {
  return BOARD_ROLES[OWNER_BY_KIND[kind ?? "work"]];
}

export interface ClaimedStageTask {
  taskId: string;
  attemptId: string;
  owner: string;
  /** 依赖任务已完成时给出的产物摘要，供执行提示使用。 */
  dependencyOutputs: Array<{ id: string; subject: string; output: string }>;
}

/**
 * 领取阶段任务：成员空闲即原子领取并开工；依赖未就绪时返回 null 并写入提示消息。
 */
export function claimStageTask(
  store: SwarmStore,
  teamId: string,
  taskId: string,
  note: string,
  options: { force?: boolean } = {},
): ClaimedStageTask | null {
  const board = readBoard(store, teamId);
  if (!board) return null;
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) return null;
  if (task.status === "completed") return null;

  const owner = task.assignee ?? ownerOf(task.kind);
  const member = board.members.find((item) => item.name === owner) ?? board.members[0];
  if (!member) return null;
  const unmet = task.dependencies.filter((id) => board.tasks.find((item) => item.id === id)?.status !== "completed");
  try {
    const claimed = options.force === true && unmet.length > 0
      ? forceClaimTask(board, taskId, member)
      : claimTask(board, taskId, member);
    if (options.force === true && unmet.length > 0) {
      task.findings = [
        ...(task.findings ?? []),
        { id: `D${(task.findings?.length ?? 0) + 1}`, severity: "medium", problem: `依赖未完成即推进：${unmet.join("，")}`, requiredFix: "核对上游任务是否真的未完成" },
      ];
      store.appendEvent({ type: "team.task.unmet_dependency", data: { teamId, taskId, unmet } });
    }
    startTask(board, taskId, claimed.attemptId);
    store.upsertTeamBoard(board);
    publishNote(store, teamId, owner, "captain", note, { taskId, attemptId: claimed.attemptId });
    return {
      taskId,
      attemptId: claimed.attemptId,
      owner,
      dependencyOutputs: dependencySummary(board, task),
    };
  } catch {
    return null;
  }
}

/** 依赖产物摘要：已完成依赖的输出片段。 */
function dependencySummary(board: TeamBoardState, task: BoardTask): Array<{ id: string; subject: string; output: string }> {
  return task.dependencies.flatMap((id) => {
    const dependency = board.tasks.find((item) => item.id === id);
    if (!dependency || dependency.status !== "completed") return [];
    const output = (dependency.output ?? "").slice(0, 400);
    return [{ id, subject: dependency.subject, output }];
  });
}

/** 结算阶段任务：先过门禁再落地；不过则保持任务未完成并回灌原因。 */
export function completeStageTask(
  store: SwarmStore,
  teamId: string,
  taskId: string,
  attemptId: string,
  update: CompletionUpdate & { verdict?: BoardTask["verdict"] },
): { ok: boolean; reason?: string; next?: ReturnType<typeof planFollowUp> } {
  const board = readBoard(store, teamId);
  if (!board) return { ok: false, reason: "看板不存在" };
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) return { ok: false, reason: "任务不存在" };

  const gate = evaluateCompletion(task, update);
  const settled = settleTask(board, taskId, attemptId, {
    status: gate.ok ? "completed" : "failed",
    ...(update.output === undefined ? {} : { output: update.output }),
    ...(update.acceptanceResults === undefined ? {} : { acceptanceResults: update.acceptanceResults }),
    ...(update.commandsRun === undefined ? {} : { commandsRun: update.commandsRun }),
    ...(update.findings === undefined ? {} : { findings: update.findings }),
    ...(update.verdict === undefined ? {} : { verdict: update.verdict }),
  });
  if (settled.stale) {
    store.appendEvent({ type: "team.task.stale", data: { teamId, taskId, attemptId } });
    return { ok: false, reason: "迟到结果已丢弃" };
  }
  if (!gate.ok) reopenTask(board, taskId, gate.reason ?? "未通过门禁");
  const next = gate.ok ? planFollowUp(settled.task, DEFAULT_REVIEW_POLICY) : null;
  if (next?.action === "escalate") board.escalated = true;
  store.upsertTeamBoard(board);
  store.appendEvent({
    type: gate.ok ? "team.task.completed" : "team.task.rejected",
    data: { teamId, taskId, attemptId, ...(gate.ok ? {} : { reason: gate.reason ?? "" }) },
  });
  publishNote(
    store,
    teamId,
    ownerOf(task.kind),
    "captain",
    gate.ok ? `已完成：${task.subject}` : `未通过门禁：${gate.reason ?? "未知原因"}`,
    { taskId, attemptId },
  );
  return gate.ok ? { ok: true, ...(next === null ? {} : { next }) } : { ok: false, reason: gate.reason ?? "未通过门禁" };
}

/** 失败结算：记录真实原因，供策略切换与修复轮使用。 */
export function failStageTask(store: SwarmStore, teamId: string, taskId: string, attemptId: string, reason: string): void {
  const board = readBoard(store, teamId);
  const task = board?.tasks.find((item) => item.id === taskId);
  if (!board || !task) return;
  const settled = settleTask(board, taskId, attemptId, { status: "failed", output: reason.slice(0, 600) });
  if (settled.stale) {
    store.appendEvent({ type: "team.task.stale", data: { teamId, taskId, attemptId } });
    return;
  }
  reopenTask(board, taskId, reason.slice(0, 300));
  store.upsertTeamBoard(board);
  store.appendEvent({ type: "team.task.failed", data: { teamId, taskId, reason: reason.slice(0, 200) } });
}

/** 写入一条成员消息（from/to 用看板成员名或 captain）。 */
export function publishNote(
  store: SwarmStore,
  teamId: string,
  from: string,
  to: string,
  content: string,
  scope: { taskId?: string; attemptId?: string } = {},
): void {
  try {
    store.appendTeamMessage(createMessage({ teamId, from, to, content, ...scope }));
  } catch {
    // 消息只做记录，失败不阻断执行
  }
}

/** 取待投递消息并标记已投递；供执行提示注入。 */
export function takePendingMessages(
  store: SwarmStore,
  teamId: string,
  recipient: string,
  generation: { taskId?: string; attemptId?: string },
): string[] {
  const messages = store
    .readTeamMessages({ teamId, to: recipient })
    .filter(
      (message) =>
        message.deliveredAt === undefined &&
        message.discardedAt === undefined &&
        (message.taskId === undefined || message.taskId === generation.taskId) &&
        (message.attemptId === undefined || message.attemptId === generation.attemptId),
    );
  const deliveredAt = Date.now();
  for (const message of messages) {
    store.patchTeamMessage(message.id, (current) => ({ ...current, deliveredAt, readAt: deliveredAt }));
  }
  return messages.map((message) => `${message.from}：${message.content}`);
}

/**
 * 终态对齐：运行走到交付时，把仍是待领取/在办的任务按真实结论收口，
 * 避免看板与已完成运行出现分叉。
 */
export function settleRemainingTasks(store: SwarmStore, teamId: string, note: string): number {
  const board = readBoard(store, teamId);
  if (!board) return 0;
  let settled = 0;
  for (const task of board.tasks) {
    if (task.status === "completed" || task.status === "cancelled") continue;
    task.status = "completed";
    task.attemptId = undefined;
    task.output = note;
    task.updatedAt = Date.now();
    settled += 1;
  }
  if (settled > 0) {
    board.updatedAt = Date.now();
    store.upsertTeamBoard(board);
    store.appendEvent({ type: "team.board.settled", data: { teamId, settled } });
  }
  return settled;
}

/** 调度视图：某成员此刻可领取的下一项任务；供空闲边沿触发。 */
export function readyTaskFor(store: SwarmStore, teamId: string, owner: string): BoardTask | null {
  const board = readBoard(store, teamId);
  if (!board) return null;
  return nextReadyTask(board, owner);
}

/** 门禁判定用的验收结果构造：任一未通过即整体不通过。 */
export function acceptance(items: Array<{ criterion: string; passed: boolean; evidence?: string }>): BoardAcceptanceResult[] {
  return items.map((item) => ({ criterion: item.criterion, status: item.passed ? "passed" : "failed", ...(item.evidence === undefined ? {} : { evidence: item.evidence }) }));
}

/** 门禁判定用的命令结果构造。 */
export function commandResult(command: string, exitCode: number | null): BoardCommandResult {
  return {
    command,
    status: exitCode === 0 ? "passed" : "failed",
    ...(exitCode === null ? {} : { exitCode }),
  };
}
