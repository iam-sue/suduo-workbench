import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { cp, mkdir, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { unzipSync } from "fflate";
import { parsePayloadMeta, type PayloadMeta, type UpdateManifest } from "./update-manifest.js";

export interface DownloadPayloadInput {
  url: string;
  size: number;
  sha256: string;
  destination: string;
  fetch: typeof fetch;
  onProgress(percent: number): void;
  signal?: AbortSignal;
}

export type DownloadPayloadResult =
  | { ok: true }
  | { ok: false; reason: "http" | "size" | "sha256" | "network"; detail: string };

export interface ExtractPayloadInput {
  zipFile: string;
  targetDir: string;
  expected: UpdateManifest;
  modulesFrom: string;
}

export type ExtractPayloadResult =
  | { ok: true; meta: PayloadMeta }
  | { ok: false; reason: "zip" | "path" | "meta" | "modules"; detail: string };

const DRIVE_LETTER_PATTERN = /^[a-zA-Z]:/;

/**
 * 流式下载业务包到 destination + ".part"，边写边算 sha256 并上报百分比进度。
 * 超过清单声明的 size 立即中止；完成后核对字节数与 sha256，全部通过才改名为 destination。
 * 任何失败都会删掉 .part。
 */
export async function downloadPayload(input: DownloadPayloadInput): Promise<DownloadPayloadResult> {
  if (!Number.isSafeInteger(input.size) || input.size <= 0) {
    return { ok: false, reason: "size", detail: `Invalid expected size: ${String(input.size)}` };
  }

  let response: Response;
  try {
    response = await input.fetch(input.url, input.signal !== undefined ? { signal: input.signal } : undefined);
  } catch (error) {
    return { ok: false, reason: "network", detail: errorMessage(error) };
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, reason: "http", detail: `HTTP ${String(response.status)}` };
  }
  if (response.body === null) {
    return { ok: false, reason: "network", detail: "Response body is empty" };
  }

  const partFile = `${input.destination}.part`;
  mkdirSync(dirname(input.destination), { recursive: true });

  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let handle: FileHandle | null = null;
  let completed = false;
  let received = 0;
  let lastPercent = -1;

  try {
    handle = await open(partFile, "w");
    while (true) {
      if (input.signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "network", detail: "Download aborted" };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;

      received += value.byteLength;
      if (received > input.size) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          reason: "size",
          detail: `Download exceeded expected size ${String(input.size)} bytes`,
        };
      }

      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await handle.write(value, offset, value.byteLength - offset);
        offset += result.bytesWritten;
      }

      const percent = Math.min(100, Math.floor((received / input.size) * 100));
      if (percent !== lastPercent) {
        lastPercent = percent;
        input.onProgress(percent);
      }
    }

    await handle.close();
    handle = null;

    if (received !== input.size) {
      return {
        ok: false,
        reason: "size",
        detail: `Expected ${String(input.size)} bytes, received ${String(received)} bytes`,
      };
    }

    const digest = hash.digest("hex");
    if (digest.toLowerCase() !== input.sha256.toLowerCase()) {
      return {
        ok: false,
        reason: "sha256",
        detail: `Expected sha256 ${input.sha256}, got ${digest}`,
      };
    }

    renameSync(partFile, input.destination);
    completed = true;
    return { ok: true };
  } catch (error) {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: "network", detail: errorMessage(error) };
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    if (!completed) {
      removeQuietly(partFile);
    }
  }
}

/**
 * 解压业务包到 targetDir + ".tmp"，校验路径与 payload.json，复制底座的 node_modules，
 * 全部完成后改名为 targetDir。任何失败都删掉 .tmp 且不改动 targetDir。
 *
 * 在主进程里跑：读写文件与复制 node_modules（几千个文件，实测要一秒左右）都用异步接口，不卡住窗口与托盘；
 * 只有解开压缩包本身是同步的（几 MB，约一百毫秒）。
 */
export async function extractPayload(input: ExtractPayloadInput): Promise<ExtractPayloadResult> {
  const targetDir = resolve(input.targetDir);
  const tmpDir = `${targetDir}.tmp`;

  // 解压前先清掉可能残留的 .tmp，失败时也由 finally 清理。
  await removeTreeQuietly(tmpDir);

  let entries: Record<string, Uint8Array>;
  try {
    const zipBytes = await readFile(input.zipFile);
    entries = unzipSync(zipBytes);
  } catch (error) {
    return { ok: false, reason: "zip", detail: errorMessage(error) };
  }

  // 逐条目检查路径（禁止绝对路径、..、反斜杠、盘符、空字节、node_modules 及越界落点）。
  const validated: Array<{ isDir: boolean; dest: string; data: Uint8Array }> = [];
  for (const [entryName, data] of Object.entries(entries)) {
    const check = validateEntryPath(entryName, tmpDir);
    if (!check.ok) {
      return { ok: false, reason: "path", detail: check.detail };
    }
    validated.push({ isDir: check.isDir, dest: check.dest, data });
  }

  let completed = false;
  try {
    await mkdir(tmpDir, { recursive: true });
    for (const item of validated) {
      if (item.isDir) {
        await mkdir(item.dest, { recursive: true });
      } else {
        await mkdir(dirname(item.dest), { recursive: true });
        await writeFile(item.dest, item.data);
      }
    }

    const metaCheck = verifyExtractedMeta(tmpDir, input.expected);
    if (!metaCheck.ok) {
      return { ok: false, reason: "meta", detail: metaCheck.detail };
    }

    if (!isExistingDirectory(input.modulesFrom)) {
      return { ok: false, reason: "modules", detail: `Missing base node_modules: ${input.modulesFrom}` };
    }
    try {
      await cp(input.modulesFrom, join(tmpDir, "node_modules"), { recursive: true });
    } catch (error) {
      return { ok: false, reason: "modules", detail: errorMessage(error) };
    }

    await rm(targetDir, { recursive: true, force: true });
    await rename(tmpDir, targetDir);
    completed = true;
    return { ok: true, meta: metaCheck.meta };
  } catch (error) {
    return { ok: false, reason: "zip", detail: errorMessage(error) };
  } finally {
    if (!completed) {
      await removeTreeQuietly(tmpDir);
    }
  }
}

function validateEntryPath(
  entryName: string,
  tmpRoot: string,
): { ok: true; isDir: boolean; dest: string } | { ok: false; detail: string } {
  if (entryName.length === 0) {
    return { ok: false, detail: "Empty zip entry path" };
  }
  if (entryName.includes("\0")) {
    return { ok: false, detail: `Null byte in zip entry: ${entryName}` };
  }
  if (entryName.includes("\\")) {
    return { ok: false, detail: `Backslash in zip entry: ${entryName}` };
  }
  if (entryName.startsWith("/") || isAbsolute(entryName)) {
    return { ok: false, detail: `Absolute zip entry path: ${entryName}` };
  }
  if (DRIVE_LETTER_PATTERN.test(entryName)) {
    return { ok: false, detail: `Drive letter in zip entry: ${entryName}` };
  }

  const isDir = entryName.endsWith("/");
  const trimmed = isDir ? entryName.slice(0, -1) : entryName;
  if (trimmed.length === 0) {
    return { ok: false, detail: `Invalid zip entry path: ${entryName}` };
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      return { ok: false, detail: `Parent traversal in zip entry: ${entryName}` };
    }
    if (DRIVE_LETTER_PATTERN.test(segment)) {
      return { ok: false, detail: `Drive letter segment in zip entry: ${entryName}` };
    }
    if (segment.toLowerCase() === "node_modules") {
      return { ok: false, detail: `Disallowed node_modules entry in zip: ${entryName}` };
    }
  }

  const dest = resolve(tmpRoot, trimmed);
  const rel = relative(tmpRoot, dest);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { ok: false, detail: `Zip entry escapes target directory: ${entryName}` };
  }
  return { ok: true, isDir, dest };
}

function verifyExtractedMeta(
  tmpDir: string,
  expected: UpdateManifest,
): { ok: true; meta: PayloadMeta } | { ok: false; detail: string } {
  let text: string;
  try {
    text = readFileSync(join(tmpDir, "payload.json"), "utf8");
  } catch {
    return { ok: false, detail: "Missing payload.json in extracted archive" };
  }
  const meta = parsePayloadMeta(text);
  if (meta === null) {
    return { ok: false, detail: "Invalid payload.json in extracted archive" };
  }
  if (
    meta.build !== expected.build ||
    meta.base !== expected.base ||
    meta.minShell !== expected.minShell ||
    meta.version !== expected.version ||
    meta.commit !== expected.commit
  ) {
    return { ok: false, detail: "Extracted payload.json does not match update manifest" };
  }
  return { ok: true, meta };
}

function isExistingDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // 清理失败不覆盖主错误。
  }
}

async function removeTreeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // 清理失败不覆盖主错误。
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
