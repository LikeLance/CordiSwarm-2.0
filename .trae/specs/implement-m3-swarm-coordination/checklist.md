# Checklist

## 配置与持久化
- [x] `config.ts` 新增 storeDir / deepseekApiKey / deepseekBaseUrl / validationRoundMax / experimentSamples / bootstrapIterations，支持 SWARM_STORE_DIR / DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / VALIDATION_ROUND_MAX / EXPERIMENT_SAMPLES / BOOTSTRAP_ITERATIONS 覆盖
- [x] `swarm/types.ts` 定义 Role/TaskStatus/Task/Attempt/Team/Outcome/Decision/BrainInput/BlackboardSnapshot/ExperimentMetrics/GateResult/TeamRunSummary/Digest
- [x] `swarm/store.ts`：events.jsonl/outcomes.jsonl 追加、teams.json/tasks.json/attempts.json/digest.json 原子写、lessons.md 追加、experiments/<id>/ 目录；storeDir 可注入隔离

## 合成微型实验（experiment.runner）
- [x] 同一 experimentId/seed 两次运行 metrics 与 predictions.csv 完全一致（确定性可复现）
- [x] AUC（Mann-Whitney U）/Accuracy/F1 计算正确；bootstrap 1000 次生成 95% CI；默认参数下 AUC 稳定落在约定区间（0.70–0.90）
- [x] calibration_gates：AUC≥0.70 且 CI 下界≥0.60 → pass:true；阈值可注入
- [x] experiment-runner 插件（服务 "experiment.runner"）可经 registry mount/unmount 调用

## 角色大脑
- [x] DeterministicBrain：explorer→advance、worker→submit、validator→score/approve/revise 模板决策
- [x] LLMBrain：未配置 key / 调用失败 / 返回非法 JSON → 自动降级 fallbackBrain（不抛错）；合法 JSON → 解析 Decision；client 可注入
- [x] `kind` 如实标记实际使用的脑类型

## 任务状态机
- [x] 合法流转链 idle→assigned→running→awaiting_review→approved 全程无抛错
- [x] 非法转移（idle→approve、approved→reassign 等）抛错且状态不变
- [x] revise 使 validationRounds+1，达 validationRoundMax → invalidated 终态不可再转移
- [x] SCORE 门：score≥阈值 approve、<阈值 revise

## 事件调度与黑板
- [x] scheduler 基于 kernel on/emit 订阅/发布 swarm:* 事件，experiment_done 触发 Validator 回调；事件追加 events.jsonl
- [x] blackboard.snapshot 返回知识侧（条目/原则/配方计数）+ 状态侧（tasks/attempts/recentEvents）

## 进化记忆
- [x] recordOutcome 追加 outcomes.jsonl；digest() 按 goal 去重+时间衰减（7 天内 1.0）写 digest.json，幂等
- [x] invalidated/partial 记录沉淀 lessons.md

## 团队调度与端到端闭环
- [x] createTeam 生成 Explorer/Worker/Validator 三角色任务并落库
- [x] dispatch：动态挂载/卸载能力（explorer→kb-engine、worker→experiment-runner、validator→checkers）；三角色流转；验证通过 verdict=approved，Team 收敛 converged
- [x] dispatch 返回 TeamRunSummary（team/tasks/attempts/experiment(metrics+gates+predictions)/digest/lessons）
- [x] `npm run e2e` 端到端跑通一个研究问题（verdict=approved，exit 0）

## RPC 与验收
- [x] `swarm.create_team / swarm.dispatch / swarm.status / swarm.blackboard / swarm.evolution / swarm.capabilities` 经 POST /rpc 可用
- [x] `npm test` 全绿（17 文件 86 用例：M2 9 文件 38 + M3 8 文件 48，无回归）
- [x] `npx tsc --noEmit` 0 错误；`git diff --check` 无输出；`npm run build` dist 22 文件
- [x] M3 仅新增 runtime/src/swarm、plugins/experiment-runner、tests 与 .trae/specs；knowledge/graph 下 5 个已跟踪文件的未提交修改为上一轮「双转义修复」遗留（validate 仍 PASS），非 M3 引入