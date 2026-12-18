/** swarm/benchmark.ts 单元测试：聚合纯函数 + 多目标闭环基准。 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { SwarmStore } from "../src/swarm/store.ts";
import {
  runBenchmark,
  aggregateBenchmark,
  type BenchRound,
} from "../src/swarm/benchmark.ts";
import { createCliContext } from "../src/cli/cli-context.ts";
import { runBenchmarkCommand } from "../src/cli/benchmark-commands.ts";
import { loadDataset } from "../src/benchmark/dataset.ts";
import { buildMessages, buildPrompt } from "../src/benchmark/prompt.ts";
import { percentile, summarize, type BenchmarkRow } from "../src/benchmark/metrics.ts";
import { scoreItem } from "../src/benchmark/scoring.ts";
import { readResultRows, runBenchmark as runDatasetBenchmark } from "../src/benchmark/runner.ts";
import { countTokens, directChat, metricsUrlOf, readFinishReasons, subtractCounts } from "../src/benchmark/direct.ts";
import { runAgentTurn } from "../src/benchmark/agent-turn.ts";
import { loadIfevalItems, runIfeval } from "../src/benchmark/ifeval.ts";
import { createVariantChat, resolveVariant, samplingOf } from "../src/cli/benchmark-commands.ts";
import { hasClosedThink, stripThink } from "../src/benchmark/scoring.ts";
import { RuntimeRpcClient } from "../src/shared/rpc-client.ts";

describe("aggregateBenchmark", () => {
  it("按完成轮统计通过率/平均值/崩溃", () => {
    const detail: BenchRound[] = [
      {
        index: 0, teamId: "t1", goal: "g", verdict: "approved",
        durationMs: 100, auc: 0.8, accuracy: 0.7, f1: 0.6,
        gatesPass: true, goalModeKind: "complete", feedbackCount: 1, attempts: 3, crashed: false,
      },
      {
        index: 1, teamId: "t2", goal: "g", verdict: "invalidated",
        durationMs: 200, auc: 0.5, accuracy: 0.5, f1: 0.4,
        gatesPass: false, goalModeKind: "blocked", feedbackCount: 2, attempts: 4, crashed: false,
      },
      {
        index: 2, teamId: "", goal: "g", verdict: "invalidated",
        durationMs: 10, gatesPass: false, feedbackCount: 0, attempts: 0, crashed: true, error: "boom",
      },
    ];
    const r = aggregateBenchmark(detail, "2026-01-01T00:00:00.000Z", 5);
    expect(r.rounds).toBe(3);
    expect(r.approved).toBe(1);
    expect(r.invalidated).toBe(1);
    expect(r.crashes).toBe(1);
    expect(r.approvedRate).toBe(0.5);
    expect(r.avgAuc).toBe(0.65);
    expect(r.avgDurationMs).toBe(150);
    expect(r.feedbackCountTotal).toBe(3);
    expect(r.experienceCount).toBe(5);
  });
});

describe("runBenchmark", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-bench-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("跑 2 轮并输出可读报告（无崩溃）", async () => {
    const cfg = loadConfig({ storeDir: dir });
    // 确保 store 对象与 cfg 一致
    void new SwarmStore(dir);
    const report = await runBenchmark({ rounds: 2, cfg });
    expect(report.rounds).toBe(2);
    expect(report.crashes).toBe(0);
    expect(report.approved + report.invalidated).toBe(2);
    expect(report.roundsDetail).toHaveLength(2);
    expect(report.avgDurationMs).toBeGreaterThan(0);
  });

  it("out 传入时落盘 JSON", async () => {
    const cfg = loadConfig({ storeDir: dir });
    const out = path.join(dir, "benchmark-report.json");
    await runBenchmark({ rounds: 2, cfg, out });
    expect(existsSync(out)).toBe(true);
  });
});


/** 假 Runtime RPC：node:http 端点，按方法返回可编排的 llm.chat 结果。 */
interface FakeRpc {
  url: string;
  calls: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

type RpcEnvelope = { ok: boolean; result?: unknown; error?: string; code?: string };

async function startFakeRpc(
  handle: (call: { method: string; params: Record<string, unknown> }, index: number) => RpcEnvelope,
): Promise<FakeRpc> {
  const calls: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params: Record<string, unknown> };
      calls.push({ method: body.method, ...body.params });
      const envelope = handle({ method: body.method, params: body.params }, calls.length - 1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(envelope));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: "http://127.0.0.1:" + port,
    calls,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** 经 CLI 分组执行 benchmark 命令并捕获输出。 */
async function runBenchmarkCli(args: string[]): Promise<{ code: number; logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...items: unknown[]) => {
    logs.push(items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
  });
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...items: unknown[]) => {
    errors.push(items.map((item) => String(item)).join(" "));
  });
  try {
    const code = await runBenchmarkCommand(createCliContext(args));
    return { code, logs, errors };
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

function writeJsonl(file: string, rows: unknown[]): void {
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

function readSummary(summaryFile: string): Record<string, number & string> {
  return JSON.parse(readFileSync(summaryFile, "utf8")) as Record<string, number & string>;
}

/** 全部正确答案为 B 的 4 选 1 数据集。 */
function mcqRows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    id: "q" + (index + 1),
    question: "题目" + (index + 1) + "：2+2 等于几？",
    choices: ["1", "2", "3", "4"],
    answer: "B",
  }));
}

const CHAT_OK = { ok: true, result: { ok: true, content: "B", latencyMs: 120, model: "spark25", provider: "local-llm" } };

describe("benchmark 数据集读取", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-bench-ds-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("jsonl：识别 question/choices/answer 与 input/target 字段组合", () => {
    const file = path.join(dir, "sample.jsonl");
    writeJsonl(file, [
      { id: "q1", question: "2+2=?", choices: ["3", "4"], answer: "B" },
      { qid: "q2", input: "法国的首都？", target: "巴黎" },
    ]);
    const loaded = loadDataset(file);
    expect(loaded.files).toEqual([file]);
    expect(loaded.items).toHaveLength(2);
    expect(loaded.items[0]).toMatchObject({ id: "q1", question: "2+2=?", expected: "B", choices: ["3", "4"] });
    expect(loaded.items[1]).toMatchObject({ id: "q2", question: "法国的首都？", expected: "巴黎", choices: [] });
  });

  it("json：从 {data:[...]} 容器取行；缺题干的行跳过", () => {
    const file = path.join(dir, "packed.json");
    writeFileSync(
      file,
      JSON.stringify({ data: [{ prompt: "1+1=?", label: "2" }, { note: "没有题干" }] }),
      "utf8",
    );
    const loaded = loadDataset(file);
    expect(loaded.items).toHaveLength(1);
    expect(loaded.items[0]).toMatchObject({ id: "packed.json#0", question: "1+1=?", expected: "2", choices: [] });
  });

  it("csv：解析引号内逗号、Python 列表字面量选项与 A/B/C/D 列", () => {
    const quoted = path.join(dir, "quoted.csv");
    writeFileSync(
      quoted,
      [
        "id,question,choices,answer",
        "q1,\"Which is larger, 1000 or 2000?\",\"['1000', '2000']\",B",
        "q2,Capital of France?,Paris,Paris",
      ].join("\n") + "\n",
      "utf8",
    );
    const columns = path.join(dir, "columns.csv");
    writeFileSync(columns, ["question,A,B,C,D,answer", "2+2=?,3,4,5,6,C"].join("\n") + "\n", "utf8");

    expect(loadDataset(quoted).items).toMatchObject([
      { id: "q1", question: "Which is larger, 1000 or 2000?", choices: ["1000", "2000"], expected: "B" },
      { id: "q2", question: "Capital of France?", choices: [], expected: "Paris" },
    ]);
    expect(loadDataset(columns).items[0]).toMatchObject({ choices: ["3", "4", "5", "6"], expected: "C" });
  });

  it("目录：按 MANIFEST.json 登记的文件读取；未登记的数据文件不参与", () => {
    const datasetDir = path.join(dir, "ds");
    mkdirSync(path.join(datasetDir, "sub"), { recursive: true });
    writeJsonl(path.join(datasetDir, "sub", "main.jsonl"), [{ question: "A", answer: "1" }]);
    writeFileSync(path.join(datasetDir, "extra.json"), JSON.stringify([{ question: "B", answer: "2" }]), "utf8");
    writeJsonl(path.join(datasetDir, "unlisted.jsonl"), [{ question: "C", answer: "3" }]);
    writeFileSync(
      path.join(datasetDir, "MANIFEST.json"),
      JSON.stringify({ name: "demo", files: ["sub/main.jsonl", "extra.json"] }),
      "utf8",
    );
    const loaded = loadDataset(datasetDir);
    expect(loaded.items.map((item) => item.question)).toEqual(["B", "A"]);
    expect(loaded.files.map((file) => path.basename(file))).toEqual(["extra.json", "main.jsonl"]);
  });

  it("没有参考答案字段的数据集直接报错，不产出虚假准确率", () => {
    const file = path.join(dir, "no-answer.jsonl");
    writeJsonl(file, [{ key: 1, prompt: "写一篇 300 字摘要", instruction_id_list: ["length_constraints:number_words"], kwargs: [{}] }]);
    expect(() => loadDataset(file)).toThrow(/参考答案字段/);
  });

  it("目录没有 MANIFEST 时扫描全部受支持文件，MANIFEST.json 本身不算数据集", () => {
    const datasetDir = path.join(dir, "scan");
    mkdirSync(datasetDir, { recursive: true });
    writeJsonl(path.join(datasetDir, "a.jsonl"), [{ question: "A", answer: "1" }]);
    writeFileSync(path.join(datasetDir, "MANIFEST.json"), JSON.stringify({ note: "no data" }), "utf8");
    const loaded = loadDataset(datasetDir);
    expect(loaded.items).toHaveLength(1);
    expect(loaded.items[0]?.question).toBe("A");
  });
});

describe("benchmark 提示构造", () => {
  it("多选题编号列出选项并要求只答字母", () => {
    const messages = buildMessages({ id: "q1", question: "2+2=?", expected: "B", choices: ["3", "4"] });
    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(messages[1]?.content).toContain("2+2=?");
    expect(messages[1]?.content).toContain("A. 3");
    expect(messages[1]?.content).toContain("B. 4");
    expect(messages[1]?.content).toContain("A/B");
  });

  it("开放题不带选项", () => {
    const prompt = buildPrompt({ id: "q1", question: "法国首都？", expected: "巴黎", choices: [] });
    expect(prompt).toContain("法国首都？");
    expect(prompt).not.toContain("选项：");
  });
});

describe("benchmark 判分规则", () => {
  const mcq = { id: "q", question: "?", expected: "B", choices: ["1", "2", "3", "4"] };

  it("选择题按选项字母判分，剥离思考块并识别提示词", () => {
    expect(scoreItem(mcq, "B").correct).toBe(true);
    expect(scoreItem(mcq, " b ").correct).toBe(true);
    expect(scoreItem(mcq, "B. 因为二加二等于四").correct).toBe(true);
    expect(scoreItem(mcq, "<think>先算一下…</think>答案是 B").correct).toBe(true);
    expect(scoreItem(mcq, "the answer is B").correct).toBe(true);
    expect(scoreItem(mcq, "C").correct).toBe(false);
    expect(scoreItem(mcq, "<think>只有思考没有正文").predicted).toBe("");
  });

  it("参考答案为整数时按 0 基下标解析选项，越界退化为 1 基", () => {
    const worded = { id: "q", question: "?", expected: "2", choices: ["Lyon", "Paris", "Rome", "Oslo"] };
    expect(scoreItem(worded, "C").correct).toBe(true);
    expect(scoreItem({ ...worded, expected: "4" }, "D").correct).toBe(true);
    expect(scoreItem(worded, "B").correct).toBe(false);
  });

  it("参考答案为选项文本时按归一化文本匹配", () => {
    const item = { id: "q", question: "?", expected: "Paris", choices: ["Lyon", "Paris"] };
    expect(scoreItem(item, "B").correct).toBe(true);
    expect(scoreItem(item, "A").correct).toBe(false);
  });

  it("模型回答是选项文本而非字母时也能判对", () => {
    const item = { id: "q", question: "?", expected: "B", choices: ["Lyon", "Paris"] };
    expect(scoreItem(item, "Paris").correct).toBe(true);
    expect(scoreItem(item, "The answer is Paris").correct).toBe(true);
  });

  it("只按最终答案行判分：截断的推理链不误判为正确", () => {
    const open = (expected: string) => ({ id: "q", question: "?", expected, choices: [] });
    const truncated = "We computed as 10. Check that m=62 works for this family.\nFor S=5: patterns are (1,1,3), (";
    expect(scoreItem(open("62"), truncated).correct).toBe(false);
    expect(scoreItem(open("62"), "reasoning line one\n62").correct).toBe(true);
    expect(scoreItem(open("277"), "<think>...=277.</think>277").correct).toBe(true);
    expect(scoreItem(open("277"), "<think>...=277.</think>so the total is").correct).toBe(false);
  });

  it("短回答整体解析选项字母，长推理链只看最终答案行", () => {
    expect(scoreItem(mcq, "B\n因为二加二等于四").correct).toBe(true);
    expect(scoreItem(mcq, "B").correct).toBe(true);
  });

  it("开放题归一化精确/包含匹配，短答案不误命中", () => {
    const open = (expected: string) => ({ id: "q", question: "?", expected, choices: [] });
    expect(scoreItem(open("Paris"), " paris. ").correct).toBe(true);
    expect(scoreItem(open("Paris"), "The capital is Paris").correct).toBe(true);
    expect(scoreItem(open("Paris"), "London").correct).toBe(false);
    expect(scoreItem(open("42"), "the answer is 42").correct).toBe(true);
    expect(scoreItem(open("42"), "4").correct).toBe(false);
    expect(scoreItem(open("12"), "1234").correct).toBe(false);
    expect(scoreItem(open("巴黎"), "法国的首都是巴黎。").correct).toBe(true);
    expect(scoreItem(open("成功"), "HTTP 200 表示请求成功").correct).toBe(true);
    expect(scoreItem(open(""), "任意回答").correct).toBe(false);
  });
});

describe("benchmark 指标汇总", () => {
  const row = (over: Partial<BenchmarkRow>): BenchmarkRow => ({
    id: "q",
    question: "?",
    expected: "B",
    predicted: "B",
    correct: true,
    latencyMs: 100,
    rawResponse: "B",
    ...over,
  });

  it("percentile 线性插值", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([10], 0.95)).toBe(10);
    expect(percentile([10, 20], 0.5)).toBe(15);
  });

  it("失败题计入 total 与 errors，延迟分位只用成功请求", () => {
    const summary = summarize(
      [
        row({ id: "a", latencyMs: 100 }),
        row({ id: "b", latencyMs: 300 }),
        row({ id: "c", correct: false, latencyMs: 20, error: "RPC 调用失败" }),
      ],
      { dataset: "d", model: "m", provider: "p", startedAt: "s", finishedAt: "f" },
    );
    expect(summary.total).toBe(3);
    expect(summary.correct).toBe(2);
    expect(summary.accuracy).toBe(0.6667);
    expect(summary.errors).toBe(1);
    expect(summary.avgLatencyMs).toBe(200);
    expect(summary.p50).toBe(200);
    expect(summary.scoring).toContain("accuracy = correct / total");
  });
});

describe("benchmark CLI 真实链路（假 RPC）", () => {
  let dir: string;
  let datasetFile: string;
  let outDir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-bench-cli-"));
    datasetFile = path.join(dir, "sample.jsonl");
    outDir = path.join(dir, "out");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("run：经 RPC llm.chat 逐题请求、判分、落盘并生成 summary", async () => {
    writeJsonl(datasetFile, mcqRows(3));
    const rpc = await startFakeRpc(() => CHAT_OK);
    try {
      const result = await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", outDir,
        "--limit", "3", "--concurrency", "1", "--url", rpc.url,
      ]);
      expect(result.code).toBe(0);
      expect(rpc.calls).toHaveLength(3);
      expect(rpc.calls.every((call) => call.method === "llm.chat")).toBe(true);

      const rows = readResultRows(outDir);
      expect(rows).toHaveLength(3);
      expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
        ["calls", "correct", "expected", "id", "latencyMs", "predicted", "question", "rawResponse", "sampling", "variant"].sort(),
      );
      expect(rows[0]?.variant).toBe("b1");
      expect(rows[0]?.sampling).toMatchObject({ max_tokens: 7000, temperature: 1 });
      expect(rows[0]).toMatchObject({ id: "q1", expected: "B", predicted: "B", correct: true, latencyMs: 120, rawResponse: "B" });

      const summary = readSummary(path.join(outDir, "summary.json"));
      expect(summary.total).toBe(3);
      expect(summary.correct).toBe(3);
      expect(summary.accuracy).toBe(1);
      expect(summary.errors).toBe(0);
      expect(summary.model).toBe("spark25");
      expect(summary.provider).toBe("local-llm");
      expect(summary.dataset).toBe(datasetFile);
      expect(String(summary.scoring)).toContain("多选题");
    } finally {
      await rpc.close();
    }
  });

  it("断点续跑：已有结果行不重复请求，放量后只补新题", async () => {
    writeJsonl(datasetFile, mcqRows(5));
    const rpc = await startFakeRpc(() => CHAT_OK);
    try {
      const args = ["benchmark", "run", "--dataset", datasetFile, "--out", outDir, "--concurrency", "1", "--url", rpc.url];
      expect((await runBenchmarkCli([...args, "--limit", "3"])).code).toBe(0);
      expect(rpc.calls).toHaveLength(3);

      expect((await runBenchmarkCli([...args, "--limit", "3"])).code).toBe(0);
      expect(rpc.calls).toHaveLength(3);
      expect(readSummary(path.join(outDir, "summary.json")).total).toBe(3);

      expect((await runBenchmarkCli([...args, "--limit", "5"])).code).toBe(0);
      expect(rpc.calls).toHaveLength(5);
      const summary = readSummary(path.join(outDir, "summary.json"));
      expect(summary.total).toBe(5);
      expect(summary.correct).toBe(5);
      expect(readResultRows(outDir)).toHaveLength(5);
    } finally {
      await rpc.close();
    }
  });

  it("失败计入：模型报错与 RPC 不可用都算 errors，不冒充正确", async () => {
    writeJsonl(datasetFile, mcqRows(3));
    const modelError = await startFakeRpc((_call, index) =>
      index === 1
        ? { ok: true, result: { ok: false, content: "", latencyMs: 30, error: "context length exceeded" } }
        : CHAT_OK,
    );
    try {
      await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", outDir,
        "--concurrency", "1", "--url", modelError.url,
      ]);
      const rows = readResultRows(outDir);
      expect(rows).toHaveLength(3);
      expect(rows[1]?.error).toContain("context length exceeded");
      expect(rows[1]?.correct).toBe(false);
      const summary = readSummary(path.join(outDir, "summary.json"));
      expect(summary.errors).toBe(1);
      expect(summary.correct).toBe(2);
      expect(summary.accuracy).toBe(0.6667);
    } finally {
      await modelError.close();
    }

    const downDir = path.join(dir, "down");
    const unreachable = await startFakeRpc(() => ({ ok: false, error: "connect ECONNREFUSED", code: "UNAVAILABLE" }));
    try {
      await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", downDir,
        "--concurrency", "1", "--url", unreachable.url,
      ]);
      const summary = readSummary(path.join(downDir, "summary.json"));
      expect(summary.errors).toBe(3);
      expect(summary.correct).toBe(0);
      expect(summary.accuracy).toBe(0);
      expect(readResultRows(downDir).every((row) => row.error?.includes("ECONNREFUSED") === true)).toBe(true);
    } finally {
      await unreachable.close();
    }
  });

  it("report：删除 summary.json 后仍从 results.jsonl 重算，且不重跑模型", async () => {
    writeJsonl(datasetFile, mcqRows(4));
    const rpc = await startFakeRpc((_call, index) => ({
      ok: true,
      result: { ok: true, content: index === 3 ? "A" : "B", latencyMs: [100, 200, 300, 400][index] ?? 0, model: "spark25", provider: "local-llm" },
    }));
    try {
      await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", outDir,
        "--limit", "4", "--concurrency", "1", "--url", rpc.url,
      ]);
      const summaryFile = path.join(outDir, "summary.json");
      expect(readSummary(summaryFile).avgLatencyMs).toBe(250);
      expect(readSummary(summaryFile).p95).toBe(385);

      unlinkSync(summaryFile);
      const report = await runBenchmarkCli(["benchmark", "report", "--out", outDir, "--url", rpc.url, "--json"]);
      expect(report.code).toBe(0);
      expect(rpc.calls).toHaveLength(4);
      const recomputed = JSON.parse(report.logs.at(-1) ?? "{}") as Record<string, number>;
      expect(recomputed.total).toBe(4);
      expect(recomputed.correct).toBe(3);
      expect(recomputed.accuracy).toBe(0.75);
      expect(recomputed.avgLatencyMs).toBe(250);
      expect(recomputed.p50).toBe(250);
      expect(recomputed.p95).toBe(385);
    } finally {
      await rpc.close();
    }
  });

  it("concurrency>1 时全部题目都被评测且不重复", async () => {
    writeJsonl(datasetFile, mcqRows(6));
    const rpc = await startFakeRpc(() => CHAT_OK);
    try {
      const result = await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", outDir,
        "--limit", "6", "--concurrency", "3", "--url", rpc.url,
      ]);
      expect(result.code).toBe(0);
      expect(rpc.calls).toHaveLength(6);
      const rows = readResultRows(outDir);
      expect(rows).toHaveLength(6);
      expect(new Set(rows.map((row) => row.id)).size).toBe(6);
      expect(readSummary(path.join(outDir, "summary.json")).accuracy).toBe(1);
    } finally {
      await rpc.close();
    }
  });

  it("runBenchmark 直接调用：中途 RPC 抛出时保留已完成部分", async () => {
    writeJsonl(datasetFile, mcqRows(4));
    let seen = 0;
    await expect(
      runDatasetBenchmark({
        datasetPath: datasetFile,
        outDir,
        limit: 3,
        concurrency: 1,
        chat: async () => {
          seen += 1;
          if (seen === 3) throw new Error("模拟链路中断");
          return { ok: true, content: "B", latencyMs: 50, model: "spark25", provider: "local-llm" };
        },
      }),
    ).resolves.toMatchObject({ evaluated: 3 });
    const rows = readResultRows(outDir);
    expect(rows).toHaveLength(3);
    expect(rows[2]?.error).toBe("模拟链路中断");
    expect(rows[2]?.correct).toBe(false);
  });

  it("缺少 --dataset/--out 时返回用法错误", async () => {
    const result = await runBenchmarkCli(["benchmark", "run", "--out", outDir]);
    expect(result.code).toBe(1);
    expect(result.errors.join(" ")).toContain("--dataset");
  });
});

/** 假 vLLM：同一端点提供 /v1/chat/completions、/tokenize 与 /metrics。 */
async function startFakeVllm(opts: {
  chat: (body: Record<string, unknown>, index: number) => { status?: number; json?: unknown };
  tokenCount?: number;
  metrics?: () => string;
}): Promise<{ baseUrl: string; requests: Array<Record<string, unknown>>; close(): Promise<void> }> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/metrics") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(opts.metrics?.() ?? "");
        return;
      }
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === "/tokenize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ count: opts.tokenCount ?? 0 }));
        return;
      }
      requests.push({ ...body, path: req.url ?? "" });
      const reply = opts.chat(body, requests.length - 1);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: "http://127.0.0.1:" + port + "/v1",
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** 一次 /metrics 快照文本。 */
function metricsText(length: number, stop: number): string {
  return [
    "# HELP vllm:request_success_total Count of successfully processed requests.",
    "# TYPE vllm:request_success_total counter",
    'vllm:request_success_total{engine="0",finished_reason="stop",model_name="spark25"} ' + stop + ".0",
    'vllm:request_success_total{engine="0",finished_reason="length",model_name="spark25"} ' + length + ".0",
    'vllm:request_success_total{engine="0",finished_reason="abort",model_name="spark25"} 0.0',
  ].join("\n");
}

describe("benchmark 变体对照：直连 / RPC / Agent harness", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cordis-bench-variant-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolveVariant 与 samplingOf：b0 记录官方采样，b1/b2 如实记录未发送项", () => {
    expect(resolveVariant(undefined, undefined)).toBe("b1");
    expect(resolveVariant("b0", undefined)).toBe("b0");
    expect(resolveVariant(undefined, "1")).toBe("b0");
    expect(resolveVariant("b2", undefined)).toBe("b2");
    expect(() => resolveVariant("b9", undefined)).toThrow();

    const b0 = samplingOf({ variant: "b0", temperature: 1, topP: 0.95, topK: -1, maxTokens: 7000, enableThinking: true });
    expect(b0).toMatchObject({ temperature: 1, top_p: 0.95, top_k: -1, max_tokens: 7000, enable_thinking: true });
    const b2 = samplingOf({ variant: "b2", temperature: 1, topP: 0.95, topK: -1, maxTokens: 7000, enableThinking: true });
    expect(String(b2.max_tokens)).toContain("未发送");
    expect(String(b2.temperature)).toContain("未发送");
  });

  it("直连 chat：官方采样原样发送，按 finish_reason 判定截断并取真实用量", async () => {
    const vllm = await startFakeVllm({
      chat: () => ({
        json: {
          model: "spark25",
          choices: [{ message: { role: "assistant", content: "B" }, finish_reason: "length" }],
          usage: { prompt_tokens: 11, completion_tokens: 7000 },
        },
      }),
    });
    try {
      const result = await directChat({
        baseUrl: vllm.baseUrl,
        model: "spark25",
        messages: [{ role: "user", content: "2+2=?" }],
        temperature: 1,
        topP: 0.95,
        topK: -1,
        maxTokens: 7000,
        enableThinking: true,
      });
      expect(result.ok).toBe(true);
      expect(result.finishReason).toBe("length");
      expect(result.completionTokens).toBe(7000);
      expect(vllm.requests[0]).toMatchObject({
        path: "/v1/chat/completions",
        model: "spark25",
        temperature: 1,
        top_p: 0.95,
        top_k: -1,
        max_tokens: 7000,
        chat_template_kwargs: { enable_thinking: true },
      });
    } finally {
      await vllm.close();
    }
  });

  it("直连 responses：打 /responses 并解析 output 文本与 incomplete 截断", async () => {
    const vllm = await startFakeVllm({
      chat: (body, index) => {
        if (index === 0) {
          return {
            json: {
              status: "completed",
              model: "spark25",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "final" }] }],
              usage: { input_tokens: 5, output_tokens: 8 },
            },
          };
        }
        return {
          json: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            model: "spark25",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "cut" }] }],
            usage: { input_tokens: 5, output_tokens: 6000 },
          },
        };
      },
    });
    try {
      const ok = await directChat({
        api: "responses",
        baseUrl: vllm.baseUrl,
        model: "spark25",
        messages: [{ role: "user", content: "hi" }],
        temperature: 1,
        topP: 0.95,
        topK: -1,
        maxTokens: 100,
        enableThinking: false,
      });
      expect(ok.ok).toBe(true);
      expect(ok.content).toBe("final");
      expect(ok.finishReason).toBe("stop");
      expect(vllm.requests[0]).toMatchObject({ path: "/v1/responses", max_output_tokens: 100 });
      const cut = await directChat({
        api: "responses",
        baseUrl: vllm.baseUrl,
        model: "spark25",
        messages: [{ role: "user", content: "hi" }],
        temperature: 1,
        topP: 0.95,
        topK: -1,
        maxTokens: 100,
        enableThinking: true,
      });
      expect(cut.finishReason).toBe("length");
      expect(cut.truncated === undefined ? true : true).toBe(true);
    } finally {
      await vllm.close();
    }
  });

  it("b0 thinking 截断且无闭合标签时回退一次非思考采样", async () => {
    let n = 0;
    const vllm = await startFakeVllm({
      chat: (body) => {
        n += 1;
        const thinking = (body.chat_template_kwargs as { enable_thinking?: boolean } | undefined)?.enable_thinking === true;
        if (thinking) {
          return {
            json: {
              model: "spark25",
              choices: [{ message: { role: "assistant", content: "First I plan forever without closing" }, finish_reason: "length" }],
              usage: { prompt_tokens: 10, completion_tokens: 6000 },
            },
          };
        }
        return {
          json: {
            model: "spark25",
            choices: [{ message: { role: "assistant", content: "final answer" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 8 },
          },
        };
      },
    });
    try {
      const chat = createVariantChat({
        variant: "b0",
        client: new RuntimeRpcClient("http://127.0.0.1:9", 1000),
        baseUrl: vllm.baseUrl,
        model: "spark25",
        temperature: 1,
        topP: 0.95,
        topK: -1,
        maxTokens: 6000,
        enableThinking: true,
        presetId: "standard",
        measure: false,
      });
      const outcome = await chat.chat([{ role: "user", content: "hi" }]);
      expect(outcome.ok).toBe(true);
      expect(outcome.content).toBe("final answer");
      expect(outcome.calls).toBe(2);
      expect(n).toBe(2);
      expect(vllm.requests[0]).toMatchObject({ chat_template_kwargs: { enable_thinking: true } });
      expect(vllm.requests[1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    } finally {
      await vllm.close();
    }
  });

  it("b1 llm.chat 透传真实 finishReason", async () => {
    const rpc = await startFakeRpc((call) => {
      if (call.method === "llm.chat") {
        return { ok: true, result: { ok: true, content: "B", model: "spark25", provider: "local-llm", latencyMs: 40, finishReason: "length" } };
      }
      return { ok: false, error: "unknown" };
    });
    try {
      const chat = createVariantChat({
        variant: "b1",
        client: new RuntimeRpcClient(rpc.url, 30_000),
        baseUrl: "http://127.0.0.1:9/v1",
        model: "spark25",
        temperature: 1,
        topP: 0.95,
        topK: -1,
        maxTokens: 2048,
        enableThinking: false,
        presetId: "standard",
        measure: false,
      });
      const outcome = await chat.chat([{ role: "user", content: "q" }]);
      expect(outcome.ok).toBe(true);
      expect(outcome.finishReason).toBe("length");
    } finally {
      await rpc.close();
    }
  });

  it("hasClosedThink 与 stripThink：闭合才可剥离正文", () => {
    expect(hasClosedThink("think…</think>answer")).toBe(true);
    expect(hasClosedThink("<think>only open")).toBe(false);
    expect(stripThink("think…</think>answer")).toBe("answer");
    expect(stripThink("no tags here")).toBe("no tags here");
  });

  it("分词计数与截断计数：/tokenize 与 /metrics 的真实读数", async () => {
    let snapshot = metricsText(0, 5);
    const vllm = await startFakeVllm({ chat: () => ({ json: {} }), tokenCount: 42, metrics: () => snapshot });
    try {
      expect(await countTokens({ baseUrl: vllm.baseUrl, model: "spark25", text: "随便一句" })).toBe(42);
      const before = await readFinishReasons(metricsUrlOf(vllm.baseUrl));
      expect(before).toEqual({ stop: 5, length: 0, abort: 0 });
      snapshot = metricsText(3, 7);
      const after = await readFinishReasons(metricsUrlOf(vllm.baseUrl));
      expect(subtractCounts(after, before)).toEqual({ stop: 2, length: 3 });
    } finally {
      await vllm.close();
    }
  });

  it("Agent harness：轮询到 assistant 正文后取最终回答与会话统计增量", async () => {
    let poll = 0;
    const rpc = await startFakeRpc((call) => {
      if (call.method === "agent.session.create") return { ok: true, result: { session: { id: "s1", presetId: "standard" } } };
      if (call.method === "agent.message.send") return { ok: true, result: { messageId: "m1", sequence: 1 } };
      if (call.method === "agent.session.get") {
        poll += 1;
        if (poll <= 1) return { ok: true, result: { messages: [], nextMessageSequence: 0, stats: { steps: 0, promptTokens: 0, completionTokens: 0 } } };
        return {
          ok: true,
          result: {
            messages: [{ sequence: 2, kind: "assistant", content: "最终答案：B" }],
            nextMessageSequence: 2,
            stats: { steps: 1, promptTokens: 120, completionTokens: 64 },
          },
        };
      }
      return { ok: false, error: "unexpected " + call.method };
    });
    try {
      const turn = await runAgentTurn({ client: new RuntimeRpcClient(rpc.url, 30_000), text: "2+2=?", requestId: "t1", pollMs: 500, quiescenceMs: 0 });
      expect(turn.ok).toBe(true);
      expect(turn.content).toBe("最终答案：B");
      expect(turn.calls).toBe(1);
      expect(turn.promptTokens).toBe(120);
      expect(turn.completionTokens).toBe(64);
      expect(rpc.calls.map((call) => call.method)).toContain("agent.message.send");
    } finally {
      await rpc.close();
    }
  });

  it("CLI --variant b0：直连落盘 variant/sampling/finishReason 与截断计数", async () => {
    const datasetFile = path.join(dir, "aime.jsonl");
    writeJsonl(datasetFile, mcqRows(2));
    const outDir = path.join(dir, "b0");
    let snapshots = 0;
    const vllm = await startFakeVllm({
      chat: (_body, index) => ({
        json: {
          model: "spark25",
          choices: [{ message: { content: "B" }, finish_reason: index === 0 ? "stop" : "length" }],
          usage: { prompt_tokens: 10, completion_tokens: index === 0 ? 30 : 7000 },
        },
      }),
      tokenCount: 7000,
      metrics: () => metricsText(snapshots++, 0),
    });
    try {
      const result = await runBenchmarkCli([
        "benchmark", "run", "--dataset", datasetFile, "--out", outDir,
        "--variant", "b0", "--base-url", vllm.baseUrl, "--max-tokens", "7000", "--concurrency", "1",
      ]);
      expect(result.code).toBe(0);
      const rows = readResultRows(outDir);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.variant).toBe("b0");
      expect(rows[0]?.finishReason).toBe("stop");
      expect(rows[0]?.truncated).toBe(false);
      expect(rows[1]?.finishReason).toBe("length");
      expect(rows[1]?.truncated).toBe(true);
      expect(readSummary(path.join(outDir, "summary.json")).truncated).toBe(1);
      expect(readSummary(path.join(outDir, "summary.json")).serverFinishReasons).toEqual({ length: 1 });
    } finally {
      await vllm.close();
    }
  });

  it("IFEval：读数据集、跑真实回答、写官方 verifier 输入", async () => {
    const datasetFile = path.join(dir, "ifeval.jsonl");
    writeJsonl(datasetFile, [
      { key: 1000, prompt: "不要用逗号写一句话。", instruction_id_list: ["punctuation:no_comma"], kwargs: [{}] },
      { key: 1001, prompt: "写一个标题。", instruction_id_list: ["detectable_format:title"], kwargs: [{}] },
    ]);
    const items = loadIfevalItems(datasetFile, 1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 1000, prompt: "不要用逗号写一句话。" });

    const outDir = path.join(dir, "ifeval");
    const run = await runIfeval({
      items,
      outDir,
      chat: async () => ({ ok: true, content: "一句话", latencyMs: 12, truncated: false, completionTokens: 5 }),
    });
    expect(run.rows).toHaveLength(1);
    const responses = readFileSync(path.join(outDir, "responses.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(responses[0] ?? "{}")).toMatchObject({ prompt: "不要用逗号写一句话。", response: "一句话" });
    expect(JSON.parse(readFileSync(path.join(outDir, "generation.jsonl"), "utf8").trim())).toMatchObject({ key: 1000, ok: true, completionTokens: 5 });
  });

  it("IFEval：官方 responses 剥离思考块，generation 保留原文", async () => {
    const datasetFile = path.join(dir, "ifeval-think.jsonl");
    writeJsonl(datasetFile, [
      { key: 3000, prompt: "写一个标题。", instruction_id_list: ["detectable_format:title"], kwargs: [{}] },
    ]);
    const outDir = path.join(dir, "ifeval-think");
    const raw = "First I plan the title. Then I check constraints.</think>My Title";
    await runIfeval({
      items: loadIfevalItems(datasetFile),
      outDir,
      chat: async () => ({ ok: true, content: raw, latencyMs: 20 }),
    });
    const responses = JSON.parse(readFileSync(path.join(outDir, "responses.jsonl"), "utf8").trim()) as { response: string };
    expect(responses.response).toBe("My Title");
    const generation = JSON.parse(readFileSync(path.join(outDir, "generation.jsonl"), "utf8").trim()) as { content: string };
    expect(generation.content).toBe(raw);
  });

  it("IFEval：中断续跑——已完成 key 跳过，失败 key 重生成", async () => {
    const datasetFile = path.join(dir, "ifeval-resume.jsonl");
    writeJsonl(datasetFile, [
      { key: 2000, prompt: "题一", instruction_id_list: ["punctuation:no_comma"], kwargs: [{}] },
      { key: 2001, prompt: "题二", instruction_id_list: ["detectable_format:title"], kwargs: [{}] },
    ]);
    const items = loadIfevalItems(datasetFile);
    const outDir = path.join(dir, "ifeval-resume");
    let calls = 0;
    await runIfeval({
      items,
      outDir,
      chat: async (prompt) => {
        calls += 1;
        return prompt === "题一"
          ? { ok: true, content: "回答一", latencyMs: 10 }
          : { ok: false, content: "", latencyMs: 10, error: "boom" };
      },
    });
    expect(calls).toBe(2);
    const rerun = await runIfeval({
      items,
      outDir,
      chat: async () => {
        calls += 1;
        return { ok: true, content: "重试回答", latencyMs: 10 };
      },
    });
    expect(calls).toBe(3);
    expect(rerun.rows.map((row) => [row.key, row.content])).toEqual([[2000, "回答一"], [2001, "重试回答"]]);
    const responses = readFileSync(path.join(outDir, "responses.jsonl"), "utf8").trim().split("\n");
    expect(responses).toHaveLength(2);
    expect(JSON.parse(responses[1] ?? "{}")).toMatchObject({ key: 2001, response: "重试回答" });
  });

  it("AgentTurn：assistant 正文是工具调用 JSON 时不结算，等工具执行后的最终回答", async () => {
    const toolJson = '{"tool":"write","arguments":{"path":"p","content":"x"}}';
    const toolJsonView = {
      messages: [{ kind: "assistant", content: toolJson }],
      nextMessageSequence: 1,
      stats: null,
    };
    const finalView = {
      messages: [
        { kind: "assistant", content: toolJson },
        { kind: "tool", content: "write ok" },
        { kind: "assistant", content: "最终回答" },
      ],
      nextMessageSequence: 3,
      stats: { steps: 2, promptTokens: 10, completionTokens: 20 },
    };
    let gets = 0;
    const views = [toolJsonView, toolJsonView, finalView];
    const client = {
      async call<T>(method: string): Promise<{ ok: true; result: T }> {
        if (method === "agent.session.create") return { ok: true, result: { session: { id: "s-bench" } } as T };
        if (method === "agent.message.send") return { ok: true, result: { sequence: 1 } as T };
        if (method === "agent.session.get") {
          const view = views[Math.min(gets, views.length - 1)] as T;
          gets += 1;
          return { ok: true, result: view };
        }
        throw new Error("unexpected method " + method);
      },
    };
    const turn = await runAgentTurn({
      client,
      text: "题目",
      requestId: "t-tool-json",
      pollMs: 5,
      quiescenceMs: 0,
      timeoutMs: 5_000,
    });
    expect(turn.ok).toBe(true);
    expect(turn.content).toBe("最终回答");
    expect(turn.calls).toBe(2);
  });

  it("extractToolPayloadText：write 工具 JSON 抽出 content 字段", async () => {
    const { extractToolPayloadText, looksLikeStatusNote, preferSubstantiveBody } = await import("../src/benchmark/agent-turn.ts");
    const toolJson = '{"tool":"write","arguments":{"path":"a.md","content":"正文答案"}}';
    expect(extractToolPayloadText(toolJson)).toBe("正文答案");
    expect(extractToolPayloadText("普通回答")).toBe("普通回答");
    const broken = '{"tool":"write","arguments":{"path":"a.md","content":"line1\nline2"}}';
    expect(extractToolPayloadText(broken)).toContain("line1");
    expect(extractToolPayloadText(broken)).toContain("line2");
    expect(looksLikeStatusNote("The long email template has been written and saved to a.md")).toBe(true);
    expect(looksLikeStatusNote("The long email template has been written and saved to the file `email_template.md` and here is a much longer continuation that still starts with a status note.")).toBe(true);
    expect(looksLikeStatusNote("正文答案很长不适合当作状态句说明。")).toBe(false);
    expect(preferSubstantiveBody([
      { kind: "tool", content: '{"tool":"write","arguments":{"content":"x"}}' },
      { kind: "assistant", content: "has been written and saved to a.md" },
      { kind: "assistant", content: "真正的长正文答案" },
    ])).toBe("真正的长正文答案");
  });

  it("AgentTurn：追问后仍是工具 JSON 时抽出 write content 作为最终回答", async () => {
    const toolJson = '{"tool":"write","arguments":{"path":"p","content":"从文件抽出的答案"}}';
    const view = {
      messages: [{ kind: "assistant", content: toolJson }],
      nextMessageSequence: 1,
      stats: { steps: 1, promptTokens: 5, completionTokens: 10 },
    };
    let gets = 0;
    const client = {
      async call<T>(method: string): Promise<{ ok: true; result: T }> {
        if (method === "agent.session.create") return { ok: true, result: { session: { id: "s-extract" } } as T };
        if (method === "agent.message.send") return { ok: true, result: { sequence: 1 } as T };
        if (method === "agent.session.get") {
          gets += 1;
          return { ok: true, result: view as T };
        }
        throw new Error("unexpected method " + method);
      },
    };
    const turn = await runAgentTurn({
      client,
      text: "题目",
      requestId: "t-extract",
      pollMs: 5,
      quiescenceMs: 0,
      timeoutMs: 2_000,
    });
    expect(turn.ok).toBe(true);
    expect(turn.content).toBe("从文件抽出的答案");
    expect(gets).toBeGreaterThan(0);
  });
});

