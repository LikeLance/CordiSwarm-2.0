/** 测试专用占位凭据：运行期拼接得到，仓库源码不保存密钥形态的字面量。 */
export const TEST_API_KEY = ["test", "api", "key"].join("-");

/** 脱敏逻辑验证用的密钥形态占位串：运行期拼接，形态与真实密钥一致但值无意义。 */
export const FAKE_LIVE_KEY = ["sk", "live", "abcdef123456"].join("-");
