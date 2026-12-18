# Checklist

## 工程与配置
- [x] `runtime/package.json` 锁定 cordis v4 + @cordisjs/loader + @cordisjs/plugin-hmr + vitest，`npm install` 成功，含 build/test/demo scripts
- [x] `runtime/tsconfig.json` strict + ESM，`vitest.config.ts` node 环境、testTimeout ≥30s
- [x] `src/config.ts` 默认解析 repoRoot（含 knowledge/ 与 scripts/），支持 PYTHON_BIN / RUNTIME_PORT / bridgeTimeoutMs / NP_KNOWLEDGE_ROOT 覆盖

## Python CLI 桥
- [x] `bridge.ts` 以参数化列表 `spawn(config.python, [scriptPath, ...args])`、`shell:false` 执行，特殊字符不被 shell 解释
- [x] 返回结构化 `{stdout, stderr, exitCode, error}`；超时 kill 且 `error` 含 ETIMEDOUT；非零 exitCode 原样透传
- [x] 便捷封装 `npKnowledge` / `npRun` / `validateProjectState` 正确指向 `scriptsDir`

## Cordis 内核与注册表
- [x] `kernel.ts` 提供 Context：`effect()` 注册可逆副作用、`on/emit` 事件、`dispose()` 按 LIFO 逆序执行 disposer（卸载后无残留）
- [x] `registry.ts` 提供 register/mount/unmount（执行 unmount 回滚）/list/call；重复挂载同名能力返回错误

## 能力插件（L2）
- [x] `kb-engine`：`match(symptom)` 对「多个假设未校正，直接解读 p 值」返回 hit:true、id=NP001、rec_approach 非空；`validate()` 返回 pass=true
- [x] `kb-engine` 未命中：无关文本返回 hit:false、knowledge_gap:true、suggestion 含草稿指引
- [x] `kb-principles`：`list()` 返回 ≥10 条原则（含 forbidden_patterns）；`phaseDFilter(["p < 0.05 逐假设解读"])` 为 true
- [x] `kb-prescan`：对含 "TODO" 的 .md 临时目录命中 R-CONSISTENCY-001，`total === hits.length`，`pre-scan-rules.json` 的 hit_count 未被改动（--no-writeback 生效）（注：R-STAT-* 与 NP001 的 pattern 存在双重转义数据缺陷，属 knowledge/ 冻结区，不作 M2 改动）
- [x] `kb-prescan`：不存在的 srcDir 返回非零 exitCode 且 stderr 含 "not a directory"
- [x] `kb-recipes`：`search("bootstrap ci 医学影像分类",{stage:"validation"})` top1=R001；无关查询返回 []
- [x] `checkers`：`checkState` 对不存在 project 返回非零 exitCode（不抛异常），`checkDiscipline` 走 np_run.py verify --strict

## RPC server
- [x] `server.ts` 监听 127.0.0.1:8123，`POST /rpc {method,params}` 返回 `{ok,result|error}`
- [x] 暴露 `capability.list/mount/unmount`、`kb.engine.match/validate`、`kb.principles.list/phaseDFilter`、`kb.prescan.scan`、`kb.recipes.search`、`check.gates.*`、`runtime.status`；mount 后 list 可见

## 测试与验收
- [x] `npm test`（vitest）全绿（9 文件 38 用例：bridge/kernel/registry/kb-engine/kb-principles/kb-prescan/kb-recipes/checkers/server）
- [x] `npm run demo` 输出 `KNOWLEDGE_VALIDATE` PASS 与 recipe-search 非空命中（top1=R001 score=0.425）
- [x] `git diff --check` 无空白/冲突标记；`knowledge/`、`scripts/`、`docs/`、`references/` 未被改动（git status 仅新增 .trae/ 与 runtime/）
- [x] M2 验收：`np_run.py knowledge validate` 全通（exit 0，31 entries）且配方检索返回有效命中
