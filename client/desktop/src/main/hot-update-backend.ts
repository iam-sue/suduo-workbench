import { rmSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_SHELL_LEVEL, type DesktopUpdateChannel } from "@suduo/client-contracts";
import { downloadPayload, extractPayload } from "./payload-install.js";
import type { PayloadStore } from "./payload-store.js";
import { decideUpdate, verifyManifest, type UpdateManifest } from "./update-manifest.js";
import type { HotUpdateBackend } from "./updater.js";

/** GitHub 仓库地址（正式与预览通道的更新清单都挂在这个仓库的 Release 上）。 */
export const UPDATE_REPO_URL = "https://github.com/wukong988/suduo-workbench";
const MANIFEST_FILENAME = "suduo-update.json";
/** 更新清单的响应体上限：正常只有几百字节，超过 64 KB 直接拒绝，避免被异常响应撑爆内存。 */
export const MAX_MANIFEST_BYTES = 64 * 1024;

export interface HotUpdateBackendText {
  manifestTooLarge: string;
  manifestBadSignature: string;
  manifestInvalid: string;
  manifestWrongChannel: string;
  downloadFailed(detail: string): string;
  verifyFailed: string;
  extractFailed: string;
}

export interface CreateHotUpdateBackendInput {
  store: PayloadStore;
  fetch: typeof fetch;
  feedUrl: string | null;
  publicKeys: readonly string[];
  allowInsecureUrl: boolean;
  skipChannelCheck: boolean;
  modulesFrom: string;
  currentBuild(): string | null;
  log(line: string): void;
  text(): HotUpdateBackendText;
}

/** 算出指定通道的更新清单地址；指定了测试更新源 feedUrl 时不分通道，直接取其下的 suduo-update.json。 */
export function manifestUrlFor(feedUrl: string | null, channel: DesktopUpdateChannel): string {
  if (feedUrl !== null) {
    const base = feedUrl.endsWith("/") ? feedUrl : `${feedUrl}/`;
    return new URL(MANIFEST_FILENAME, base).toString();
  }
  if (channel === "preview") {
    return `${UPDATE_REPO_URL}/releases/download/preview/${MANIFEST_FILENAME}`;
  }
  return `${UPDATE_REPO_URL}/releases/latest/download/${MANIFEST_FILENAME}`;
}

/**
 * 热更新后端（桌面应用热更新 技术设计 §四、§5.2）：不依赖 Electron（fetch 由主进程传入 net.fetch）。
 * 负责拉取并验签更新清单、判断走热更新还是整包、下载并校验解压业务包。
 */
export function createHotUpdateBackend(input: CreateHotUpdateBackendInput): HotUpdateBackend {
  return {
    async fetchManifest(channel) {
      const url = manifestUrlFor(input.feedUrl, channel);
      const response = await input.fetch(url, { cache: "no-store" });
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${String(response.status)}`);
      }

      const rawText = await readLimitedText(response, MAX_MANIFEST_BYTES, () => input.text().manifestTooLarge);
      const expectedChannel = input.skipChannelCheck ? null : channel;
      const verified = verifyManifest(rawText, input.publicKeys, expectedChannel, {
        allowInsecureUrl: input.allowInsecureUrl,
      });
      if (!verified.ok) {
        input.log(`hot-update: manifest rejected (${verified.reason}) from ${url}`);
        const t = input.text();
        if (verified.reason === "signature") throw new Error(t.manifestBadSignature);
        if (verified.reason === "channel") throw new Error(t.manifestWrongChannel);
        throw new Error(t.manifestInvalid);
      }
      return verified.manifest;
    },

    decide(manifest) {
      const builtIn = input.store.builtIn();
      if (builtIn === null) return "full";
      return decideUpdate({
        manifest,
        currentBuild: input.currentBuild(),
        installedBase: builtIn.base,
        shellLevel: DESKTOP_SHELL_LEVEL,
        failedBuilds: input.store.state().failed,
      });
    },

    pending() {
      const build = input.store.state().pending;
      if (build === null) return null;
      const meta = input.store.readMeta(build);
      if (meta === null) return null;
      return { build: meta.build, version: meta.version };
    },

    has(build) {
      return input.store.has(build);
    },

    async prepare(manifest: UpdateManifest, onProgress: (percent: number) => void): Promise<void> {
      const zipFile = join(input.store.downloadsDir(), `suduo-payload-${manifest.build}.zip`);
      const targetDir = input.store.payloadDir(manifest.build);

      const downloaded = await downloadPayload({
        url: manifest.payload.url,
        size: manifest.payload.size,
        sha256: manifest.payload.sha256,
        destination: zipFile,
        fetch: input.fetch,
        onProgress,
      });
      if (!downloaded.ok) {
        input.log(`hot-update: download failed (${downloaded.reason}): ${downloaded.detail}`);
        const t = input.text();
        if (downloaded.reason === "sha256" || downloaded.reason === "size") {
          throw new Error(t.verifyFailed);
        }
        throw new Error(t.downloadFailed(downloaded.detail));
      }

      try {
        const extracted = await extractPayload({
          zipFile,
          targetDir,
          expected: manifest,
          modulesFrom: input.modulesFrom,
        });
        if (!extracted.ok) {
          input.log(`hot-update: extract failed (${extracted.reason}): ${extracted.detail}`);
          const t = input.text();
          if (extracted.reason === "path" || extracted.reason === "meta") {
            throw new Error(t.verifyFailed);
          }
          throw new Error(t.extractFailed);
        }
      } finally {
        try {
          rmSync(zipFile, { force: true });
        } catch {
          // 清理临时压缩包失败不覆盖主结果；下次启动 cleanup 会再清。
        }
      }
    },
  };
}

/** 读取响应体文本，超过 maxBytes 立即中止并抛错。 */
async function readLimitedText(response: Response, maxBytes: number, tooLargeMessage: () => string): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error(tooLargeMessage());
    }
  }

  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(tooLargeMessage());
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(tooLargeMessage());
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
