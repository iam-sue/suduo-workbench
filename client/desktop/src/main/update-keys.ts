/**
 * 更新清单的公钥（桌面应用热更新，技术设计 §4.1）：Ed25519，SPKI DER 的 base64。
 * 外壳只装用这里某一把公钥验过签的清单；私钥在 GitHub 仓库密钥 SUDUO_UPDATE_SIGNING_KEY 与所有者本机钥匙串里，不进仓库。
 *
 * 换钥匙：先发一个同时带新旧两把公钥的安装包，等使用者装上，再换私钥；最后再去掉旧公钥。
 */
export const UPDATE_PUBLIC_KEYS: readonly string[] = ["MCowBQYDK2VwAyEAO4viJNSE/oO5Dm/7GcUz5Wuz5oUn2nWehJQ+qut1eNY="];
