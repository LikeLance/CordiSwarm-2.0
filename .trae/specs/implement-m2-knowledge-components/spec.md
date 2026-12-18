# M2 知识组件化 Spec

## Why

按 `docs/SWARM-ARCHITECTURE-v1.md` 的 M2 里程碑（知识组件化），把 L2 知识能力（`kb-engine` / `kb-principles` / `kb-prescan` / `kb-recipes` / `checkers`）从「Python 脚本流水线」升级为 **Cordis 插件**，复用现有 `np_knowledge.py` / `np_run.py` 的确定性能力（只读，不改脚本）。这是「动态能力组合」创新点的落地：每个知识能力 = 可挂载/卸载/回滚的插件组件，为 M3 蜂群协调（Explorer/Worker/Validator 按需挂载能力）提供底座。

本仓库（CordiSwarm）尚无 Cordis 运行时，故 M2 同时交付最小 Node/Cordis 内核运行时（内核适配层 + Python CLI 桥 + 能力注册表 + RPC server）。

### 已核实基线（2026-08-28 实测）

| 项 | 实测值 |
|---|---|
| Node / npm | v24.11.1 / 11.14.1 |
| Python | 3.11.4 |
| `np_run.py knowledge validate` | `KNOWLEDGE_VALIDATE: PASS (31 entries, 31 index rows)`，exit 0 |
| `recipe-search "bootstrap ci 医学影像分类" --stage validation --json` | 返回 `[{score,id,title,stage,topics,metrics,adapted,path}]`，top1=R001 |
| 知识资产 | `knowledge/graph/`（31×NP###.json + index.tsv + principles.json + pre-scan-rules.json）、`knowledge/recipes/`（16×R###.json + catalog.tsv） |

---

## What Changes

### 目录布局（全部新增，不改动 `knowledge/`、`scripts/`、`docs/`、`references/`）

```
runtime/
├── package.json              # 锁定 cordis v4 + @cordisjs/loader + @cordisjs/plugin-hmr + vitest + 脚本
├── tsconfig.json             # strict TS 配置（ESM）
├── vitest.config.ts          # vitest 配置（node 环境）
├── src/
│   ├── config.ts             # 运行时配置（见「运行时配置」）
│   ├── bridge.ts             # Python CLI 桥（child_process，禁 shell，超时，结构化返回）
│   ├── kernel.ts             # Cordis 内核适配（Context、ctx.effect 可逆副作用、插件加载/卸载）
│   ├── capabilities/
│   │   ├── types.ts          # ServiceDefinition / Provider / Consumer / Plugin 接口类型
│   │   └── registry.ts       # 能力注册表（register/mount/unmount/rollback/list）
│   ├── plugins/
│   │   ├── kb-engine.ts      # 五阶段匹配引擎（Provider → np_knowledge.py engine）
│   │   ├── kb-principles.ts  # 原则库（Provider → principles.json 直读 + Phase D 过滤）
│   │   ├── kb-prescan.ts     # 预扫描（Provider → np_knowledge.py prescan）
│   │   ├── kb-recipes.ts     # 配方检索（Provider → np_knowledge.py recipe-search）
│   │   └── checkers.ts       # 门禁/纪律校验（Provider → np_run.py verify / validate_project_state）
│   └── server.ts             # RPC server（127.0.0.1:8123，POST /rpc）+ CLI 演示入口（npm run demo）
└── tests/
    ├── bridge.test.ts        # CLI 桥：参数安全 / 超时 / 退出码 / 结构化返回
    ├── kernel.test.ts        # 内核适配：effect 逆副作用 / 插件加载卸载
    ├── registry.test.ts      # 注册表：挂载/卸载回滚 / 重复挂载防护 / 依赖声明
    ├── kb-engine.test.ts     # engine 检索真实命中 + 未命中 gap
    ├── kb-principles.test.ts # principles 加载 + Phase D 过滤
    ├── kb-prescan.test.ts    # prescan 命中/无命中/非目录错误
    ├── kb-recipes.test.ts    # recipe-search 真实命中 + 无命中
    ├── checkers.test.ts      # checkState/checkDiscipline 调用链
    └── server.test.ts        # RPC 冒烟：capability.* 与 kb.* 方法
```

### 运行时配置（`src/config.ts`）

```ts
interface RuntimeConfig {
  repoRoot: string;        // 仓库根（默认：包目录上级；解析 knowledge/ 与 scripts/ 用）
  python: string;          // python 可执行（默认 "python"，可用 env PYTHON_BIN 覆盖）
  scriptsDir: string;      // 默认 <repoRoot>/scripts
  knowledgeDir: string;    // 默认 <repoRoot>/knowledge
  bridgeTimeoutMs: number; // 默认 60_000
  rpcPort: number;         // 默认 8123
}
```

- `config.ts` 从 `process.env`（`NP_KNOWLEDGE_ROOT` 兼容、`PYTHON_BIN`、`RUNTIME_PORT`）与环境探测（`node_modules` 上溯定位 repo 根）加载默认值，供 bridge 与插件使用。
- Python 脚本解析一律相对 `scriptsDir`；`np_knowledge.py` 内部通过 `NP_KNOWLEDGE_ROOT` 定位知识库（默认 `<repoRoot>/knowledge`）。

### 数据契约（与 np_knowledge.py / 知识资产对齐）

**EngineResult（`kb-engine`）** —— `np_knowledge.py engine <symptom> [--trace]` 的 JSON stdout：

```ts
interface EngineResult {
  hit: boolean;                       // 是否命中
  knowledge_gap: boolean;             // 未命中时为 true
  id?: string; title?: string; category?: string; severity?: string;
  ktype?: "error"|"idea"|"experiment"|"perf"|"writing";
  root_cause?: string; rec_approach?: string; forbid?: string[];
  stage_context?: string[];
  auto_draft?: string;                // 未命中且自动生成草稿时返回相对路径
  suggestion?: string;
}
```

**ValidateResult（`kb-engine.validate`）** —— `np_knowledge.py validate` 的解析结果：

```ts
interface ValidateResult { pass: boolean; summary: string; errors: string[]; }
// stdout 含 "KNOWLEDGE_VALIDATE: PASS (N entries, M index rows)" → pass=true；FAIL → pass=false，逐行收集 errors
```

**PrescanResult（`kb-prescan`）** —— `np_knowledge.py prescan <srcDir> --json --no-writeback`：

```ts
interface PrescanHit {
  rule: string; pattern: string; file: string; count: number;
  kb_ref?: string|null; solution_hint?: string|null; auto_generated: boolean;
}
interface PrescanResult { hits: PrescanHit[]; total: number; }
// srcDir 不存在 → 桥返回非零 exitCode + stderr "ERROR: <dir> is not a directory"
```

**RecipeHit（`kb-recipes`）** —— `np_knowledge.py recipe-search <query> [--stage] [--metrics] [--top N] [--json]`：

```ts
interface RecipeHit {
  score: number; id: string; title: string; stage: string;
  topics: string[]; metrics: string[]; adapted: boolean; path: string;
}
// 无命中时 stdout 为 "无相似配方（语料 N 条）——…"，JSON 数组为空 []
```

**Principle（`kb-principles`）** —— `knowledge/graph/principles.json` 直读（不经 Python）：

```ts
interface Principle {
  id: string; name: string; level: "critical"; statement: string; forbidden_patterns: string[];
}
interface PrinciplesResult { principles: Principle[]; }
```

**CheckerResult（`checkers`）** —— `np_run.py verify <project> [--strict]`（内部调用 `validate_project_state.py`）：

```ts
interface CheckerResult { command: string; exitCode: number; stdout: string; stderr: string; }
// exitCode 0 = 通过；非 0 = 门禁未过（stdout/stderr 含失败明细）
```

---

## Impact

- 受影响规格：M2 里程碑（L2 能力组件层）；为 M3（蜂群协调）提供能力挂载接口。
- 受影响代码：新增 `runtime/`（约 20 个源/测试文件）；**不改动** `knowledge/`、`scripts/`、`docs/`、`references/`。
- 运行环境：Node ≥ 22（本机 24.11.1）+ npm + Python 3.11（本机 3.11.4）；RPC 端口 8123。

---

## ADDED Requirements

### Requirement: Python CLI 桥（`bridge.ts`）

系统 SHALL 提供 Python CLI 桥：以**参数化列表** `spawn` 调用 `scripts/` 下脚本（`np_knowledge.py` / `np_run.py` / `validate_project_state.py`），**禁 shell 拼接**；支持超时（默认 60s）；返回结构化 `{stdout, stderr, exitCode, error}`；`stderr` 不做失败判定的唯一依据（以 exitCode 为准）。

#### Scenario: 参数安全

- **WHEN** 桥接调用 `engine "p<0.05; rm -rf /tmp"` 之类的含特殊字符参数
- **THEN** 以列表参数原样传递，任意特殊字符不进入 shell 解释；`error` 为 null

#### Scenario: 超时与退出码

- **WHEN** 脚本运行超时（`bridgeTimeoutMs`）
- **THEN** 桥 kill 子进程并返回 `error` 含 `ETIMEDOUT`；退出码非 0 时 `exitCode` 原样透传

### Requirement: Cordis 内核适配（`kernel.ts`）

系统 SHALL 提供 Cordis 内核适配层：`Context`（提供 `effect()` 注册可逆副作用 disposer 与 `on/emit` 事件）、插件 `apply(ctx)` 加载、卸载时按 LIFO 逆序执行 disposer 清空副作用。

#### Scenario: 挂载/卸载无残留

- **WHEN** 挂载插件（注册 disposer 与事件监听）后 `ctx.dispose()`
- **THEN** disposer 全部执行、监听移除，`kernel.ts` 单测断言无残留（`effects.length === 0`）

### Requirement: 能力注册表（`capabilities/registry.ts`）

系统 SHALL 提供能力注册表：`register(def)` 登记 Service Definition；`mount(name)` 挂载 Provider（绑定 bridge/直读）；`unmount(name)` 卸载即回滚（执行 disposer）；`list()` 列出已挂载能力；重复挂载同名能力 SHALL 拒绝并返回错误。

#### Scenario: 挂载/卸载回滚

- **WHEN** `mount("kb-engine")` 后 `unmount("kb-engine")`
- **THEN** `list()` 不再含 kb-engine；其 disposer 已执行；重复 mount 返回 error

### Requirement: kb-engine 插件

系统 SHALL 提供 `kb-engine` 插件（Service `kb.engine`）：`match(symptom, opts?) → EngineResult` 桥接 `np_knowledge.py engine`；`validate() → ValidateResult` 桥接 `np_knowledge.py validate`（M2 验收项）。

#### Scenario: 真实命中

- **WHEN** `match("多个假设未校正，直接解读 p 值")`
- **THEN** 返回 `hit:true`、`id` 为 NP 条目（如 NP001）、`rec_approach` 非空

#### Scenario: 未命中 gap

- **WHEN** `match("一段与知识库无关的英文错误文本 xyzqwe 123")`
- **THEN** 返回 `hit:false`、`knowledge_gap:true`、`suggestion` 含生成草稿指引

### Requirement: kb-principles 插件

系统 SHALL 提供 `kb-principles` 插件（Service `kb.principles`）：`list() → PrinciplesResult` 直读 `knowledge/graph/principles.json`（不调 Python）；`phaseDFilter(forbid[]) → boolean` 复现 `_principles_reject` 语义（任一 forbidden_pattern 命中 forbid 拼接串 → true）。

#### Scenario: 原则加载与过滤

- **WHEN** `list()` 且文件存在
- **THEN** 返回全部原则（含 id/name/level/statement/forbidden_patterns）
- **WHEN** `phaseDFilter(["p < 0.05 逐假设解读"])`
- **THEN** 返回 true（命中 P-STAT-001 的 forbidden_pattern）

### Requirement: kb-prescan 插件

系统 SHALL 提供 `kb-prescan` 插件（Service `kb.prescan`）：`scan(srcDir, opts?) → PrescanResult` 桥接 `np_knowledge.py prescan <srcDir> --json --no-writeback`（`--no-writeback` 保证只读不污染 `pre-scan-rules.json` 的 hit_count）。

#### Scenario: 命中与只读

- **WHEN** `scan(指向含 "TODO" 文本的目录)`
- **THEN** `hits` 含 R-CONSISTENCY-001 命中（`rule`, `file`, `count` 非空）；`total === hits.length`；`pre-scan-rules.json` 的 hit_count 未被改动（--no-writeback 生效）
- **WHEN** `scan(不存在的目录)`
- **THEN** 返回 `exitCode !== 0` 且 `stderr` 含 "not a directory"
- **已知数据缺陷（M2 冻结区不改 knowledge/）**：`pre-scan-rules.json` 中 R-STAT-* 规则与 `NP001.json` 的 `prescan_pattern` 存在双重转义（如 `p\\\\s*[<≤]\\\\s*0\\\\.05`），Python `re` 匹配的是字面反斜杠，故 "p < 0.05" 无法命中。该缺陷为既有数据问题，留待 knowledge 修复（不在 M2 范围）。

### Requirement: kb-recipes 插件

系统 SHALL 提供 `kb-recipes` 插件（Service `kb.recipes`）：`search(query, opts?) → RecipeHit[]` 桥接 `np_knowledge.py recipe-search <query> --json [--stage] [--metrics] [--top]`（M2 验收项）。

#### Scenario: 配方检索命中

- **WHEN** `search("bootstrap ci 医学影像分类", { stage: "validation" })`
- **THEN** 返回按 score 降序的数组，top1 为 R001（score 0.425）；无命中时返回 `[]`

### Requirement: checkers 插件

系统 SHALL 提供 `checkers` 插件（Service `check.gates`）：`checkState(project, opts?) → CheckerResult` 桥接 `np_run.py verify <project> [--strict]`；`checkDiscipline(project) → CheckerResult` 桥接 `validate_project_state.py <project> --strict`。

#### Scenario: 门禁校验调用链

- **WHEN** `checkState(<不存在的 project 路径>)`
- **THEN** 返回 `exitCode !== 0` 且 stdout/stderr 含失败明细（不抛异常）

### Requirement: RPC server（`server.ts`）

系统 SHALL 提供 `127.0.0.1:8123` 的 HTTP RPC server：`POST /rpc`，body `{method, params}`，返回 `{ok, result|error}`；SHALL 暴露 `capability.list/mount/unmount`、`kb.engine/validate/principles/prescan/recipes`、`check.gates`、`runtime.status`。

#### Scenario: RPC 冒烟

- **WHEN** `POST /rpc {method:"runtime.status"}`
- **THEN** 返回 `{ok:true, result:{...}}`；`POST /rpc {method:"capability.mount", params:{name:"kb-recipes"}}` 后 `capability.list` 包含 kb-recipes

### Requirement: M2 验收

`np_run.py knowledge validate` 与配方检索全通，且全部插件化路径可用。

#### Scenario: 验收

- **WHEN** 运行 `npm test`（vitest 全绿）+ `git diff --check` 无冲突标记 + `node dist/server.js demo`（或 `npm run demo`）执行 `kb.engine.validate` 与 `kb.recipes.search`
- **THEN** validate 返回 pass（对齐 `KNOWLEDGE_VALIDATE: PASS`），recipe-search 返回有效命中（非空数组），测试全绿
