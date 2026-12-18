# 项目初始化与双工作模式（日常 Work / 科研 Work）实施计划（期 1）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 主页双卡片进入「日常 Work / 科研 Work」两套独立工作流；科研 Work 用 3–30 轮主动提问把模糊想法收敛为项目纲领，确认后创建项目（workspace + `charter.md` / `charter.json`）。

**Architecture:** 后端在 `agent-session.ts` 的会话分流中新增第三条路径 `project_init`，状态机与纲领渲染放在新模块 `project-init.ts`（纯逻辑，可单测），状态持久化在 `Session.init` 字段（经既有 `store.upsertSession` 自动落盘）。前端在 `WorkbenchShell.vue` 主页放两张卡片，`workspace.ts` store 增加工作模式与模式过滤，初始化会话视图新增 `ProjectInitPanel.vue`。

**Tech Stack:** Node/TypeScript（runtime，vitest）、Vue 3 + Pinia（web，vitest + happy-dom），RPC `POST /rpc`，SSE `agent.turn.stream`。

**依据文档：** `docs/superpowers/specs/2026-09-18-project-init-design.md`

**执行约定：** 若主 worktree 被并发占用，按 `AGENTS.md` 先进入隔离 worktree（`.worktrees/project-init`）；所有测试使用隔离 store（`mkdtempSync` + `loadConfig({ storeDir })`），禁写生产 `runtime/store`。

---

## 文件结构

| 文件 | 责任 |
| --- | --- |
| `runtime/src/swarm/project-init.ts`（新建） | 六维 gap、状态迁移、提问/起草提示词、纲领解析与 markdown 渲染（纯函数） |
| `runtime/src/swarm/types.ts`（修改） | `SessionMode` 增 `project_init`；新增初始化与纲领类型；`Session.init` 字段 |
| `runtime/src/swarm/agent-session.ts`（修改） | `create` 支持模式与默认 planner 预设；分流第三条路径；`handleProjectInit`；`retrieveInitSources`；`confirmProjectInit`；`requestCharterDraft` |
| `runtime/src/server.ts`（修改） | `agent.session.create` 透传 `mode`；新增 `project.init.draft`、`project.init.confirm` |
| `runtime/src/workspace/manager.ts`（修改） | `writeProjectCharter`：把纲领写入项目目录 |
| `web/src/stores/workspace.ts`（修改） | `workMode`、模式过滤、科研会话创建、`sessionInit` 投影、`confirmCharter`/`requestDraft` |
| `web/src/components/WorkbenchShell.vue`（修改） | 主页双卡片、侧栏模式切换、初始化视图挂载 |
| `web/src/components/ProjectInitPanel.vue`（新建） | 状态条 + 提问卡（含来源）+ 纲领确认卡 |

---

### Task 1: 状态机纯逻辑模块与类型

**Files:**
- Create: `runtime/src/swarm/project-init.ts`
- Modify: `runtime/src/swarm/types.ts`（`SessionMode` 行 331；`Session` 行 386-410）
- Test: `runtime/tests/project-init.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `runtime/tests/project-init.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import {
  PROJECT_INIT_DIMENSIONS,
  PROJECT_INIT_MAX_TURNS,
  PROJECT_INIT_MIN_TURNS,
  askDimension,
  charterPrompt,
  createProjectInit,
  isConverged,
  nextDimension,
  parseCharter,
  questionPrompt,
  recordAnswer,
} from "../src/swarm/project-init";

const AT = "2026-09-18T00:00:00.000Z";

describe("项目初始化状态机", () => {
  it("六维按序提问，全部作答后收敛", () => {
    let state = createProjectInit();
    expect(state.phase).toBe("collecting");
    expect(state.idea).toBe("");
    expect(nextDimension(state)).toBe("goal");

    for (const dimension of PROJECT_INIT_DIMENSIONS.map((item) => item.key)) {
      expect(nextDimension(state)).toBe(dimension);
      state = askDimension(state, dimension, `问题-${dimension}`, [], AT);
      expect(state.phase).toBe("questioning");
      expect(state.pending?.dimension).toBe(dimension);
      state = recordAnswer(state, `回答-${dimension}`, AT);
      expect(state.pending).toBeNull();
    }

    expect(nextDimension(state)).toBeNull();
    expect(isConverged(state)).toBe(true);
    expect(state.entries).toHaveLength(PROJECT_INIT_DIMENSIONS.length);
    expect(PROJECT_INIT_MIN_TURNS).toBe(3);
    expect(PROJECT_INIT_MAX_TURNS).toBe(30);
  });

  it("提问与起草提示词带想法、维度与已确认信息", () => {
    const question = questionPrompt("goal", "做一个科研蜂群", ["knowledge:kb-1"]);
    expect(question).toContain("做一个科研蜂群");
    expect(question).toContain("目标与价值");
    expect(question).toContain("knowledge:kb-1");

    const prompt = charterPrompt("做一个科研蜂群", [
      { dimension: "goal", question: "目标", answer: "跑通闭环", sources: [], askedAt: AT, answeredAt: AT },
    ]);
    expect(prompt).toContain("跑通闭环");
    expect(prompt).toContain("\"acceptance\"");
  });

  it("解析模型 JSON 渲染七章 markdown，解析失败时用问答兜底", () => {
    const entries = [
      { dimension: "goal" as const, question: "目标", answer: "跑通闭环", sources: ["knowledge:kb-1"], askedAt: AT, answeredAt: AT },
    ];
    const ok = parseCharter(
      '```json\n{"title":"蜂群","goals":[{"name":"闭环","phase":"M1","milestones":["单团队跑通"]}],"scope":["初始化"],"acceptance":["能创建项目"],"budget":{"resources":["本机"],"limits":["并发≤4"]},"risks":["上下文丢失"],"milestones":["M1"],"sources":[]}\n```',
      entries,
      AT,
    );
    expect(ok.json.title).toBe("蜂群");
    expect(ok.json.sources).toEqual(["knowledge:kb-1"]);
    expect(ok.markdown).toContain("## 目标与价值");
    expect(ok.markdown).toContain("- 闭环（M1）");
    expect(ok.markdown).toContain("限制：并发≤4");
    expect(ok.markdown).toContain("## 来源");
    expect(ok.version).toBe(1);

    const fallback = parseCharter("模型这次没有给出 JSON", entries, AT);
    expect(fallback.json.title).toBe("未命名项目");
    expect(fallback.markdown).toContain("## 验收标准");
    expect(fallback.json.sources).toEqual(["knowledge:kb-1"]);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd runtime && npx vitest run tests/project-init.test.ts`
Expected: FAIL — `Failed to resolve import "../src/swarm/project-init"`

- [ ] **Step 3: 扩展类型**

`runtime/src/swarm/types.ts` 行 331 就地替换：

```ts
export type SessionMode = "general" | "research" | "project_init";
```

紧随其后新增：

```ts
/** 项目初始化的六维信息缺口。 */
export type ProjectInitDimension = "goal" | "scope" | "acceptance" | "budget" | "risk" | "milestone";

/** 项目初始化状态机的阶段。 */
export type ProjectInitPhase = "collecting" | "questioning" | "drafting_charter" | "awaiting_approval" | "created";

export interface ProjectInitEntry {
  dimension: ProjectInitDimension;
  question: string;
  answer: string;
  sources: string[];
  askedAt: string;
  answeredAt: string;
}

export interface ProjectCharter {
  version: number;
  markdown: string;
  json: Record<string, unknown>;
  draftedAt: string;
  confirmedAt?: string;
}

export interface ProjectInitState {
  phase: ProjectInitPhase;
  idea: string;
  entries: ProjectInitEntry[];
  pending: { dimension: ProjectInitDimension; question: string; sources: string[]; askedAt: string } | null;
  charter: ProjectCharter | null;
}
```

`Session` 接口（行 386-410）在 `pendingClarification?: string[];` 之后新增：

```ts
  /** 项目初始化状态机（mode = "project_init"）。 */
  init?: ProjectInitState;
```

- [ ] **Step 4: 实现状态机模块**

创建 `runtime/src/swarm/project-init.ts`：

```ts
import type { ProjectCharter, ProjectInitDimension, ProjectInitEntry, ProjectInitState } from "./types.ts";

/** 六维信息缺口：按此顺序逐维提问。 */
export const PROJECT_INIT_DIMENSIONS: readonly { key: ProjectInitDimension; label: string }[] = [
  { key: "goal", label: "目标与价值" },
  { key: "scope", label: "scope 边界" },
  { key: "acceptance", label: "验收标准" },
  { key: "budget", label: "资源与预算" },
  { key: "risk", label: "风险与坑" },
  { key: "milestone", label: "里程碑与来源" },
];

export const PROJECT_INIT_MIN_TURNS = 3;
export const PROJECT_INIT_MAX_TURNS = 30;

/** 纲领七章：charter.json 的键与 charter.md 的小节标题。 */
const CHARTER_SECTIONS: readonly { key: string; title: string }[] = [
  { key: "goals", title: "目标与价值" },
  { key: "scope", title: "scope" },
  { key: "acceptance", title: "验收标准" },
  { key: "budget", title: "资源预算" },
  { key: "risks", title: "踩坑与风险" },
  { key: "milestones", title: "里程碑" },
  { key: "sources", title: "来源" },
];

export function createProjectInit(): ProjectInitState {
  return { phase: "collecting", idea: "", entries: [], pending: null, charter: null };
}

/** 下一维待问的缺口；null 表示六维已问全。 */
export function nextDimension(state: ProjectInitState): ProjectInitDimension | null {
  const asked = new Set(state.entries.map((entry) => entry.dimension));
  return PROJECT_INIT_DIMENSIONS.find((dimension) => !asked.has(dimension.key))?.key ?? null;
}

export function askDimension(
  state: ProjectInitState,
  dimension: ProjectInitDimension,
  question: string,
  sources: string[],
  askedAt: string,
): ProjectInitState {
  return { ...state, phase: "questioning", pending: { dimension, question, sources, askedAt } };
}

/** 记录一次作答：写入条目并清空 pending。 */
export function recordAnswer(state: ProjectInitState, answer: string, answeredAt: string): ProjectInitState {
  if (!state.pending) return state;
  const entry: ProjectInitEntry = { ...state.pending, answer, answeredAt };
  return { ...state, entries: [...state.entries, entry], pending: null };
}

/** 六维清空才算收敛；轮次下限与上限由 plan 层把关。 */
export function isConverged(state: ProjectInitState): boolean {
  return nextDimension(state) === null && state.entries.length >= PROJECT_INIT_MIN_TURNS;
}

/** 单维提问提示词：只问这一个维度，允许给出候选方向。 */
export function questionPrompt(dimension: ProjectInitDimension, idea: string, sources: string[]): string {
  const label = PROJECT_INIT_DIMENSIONS.find((item) => item.key === dimension)?.label ?? dimension;
  const context = sources.length > 0 ? `可参考的已有经验：${sources.join("、")}。` : "";
  return [
    `项目想法：${idea}`,
    `现在只针对「${label}」提出一个聚焦问题，消除人的想法与 AI 目标之间的 gap。${context}`,
    "只输出一个问题本身，不要输出其它内容；问题要具体、可回答，必要时给出 2-3 个候选方向供选择。",
  ].join("\n");
}

/** 起草提示词：要求模型只输出 JSON，字段与 charter.json 对齐。 */
export function charterPrompt(idea: string, entries: ProjectInitEntry[], feedback = ""): string {
  const answers = entries.map((entry) => `- ${entry.dimension}：${entry.answer}`).join("\n");
  return [
    `项目想法：${idea}`,
    "已确认的信息：",
    answers,
    ...(feedback.trim() === "" ? [] : [`上一版纲领的修改意见：${feedback}`]),
    "请输出项目纲领，只输出一个 JSON 对象，字段：",
    '{"title": string, "goals": [{"name": string, "phase": string, "milestones": string[]}], "scope": string[], "acceptance": string[], "budget": {"resources": string[], "limits": string[]}, "risks": string[], "milestones": string[], "sources": string[]}',
    "不要输出 JSON 之外的任何文本。",
  ].join("\n");
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
}

/** 解析模型输出；JSON 缺失或损坏时用已收集的问答兜底。 */
export function parseCharter(raw: string, entries: ProjectInitEntry[], draftedAt: string): ProjectCharter {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  let parsed: Record<string, unknown> = {};
  if (start >= 0 && end > start) {
    try {
      parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  const sources = asStringArray(parsed.sources);
  const json: Record<string, unknown> = {
    title: typeof parsed.title === "string" && parsed.title.trim() !== "" ? parsed.title : "未命名项目",
    goals: Array.isArray(parsed.goals) ? parsed.goals : [],
    scope: asStringArray(parsed.scope),
    acceptance: asStringArray(parsed.acceptance),
    budget: parsed.budget && typeof parsed.budget === "object" ? parsed.budget : {},
    risks: asStringArray(parsed.risks),
    milestones: asStringArray(parsed.milestones),
    sources: sources.length > 0 ? sources : [...new Set(entries.flatMap((entry) => entry.sources))],
  };
  return { version: 1, json, markdown: renderCharterMarkdown(json), draftedAt };
}

export function renderCharterMarkdown(json: Record<string, unknown>): string {
  const title = typeof json.title === "string" ? json.title : "未命名项目";
  const lines: string[] = [`# ${title} 项目纲领`, ""];
  for (const section of CHARTER_SECTIONS) {
    lines.push(`## ${section.title}`, "");
    const value = json[section.key];
    if (section.key === "goals") {
      const goals = Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
      for (const goal of goals) {
        const name = typeof goal.name === "string" ? goal.name : "未命名目标";
        const phase = typeof goal.phase === "string" ? `（${goal.phase}）` : "";
        lines.push(`- ${name}${phase}`);
        for (const milestone of asStringArray(goal.milestones)) lines.push(`  - 里程碑：${milestone}`);
      }
    } else if (section.key === "budget") {
      const budget = (value ?? {}) as Record<string, unknown>;
      const items = [
        ...asStringArray(budget.resources),
        ...asStringArray(budget.limits).map((limit) => `限制：${limit}`),
      ];
      for (const item of items) lines.push(`- ${item}`);
    } else {
      for (const item of asStringArray(value)) lines.push(`- ${item}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
```

- [ ] **Step 5: 运行测试确认通过**

Run: `cd runtime && npx vitest run tests/project-init.test.ts`
Expected: PASS（3 passed）

- [ ] **Step 6: 提交**

```bash
git add runtime/src/swarm/project-init.ts runtime/src/swarm/types.ts runtime/tests/project-init.test.ts
git commit -m "feat(swarm): 项目初始化状态机与纲领渲染"
```

---

### Task 2: 会话创建支持 project_init 模式

**Files:**
- Modify: `runtime/src/swarm/agent-session.ts`（`create()` 行 432-494）
- Modify: `runtime/src/server.ts`（`agent.session.create` 行 374-390）
- Test: `runtime/tests/project-init-session.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `runtime/tests/project-init-session.test.ts`：

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server";
import { TEST_API_KEY } from "./helpers/test-values";

const realFetch = globalThis.fetch;
let dir = "";
let handle: ServerHandle;

async function rpc(method: string, params: unknown) {
  const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
}

describe("项目初始化会话创建", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-project-init-"));
    resetResearchServices();
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("mode=project_init 会初始化状态机并默认 planner 预设", async () => {
    const created = await rpc("agent.session.create", { mode: "project_init", title: "新项目" });
    expect(created.ok).toBe(true);
    const session = created.result?.session as Record<string, unknown>;
    expect(session.mode).toBe("project_init");
    expect(session.presetId).toBe("planner");
    expect((session.init as Record<string, unknown>).phase).toBe("collecting");
    expect((session.init as Record<string, unknown>).entries).toEqual([]);
  });

  it("缺省创建仍是 general 模式", async () => {
    const created = await rpc("agent.session.create", {});
    expect((created.result?.session as Record<string, unknown>).mode).toBe("general");
    expect((created.result?.session as Record<string, unknown>).init).toBeUndefined();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd runtime && npx vitest run tests/project-init-session.test.ts`
Expected: FAIL — `expected "general" to be "project_init"`

- [ ] **Step 3: 扩展会话创建**

`runtime/src/swarm/agent-session.ts`：

1) 顶部导入区新增：

```ts
import { createProjectInit } from "./project-init.ts";
```

2) `create()` 入参（行 432-443）在 `approval?: string;` 之后新增 `mode?: SessionMode;`。

3) `create()` 内 `const preset = resolveAgentPreset(input.presetId);`（行 467）替换为：

```ts
    const mode: SessionMode =
      input.mode === "project_init" || input.mode === "research" ? input.mode : "general";
    const preset = resolveAgentPreset(input.presetId ?? (mode === "project_init" ? "planner" : undefined));
```

4) 会话字面量（行 473-485）中 `mode: "general",` 替换为 `mode,`，并在 `...(workspace ? { ... } : {}),` 之后新增：

```ts
      ...(mode === "project_init" ? { init: createProjectInit() } : {}),
```

- [ ] **Step 4: 透传 RPC 参数**

`runtime/src/server.ts` `agent.session.create`（行 374-390）在 `const approval = ...` 之后新增：

```ts
    const mode = p.mode === "project_init" || p.mode === "research" ? p.mode : undefined;
```

并在 `services.sessions.create({ ... })` 的展开参数中新增：

```ts
      ...(mode === undefined ? {} : { mode }),
```

- [ ] **Step 5: 运行测试确认通过**

Run: `cd runtime && npx vitest run tests/project-init-session.test.ts`
Expected: PASS（2 passed）

- [ ] **Step 6: 提交**

```bash
git add runtime/src/swarm/agent-session.ts runtime/src/server.ts runtime/tests/project-init-session.test.ts
git commit -m "feat(swarm): 会话创建支持 project_init 模式"
```

---

### Task 3: 分流与提问轮次（handleProjectInit）

**Files:**
- Modify: `runtime/src/swarm/agent-session.ts`（`process()` 行 849-853 分流；新增 `handleProjectInit`、`retrieveInitSources`）
- Test: `runtime/tests/project-init-flow.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `runtime/tests/project-init-flow.test.ts`（harness 与 Task 2 相同，额外 stub LLM）：

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config";
import { resetResearchServices, startServer, type ServerHandle } from "../src/server";
import { TEST_API_KEY } from "./helpers/test-values";

const realFetch = globalThis.fetch;
let dir = "";
let handle: ServerHandle;

async function rpc(method: string, params: unknown) {
  const response = await realFetch(`http://127.0.0.1:${handle.port}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  return (await response.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function initState(sessionId: string): Promise<Record<string, unknown>> {
  const view = await rpc("agent.session.get", { sessionId });
  const session = view.result?.session as Record<string, unknown>;
  return session.init as Record<string, unknown>;
}

describe("项目初始化提问轮次", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cordis-project-flow-"));
    resetResearchServices();
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : (input as Request).url);
      if (url.includes("/chat/completions")) {
        return { ok: true, text: async () => "", json: async () => ({ choices: [{ message: { content: "这一轮的问题：请描述目标。" } }] }) };
      }
      return await realFetch(input as RequestInfo, init);
    }));
    handle = await startServer({
      port: 0,
      cfg: loadConfig({
        storeDir: path.join(dir, "store"),
        agentWorkspaceRoot: path.join(dir, "workspaces"),
        deepseekApiKey: TEST_API_KEY,
        sessionStreaming: false,
        hosts: [{ id: "local", kind: "local", sshTarget: "", workspaceRoot: path.join(dir, "jobs"), maxConcurrentJobs: 2 }],
      }),
    });
  });

  afterEach(async () => {
    await handle.close();
    resetResearchServices();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("首条想法进入 questioning，逐维提问并在六答后给出纲领草稿", async () => {
    const created = await rpc("agent.session.create", { mode: "project_init", title: "蜂群项目" });
    const sessionId = (created.result?.session as Record<string, unknown>).id as string;

    await rpc("agent.message.send", { sessionId, text: "我想做一个科研蜂群系统", clientRequestId: "c1" });
    await waitFor(async () => (await initState(sessionId)).phase === "questioning");
    const first = await initState(sessionId);
    expect((first.pending as Record<string, unknown>).dimension).toBe("goal");
    expect((first.idea as string)).toContain("科研蜂群");

    for (const dimension of ["goal", "scope", "acceptance", "budget", "risk", "milestone"]) {
      const before = await initState(sessionId);
      expect((before.pending as Record<string, unknown>).dimension).toBe(dimension);
      await rpc("agent.message.send", { sessionId, text: `${dimension} 的回答`, clientRequestId: `a-${dimension}` });
      await waitFor(async () => {
        const state = await initState(sessionId);
        return state.pending === null || (state.pending as Record<string, unknown>).dimension !== dimension;
      });
    }

    await waitFor(async () => (await initState(sessionId)).phase === "awaiting_approval");
    const final = await initState(sessionId);
    const charter = final.charter as Record<string, unknown>;
    expect((charter.json as Record<string, unknown>).title).toBe("未命名项目");
    expect(charter.markdown as string).toContain("## 目标与价值");
    expect(final.entries as unknown[]).toHaveLength(6);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd runtime && npx vitest run tests/project-init-flow.test.ts`
Expected: FAIL — 首条想法后 `phase` 仍为 `collecting`

- [ ] **Step 3: 新增分流分支**

`runtime/src/swarm/agent-session.ts` `process()`（行 849-853）替换为：

```ts
        const initPhase = latest.mode === "project_init" ? latest.init?.phase : undefined;
        if (latest.mode === "project_init" && initPhase !== "created") {
          await this.handleProjectInit(latest, userMessages.map((message) => message.content));
        } else if (latest.mode === "research" || latest.teamId) {
          await this.handleResearch(latest, userMessages.map((message) => message.content));
        } else {
          await this.handleGeneral(latest, userMessages.map((message) => message.content));
        }
```

- [ ] **Step 4: 实现提问轮次**

`runtime/src/swarm/agent-session.ts` 顶部导入区补充：

```ts
import {
  PROJECT_INIT_MAX_TURNS,
  askDimension,
  charterPrompt,
  createProjectInit,
  nextDimension,
  parseCharter,
  questionPrompt,
  recordAnswer,
} from "./project-init.ts";
```

在 `handleGeneral` 之前新增两个方法（轮次生命周期与 `handleGeneral` 行 916-920、1017-1020 保持同一写法）：

```ts
  /**
   * 项目初始化：首条消息记想法并问第一维；其后逐维记录作答，
   * 六维收敛或达到轮次上限时起草纲领。
   */
  private async handleProjectInit(session: Session, inputs: string[]): Promise<void> {
    this.store.addSessionStats(session.id, { turns: inputs.length });
    const preset = resolveAgentPreset(this.store.readSession(session.id)?.presetId ?? session.presetId);
    const current = this.store.readSession(session.id) ?? session;
    let state = current.init ?? createProjectInit();
    const text = inputs.join("\n").trim();

    if (state.phase === "collecting") {
      state = { ...state, idea: text };
    } else if (state.phase === "questioning" && state.pending) {
      state = recordAnswer(state, text, new Date().toISOString());
    } else if (state.phase === "awaiting_approval") {
      this.persistInit(session.id, { ...state, charter: null });
      await this.draftCharter(session, { ...state, phase: "drafting_charter", charter: null }, text);
      return;
    } else {
      this.appendStatus(session.id, "纲领草稿已生成，请在确认卡中选择「确认」或「要求修改」。");
      return;
    }

    this.persistInit(session.id, state);

    if (!this.llm) {
      this.failures.set(session.id, "项目初始化未接入模型供应商");
      this.appendStatus(session.id, "项目初始化未接入模型供应商：请先在设置中选择可用供应商并确认 llm.status。");
      return;
    }

    const dimension = nextDimension(state);
    if (dimension === null || state.entries.length + 1 >= PROJECT_INIT_MAX_TURNS) {
      await this.draftCharter(session, state);
      return;
    }

    const target: ProjectInitDimension = dimension ?? "milestone";
    const sources = await this.retrieveInitSources(`${state.idea} ${target}`);
    const outcome = await this.runInitTurn(session, preset, questionPrompt(target, state.idea, sources));
    if (!outcome.ok) {
      this.failures.set(session.id, outcome.error ?? "提问失败");
      this.appendStatus(session.id, `提问失败：${outcome.error ?? "未知原因"}`);
      return;
    }
    this.appendMessage(session.id, "assistant", outcome.content);
    this.persistInit(session.id, askDimension(state, target, outcome.content, sources, new Date().toISOString()));
  }

  /** 起草纲领草稿并转入待确认。 */
  private async draftCharter(session: Session, state: ProjectInitState, feedback = ""): Promise<void> {
    if (!this.llm) {
      this.failures.set(session.id, "项目初始化未接入模型供应商");
      this.appendStatus(session.id, "项目初始化未接入模型供应商：请先在设置中选择可用供应商并确认 llm.status。");
      return;
    }
    const preset = resolveAgentPreset(this.store.readSession(session.id)?.presetId ?? session.presetId);
    const outcome = await this.runInitTurn(session, preset, charterPrompt(state.idea, state.entries, feedback));
    if (!outcome.ok) {
      this.failures.set(session.id, outcome.error ?? "纲领生成失败");
      this.appendStatus(session.id, `纲领生成失败：${outcome.error ?? "未知原因"}`);
      return;
    }
    const charter = parseCharter(outcome.content, state.entries, new Date().toISOString());
    this.persistInit(session.id, { ...state, phase: "awaiting_approval", charter });
    this.appendMessage(session.id, "assistant", `纲领草稿已生成，请确认或提出修改意见。\n\n${charter.markdown}`);
  }

  /** 单轮初始化 LLM 调用：轮次生命周期与 handleGeneral 一致。 */
  private async runInitTurn(
    session: Session,
    preset: AgentPreset,
    userPrompt: string,
  ): Promise<{ ok: boolean; content: string; error?: string }> {
    const controller = new AbortController();
    this.controllers.set(session.id, controller);
    const turnId = shortId("turn");
    const messageId = shortId("msg");
    this.beginTurn(session.id);
    try {
      return await this.streamRound({
        session,
        tools: [],
        messages: [
          { role: "system", content: preset.systemPrompt },
          { role: "user", content: userPrompt },
        ],
        signal: controller.signal,
        turnId,
        messageId,
      });
    } finally {
      this.controllers.delete(session.id);
      this.endTurn(session.id);
    }
  }

  /** 初始化状态落盘：读最新会话后仅覆盖 init 字段。 */
  private persistInit(sessionId: string, init: ProjectInitState): void {
    const current = this.store.readSession(sessionId);
    if (!current) return;
    this.store.upsertSession({ ...current, init, updatedAt: new Date().toISOString() });
  }

  /** 初始化检索：经能力注册表做知识库词面匹配，失败不阻断提问。 */
  private async retrieveInitSources(query: string): Promise<string[]> {
    const registry = this.registry;
    if (!registry || query.trim() === "") return [];
    try {
      if (!registry.isMounted("kb-engine")) await registry.mount("kb-engine");
      const match = (await registry.call("kb.engine.match", [query])) as { hit?: boolean; id?: string; title?: string };
      return match?.hit ? [`knowledge:${match.id ?? "hit"}${match.title ? `:${match.title}` : ""}`] : [];
    } catch {
      return [];
    }
  }
```

同时补充导入：`import type { AgentPreset } from "./presets.ts";`（若文件已有等价导入则不重复）、`import type { ProjectInitDimension, ProjectInitState } from "./types.ts";`（并入既有 types 导入）。

`this.controllers` 若与既有命名不同，改用 `handleGeneral` 行 916-920 使用的同一容器与清理方式。

- [ ] **Step 5: 运行测试确认通过**

Run: `cd runtime && npx vitest run tests/project-init-flow.test.ts`
Expected: PASS（1 passed）

- [ ] **Step 6: 回归既有会话测试**

Run: `cd runtime && npx vitest run tests/agent-session.test.ts tests/agent-presets.test.ts`
Expected: PASS（全部通过）

- [ ] **Step 7: 提交**

```bash
git add runtime/src/swarm/agent-session.ts runtime/tests/project-init-flow.test.ts
git commit -m "feat(swarm): 项目初始化分流与逐维提问"
```

---

### Task 4: 纲领确认与项目创建（workspace + charter 落盘）

**Files:**
- Modify: `runtime/src/workspace/manager.ts`（新增 `writeProjectCharter`）
- Modify: `runtime/src/swarm/agent-session.ts`（新增 `confirmProjectInit`、`requestCharterDraft`）
- Modify: `runtime/src/server.ts`（新增 `project.init.draft`、`project.init.confirm`）
- Test: `runtime/tests/project-init-confirm.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `runtime/tests/project-init-confirm.test.ts`（harness 与 Task 3 相同，LLM stub 的 `choices[0].message.content` 改为返回纲领 JSON）：

```ts
// 顶部导入与 harness 同 Task 3，仅将 LLM stub 内容替换为：
//   ({ choices: [{ message: { content: '{"title":"蜂群项目","goals":[{"name":"闭环","phase":"M1","milestones":["单团队跑通"]}],"scope":["初始化"],"acceptance":["能创建项目"],"budget":{"resources":["本机"],"limits":["并发≤4"]},"risks":["上下文丢失"],"milestones":["M1"],"sources":["knowledge:kb-1"]}' } }] })

it("确认纲领后创建项目并落盘 charter.md / charter.json", async () => {
  const created = await rpc("agent.session.create", { mode: "project_init", title: "蜂群项目" });
  const sessionId = (created.result?.session as Record<string, unknown>).id as string;

  await rpc("agent.message.send", { sessionId, text: "我想做一个科研蜂群系统", clientRequestId: "c1" });
  await waitFor(async () => (await initState(sessionId)).phase === "questioning");
  for (const dimension of ["goal", "scope", "acceptance", "budget", "risk", "milestone"]) {
    await rpc("agent.message.send", { sessionId, text: `${dimension} 回答`, clientRequestId: `a-${dimension}` });
    await waitFor(async () => {
      const state = await initState(sessionId);
      return state.pending === null || (state.pending as Record<string, unknown>).dimension !== dimension;
    });
  }
  await waitFor(async () => (await initState(sessionId)).phase === "awaiting_approval");

  const confirmed = await rpc("project.init.confirm", { sessionId });
  expect(confirmed.ok).toBe(true);
  const workspace = confirmed.result?.workspace as Record<string, unknown>;
  expect(workspace.name).toBe("蜂群项目");
  const session = confirmed.result?.session as Record<string, unknown>;
  expect((session.init as Record<string, unknown>).phase).toBe("created");
  expect(session.workspaceId).toBe(workspace.id);

  const { readFileSync } = await import("node:fs");
  const charterPath = path.join(workspace.path as string, "charter.md");
  const charterJsonPath = path.join(workspace.path as string, "charter.json");
  expect(readFileSync(charterPath, "utf8")).toContain("# 蜂群项目 项目纲领");
  expect(JSON.parse(readFileSync(charterJsonPath, "utf8"))).toMatchObject({ title: "蜂群项目" });

  const again = await rpc("project.init.confirm", { sessionId });
  expect(again.ok).toBe(false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd runtime && npx vitest run tests/project-init-confirm.test.ts`
Expected: FAIL — `project.init.confirm` 返回 `ok: false`（未注册方法）

- [ ] **Step 3: 实现纲领落盘**

`runtime/src/workspace/manager.ts` 在 `createWorkspace` 之后新增（导入区补 `writeFileSync`）：

```ts
/** 把项目纲领写入 workspace 目录：charter.md 与 charter.json。 */
export function writeProjectCharter(
  workspaceId: string,
  markdown: string,
  json: Record<string, unknown>,
  cfg: RuntimeConfig = loadConfig(),
): WorkspaceRecord {
  const record = listWorkspaces(cfg).find((item) => item.id === workspaceId);
  if (!record) throw new Error(`工作区不存在：${workspaceId}`);
  if (!existsSync(record.path)) throw new Error(`工作区目录不存在：${record.path}`);
  writeFileSync(path.join(record.path, "charter.md"), markdown, "utf8");
  writeJsonAtomic(path.join(record.path, "charter.json"), json);
  return record;
}
```

- [ ] **Step 4: 实现确认与主动起草**

`runtime/src/swarm/agent-session.ts` 导入区补 `createWorkspace, writeProjectCharter`（来自 `../workspace/manager.ts`），并在 `retrieveInitSources` 之后新增：

```ts
  /** 用户确认纲领：创建项目并把会话挂入项目。 */
  async confirmProjectInit(sessionId: string): Promise<{ session: Session; workspace: WorkspaceRecord }> {
    const session = this.store.readSession(sessionId);
    if (!session || session.mode !== "project_init") {
      throw new RuntimeError("NOT_FOUND", `项目初始化会话不存在：${sessionId}`);
    }
    const state = session.init ?? createProjectInit();
    if (state.phase !== "awaiting_approval" || !state.charter) {
      throw new RuntimeError("INVALID_INPUT", "纲领尚未生成，无法确认");
    }
    const title =
      typeof state.charter.json.title === "string" && state.charter.json.title.trim() !== ""
        ? state.charter.json.title.trim()
        : session.title;
    const workspace = createWorkspace(title, this.cfg);
    writeProjectCharter(workspace.id, state.charter.markdown, state.charter.json, this.cfg);
    const confirmedAt = new Date().toISOString();
    const next: Session = {
      ...session,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      updatedAt: confirmedAt,
      init: { ...state, phase: "created", charter: { ...state.charter, confirmedAt } },
    };
    this.store.upsertSession(next);
    this.appendMessage(session.id, "assistant", `项目已创建：${workspace.name}（${workspace.path}），纲领已写入 charter.md 与 charter.json。`);
    return { session: next, workspace };
  }

  /** 用户主动要求生成纲领：跳过剩余提问直接起草。 */
  async requestCharterDraft(sessionId: string): Promise<void> {
    const session = this.store.readSession(sessionId);
    if (!session || session.mode !== "project_init") {
      throw new RuntimeError("NOT_FOUND", `项目初始化会话不存在：${sessionId}`);
    }
    const state = session.init ?? createProjectInit();
    if (state.phase === "created") throw new RuntimeError("INVALID_INPUT", "项目已创建，无需再次生成纲领");
    if (state.entries.length === 0) throw new RuntimeError("INVALID_INPUT", "请先描述项目想法，再生成纲领");
    if (this.processing.has(sessionId)) throw new RuntimeError("INVALID_INPUT", "当前轮次仍在处理中，请稍后再试");
    this.persistInit(sessionId, { ...state, phase: "drafting_charter" });
    await this.draftCharter(session, state);
  }
```

同时补导入 `import type { WorkspaceRecord } from "../workspace/manager.ts";`。

- [ ] **Step 5: 注册 RPC**

`runtime/src/server.ts` 的 `switch (method)` 内，`agent.message.send` case 之后新增：

```ts
      case "project.init.draft": {
        const sessionId = requireString(p, "sessionId", method);
        await services.sessions.requestCharterDraft(sessionId);
        return { ok: true };
      }

      case "project.init.confirm": {
        const sessionId = requireString(p, "sessionId", method);
        return services.sessions.confirmProjectInit(sessionId);
      }
```

- [ ] **Step 6: 运行测试确认通过**

Run: `cd runtime && npx vitest run tests/project-init-confirm.test.ts`
Expected: PASS（1 passed）

- [ ] **Step 7: 后端门禁**

Run: `cd runtime && npm run build && npx vitest run tests/project-init.test.ts tests/project-init-session.test.ts tests/project-init-flow.test.ts tests/project-init-confirm.test.ts`
Expected: 构建通过；4 个测试文件全部 PASS

- [ ] **Step 8: 提交**

```bash
git add runtime/src/workspace/manager.ts runtime/src/swarm/agent-session.ts runtime/src/server.ts runtime/tests/project-init-confirm.test.ts
git commit -m "feat(swarm): 纲领确认与项目创建"
```

---

### Task 5: 前端 store 的工作模式与隔离

**Files:**
- Modify: `web/src/stores/workspace.ts`（会话列表 L361、`ensureSession` L882-904、`applySessionView` L868）
- Test: `web/src/stores/__tests__/work-mode.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `web/src/stores/__tests__/work-mode.test.ts`：

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorkspace } from '../workspace';

function stubRpc(handler: (call: { method: string; params: Record<string, unknown> }) => { ok: boolean; result?: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    return { ok: true, json: async () => handler(body) } as unknown as Response;
  }));
}

describe('工作模式与隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('日常与科研各自过滤会话列表', async () => {
    stubRpc(() => ({
      ok: true,
      result: {
        sessions: [
          { id: 'sess-daily', title: '日常闲聊', mode: 'general', updatedAt: '2026-09-18T00:00:00.000Z', createdAt: '2026-09-18T00:00:00.000Z' },
          { id: 'sess-project', title: '蜂群项目', mode: 'project_init', updatedAt: '2026-09-18T00:00:00.000Z', createdAt: '2026-09-18T00:00:00.000Z' },
        ],
      },
    }));
    const ws = useWorkspace();
    await ws.loadHistory('');
    expect(ws.workMode).toBe('daily');
    expect(ws.visibleSessions.map((item) => item.id)).toEqual(['sess-daily']);

    ws.setWorkMode('research');
    expect(ws.visibleSessions.map((item) => item.id)).toEqual(['sess-project']);
  });

  it('科研模式创建会话带 project_init 与 planner 预设', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    stubRpc((call) => {
      calls.push(call);
      if (call.method === 'agent.session.create') {
        return { ok: true, result: { session: { id: 'sess-1', mode: 'project_init', init: { phase: 'collecting' } } } };
      }
      return { ok: true, result: {} };
    });
    const ws = useWorkspace();
    ws.setWorkMode('research');
    await ws.ensureSession();
    const create = calls.find((call) => call.method === 'agent.session.create');
    expect(create?.params.mode).toBe('project_init');
    expect(create?.params.presetId).toBe('planner');
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd web && npx vitest run src/stores/__tests__/work-mode.test.ts`
Expected: FAIL — `ws.setWorkMode is not a function`

- [ ] **Step 3: 实现模式状态与过滤**

`web/src/stores/workspace.ts` 在 `historySessions`（L361）附近新增：

```ts
  /** 当前工作模式：日常 Work 只看 general 会话，科研 Work 只看项目会话。 */
  const workMode = ref<'daily' | 'research'>('daily')
  const visibleSessions = computed(() =>
    historySessions.value.filter((item) =>
      workMode.value === 'research' ? item.mode !== 'general' : item.mode === 'general',
    ),
  )
  function setWorkMode(mode: 'daily' | 'research'): void {
    workMode.value = mode
  }
```

并在 store 的返回对象（`return { ... }`）中导出 `workMode`、`visibleSessions`、`setWorkMode`。

同时把 `HistorySession`（L215-234）的 `mode` 联合类型扩展为 `'general' | 'research' | 'project_init'`，后端此后会出现第三种模式。

- [ ] **Step 4: 创建会话带模式**

`ensureSession`（L882-904）里 RPC `agent.session.create` 的参数对象新增：

```ts
          ...(workMode.value === 'research' ? { mode: 'project_init', presetId: 'planner' } : {}),
```

（放在既有 `presetId` 之后，科研模式覆盖为 `planner`。）

- [ ] **Step 5: 投影初始化状态与两个动作**

`applySessionView`（L868）读取会话视图处新增：

```ts
  const sessionInit = ref<Record<string, unknown> | null>(null)
  // applySessionView 内：
  sessionInit.value = ((view.session as { init?: Record<string, unknown> } | undefined)?.init ?? null)
```

新增动作（复用文件内既有 RPC 调用方式）：

```ts
  async function requestCharterDraft(): Promise<void> {
    if (!sessionId.value) return
    await callRpc('project.init.draft', { sessionId: sessionId.value })
    await refreshSession()
  }

  async function confirmCharter(): Promise<void> {
    if (!sessionId.value) return
    await callRpc('project.init.confirm', { sessionId: sessionId.value })
    await refreshSession()
  }
```

（`callRpc` 替换为文件内既有 RPC 封装函数——即 `ensureSession` 里调用 `agent.session.create` 用的同一个；`refreshSession` 为文件内既有的会话刷新动作。）在返回对象中导出 `sessionInit`、`requestCharterDraft`、`confirmCharter`。

- [ ] **Step 6: 运行测试确认通过**

Run: `cd web && npx vitest run src/stores/__tests__/work-mode.test.ts`
Expected: PASS（2 passed）

- [ ] **Step 7: 提交**

```bash
git add web/src/stores/workspace.ts web/src/stores/__tests__/work-mode.test.ts
git commit -m "feat(web): 工作模式状态与科研会话创建"
```

---

### Task 6: 主页双卡片组件

**Files:**
- Create: `web/src/components/WorkModeCards.vue`
- Modify: `web/src/components/WorkbenchShell.vue`（主页 `cs-home` 行 1080-1123；新增 `enterWorkMode`）
- Test: `web/src/components/__tests__/WorkModeCards.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `web/src/components/__tests__/WorkModeCards.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import WorkModeCards from '../WorkModeCards.vue';

describe('工作模式双卡片', () => {
  it('渲染日常与科研两张卡片并回传选择', async () => {
    const wrapper = mount(WorkModeCards, { props: { mode: 'daily' } });
    const cards = wrapper.findAll('.cs-work-card');
    expect(cards).toHaveLength(2);
    expect(cards[0].text()).toContain('日常 Work');
    expect(cards[1].text()).toContain('科研 Work');
    expect(cards[0].classes()).toContain('selected');

    await cards[1].trigger('click');
    expect(wrapper.emitted('select')?.[0]).toEqual(['research']);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd web && npx vitest run src/components/__tests__/WorkModeCards.test.ts`
Expected: FAIL — 找不到 `../WorkModeCards.vue`

- [ ] **Step 3: 实现卡片组件**

创建 `web/src/components/WorkModeCards.vue`：

```vue
<script setup lang="ts">
/** 主页双卡片入口：日常 Work / 科研 Work。 */
const props = defineProps<{ mode: 'daily' | 'research' }>();
const emit = defineEmits<{ (event: 'select', mode: 'daily' | 'research'): void }>();

const cards = [
  { key: 'daily', title: '日常 Work', desc: '上下文记忆 · 基础工具集 · 简洁直达' },
  { key: 'research', title: '科研 Work', desc: '目标设定 · 约束配置 · 扩展工具 · 增强审查 · 详尽记录' },
] as const;
</script>

<template>
  <div class="cs-work-modes">
    <button
      v-for="card in cards"
      :key="card.key"
      type="button"
      class="cs-work-card"
      :class="{ selected: props.mode === card.key }"
      @click="emit('select', card.key)"
    >
      <h3>{{ card.title }}</h3>
      <p>{{ card.desc }}</p>
    </button>
  </div>
</template>

<style scoped>
.cs-work-modes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  width: 100%;
  max-width: 720px;
  margin: 0 auto 18px;
}
.cs-work-card {
  border: 1px solid rgba(140, 140, 150, 0.35);
  border-radius: 14px;
  padding: 16px 18px;
  text-align: left;
  background: rgba(140, 140, 150, 0.06);
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.cs-work-card.selected {
  border-color: rgba(96, 118, 255, 0.8);
  background: rgba(96, 118, 255, 0.12);
}
.cs-work-card h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.cs-work-card p {
  margin: 0;
  font-size: 12px;
  opacity: 0.7;
  line-height: 1.7;
}
@media (max-width: 720px) {
  .cs-work-modes {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
```

- [ ] **Step 4: 挂到主页**

`web/src/components/WorkbenchShell.vue`：

1) 模板 `.cs-home`（行 1080-1096）内，`<div class="cs-context-row">`（行 1087-1089）之后插入：

```html
          <WorkModeCards :mode="ws.workMode" @select="enterWorkMode" />
```

2) 导入区新增 `import WorkModeCards from './WorkModeCards.vue'`。

3) 脚本区新增：

```ts
/** 主页卡片：切换工作模式并回到新会话首页。 */
function enterWorkMode(mode: 'daily' | 'research'): void {
  ws.setWorkMode(mode)
  resetConversation()
}
```

4) composer 的 placeholder（行 1098）改为按模式给出提示：

```html
              :placeholder="ws.workMode === 'research' ? '描述项目目标、要求与想法' : '描述你想要构建的内容，调用指令，@ 文件或对话'"
```

- [ ] **Step 5: 运行测试与构建**

Run: `cd web && npx vitest run src/components/__tests__/WorkModeCards.test.ts && npm run build`
Expected: 测试 PASS；构建成功

- [ ] **Step 6: 提交**

```bash
git add web/src/components/WorkModeCards.vue web/src/components/WorkbenchShell.vue web/src/components/__tests__/WorkModeCards.test.ts
git commit -m "feat(web): 主页双卡片入口"
```

---

### Task 7: 初始化会话视图（状态条 + 提问卡 + 纲领确认卡）

**Files:**
- Create: `web/src/components/ProjectInitPanel.vue`
- Modify: `web/src/components/WorkbenchShell.vue`（会话视图内挂载）
- Test: `web/src/components/__tests__/ProjectInitPanel.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `web/src/components/__tests__/ProjectInitPanel.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ProjectInitPanel from '../ProjectInitPanel.vue';

describe('项目初始化面板', () => {
  it('提问阶段展示问题与来源，可要求提前生成纲领', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'questioning',
          idea: '做一个科研蜂群',
          entries: [{ dimension: 'goal', question: '目标是什么', answer: '跑通闭环', sources: [], askedAt: 't', answeredAt: 't' }],
          pending: { dimension: 'scope', question: 'scope 边界在哪里？', sources: ['knowledge:kb-1'], askedAt: 't' },
          charter: null,
        },
      },
    });
    expect(wrapper.text()).toContain('提问中');
    expect(wrapper.text()).toContain('scope 边界在哪里？');
    expect(wrapper.text()).toContain('knowledge:kb-1');
    await wrapper.find('.cs-init-draft').trigger('click');
    expect(wrapper.emitted('draft')).toHaveLength(1);
  });

  it('待确认阶段展示纲领并回传确认与修改意见', async () => {
    const wrapper = mount(ProjectInitPanel, {
      props: {
        init: {
          phase: 'awaiting_approval',
          idea: '做一个科研蜂群',
          entries: [],
          pending: null,
          charter: { version: 1, markdown: '# 蜂群 项目纲领\n\n## 目标与价值\n\n- 跑通闭环\n', json: { title: '蜂群' }, draftedAt: 't' },
        },
      },
    });
    expect(wrapper.text()).toContain('纲领已生成');
    expect(wrapper.text()).toContain('跑通闭环');
    await wrapper.find('.cs-init-confirm').trigger('click');
    expect(wrapper.emitted('confirm')).toHaveLength(1);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd web && npx vitest run src/components/__tests__/ProjectInitPanel.test.ts`
Expected: FAIL — 找不到 `../ProjectInitPanel.vue`

- [ ] **Step 3: 实现面板组件**

创建 `web/src/components/ProjectInitPanel.vue`：

```vue
<script setup lang="ts">
import { computed } from 'vue';

/** 初始化会话视图：状态条 + 提问卡（含检索来源）+ 纲领确认卡。 */
const props = defineProps<{ init: Record<string, unknown> | null }>();
const emit = defineEmits<{
  (event: 'confirm'): void;
  (event: 'draft'): void;
}>();

const PHASE_LABELS: Record<string, string> = {
  collecting: '收集想法',
  questioning: '提问中',
  drafting_charter: '生成纲领',
  awaiting_approval: '待确认纲领',
  created: '项目已创建',
};

const phase = computed(() => String(props.init?.phase ?? 'collecting'));
const label = computed(() => PHASE_LABELS[phase.value] ?? phase.value);
const answered = computed(() => (Array.isArray(props.init?.entries) ? (props.init?.entries as unknown[]).length : 0));
const pending = computed(() => (props.init?.pending ?? null) as { question?: string; sources?: string[] } | null);
const charter = computed(() => (props.init?.charter ?? null) as { markdown?: string } | null);
</script>

<template>
  <section v-if="init && phase !== 'created'" class="cs-init">
    <header class="cs-init-bar">
      <span class="cs-init-phase">{{ label }}</span>
      <span class="cs-init-progress">已答 {{ answered }} / 6 维</span>
    </header>

    <div v-if="pending" class="cs-init-question">
      <p class="cs-init-question-text">{{ pending.question }}</p>
      <p v-if="pending.sources?.length" class="cs-init-sources">来源：{{ pending.sources.join('、') }}</p>
      <button type="button" class="cs-init-draft" @click="emit('draft')">生成纲领</button>
    </div>

    <div v-if="charter" class="cs-init-charter">
      <p class="cs-init-charter-title">纲领已生成，请确认或提出修改意见</p>
      <pre class="cs-init-charter-body">{{ charter.markdown }}</pre>
      <button type="button" class="cs-init-confirm" @click="emit('confirm')">确认并创建项目</button>
    </div>
  </section>
</template>

<style scoped>
.cs-init {
  width: 100%;
  max-width: 720px;
  margin: 0 auto 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cs-init-bar {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  opacity: 0.75;
}
.cs-init-question,
.cs-init-charter {
  border: 1px solid rgba(140, 140, 150, 0.35);
  border-radius: 12px;
  padding: 14px 16px;
}
.cs-init-question-text {
  margin: 0 0 8px;
  font-size: 13.5px;
  line-height: 1.8;
  white-space: pre-wrap;
}
.cs-init-sources {
  margin: 0 0 10px;
  font-size: 12px;
  opacity: 0.65;
}
.cs-init-charter-body {
  max-height: 260px;
  overflow: auto;
  font-size: 12.5px;
  line-height: 1.8;
  white-space: pre-wrap;
}
.cs-init-draft,
.cs-init-confirm {
  border-radius: 10px;
  border: 1px solid rgba(96, 118, 255, 0.6);
  background: rgba(96, 118, 255, 0.12);
  padding: 6px 14px;
  font-size: 12.5px;
  cursor: pointer;
}
</style>
```

- [ ] **Step 4: 挂到会话视图**

`web/src/components/WorkbenchShell.vue` 会话视图（`.cs-view` 内、消息列表之前）挂载：

```html
        <ProjectInitPanel
          v-if="ws.workMode === 'research' && ws.sessionInit"
          :init="ws.sessionInit"
          @confirm="ws.confirmCharter()"
          @draft="ws.requestCharterDraft()"
        />
```

并导入 `import ProjectInitPanel from './ProjectInitPanel.vue'`。

- [ ] **Step 5: 运行测试与构建**

Run: `cd web && npx vitest run src/components/__tests__/ProjectInitPanel.test.ts && npm run build`
Expected: 测试 PASS；构建成功

- [ ] **Step 6: 提交**

```bash
git add web/src/components/ProjectInitPanel.vue web/src/components/WorkbenchShell.vue web/src/components/__tests__/ProjectInitPanel.test.ts
git commit -m "feat(web): 项目初始化会话视图"
```

---

### Task 8: 侧栏模式切换与列表隔离

**Files:**
- Modify: `web/src/components/WorkbenchShell.vue`（侧栏段头行 859-920；`sessionsOf` 行 162-164、`flatRows` 行 236-244、`workspaceGroups` 行 249-254）
- Test: `web/src/components/__tests__/WorkModeSwitch.test.ts`

- [ ] **Step 1: 写失败测试**

创建 `web/src/components/__tests__/WorkModeSwitch.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import WorkModeSwitch from '../WorkModeSwitch.vue';

describe('侧栏模式切换', () => {
  it('展示两个模式并回传切换', async () => {
    const wrapper = mount(WorkModeSwitch, { props: { mode: 'daily' } });
    const buttons = wrapper.findAll('.cs-mode-option');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].classes()).toContain('active');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('switch')?.[0]).toEqual(['research']);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd web && npx vitest run src/components/__tests__/WorkModeSwitch.test.ts`
Expected: FAIL — 找不到 `../WorkModeSwitch.vue`

- [ ] **Step 3: 实现切换控件**

创建 `web/src/components/WorkModeSwitch.vue`：

```vue
<script setup lang="ts">
/** 侧栏顶部模式切换：日常 / 科研，切换即换整套列表与状态。 */
const props = defineProps<{ mode: 'daily' | 'research' }>();
const emit = defineEmits<{ (event: 'switch', mode: 'daily' | 'research'): void }>();

const options = [
  { key: 'daily', label: '日常' },
  { key: 'research', label: '科研' },
] as const;
</script>

<template>
  <div class="cs-mode-switch">
    <button
      v-for="option in options"
      :key="option.key"
      type="button"
      class="cs-mode-option"
      :class="{ active: props.mode === option.key }"
      @click="emit('switch', option.key)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.cs-mode-switch {
  display: inline-flex;
  border: 1px solid rgba(140, 140, 150, 0.4);
  border-radius: 10px;
  overflow: hidden;
  margin: 0 12px 10px;
}
.cs-mode-option {
  border: 0;
  background: transparent;
  padding: 5px 14px;
  font-size: 12.5px;
  cursor: pointer;
  opacity: 0.7;
}
.cs-mode-option.active {
  background: rgba(140, 140, 150, 0.22);
  opacity: 1;
  font-weight: 600;
}
</style>
```

- [ ] **Step 4: 接线并隔离列表**

`web/src/components/WorkbenchShell.vue`：

1) 侧栏段头（行 860 起）顶部插入：

```html
        <WorkModeSwitch :mode="ws.workMode" @switch="enterWorkMode" />
```

2) 导入 `import WorkModeSwitch from './WorkModeSwitch.vue'`。

3) `sessionsOf`（行 162-164）、`flatRows`（行 236-244）、`workspaceGroups`（行 249-254）里读取会话列表的来源由 `ws.historySessions` 改为 `ws.visibleSessions`，使分组、列表与搜索都只出现当前模式的会话；搜索态（行 957-979）同样改为在 `ws.visibleSessions` 上过滤。

- [ ] **Step 5: 运行测试与构建**

Run: `cd web && npx vitest run src/components/__tests__/WorkModeSwitch.test.ts && npm run build`
Expected: 测试 PASS；构建成功

- [ ] **Step 6: 前端全量门禁**

Run: `cd web && npm test`
Expected: 全部测试 PASS

- [ ] **Step 7: 提交**

```bash
git add web/src/components/WorkModeSwitch.vue web/src/components/WorkbenchShell.vue web/src/components/__tests__/WorkModeSwitch.test.ts
git commit -m "feat(web): 侧栏模式切换与列表隔离"
```

---

### Task 9: 真实链路验收与门禁

**Files:**
- 无新增文件；在隔离 store 与真实模型链路上验收，并部署 `web/dist` 后点测 UI

- [ ] **Step 1: 后端与应用门禁**

Run: `cd runtime && npm run build && npm test && cd ../web && npm run build && npm test && cd .. && git diff --check`
Expected: 全部通过；`git diff --check` 无输出

- [ ] **Step 2: 隔离 store 的真实链路验收**

以隔离 store 启动 Runtime（启动分支与端口以 `runtime/src/server.ts` 为准，不得使用生产 `runtime/store`）：

```bash
cd runtime && SWARM_STORE_DIR="$(mktemp -d)/store" node src/server.ts dev
```

在另一终端驱动完整链路（pid 以实际启动为准）：

```bash
SESSION=$(curl -s -X POST http://127.0.0.1:8123/rpc -H 'content-type: application/json' \
  -d '{"method":"agent.session.create","params":{"mode":"project_init","title":"验收项目"}}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["session"]["id"])')
curl -s -X POST http://127.0.0.1:8123/rpc -H 'content-type: application/json' \
  -d "{\"method\":\"agent.message.send\",\"params\":{\"sessionId\":\"$SESSION\",\"text\":\"我想做一个科研蜂群系统\",\"clientRequestId\":\"v1\"}}"
curl -s -X POST http://127.0.0.1:8123/rpc -H 'content-type: application/json' \
  -d "{\"method\":\"agent.session.get\",\"params\":{\"sessionId\":\"$SESSION\"}}"
```

Expected：`agent.session.get` 返回 `init.phase = "questioning"`、`pending.dimension = "goal"`，且会话日志落在临时 store 内。

- [ ] **Step 3: 纲领确认后的产物核对**

按 Step 2 的会话继续逐维作答（共 6 轮），随后：

```bash
curl -s -X POST http://127.0.0.1:8123/rpc -H 'content-type: application/json' \
  -d "{\"method\":\"project.init.confirm\",\"params\":{\"sessionId\":\"$SESSION\"}}"
```

Expected：返回的 workspace 目录内存在 `charter.md` 与 `charter.json`；`charter.md` 含七章标题；会话 `init.phase = "created"` 且带 `workspaceId`。

- [ ] **Step 4: UI 点测（部署 dist 后经隧道）**

Run: `cd web && npm run build`，把产物部署到 runtime 托管的 `web/dist`，经 SSH 隧道打开 `http://127.0.0.1:8123`。

点测清单：

1. 主页出现「日常 Work」「科研 Work」两张卡片；点击科研卡片后 composer 提示变为「描述项目目标、要求与想法」。
2. 科研 Work 发送想法后出现状态条「提问中」与提问卡（含来源行），逐轮提问与回答可见。
3. 点「生成纲领」可提前收敛；纲领确认卡展示 markdown，点「确认并创建项目」后状态条进入「项目已创建」。
4. 侧栏顶部切换「日常 / 科研」时，会话列表整体切换；日常模式看不到项目会话，科研模式看不到日常会话。
5. 返回主页后再进入，模式与列表保持正确。

- [ ] **Step 5: 记录验收证据并提交**

把 Step 2-4 的真实输出（RPC 回包、`charter.md` 内容、UI 截图路径）写入本次运行摘要，然后：

```bash
git add docs/ && git commit -m "docs: 项目初始化期 1 验收记录"
```

（若本步骤未产出新文档，则不提交，直接在对话中汇报证据。）