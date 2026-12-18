---
feature: real-link-and-baselines
status: in-progress
updated: 2026-09-16
branch: sprint/real-link-and-baselines
commits: 1ac7320..
---

# 十小时真实化研发冲刺：链路恢复与 IFEval 基线

## Report

## [S1] Problem

规格实现完成后，提交门禁、远程发布、三变体 IFEval full 541 基线与 harness 路径损失仍未形成可复核的完整证据链。远程 HEAD 落后本地 origin/main；b2 全量修复后重跑未收口；验收线 b0≥90、b1−b0≤1、b2−b1≤2 尚未全部达标。

## [S2] Design

- 隔离 worktree `sprint/real-link-and-baselines` 承载代码改动；主 worktree 的长跑产物与他人改动保留。
- 阶段 0：Mimosa 门禁清障 → Conventional 窄提交 → 推 GitHub → 远程 ff-merge 发布 → `/health`、`/v1/models`、首页资源 hash 验收。
- 阶段 1：隔离 Runtime（`RUNTIME_PORT=18123` + 独立 `SWARM_STORE_DIR`）上 b0 直连、b1 RPC、b2 harness 各跑 IFEval full 541；官方 verifier 出 strict/loose；`results.jsonl`/`responses.jsonl` 按 key 断点续跑；fetch failed 与空回答不计分。
- 阶段 2：每回合固定形状——小样本复测 → 从 summary 选最差维度 → 单点改进 → 四项门禁 → AB 复测 → 窄提交。失败回滚该回合唯一改动。
- 阶段 3：隔离存储贯通 create_team → 计划确认 → 实验 → 证据；更新 `benchmarks/reports/<日期>/SUMMARY.md` 与 `DATASET-PROVENANCE.md`；经验回写 `knowledge/`。
- 采样计划：temperature=1.0，max_tokens=2048。`enable_thinking` 以诊断证据为准（当前 full 基线采用 0；thinking=1 留作对照变体与证据链）。
- 沟通纪律：Sir 前缀、无「不是…而是…」、无附加评论；高风险动作（删原始数据、覆盖重要成果、改系统配置）暂停说明影响。

## [S3] Out of Scope

- 不调整 Mimosa 门禁策略本身。
- 不向生产 `runtime/store/` 写入测试会话。
- 不把 `USER-REQUIREMENTS.md` 中的凭据写入提交。
- 不把远程 `benchmarks/`、`runtime-server.log` 从远程删除。

## Tasks

- [x] T1: 阶段 0 门禁清障与窄提交 — acceptance: 扫描 0 高危或记录已接受剩余项；Conventional Commits 分批推送 GitHub；远程 HEAD 与 origin/main 一致。 (covers: S2)
  证据：audit 高危 48→6（剩余为插件宿主/MCP 结构性 sink，用户接受）；ada874e/dc32e18/6a8538d/354645a 及 1ac7320..ab75352 序列已推送；截止 2026-09-16 远程 HEAD 与 origin/main 一致。
- [x] T2: 远程发布与服务健康核对 — acceptance: 远程 `/health` ok、`/v1/models` 返回 spark25、首页资源 hash 与本地构建一致；Runtime 与 vLLM 独立管理。 (covers: S2; depends: T1)
  证据：远程发布顺序 git fetch → merge --ff-only → web/runtime 构建 → 仅重启 Runtime；`/health` ok、`/v1/models` 返回 spark25；vLLM 以 systemd 用户单元 spark-vllm 独立于 Runtime。
- [x] T3: 移植并提交 harness 回合改动 — acceptance: `agent-turn.ts` 宽限与追问收口进入分支；`runtime` build + benchmark 测试通过。 (covers: S2)
  证据：1053ef4→39611cf→c9692ca→7010ba5 已入 main；含 post-tool 宽限 150s、工具循环达上限收口、结算后追问收口；runtime build 与 benchmark 测试通过。
- [ ] T4: b0/b1 full 541 官方 verifier 收口 — acceptance: 各自 summary 含 541 题 strict/loose、truncated、errors=0。 (covers: S2)
  已达标：b0 直连 chat 79.11%（428/541，errors=0）、b0 直连 responses 81.15%（439/541，errors=0）、b1 RPC 80.78%（437/541，errors=0）。
  未达标：b0 responses + thinking 全量 541 的 `benchmarks/reports/20260913/b0-resp-think-full` 计数 errors=470、truncated=1（71 题有效），该跑分不能作为 b0≥90 验收证据，b0≥90 仍待有效全量 thinking 跑分。
- [x] T5: b2-harness-v2 full 541 完成 — acceptance: summary 落盘且与官方 verifier 对齐；工具 JSON 污染计数入报告。 (covers: S2; depends: T3)
  证据：`b2-harness-v2-final/summary.json` strict 70.43%（381/541）、loose 76.16%、errors=0；工具 JSON 污染 13→5 与抽出 108 条计数入 SUMMARY.md 回合 7/8。
- [x] T6: 阶段 2 证据回合（≥1，目标消除 b1/b2 路径损失）— acceptance: 每回合有 AB 对照、门禁通过、失败回滚记录。 (covers: S2; depends: T4, T5)
  证据：回合 1–8 各自带 AB 小样本对照（工具 JSON 污染 20 题 strict 35%→55%）、提交前四项门禁与窄提交；b2−b1 由 −14.79 收窄至 −10.35，≤2 线仍待收口。
- [ ] T7: 全链路隔离验收 — acceptance: 真实课题 create_team→实验证据贯通；运行中追加消息/暂停/终止可验证。 (covers: S2)
  已取证：隔离 store 上 llm.select local-llm/spark25 → agent.session.create → send 返回真实 assistant 正文。
  待取证：运行中追加消息在后续执行前生效、暂停/终止的实际作业状态。
- [ ] T8: 终局报告与知识回写 — acceptance: SUMMARY.md、DATASET-PROVENANCE.md、knowledge/ 经验条目与验收线对照表可复核。 (covers: S2; depends: T6, T7)
  已产出：`benchmarks/reports/20260913/SUMMARY.md`（含验收线终判表）、`DATASET-PROVENANCE.md`、`RUN-CONFIG.md`、`PROGRESS.md`；`knowledge/operations/ifeval-harness-path-loss.md` 已提交。
  待收口：报告目录整体入库（SUMMARY.md、DATASET-PROVENANCE.md、RUN-CONFIG.md、PROGRESS.md 当前为本机未跟踪文件，已入库的是 `b0-resp-think-full`、`b0-responses-full`、`b0-think-16k` 与 aime-2026 的原始跑分）。
