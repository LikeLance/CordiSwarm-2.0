/**
 * 模型参数匹配回归：逐个 id 输出自动匹配到的别名、上下文、输出上限、输入模态与思考档位数。
 *
 * 用法（在远端或本地 runtime 目录）：
 *   node scripts/check_model_match.mjs                      # 用内置样本
 *   node scripts/check_model_match.mjs gpt-6-luna kimi-k2   # 指定 id
 *
 * 数据来源为运行时构建产物 dist/providers/model-catalog.js（内置 models.dev + OpenRouter 注册表）。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIST = path.resolve(process.cwd(), 'dist/providers/model-catalog.js');
if (!existsSync(DIST)) {
  console.error('未找到 ' + DIST + '：请先在 runtime 目录执行 npm run build');
  process.exit(1);
}
const { knownModelDefaults, autoModelLabel, modelRegistrySize } = await import(pathToFileURL(DIST).href);

const DEFAULT_SAMPLES = [
  'gpt-6-luna',
  'gpt-reserve',
  'claude-opus-4-20250514',
  'codex-auto-review',
  'gemini-2.5-pro',
  'deepseek-v4-pro',
  'glm-5.3-flash',
  'kimi-k2.7-code',
  'qwen3.8-flash',
  'hy3',
  'mimo-v2.5',
  'gpt-image-2.5-flare',
  'acme-mystery-1',
];

const ids = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_SAMPLES;
let hit = 0;
for (const id of ids) {
  const spec = knownModelDefaults(id);
  const efforts = spec && spec.reasoningEfforts ? Object.keys(spec.reasoningEfforts).length : 0;
  const ctx = spec && spec.contextWindow ? spec.contextWindow : '-';
  const max = spec && spec.maxTokens ? spec.maxTokens : '-';
  const input = spec && spec.input ? spec.input.join('+') : '-';
  if (spec) hit += 1;
  console.log(
    (spec ? 'HIT  ' : 'MISS ') +
      id.padEnd(32) +
      ' ' +
      autoModelLabel(id).padEnd(24) +
      ' ctx=' +
      String(ctx).padEnd(8) +
      ' max=' +
      String(max).padEnd(7) +
      ' input=' +
      input.padEnd(11) +
      ' efforts=' +
      efforts,
  );
}
console.log('命中 ' + hit + '/' + ids.length + '；注册表条目 ' + modelRegistrySize());
