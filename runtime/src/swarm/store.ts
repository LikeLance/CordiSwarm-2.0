import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  existsSync,
  realpathSync,
  unlinkSync,
  appendFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { aggregateMetrics } from "./synthetic-experiment.ts";
import { writeJsonAtomic } from "../shared/json-store.ts";
import { shortId } from "../shared/ids.ts";
import { RuntimeError } from "./types.ts";
import { emptyUsage, mergeUsage, type RunUsage } from "./run-metrics.ts";
import type { TokenUsage } from "../providers/types.ts";
import type { BoardMessage } from "./team-mailbox.ts";
import type { TeamBoardState } from "./team-board.ts";
import type {
  Approval,
  ArchiveFileCheck,
  ArchiveIntegrity,
  Attempt,
  Digest,
  Experience,
  ExperimentArtifact,
  ExperimentInput,
  ExperimentMetrics,
  GateResult,
  KnowledgeEntry,
  MetricEvidence,
  Outcome,
  PredictionRow,
  ProcessJob,
  ProcessJobStatus,
  RequestReceipt,
  ResearchArtifact,
  ResearchPlan,
  ResearchRun,
  ResearchRunStatus,
  RunEvent,
  Session,
  SessionLogEvent,
  SessionLogHeader,
  SessionLogMessage,
  SessionLogRecord,
  SessionLogTitle,
  SessionMessage,
  SessionMode,
  SessionStats,
  SessionSummary,
  SourceReference,
  SwarmArchive,
  Task,
  Team,
} from "./types.ts";
import type { ClusterMember, ClusterMessage, TeamTask, TeamTaskAttempt } from "./team-cluster.ts";

/** 文件内容摘要：产物登记与恢复核对共用。 */
export function hashFileSync(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 去掉存储层的记录判别字段，返回领域对象。 */
function stripRecordField<T extends object>(item: T): T {
  const copy = { ...item } as T & { record?: string };
  delete copy.record;
  return copy as T;
}

/** 单行摘要：折叠空白并截断。 */
function previewLine(content: string, max = 120): string {
  const text = content.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 会话日志文件名、格式版本与列表摘要读取窗口。 */
const SESSION_LOG_FILE = "session.jsonl";
const SESSION_LOG_VERSION = 1;
const SESSION_HEAD_LINES = 20;
const SESSION_TAIL_LINES = 200;

/**
 * M3 Task 1 的持久化存储层。
 *
 * - JSONL 追加记录：事件(event)与最终结果(outcome)，逐行 JSON，读时容错跳过坏行。
 * - JSON 状态原子写：teams/tasks/attempts 采用 写 .tmp 再 rename 的方式避免半写。
 * - 额外资源：digest.json 摘要、lessons.md 逐行教训、experiments/<id> 实验目录。
 * - 目录层惰性创建（mkdirSync recursive）。
 * - 文件不存在时各 read 返回空默认值。
 */
export class SwarmStore {
  readonly dir: string;

  /** 本实例已持有的锁名；复合提交在锁内嵌套调用时不重复加锁。 */
  private readonly heldLocks = new Set<string>();

  constructor(dir: string) {
    this.dir = dir;
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true });
  }

  private filePath(name: string): string {
    return path.join(this.dir, name);
  }

  /** JSONL 追加一条事件记录 */
  appendEvent(event: { type: string; data?: unknown; ts?: string }): void {
    this.appendLine(this.filePath("events.jsonl"), {
      type: event.type,
      data: event.data ?? null,
      ts: event.ts ?? new Date().toISOString(),
    });
  }

  /** JSONL 追加一条最终结果 */
  appendOutcome(outcome: Outcome): void {
    this.appendLine(this.filePath("outcomes.jsonl"), outcome);
  }

  /** 读取事件（保留文件中原始顺序），limit 限制返回条数 */
  readEvents(limit = 50): Array<Record<string, unknown>> {
    const lines = this.readLines(this.filePath("events.jsonl"), limit);
    return lines
      .map((l) => this.parseJson(l))
      .filter((l): l is Record<string, unknown> => l !== null);
  }

  /** 读取全部最终结果 */
  readOutcomes(): Outcome[] {
    const lines = this.readLines(this.filePath("outcomes.jsonl"));
    return lines
      .map((l) => this.parseLine<Outcome>(l))
      .filter((l): l is Outcome => l !== null);
  }

  /** JSONL 追加一条跨任务经验 */
  appendExperience(experience: Experience): void {
    this.appendLine(this.filePath("experiences.jsonl"), experience);
  }

  /** 读取全部跨任务经验，limit 限制返回条数 */
  readExperiences(limit?: number): Experience[] {
    const lines = this.readLines(this.filePath("experiences.jsonl"), limit);
    return lines
      .map((l) => this.parseLine<Experience>(l))
      .filter((l): l is Experience => l !== null);
  }

  /** 累加会话用量：同一会话按字段求和后原子写回。 */
  addSessionStats(
    sessionId: string,
    delta: Partial<Pick<SessionStats, "turns" | "steps" | "promptTokens" | "completionTokens" | "cachedTokens" | "llmMs">>,
  ): SessionStats {
    return this.withStateLock(() => {
      const all = this.readJsonArray<SessionStats>(this.filePath("session-stats.json"));
      const index = all.findIndex((item) => item.sessionId === sessionId);
      const base: SessionStats =
        index >= 0
          ? all[index]
          : {
              sessionId,
              turns: 0,
              steps: 0,
              promptTokens: 0,
              completionTokens: 0,
              cachedTokens: 0,
              llmMs: 0,
              updatedAt: new Date().toISOString(),
            };
      const next: SessionStats = {
        ...base,
        turns: base.turns + (delta.turns ?? 0),
        steps: base.steps + (delta.steps ?? 0),
        promptTokens: base.promptTokens + (delta.promptTokens ?? 0),
        completionTokens: base.completionTokens + (delta.completionTokens ?? 0),
        cachedTokens: base.cachedTokens + (delta.cachedTokens ?? 0),
        llmMs: base.llmMs + (delta.llmMs ?? 0),
        updatedAt: new Date().toISOString(),
      };
      if (index >= 0) all[index] = next;
      else all.push(next);
      this.writeJsonAtomic(this.filePath("session-stats.json"), all);
      return next;
    });
  }

  /** 读取会话用量累计；没有记录时返回 null。 */
  readSessionStats(sessionId: string): SessionStats | null {
    return this.readJsonArray<SessionStats>(this.filePath("session-stats.json")).find((item) => item.sessionId === sessionId) ?? null;
  }

  /** 原子写入团队集群成员 */
  saveMembers(members: ClusterMember[]): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("team-members.json"), members));
  }

  /** 在状态锁内更新一个集群成员（成员状态与版本向量随写入刷新）。 */
  upsertMember(member: ClusterMember): void {
    this.withStateLock(() => {
      const members = this.readMembers();
      const index = members.findIndex((item) => item.id === member.id);
      if (index < 0) members.push(member);
      else members[index] = member;
      this.writeJsonAtomic(this.filePath("team-members.json"), members);
    });
  }

  /** 读取集群成员；teamId 缺省读取全部。 */
  readMembers(teamId?: string): ClusterMember[] {
    const members = this.readJsonArray<ClusterMember>(this.filePath("team-members.json"));
    return teamId ? members.filter((member) => member.teamId === teamId) : members;
  }

  /** JSONL 追加一条集群消息（成员间通信协议记录） */
  appendClusterMessage(message: ClusterMessage): void {
    this.appendLine(this.filePath("cluster-messages.jsonl"), message);
  }

  /** 读取集群消息；teamId 缺省读取全部，limit 取尾部 N 条。 */
  readClusterMessages(teamId?: string, limit?: number): ClusterMessage[] {
    const lines = this.readLines(this.filePath("cluster-messages.jsonl"));
    const messages = lines
      .map((l) => this.parseLine<ClusterMessage>(l))
      .filter((l): l is ClusterMessage => l !== null);
    const scoped = teamId ? messages.filter((message) => message.teamId === teamId) : messages;
    return typeof limit === "number" ? scoped.slice(-limit) : scoped;
  }

  /** 原子写入团队任务 */
  saveTeamTasks(tasks: TeamTask[]): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("team-tasks.json"), tasks));
  }

  /** 在状态锁内更新一条团队任务 */
  upsertTeamTask(task: TeamTask): void {
    this.withStateLock(() => {
      const tasks = this.readTeamTasks();
      const index = tasks.findIndex((item) => item.id === task.id);
      if (index < 0) tasks.push(task);
      else tasks[index] = task;
      this.writeJsonAtomic(this.filePath("team-tasks.json"), tasks);
    });
  }

  /** 读取团队任务；teamId 缺省读取全部。 */
  readTeamTasks(teamId?: string): TeamTask[] {
    const tasks = this.readJsonArray<TeamTask>(this.filePath("team-tasks.json"));
    return teamId ? tasks.filter((task) => task.teamId === teamId) : tasks;
  }

  /** JSONL 追加一条任务尝试记录（开始与收口各写一条，同 id 后写覆盖前写）。 */
  appendTeamTaskAttempt(attempt: TeamTaskAttempt): void {
    this.withStateLock(() => this.appendLine(this.filePath("team-task-attempts.jsonl"), attempt));
  }

  /** 读取任务尝试记录：按 id 取最后写入的版本，按创建时间升序。 */
  readTeamTaskAttempts(teamId?: string, taskId?: string): TeamTaskAttempt[] {
    const lines = this.readLines(this.filePath("team-task-attempts.jsonl"));
    const byId = new Map<string, TeamTaskAttempt>();
    for (const line of lines) {
      const record = this.parseLine<TeamTaskAttempt>(line);
      if (record) byId.set(record.id, record);
    }
    return [...byId.values()]
      .filter((record) => (teamId ? record.teamId === teamId : true) && (taskId ? record.taskId === taskId : true))
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  }

  /** 原子写入团队状态 */
  saveTeams(teams: Team[]): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("teams.json"), teams));
  }

  /** 在同一状态锁内追加团队与其任务，避免并发建队丢更新。 */
  appendTeamAndTasks(team: Team, tasks: Task[]): void {
    this.withStateLock(() => {
      this.writeJsonAtomic(this.filePath("teams.json"), [...this.readTeams(), team]);
      this.writeJsonAtomic(this.filePath("tasks.json"), [...this.readTasks(), ...tasks]);
    });
  }

  /** 在状态锁内更新一个团队。 */
  upsertTeam(team: Team): void {
    this.withStateLock(() => {
      const teams = this.readTeams();
      const index = teams.findIndex((item) => item.id === team.id);
      if (index < 0) teams.push(team);
      else teams[index] = team;
      this.writeJsonAtomic(this.filePath("teams.json"), teams);
    });
  }

  /** 在状态锁内更新一个团队的人类意图合同版本。 */
  upsertTeamIntent(teamId: string, intent: Team["intent"]): void {
    this.withStateLock(() => {
      const teams = this.readTeams();
      const index = teams.findIndex((item) => item.id === teamId);
      if (index < 0) throw new RuntimeError("NOT_FOUND", `团队不存在：${teamId}`);
      teams[index] = { ...teams[index], intent, updatedAt: new Date().toISOString() };
      this.writeJsonAtomic(this.filePath("teams.json"), teams);
    });
  }

  /** 读取团队状态，文件不存在返回空数组 */
  readTeams(): Team[] {
    return this.readJsonArray<Team>(this.filePath("teams.json"));
  }

  /** 原子写入任务状态 */
  saveTasks(tasks: Task[]): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("tasks.json"), tasks));
  }

  /** 在状态锁内更新一个任务。 */
  upsertTask(task: Task): void {
    this.withStateLock(() => {
      const tasks = this.readTasks();
      const index = tasks.findIndex((item) => item.id === task.id);
      if (index < 0) tasks.push(task);
      else tasks[index] = task;
      this.writeJsonAtomic(this.filePath("tasks.json"), tasks);
    });
  }

  /** 读取任务状态，文件不存在返回空数组 */
  readTasks(): Task[] {
    return this.readJsonArray<Task>(this.filePath("tasks.json"));
  }

  /** 原子写入行动状态 */
  saveAttempts(attempts: Attempt[]): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("attempts.json"), attempts));
  }

  /** 在状态锁内追加一条行动记录。 */
  appendAttempt(attempt: Attempt): void {
    this.withStateLock(() => {
      this.writeJsonAtomic(this.filePath("attempts.json"), [...this.readAttempts(), attempt]);
    });
  }

  /** 读取行动状态，文件不存在返回空数组 */
  readAttempts(): Attempt[] {
    return this.readJsonArray<Attempt>(this.filePath("attempts.json"));
  }

  /** 写入摘要 */
  writeDigest(d: Digest): void {
    this.withStateLock(() => this.writeJsonAtomic(this.filePath("digest.json"), d));
  }

  /** 读取摘要，文件不存在返回 null */
  readDigest(): Digest | null {
    const p = this.filePath("digest.json");
    if (!existsSync(p)) return null;
    return this.parseJson(readFileSync(p, "utf8")) as Digest | null;
  }

  /** 追加一条教训到 lessons.md */
  appendLesson(line: string): void {
    this.appendLineText(this.filePath("lessons.md"), line);
  }

  /** 读取 lessons.md 的每一行（跳过空行） */
  readLessons(): string[] {
    const p = this.filePath("lessons.md");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  }

  /** 实验目录：dir/experiments/<id> */
  experimentDir(id: string): string {
    return path.join(this.dir, "experiments", id);
  }

  // ---- 会话、科研运行与通用证据（data-model.md） ----

  /** 会话索引文件：dir/sessions.json，可由会话日志重建 */
  private sessionsFile(): string {
    return this.filePath("sessions.json");
  }

  /** 会话根目录：dir/sessions，按工作区分组 */
  private sessionsRoot(): string {
    return this.filePath("sessions");
  }

  /** 工作区目录段：把工作区路径规范化为可读目录名（无工作区时为 _default） */
  private workspaceSegment(workspacePath?: string | null): string {
    const raw = (workspacePath ?? "").trim();
    if (!raw) return "_default";
    const slug = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return slug ? `--${slug}--` : "_default";
  }

  /** 会话目录：dir/sessions/<工作区>/<sessionId> */
  sessionDir(sessionId: string, workspacePath?: string | null): string {
    return path.join(this.sessionsRoot(), this.workspaceSegment(workspacePath), this.safeSegment(sessionId));
  }

  /** 会话日志：dir/sessions/<工作区>/<sessionId>/session.jsonl，仅追加 */
  sessionLogPath(sessionId: string, workspacePath?: string | null): string {
    return path.join(this.sessionDir(sessionId, workspacePath), SESSION_LOG_FILE);
  }

  /** 旧版会话消息文件：dir/messages/<sessionId>.jsonl */
  private legacyMessagesFile(sessionId: string): string {
    return this.filePath(path.join("messages", `${this.safeSegment(sessionId)}.jsonl`));
  }

  /** 旧版会话事件文件：dir/events/<sessionId>.jsonl */
  private legacyEventsFile(sessionId: string): string {
    return this.filePath(path.join("events", `${this.safeSegment(sessionId)}.jsonl`));
  }

  /** 作业日志文件：dir/jobs/<jobId>.log */
  jobLogPath(jobId: string): string {
    return this.filePath(path.join("jobs", `${this.safeSegment(jobId)}.log`));
  }

  /** 创建持久化空会话。 */
  createSession(input: {
    id: string;
    title: string;
    mode: SessionMode;
    workspacePath?: string;
    now?: string;
  }): Session {
    const now = input.now ?? new Date().toISOString();
    const session: Session = {
      id: input.id,
      mode: input.mode,
      title: input.title,
      createdAt: now,
      updatedAt: now,
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    };
    this.withStateLock(() => {
      this.writeJsonAtomic(this.sessionsFile(), [...this.readSessionIndex(), session]);
    });
    return session;
  }

  /** 读取会话索引文件，不触发日志重建。 */
  private readSessionIndex(): Session[] {
    return this.readJsonArray<Session>(this.sessionsFile());
  }

  /** 读取全部会话；索引缺失时由会话日志重建。 */
  readSessions(): Session[] {
    const indexed = this.readSessionIndex();
    if (indexed.length > 0) return indexed;
    return this.listSessionLogs().map((summary) => ({
      id: summary.id,
      mode: summary.mode,
      title: summary.title,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      ...(summary.teamId ? { teamId: summary.teamId } : {}),
      ...(summary.workspaceId ? { workspaceId: summary.workspaceId } : {}),
      ...(summary.workspacePath ? { workspacePath: summary.workspacePath } : {}),
    }));
  }

  /** 读取单个会话；不存在返回 null。 */
  readSession(id: string): Session | null {
    return this.readSessions().find((session) => session.id === id) ?? null;
  }

  /** 在状态锁内新增或替换一个会话。 */
  upsertSession(session: Session): void {
    this.withStateLock(() => {
      const sessions = this.readSessions();
      const index = sessions.findIndex((item) => item.id === session.id);
      if (index < 0) sessions.push(session);
      else sessions[index] = session;
      this.writeJsonAtomic(this.sessionsFile(), sessions);
    });
  }

  /** 只删除会话索引与消息记录，保留工作目录、实验文件和其他会话。 */
  deleteSession(id: string): void {
    this.withStateLock(() => {
      const sessions = this.readSessions();
      if (!sessions.some(item => item.id === id)) throw new RuntimeError("NOT_FOUND", "会话已不存在");
      const log = this.locateSessionLog(id);
      for (const file of [this.legacyMessagesFile(id), this.legacyEventsFile(id), log]) {
        if (file && existsSync(file)) unlinkSync(file);
      }
      const requests = this.filePath("requests.json");
      const receipts = this.readJsonArray<RequestReceipt>(requests);
      const kept = receipts.filter(item => !item.key.startsWith(id + ":"));
      if (kept.length !== receipts.length) this.writeJsonAtomic(requests, kept);
      this.writeJsonAtomic(this.sessionsFile(), sessions.filter(item => item.id !== id));
    });
  }

  /** 追加一条会话消息；sequence 在会话内单调递增，由存储层分配。 */
  appendMessage(message: Omit<SessionMessage, "sequence">): SessionMessage {
    return this.withStateLock(() => {
      const record: SessionMessage = { ...message, sequence: this.lastMessageSequence(message.sessionId) + 1 };
      const file = this.ensureSessionLog(message.sessionId);
      appendFileSync(file, JSON.stringify({ record: "message", ...record }) + "\n", "utf8");
      return record;
    });
  }

  /** 会话内用户消息总数（用于标题总结等节流触发）。 */
  countUserMessages(sessionId: string): number {
    return this.readSessionMessages(sessionId).filter((message) => message.kind === "user").length;
  }

  /** 会话内最后一条消息序号；无消息返回 0。 */
  lastMessageSequence(sessionId: string): number {
    return this.readSessionMessages(sessionId).reduce(
      (max, message) => Math.max(max, Number(message.sequence) || 0),
      0,
    );
  }

  /** 按游标升序分页读取会话消息，返回本次已扫描水位与是否还有更多。 */
  readMessages(
    sessionId: string,
    opts: { afterSequence?: number; beforeSequence?: number; tail?: boolean; limit?: number } = {},
  ): {
    messages: SessionMessage[];
    nextSequence: number;
    previousSequence?: number;
    hasMore: boolean;
  } {
    const limit = Math.max(1, Math.floor(opts.limit ?? 100));
    const all = this.readSessionMessages(sessionId);
    // tail / beforeSequence：取最新一页或某个序号之前的一页，previousSequence 是更早一页的游标
    if (opts.tail === true || opts.beforeSequence !== undefined) {
      const before = opts.tail === true ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(opts.beforeSequence ?? 0));
      const older = all.filter((message) => message.sequence < before);
      const messages = older.slice(-limit);
      const first = messages.length > 0 ? messages[0].sequence : null;
      return {
        messages,
        nextSequence: messages.length > 0 ? messages[messages.length - 1].sequence : 0,
        ...(first === null ? {} : { previousSequence: first }),
        hasMore: older.length > messages.length,
      };
    }
    const after = Math.max(0, Math.floor(opts.afterSequence ?? 0));
    const pending = all.filter((message) => message.sequence > after);
    const messages = pending.slice(0, limit);
    const lastScanned = messages.length > 0 ? messages[messages.length - 1].sequence : after;
    return { messages, nextSequence: lastScanned, hasMore: pending.length > messages.length };
  }

  /** 追加一次会话标题变更；标题以日志记录为准。 */
  appendSessionTitle(sessionId: string, title: string): void {
    this.withStateLock(() => {
      const file = this.ensureSessionLog(sessionId);
      const record: SessionLogTitle = { record: "title", sessionId, title, updatedAt: new Date().toISOString() };
      appendFileSync(file, JSON.stringify(record) + "\n", "utf8");
    });
  }

  /** 会话日志中的消息，按序号升序。 */
  private readSessionMessages(sessionId: string): SessionMessage[] {
    const file = this.locateSessionLog(sessionId);
    if (!file) return [];
    return this.readSessionLogRecords(file)
      .filter((record): record is SessionLogMessage => record.record === "message")
      .filter((message) => typeof message.sessionId === "string" && typeof message.sequence === "number")
      .sort((a, b) => a.sequence - b.sequence)
      .map((message) => stripRecordField(message));
  }

  /** 列出全部会话摘要，按更新时间倒序；索引中存在但未实体化的会话也会列出。 */
  listSessionLogs(): SessionSummary[] {
    const index = new Map(this.readSessionIndex().map((session) => [session.id, session]));
    // 旧版 messages/events 文件在列表时一次性迁移，历史会话同样带摘要
    const legacyDir = this.filePath("messages");
    if (existsSync(legacyDir)) {
      for (const entry of readdirSync(legacyDir)) {
        if (!entry.endsWith(".jsonl")) continue;
        const id = entry.slice(0, -".jsonl".length);
        this.migrateLegacySession(id, index.get(id) ?? null);
      }
    }
    const summaries: SessionSummary[] = [];
    const seen = new Set<string>();
    const root = this.sessionsRoot();
    if (existsSync(root)) {
      for (const workspace of readdirSync(root)) {
        const workspaceDir = path.join(root, workspace);
        let entries: string[];
        try {
          entries = readdirSync(workspaceDir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          const file = path.join(workspaceDir, entry, SESSION_LOG_FILE);
          if (!existsSync(file)) continue;
          const summary = this.readSessionSummary(file, index);
          if (!summary || seen.has(summary.id)) continue;
          seen.add(summary.id);
          summaries.push(summary);
        }
      }
    }
    for (const session of index.values()) {
      if (seen.has(session.id)) continue;
      summaries.push({
        id: session.id,
        title: session.title,
        mode: session.mode,
        ...(session.teamId ? { teamId: session.teamId } : {}),
        workspaceId: session.workspaceId ?? null,
        workspacePath: session.workspacePath ?? null,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        sizeBytes: 0,
        lastMessage: null,
      });
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 读取会话日志原文：文件路径与全部记录（消息、事件与标题变更按写入顺序）。 */
  readSessionLog(sessionId: string): { file: string | null; records: SessionLogRecord[] } {
    const file = this.locateSessionLog(sessionId);
    if (!file) return { file: null, records: [] };
    return { file, records: this.readSessionLogRecords(file) };
  }

  /** 解析会话日志文件的全部记录。 */
  private readSessionLogRecords(file: string): SessionLogRecord[] {
    return this.parseJsonlFile<SessionLogRecord>(file).filter(
      (record) => typeof (record as { record?: unknown }).record === "string",
    );
  }

  /** 定位会话日志；日志缺失而旧版文件存在时先迁移。 */
  private locateSessionLog(sessionId: string): string | null {
    const session = this.readSessionIndex().find((item) => item.id === sessionId) ?? null;
    const direct = this.sessionLogPath(sessionId, session?.workspacePath ?? null);
    if (existsSync(direct)) return direct;
    const root = this.sessionsRoot();
    if (existsSync(root)) {
      const segment = this.safeSegment(sessionId);
      for (const workspace of readdirSync(root)) {
        const candidate = path.join(root, workspace, segment, SESSION_LOG_FILE);
        if (existsSync(candidate)) return candidate;
      }
    }
    return this.migrateLegacySession(sessionId, session);
  }

  /** 确保会话日志存在：首次追加时发布头部行。 */
  private ensureSessionLog(sessionId: string): string {
    const located = this.locateSessionLog(sessionId);
    if (located) return located;
    const session = this.readSessionIndex().find((item) => item.id === sessionId) ?? null;
    const file = this.sessionLogPath(sessionId, session?.workspacePath ?? null);
    const header: SessionLogHeader = {
      record: "header",
      version: SESSION_LOG_VERSION,
      sessionId,
      title: session?.title ?? "新会话",
      mode: session?.mode ?? "general",
      ...(session?.workspaceId ? { workspaceId: session.workspaceId } : {}),
      ...(session?.workspacePath ? { workspacePath: session.workspacePath } : {}),
      createdAt: session?.createdAt ?? new Date().toISOString(),
    };
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(header) + "\n", "utf8");
    return file;
  }

  /** 迁移旧版 messages/events 文件到会话日志；旧文件保持原样，已存在的日志不再改写。 */
  private migrateLegacySession(sessionId: string, session: Session | null): string | null {
    const messageFile = this.legacyMessagesFile(sessionId);
    const eventFile = this.legacyEventsFile(sessionId);
    const hasMessages = existsSync(messageFile);
    const hasEvents = existsSync(eventFile);
    if (!hasMessages && !hasEvents) return null;
    const file = this.sessionLogPath(sessionId, session?.workspacePath ?? null);
    if (existsSync(file)) return file;
    const messages = hasMessages ? this.parseJsonlFile<SessionMessage>(messageFile) : [];
    const events = hasEvents ? this.parseJsonlFile<RunEvent>(eventFile) : [];
    const header: SessionLogHeader = {
      record: "header",
      version: SESSION_LOG_VERSION,
      sessionId,
      title: session?.title ?? "新会话",
      mode: session?.mode ?? "general",
      ...(session?.workspaceId ? { workspaceId: session.workspaceId } : {}),
      ...(session?.workspacePath ? { workspacePath: session.workspacePath } : {}),
      createdAt: session?.createdAt ?? messages[0]?.receivedAt ?? events[0]?.createdAt ?? new Date().toISOString(),
    };
    const lines = [
      JSON.stringify(header),
      ...messages.map((message) => JSON.stringify({ record: "message", ...message })),
      ...events.map((event) => JSON.stringify({ record: "event", ...event })),
    ];
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, lines.join("\n") + "\n", "utf8");
    return file;
  }

  /** 由日志头部、头部窗口与尾部窗口派生列表摘要，不加载全部记录。 */
  private readSessionSummary(file: string, index: Map<string, Session>): SessionSummary | null {
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    if (lines.length === 0) return null;
    const header = this.parseLine<SessionLogHeader>(lines[0]);
    if (!header || header.record !== "header") return null;
    const window = [...lines.slice(1, SESSION_HEAD_LINES), ...lines.slice(Math.max(1, lines.length - SESSION_TAIL_LINES))];
    let title = header.title;
    let lastMessage: SessionSummary["lastMessage"] = null;
    for (const line of window) {
      const record = this.parseLine<SessionLogRecord>(line);
      if (!record) continue;
      if (record.record === "title") title = record.title;
      else if (record.record === "message") {
        lastMessage = { kind: record.kind, preview: previewLine(record.content), at: record.receivedAt };
      }
    }
    const session = index.get(header.sessionId);
    return {
      id: header.sessionId,
      title,
      mode: session?.mode ?? header.mode,
      ...(session?.teamId ? { teamId: session.teamId } : {}),
      workspaceId: session?.workspaceId ?? header.workspaceId ?? null,
      workspacePath: session?.workspacePath ?? header.workspacePath ?? null,
      createdAt: header.createdAt,
      updatedAt: new Date(statSync(file).mtimeMs).toISOString(),
      sizeBytes: statSync(file).size,
      lastMessage,
    };
  }

  /** 写入或替换一个计划版本。 */
  upsertPlan(plan: ResearchPlan): void {
    this.withStateLock(() => {
      const plans = this.readJsonArray<ResearchPlan>(this.filePath("plans.json"));
      const index = plans.findIndex((item) => item.id === plan.id && item.version === plan.version);
      if (index < 0) plans.push(plan);
      else plans[index] = plan;
      this.writeJsonAtomic(this.filePath("plans.json"), plans);
    });
  }

  /** 读取计划版本；不传 version 时返回该计划最高版本。 */
  readPlan(planId: string, version?: number): ResearchPlan | null {
    const plans = this.readJsonArray<ResearchPlan>(this.filePath("plans.json")).filter((plan) => plan.id === planId);
    if (plans.length === 0) return null;
    if (version !== undefined) return plans.find((plan) => plan.version === version) ?? null;
    return plans.reduce((latest, plan) => (plan.version > latest.version ? plan : latest));
  }

  /** 读取计划列表。 */
  readPlans(filter: { teamId?: string; sessionId?: string } = {}): ResearchPlan[] {
    return this.readJsonArray<ResearchPlan>(this.filePath("plans.json")).filter(
      (plan) =>
        (filter.teamId === undefined || plan.teamId === filter.teamId) &&
        (filter.sessionId === undefined || plan.sessionId === filter.sessionId),
    );
  }

  /** 团队下一个计划版本号。 */
  nextPlanVersion(teamId: string): number {
    const versions = this.readPlans({ teamId }).map((plan) => plan.version);
    return versions.length === 0 ? 1 : Math.max(...versions) + 1;
  }

  /** 写入或替换一条审批。 */
  upsertApproval(approval: Approval): void {
    this.withStateLock(() => {
      const approvals = this.readJsonArray<Approval>(this.filePath("approvals.json"));
      const index = approvals.findIndex((item) => item.id === approval.id);
      if (index < 0) approvals.push(approval);
      else approvals[index] = approval;
      this.writeJsonAtomic(this.filePath("approvals.json"), approvals);
    });
  }

  /** 读取一条审批。 */
  readApproval(id: string): Approval | null {
    return this.readJsonArray<Approval>(this.filePath("approvals.json")).find((item) => item.id === id) ?? null;
  }

  /** 读取审批列表。 */
  readApprovals(filter: { sessionId?: string; teamId?: string } = {}): Approval[] {
    return this.readJsonArray<Approval>(this.filePath("approvals.json")).filter(
      (approval) =>
        (filter.sessionId === undefined || approval.sessionId === filter.sessionId) &&
        (filter.teamId === undefined || approval.teamId === filter.teamId),
    );
  }

  /** 读取运行列表。 */
  readRuns(filter: { teamId?: string; sessionId?: string; status?: ResearchRunStatus } = {}): ResearchRun[] {
    return this.readJsonArray<ResearchRun>(this.filePath("runs.json")).filter(
      (run) =>
        (filter.teamId === undefined || run.teamId === filter.teamId) &&
        (filter.sessionId === undefined || run.sessionId === filter.sessionId) &&
        (filter.status === undefined || run.status === filter.status),
    );
  }

  /** 读取一次运行。 */
  readRun(id: string): ResearchRun | null {
    return this.readJsonArray<ResearchRun>(this.filePath("runs.json")).find((run) => run.id === id) ?? null;
  }

  /** 一个已批准 planVersion 对应的唯一运行。 */
  findRunByPlan(teamId: string, planId: string, planVersion: number): ResearchRun | null {
    return (
      this.readRuns({ teamId }).find((run) => run.planId === planId && run.planVersion === planVersion) ?? null
    );
  }

  /** 新增一次运行；同一 planVersion 重复登记时返回已有运行。 */
  createRun(run: ResearchRun): ResearchRun {
    return this.withStateLock(() => {
      const existing = this.findRunByPlan(run.teamId, run.planId, run.planVersion);
      if (existing) return existing;
      this.writeJsonAtomic(this.filePath("runs.json"), [...this.readJsonArray<ResearchRun>(this.filePath("runs.json")), run]);
      return run;
    });
  }

  /** 直接写入运行记录（失败落库等需要覆盖当前版本时使用）。 */
  upsertRun(run: ResearchRun): void {
    this.withStateLock(() => {
      const runs = this.readJsonArray<ResearchRun>(this.filePath("runs.json"));
      const index = runs.findIndex((item) => item.id === run.id);
      if (index < 0) runs.push(run);
      else runs[index] = run;
      this.writeJsonAtomic(this.filePath("runs.json"), runs);
    });
  }

  /** 按预期版本更新运行；版本不匹配返回 VERSION_CONFLICT。 */
  updateRun(runId: string, expectedVersion: number, mutate: (run: ResearchRun) => ResearchRun): ResearchRun {
    return this.withStateLock(() => {
      const runs = this.readJsonArray<ResearchRun>(this.filePath("runs.json"));
      const index = runs.findIndex((item) => item.id === runId);
      if (index < 0) throw new RuntimeError("NOT_FOUND", `运行不存在：${runId}`);
      const current = runs[index];
      if (current.version !== expectedVersion) {
        throw new RuntimeError(
          "VERSION_CONFLICT",
          `运行版本冲突：期望 ${expectedVersion}，实际 ${current.version}`,
        );
      }
      const updated = { ...mutate(current), version: current.version + 1, updatedAt: new Date().toISOString() };
      updated.id = current.id;
      runs[index] = updated;
      this.writeJsonAtomic(this.filePath("runs.json"), runs);
      return updated;
    });
  }

  /** 在同一提交记录内批准计划并登记唯一 queued 运行及幂等回执。 */
  commitApprovalAndRun(input: { approval: Approval; run: ResearchRun; receipt?: RequestReceipt }): {
    approval: Approval;
    run: ResearchRun;
  } {
    return this.withStateLock(() => {
      const approvals = this.readJsonArray<Approval>(this.filePath("approvals.json"));
      const approvalIndex = approvals.findIndex((item) => item.id === input.approval.id);
      if (approvalIndex < 0) approvals.push(input.approval);
      else approvals[approvalIndex] = input.approval;
      this.writeJsonAtomic(this.filePath("approvals.json"), approvals);

      const runs = this.readJsonArray<ResearchRun>(this.filePath("runs.json"));
      const index = runs.findIndex(
        (run) =>
          run.teamId === input.run.teamId &&
          run.planId === input.run.planId &&
          run.planVersion === input.run.planVersion,
      );
      let stored: ResearchRun;
      if (index < 0) {
        stored = input.run;
        runs.push(stored);
      } else {
        const current = runs[index];
        stored = {
          ...input.run,
          id: current.id,
          version: current.version + 1,
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
        };
        runs[index] = stored;
      }
      this.writeJsonAtomic(this.filePath("runs.json"), runs);

      if (input.receipt) this.saveRequestReceipt(input.receipt);
      return { approval: input.approval, run: stored };
    });
  }

  /** 写入或替换一个进程作业。 */
  upsertJob(job: ProcessJob): void {
    this.withStateLock(() => {
      const jobs = this.readJsonArray<ProcessJob>(this.filePath("jobs.json"));
      const index = jobs.findIndex((item) => item.id === job.id);
      if (index < 0) jobs.push(job);
      else jobs[index] = job;
      this.writeJsonAtomic(this.filePath("jobs.json"), jobs);
    });
  }

  /** 读取一个进程作业。 */
  readJob(id: string): ProcessJob | null {
    return this.readJsonArray<ProcessJob>(this.filePath("jobs.json")).find((job) => job.id === id) ?? null;
  }

  /** 读取进程作业列表。 */
  readJobs(filter: { runId?: string; status?: ProcessJobStatus; startKey?: string } = {}): ProcessJob[] {
    return this.readJsonArray<ProcessJob>(this.filePath("jobs.json")).filter(
      (job) =>
        (filter.runId === undefined || job.runId === filter.runId) &&
        (filter.status === undefined || job.status === filter.status) &&
        (filter.startKey === undefined || job.startKey === filter.startKey),
    );
  }

  /** 读取一个团队的累计用量。 */
  readRunUsage(scope: string): RunUsage {
    return (
      this.readJsonArray<RunUsage>(this.filePath("run-usage.json")).find((item) => item.scope === scope) ??
      emptyUsage(scope)
    );
  }

  /** 读取全部累计用量。 */
  readRunUsages(): RunUsage[] {
    return this.readJsonArray<RunUsage>(this.filePath("run-usage.json"));
  }

  /** 累计一次模型调用的用量：步数必加，token 仅有真实 usage 时累加。 */
  accumulateRunUsage(scope: string, usage?: TokenUsage): RunUsage {
    return this.withStateLock(() => {
      const usages = this.readJsonArray<RunUsage>(this.filePath("run-usage.json"));
      const index = usages.findIndex((item) => item.scope === scope);
      const current = index < 0 ? emptyUsage(scope) : usages[index];
      const next = mergeUsage(current, usage);
      if (index < 0) usages.push(next);
      else usages[index] = next;
      this.writeJsonAtomic(this.filePath("run-usage.json"), usages);
      return next;
    });
  }

  /** 读取全部团队看板。 */
  readTeamBoards(): TeamBoardState[] {
    return this.readJsonArray<TeamBoardState>(this.filePath("team-boards.json"));
  }

  /** 读取一个团队看板。 */
  readTeamBoard(teamId: string): TeamBoardState | null {
    return this.readTeamBoards().find((board) => board.teamId === teamId) ?? null;
  }

  /** 写入或替换一个团队看板。 */
  upsertTeamBoard(board: TeamBoardState): TeamBoardState {
    return this.withStateLock(() => {
      const boards = this.readJsonArray<TeamBoardState>(this.filePath("team-boards.json"));
      const index = boards.findIndex((item) => item.teamId === board.teamId);
      if (index < 0) boards.push(board);
      else boards[index] = board;
      this.writeJsonAtomic(this.filePath("team-boards.json"), boards);
      return board;
    });
  }

  /** 读取团队消息，可按团队与收件人过滤。 */
  readTeamMessages(filter: { teamId?: string; to?: string } = {}): BoardMessage[] {
    return this.readJsonArray<BoardMessage>(this.filePath("team-messages.json")).filter(
      (message) =>
        (filter.teamId === undefined || message.teamId === filter.teamId) &&
        (filter.to === undefined || message.to === filter.to),
    );
  }

  /** 追加一条团队消息。 */
  appendTeamMessage(message: BoardMessage): BoardMessage {
    return this.withStateLock(() => {
      const messages = this.readJsonArray<BoardMessage>(this.filePath("team-messages.json"));
      messages.push(message);
      this.writeJsonAtomic(this.filePath("team-messages.json"), messages);
      return message;
    });
  }

  /** 按 id 就地更新一条团队消息（投递回执与已读标记）。 */
  patchTeamMessage(id: string, patch: (message: BoardMessage) => BoardMessage): BoardMessage | null {
    return this.withStateLock(() => {
      const messages = this.readJsonArray<BoardMessage>(this.filePath("team-messages.json"));
      const index = messages.findIndex((item) => item.id === id);
      if (index < 0) return null;
      const updated = patch(messages[index]);
      messages[index] = updated;
      this.writeJsonAtomic(this.filePath("team-messages.json"), messages);
      return updated;
    });
  }

  /** 登记一个产物。 */
  registerArtifact(artifact: ResearchArtifact): ResearchArtifact {
    this.withStateLock(() => {
      const artifacts = this.readJsonArray<ResearchArtifact>(this.filePath("artifacts.json"));
      const index = artifacts.findIndex((item) => item.id === artifact.id);
      if (index < 0) artifacts.push(artifact);
      else artifacts[index] = artifact;
      this.writeJsonAtomic(this.filePath("artifacts.json"), artifacts);
    });
    return artifact;
  }

  /** 读取一个产物。 */
  readArtifact(id: string): ResearchArtifact | null {
    return this.readJsonArray<ResearchArtifact>(this.filePath("artifacts.json")).find((item) => item.id === id) ?? null;
  }

  /** 读取产物列表。 */
  readArtifacts(filter: { sessionId?: string; teamId?: string; runId?: string } = {}): ResearchArtifact[] {
    return this.readJsonArray<ResearchArtifact>(this.filePath("artifacts.json")).filter(
      (artifact) =>
        (filter.sessionId === undefined || artifact.sessionId === filter.sessionId) &&
        (filter.teamId === undefined || artifact.teamId === filter.teamId) &&
        (filter.runId === undefined || artifact.runId === filter.runId),
    );
  }

  /** 产物在工作区内的绝对路径（不做存在性校验）。 */
  artifactPath(artifact: Pick<ResearchArtifact, "workspacePath" | "relativePath">): string {
    return path.resolve(artifact.workspacePath, artifact.relativePath);
  }

  /** 解析产物路径：realpath 与符号链接都须落在所属工作区内。 */
  resolveArtifactPath(artifact: Pick<ResearchArtifact, "workspacePath" | "relativePath">): string {
    const root = realpathSync(path.resolve(artifact.workspacePath));
    if (path.isAbsolute(artifact.relativePath)) {
      throw new RuntimeError("ACCESS_DENIED", "产物路径必须是工作区内的相对路径");
    }
    const resolved = path.resolve(root, artifact.relativePath);
    const target = existsSync(resolved) ? realpathSync(resolved) : resolved;
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new RuntimeError("ACCESS_DENIED", `产物路径越界：${artifact.relativePath}`);
    }
    if (!existsSync(target)) {
      throw new RuntimeError("NOT_FOUND", `产物不存在：${artifact.relativePath}`);
    }
    return target;
  }

  /** 追加一轮意图拟合快照；最终快照与每轮快照同表保存。 */
  appendAlignment(record: { runId: string; round: number; alignment: unknown; final?: boolean }): void {
    this.appendLine(this.filePath("alignments.jsonl"), { ...record, recordedAt: new Date().toISOString() });
  }

  /** 读取意图拟合快照，可按运行过滤。 */
  readAlignments(runId?: string): Array<{ runId: string; round: number; alignment: unknown; final?: boolean; recordedAt: string }> {
    return this.parseJsonlFile<{ runId: string; round: number; alignment: unknown; final?: boolean; recordedAt: string }>(
      this.filePath("alignments.jsonl"),
    ).filter((item) => runId === undefined || item.runId === runId);
  }

  /** 追加一条指标证据。 */
  appendMetric(metric: MetricEvidence): void {
    this.appendLine(this.filePath("metrics.jsonl"), metric);
  }

  /** 读取指标证据。 */
  readMetrics(filter: { runId?: string; experimentId?: string } = {}): MetricEvidence[] {
    return this.parseJsonlFile<MetricEvidence>(this.filePath("metrics.jsonl")).filter(
      (metric) =>
        (filter.runId === undefined || metric.runId === filter.runId) &&
        (filter.experimentId === undefined || metric.experimentId === filter.experimentId),
    );
  }

  /** 写入或替换一个来源记录。 */
  upsertSource(source: SourceReference): void {
    this.withStateLock(() => {
      const sources = this.readJsonArray<SourceReference>(this.filePath("sources.json"));
      const index = sources.findIndex((item) => item.id === source.id);
      if (index < 0) sources.push(source);
      else sources[index] = source;
      this.writeJsonAtomic(this.filePath("sources.json"), sources);
    });
  }

  /** 读取一个来源记录。 */
  readSource(id: string): SourceReference | null {
    return this.readJsonArray<SourceReference>(this.filePath("sources.json")).find((item) => item.id === id) ?? null;
  }

  /** 读取来源记录列表。 */
  readSources(filter: { type?: SourceReference["type"] } = {}): SourceReference[] {
    return this.readJsonArray<SourceReference>(this.filePath("sources.json")).filter(
      (source) => filter.type === undefined || source.type === filter.type,
    );
  }

  /** 追加一条会话运行事件；sequence 在 session 内单调递增。 */
  appendRunEvent(event: Omit<RunEvent, "id" | "sequence" | "createdAt"> & { id?: string; createdAt?: string }): RunEvent {
    return this.withStateLock(() => {
      const record: RunEvent = {
        id: event.id ?? shortId("evt"),
        sessionId: event.sessionId,
        ...(event.teamId === undefined ? {} : { teamId: event.teamId }),
        ...(event.runId === undefined ? {} : { runId: event.runId }),
        sequence: this.lastEventSequence(event.sessionId) + 1,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt ?? new Date().toISOString(),
      };
      const file = this.ensureSessionLog(event.sessionId);
      appendFileSync(file, JSON.stringify({ record: "event", ...record }) + "\n", "utf8");
      return record;
    });
  }

  /** 会话内最后一条事件序号；无事件返回 0。 */
  lastEventSequence(sessionId: string): number {
    return this.readSessionEvents(sessionId).reduce(
      (max, event) => Math.max(max, Number(event.sequence) || 0),
      0,
    );
  }

  /** 会话日志中的运行事件，按序号升序。 */
  private readSessionEvents(sessionId: string): RunEvent[] {
    const file = this.locateSessionLog(sessionId);
    if (!file) return [];
    return this.readSessionLogRecords(file)
      .filter((record): record is SessionLogEvent => record.record === "event")
      .filter((event) => typeof event.sessionId === "string" && typeof event.sequence === "number")
      .sort((a, b) => a.sequence - b.sequence)
      .map((event) => stripRecordField(event));
  }

  /** 按游标分页读取会话事件，nextSequence 是本次已扫描的会话事件水位。 */
  readRunEvents(sessionId: string, opts: { afterSequence?: number; runId?: string; limit?: number } = {}): {
    events: RunEvent[];
    nextSequence: number;
    hasMore: boolean;
  } {
    const after = Math.max(0, Math.floor(opts.afterSequence ?? 0));
    const limit = Math.max(1, Math.floor(opts.limit ?? 100));
    const pending = this.readSessionEvents(sessionId).filter((event) => event.sequence > after);
    const scanned: RunEvent[] = [];
    let index = 0;
    while (index < pending.length && scanned.length < limit) {
      const event = pending[index];
      index += 1;
      if (opts.runId === undefined || event.runId === undefined || event.runId === opts.runId) scanned.push(event);
    }
    const lastScanned = index > 0 ? pending[index - 1].sequence : after;
    return { events: scanned, nextSequence: lastScanned, hasMore: index < pending.length };
  }

  /** 读取一个幂等回执。 */
  readRequestReceipt(sessionId: string, method: string, clientRequestId: string): RequestReceipt | null {
    const key = `${sessionId}:${method}:${clientRequestId}`;
    return this.readJsonArray<RequestReceipt>(this.filePath("requests.json")).find((item) => item.key === key) ?? null;
  }

  /** 写入或替换一个幂等回执。 */
  saveRequestReceipt(receipt: RequestReceipt): void {
    this.withStateLock(() => {
      const receipts = this.readJsonArray<RequestReceipt>(this.filePath("requests.json"));
      const index = receipts.findIndex((item) => item.key === receipt.key);
      if (index < 0) receipts.push(receipt);
      else receipts[index] = receipt;
      this.writeJsonAtomic(this.filePath("requests.json"), receipts);
    });
  }


  /**
   * 读取并校验完整存档。解析失败、缺失文件、关系断裂、实验指标与预测文件不一致
   * 都会进入 integrity.issues，调用方仍可使用已成功解析的部分数据。
   */
  readArchive(opts: {
    knowledgeDir?: string;
    predictionSampleSize?: number;
  } = {}): SwarmArchive {
    const predictionSampleSize = Math.max(0, Math.floor(opts.predictionSampleSize ?? 12));
    const coreFiles = [
      "teams.json",
      "tasks.json",
      "attempts.json",
      "events.jsonl",
      "outcomes.jsonl",
      "experiences.jsonl",
      "digest.json",
    ];
    const archiveHasData = coreFiles.some((name) => existsSync(this.filePath(name)));
    const files: ArchiveFileCheck[] = [];
    const issues: string[] = [];

    const teamsResult = this.readJsonArrayDetailed<Team>("teams.json", archiveHasData, files);
    const tasksResult = this.readJsonArrayDetailed<Task>("tasks.json", archiveHasData, files);
    const attemptsResult = this.readJsonArrayDetailed<Attempt>("attempts.json", archiveHasData, files);
    const eventsResult = this.readJsonlDetailed<Record<string, unknown>>("events.jsonl", archiveHasData, files);
    const outcomesResult = this.readJsonlDetailed<Outcome>("outcomes.jsonl", archiveHasData, files);
    const experiencesResult = this.readJsonlDetailed<Experience>("experiences.jsonl", archiveHasData, files);
    const digestResult = this.readJsonObjectDetailed<Digest>("digest.json", archiveHasData, files);
    this.addCheckIssues(files, issues);

    const teams = teamsResult.value;
    const tasks = tasksResult.value;
    const attempts = attemptsResult.value;
    const events = eventsResult.value;
    const outcomes = outcomesResult.value;
    const rawExperiences = experiencesResult.value;
    const digest = digestResult.value;
    const lessons = this.readLessons();
    const lessonCheck = this.makeFileCheck("lessons.md", false);
    files.push(lessonCheck);

    this.validateTeams(teams, issues);
    this.validateTasks(tasks, teams, issues);
    this.validateAttempts(attempts, teams, tasks, issues);
    this.validateOutcomes(outcomes, teams, issues);

    const knowledgeDir = opts.knowledgeDir ?? loadConfig().knowledgeDir;
    const knowledge = this.readKnowledgeEntries(knowledgeDir, files, issues);
    const experiments = this.readExperimentArtifacts(predictionSampleSize, files, issues);
    const experimentIds = new Set(experiments.map((experiment) => experiment.id));
    const experiences = this.normalizeExperiences(rawExperiences, outcomes, experimentIds, issues);
    this.validateDigest(digest, outcomes, issues);
    this.validateEventReferences(events, teams, tasks, issues);

    const latestTeam = [...teams]
      .sort((a, b) => this.timestamp(b.updatedAt) - this.timestamp(a.updatedAt)
        || this.timestamp(b.createdAt) - this.timestamp(a.createdAt)
        || b.id.localeCompare(a.id))[0];
    const latestOutcome = latestTeam
      ? [...outcomes]
          .filter((outcome) => outcome.teamId === latestTeam.id)
          .sort((a, b) => this.timestamp(b.createdAt) - this.timestamp(a.createdAt) || b.id.localeCompare(a.id))[0] ?? null
      : null;
    const latestExperimentId = latestTeam
      ? this.experimentIdForTeam(latestTeam.id, events, experiences, experimentIds)
      : null;
    const latestExperiment = experiments.find((experiment) => experiment.id === latestExperimentId) ?? null;

    const integrity: ArchiveIntegrity = {
      ok: issues.length === 0 && files.every((file) => file.valid || !file.required),
      issues,
      files,
      counts: {
        teams: teams.length,
        tasks: tasks.length,
        attempts: attempts.length,
        events: events.length,
        outcomes: outcomes.length,
        experiences: experiences.length,
        experiments: experiments.length,
        knowledge: knowledge.entries.length,
      },
    };

    return {
      generatedAt: new Date().toISOString(),
      storeDir: this.dir,
      teams,
      tasks,
      attempts,
      events,
      outcomes,
      experiences,
      digest,
      lessons,
      knowledge,
      experiments,
      latest: {
        teamId: latestTeam?.id ?? null,
        outcome: latestOutcome,
        experiment: latestExperiment,
      },
      integrity,
    };
  }

  // ---- 内部辅助 ----

  private relativePath(file: string): string {
    return path.relative(this.dir, file).replace(/\\/g, "/");
  }

  private timestamp(value: unknown): number {
    if (typeof value !== "string") return 0;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private makeFileCheck(relative: string, required: boolean): ArchiveFileCheck {
    const file = path.isAbsolute(relative) ? relative : this.filePath(relative);
    let exists = false;
    let bytes = 0;
    try {
      exists = existsSync(file);
      bytes = exists ? statSync(file).size : 0;
    } catch {
      exists = false;
    }
    return {
      path: path.isAbsolute(relative) ? relative.replace(/\\/g, "/") : this.relativePath(file),
      required,
      exists,
      readable: false,
      valid: !required && !exists,
      bytes,
    };
  }

  private readJsonArrayDetailed<T>(
    relative: string,
    required: boolean,
    files: ArchiveFileCheck[],
  ): { value: T[]; check: ArchiveFileCheck } {
    const check = this.makeFileCheck(relative, required);
    files.push(check);
    if (!check.exists) {
      if (required) check.issue = "文件不存在";
      return { value: [], check };
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath(relative), "utf8"));
      check.readable = true;
      if (!Array.isArray(parsed)) {
        check.issue = "JSON 顶层必须是数组";
        check.valid = false;
        return { value: [], check };
      }
      check.valid = true;
      return { value: parsed as T[], check };
    } catch (error) {
      check.issue = `JSON 解析失败：${String(error)}`;
      check.valid = false;
      return { value: [], check };
    }
  }

  private readJsonObjectDetailed<T>(
    relative: string,
    required: boolean,
    files: ArchiveFileCheck[],
  ): { value: T | null; check: ArchiveFileCheck } {
    const check = this.makeFileCheck(relative, required);
    files.push(check);
    if (!check.exists) {
      if (required) check.issue = "文件不存在";
      return { value: null, check };
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath(relative), "utf8"));
      check.readable = true;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        check.issue = "JSON 顶层必须是对象";
        check.valid = false;
        return { value: null, check };
      }
      check.valid = true;
      return { value: parsed as T, check };
    } catch (error) {
      check.issue = `JSON 解析失败：${String(error)}`;
      check.valid = false;
      return { value: null, check };
    }
  }

  private readJsonlDetailed<T>(
    relative: string,
    required: boolean,
    files: ArchiveFileCheck[],
  ): { value: T[]; check: ArchiveFileCheck } {
    const check = this.makeFileCheck(relative, required);
    files.push(check);
    if (!check.exists) {
      if (required) check.issue = "文件不存在";
      return { value: [], check };
    }
    try {
      const raw = readFileSync(this.filePath(relative), "utf8");
      const values: T[] = [];
      const badLines: number[] = [];
      raw
        .split(/\r?\n/)
        .map((line, index) => ({ line, index: index + 1 }))
        .filter(({ line }) => line.trim().length > 0)
        .forEach(({ line, index }) => {
          try {
            values.push(JSON.parse(line) as T);
          } catch {
            badLines.push(index);
          }
        });
      check.readable = true;
      if (badLines.length > 0) {
        check.issue = `JSONL 第 ${badLines.join(",")} 行无法解析`;
        check.valid = false;
      } else {
        check.valid = true;
      }
      return { value: values, check };
    } catch (error) {
      check.issue = `读取失败：${String(error)}`;
      check.valid = false;
      return { value: [], check };
    }
  }

  private addCheckIssues(files: ArchiveFileCheck[], issues: string[]): void {
    for (const file of files) {
      if (!file.valid && file.issue) issues.push(`${file.path}: ${file.issue}`);
    }
  }

  private validateTeams(teams: Team[], issues: string[]): void {
    const ids = new Set<string>();
    for (const team of teams) {
      if (!team || typeof team.id !== "string" || team.id.length === 0) {
        issues.push("teams.json: 存在缺少 id 的团队");
        continue;
      }
      if (ids.has(team.id)) issues.push(`teams.json: 团队 ID 重复 ${team.id}`);
      ids.add(team.id);
      if (typeof team.goal !== "string" || team.goal.trim().length === 0) {
        issues.push(`团队 ${team.id}: goal 为空`);
      }
      if (!["created", "running", "converged", "failed"].includes(team.status)) {
        issues.push(`团队 ${team.id}: status 非法 ${String(team.status)}`);
      }
      for (const role of ["explorer", "worker", "validator"] as const) {
        if (typeof team.roles?.[role] !== "string" || team.roles[role].length === 0) {
          issues.push(`团队 ${team.id}: 缺少 ${role} 任务引用`);
        }
      }
    }
  }

  private validateTasks(tasks: Task[], teams: Team[], issues: string[]): void {
    const teamIds = new Set(teams.map((team) => team.id));
    const ids = new Set<string>();
    for (const task of tasks) {
      if (!task || typeof task.id !== "string" || task.id.length === 0) {
        issues.push("tasks.json: 存在缺少 id 的任务");
        continue;
      }
      if (ids.has(task.id)) issues.push(`tasks.json: 任务 ID 重复 ${task.id}`);
      ids.add(task.id);
      if (!teamIds.has(task.teamId)) issues.push(`任务 ${task.id}: teamId 不存在 ${task.teamId}`);
      if (!["explorer", "worker", "validator"].includes(task.role)) {
        issues.push(`任务 ${task.id}: role 非法 ${String(task.role)}`);
      }
      if (typeof task.title !== "string" || task.title.trim().length === 0) {
        issues.push(`任务 ${task.id}: title 为空`);
      }
      if (!["idle", "assigned", "running", "awaiting_review", "approved", "needs_revision", "invalidated"].includes(task.status)) {
        issues.push(`任务 ${task.id}: status 非法 ${String(task.status)}`);
      }
      if (!Number.isInteger(task.validationRounds) || task.validationRounds < 0) {
        issues.push(`任务 ${task.id}: validationRounds 必须是非负整数`);
      }
      if (task.score !== undefined && (!Number.isFinite(task.score) || task.score < 0 || task.score > 1)) {
        issues.push(`任务 ${task.id}: score 不在 0..1`);
      }
    }
    for (const team of teams) {
      for (const role of ["explorer", "worker", "validator"] as const) {
        const task = tasks.find((candidate) => candidate.id === team.roles[role]);
        if (!task || task.teamId !== team.id || task.role !== role) {
          issues.push(`团队 ${team.id}: ${role} 任务引用断裂`);
        }
      }
      if (team.status === "converged" || team.status === "failed") {
        const teamTasks = tasks.filter((task) => task.teamId === team.id);
        const expected = team.status === "converged" ? "approved" : "invalidated";
        if (teamTasks.length !== 3 || teamTasks.some((task) => task.status !== expected)) {
          issues.push(`团队 ${team.id}: ${team.status} 时三类角色任务必须统一为 ${expected}`);
        }
      }
    }
  }

  private validateAttempts(
    attempts: Attempt[],
    teams: Team[],
    tasks: Task[],
    issues: string[],
  ): void {
    const teamIds = new Set(teams.map((team) => team.id));
    const taskIds = new Set(tasks.map((task) => task.id));
    for (const attempt of attempts) {
      if (!teamIds.has(attempt.teamId)) issues.push(`行动 ${attempt.id}: teamId 不存在 ${attempt.teamId}`);
      if (!taskIds.has(attempt.taskId)) issues.push(`行动 ${attempt.id}: taskId 不存在 ${attempt.taskId}`);
      if (!["explorer", "worker", "validator"].includes(attempt.role)) {
        issues.push(`行动 ${attempt.id}: role 非法 ${String(attempt.role)}`);
      }
      if (typeof attempt.action !== "string" || attempt.action.trim().length === 0) {
        issues.push(`行动 ${attempt.id}: action 为空`);
      }
      if (typeof attempt.summary !== "string" || attempt.summary.trim().length === 0) {
        issues.push(`行动 ${attempt.id}: summary 为空`);
      }
    }
  }

  private validateOutcomes(outcomes: Outcome[], teams: Team[], issues: string[]): void {
    const teamIds = new Set(teams.map((team) => team.id));
    for (const outcome of outcomes) {
      if (!teamIds.has(outcome.teamId)) issues.push(`结果 ${outcome.id}: teamId 不存在 ${outcome.teamId}`);
      if (!["approved", "invalidated", "partial"].includes(outcome.verdict)) {
        issues.push(`结果 ${outcome.id}: verdict 非法 ${String(outcome.verdict)}`);
      }
      if (typeof outcome.goal !== "string" || outcome.goal.trim().length === 0) {
        issues.push(`结果 ${outcome.id}: goal 为空`);
      }
      if (typeof outcome.summary !== "string" || outcome.summary.trim().length === 0) {
        issues.push(`结果 ${outcome.id}: summary 为空`);
      }
      if (!Number.isFinite(outcome.score) || outcome.score < 0 || outcome.score > 1) {
        issues.push(`结果 ${outcome.id}: score 不在 0..1`);
      }
    }
  }

  private validateEventReferences(
    events: Array<Record<string, unknown>>,
    teams: Team[],
    tasks: Task[],
    issues: string[],
  ): void {
    const teamIds = new Set(teams.map((team) => team.id));
    const taskIds = new Set(tasks.map((task) => task.id));
    for (const event of events) {
      const data = event.data;
      if (!data || typeof data !== "object") continue;
      const row = data as Record<string, unknown>;
      if (typeof row.teamId === "string" && !teamIds.has(row.teamId)) {
        issues.push(`事件 ${String(event.type)}: teamId 不存在 ${row.teamId}`);
      }
      if (typeof row.taskId === "string" && !taskIds.has(row.taskId)) {
        issues.push(`事件 ${String(event.type)}: taskId 不存在 ${row.taskId}`);
      }
    }
  }

  private validateDigest(digest: Digest | null, outcomes: Outcome[], issues: string[]): void {
    if (!digest) return;
    if (!Array.isArray(digest.goals)) {
      issues.push("digest.json: goals 必须是数组");
      return;
    }
    const digestOutcomes = digest.goals.reduce((sum, goal) => sum + Number(goal.outcomes ?? 0), 0);
    if (digestOutcomes !== outcomes.length) {
      issues.push(`digest.json: outcomes 汇总为 ${digestOutcomes}，实际为 ${outcomes.length}`);
    }
  }

  private normalizeExperiences(
    raw: Experience[],
    outcomes: Outcome[],
    experimentIds: Set<string>,
    issues: string[],
  ): Experience[] {
    return raw.map((experience) => {
      const legacyExperimentId =
        !experience.experimentId && experience.outcomeId && experimentIds.has(experience.outcomeId)
          ? experience.outcomeId
          : undefined;
      const outcome = experience.teamId
        ? [...outcomes]
            .filter((candidate) => candidate.teamId === experience.teamId)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
        : undefined;
      const normalized: Experience = {
        ...experience,
        experimentId: experience.experimentId ?? legacyExperimentId,
        outcomeId: legacyExperimentId ? outcome?.id : experience.outcomeId,
      };
      if (!normalized.outcomeId) issues.push(`经验 ${experience.id}: outcomeId 缺失`);
      if (normalized.outcomeId && !outcomes.some((candidate) => candidate.id === normalized.outcomeId)) {
        issues.push(`经验 ${experience.id}: outcomeId 不存在 ${normalized.outcomeId}`);
      }
      if (normalized.experimentId && !experimentIds.has(normalized.experimentId)) {
        issues.push(`经验 ${experience.id}: experimentId 不存在 ${normalized.experimentId}`);
      }
      return normalized;
    });
  }

  private experimentIdForTeam(
    teamId: string,
    events: Array<Record<string, unknown>>,
    experiences: Experience[],
    experimentIds: Set<string>,
  ): string | null {
    for (const event of [...events].reverse()) {
      if (event.type !== "swarm:experiment_done" || !event.data || typeof event.data !== "object") continue;
      const data = event.data as Record<string, unknown>;
      if (data.teamId !== teamId || !data.experiment || typeof data.experiment !== "object") continue;
      const id = (data.experiment as Record<string, unknown>).id;
      if (typeof id === "string" && experimentIds.has(id)) return id;
    }
    return (
      [...experiences]
        .filter((experience) => experience.teamId === teamId && experience.experimentId && experimentIds.has(experience.experimentId))
        .sort((a, b) => this.timestamp(b.createdAt) - this.timestamp(a.createdAt) || b.id.localeCompare(a.id))[0]?.experimentId ?? null
    );
  }

  private readKnowledgeEntries(
    knowledgeDir: string,
    files: ArchiveFileCheck[],
    issues: string[],
  ): SwarmArchive["knowledge"] {
    const entries: KnowledgeEntry[] = [];
    const repoRoot = loadConfig().repoRoot;
    const graphDir = path.join(knowledgeDir, "graph");
    const recipesDir = path.join(knowledgeDir, "recipes");
    const readEntries = (dir: string, pattern: RegExp, type: KnowledgeEntry["type"]): void => {
      if (!existsSync(dir)) return;
      let names: string[];
      try {
        names = readdirSync(dir).filter((name) => pattern.test(name));
      } catch (error) {
        issues.push(`${dir}: 目录读取失败：${String(error)}`);
        return;
      }
      for (const name of names.sort()) {
        const file = path.join(dir, name);
        const relative = path.relative(repoRoot, file).replace(/\\/g, "/");
        const check = this.makeExternalFileCheck(file, relative, true);
        files.push(check);
        try {
          const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
          check.readable = true;
          if (typeof parsed.id !== "string" || typeof parsed.title !== "string") {
            check.issue = "条目必须包含 id 和 title";
            check.valid = false;
            issues.push(`${relative}: ${check.issue}`);
            continue;
          }
          check.valid = true;
          entries.push({
            id: parsed.id,
            title: parsed.title,
            type,
            source: relative,
            status: typeof parsed.status === "string" ? parsed.status : typeof parsed.adapted === "boolean" ? (parsed.adapted ? "已适配" : "未适配") : "未提供",
            path: relative,
          });
        } catch (error) {
          check.issue = `JSON 解析失败：${String(error)}`;
          check.valid = false;
          issues.push(`${relative}: ${check.issue}`);
        }
      }
    };
    readEntries(graphDir, /^NP.*\.json$/i, "条目");
    readEntries(recipesDir, /^R.*\.json$/i, "配方");

    /** Markdown / JSON 辅助索引：操作记录、文档、草稿、参考。 */
    const readMarkdownDir = (dir: string, type: KnowledgeEntry["type"], idPrefix: string): void => {
      if (!existsSync(dir)) return;
      let names: string[];
      try {
        names = readdirSync(dir).filter((name) => /\.(md|json)$/i.test(name));
      } catch (error) {
        issues.push(`${dir}: 目录读取失败：${String(error)}`);
        return;
      }
      for (const name of names.sort()) {
        const file = path.join(dir, name);
        const relative = path.relative(repoRoot, file).replace(/\\/g, "/");
        const check = this.makeExternalFileCheck(file, relative, false);
        files.push(check);
        try {
          const raw = readFileSync(file, "utf8");
          check.readable = true;
          const base = name.replace(/\.(md|json)$/i, "");
          let id = `${idPrefix}${base}`;
          let title = base;
          let status = "索引";
          let summary: string | undefined;
          if (/\.json$/i.test(name)) {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (typeof parsed.id === "string" && parsed.id.trim()) id = parsed.id.trim();
            if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
            else if (typeof parsed.name === "string" && parsed.name.trim()) title = parsed.name.trim();
            if (typeof parsed.status === "string") status = parsed.status;
            if (typeof parsed.summary === "string") summary = parsed.summary.slice(0, 160);
          } else {
            const lines = raw.split(/\r?\n/);
            const heading = lines.find((line) => /^#\s+/.test(line));
            if (heading) title = heading.replace(/^#+\s*/, "").trim() || title;
            const body = lines.find((line) => {
              const t = line.trim();
              return t && !t.startsWith("#") && !t.startsWith("|") && !t.startsWith("```") && !t.startsWith("!");
            });
            if (body) summary = body.trim().replace(/^\*+|\*+$/g, "").slice(0, 160);
          }
          check.valid = true;
          entries.push({ id, title, type, source: relative, status, path: relative, ...(summary ? { summary } : {}) });
        } catch (error) {
          check.issue = `读取失败：${String(error)}`;
          check.valid = false;
          issues.push(`${relative}: ${check.issue}`);
        }
      }
    };
    readMarkdownDir(path.join(knowledgeDir, "operations"), "操作记录", "ops-");
    readMarkdownDir(path.join(knowledgeDir, "doc"), "文档", "doc-");
    readMarkdownDir(path.join(knowledgeDir, "drafts"), "草稿", "draft-");
    const referenceDir = path.join(knowledgeDir, "reference");
    if (existsSync(referenceDir)) {
      const walkReference = (dir: string): void => {
        let names: string[] = [];
        try {
          names = readdirSync(dir);
        } catch {
          return;
        }
        for (const name of names.sort()) {
          const file = path.join(dir, name);
          if (statSync(file).isDirectory()) walkReference(file);
          else if (/\.md$/i.test(name)) {
            const relative = path.relative(repoRoot, file).replace(/\\/g, "/");
            const check = this.makeExternalFileCheck(file, relative, false);
            files.push(check);
            try {
              const raw = readFileSync(file, "utf8");
              check.readable = true;
              const relPath = path.relative(referenceDir, file).replace(/\\/g, "/");
              const lines = raw.split(/\r?\n/);
              const heading = lines.find((line) => /^#\s+/.test(line));
              const title = heading ? heading.replace(/^#+\s*/, "").trim() : name.replace(/\.md$/i, "");
              const body = lines.find((line) => {
                const t = line.trim();
                return t && !t.startsWith("#") && !t.startsWith("```");
              });
              check.valid = true;
              entries.push({
                id: `ref-${relPath.replace(/[\\/]/g, "-").replace(/\.md$/i, "")}`,
                title,
                type: "参考",
                source: relative,
                status: "参考",
                path: relative,
                ...(body ? { summary: body.trim().slice(0, 160) } : {}),
              });
            } catch (error) {
              check.issue = `读取失败：${String(error)}`;
              check.valid = false;
              issues.push(`${relative}: ${check.issue}`);
            }
          }
        }
      };
      walkReference(referenceDir);
    }

    let principles = 0;
    const principlesPath = path.join(graphDir, "principles.json");
    if (existsSync(principlesPath)) {
      const relative = path.relative(repoRoot, principlesPath).replace(/\\/g, "/");
      const check = this.makeExternalFileCheck(principlesPath, relative, true);
      files.push(check);
      try {
        const parsed = JSON.parse(readFileSync(principlesPath, "utf8")) as { principles?: unknown };
        check.readable = true;
        if (!Array.isArray(parsed.principles)) {
          check.issue = "principles 必须是数组";
          check.valid = false;
          issues.push(`${relative}: ${check.issue}`);
        } else {
          check.valid = true;
          principles = parsed.principles.length;
          for (const principle of parsed.principles) {
            if (!principle || typeof principle !== "object") continue;
            const item = principle as Record<string, unknown>;
            if (typeof item.id === "string" && typeof item.name === "string") {
              entries.push({
                id: item.id,
                title: item.name,
                type: "原则",
                source: relative,
                status: "未提供",
                path: relative,
              });
            }
          }
        }
      } catch (error) {
        check.issue = `JSON 解析失败：${String(error)}`;
        check.valid = false;
        issues.push(`${relative}: ${check.issue}`);
      }
    }

    return {
      entryCount: existsSync(graphDir) ? entries.filter((entry) => entry.type === "条目").length : 0,
      principles,
      recipes: entries.filter((entry) => entry.type === "配方").length,
      entries,
    };
  }

  private makeExternalFileCheck(file: string, relative: string, required: boolean): ArchiveFileCheck {
    let bytes = 0;
    try {
      bytes = statSync(file).size;
    } catch {
      return {
        path: relative,
        required,
        exists: false,
        readable: false,
        valid: false,
        bytes: 0,
        issue: "文件不存在",
      };
    }
    return {
      path: relative,
      required,
      exists: true,
      readable: false,
      valid: false,
      bytes,
    };
  }

  private readExperimentArtifacts(
    predictionSampleSize: number,
    files: ArchiveFileCheck[],
    issues: string[],
  ): ExperimentArtifact[] {
    const root = path.join(this.dir, "experiments");
    if (!existsSync(root)) return [];
    let names: string[];
    try {
      names = readdirSync(root).filter((name) => statSync(path.join(root, name)).isDirectory()).sort();
    } catch (error) {
      issues.push(`experiments: 目录读取失败：${String(error)}`);
      return [];
    }
    return names.map((id) => {
      const dir = path.join(root, id);
      const inputFile = path.join(dir, "input.json");
      const metricsFile = path.join(dir, "metrics.json");
      const predictionsFile = path.join(dir, "predictions.csv");
      const inputPath = this.relativePath(inputFile);
      const metricsPath = this.relativePath(metricsFile);
      const predictionsPath = this.relativePath(predictionsFile);
      const inputCheck = this.makeFileCheck(inputPath, true);
      const metricsCheck = this.makeFileCheck(metricsPath, true);
      const predictionsCheck = this.makeFileCheck(predictionsPath, true);
      files.push(inputCheck, metricsCheck, predictionsCheck);
      const artifactIssues: string[] = [];
      let input: ExperimentInput | null = null;
      let metrics: ExperimentMetrics | null = null;
      let gates: GateResult | null = null;
      let predictionRows: PredictionRow[] = [];

      if (!inputCheck.exists) artifactIssues.push("input.json 不存在");
      if (!metricsCheck.exists) artifactIssues.push("metrics.json 不存在");
      if (!predictionsCheck.exists) artifactIssues.push("predictions.csv 不存在");
      if (inputCheck.exists) {
        try {
          input = this.parseExperimentInput(JSON.parse(readFileSync(inputFile, "utf8")), id, artifactIssues);
          inputCheck.readable = true;
          inputCheck.valid = input !== null;
        } catch (error) {
          inputCheck.issue = `JSON 解析失败：${String(error)}`;
          inputCheck.valid = false;
          artifactIssues.push(inputCheck.issue);
        }
      }
      let metricsRaw: Record<string, unknown> | null = null;
      if (metricsCheck.exists) {
        try {
          metricsRaw = JSON.parse(readFileSync(metricsFile, "utf8")) as Record<string, unknown>;
          metricsCheck.readable = true;
          metricsCheck.valid = true;
          if (metricsRaw.id !== id) artifactIssues.push(`metrics.id=${String(metricsRaw.id)} 与目录 ${id} 不一致`);
          metrics = this.parseMetrics(metricsRaw.metrics, artifactIssues);
          gates = this.parseGates(metricsRaw.gates, artifactIssues);
          if (metricsRaw.input !== "input.json") {
            artifactIssues.push("metrics.input 必须指向 input.json");
          }
          if (metricsRaw.predictions !== "predictions.csv") {
            artifactIssues.push("metrics.predictions 未指向 predictions.csv");
          }
        } catch (error) {
          metricsCheck.issue = `JSON 解析失败：${String(error)}`;
          metricsCheck.valid = false;
          artifactIssues.push(metricsCheck.issue);
        }
      }
      if (predictionsCheck.exists) {
        try {
          const lines = readFileSync(predictionsFile, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
          if (lines[0] !== "sample_id,pred,true") {
            artifactIssues.push("predictions.csv 表头必须为 sample_id,pred,true");
          }
          const badRows: number[] = [];
          const sampleIds = new Set<string>();
          predictionRows = lines.slice(1).flatMap((line, index) => {
            const parts = line.split(",");
            if (parts.length !== 3) {
              badRows.push(index + 2);
              return [];
            }
            const pred = Number(parts[1]);
            const truth = Number(parts[2]);
            const sampleId = parts[0]?.trim() ?? "";
            if (!sampleId || sampleIds.has(sampleId) || !Number.isFinite(pred) || pred < 0 || pred > 1 || !Number.isInteger(truth) || (truth !== 0 && truth !== 1)) {
              badRows.push(index + 2);
              return [];
            }
            sampleIds.add(sampleId);
            return [{ sampleId, pred, truth }];
          });
          if (badRows.length > 0) artifactIssues.push(`predictions.csv 第 ${badRows.join(",")} 行数据非法`);
          predictionsCheck.readable = true;
          predictionsCheck.valid = badRows.length === 0 && lines[0] === "sample_id,pred,true";
        } catch (error) {
          predictionsCheck.issue = `读取失败：${String(error)}`;
          predictionsCheck.valid = false;
          artifactIssues.push(predictionsCheck.issue);
        }
      }
      if (metrics && predictionRows.length !== metrics.n) {
        artifactIssues.push(`预测行数 ${predictionRows.length} 与 metrics.n ${metrics.n} 不一致`);
      }
      if (input && metrics) {
        if (input.samples !== metrics.n) artifactIssues.push(`input.samples ${input.samples} 与 metrics.n ${metrics.n} 不一致`);
        const expectedPass = metrics.auc >= input.aucMin && metrics.ci95[0] >= input.ciLowerMin;
        if (gates && gates.pass !== expectedPass) {
          artifactIssues.push("gates.pass 与 input 阈值和 metrics 不一致");
        }
        if (gates && gates.pass && gates.reasons.length > 0) {
          artifactIssues.push("gates.pass=true 时 reasons 必须为空");
        }
        if (gates && !gates.pass && gates.reasons.length === 0) {
          artifactIssues.push("gates.pass=false 时 reasons 不能为空");
        }
      }
      if (metrics && predictionRows.length > 0) {
        const derived = aggregateMetrics(
          predictionRows.map((row) => row.pred),
          predictionRows.map((row) => row.truth),
        );
        for (const key of ["auc", "accuracy", "f1"] as const) {
          if (Math.abs(derived[key] - metrics[key]) > 0.0005) {
            artifactIssues.push(`metrics.${key} 与 predictions.csv 重算值不一致`);
          }
        }
      }
      const artifact: ExperimentArtifact = {
        id,
        directory: this.relativePath(dir),
        inputPath,
        metricsPath,
        predictionsPath,
        input,
        metrics,
        gates,
        predictionCount: predictionRows.length,
        predictionSample: predictionRows.slice(0, predictionSampleSize),
        valid: artifactIssues.length === 0,
        issues: artifactIssues,
      };
      for (const issue of artifactIssues) issues.push(`实验 ${id}: ${issue}`);
      return artifact;
    });
  }

  private parseMetrics(value: unknown, issues: string[]): ExperimentMetrics | null {
    if (!value || typeof value !== "object") {
      issues.push("metrics 字段缺失");
      return null;
    }
    const raw = value as Record<string, unknown>;
    const ci95 = raw.ci95;
    if (
      typeof raw.auc !== "number" || !Number.isFinite(raw.auc) || raw.auc < 0 || raw.auc > 1 ||
      typeof raw.accuracy !== "number" || !Number.isFinite(raw.accuracy) ||
      raw.accuracy < 0 || raw.accuracy > 1 ||
      typeof raw.f1 !== "number" || !Number.isFinite(raw.f1) || raw.f1 < 0 || raw.f1 > 1 ||
      !Array.isArray(ci95) || ci95.length !== 2 || !ci95.every((x) => typeof x === "number" && Number.isFinite(x)) ||
      (ci95[0] as number) < 0 || (ci95[1] as number) > 1 || (ci95[0] as number) > (ci95[1] as number) ||
      typeof raw.n !== "number" || !Number.isInteger(raw.n) || raw.n < 2
    ) {
      issues.push("metrics 字段不完整或类型非法");
      return null;
    }
    return {
      auc: raw.auc,
      ci95: [ci95[0] as number, ci95[1] as number],
      accuracy: raw.accuracy,
      f1: raw.f1,
      n: raw.n,
    };
  }

  private parseGates(value: unknown, issues: string[]): GateResult | null {
    if (!value || typeof value !== "object") {
      issues.push("gates 字段缺失");
      return null;
    }
    const raw = value as Record<string, unknown>;
    if (typeof raw.pass !== "boolean" || !Array.isArray(raw.reasons) || !raw.reasons.every((reason) => typeof reason === "string")) {
      issues.push("gates 字段不完整或类型非法");
      return null;
    }
    return { pass: raw.pass, reasons: raw.reasons as string[] };
  }

  private parseExperimentInput(value: unknown, id: string, issues: string[]): ExperimentInput | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      issues.push("input.json 顶层必须是对象");
      return null;
    }
    const raw = value as Record<string, unknown>;
    const seed = raw.seed;
    const samples = raw.samples;
    const iterations = raw.iterations;
    const aucMin = raw.aucMin;
    const ciLowerMin = raw.ciLowerMin;
    const numeric = ["seed", "samples", "iterations", "aucMin", "ciLowerMin"] as const;
    if (
      raw.id !== id ||
      numeric.some((key) => typeof raw[key] !== "number" || !Number.isFinite(raw[key])) ||
      typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      typeof samples !== "number" || !Number.isInteger(samples) || samples < 2 ||
      typeof iterations !== "number" || !Number.isInteger(iterations) || iterations < 1 ||
      typeof aucMin !== "number" || aucMin < 0 || aucMin > 1 ||
      typeof ciLowerMin !== "number" || ciLowerMin < 0 || ciLowerMin > 1
    ) {
      issues.push("input.json 字段不完整或类型非法");
      return null;
    }
    return {
      id,
      seed,
      samples,
      iterations,
      aucMin,
      ciLowerMin,
    };
  }

  private appendLine(file: string, obj: unknown): void {
    this.withLock(`append-${path.basename(file)}`, () => {
      this.ensureDir();
      appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
    });
  }

  private appendLineText(file: string, line: string): void {
    this.withLock(`append-${path.basename(file)}`, () => {
      this.ensureDir();
      appendFileSync(file, line + "\n", "utf8");
    });
  }

  private readLines(file: string, limit?: number): string[] {
    if (!existsSync(file)) return [];
    const raw = readFileSync(file, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    return limit === undefined ? lines : lines.slice(-limit);
  }

  private parseJson(line: string): Record<string, unknown> | null {
    return this.parseLine<Record<string, unknown>>(line);
  }

  private parseLine<T>(line: string): T | null {
    try {
      return JSON.parse(line) as T;
    } catch {
      // 容错：跳过坏行
      return null;
    }
  }

  private writeJsonAtomic(file: string, value: unknown): void {
    writeJsonAtomic(file, value);
  }

  /** 进程间状态锁：mkdir/open 的排他创建保证同一 store 内读改写串行。 */
  private withStateLock<T>(fn: () => T): T {
    return this.withLock("state", fn);
  }

  /**
   * 使用独占锁文件保护跨进程写入。
   * 锁超过 5 分钟视为陈旧，避免进程异常退出后永久阻塞后续运行。
   */
  private withLock<T>(name: string, fn: () => T): T {
    if (this.heldLocks.has(name)) return fn();
    this.ensureDir();
    const lockFile = this.filePath(`.${name}.lock`);
    const deadline = Date.now() + 30_000;
    const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
    let acquired = false;

    while (!acquired) {
      try {
        const fd = openSync(lockFile, "wx");
        closeSync(fd);
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Windows 上争抢刚被创建/删除的锁文件会返回 EPERM/EACCES（而非 EEXIST），
        // 必须同样视为"被占用"并重试；否则并发写会直接抛错、整个操作失败。
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw err;
        try {
          const ageMs = Date.now() - statSync(lockFile).mtimeMs;
          if (ageMs > 5 * 60_000) {
            unlinkSync(lockFile);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`store lock timeout: ${name}`);
        }
        Atomics.wait(waitBuffer, 0, 0, 10);
      }
    }

    this.heldLocks.add(name);
    try {
      return fn();
    } finally {
      this.heldLocks.delete(name);
      // 清理是尽力而为：Windows 上文件可能短暂不可删，此时不能让成功完成的写入反而报错；
      // 残留的锁文件由 5 分钟陈旧判定兜底回收。
      try {
        if (existsSync(lockFile)) unlinkSync(lockFile);
      } catch {
        /* ignore cleanup failure */
      }
    }
  }

  private readJsonArray<T>(file: string): T[] {
    if (!existsSync(file)) return [];
    const parsed = this.parseJson(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  }

  private safeSegment(id: string): string {
    const segment = id.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!segment || segment === "." || segment === "..") {
      throw new RuntimeError("INVALID_INPUT", `非法标识：${id}`);
    }
    return segment;
  }

  private parseJsonlFile<T>(file: string): T[] {
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => this.parseLine<T>(line))
      .filter((item): item is T => item !== null);
  }
}
