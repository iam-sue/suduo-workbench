import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { PAYLOAD_MIN_SHELL_LEVEL } from "@suduo/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildManifest,
  collectServiceModules,
  computeBaseFingerprint,
  generateKeyPair,
  payloadMeta,
  readShellPublicKeys,
  signManifest,
  verifyEnvelope,
  zipPayload,
  // @ts-expect-error -- 打包脚本是 .mjs，没有类型声明。
} from "../scripts/payload-lib.mjs";
import { UPDATE_PUBLIC_KEYS } from "../src/main/update-keys.js";
// @ts-expect-error -- 打包脚本是 .mjs，没有类型声明。
import { parsePayloadArgs } from "../scripts/payload.mjs";
// @ts-expect-error -- 打包脚本是 .mjs，没有类型声明。
import { buildPayload, stageServiceModules } from "../scripts/stage.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(testDir, "..");
const clientRoot = resolve(desktopRoot, "..");
const payloadScript = join(desktopRoot, "scripts", "payload.mjs");
const keysScript = join(desktopRoot, "scripts", "payload-keys.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("payloadMeta：构建号、提交哈希与元数据", () => {
  const fixedNow = new Date("2026-12-20T15:04:05Z");
  const cleanCommitEpoch = String(Math.floor(Date.parse("2026-12-19T08:09:10Z") / 1000));
  const fullHash = "160b29f4deadbeef1234567890abcdef12345678";

  it("干净工作区：build 取 HEAD 提交时间（14 位 UTC），commit 取 8 位短哈希", () => {
    const git = (args: string[]) => {
      if (args[0] === "rev-parse") return `${fullHash}\n`;
      if (args[0] === "status") return "";
      if (args[0] === "show") return `${cleanCommitEpoch}\n`;
      return null;
    };
    const meta = payloadMeta({ clientRoot, env: {}, now: () => fixedNow, git });
    expect(meta.schema).toBe(1);
    expect(meta.build).toBe("20261219080910");
    expect(meta.commit).toBe("160b29f4");
    expect(meta.minShell).toBe(PAYLOAD_MIN_SHELL_LEVEL);
    expect(meta.base).toMatch(/^[0-9a-f]{12}$/u);
    expect(meta.version).toBe(JSON.parse(readFileSync(join(clientRoot, "package.json"), "utf8")).version);
  });

  it("工作区有未提交改动：build 用当前时间，commit 带 -dirty 后缀", () => {
    const git = (args: string[]) => {
      if (args[0] === "rev-parse") return `${fullHash}\n`;
      if (args[0] === "status") return " M desktop/scripts/stage.mjs\n";
      if (args[0] === "show") return `${cleanCommitEpoch}\n`;
      return null;
    };
    const meta = payloadMeta({ clientRoot, env: {}, now: () => fixedNow, git });
    expect(meta.build).toBe("20261220150405");
    expect(meta.commit).toBe("160b29f4-dirty");
  });

  it("SUDUO_PAYLOAD_BUILD 覆盖 build；格式不是 14 位数字时报错", () => {
    const git = (args: string[]) => {
      if (args[0] === "rev-parse") return `${fullHash}\n`;
      if (args[0] === "status") return " M file.ts\n";
      return null;
    };
    const meta = payloadMeta({
      clientRoot,
      env: { SUDUO_PAYLOAD_BUILD: "20261225010203" },
      now: () => fixedNow,
      git,
    });
    expect(meta.build).toBe("20261225010203");
    expect(meta.commit).toBe("160b29f4-dirty");
    expect(() =>
      payloadMeta({
        clientRoot,
        env: { SUDUO_PAYLOAD_BUILD: "20261225" },
        now: () => fixedNow,
        git,
      }),
    ).toThrow(/SUDUO_PAYLOAD_BUILD/u);
  });

  it("拿不到 git 时：build 用当前时间，commit 为 unknown", () => {
    const metaNull = payloadMeta({ clientRoot, env: {}, now: () => fixedNow, git: () => null });
    expect(metaNull.build).toBe("20261220150405");
    expect(metaNull.commit).toBe("unknown");

    const metaThrow = payloadMeta({
      clientRoot,
      env: {},
      now: () => fixedNow,
      git: () => {
        throw new Error("git not found");
      },
    });
    expect(metaThrow.build).toBe("20261220150405");
    expect(metaThrow.commit).toBe("unknown");
  });

  it("SUDUO_PAYLOAD_REQUIRE_CLEAN=1（发布构建）：工作区不干净或拿不到 git 就报错并列出改动，干净时照常", () => {
    const env = { SUDUO_PAYLOAD_REQUIRE_CLEAN: "1" };
    const gitWith = (status: string) => (args: string[]) => {
      if (args[0] === "rev-parse") return "0123456789abcdef0123456789abcdef01234567\n";
      if (args[0] === "status") return status;
      if (args[0] === "show") return "1797778800\n";
      return null;
    };

    expect(() => payloadMeta({ clientRoot, env, now: () => fixedNow, git: gitWith(" M desktop/scripts/stage.mjs\n") })).toThrow(
      /SUDUO_PAYLOAD_REQUIRE_CLEAN[\s\S]*desktop\/scripts\/stage\.mjs/u,
    );
    expect(() => payloadMeta({ clientRoot, env, now: () => fixedNow, git: () => null })).toThrow(/git is not available/u);
    // 手工指定构建号也不放过：提交哈希仍会带 -dirty，和别的机器打出来的对不上。
    expect(() =>
      payloadMeta({ clientRoot, env: { ...env, SUDUO_PAYLOAD_BUILD: "20270101000000" }, now: () => fixedNow, git: gitWith("?? x\n") }),
    ).toThrow(/SUDUO_PAYLOAD_REQUIRE_CLEAN/u);

    const clean = payloadMeta({ clientRoot, env, now: () => fixedNow, git: gitWith("") });
    expect(clean.commit).toBe("01234567");
    expect(clean.build).toMatch(/^\d{14}$/u);
  });
});

describe("底座指纹与外部模块收集", () => {
  it("同样输入（含模块键顺序不同）指纹稳定；Codex、Node ABI、任一模块版本变化则指纹变化", () => {
    const baseInput = {
      nodeMajor: "24",
      nodeAbi: "137",
      codex: "0.159.2",
      modules: { "better-sqlite3": "12.11.1", bindings: "1.5.0", ssh2: "1.17.0" },
    };
    const fp1 = computeBaseFingerprint(baseInput);
    const fpReordered = computeBaseFingerprint({
      ...baseInput,
      modules: { ssh2: "1.17.0", "better-sqlite3": "12.11.1", bindings: "1.5.0" },
    });
    expect(fp1).toMatch(/^[0-9a-f]{12}$/u);
    expect(fpReordered).toBe(fp1);

    expect(computeBaseFingerprint({ ...baseInput, codex: "0.160.0" })).not.toBe(fp1);
    expect(computeBaseFingerprint({ ...baseInput, nodeAbi: "138" })).not.toBe(fp1);
    expect(computeBaseFingerprint({ ...baseInput, nodeMajor: "26" })).not.toBe(fp1);
    expect(
      computeBaseFingerprint({
        ...baseInput,
        modules: { ...baseInput.modules, ssh2: "1.17.1" },
      }),
    ).not.toBe(fp1);
  });

  it("collectServiceModules 覆盖原生与包外模块集合，stage.mjs 导出拆分后的两个函数", () => {
    const modules = collectServiceModules(clientRoot) as Array<{ name: string; root: string; version: string }>;
    const names = modules.map((pkg) => pkg.name);
    expect(names).toContain("better-sqlite3");
    expect(names).toContain("bindings");
    expect(names).toContain("file-uri-to-path");
    expect(names).toContain("ssh2");
    for (const pkg of modules) {
      expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/u);
    }
    expect(typeof buildPayload).toBe("function");
    expect(typeof stageServiceModules).toBe("function");
  });
});

describe("zipPayload：确定性打包", () => {
  it("同一目录打两次逐字节相同；条目按正斜杠路径排序；unzipSync 解开后内容一致", () => {
    const dir = makeTempDir("suduo-zip-test-");
    mkdirSync(join(dir, "web", "dist", "assets"), { recursive: true });
    mkdirSync(join(dir, "server", "dist", "migrations"), { recursive: true });
    writeFileSync(join(dir, "web", "dist", "index.html"), "<html>ok</html>\n");
    writeFileSync(join(dir, "web", "dist", "assets", "app.js"), "console.log(1);\n");
    writeFileSync(join(dir, "server", "dist", "main.mjs"), "export const x = 1;\n");
    writeFileSync(join(dir, "server", "dist", "migrations", "001.sql"), "CREATE TABLE t (id INT);\n");
    writeFileSync(join(dir, "payload.json"), '{"schema":1}\n');

    const first: Uint8Array = zipPayload(dir);
    const second: Uint8Array = zipPayload(dir);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    const unzipped = unzipSync(first);
    const keys = Object.keys(unzipped);
    expect(keys).toEqual([
      "payload.json",
      "server/dist/main.mjs",
      "server/dist/migrations/001.sql",
      "web/dist/assets/app.js",
      "web/dist/index.html",
    ]);
    for (const key of keys) {
      expect(key).not.toContain("\\");
      expect(Buffer.from(unzipped[key]!).equals(readFileSync(join(dir, ...key.split("/"))))).toBe(true);
    }
  });
});

describe("清单构建与 Ed25519 签名", () => {
  it("打包脚本读到的公钥就是外壳内置的那几把；verifyEnvelope 只认对得上的钥匙和没被改过的清单", () => {
    expect(readShellPublicKeys()).toEqual([...UPDATE_PUBLIC_KEYS]);

    const ours = generateKeyPair();
    const other = generateKeyPair();
    const envelope = signManifest({ schema: 1, build: "20261220093012" }, ours.privateKey);
    expect(verifyEnvelope(envelope, [other.publicKey, ours.publicKey])).toBe(true);
    expect(verifyEnvelope(envelope, [other.publicKey])).toBe(false);
    expect(verifyEnvelope(envelope, [])).toBe(false);
    expect(verifyEnvelope(envelope, ["not a key"])).toBe(false);
    expect(verifyEnvelope({ ...envelope, signed: envelope.signed.replace("20261220093012", "20261220093013") }, [ours.publicKey])).toBe(false);
  });

  it("generateKeyPair + signManifest 能用公钥验过；改一个字符验不过；字段与技术方案 §4.1 一致", () => {
    const { publicKey, privateKey } = generateKeyPair();
    const meta = {
      schema: 1,
      version: "0.21.0",
      build: "20261220093012",
      commit: "160b29f4",
      base: "a41c09de1234",
      minShell: 1,
    };
    const manifest = buildManifest({
      meta,
      channel: "preview",
      payload: {
        url: "https://example.invalid/x/suduo-payload-20261220093012.zip",
        size: 6812345,
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
      notesUrl: "https://github.com/wukong988/suduo-workbench/releases",
    });

    const { signed, signature } = signManifest(manifest, privateKey);
    const pubKeyObj = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(signed, "utf8"), pubKeyObj, Buffer.from(signature, "base64"))).toBe(true);

    // 篡改 signed 中任意一个字符，验签必须失败。
    const tampered = signed.replace("0.21.0", "0.21.1");
    expect(tampered).not.toBe(signed);
    expect(verify(null, Buffer.from(tampered, "utf8"), pubKeyObj, Buffer.from(signature, "base64"))).toBe(false);

    const parsed = JSON.parse(signed);
    expect(parsed).toEqual({
      schema: 1,
      channel: "preview",
      version: "0.21.0",
      build: "20261220093012",
      commit: "160b29f4",
      base: "a41c09de1234",
      minShell: 1,
      payload: {
        url: "https://example.invalid/x/suduo-payload-20261220093012.zip",
        size: 6812345,
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
      notesUrl: "https://github.com/wukong988/suduo-workbench/releases",
    });
  });
});

describe("命令行参数校验与钥匙脚本", () => {
  it("payload.mjs 带 --channel 缺私钥或缺 --base-url 时非零退出且不泄露私钥", () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv["SUDUO_UPDATE_SIGNING_KEY"];

    const missingKey = spawnSync(
      process.execPath,
      [payloadScript, "--skip-build", "--channel", "preview", "--base-url", "https://example.invalid/x"],
      { cwd: clientRoot, env: cleanEnv, encoding: "utf8" },
    );
    expect(missingKey.status).not.toBe(0);
    expect(missingKey.stderr).toMatch(/SUDUO_UPDATE_SIGNING_KEY/u);

    const secretMarker = "SUPER_SECRET_PRIVATE_KEY_DO_NOT_LOG";
    const missingBaseUrl = spawnSync(process.execPath, [payloadScript, "--skip-build", "--channel", "preview"], {
      cwd: clientRoot,
      env: { ...cleanEnv, SUDUO_UPDATE_SIGNING_KEY: secretMarker },
      encoding: "utf8",
    });
    expect(missingBaseUrl.status).not.toBe(0);
    expect(missingBaseUrl.stderr).toMatch(/--base-url/u);
    expect(missingBaseUrl.stdout + missingBaseUrl.stderr).not.toContain(secretMarker);

    const parsed = parsePayloadArgs(
      ["--skip-build", "--channel", "stable", "--base-url", "https://example.invalid/r/"],
      { SUDUO_UPDATE_SIGNING_KEY: "dummy-key" },
    );
    expect(parsed.baseUrl).toBe("https://example.invalid/r");
    expect(parsed.notesUrl).toBe("https://github.com/wukong988/suduo-workbench/releases");
  });

  it("payload-keys.mjs 生成 0600 私钥、标准输出只有公钥、不覆盖已有文件、缺参数报错", () => {
    const missingArg = spawnSync(process.execPath, [keysScript], { cwd: clientRoot, encoding: "utf8" });
    expect(missingArg.status).not.toBe(0);
    expect(missingArg.stderr).toMatch(/--private-out/u);

    const dir = makeTempDir("suduo-keys-test-");
    const keyFile = join(dir, "signing.key");
    const created = spawnSync(process.execPath, [keysScript, "--private-out", keyFile], {
      cwd: clientRoot,
      encoding: "utf8",
    });
    expect(created.status).toBe(0);

    const publicKey = created.stdout.trim();
    const privateKey = readFileSync(keyFile, "utf8").trim();
    expect(created.stdout).toBe(`${publicKey}\n`);
    expect(created.stdout).not.toContain(privateKey);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }

    // 生成的钥匙对可以正常签名并验签。
    const envelope = signManifest({ ok: true }, privateKey);
    const pub = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(envelope.signed, "utf8"), pub, Buffer.from(envelope.signature, "base64"))).toBe(true);

    // 再次指向同一个文件时必须报错且不覆盖原内容。
    const duplicate = spawnSync(process.execPath, [keysScript, "--private-out", keyFile], {
      cwd: clientRoot,
      encoding: "utf8",
    });
    expect(duplicate.status).not.toBe(0);
    expect(readFileSync(keyFile, "utf8").trim()).toBe(privateKey);
  });
});
