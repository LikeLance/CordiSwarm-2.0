/**
 * 测试进程环境隔离（R-hermetic）：宿主机的供应商凭据与覆盖项不得进入用例。
 * providers/registry 的 resolveApiKey 会兜底读取 preset.apiKeyEnv 指向的环境变量，
 * 环境里存在真实密钥时，"未配置密钥"路径的用例会退化为真实外呼。
 */
import { tmpdir } from "node:os";
import path from "node:path";

const PROVIDER_ENV = [
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_MODEL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "DASHSCOPE_API_KEY",
  "SILICONFLOW_API_KEY",
  "OPENROUTER_API_KEY",
  "LLM_PROVIDER",
  "LLM_MODEL",
  "LLM_PROTOCOL",
  "LLM_BASE_URL",
] as const;

for (const name of PROVIDER_ENV) {
  delete process.env[name];
}

// 凭据文件兜底同样隔离：默认指向不存在的文件，需要凭据来源的用例自行设置 DSH_CREDENTIALS_FILE。
process.env.DSH_CREDENTIALS_FILE = path.join(tmpdir(), "cordiswarm-hermetic-credentials-" + String(process.pid) + ".yaml");
