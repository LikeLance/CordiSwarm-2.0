# 实验对比 · run3m69p6qm

| 运行 | 实验编号 | 实验 | 类型 | 指标 | 数值 | 基线编号 | 差值 | 单位 | 数据集 | 划分 | 指标文件 | 日志 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| run3m69p6qm | scan | 顺序扫描 | 基线 | latency_ms | 6.145600000000002 |  | — | ms | runtime/src/swarm/agent-session.ts | test | metrics-scan.json | job1jyycrog.log |
| run3m69p6qm | scan | 顺序扫描 | 基线 | hits | 1600 |  | — | 次 | runtime/src/swarm/agent-session.ts | test | metrics-scan.json | job1jyycrog.log |
| run3m69p6qm | index | 集合索引 | 对比 | latency_ms | 0.12199999999999989 | scan | -6.0236 | ms | runtime/src/swarm/agent-session.ts | test | metrics-index.json | jobaw6n3mqm.log |
| run3m69p6qm | index | 集合索引 | 对比 | hits | 1600 | scan | 0 | 次 | runtime/src/swarm/agent-session.ts | test | metrics-index.json | jobaw6n3mqm.log |
| run3m69p6qm | unique | 仅去重，保留线性查找 | 消融 | latency_ms | 1.135900000000003 | scan | -5.0097 | ms | runtime/src/swarm/agent-session.ts | test | metrics-unique.json | job3ma4aems.log |
| run3m69p6qm | unique | 仅去重，保留线性查找 | 消融 | hits | 1600 | scan | 0 | 次 | runtime/src/swarm/agent-session.ts | test | metrics-unique.json | job3ma4aems.log |
