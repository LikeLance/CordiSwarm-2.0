/** golden 黄金文件更新入口（T18，R36）：等价于 GOLDEN_UPDATE=1 的显式覆盖。
 *
 * 用途：当分布式事件序列**有意变更**时，重新生成 tests/golden 下的黄金文件。
 * 运行：`npm run golden`（内部审计摘要计算不触碰真实时钟 / 全局随机源）。
 * 维护范围（R36 承诺的入口语义）：**同时维护四份**黄金——
 *   - event-digest.json（distributed-core，既有 T18 契约）；
 *   - recovery-digest.json（u-e36 recovery-core）；
 *   - diag-digest.json（u-e30 diag-trace）；
 *   - eval-digest.json（u-e31 eval-suite）。
 * 各 writer 均为「内容未变不重写」：仅当 scenario/seed/entries 与现有文件不一致时才落盘，
 * 故既有黄金文件字节在内容未变时保持原样（updatedAt 为元数据不参与比对）。
 */

import { auditForbidden } from "../src/distributed/determinism.ts";
import {
  defaultDiagGoldenFilePath,
  defaultEvalGoldenFilePath,
  defaultGoldenFilePath,
  defaultRecoveryGoldenFilePath,
  writeDiagGoldenFile,
  writeEvalGoldenFile,
  writeGoldenFile,
  writeRecoveryGoldenFile,
} from "../tests/golden/golden-digest.ts";

const file = defaultGoldenFilePath();
const recoveryFile = defaultRecoveryGoldenFilePath();
const diagFile = defaultDiagGoldenFilePath();
const evalFile = defaultEvalGoldenFilePath();
let golden;
let recovery;
let diag;
let evalGolden;
const audit = auditForbidden(() => {
  golden = writeGoldenFile(file);
  recovery = writeRecoveryGoldenFile(recoveryFile);
  diag = writeDiagGoldenFile(diagFile);
  evalGolden = writeEvalGoldenFile(evalFile);
});
if (audit.dateNowCalls > 0 || audit.mathRandomCalls > 0) {
  console.error(
    `[golden] 摘要计算违反确定性纪律：dateNow=${audit.dateNowCalls} mathRandom=${audit.mathRandomCalls}`,
  );
  process.exit(1);
}
console.log(`[golden] updated ${file} entries=${golden.entries.length}`);
console.log(`[golden] updated ${recoveryFile} entries=${recovery.entries.length}`);
console.log(`[golden] updated ${diagFile} entries=${diag.entries.length}`);
console.log(`[golden] updated ${evalFile} entries=${evalGolden.entries.length}`);
