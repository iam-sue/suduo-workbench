import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUDFLARED_LATEST_RELEASE_URL,
  CloudflaredInstallError,
  cloudflaredAssetName,
  installCloudflared,
  pickReleaseAsset,
} from "../src/application/remote-access/cloudflared-install.js";
import type { AgentExec } from "../src/application/agents/agent-exec.js";
import { RemoteAccessService } from "../src/application/remote-access/index.js";
import { SettingsService } from "../src/application/settings-service.js";
import type { ProxyFetch, ProxyResponseLike } from "../src/infrastructure/http/proxy-fetch.js";

/** 一键安装 cloudflared：选包、按附件 SHA256 核对、失败原因、装好后检测得到、状态推送。 */

const dirs: string[] = [];
const services: RemoteAccessService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-cloudflared-install-"));
  dirs.push(dir);
  return dir;
}

function response(status: number, body: string | Buffer): ProxyResponseLike {
  const buffer = typeof body === "string" ? Buffer.from(body) : body;
  return {
    status,
    headers: { get: () => null },
    text: async () => buffer.toString("utf8"),
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer,
  };
}

const FAKE_BINARY = Buffer.from('#!/bin/sh\necho "cloudflared version 2026.12.0 (built 2026-12-03)"\n');
const sha = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

function fakeGitHub(options: { digest?: string | null; status?: number; asset?: Buffer } = {}): { fetch: ProxyFetch; urls: string[] } {
  const asset = options.asset ?? FAKE_BINARY;
  const urls: string[] = [];
  const fetch: ProxyFetch = async (url) => {
    urls.push(url);
    if (url === CLOUDFLARED_LATEST_RELEASE_URL) {
      if (options.status !== undefined) return response(options.status, "rate limited");
      return response(
        200,
        JSON.stringify({
          tag_name: "2026.12.0",
          assets: [
            {
              name: "cloudflared-linux-amd64",
              browser_download_url: "https://github.test/cloudflared-linux-amd64",
              ...(options.digest === null ? {} : { digest: options.digest ?? `sha256:${sha(asset)}` }),
            },
          ],
        }),
      );
    }
    return response(200, asset);
  };
  return { fetch, urls };
}

describe("选包与校验值", () => {
  it("按系统与芯片选官方单文件包；没有对应包时为 null", () => {
    expect(cloudflaredAssetName("darwin", "arm64")).toBe("cloudflared-darwin-arm64.tgz");
    expect(cloudflaredAssetName("darwin", "x64")).toBe("cloudflared-darwin-amd64.tgz");
    expect(cloudflaredAssetName("linux", "x64")).toBe("cloudflared-linux-amd64");
    expect(cloudflaredAssetName("linux", "arm64")).toBe("cloudflared-linux-arm64");
    expect(cloudflaredAssetName("win32", "x64")).toBeNull();
  });

  it("只认附件自带的 sha256 digest；没有就是 no_checksum", () => {
    const release = {
      assets: [
        { name: "a.tgz", browser_download_url: "https://x/a.tgz", digest: `sha256:${"A".repeat(64)}` },
        { name: "b.tgz", browser_download_url: "https://x/b.tgz" },
      ],
      body: `b.tgz: ${"b".repeat(64)}`,
    };
    expect(pickReleaseAsset(release, "a.tgz")).toEqual({ name: "a.tgz", url: "https://x/a.tgz", sha256: "a".repeat(64) });
    expect(pickReleaseAsset(release, "b.tgz")).toBe("no_checksum");
    expect(pickReleaseAsset(release, "c.tgz")).toBe("missing");
  });
});

describe("installCloudflared", () => {
  it("下载、核对后装到目录里，可执行，临时目录清掉", async () => {
    const dir = tempDir();
    const { fetch, urls } = fakeGitHub();
    const result = await installCloudflared({ installDir: dir, fetch, platform: "linux", arch: "x64" });
    expect(result).toEqual({ path: join(dir, "cloudflared"), tag: "2026.12.0" });
    expect(readFileSync(result.path)).toEqual(FAKE_BINARY);
    expect(statSync(result.path).mode & 0o111).not.toBe(0);
    expect(urls).toEqual([CLOUDFLARED_LATEST_RELEASE_URL, "https://github.test/cloudflared-linux-amd64"]);
    expect(readdirSync(dir)).toEqual(["cloudflared"]);
  });

  it(".tgz 包解出里面的 cloudflared", async () => {
    const dir = tempDir();
    const archive = Buffer.from("fake-archive");
    const fetch: ProxyFetch = async (url) =>
      url === CLOUDFLARED_LATEST_RELEASE_URL
        ? response(
            200,
            JSON.stringify({
              tag_name: "2026.12.0",
              assets: [{ name: "cloudflared-darwin-arm64.tgz", browser_download_url: "https://github.test/x.tgz", digest: `sha256:${sha(archive)}` }],
            }),
          )
        : response(200, archive);
    const result = await installCloudflared({
      installDir: dir,
      fetch,
      platform: "darwin",
      arch: "arm64",
      extract: async (archivePath, target) => {
        expect(readFileSync(archivePath)).toEqual(archive);
        writeFileSync(join(target, "cloudflared"), FAKE_BINARY);
      },
    });
    expect(readFileSync(result.path)).toEqual(FAKE_BINARY);
  });

  it("校验值对不上、没有校验值、连不上 GitHub、没有对应包：各自报原因，不留下文件", async () => {
    const cases: Array<[Parameters<typeof fakeGitHub>[0], string, string]> = [
      [{ digest: `sha256:${"0".repeat(64)}` }, "linux", "checksum_mismatch"],
      [{ digest: null }, "linux", "no_checksum"],
      [{ status: 403 }, "linux", "network"],
      [{}, "win32", "unsupported_platform"],
    ];
    for (const [options, platform, reason] of cases) {
      const dir = tempDir();
      const error = await installCloudflared({
        installDir: dir,
        fetch: fakeGitHub(options).fetch,
        platform: platform as NodeJS.Platform,
        arch: "x64",
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(CloudflaredInstallError);
      expect((error as CloudflaredInstallError).reason).toBe(reason);
      expect(existsSync(join(dir, "cloudflared"))).toBe(false);
    }
  });
});

describe("RemoteAccessService 一键安装", () => {
  function makeService(
    dir: string,
    install: ConstructorParameters<typeof RemoteAccessService>[0]["installCloudflared"],
    exec?: AgentExec,
  ) {
    const toolsDir = join(dir, "tools", "cloudflared");
    const service = new RemoteAccessService({
      settings: new SettingsService(join(dir, "settings.json")),
      secretsDir: join(dir, "secrets"),
      env: () => ({ PATH: join(dir, "empty-bin") }),
      // 只认测试目录里的文件，免得找到本机真装的 cloudflared。
      isExecutable: (candidate) => candidate.startsWith(dir) && existsSync(candidate),
      toolsDir,
      downloadFetch: () => async () => response(500, ""),
      ...(install === undefined ? {} : { installCloudflared: install }),
      ...(exec === undefined ? {} : { exec }),
    });
    services.push(service);
    return { service, toolsDir };
  }

  async function waitFor(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("waitFor timeout");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("安装中推送 installing，装好后检测到数据目录里的 cloudflared", async () => {
    const dir = tempDir();
    let finish: () => void = () => undefined;
    const { service, toolsDir } = makeService(dir, async ({ installDir }) => {
      await new Promise<void>((resolve) => (finish = resolve));
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "cloudflared"), FAKE_BINARY);
      chmodSync(join(installDir, "cloudflared"), 0o755);
      return { path: join(installDir, "cloudflared"), tag: "2026.12.0" };
    });
    expect((await service.getState()).status).toBe("not_installed");
    const states: Array<string | undefined> = [];
    service.subscribeState((state) => states.push(state.install?.status));

    const started = await service.installCloudflaredTool();
    expect(started.install).toEqual({ status: "installing" });
    // 安装中再点不会重复开始。
    expect((await service.installCloudflaredTool()).install).toEqual({ status: "installing" });

    finish();
    await waitFor(() => service.snapshot().cloudflared !== null);
    const done = service.snapshot();
    expect(done.cloudflared).toEqual({ path: join(toolsDir, "cloudflared"), version: "2026.12.0" });
    expect(done.install).toBeNull();
    expect(done.status).toBe("signed_out");
    expect(states).toContain("installing");
  });

  it("安装失败：状态里带原因与原始报错，界面按原因说明", async () => {
    const dir = tempDir();
    const { service } = makeService(dir, async () => {
      throw new CloudflaredInstallError("network", "GitHub 403");
    });
    await service.installCloudflaredTool();
    await waitFor(() => service.snapshot().install?.status === "failed");
    expect(service.snapshot().install).toEqual({ status: "failed", reason: "network", detail: "GitHub 403" });
    expect(service.snapshot().status).toBe("not_installed");
  });
  const installFake = async ({ installDir }: { installDir: string }) => {
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "cloudflared"), FAKE_BINARY);
    chmodSync(join(installDir, "cloudflared"), 0o755);
    return { path: join(installDir, "cloudflared"), tag: "2026.12.0" };
  };

  it("装完后的检测放宽超时，第一次超时（系统首次运行扫描）再试一次就算装好", async () => {
    const dir = tempDir();
    const timeouts: number[] = [];
    const exec: AgentExec = async (_file, _args, options) => {
      timeouts.push(options.timeoutMs);
      return timeouts.length === 1
        ? { exitCode: null, stdout: "", stderr: "", timedOut: true, spawnError: null }
        : { exitCode: 0, stdout: "cloudflared version 2026.12.0 (built x)", stderr: "", timedOut: false, spawnError: null };
    };
    const { service, toolsDir } = makeService(dir, installFake, exec);
    await service.installCloudflaredTool();
    await waitFor(() => service.snapshot().install?.status !== "installing");
    expect(service.snapshot().install).toBeNull();
    expect(service.snapshot().cloudflared).toEqual({ path: join(toolsDir, "cloudflared"), version: "2026.12.0" });
    expect(timeouts.slice(0, 2)).toEqual([60_000, 60_000]);
  });

  it("装好了但一直跑不起来：提示里带路径和具体原因", async () => {
    const dir = tempDir();
    const exec: AgentExec = async () => ({ exitCode: 137, stdout: "", stderr: "Killed: 9", timedOut: false, spawnError: null });
    const { service, toolsDir } = makeService(dir, installFake, exec);
    await service.installCloudflaredTool();
    await waitFor(() => service.snapshot().install?.status === "failed");
    expect(service.snapshot().install).toEqual({
      status: "failed",
      reason: "verify_failed",
      detail: `${join(toolsDir, "cloudflared")}\n--version exited with code 137: Killed: 9`,
    });
  });
});
