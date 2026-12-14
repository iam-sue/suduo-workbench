import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntime, StartThreadResult, StartTurnResult } from "@suduo/client-contracts";
import { RemoteDeviceService } from "../src/application/remote-access/remote-devices.js";
import { LocalAuth } from "../src/infrastructure/http/local-auth.js";
import { LoopbackGuard } from "../src/infrastructure/http/loopback-guard.js";
import { createMinimalHttpContext } from "./helpers/minimal-http-context.js";

/** 添加到主屏幕静态文件放行、媒体类型、sw.js 缓存头与匿名可达（手机端适配 §2.9）。 */

const contexts: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleRuntime implements AgentRuntime {
  readonly runtimeId = "codex-local";
  readonly runtimeKind = "codex";
  async startThread(): Promise<StartThreadResult> {
    const thread = {
      threadRef: { runtimeId: "codex-local", runtimeKind: "codex", threadId: "t-1" },
      role: "primary" as const,
      metadata: {},
    };
    return { primaryThread: thread, threads: [thread] };
  }
  async startTurn(): Promise<StartTurnResult> {
    return { turnRef: { threadId: "t-1", turnId: "turn-1" }, acceptedAt: 0 };
  }
  async approve() {
    return { acknowledged: true };
  }
  async interrupt(): Promise<void> {}
  async *subscribe() {}
}

describe("前端静态产物的缓存与压缩（需求「会话打开加载优化」L10）", () => {
  it("带内容哈希的产物长期缓存；index.html 与没带哈希的文件每次重新取", async () => {
    const context = createMinimalHttpContext(new IdleRuntime(), { localAuth: new LocalAuth({ key: "static-cache-key-0123456789" }) });
    contexts.push(context);
    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "assets"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "assets", "index-CTcafeqp.js"), "console.log(1);\n");
    writeFileSync(join(webRoot, "assets", "ibm-plex-sans-latin-400-normal-CDDApCn2.woff2"), Buffer.from([1, 2, 3]));
    writeFileSync(join(webRoot, "assets", "theme-init.js"), "// theme\n");
    const headers = { host: "127.0.0.1:8787" };

    for (const url of ["/assets/index-CTcafeqp.js", "/assets/ibm-plex-sans-latin-400-normal-CDDApCn2.woff2"]) {
      const hashed = await context.server.inject({ method: "GET", url, headers });
      expect(hashed.statusCode).toBe(200);
      // private：只进这台设备的浏览器缓存，不进中间的共享缓存。
      expect(hashed.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    }
    // 名字里没有哈希的（theme-init.js 的最后一段只是个普通单词）与入口页：不缓存，升级后马上生效。
    for (const url of ["/assets/theme-init.js", "/", "/sessions/abc"]) {
      const plain = await context.server.inject({ method: "GET", url, headers });
      expect(plain.statusCode).toBe(200);
      expect(plain.headers["cache-control"]).toBe("no-cache");
    }
  });

  it("文本类产物在请求方接受 gzip 时压缩后发（大的才压），不接受时原样发；图片字体不压", async () => {
    const context = createMinimalHttpContext(new IdleRuntime(), { localAuth: new LocalAuth({ key: "static-gzip-key-0123456789" }) });
    contexts.push(context);
    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "assets"), { recursive: true });
    const script = "export const text = " + JSON.stringify("会话打开加载优化 ".repeat(4_000)) + ";\n";
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "assets", "index-Ab12Cd34.js"), script);
    writeFileSync(join(webRoot, "assets", "small-Ab12Cd34.js"), "export {};\n");
    const font = Buffer.alloc(20_000, 7);
    writeFileSync(join(webRoot, "assets", "font-Ab12Cd34.woff2"), font);
    const base = { host: "127.0.0.1:8787" };

    // 发两次：第二次用的是记下的压缩结果，内容一样。
    for (let round = 0; round < 2; round += 1) {
      const packed = await context.server.inject({ method: "GET", url: "/assets/index-Ab12Cd34.js", headers: { ...base, "accept-encoding": "gzip, deflate, br" } });
      expect(packed.statusCode).toBe(200);
      expect(packed.headers["content-encoding"]).toBe("gzip");
      expect(packed.headers["vary"]).toBe("Accept-Encoding");
      expect(packed.headers["content-type"]).toContain("text/javascript");
      expect(packed.rawPayload.byteLength).toBeLessThan(Buffer.byteLength(script) / 10);
      expect(gunzipSync(packed.rawPayload).toString("utf8")).toBe(script);
    }

    const plain = await context.server.inject({ method: "GET", url: "/assets/index-Ab12Cd34.js", headers: base });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers["vary"]).toBe("Accept-Encoding");
    expect(plain.body).toBe(script);

    const small = await context.server.inject({ method: "GET", url: "/assets/small-Ab12Cd34.js", headers: { ...base, "accept-encoding": "gzip" } });
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.body).toBe("export {};\n");

    const binary = await context.server.inject({ method: "GET", url: "/assets/font-Ab12Cd34.woff2", headers: { ...base, "accept-encoding": "gzip" } });
    expect(binary.headers["content-encoding"]).toBeUndefined();
    expect(binary.rawPayload.equals(font)).toBe(true);

    // 同名文件的内容变了（构建写到一半时被读到过）：记下的压缩结果不再沿用。
    const rewritten = "export const text = " + JSON.stringify("重新写过的内容 ".repeat(5_000)) + ";\n";
    writeFileSync(join(webRoot, "assets", "index-Ab12Cd34.js"), rewritten);
    const fresh = await context.server.inject({ method: "GET", url: "/assets/index-Ab12Cd34.js", headers: { ...base, "accept-encoding": "gzip" } });
    expect(gunzipSync(fresh.rawPayload).toString("utf8")).toBe(rewritten);
  });

  it("带哈希的文件不存在：404 不带长期缓存头（否则浏览器会把「没有这个文件」记上一年）", async () => {
    const context = createMinimalHttpContext(new IdleRuntime(), { localAuth: new LocalAuth({ key: "static-missing-key-0123456789" }) });
    contexts.push(context);
    mkdirSync(join(context.projectRoot, "assets"), { recursive: true });
    writeFileSync(join(context.projectRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    for (const acceptEncoding of ["gzip", "identity"]) {
      const missing = await context.server.inject({
        method: "GET",
        url: "/assets/index-Zz99Yy88.js",
        headers: { host: "127.0.0.1:8787", "accept-encoding": acceptEncoding },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers["cache-control"]).toBeUndefined();
      expect(missing.headers["content-encoding"]).toBeUndefined();
    }
  });
});

describe("PWA 静态文件放行（manifest / sw.js / icons / apple-touch-icon）", () => {
  it("匿名可取（无需口令或远程设备凭据），媒体类型与缓存头正确，其余路由照旧回 index.html", async () => {
    const auth = new LocalAuth({ key: "pwa-test-key-0123456789" });
    const context = createMinimalHttpContext(new IdleRuntime(), {
      localAuth: auth,
    });
    contexts.push(context);

    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "icons"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "manifest.webmanifest"), JSON.stringify({ name: "速舵 SuDuo", start_url: "/my" }));
    writeFileSync(join(webRoot, "sw.js"), "// placeholder\n");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(webRoot, "icons", "icon-192.png"), pngBytes);
    writeFileSync(join(webRoot, "icons", "icon-512.png"), pngBytes);
    writeFileSync(join(webRoot, "apple-touch-icon.png"), pngBytes);

    const headers = { host: "127.0.0.1:8787" };

    // manifest.webmanifest
    const manifest = await context.server.inject({ method: "GET", url: "/manifest.webmanifest", headers });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");
    expect(manifest.json<{ start_url: string }>().start_url).toBe("/my");

    // sw.js 带 Cache-Control: no-cache
    const sw = await context.server.inject({ method: "GET", url: "/sw.js", headers });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["content-type"]).toContain("text/javascript");
    expect(sw.headers["cache-control"]).toBe("no-cache");

    // icons/* 与 apple-touch-icon.png
    const icon192 = await context.server.inject({ method: "GET", url: "/icons/icon-192.png", headers });
    expect(icon192.statusCode).toBe(200);
    expect(icon192.headers["content-type"]).toContain("image/png");
    expect(icon192.rawPayload.equals(pngBytes)).toBe(true);

    const appleIcon = await context.server.inject({ method: "GET", url: "/apple-touch-icon.png", headers });
    expect(appleIcon.statusCode).toBe(200);
    expect(appleIcon.headers["content-type"]).toContain("image/png");

    // 其他前端路由仍回 index.html
    for (const route of ["/my", "/search", "/settings", "/sessions/abc"]) {
      const html = await context.server.inject({ method: "GET", url: route, headers });
      expect(html.statusCode).toBe(200);
      expect(html.headers["content-type"]).toContain("text/html");
      expect(html.body).toContain("<title>SuDuo</title>");
    }

    // /api 路由在没有口令时依然返回 401
    const apiResp = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers });
    expect(apiResp.statusCode).toBe(401);
  });

  it("远程访问未配对时 manifest / sw.js / icons 同样匿名可取（能添加到主屏幕）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suduo-pwa-remote-"));
    dirs.push(dir);
    const guard = new LoopbackGuard({ remoteHost: () => "su.suduo.dev" });
    const remoteDevices = new RemoteDeviceService({ filePath: join(dir, "remote-devices.json") });
    const context = createMinimalHttpContext(new IdleRuntime(), {
      localAuth: new LocalAuth({ key: "pwa-remote-key-0123456789" }),
      requestGuard: guard,
      remoteDevices,
    });
    contexts.push(context);

    const webRoot = context.projectRoot;
    mkdirSync(join(webRoot, "icons"), { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>SuDuo</title>");
    writeFileSync(join(webRoot, "manifest.webmanifest"), JSON.stringify({ name: "速舵 SuDuo" }));
    writeFileSync(join(webRoot, "sw.js"), "// sw\n");
    writeFileSync(join(webRoot, "icons", "icon-512.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const remoteHeaders = { host: "su.suduo.dev", "cf-connecting-ip": "203.0.113.10" };
    const manifest = await context.server.inject({ method: "GET", url: "/manifest.webmanifest", headers: remoteHeaders });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");

    const sw = await context.server.inject({ method: "GET", url: "/sw.js", headers: remoteHeaders });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["cache-control"]).toBe("no-cache");

    const icon = await context.server.inject({ method: "GET", url: "/icons/icon-512.png", headers: remoteHeaders });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers["content-type"]).toContain("image/png");

    // 远程未配对调 /api 仍需配对
    const apiResp = await context.server.inject({ method: "GET", url: "/api/v1/projects", headers: remoteHeaders });
    expect(apiResp.statusCode).toBe(401);
  });
});
