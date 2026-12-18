# CordiSwarm 工程化与复现指引

当前审计包含 13 项一致性、拟合、复现和稳定性检查。

本文档描述 CordiSwarm 的工程化产物（CLI / 基准 / 审计 / CI / 打包）与可复现实验流程，是 Agent 顶会 system paper 的证据链说明。架构细节见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 0. 人类意图拟合验收

工程化产物服务于同一条拟合链：人类目标进入 HumanIntent，角色执行产生实验与状态证据，IntentAlignment 汇总标准完成度、差距和下一步动作，intent 反馈进入后续轮次。run 报告、benchmark 详情、audit 检查和 archive 快照应持续保留该链路的可追踪字段。

详细字段与开发步骤见 [AGENT-INTENT-FIT.md](./AGENT-INTENT-FIT.md)。

## 1. 一键命令

所有命令在 `runtime/` 下执行：

| 命令 | 用途 | 输出 |
|---|---|---|
| `npm run build` | 编译 TypeScript | `runtime/dist/` |
| `npm test` | 全量单元/集成测试 | vitest 摘要（当前 665 用例 / 87 文件） |
| `npm run e2e` | 单目标闭环端到端 | 控制台 `VERDICT=...` |
| `npm run run [goal]` | 单次闭环运行报告 | `runtime/reports/last-run.json` |
| `npm run bench` | 多目标基准聚合 | `runtime/reports/benchmark-report.json` |
| `npm run chaos` | 故障注入矩阵 | `runtime/reports/chaos-report.json`、`recovery-report.json` |
| `npm run recovery` | 断点恢复矩阵 | `runtime/reports/recovery-report.json` |
| `npm run diag` | 诊断矩阵与自进化 | `runtime/reports/diagnostics-report.json` |
| `npm run eval` | 评测、漂移与自优化套件 | `runtime/reports/eval-report.json` |
| `npm run audit` | 独立审计（13 项一致性/拟合/复现/稳定检查） | `runtime/reports/audit-report.json` |
| `npm run golden` | 黄金摘要回归 | `runtime/tests/golden/*-digest.json` |

环境变量：

- `SWARM_STORE_DIR`：隔离持久化目录（CI 与本地复现均建议设置）。
- `BENCH_ROUNDS` / `AUDIT_ROUNDS`：覆盖基准/审计轮数（论文用 30，CI 用 3~5）。

```powershell
cd runtime
npm install
$env:SWARM_STORE_DIR = "$env:TEMP\cordiswarm-store"
npm run bench          # BENCH_ROUNDS=30 时即论文基准
npm run audit          # AUDIT_ROUNDS=30 时即论文审计
```

## 2. 基准报告 `benchmark-report.json`

由 `runtime/src/swarm/benchmark.ts` 产出，聚合多轮独立研究目标的闭环结果：

```json
{
  "generatedAt": "...",
  "rounds": 30,
  "approved": 28, "invalidated": 2, "approvedRate": 0.9333,
  "crashes": 0,
  "avgAuc": 0.81, "avgAccuracy": 0.74, "avgF1": 0.72,
  "avgDurationMs": 480,
  "feedbackCountTotal": 4,
  "experienceCount": 30,
  "roundsDetail": [ { "index": 0, "verdict": "approved", "gatesPass": true, "goalModeKind": "complete", "feedbackCount": 0, "attempts": 3 } ]
}
```

字段语义：

- `approvedRate`：通过率（完成轮中 approved 占比），崩溃轮不计入分母。
- `crashes`：崩溃轮数（理想为 0）。
- `avgAuc/avgAccuracy/avgF1`：合成实验指标均值（论文表格可同时给出 CI）。
- `feedbackCountTotal`：被动反馈注入总量（反映自适应循环活跃度）。
- `experienceCount`：跨任务经验沉淀条数（自省证据）。

## 3. 审计报告 `audit-report.json`

由 `runtime/src/swarm/audit.ts` 产出，执行 13 项机器可验证检查：

| id | 检查 | 说明 |
|---|---|---|
| `no-crash` | 稳定性 | 全部轮次完整收敛，0 崩溃 |
| `verdict-legal` | verdict 合法性 | 只允许 approved / invalidated |
| `gates-consistency` | 门禁-结论一致性（反欺骗） | `verdict=approved ⇔ gates.pass=true` |
| `goal-mode-consistency` | Goal Mode 一致性 | approved→complete / invalidated→blocked |
| `experience-recorded` | 自省证据链 | outcome 每轮必落 + 经验至少 1 条 |
| `determinism-reproducible` | 确定性复现 | 同 id 同 seed 的合成实验指标完全一致 |
| `feedback-bounded` | 反馈限流 | `feedbackCount ≤ 8`（perSource=4, total=8） |
| `intent-alignment` | 人类意图拟合 | required 标准与最终结论保持一致 |
| `chaos-consistency` | 混沌一致性 | 24 个故障注入用例全部通过且收尾一致 |
| `recovery-metrics` | 断点恢复指标 | 恢复成功率、隔离时延、性能影响与副作用指标达标 |
| `diag-metrics` | 诊断指标 | 覆盖、检测、归因、自进化、稳定性、人工降幅与场景指标达标 |
| `eval-metrics` | 评测指标 | 五维质量、归因、漂移、自优化、重复性、降幅与用例指标达标 |
| `doc-references` | 文档引用 | 测试、报告字段与 npm 命令引用可解析 |

`ok=true` 表示全部通过；CLI 下 `ok=false` 会置退出码 1（CI 可据此失败）。

## 4. CI（GitHub Actions）

`.github/workflows/ci.yml` 在 push / PR 触发：

```
runtime: build → test(665) → e2e → bench(3) → chaos/recovery → diag → eval → audit(5) → upload reports
web: install → build → test(47)
```

- 每个步骤使用独立 `SWARM_STORE_DIR`（`runner.temp`），不污染仓库。
- 报告通过 artifact 上传（`cordiswarm-reports`），可直接下载做复现核验。

## 5. npm 打包

`runtime/package.json` 提供：

- `bin: { "cordiswarm": "./bin/cordiswarm.js" }`：全局安装后可跑 `cordiswarm run/bench/chaos/recovery/diag/eval/audit/e2e`。
- `files: ["dist", "bin"]`：只发布编译产物与启动器。
- 使用前先 `npm run build`（bin 启动器会检查 `dist/server.js`）。

```powershell
cd runtime
npm run build
npm link            # 本地链接后即可全局使用 cordiswarm
cordiswarm run "医学影像二分类统计报告验证"
```

## 6. 论文实验证据建议

- **主表**：`npm run bench`（`BENCH_ROUNDS=30`）→ 通过率 / avgAUC / 崩溃 / 经验沉淀。
- **审计表**：`npm run audit`（`AUDIT_ROUNDS=30`）→ 13 项检查全 PASS，用于支撑「可复现、可审计」声明。
- **消融（下一阶段）**：角色数 ablation（3-role vs 4-role vs 5-role），通过 Role Profile 动态装配 Reviewer/Scribe 可选角色，对比收敛率、revise 轮数、记忆复用、单轮成本。
- **对比基线**：openJiuwen（SWE-bench / Terminal-Bench）只覆盖 coding；本系统边界为科研任务闭环，不照搬其 LSP 机制，需在 Related Work 中说明边界与不可比性。

## 7. 复现声明模板

> 所有实验使用确定性合成实验引擎（mulberry32 + FNV-1a），
> 同 `experimentId` 两次运行指标完全一致；运行命令与报告见 `runtime/`。
> 审计（`npm run audit`）包含门禁-结论一致性、Goal Mode 一致性、
> 确定性复现与稳定性检查，全部通过方可引用。
