/** M3 Task 6 SubTask 6.1：团队装配。
 *
 * - `buildTasks` 为 3 角色各建 1 任务（explorer/worker/validator）。
 * - `createTeam` 建队并落库（读旧数组追加后原子写回）。
 * - `converge` 把团队收敛到终态（approved→converged / invalidated→failed）。
 */

import { nowIso, shortId } from "../shared/ids.ts";
import type { Role, Task, Team } from "./types.ts";
import type { SwarmStore } from "./store.ts";
import { normalizeHumanIntent } from "./intent-fit.ts";

/** 三角色任务标题（与目标无关的固定岗位描述） */
const ROLE_TEMPLATES: Array<{ role: Role; title: string }> = [
  { role: "explorer", title: "探索研究方向；检索知识图谱提炼候选假设" },
  { role: "worker", title: "设计并执行合成微型实验，产出指标与门禁证据" },
  { role: "validator", title: "门禁审计：SCORE 评分与质量门判定" },
];

/** 为团队创建 3 个角色任务；status 均 idle，validationRounds 0。 */
export function buildTasks(teamId: string, goal: string, now?: string): Task[] {
  const ts = now ?? nowIso();
  return ROLE_TEMPLATES.map((t) => ({
    id: shortId("task"),
    teamId,
    role: t.role,
    title: t.title,
    status: "idle" as const,
    validationRounds: 0,
    createdAt: ts,
    updatedAt: ts,
  }));
}

/** 创建团队 + 3 角色任务，并原子落库（追加到旧数组）。 */
export function createTeam(
  store: SwarmStore,
  goal: string,
  opts?: { projectId?: string; intent?: unknown },
): { team: Team; tasks: Task[] } {
  const normalizedGoal = goal.trim();
  if (!normalizedGoal) throw new Error("goal 必须是非空字符串");
  if (normalizedGoal.length > 20_000) throw new Error("goal 长度不能超过 20000 个字符");
  const teamId = shortId("team");
  const ts = nowIso();
  const tasks = buildTasks(teamId, normalizedGoal, ts);

  const roles: Record<Role, string> = {
    explorer: tasks[0].id,
    worker: tasks[1].id,
    validator: tasks[2].id,
  };
  const team: Team = {
    id: teamId,
    goal: normalizedGoal,
    intent: normalizeHumanIntent(normalizedGoal, opts?.intent),
    projectId: opts?.projectId,
    status: "created",
    roles,
    createdAt: ts,
    updatedAt: ts,
  };

  store.appendTeamAndTasks(team, tasks);
  store.appendEvent({
    type: "swarm:team_created",
    data: { teamId, goal: normalizedGoal, intent: team.intent },
    ts,
  });
  return { team, tasks };
}

/** 团队收敛：approved→converged，其余(invalidated)→failed。 */
export function converge(team: Team, verdict: "approved" | "invalidated", now?: string): Team {
  return {
    ...team,
    status: verdict === "approved" ? "converged" : "failed",
    updatedAt: now ?? nowIso(),
  };
}
