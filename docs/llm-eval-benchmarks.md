# LLM 评测基准核心组合（登记清单）

> 状态：**仅登记，未下载，未测试**
> 下载/测试时机：等待后续项目整体接近完成后再执行
> 用途：作为后续统一评测的核心组合；按本清单逐项获取数据集/仓库并完成测试
> 说明：本文件只记录基准、获取入口与运行方式，不包含数据集本体

## 筛选标准（简要）

1. 大厂模型卡/技术报告高频引用，结果可横向对比；
2. 抗污染、有区分度（优先 AIME / LiveCodeBench / GPQA-Diamond / Terminal-Bench 等）；
3. 能力象限覆盖完整：通用知识、数学、代码、Agent、长上下文、安全、中文；
4. 可复现：优先公开数据集 + 官方 harness；
5. 与项目目的匹配（对外报告 / 内部选型 / 安全合规 / 中文应用）。

## 一、核心组合（建议先获取）

### 通用知识 / 推理

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| MMLU-Pro | 多学科知识（抗泄漏加固） | https://github.com/TIGER-AI-Lab/MMLU-Pro | 官方 repo / lm-evaluation-harness | 高 | 待下载 |
| GPQA-Diamond | 研究生级科学推理 | https://github.com/idavidrein/gpqa | 官方 repo / harness | 高 | 待下载 |
| Humanity's Last Exam (HLE) | 专家级难题（天花板） | https://huggingface.co/datasets/cais/hle | 官方 eval / harness | 高 | 待下载 |
| SimpleQA | 短问答事实性 / 幻觉 | https://openai.com/index/introducing-simpleqa/ | openai/simple-evals | 高 | 待下载 |

### 数学

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| AIME 2024 / AIME 2025 | 竞赛级数学（抗污染） | 检索 Hugging Face “AIME 2025” 数据集；AIME 官方年度题目 | 官方题集 / harness | 高 | 待下载 |
| MATH-500 | 数学推理（500 题子集，轻量） | MATH 仓库子集：https://github.com/hendrycks/math | lm-evaluation-harness | 中 | 待下载 |
| GSM8K（备选基线） | 小学级数学 | https://github.com/openai/grade-school-math | harness | 低 | 待下载 |

### 代码

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| HumanEval+ (EvalPlus) | 函数级代码生成（更严） | https://github.com/evalplus/evalplus | 官方 repo | 中 | 待下载 |
| LiveCodeBench | 实时竞赛题（防污染） | https://github.com/LiveCodeBench/LiveCodeBench | 官方 repo | 高 | 待下载 |
| SWE-bench Verified | 真实 GitHub issue 修复（agentic SE） | https://github.com/princeton-nlp/SWE-bench ；子集说明：https://openai.com/index/introducing-swe-bench-verified/ | 官方 Docker 镜像 | 高 | 待下载 |
| Terminal-Bench | 真实终端 agent | https://www.tbench.ai/ | 官方工具链 | 高 | 待下载 |
| SWE-Lancer（备选/进阶） | 真实自由职业软件任务 | https://openai.com/index/swe-lancer/ | 官方 repo | 低 | 待下载 |
| Aider-Polyglot（备选/进阶） | 多语言代码编辑 | https://aider.chat/docs/leaderboards/ | aider 官方 | 低 | 待下载 |

### Agent / 工具调用

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| WebArena | 网页端自主 agent | https://webarena.dev/ | 官方环境（Docker） | 中 | 待下载 |
| OSWorld | 桌面 GUI 长程操作 | https://os-world.github.io/ | 官方虚拟机环境 | 中 | 待下载 |
| BFCL | 函数调用（工具调用） | https://gorilla.cs.berkeley.edu/leaderboard.html | 官方 repo | 高 | 待下载 |
| AgentBench（备选） | 多环境 agent 综合 | https://github.com/THUDM/AgentBench | 官方 repo | 低 | 待下载 |

### 长上下文

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| RULER | 长上下文检索 / 多跳 | GitHub 检索 “RULER benchmark”（NVIDIA/RULER） | 官方 repo | 中 | 待下载 |
| Needle in a Haystack | 长上下文烟测 | https://github.com/gkamradt/LLMTest_NeedleInAHaystack | 官方 repo | 高 | 待下载 |
| LongBench / LongBench v2（备选） | 长文本综合任务 | https://github.com/THUDM/LongBench | 官方 repo | 低 | 待下载 |

### 安全 / 真实性

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| TruthfulQA | 真实性 / 幻觉 | https://github.com/sylinrl/TruthfulQA | harness | 高 | 待下载 |
| XSTest | 过度拒答安全测试 | GitHub 检索 “XSTest”（安全误拒测试集） | 官方 repo | 中 | 待下载 |
| MLCommons AILuminate / MLC-AIS | 行业 AI 安全基准 | https://mlcommons.org/ailuminate/ | 官方评测流程 | 中 | 待下载 |

### 中文

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| C-Eval | 中文多学科知识 | https://github.com/SJTU-LIT/ceval | OpenCompass / harness | 高 | 待下载 |
| CMMLU | 中文多学科（更贴合中文文化） | https://github.com/haonan-li/CMMLU | OpenCompass / harness | 高 | 待下载 |
| SuperCLUE | 中文综合榜单（含 agent） | https://www.superclueai.com/ | 官方评测体系 | 中 | 待下载 |

### 对话偏好 / 对齐

| 基准 | 能力维度 | 获取入口 | 运行方式 | 优先级 | 状态 |
|---|---|---|---|---|---|
| Arena-Hard | 人类偏好（Hard 子集） | https://github.com/lm-sys/arena-hard | 官方 repo | 中 | 待下载 |
| MT-Bench | 裁判打分对话质量 | https://github.com/lm-sys/FastChat | FastChat 组件 | 低 | 待下载 |

### 评测框架 / harness

| 框架 | 用途 | 获取入口 | 说明 | 状态 |
|---|---|---|---|---|
| OpenCompass | 国内统一跑分（中文+英文+agent） | https://github.com/open-compass/opencompass | 建议国内路线主 harness | 待下载 |
| lm-evaluation-harness | 国际通用跑分（500+ 任务） | https://github.com/EleutherAI/lm-evaluation-harness | 建议国际路线主 harness | 待下载 |
| Inspired 检查：Inspect AI | 安全/agent 评测框架 | https://www.aisi.gov.uk/blog/inspect-evals | 安全/合规向 | 待下载 |

## 二、后续计划

1. 项目整体接近完成时，按“核心组合（高优先级）→ 备选”顺序开始获取；
2. 先搭 OpenCompass 或 lm-evaluation-harness，再逐项登记下载完成状态；
3. 重量级环境（SWE-bench / Terminal-Bench / OSWorld / WebArena）用官方 Docker 或虚拟机，避免自建环境；
4. 测试前确认数据集版本、随机种子与评测脚本版本，保证结果可复现。
