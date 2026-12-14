import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { downloadPayload, extractPayload } from "../src/main/payload-install.js";
import type { PayloadMeta, UpdateManifest } from "../src/main/update-manifest.js";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-payload-install-test-"));
  temporary.push(dir);
  return dir;
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeStreamFetch(chunks: Uint8Array[], options: { status?: number; failAfter?: number } = {}): typeof fetch {
  const status = options.status ?? 200;
  return (async () => {
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (options.failAfter !== undefined && index === options.failAfter) {
          controller.error(new Error("stream broke"));
          return;
        }
        const chunk = chunks[index++];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    return new Response(stream, { status });
  }) as typeof fetch;
}

function sampleMeta(overrides: Partial<PayloadMeta> = {}): PayloadMeta {
  return {
    schema: 1,
    version: "0.21.0",
    build: "20261220093012",
    commit: "160b29f4",
    base: "a41c09de",
    minShell: 1,
    ...overrides,
  };
}

function sampleManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  return {
    ...sampleMeta(),
    channel: "stable",
    payload: {
      url: "https://github.com/wukong988/suduo/releases/download/v0.21.0/suduo-payload-20261220093012.zip",
      size: 123,
      sha256: "a".repeat(64),
    },
    notesUrl: "https://github.com/wukong988/suduo/releases/tag/v0.21.0",
    ...overrides,
  };
}

function createFakeModules(root: string): string {
  const modulesDir = join(root, "base-node_modules");
  mkdirSync(join(modulesDir, "better-sqlite3"), { recursive: true });
  writeFileSync(join(modulesDir, "better-sqlite3", "index.js"), "module.exports = {};\n", "utf8");
  return modulesDir;
}

describe("downloadPayload", () => {
  it("正常流式下载：上报进度到 100，校验通过后改名落盘且不留 .part", async () => {
    const dir = tempDir();
    const destination = join(dir, "downloads", "payload.zip");
    const partA = Buffer.from("hello ");
    const partB = Buffer.from("suduo payload!");
    const full = Buffer.concat([partA, partB]);
    const progress: number[] = [];

    const result = await downloadPayload({
      url: "https://example.com/payload.zip",
      size: full.byteLength,
      sha256: sha256Hex(full),
      destination,
      fetch: makeStreamFetch([partA, partB]),
      onProgress: (percent) => progress.push(percent),
    });

    expect(result).toEqual({ ok: true });
    expect(progress.at(-1)).toBe(100);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(destination)).toEqual(full);
    expect(existsSync(`${destination}.part`)).toBe(false);
  });

  it("sha256 不对 → sha256 失败，且不留 .part 与目标文件", async () => {
    const dir = tempDir();
    const destination = join(dir, "payload.zip");
    const data = Buffer.from("some content");

    const result = await downloadPayload({
      url: "https://example.com/payload.zip",
      size: data.byteLength,
      sha256: "0".repeat(64),
      destination,
      fetch: makeStreamFetch([data]),
      onProgress: () => {},
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("sha256");
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.part`)).toBe(false);
  });

  it("字节数多了或少了 → size 失败，且不留 .part", async () => {
    const dir = tempDir();
    const destination = join(dir, "payload.zip");
    const data = Buffer.from("1234567890");

    // 多了
    const over = await downloadPayload({
      url: "https://example.com/payload.zip",
      size: 5,
      sha256: sha256Hex(data),
      destination,
      fetch: makeStreamFetch([Buffer.from("123"), Buffer.from("4567890")]),
      onProgress: () => {},
    });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toBe("size");
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.part`)).toBe(false);

    // 少了
    const under = await downloadPayload({
      url: "https://example.com/payload.zip",
      size: 20,
      sha256: sha256Hex(data),
      destination,
      fetch: makeStreamFetch([data]),
      onProgress: () => {},
    });
    expect(under.ok).toBe(false);
    if (!under.ok) expect(under.reason).toBe("size");
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.part`)).toBe(false);
  });

  it("HTTP 404 → http 失败，不留 .part", async () => {
    const dir = tempDir();
    const destination = join(dir, "payload.zip");

    const result = await downloadPayload({
      url: "https://example.com/missing.zip",
      size: 10,
      sha256: "a".repeat(64),
      destination,
      fetch: makeStreamFetch([], { status: 404 }),
      onProgress: () => {},
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("http");
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.part`)).toBe(false);
  });

  it("流中途出错 → network 失败，不留 .part", async () => {
    const dir = tempDir();
    const destination = join(dir, "payload.zip");

    const result = await downloadPayload({
      url: "https://example.com/payload.zip",
      size: 100,
      sha256: "a".repeat(64),
      destination,
      fetch: makeStreamFetch([Buffer.from("partial")], { failAfter: 1 }),
      onProgress: () => {},
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("network");
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(`${destination}.part`)).toBe(false);
  });
});

describe("extractPayload", () => {
  it("正常解压：文件落位、底座 node_modules 被复制进去、不留 .tmp", async () => {
    const dir = tempDir();
    const modulesFrom = createFakeModules(dir);
    const meta = sampleMeta();
    const manifest = sampleManifest();
    const zipFile = join(dir, "payload.zip");
    const targetDir = join(dir, "payloads", meta.build);

    const zipped = zipSync({
      "payload.json": strToU8(JSON.stringify(meta)),
      "server/dist/main.mjs": strToU8("console.log('ok');\n"),
      "web/dist/index.html": strToU8("<h1>SuDuo</h1>"),
    });
    writeFileSync(zipFile, zipped);

    const result = await extractPayload({ zipFile, targetDir, expected: manifest, modulesFrom });

    expect(result).toEqual({ ok: true, meta });
    expect(readFileSync(join(targetDir, "server", "dist", "main.mjs"), "utf8")).toBe("console.log('ok');\n");
    expect(readFileSync(join(targetDir, "web", "dist", "index.html"), "utf8")).toBe("<h1>SuDuo</h1>");
    expect(readFileSync(join(targetDir, "node_modules", "better-sqlite3", "index.js"), "utf8")).toBe("module.exports = {};\n");
    expect(existsSync(`${targetDir}.tmp`)).toBe(false);
  });

  it("非法路径条目（../evil、/abs、a\\\\b、C:/x、空字节、node_modules/）一律 path 失败且不留目标与 .tmp", async () => {
    const badEntries = [
      "../evil",
      "/abs",
      "a\\b",
      "C:/x",
      "bad\0name",
      "node_modules/better-sqlite3/index.js",
      "server/node_modules/evil/index.js",
    ];
    for (const badName of badEntries) {
      const dir = tempDir();
      const modulesFrom = createFakeModules(dir);
      const meta = sampleMeta();
      const zipFile = join(dir, "bad.zip");
      const targetDir = join(dir, "out", meta.build);

      const zipped = zipSync({
        "payload.json": strToU8(JSON.stringify(meta)),
        [badName]: strToU8("evil"),
      });
      writeFileSync(zipFile, zipped);

      const result = await extractPayload({ zipFile, targetDir, expected: sampleManifest(), modulesFrom });
      expect(result.ok, badName).toBe(false);
      if (!result.ok) expect(result.reason, badName).toBe("path");
      expect(existsSync(targetDir), badName).toBe(false);
      expect(existsSync(`${targetDir}.tmp`), badName).toBe(false);
    }
  });

  it("坏 zip 文件 → zip 失败", async () => {
    const dir = tempDir();
    const modulesFrom = createFakeModules(dir);
    const zipFile = join(dir, "broken.zip");
    const targetDir = join(dir, "out", "20261220093012");
    writeFileSync(zipFile, "not a zip archive", "utf8");

    const result = await extractPayload({ zipFile, targetDir, expected: sampleManifest(), modulesFrom });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("zip");
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(`${targetDir}.tmp`)).toBe(false);
  });

  it("payload.json 缺失或与清单不一致 → meta 失败，且不留 .tmp 与目标目录", async () => {
    const dir = tempDir();
    const modulesFrom = createFakeModules(dir);
    const manifest = sampleManifest();
    const targetDir = join(dir, "out", manifest.build);

    // build 不一致
    const mismatchZip = join(dir, "mismatch.zip");
    writeFileSync(
      mismatchZip,
      zipSync({
        "payload.json": strToU8(JSON.stringify(sampleMeta({ commit: "deadbeef" }))),
      }),
    );
    const resMismatch = await extractPayload({ zipFile: mismatchZip, targetDir, expected: manifest, modulesFrom });
    expect(resMismatch.ok).toBe(false);
    if (!resMismatch.ok) expect(resMismatch.reason).toBe("meta");
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(`${targetDir}.tmp`)).toBe(false);

    // 缺少 payload.json
    const missingZip = join(dir, "missing-meta.zip");
    writeFileSync(missingZip, zipSync({ "server/dist/main.mjs": strToU8("ok") }));
    const resMissing = await extractPayload({ zipFile: missingZip, targetDir, expected: manifest, modulesFrom });
    expect(resMissing.ok).toBe(false);
    if (!resMissing.ok) expect(resMissing.reason).toBe("meta");
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(`${targetDir}.tmp`)).toBe(false);
  });

  it("modulesFrom 不存在 → modules 失败，且不留 .tmp 与目标目录", async () => {
    const dir = tempDir();
    const meta = sampleMeta();
    const zipFile = join(dir, "payload.zip");
    const targetDir = join(dir, "out", meta.build);
    writeFileSync(zipFile, zipSync({ "payload.json": strToU8(JSON.stringify(meta)) }));

    const result = await extractPayload({
      zipFile,
      targetDir,
      expected: sampleManifest(),
      modulesFrom: join(dir, "does-not-exist"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("modules");
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(`${targetDir}.tmp`)).toBe(false);
  });
});
