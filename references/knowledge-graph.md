# 自增长知识图谱规范（论文域版）

> 对齐 openharmony-compile-agent `SKILL.md §5 知识图谱`（错误模式图谱 + 草稿→审核→正式 + 五阶段引擎 + 知识分层）。论文域的"错误模式"覆盖：统计误用、数据泄漏、写作不一致、引用漂移、审稿常见拒因、流程纪律违规。

## 目标

**知识越用越强**：每个新坑/新拒因 → 草稿 → 审核 → 正式条目；每个正式条目都能被引擎在下次同类症状时命中，直接给出根因 + 修复方案。知识增长 = 技能能力增长。

## 目录结构

```
skills/neural-paper-workflow/knowledge/
├── graph/
│   ├── index.tsv              # 主索引（以 index.tsv 实时为准）
│   ├── principles.json        # 跨错误模式通用约束（引擎 Phase D 过滤）
│   ├── pre-scan-rules.json    # 投稿/写稿前风险扫描规则集
│   └── NP001.json ~ NP###.json  # 知识条目（JSON：错误模式 + 正向指导，ktype 区分）
├── drafts/                    # 草稿目录（门禁失败/引擎未命中自动生成）
│   └── DRAFT-###.json
├── doc/                       # 人类可读文档（NP###.md ↔ NP###.json）
└── operations/                # L2 模式经验（统计报告/外部验证/审稿回复等成功模式）
                               # 现有：statistics-reporting.md · external-validation.md · reviewer-response.md

.neural-paper/knowledge/       # 项目级：新坑草稿暂存 + 命中统计（promote 时升仓库级）
```

## 知识条目（NP###.json）字段与多类型知识

> **ktype 维度**（与鸿蒙 KB 同构：同一生命周期，仅由 ktype 区分正反）：
> `error`=错误模式（禁止做法，默认）｜`idea`=创新知识｜`experiment`=实验知识｜`perf`=CPU/GPU 优化加速｜`writing`=写作知识。
> 正向指导条目（idea/experiment/perf/writing）不要求 `error_signature`/`root_cause`，必填 `rec_approach`（该怎么做）；改由引擎关键词软命中（Phase A + 中文二元组）检索。

```yaml
id: NP014
ktype: error                    # error|idea|experiment|perf|writing
title: "多比较膨胀：多假设未校正把噪声当信号"
category: statistics          # 受控词表：statistics|leakage|method|writing|figure|citation|process|compliance|idea|experiment|perf|other
severity: major               # critical|major|minor
error_signature:              # 症状匹配正则（引擎 Phase B 用；正向条目可为空）
  - "multiple comparison"
  - "未.*校正|多.*假设|3/5 显著"
root_cause: "多假设同时检验，未做 FWER/FDR 校正，个别 p<0.05 为随机涌现"
behavioral_root_cause: "渴望正向结果 → 直接解读 p 值 → 未先做多重比较控制"
rec_approach: "对假设族做 Holm/Bonferroni 或 FDR(BH) 校正；显著判据用校正后 p"
forbid:
  - "逐个假设单独解读原始 p 值"
principles: ["P-STAT-001"]
prescan_pattern: "p\\s*[<≤]\\s*0\\.05"   # 自动派生预扫描规则（知识增长即扫描能力增长）
# ── 深挖富字段（可选，见 docs/DEEP-MINE-openharmony.md M3）──
affected_scope: "多指标/多消融对比的论文"
verification_cmd: "从原始预测重算主指标并比对稿件数字"
rec_command: "np_run.py knowledge prescan manuscript/"
rec_auto_fix: false
forbid_reason: "逐个解读原始 p 值会把随机涌现当信号"
forbid_consequence: "假阳性结论 → 审稿拒因"
fallback_approach: "consult pitfall-catalog"
fallback_command: "grep 关键词 references/pitfall-catalog.md"
prerequisite_of: ["NP002"]               # 级联关系
source_event: "Project_MultiViewBreast"
metrics_last_used: "2026-08-24"
last_updated: "2026-08-24"
```

## 五阶段引擎匹配（深挖补强）

```
Phase A 双路粗筛：raw + 归一化文本各跑关键词计分（严重度 critical×3/major×2），
                  双命中加分、归一化命中给召回加成；含阶段上下文检测
Phase B 精排：error_signature 正则匹配 raw 与归一化文本，命中数最多者胜
Phase C 方案：读取 rec_*/forbid_*/fallback_*/verification_cmd → 修复方案
Phase D 过滤：principles 原则过滤（critical=自动拒绝冲突方案）
Phase E 输出：返回结构化方案 {approach, command, forbid, auto_fix, verification_cmd, fallback}
```

> 引擎补强移植自上游 `ohc/engine.py`（FixHive 式错误归一化 + 双路匹配），详见 `docs/DEEP-MINE-openharmony.md` M2。
> 正向指导条目无 `error_signature`，引擎以 **Phase A 关键词 + 中文二元组重叠**做软命中兜底，保证「创新怎么做 / 实验怎么做 / CPU/GPU 加速怎么做 / 写作怎么做」都能被 `np_run.py knowledge engine "怎么做…"` 检索到；正式配方另走 `recipe-search`。

引擎由 `np_run.py knowledge engine "症状文本"` 调用；命中 → HANDOFF 注入完整方案；未命中 → **自动生成草稿**（`np_knowledge.py` 的 `_auto_draft` 落盘 `drafts/DRAFT-###.json`，自动提取关键词、与现有草稿去重，`KNOWLEDGE_GAP=true` + `auto_draft` 路径）。

## 草稿 → 审核 → 正式 生命周期

```
门禁失败 / 审稿拒因 / 新坑
  → 引擎未命中 → 自动生成草稿 knowledge/drafts/DRAFT-###.json
    → 自动提取: match_keywords(从症状/日志)、error_excerpt
    → 自动去重: 与现有草稿关键词重合>50% 则跳过
    → AI 补充: error_signature、root_cause、behavioral_root_cause、rec_approach
      → np_run.py knowledge promote DRAFT-### → 正式条目 NP###.json
        → 自动: 生成 doc/NP###.md、更新 index.tsv、填充 last_updated
```

- **纳入正式库决策权在人工/主编审核**（对齐上游用户约束：工具只给相似度证据，不自动 promote）。
- 知识变更随 git 提交；框架 PR 与知识 PR 分离（对齐 W2 原子性）。

## 知识分层（L1/L2/L3，对齐 KNOW_YOUR_WHY）

| 层 | 存储 | 特征 | 写入时机 |
|---|---|---|---|
| L1 平台真理 | knowledge/graph + pitfall-catalog.md | 任何论文可能遇到 | 问题解决时实时 |
| L2 模式经验 | knowledge/operations/ + references/ | 同类任务复现 | 问题解决时实时 |
| L3 本版笔记 | .neural-paper/ | 仅本项目本版本 | 阶段进行时 |

## 预扫描（投稿/写稿前风险扫描）

`knowledge/graph/pre-scan-rules.json`（当前 15 条、7 类：统计/一致性/引用/方法/合规/写作/性能）+ 知识条目 `prescan_pattern` 字段动态派生规则（`PSCAN-NP{id}`）。命中自动回填 hit_count，`--no-writeback` 只读模式。由 `np_run.py knowledge prescan <src_dir>` 调用。

## 管理命令

```bash
np_run.py knowledge add NP{NNN} --draft      # 新增/草稿条目
np_run.py knowledge update NP{NNN} --field root_cause="..."
np_run.py knowledge promote DRAFT-001         # 提升草稿为正式（自动分配 NP 编号 + doc + index）
np_run.py knowledge validate                  # 一致性校验（doc↔kv 配套、字段完整、severity 合法、索引连续）
np_run.py knowledge engine "症状文本"         # 独立引擎匹配（--trace 输出检索轨迹）
np_run.py knowledge prescan <src_dir> [--json] [--no-writeback]
np_run.py knowledge recipe-search "主题" [--stage X] [--metrics a,b] [--add R### --topics ...]
                                              # 正向配方检索（成功案例找最相似骨架；--rebuild 重建目录）
np_run.py knowledge kb-report [--scan-logs <glob>]
                                              # 知识库月报：活跃度 + 预扫描命中 + 未命中采购清单
```

> 正向配方与 KB 月报移植自上游 `recipe_search.py` / `kb_report.py`，详见 `docs/DEEP-MINE-openharmony.md` M1/M5。

---

*knowledge-graph v1.0 — 2026-08-24 — 对齐架构 v2*

*v1.1 — 2026-08-28 — 结构修正：目录树 principles 文件名对齐实际 `principles.json`；预扫描规则计数对齐当前 13 条/5 类（统计/一致性/引用/方法/合规）；管理命令统一 CLI 命名为 `np_run.py`。*

*v1.2 — 2026-08-28 — 多类型知识（ktype）：新增 `ktype` 维度（error/idea/experiment/perf/writing），正向指导条目免 error_signature/root_cause，引擎以关键词+中文二元组软命中检索；类别词表扩展 idea/experiment/perf；预扫描扩展为 15 条/7 类；种子条目 NP020-031 与配方 R013-016。*
