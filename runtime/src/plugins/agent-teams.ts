/**
 * Agent Teams 能力插件：团队看板、任务图与代际、成员邮箱、质量门禁与活动快照。
 *
 * 语义复刻自 dsh-agent-teams（队长 + 可续聊成员、带依赖任务、持久邮箱、质检门禁），
 * 存储与投影沿用本仓库既有 store 与 RPC 约定；前端面板只经真实 RPC 取数。
 */
import type { RuntimeConfig } from "../config.ts";
import type { CapabilityPlugin } from "../capabilities/types.ts";
import { SwarmStore } from "../swarm/store.ts";
import { RuntimeError } from "../swarm/types.ts";
import {
  addTask,
  claimTask,
  dependencyOutputs,
  nextReadyTask,
  reassignTask,
  settleHandoff,
  settleTask,
  startTask,
  type BoardMember,
  type BoardTaskKind,
  type TeamBoardState,
} from "../swarm/team-board.ts";
import {
  DEFAULT_REVIEW_POLICY,
  evaluateCompletion,
  haltBoard,
  planFollowUp,
  resumeBoard,
  validateTaskContract,
  type ReviewPolicy,
} from "../swarm/team-gates.ts";
import {
  createMessage,
  discard,
  markClaimed,
  markDelivered,
  markRead,
  pendingDeliveries,
  type BoardMessage,
} from "../swarm/team-mailbox.ts";
import { boardFromRun, buildTeamSnapshot } from "../swarm/team-snapshot.ts";

/** 读取字符串参数，缺失即报错。 */
function requireString(params: unknown, key: string, method: string): string {
  const value = (params ?? {}) as Record<string, unknown>;
  const text = value[key];
  if (typeof text !== "string" || text.trim() === "") {
    throw new RuntimeError("INVALID_INPUT", `${method} 需要 params.${key} 为非空字符串`);
  }
  return text.trim();
}

/** 读取可选字符串数组。 */
function optionalStrings(params: unknown, key: string): string[] | undefined {
  const value = (params ?? {}) as Record<string, unknown>;
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new RuntimeError("INVALID_INPUT", `params.${key} 需要字符串数组`);
  return raw.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "");
}

export function createAgentTeamsPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  const store = new SwarmStore(cfg.storeDir);

  /**
   * 全部团队看板：持久化的显式看板在前，随后为没有显式看板的真实科研运行补只读投影，
   * 使协作网络反映正在跑的项目。真实数据全部来自运行记录、计划、指标与集群成员。
   */
  const collectBoards = (): TeamBoardState[] => {
    const persisted = store.readTeamBoards();
    const known = new Set(persisted.map((board) => board.teamId));
    const derived: TeamBoardState[] = [];
    for (const run of [...store.readRuns()].reverse()) {
      if (known.has(run.teamId)) continue;
      const plan = store.readPlan(run.planId, run.planVersion);
      const metrics = store.readMetrics({ runId: run.id });
      const members = store
        .readMembers()
        .filter((member) => member.teamId === run.teamId || member.sessionId === run.sessionId);
      const board = boardFromRun({
        teamId: run.teamId,
        sessionId: run.sessionId,
        title: (plan?.objective ?? run.teamId).slice(0, 80),
        stage: run.stage,
        status: run.status,
        ...(run.activeOperation === undefined ? {} : { activeOperation: run.activeOperation }),
        members: members.map((member) => ({
          id: member.id,
          name: member.name,
          kind: member.kind,
          status: member.status,
        })),
        experiments: (plan?.experiments ?? []).map((experiment) => ({
          id: experiment.id,
          title: experiment.title,
          purpose: experiment.purpose,
          ...(experiment.dependsOn === undefined ? {} : { dependsOn: experiment.dependsOn }),
        })),
        finishedExperimentIds: [
          ...new Set(
            metrics
              .map((metric) => metric.experimentId)
              .filter((id): id is string => typeof id === "string" && id !== ""),
          ),
        ],
        updatedAt: Date.parse(run.updatedAt) || Date.now(),
      });
      known.add(run.teamId);
      derived.push(board);
      if (derived.length >= 3) break;
    }
    return [...derived, ...persisted];
  };

  const requireBoard = (teamId: string): TeamBoardState => {
    const board = store.readTeamBoard(teamId);
    if (!board) throw new RuntimeError("NOT_FOUND", `团队不存在：${teamId}`);
    return board;
  };

  /** 读-改-写：变更即时落库，返回变更后的看板。 */
  const mutateBoard = <T>(teamId: string, mutate: (board: TeamBoardState) => T): { board: TeamBoardState; result: T } => {
    const board = requireBoard(teamId);
    const result = mutate(board);
    board.updatedAt = Date.now();
    store.upsertTeamBoard(board);
    return { board, result };
  };

  const requireMember = (board: TeamBoardState, name: string): BoardMember => {
    const member = board.members.find((item) => item.name === name);
    if (!member) throw new RuntimeError("NOT_FOUND", `成员不存在：${name}`);
    return member;
  };

  /** 读取一个角色当前执行代际，用于邮箱投递过滤。 */
  const generationOf = (board: TeamBoardState, name: string): { taskId?: string; attemptId?: string } => {
    const task = board.tasks.find(
      (item) => item.assignee === name && (item.status === "claimed" || item.status === "in_progress"),
    );
    if (!task || task.attemptId === undefined) return {};
    return { taskId: task.id, attemptId: task.attemptId };
  };

  const provider: Record<string, (...params: unknown[]) => unknown> = {
    /** 全部团队快照。 */
    snapshot: (...params: unknown[]) => {
      const value = (params[0] ?? {}) as { teamId?: unknown; captainSessionId?: unknown; workspace?: unknown };
      const workspace = typeof value.workspace === "string" ? value.workspace : "";
      const boards = collectBoards();
      const target = typeof value.teamId === "string"
        ? boards.filter((board) => board.teamId === value.teamId)
        : typeof value.captainSessionId === "string"
          ? boards.filter((board) => board.captainSessionId === value.captainSessionId)
          : boards;
      const messages = store.readTeamMessages();
      return { teams: target.map((board) => buildTeamSnapshot(board, messages, { workspace })) };
    },

    /** 建队：队长会话 + 可选成员与任务。 */
    create: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.create");
      const captainSessionId = requireString(params[0], "captainSessionId", "agent.teams.create");
      const value = (params[0] ?? {}) as { name?: unknown; description?: unknown; members?: unknown; tasks?: unknown };
      const now = Date.now();
      const teamName = typeof value.name === "string" && value.name.trim() !== "" ? value.name.trim() : teamId;
      const board: TeamBoardState = {
        teamId,
        name: teamName,
        captainSessionId,
        phase: "staged",
        taskSeq: 0,
        tasks: [],
        members: [],
        createdAt: now,
        updatedAt: now,
        ...(typeof value.description === "string" ? { description: value.description } : {}),
      };
      if (Array.isArray(value.members)) {
        for (const raw of value.members) {
          const member = raw as { id?: unknown; name?: unknown; role?: unknown; provider?: unknown; model?: unknown; reasoningEffort?: unknown };
          if (typeof member.name !== "string" || member.name.trim() === "") continue;
          board.members.push({
            id: typeof member.id === "string" && member.id !== "" ? member.id : member.name.trim(),
            name: member.name.trim(),
            status: "idle",
            joinedAt: now,
            ...(typeof member.role === "string" ? { role: member.role } : {}),
            ...(typeof member.provider === "string" ? { provider: member.provider } : {}),
            ...(typeof member.model === "string" ? { model: member.model } : {}),
            ...(typeof member.reasoningEffort === "string" ? { reasoningEffort: member.reasoningEffort } : {}),
          });
        }
      }
      if (Array.isArray(value.tasks)) {
        for (const raw of value.tasks) {
          const task = raw as { subject?: unknown; dependencies?: unknown; kind?: unknown; objective?: unknown; acceptance?: unknown };
          if (typeof task.subject !== "string" || task.subject.trim() === "") continue;
          addTask(
            board,
            {
              subject: task.subject,
              ...(Array.isArray(task.dependencies) ? { dependencies: task.dependencies.filter((item): item is string => typeof item === "string") } : {}),
              ...(typeof task.kind === "string" ? { kind: task.kind as BoardTaskKind } : {}),
              ...(typeof task.objective === "string" ? { objective: task.objective } : {}),
              ...(Array.isArray(task.acceptance) ? { acceptance: task.acceptance.filter((item): item is string => typeof item === "string") } : {}),
            },
            now,
          );
        }
      }
      store.upsertTeamBoard(board);
      return { board };
    },

    /** 批准计划：staged → running。 */
    approve: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.approve");
      const { board } = mutateBoard(teamId, (current) => {
        current.phase = "running";
        current.approvedAt = Date.now();
      });
      return { board };
    },

    /** 添加成员。 */
    memberAdd: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.memberAdd");
      const name = requireString(params[0], "name", "agent.teams.memberAdd");
      const value = (params[0] ?? {}) as { id?: unknown; role?: unknown; provider?: unknown; model?: unknown; reasoningEffort?: unknown };
      const { board } = mutateBoard(teamId, (current) => {
        if (current.members.some((member) => member.name === name)) {
          throw new RuntimeError("INVALID_INPUT", `成员已存在：${name}`);
        }
        const member: BoardMember = {
          id: typeof value.id === "string" && value.id !== "" ? value.id : name,
          name,
          status: "idle",
          joinedAt: Date.now(),
          ...(typeof value.role === "string" ? { role: value.role } : {}),
          ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
          ...(typeof value.model === "string" ? { model: value.model } : {}),
          ...(typeof value.reasoningEffort === "string" ? { reasoningEffort: value.reasoningEffort } : {}),
        };
        current.members.push(member);
      });
      return { board };
    },

    /** 建任务：按种类做契约校验。 */
    taskAdd: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskAdd");
      const subject = requireString(params[0], "subject", "agent.teams.taskAdd");
      const dependencies = optionalStrings(params[0], "dependencies");
      const acceptance = optionalStrings(params[0], "acceptance");
      const verify = optionalStrings(params[0], "verify");
      const coverageOf = optionalStrings(params[0], "coverageOf");
      const value = (params[0] ?? {}) as { description?: unknown; kind?: unknown; objective?: unknown; sourceTaskId?: unknown; round?: unknown };
      const { board, result } = mutateBoard(teamId, (current) => {
        const kind = (typeof value.kind === "string" ? value.kind : "work") as BoardTaskKind;
        const contract = validateTaskContract({
          kind,
          objective: typeof value.objective === "string" ? value.objective : undefined,
          acceptance,
          verify,
          sourceTaskId: typeof value.sourceTaskId === "string" ? value.sourceTaskId : undefined,
        });
        if (!contract.ok) {
          throw new RuntimeError("INVALID_INPUT", `${kind} 任务缺少契约字段：${contract.missing.join("、")}`);
        }
        return addTask(current, {
          subject,
          kind,
          ...(typeof value.description === "string" ? { description: value.description } : {}),
          ...(dependencies === undefined ? {} : { dependencies }),
          ...(typeof value.objective === "string" ? { objective: value.objective } : {}),
          ...(acceptance === undefined ? {} : { acceptance }),
          ...(verify === undefined ? {} : { verify }),
          ...(coverageOf === undefined ? {} : { coverageOf }),
          ...(typeof value.sourceTaskId === "string" ? { sourceTaskId: value.sourceTaskId } : {}),
          ...(typeof value.round === "number" ? { round: value.round } : {}),
        });
      });
      return { board, task: result };
    },

    /** 领取任务：返回代际凭据与依赖产物注入。 */
    taskClaim: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskClaim");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskClaim");
      const memberName = requireString(params[0], "member", "agent.teams.taskClaim");
      const { board, result } = mutateBoard(teamId, (current) => {
        const member = requireMember(current, memberName);
        return claimTask(current, taskId, member);
      });
      return {
        board,
        task: result.task,
        attemptId: result.attemptId,
        dependencyOutputs: dependencyOutputs(taskId, board.tasks),
      };
    },

    /** 调度器接口：该成员下一个就绪任务。 */
    nextTask: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.nextTask");
      const value = (params[0] ?? {}) as { member?: unknown };
      const board = requireBoard(teamId);
      const member = typeof value.member === "string" ? value.member : undefined;
      return { task: member === undefined ? nextReadyTask(board) : nextReadyTask(board, member) };
    },

    /** 开工：claimed → in_progress。 */
    taskStart: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskStart");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskStart");
      const attemptId = requireString(params[0], "attemptId", "agent.teams.taskStart");
      const { board, result } = mutateBoard(teamId, (current) => startTask(current, taskId, attemptId));
      return { board, task: result };
    },

    /** 完成：先过门禁再结算，并给出循环下一步。 */
    taskComplete: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskComplete");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskComplete");
      const attemptId = requireString(params[0], "attemptId", "agent.teams.taskComplete");
      const value = (params[0] ?? {}) as Record<string, unknown>;
      const policyOverride = (value.policy ?? undefined) as Partial<ReviewPolicy> | undefined;
      const { board, result } = mutateBoard(teamId, (current) => {
        const task = current.tasks.find((item) => item.id === taskId);
        if (!task) throw new RuntimeError("NOT_FOUND", `任务不存在：${taskId}`);
        if (task.attemptId !== attemptId) {
          const stale = settleTask(current, taskId, attemptId, { status: "completed" });
          return { stale: true, task: stale.task, next: null as ReturnType<typeof planFollowUp> | null };
        }
        const update = {
          ...(typeof value.verdict === "string" ? { verdict: value.verdict as "pass" | "needs_revision" | "reject" } : {}),
          ...(Array.isArray(value.acceptanceResults) ? { acceptanceResults: value.acceptanceResults as never } : {}),
          ...(Array.isArray(value.commandsRun) ? { commandsRun: value.commandsRun as never } : {}),
          ...(Array.isArray(value.findings) ? { findings: value.findings as never } : {}),
          ...(Array.isArray(value.changedPaths) ? { changedPaths: value.changedPaths.filter((item): item is string => typeof item === "string") } : {}),
          ...(typeof value.output === "string" ? { output: value.output } : {}),
        };
        const gate = evaluateCompletion(task, update);
        if (!gate.ok) return { stale: false, task, next: null, rejected: gate.reason ?? "未通过门禁" };
        const settled = settleTask(current, taskId, attemptId, {
          status: "completed",
          ...update,
        });
        const next = planFollowUp(settled.task, policyOverride === undefined ? DEFAULT_REVIEW_POLICY : { ...DEFAULT_REVIEW_POLICY, ...policyOverride });
        if (next.action === "escalate") current.escalated = true;
        return { stale: settled.stale, task: settled.task, next };
      });
      if ("rejected" in result && result.rejected) {
        throw new RuntimeError("INVALID_INPUT", `任务 ${taskId} 未通过门禁：${result.rejected}`);
      }
      return { board, task: result.task, stale: result.stale, next: result.next };
    },

    /** 失败：同样按代际结算，返回下一次循环建议。 */
    taskFail: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskFail");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskFail");
      const attemptId = requireString(params[0], "attemptId", "agent.teams.taskFail");
      const value = (params[0] ?? {}) as { output?: unknown };
      const { board, result } = mutateBoard(teamId, (current) =>
        settleTask(current, taskId, attemptId, {
          status: "failed",
          ...(typeof value.output === "string" ? { output: value.output } : {}),
        }),
      );
      return { board, task: result.task, stale: result.stale };
    },

    /** 改派：撤销旧代际，交给新成员。 */
    taskReassign: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskReassign");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskReassign");
      const memberName = requireString(params[0], "member", "agent.teams.taskReassign");
      const { board, result } = mutateBoard(teamId, (current) => reassignTask(current, taskId, requireMember(current, memberName)));
      return { board, ...result };
    },

    /** 改派落定：清理交接标记，任务重新可领取。 */
    taskHandoffSettle: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.taskHandoffSettle");
      const taskId = requireString(params[0], "taskId", "agent.teams.taskHandoffSettle");
      const { board, result } = mutateBoard(teamId, (current) => settleHandoff(current, taskId));
      return { board, task: result };
    },

    /** 发送消息：可绑定任务与代际。 */
    messageSend: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.messageSend");
      const from = requireString(params[0], "from", "agent.teams.messageSend");
      const to = requireString(params[0], "to", "agent.teams.messageSend");
      const content = requireString(params[0], "content", "agent.teams.messageSend");
      const value = (params[0] ?? {}) as { taskId?: unknown; attemptId?: unknown };
      const board = requireBoard(teamId);
      if (to !== "captain" && !board.members.some((member) => member.name === to)) {
        throw new RuntimeError("NOT_FOUND", `收件人不存在：${to}`);
      }
      const message = createMessage({
        teamId,
        from,
        to,
        content,
        ...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
        ...(typeof value.attemptId === "string" ? { attemptId: value.attemptId } : {}),
      });
      store.appendTeamMessage(message);
      return { message };
    },

    /** 取待投递消息并打上租约，供调度器注入到下一轮执行。 */
    messagePending: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.messagePending");
      const recipient = requireString(params[0], "recipient", "agent.teams.messagePending");
      const board = requireBoard(teamId);
      const generation = generationOf(board, recipient);
      const messages = store.readTeamMessages({ teamId });
      const pending = pendingDeliveries(messages, recipient, generation);
      const claimed: BoardMessage[] = [];
      for (const message of pending) {
        const updated = store.patchTeamMessage(message.id, (current) => markClaimed(current));
        if (updated) claimed.push(updated);
      }
      return { recipient, generation, messages: claimed };
    },

    /** 标记已投递。 */
    messageDelivered: (...params: unknown[]) => {
      const id = requireString(params[0], "messageId", "agent.teams.messageDelivered");
      const updated = store.patchTeamMessage(id, (message) => markDelivered(message));
      if (!updated) throw new RuntimeError("NOT_FOUND", `消息不存在：${id}`);
      return { message: updated };
    },

    /** 标记已读。 */
    messageRead: (...params: unknown[]) => {
      const id = requireString(params[0], "messageId", "agent.teams.messageRead");
      const updated = store.patchTeamMessage(id, (message) => markRead(message));
      if (!updated) throw new RuntimeError("NOT_FOUND", `消息不存在：${id}`);
      return { message: updated };
    },

    /** 作废一条消息：保留审计，不再唤醒。 */
    messageDiscard: (...params: unknown[]) => {
      const id = requireString(params[0], "messageId", "agent.teams.messageDiscard");
      const updated = store.patchTeamMessage(id, (message) => discard(message));
      if (!updated) throw new RuntimeError("NOT_FOUND", `消息不存在：${id}`);
      return { message: updated };
    },

    /** 暂停团队：在办任务退回待领取，成员保持可用。 */
    halt: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.halt");
      const { board } = mutateBoard(teamId, (current) => haltBoard(current));
      return { board };
    },

    /** 恢复团队。 */
    resume: (...params: unknown[]) => {
      const teamId = requireString(params[0], "teamId", "agent.teams.resume");
      const { board } = mutateBoard(teamId, (current) => resumeBoard(current));
      return { board };
    },
  };

  return {
    name: "agent-teams",
    def: {
      service: "agent.teams",
      methods: [
        "snapshot",
        "create",
        "approve",
        "memberAdd",
        "taskAdd",
        "taskClaim",
        "nextTask",
        "taskStart",
        "taskComplete",
        "taskFail",
        "taskReassign",
        "taskHandoffSettle",
        "messageSend",
        "messagePending",
        "messageDelivered",
        "messageRead",
        "messageDiscard",
        "halt",
        "resume",
      ],
      description: "Agent Teams：团队看板、任务图与代际、成员邮箱、质检门禁与活动快照",
      dock: [
        {
          id: "session-plan",
          title: "完整计划",
          description: "计划全文：目标、实验步与动作、资源与验收",
          kind: "plan-full",
          source: "agent.session.get",
          params: { sessionId: "$session" },
          order: 6,
        },
        {
          id: "workflow-run",
          title: "工作流运行",
          description: "阶段进度、任务与真实计量",
          kind: "workflow-run",
          source: "swarm.run.summary",
          params: { sessionId: "$session" },
          order: 5,
        },
        {
          id: "agent-teams",
          title: "Agent Teams",
          description: "成员树、任务依赖图与队长收件箱",
          kind: "agent-teams",
          source: "agent.teams.snapshot",
          order: 15,
          defaultOpen: true,
        },
      ],
    },
    panel: {
      title: "Agent Teams",
      description: "成员树与任务依赖图",
      kind: "agent-teams",
      source: "agent.teams.snapshot",
    },
    provider,
  };
}
