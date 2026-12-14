import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKTOP_SHELL_LEVEL,
  type DesktopUpdateChannel,
  type DesktopUpdateState,
} from "@suduo/client-contracts";
import {
  MAX_MANIFEST_BYTES,
  UPDATE_REPO_URL,
  createHotUpdateBackend,
  manifestUrlFor,
  type HotUpdateBackendText,
} from "../src/main/hot-update-backend.js";
import { PayloadStore } from "../src/main/payload-store.js";
import type { PayloadMeta, UpdateDecision, UpdateManifest } from "../src/main/update-manifest.js";
import {
  CHECK_INTERVAL_MS,
  DesktopUpdater,
  FIRST_CHECK_MS,
  PREVIEW_CHECK_INTERVAL_MS,
  type HotUpdateBackend,
  type UpdateBackend,
} from "../src/main/updater.js";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-hot-update-test-"));
  temporary.push(dir);
  return dir;
}

function makeKeyPair(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return { publicKeyBase64: der.toString("base64"), privateKey };
}

function signManifest(manifest: UpdateManifest, privateKey: KeyObject): string {
  const signed = JSON.stringify(manifest);
  const signature = sign(null, Buffer.from(signed, "utf8"), privateKey).toString("base64");
  return JSON.stringify({ signed, signature });
}

function sampleMeta(overrides: Partial<PayloadMeta> = {}): PayloadMeta {
  return {
    schema: 1,
    version: "0.21.0",
    build: "20261220093012",
    commit: "160b29f4",
    base: "a41c09de",
    minShell: DESKTOP_SHELL_LEVEL,
    ...overrides,
  };
}

function sampleManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  return {
    ...sampleMeta(),
    channel: "stable",
    payload: {
      url: "https://github.com/wukong988/suduo-workbench/releases/download/v0.21.0/suduo-payload-20261220093012.zip",
      size: 6_812_345,
      sha256: "a".repeat(64),
    },
    notesUrl: "https://github.com/wukong988/suduo-workbench/releases/tag/v0.21.0",
    ...overrides,
  };
}

const sampleBackendText: HotUpdateBackendText = {
  manifestTooLarge: "manifest too large",
  manifestBadSignature: "bad signature",
  manifestInvalid: "invalid manifest",
  manifestWrongChannel: "wrong channel",
  downloadFailed: (detail) => `download failed: ${detail}`,
  verifyFailed: "verify failed",
  extractFailed: "extract failed",
};

function setupUpdater(
  options: {
    channel?: () => DesktopUpdateChannel;
    backend?: Partial<UpdateBackend> | null;
    hot?: Partial<HotUpdateBackend> | null;
    canInstall?: boolean;
    confirmInstall?: () => Promise<boolean>;
    quitAndInstall?: (install: () => void) => boolean;
    confirmApply?: () => Promise<"now" | "later" | "cancel">;
    applyNow?: (build: string) => boolean;
    scheduleApply?: (build: string) => void;
  } = {},
) {
  const states: DesktopUpdateState[] = [];
  const opened: string[] = [];
  const applied: string[] = [];
  const scheduled: string[] = [];
  const fullChecks: number[] = [];
  const logs: string[] = [];
  const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  let extracted = false;
  let prepareCalls = 0;

  const backend: UpdateBackend | null =
    options.backend === null
      ? null
      : {
          check: async () => {
            fullChecks.push(1);
            return { version: "0.22.0" };
          },
          download: async () => undefined,
          install: () => undefined,
          ...options.backend,
        };

  const hot: HotUpdateBackend | null =
    options.hot === null
      ? null
      : {
          fetchManifest: async () => sampleManifest(),
          decide: (): UpdateDecision => "hot",
          pending: () => null,
          has: () => extracted,
          prepare: async (_manifest, onProgress) => {
            prepareCalls += 1;
            onProgress(35.4);
            onProgress(100);
            extracted = true;
          },
          ...options.hot,
        };

  const updater = new DesktopUpdater({
    backend,
    hot,
    channel: options.channel ?? (() => "stable"),
    canInstall: options.canInstall ?? true,
    releasePage: (version) => `https://example.test/releases/tag/v${version}`,
    openExternal: (url) => opened.push(url),
    emit: (state) => states.push(state),
    confirmInstall: options.confirmInstall ?? (async () => true),
    quitAndInstall: options.quitAndInstall ?? (() => true),
    confirmApply: options.confirmApply ?? (async () => "now"),
    applyNow: (build) => {
      if (options.applyNow !== undefined) return options.applyNow(build);
      applied.push(build);
      return true;
    },
    scheduleApply: (build) => {
      if (options.scheduleApply !== undefined) {
        options.scheduleApply(build);
        return;
      }
      scheduled.push(build);
    },
    log: (line) => logs.push(line),
    text: () => ({
      devBuild: "dev",
      failed: (reason) => `failed: ${reason}`,
      previewNeedsInstaller: "preview needs installer",
    }),
    schedule: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
  });

  return {
    updater,
    states,
    opened,
    applied,
    scheduled,
    fullChecks,
    logs,
    timers,
    getPrepareCalls: () => prepareCalls,
    setExtracted: (value: boolean) => {
      extracted = value;
    },
  };
}

describe("DesktopUpdater 热更新分支", () => {
  it("check：decide=hot → available(mode=hot)；decide=none → upToDate；pending 匹配 → scheduled", async () => {
    const manifest = sampleManifest();
    const hotCtx = setupUpdater({ hot: { fetchManifest: async () => manifest, decide: () => "hot" } });
    expect(await hotCtx.updater.check(true)).toEqual({
      kind: "available",
      mode: "hot",
      version: manifest.version,
      build: manifest.build,
      notesUrl: manifest.notesUrl,
      canInstall: true,
      sizeBytes: manifest.payload.size,
    });

    const noneCtx = setupUpdater({ hot: { fetchManifest: async () => manifest, decide: () => "none" } });
    expect(await noneCtx.updater.check(false)).toEqual({ kind: "idle" });
    expect(await noneCtx.updater.check(true)).toEqual({ kind: "upToDate" });

    const scheduledCtx = setupUpdater({
      hot: {
        fetchManifest: async () => manifest,
        decide: () => "none",
        pending: () => ({ build: manifest.build, version: manifest.version }),
      },
    });
    expect(await scheduledCtx.updater.check(true)).toEqual({
      kind: "scheduled",
      version: manifest.version,
      build: manifest.build,
    });
  });

  it("check：decide=full → stable 调 backend.check 并出整包 available；preview 没有新安装包时给 notice 且 canInstall=false，有新安装包时提示装它", async () => {
    const manifest = sampleManifest({ version: "0.22.0", channel: "stable" });
    const stable = setupUpdater({
      channel: () => "stable",
      canInstall: true,
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await stable.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: true,
    });
    expect(stable.fullChecks).toHaveLength(1);

    // stable 预检报错只记日志，仍提示整包可用。
    const stablePrecheckFail = setupUpdater({
      channel: () => "stable",
      canInstall: false,
      backend: {
        check: async () => {
          throw new Error("latest.yml missing");
        },
      },
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await stablePrecheckFail.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: false,
    });

    // 预览：新的安装包还没发布（整包检查没有结果，或检查出错）→ 只说明要等，不提供安装。
    const previewManifest = sampleManifest({ version: "0.22.0", channel: "preview" });
    const previewNotice = {
      kind: "available",
      mode: "full",
      version: previewManifest.version,
      build: previewManifest.build,
      notesUrl: previewManifest.notesUrl,
      canInstall: false,
      notice: "preview needs installer",
    };
    let previewChecks = 0;
    const preview = setupUpdater({
      channel: () => "preview",
      backend: {
        check: async () => {
          previewChecks += 1;
          return null;
        },
      },
      hot: { fetchManifest: async () => previewManifest, decide: () => "full" },
    });
    expect(await preview.updater.check(true)).toEqual(previewNotice);
    expect(previewChecks).toBe(1);
    await preview.updater.install();
    expect(preview.opened).toEqual([]);
    expect(preview.applied).toEqual([]);

    const previewCheckFails = setupUpdater({
      channel: () => "preview",
      backend: {
        check: async () => {
          throw new Error("latest.yml missing");
        },
      },
      hot: { fetchManifest: async () => previewManifest, decide: () => "full" },
    });
    expect(await previewCheckFails.updater.check(true)).toEqual(previewNotice);

    const previewNoBackend = setupUpdater({
      channel: () => "preview",
      backend: null,
      hot: { fetchManifest: async () => previewManifest, decide: () => "full" },
    });
    expect(await previewNoBackend.updater.check(true)).toEqual(previewNotice);

    // 预览：新的安装包已经随正式版本发布 → 照常提示装它（装完预览的热更新就能接上）。
    const previewInstaller = setupUpdater({
      channel: () => "preview",
      canInstall: false,
      hot: { fetchManifest: async () => previewManifest, decide: () => "full" },
    });
    expect(await previewInstaller.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: false,
    });
    expect(previewInstaller.fullChecks).toHaveLength(1);
    await previewInstaller.updater.install();
    expect(previewInstaller.opened).toEqual(["https://example.test/releases/tag/v0.22.0"]);
  });

  it("check：清单 404（返回 null）退回整包检查；fetchManifest 抛错时手动 failed、自动回到之前", async () => {
    const fallback = setupUpdater({
      hot: { fetchManifest: async () => null },
      backend: { check: async () => ({ version: "0.23.0" }) },
    });
    expect(await fallback.updater.check(true)).toEqual({
      kind: "available",
      version: "0.23.0",
      notesUrl: "https://example.test/releases/tag/v0.23.0",
      canInstall: true,
    });

    const failing = setupUpdater({
      hot: {
        fetchManifest: async () => {
          throw new Error("bad signature");
        },
      },
    });
    expect(await failing.updater.check(false)).toEqual({ kind: "idle" });
    expect(await failing.updater.check(true)).toEqual({ kind: "failed", message: "failed: bad signature" });
  });

  it("install（热更新）：下载进度 → now（成功回 idle / 正在退出回 available）、later → scheduled、cancel → available 且再点不重下", async () => {
    const manifest = sampleManifest();

    // now 且 applyNow 返回 true → idle
    const nowOk = setupUpdater({ hot: { fetchManifest: async () => manifest } });
    await nowOk.updater.check(true);
    await nowOk.updater.install();
    expect(nowOk.states.filter((s) => s.kind === "downloading").map((s) => (s as { percent: number }).percent)).toEqual([0, 35, 100]);
    expect(nowOk.applied).toEqual([manifest.build]);
    expect(nowOk.updater.current()).toEqual({ kind: "idle" });

    // now 且 applyNow 返回 false（正在退出）→ 回到 available
    const nowQuitting = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      applyNow: () => false,
    });
    await nowQuitting.updater.check(true);
    await nowQuitting.updater.install();
    expect(nowQuitting.updater.current().kind).toBe("available");

    // later → scheduled，再点 install 直接走 confirmApply（不重下）
    let decision: "now" | "later" | "cancel" = "later";
    const laterCtx = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      confirmApply: async () => decision,
    });
    await laterCtx.updater.check(true);
    await laterCtx.updater.install();
    expect(laterCtx.scheduled).toEqual([manifest.build]);
    expect(laterCtx.updater.current()).toEqual({
      kind: "scheduled",
      version: manifest.version,
      build: manifest.build,
    });
    expect(laterCtx.getPrepareCalls()).toBe(1);

    // scheduled 状态下再点 install → 再确认，选 now 立即生效且不重下
    decision = "now";
    await laterCtx.updater.install();
    expect(laterCtx.getPrepareCalls()).toBe(1);
    expect(laterCtx.applied).toEqual([manifest.build]);
    expect(laterCtx.updater.current()).toEqual({ kind: "idle" });

    // cancel → 回到 available，已解压目录留着，再点 install 不重下
    let cancelDecision: "now" | "later" | "cancel" = "cancel";
    const cancelCtx = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      confirmApply: async () => cancelDecision,
    });
    await cancelCtx.updater.check(true);
    await cancelCtx.updater.install();
    expect(cancelCtx.updater.current().kind).toBe("available");
    expect(cancelCtx.getPrepareCalls()).toBe(1);

    cancelDecision = "now";
    await cancelCtx.updater.install();
    expect(cancelCtx.getPrepareCalls()).toBe(1);
    expect(cancelCtx.applied).toEqual([manifest.build]);
    expect(cancelCtx.updater.current()).toEqual({ kind: "idle" });
  });

  it("install（热更新）：prepare 抛错 → failed；安装进行中再点不起第二次", async () => {
    const broken = setupUpdater({
      hot: {
        prepare: async () => {
          throw new Error("verify failed");
        },
      },
    });
    await broken.updater.check(true);
    await broken.updater.install();
    expect(broken.updater.current()).toEqual({ kind: "failed", message: "failed: verify failed" });
    expect(broken.applied).toEqual([]);

    let release: () => void = () => undefined;
    let prepares = 0;
    const slow = setupUpdater({
      hot: {
        prepare: async (_manifest, onProgress) => {
          prepares += 1;
          onProgress(20);
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    await slow.updater.check(true);
    const first = slow.updater.install();
    await slow.updater.install();
    await slow.updater.check(false);
    expect(prepares).toBe(1);
    expect(slow.updater.current()).toEqual({ kind: "downloading", version: "0.21.0", percent: 20 });
    release();
    await first;
    expect(slow.updater.current()).toEqual({ kind: "idle" });
  });

  it("自动检查间隔：首次 30 秒，preview 为 1 小时、stable 为 24 小时，按到点时的通道取", () => {
    let channel: DesktopUpdateChannel = "preview";
    const ctx = setupUpdater({
      channel: () => channel,
      hot: { fetchManifest: async () => sampleManifest(), decide: () => "none" },
    });
    ctx.updater.startAuto(() => true);
    expect(ctx.timers.map((t) => t.ms)).toEqual([FIRST_CHECK_MS]);

    ctx.timers[0]!.run();
    expect(ctx.timers.at(-1)!.ms).toBe(PREVIEW_CHECK_INTERVAL_MS);

    channel = "stable";
    ctx.timers.at(-1)!.run();
    expect(ctx.timers.at(-1)!.ms).toBe(CHECK_INTERVAL_MS);

    ctx.updater.stop();
    expect(ctx.timers.every((t) => t.cancelled)).toBe(true);
  });

  it("confirmApply / applyNow / scheduleApply / confirmInstall / quitAndInstall 抛错时状态变 failed、installing 复位且之后可再次 check 与 install", async () => {
    const manifest = sampleManifest();

    // 1. confirmApply 抛错
    let failConfirmApply = true;
    const ctxConfirmApply = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      confirmApply: async () => {
        if (failConfirmApply) throw new Error("dialog crashed");
        return "now";
      },
    });
    await ctxConfirmApply.updater.check(true);
    await ctxConfirmApply.updater.install();
    expect(ctxConfirmApply.updater.current()).toEqual({ kind: "failed", message: "failed: dialog crashed" });
    expect(ctxConfirmApply.updater.busy()).toBe(false);
    failConfirmApply = false;
    expect((await ctxConfirmApply.updater.check(true)).kind).toBe("available");
    await ctxConfirmApply.updater.install();
    expect(ctxConfirmApply.applied).toEqual([manifest.build]);
    expect(ctxConfirmApply.updater.current()).toEqual({ kind: "idle" });

    // 2. applyNow 抛错
    let failApplyNow = true;
    const ctxApplyNow = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      applyNow: (build) => {
        if (failApplyNow) throw new Error("build dir missing");
        ctxApplyNow.applied.push(build);
        return true;
      },
    });
    await ctxApplyNow.updater.check(true);
    await ctxApplyNow.updater.install();
    expect(ctxApplyNow.updater.current()).toEqual({ kind: "failed", message: "failed: build dir missing" });
    expect(ctxApplyNow.updater.busy()).toBe(false);
    failApplyNow = false;
    expect((await ctxApplyNow.updater.check(true)).kind).toBe("available");
    await ctxApplyNow.updater.install();
    expect(ctxApplyNow.applied).toEqual([manifest.build]);
    expect(ctxApplyNow.updater.current()).toEqual({ kind: "idle" });

    // 3. scheduleApply 抛错
    let failSchedule = true;
    const ctxSchedule = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      confirmApply: async () => "later",
      scheduleApply: (build) => {
        if (failSchedule) throw new Error("payload not extracted");
        ctxSchedule.scheduled.push(build);
      },
    });
    await ctxSchedule.updater.check(true);
    await ctxSchedule.updater.install();
    expect(ctxSchedule.updater.current()).toEqual({ kind: "failed", message: "failed: payload not extracted" });
    expect(ctxSchedule.updater.busy()).toBe(false);
    failSchedule = false;
    expect((await ctxSchedule.updater.check(true)).kind).toBe("available");
    await ctxSchedule.updater.install();
    expect(ctxSchedule.scheduled).toEqual([manifest.build]);
    expect(ctxSchedule.updater.current()).toEqual({ kind: "scheduled", version: manifest.version, build: manifest.build });

    // 4. confirmInstall 抛错（整包分支）
    let failConfirmInstall = true;
    let quitCalled = 0;
    const ctxConfirmInstall = setupUpdater({
      hot: null,
      canInstall: true,
      confirmInstall: async () => {
        if (failConfirmInstall) throw new Error("confirm dialog error");
        return true;
      },
      quitAndInstall: (fn) => {
        quitCalled += 1;
        fn();
        return true;
      },
    });
    await ctxConfirmInstall.updater.check(true);
    await ctxConfirmInstall.updater.install();
    expect(ctxConfirmInstall.updater.current()).toEqual({ kind: "failed", message: "failed: confirm dialog error" });
    expect(ctxConfirmInstall.updater.busy()).toBe(false);
    failConfirmInstall = false;
    expect((await ctxConfirmInstall.updater.check(true)).kind).toBe("available");
    await ctxConfirmInstall.updater.install();
    expect(quitCalled).toBe(1);
    expect(ctxConfirmInstall.updater.busy()).toBe(false);

    // 5. quitAndInstall 抛错（整包分支）
    let failQuitInstall = true;
    let quitOk = 0;
    const ctxQuitInstall = setupUpdater({
      hot: null,
      canInstall: true,
      quitAndInstall: (fn) => {
        if (failQuitInstall) throw new Error("quit hook threw");
        quitOk += 1;
        fn();
        return true;
      },
    });
    await ctxQuitInstall.updater.check(true);
    await ctxQuitInstall.updater.install();
    expect(ctxQuitInstall.updater.current()).toEqual({ kind: "failed", message: "failed: quit hook threw" });
    expect(ctxQuitInstall.updater.busy()).toBe(false);
    failQuitInstall = false;
    expect((await ctxQuitInstall.updater.check(true)).kind).toBe("available");
    await ctxQuitInstall.updater.install();
    expect(quitOk).toBe(1);
    expect(ctxQuitInstall.updater.busy()).toBe(false);
  });

  it("busy() 在下载解压与等待确认期间为 true，结束后复位为 false", async () => {
    let releaseConfirm: () => void = () => undefined;
    const ctx = setupUpdater({
      confirmApply: () =>
        new Promise<"now">((resolve) => {
          releaseConfirm = () => resolve("now");
        }),
    });
    expect(ctx.updater.busy()).toBe(false);
    await ctx.updater.check(true);
    expect(ctx.updater.busy()).toBe(false);

    const installing = ctx.updater.install();
    // 等 prepare 完进入 confirmApply 阶段
    await Promise.resolve();
    expect(ctx.updater.busy()).toBe(true);

    releaseConfirm();
    await installing;
    expect(ctx.updater.busy()).toBe(false);
  });

  it("两次自动检查并发只拉一次清单；手动检查等在跑的自动检查结束再查一次；检查期间发生过 install 后旧结果不盖状态", async () => {
    // 1. 两次自动检查并发 → 复用同一个 promise，只拉一次清单
    let releaseFirst!: (value: UpdateManifest | null) => void;
    let fetchCalls = 0;
    const manifest = sampleManifest();
    const dedupe = setupUpdater({
      hot: {
        fetchManifest: () => {
          fetchCalls += 1;
          return new Promise<UpdateManifest | null>((resolve) => {
            releaseFirst = resolve;
          });
        },
      },
    });
    const auto1 = dedupe.updater.check(false);
    const auto2 = dedupe.updater.check(false);
    expect(auto2).toBe(auto1);
    expect(fetchCalls).toBe(1);
    releaseFirst(manifest);
    const [r1, r2] = await Promise.all([auto1, auto2]);
    expect(r1.kind).toBe("available");
    expect(r2).toEqual(r1);
    expect(fetchCalls).toBe(1);

    // 2. 手动检查等待在跑的自动检查（即使自动检查报错也被忽略），之后自己再查一次
    let rejectAuto!: (error: Error) => void;
    let manualCalls = 0;
    const waitManual = setupUpdater({
      hot: {
        fetchManifest: () => {
          manualCalls += 1;
          if (manualCalls === 1) {
            return new Promise<UpdateManifest | null>((_resolve, reject) => {
              rejectAuto = reject;
            });
          }
          return Promise.resolve(manifest);
        },
      },
    });
    const runningAuto = waitManual.updater.check(false);
    const queuedManual = waitManual.updater.check(true);
    expect(manualCalls).toBe(1);
    rejectAuto(new Error("transient network error"));
    const [autoRes, manualRes] = await Promise.all([runningAuto, queuedManual]);
    expect(autoRes).toEqual({ kind: "idle" });
    expect(manualCalls).toBe(2);
    expect(manualRes.kind).toBe("available");

    // 3. 检查开始后使用者点 install 且已安装结束（installing 已复位），旧检查回来不盖掉状态
    let releaseSlowFetch!: (value: UpdateManifest | null) => void;
    let calls = 0;
    const race = setupUpdater({
      hot: {
        fetchManifest: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve(manifest);
          return new Promise<UpdateManifest | null>((resolve) => {
            releaseSlowFetch = resolve;
          });
        },
      },
    });
    await race.updater.check(true);
    expect(race.updater.current().kind).toBe("available");

    const slowAuto = race.updater.check(false);
    // 在慢检查还没回来时，使用者触发安装并全部完成（installing 已复位，状态回到 idle）
    await race.updater.install();
    expect(race.updater.busy()).toBe(false);
    expect(race.updater.current()).toEqual({ kind: "idle" });

    releaseSlowFetch(manifest);
    expect(await slowAuto).toEqual({ kind: "idle" });
    expect(race.updater.current()).toEqual({ kind: "idle" });

    // 4. checkFullOnly（hot 为 null）同理：检查期间发生过 install 并结束，旧检查回来不盖掉状态
    let releaseFullCheck!: (value: { version: string } | null) => void;
    let fullCall = 0;
    const fullRace = setupUpdater({
      hot: null,
      canInstall: true,
      backend: {
        check: () => {
          fullCall += 1;
          if (fullCall === 1) return Promise.resolve({ version: "0.22.0" });
          return new Promise<{ version: string } | null>((resolve) => {
            releaseFullCheck = resolve;
          });
        },
      },
      quitAndInstall: () => true,
    });
    await fullRace.updater.check(true);
    const slowFullAuto = fullRace.updater.check(false);
    await fullRace.updater.install();
    expect(fullRace.updater.busy()).toBe(false);
    const afterInstall = fullRace.updater.current();
    releaseFullCheck({ version: "0.23.0" });
    expect(await slowFullAuto).toEqual(afterInstall);
    expect(fullRace.updater.current()).toEqual(afterInstall);
  });

  it("reset() 复位状态并作废在跑的检查；无新版本但有 pending 时三处落点都显示 scheduled 且 install() 可直接确认切换", async () => {
    const manifest = sampleManifest();

    // 1. reset() 复位状态并让在跑的检查作废
    let releaseFetch!: (value: UpdateManifest | null) => void;
    const resetCtx = setupUpdater({
      hot: {
        fetchManifest: () =>
          new Promise<UpdateManifest | null>((resolve) => {
            releaseFetch = resolve;
          }),
      },
    });
    const inFlight = resetCtx.updater.check(true);
    expect(resetCtx.updater.current()).toEqual({ kind: "checking" });
    resetCtx.updater.reset();
    expect(resetCtx.updater.current()).toEqual({ kind: "idle" });
    releaseFetch(manifest);
    expect(await inFlight).toEqual({ kind: "idle" });
    expect(resetCtx.updater.current()).toEqual({ kind: "idle" });

    // 从 available 复位也会回到 idle
    const resetFromAvailable = setupUpdater({ hot: { fetchManifest: async () => manifest } });
    await resetFromAvailable.updater.check(true);
    expect(resetFromAvailable.updater.current().kind).toBe("available");
    resetFromAvailable.updater.reset();
    expect(resetFromAvailable.updater.current()).toEqual({ kind: "idle" });

    // 2. 三个「没有更新」落点：有 pending 时都应落成 scheduled（带 pending 的 version 与 build），
    //    且随后调 install() 可直接走 confirmApply / applyNow（不重下）
    const pendingInfo = { build: "20261221010101", version: "0.21.9" };

    // 落点 1：清单 404 且无整包后端
    const case404NoFull = setupUpdater({
      backend: null,
      hot: {
        fetchManifest: async () => null,
        pending: () => pendingInfo,
        has: (b) => b === pendingInfo.build,
      },
    });
    expect(await case404NoFull.updater.check(true)).toEqual({
      kind: "scheduled",
      version: pendingInfo.version,
      build: pendingInfo.build,
    });
    await case404NoFull.updater.install();
    expect(case404NoFull.getPrepareCalls()).toBe(0);
    expect(case404NoFull.applied).toEqual([pendingInfo.build]);
    expect(case404NoFull.updater.current()).toEqual({ kind: "idle" });

    // 落点 2：decision === "none" 且清单不是 pending 那个构建
    const caseDecisionNone = setupUpdater({
      hot: {
        fetchManifest: async () => manifest,
        decide: () => "none",
        pending: () => pendingInfo,
        has: (b) => b === pendingInfo.build,
      },
    });
    expect(await caseDecisionNone.updater.check(false)).toEqual({
      kind: "scheduled",
      version: pendingInfo.version,
      build: pendingInfo.build,
    });
    await caseDecisionNone.updater.install();
    expect(caseDecisionNone.getPrepareCalls()).toBe(0);
    expect(caseDecisionNone.applied).toEqual([pendingInfo.build]);

    // 落点 3：清单 404 走 checkFullOnly 且 found === null
    const caseFullNull = setupUpdater({
      backend: { check: async () => null },
      hot: {
        fetchManifest: async () => null,
        pending: () => pendingInfo,
        has: (b) => b === pendingInfo.build,
      },
    });
    expect(await caseFullNull.updater.check(true)).toEqual({
      kind: "scheduled",
      version: pendingInfo.version,
      build: pendingInfo.build,
    });
    await caseFullNull.updater.install();
    expect(caseFullNull.getPrepareCalls()).toBe(0);
    expect(caseFullNull.applied).toEqual([pendingInfo.build]);
  });

  it("正式通道整包预检失败/返回 null/无 backend 时 canInstall 为 false 且 install() 打开发布页；找到时用安装包版本且跟随 deps.canInstall", async () => {
    const manifest = sampleManifest({ version: "0.22.0", channel: "stable" });

    // 1. backend.check() 返回 null（即使 deps.canInstall=true）→ canInstall=false，install() 打开发布页
    let downloadCalls = 0;
    const precheckNull = setupUpdater({
      channel: () => "stable",
      canInstall: true,
      backend: {
        check: async () => null,
        download: async () => {
          downloadCalls += 1;
        },
      },
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await precheckNull.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: false,
    });
    await precheckNull.updater.install();
    expect(downloadCalls).toBe(0);
    expect(precheckNull.opened).toEqual(["https://example.test/releases/tag/v0.22.0"]);

    // 2. backend.check() 抛错（即使 deps.canInstall=true）→ canInstall=false，install() 打开发布页
    const precheckThrow = setupUpdater({
      channel: () => "stable",
      canInstall: true,
      backend: {
        check: async () => {
          throw new Error("latest.yml 404");
        },
        download: async () => {
          downloadCalls += 1;
        },
      },
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await precheckThrow.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: false,
    });
    await precheckThrow.updater.install();
    expect(downloadCalls).toBe(0);
    expect(precheckThrow.opened).toEqual(["https://example.test/releases/tag/v0.22.0"]);

    // 3. backend 为 null（即使 deps.canInstall=true）→ canInstall=false，install() 打开发布页
    const noBackend = setupUpdater({
      channel: () => "stable",
      canInstall: true,
      backend: null,
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await noBackend.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.0",
      notesUrl: "https://example.test/releases/tag/v0.22.0",
      canInstall: false,
    });
    await noBackend.updater.install();
    expect(noBackend.opened).toEqual(["https://example.test/releases/tag/v0.22.0"]);

    // 4. backend.check() 找到安装包：版本号与 releasePage 用安装包的，canInstall 跟随 deps.canInstall
    const foundWin = setupUpdater({
      channel: () => "stable",
      canInstall: true,
      backend: { check: async () => ({ version: "0.22.5" }) },
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await foundWin.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.5",
      notesUrl: "https://example.test/releases/tag/v0.22.5",
      canInstall: true,
    });

    const foundMac = setupUpdater({
      channel: () => "stable",
      canInstall: false,
      backend: { check: async () => ({ version: "0.22.5" }) },
      hot: { fetchManifest: async () => manifest, decide: () => "full" },
    });
    expect(await foundMac.updater.check(true)).toEqual({
      kind: "available",
      mode: "full",
      version: "0.22.5",
      notesUrl: "https://example.test/releases/tag/v0.22.5",
      canInstall: false,
    });
  });

  it("channelChanged() 作废在跑的检查、清掉另一通道的状态（保留 scheduled 与 downloading）、重排定时器", async () => {
    const manifest = sampleManifest();
    let channel: DesktopUpdateChannel = "stable";

    // 1. 重排定时器：先按 stable 排，切到 preview 后取消旧的、按 FIRST_CHECK_MS 重排，触发后按 PREVIEW_CHECK_INTERVAL_MS
    const timerCtx = setupUpdater({
      channel: () => channel,
      hot: { fetchManifest: async () => manifest, decide: () => "none" },
    });
    timerCtx.updater.startAuto(() => true);
    expect(timerCtx.timers).toHaveLength(1);
    expect(timerCtx.timers[0]!.ms).toBe(FIRST_CHECK_MS);

    timerCtx.timers[0]!.run();
    expect(timerCtx.timers).toHaveLength(2);
    expect(timerCtx.timers[1]!.ms).toBe(CHECK_INTERVAL_MS);

    channel = "preview";
    timerCtx.updater.channelChanged();
    expect(timerCtx.timers[0]!.cancelled).toBe(true);
    expect(timerCtx.timers[1]!.cancelled).toBe(true);
    expect(timerCtx.timers).toHaveLength(3);
    expect(timerCtx.timers[2]!.ms).toBe(FIRST_CHECK_MS);
    expect(timerCtx.timers[2]!.cancelled).toBe(false);

    timerCtx.timers[2]!.run();
    expect(timerCtx.timers.at(-1)!.ms).toBe(PREVIEW_CHECK_INTERVAL_MS);

    // 2. 清掉 available / upToDate / failed → idle
    const stateCtx = setupUpdater({ hot: { fetchManifest: async () => manifest } });
    await stateCtx.updater.check(true);
    expect(stateCtx.updater.current().kind).toBe("available");
    stateCtx.updater.channelChanged();
    expect(stateCtx.updater.current()).toEqual({ kind: "idle" });

    // 未调过 startAuto 时不排定时器
    expect(stateCtx.timers).toEqual([]);

    const upToDateCtx = setupUpdater({ hot: { fetchManifest: async () => manifest, decide: () => "none" } });
    await upToDateCtx.updater.check(true);
    expect(upToDateCtx.updater.current()).toEqual({ kind: "upToDate" });
    upToDateCtx.updater.channelChanged();
    expect(upToDateCtx.updater.current()).toEqual({ kind: "idle" });

    const failedCtx = setupUpdater({
      hot: {
        fetchManifest: async () => {
          throw new Error("boom");
        },
      },
    });
    await failedCtx.updater.check(true);
    expect(failedCtx.updater.current().kind).toBe("failed");
    failedCtx.updater.channelChanged();
    expect(failedCtx.updater.current()).toEqual({ kind: "idle" });

    // 3. scheduled 与 downloading 状态不动
    const scheduledCtx = setupUpdater({
      hot: { fetchManifest: async () => manifest },
      confirmApply: async () => "later",
    });
    await scheduledCtx.updater.check(true);
    await scheduledCtx.updater.install();
    expect(scheduledCtx.updater.current().kind).toBe("scheduled");
    scheduledCtx.updater.channelChanged();
    expect(scheduledCtx.updater.current()).toEqual({
      kind: "scheduled",
      version: manifest.version,
      build: manifest.build,
    });

    let releaseDownload!: () => void;
    const downloadingCtx = setupUpdater({
      hot: {
        fetchManifest: async () => manifest,
        prepare: async (_m, onProgress) => {
          onProgress(50);
          await new Promise<void>((resolve) => {
            releaseDownload = resolve;
          });
        },
      },
    });
    await downloadingCtx.updater.check(true);
    const installPromise = downloadingCtx.updater.install();
    expect(downloadingCtx.updater.current()).toEqual({ kind: "downloading", version: manifest.version, percent: 50 });
    downloadingCtx.updater.channelChanged();
    expect(downloadingCtx.updater.current()).toEqual({ kind: "downloading", version: manifest.version, percent: 50 });
    releaseDownload();
    await installPromise;

    // 4. 作废在跑的检查（自动与手动）：旧检查回来不盖状态，且手动检查不会卡在 checking
    let releaseInFlight!: (value: UpdateManifest | null) => void;
    const inFlightCtx = setupUpdater({
      hot: {
        fetchManifest: () =>
          new Promise<UpdateManifest | null>((resolve) => {
            releaseInFlight = resolve;
          }),
      },
    });
    const manualInFlight = inFlightCtx.updater.check(true);
    expect(inFlightCtx.updater.current()).toEqual({ kind: "checking" });
    inFlightCtx.updater.channelChanged();
    expect(inFlightCtx.updater.current()).toEqual({ kind: "idle" });
    releaseInFlight(manifest);
    expect(await manualInFlight).toEqual({ kind: "idle" });
    expect(inFlightCtx.updater.current()).toEqual({ kind: "idle" });
  });
});

describe("hot-update-backend", () => {
  it("清单地址：feedUrl / stable / preview", () => {
    expect(manifestUrlFor(null, "stable")).toBe(`${UPDATE_REPO_URL}/releases/latest/download/suduo-update.json`);
    expect(manifestUrlFor(null, "preview")).toBe(`${UPDATE_REPO_URL}/releases/download/preview/suduo-update.json`);
    expect(manifestUrlFor("http://127.0.0.1:9000/feed/", "stable")).toBe("http://127.0.0.1:9000/feed/suduo-update.json");
    expect(manifestUrlFor("http://127.0.0.1:9000/feed", "preview")).toBe("http://127.0.0.1:9000/feed/suduo-update.json");
  });

  it("fetchManifest：404 返回 null、500 抛错、验签不过抛错、通道不符抛错、超过 64 KB 抛错", async () => {
    const dir = tempDir();
    const builtInDir = join(dir, "built-in");
    mkdirSync(builtInDir, { recursive: true });
    writeFileSync(join(builtInDir, "payload.json"), JSON.stringify(sampleMeta({ build: "20261210000000" })), "utf8");
    const store = new PayloadStore({ root: join(dir, "payloads"), builtInDir, shellLevel: DESKTOP_SHELL_LEVEL, log: () => undefined });
    const key = makeKeyPair();
    const otherKey = makeKeyPair();
    const modulesFrom = join(dir, "node_modules");

    const makeBackend = (fetchImpl: typeof fetch, feedUrl: string | null = null, skipChannelCheck = false) =>
      createHotUpdateBackend({
        store,
        fetch: fetchImpl,
        feedUrl,
        publicKeys: [key.publicKeyBase64],
        allowInsecureUrl: feedUrl !== null,
        skipChannelCheck,
        modulesFrom,
        currentBuild: () => "20261210000000",
        log: () => undefined,
        text: () => sampleBackendText,
      });

    // 404 → null
    let requestedUrl = "";
    let requestedCache: RequestCache | undefined;
    const notFound = makeBackend((async (input, init) => {
      requestedUrl = String(input);
      requestedCache = init?.cache;
      return new Response("not found", { status: 404 });
    }) as typeof fetch);
    expect(await notFound.fetchManifest("stable")).toBeNull();
    expect(requestedUrl).toBe(`${UPDATE_REPO_URL}/releases/latest/download/suduo-update.json`);
    expect(requestedCache).toBe("no-store");

    // 500 → 抛错
    const serverErr = makeBackend((async () => new Response("oops", { status: 500 })) as typeof fetch);
    await expect(serverErr.fetchManifest("stable")).rejects.toThrow("HTTP 500");

    // 验签不过 → 抛错
    const badSigBody = signManifest(sampleManifest(), otherKey.privateKey);
    const badSig = makeBackend((async () => new Response(badSigBody, { status: 200 })) as typeof fetch);
    await expect(badSig.fetchManifest("stable")).rejects.toThrow("bad signature");

    // 通道不符 → 抛错；设了 feedUrl 时由 skipChannelCheck 控制是否核对通道（I）
    const previewBody = signManifest(sampleManifest({ channel: "preview" }), key.privateKey);
    const wrongChannel = makeBackend((async () => new Response(previewBody, { status: 200 })) as typeof fetch);
    await expect(wrongChannel.fetchManifest("stable")).rejects.toThrow("wrong channel");
    const feedStrictChannel = makeBackend(
      (async () => new Response(previewBody, { status: 200 })) as typeof fetch,
      "http://127.0.0.1:9000/feed/",
      false,
    );
    await expect(feedStrictChannel.fetchManifest("stable")).rejects.toThrow("wrong channel");
    const feedSkipChannel = makeBackend(
      (async () => new Response(previewBody, { status: 200 })) as typeof fetch,
      "http://127.0.0.1:9000/feed/",
      true,
    );
    expect((await feedSkipChannel.fetchManifest("stable"))?.channel).toBe("preview");

    // 超过 64 KB → 抛错（流式无 Content-Length）
    const oversized = new Uint8Array(MAX_MANIFEST_BYTES + 1).fill(0x61);
    const tooLarge = makeBackend((async () => new Response(oversized, { status: 200 })) as typeof fetch);
    await expect(tooLarge.fetchManifest("stable")).rejects.toThrow("manifest too large");
  });

  it("prepare：下载解压后业务包目录就位且 zip 删除；校验失败抛错", async () => {
    const dir = tempDir();
    const builtInDir = join(dir, "built-in");
    mkdirSync(builtInDir, { recursive: true });
    writeFileSync(join(builtInDir, "payload.json"), JSON.stringify(sampleMeta({ build: "20261210000000" })), "utf8");

    const modulesFrom = join(dir, "base-node_modules");
    mkdirSync(join(modulesFrom, "better-sqlite3"), { recursive: true });
    writeFileSync(join(modulesFrom, "better-sqlite3", "index.js"), "module.exports = {};\n", "utf8");

    const store = new PayloadStore({ root: join(dir, "payloads"), builtInDir, shellLevel: DESKTOP_SHELL_LEVEL, log: () => undefined });
    const newMeta = sampleMeta({ version: "0.21.0", build: "20261220093012" });
    const zipBytes = zipSync({
      "payload.json": strToU8(JSON.stringify(newMeta)),
      "server/dist/main.mjs": strToU8("console.log('ok');\n"),
      "web/dist/index.html": strToU8("<html></html>"),
    });
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    const manifest = sampleManifest({
      ...newMeta,
      payload: {
        url: "https://github.com/wukong988/suduo-workbench/releases/download/v0.21.0/suduo-payload-20261220093012.zip",
        size: zipBytes.byteLength,
        sha256,
      },
    });

    const key = makeKeyPair();
    const progress: number[] = [];
    const backend = createHotUpdateBackend({
      store,
      fetch: (async () => new Response(Buffer.from(zipBytes), { status: 200 })) as typeof fetch,
      feedUrl: null,
      publicKeys: [key.publicKeyBase64],
      allowInsecureUrl: false,
      skipChannelCheck: false,
      modulesFrom,
      currentBuild: () => "20261210000000",
      log: () => undefined,
      text: () => sampleBackendText,
    });

    expect(backend.decide(manifest)).toBe("hot");
    expect(backend.has(manifest.build)).toBe(false);

    await backend.prepare(manifest, (p) => progress.push(p));

    expect(progress.at(-1)).toBe(100);
    expect(backend.has(manifest.build)).toBe(true);
    expect(existsSync(join(store.payloadDir(manifest.build), "server", "dist", "main.mjs"))).toBe(true);
    expect(existsSync(join(store.payloadDir(manifest.build), "node_modules", "better-sqlite3", "index.js"))).toBe(true);
    expect(readdirSync(store.downloadsDir())).toEqual([]);

    // 下载校验（sha256）不通过 → 抛错且不落盘
    const badManifest = sampleManifest({
      ...sampleMeta({ version: "0.21.1", build: "20261221093012" }),
      payload: {
        url: manifest.payload.url,
        size: zipBytes.byteLength,
        sha256: "0".repeat(64),
      },
    });
    await expect(backend.prepare(badManifest, () => undefined)).rejects.toThrow("verify failed");
    expect(backend.has(badManifest.build)).toBe(false);
  });

  it("pending：读出待切换构建的 build 与 version；目录缺失或 payload.json 损坏时返回 null", () => {
    const dir = tempDir();
    const builtInDir = join(dir, "built-in");
    mkdirSync(builtInDir, { recursive: true });
    writeFileSync(join(builtInDir, "payload.json"), JSON.stringify(sampleMeta({ build: "20261210000000" })), "utf8");
    const store = new PayloadStore({ root: join(dir, "payloads"), builtInDir, shellLevel: DESKTOP_SHELL_LEVEL, log: () => undefined });
    store.choose();

    const backend = createHotUpdateBackend({
      store,
      fetch: (async () => new Response("", { status: 404 })) as typeof fetch,
      feedUrl: null,
      publicKeys: [],
      allowInsecureUrl: false,
      skipChannelCheck: false,
      modulesFrom: join(dir, "node_modules"),
      currentBuild: () => "20261210000000",
      log: () => undefined,
      text: () => sampleBackendText,
    });

    expect(backend.pending()).toBeNull();

    const build = "20261221093012";
    const payloadDir = store.payloadDir(build);
    mkdirSync(payloadDir, { recursive: true });
    writeFileSync(join(payloadDir, "payload.json"), JSON.stringify(sampleMeta({ version: "0.21.8", build })), "utf8");
    store.schedule(build);
    expect(backend.pending()).toEqual({ build, version: "0.21.8" });

    // payload.json 损坏 → 当作没有 pending
    writeFileSync(join(payloadDir, "payload.json"), "{broken", "utf8");
    expect(backend.pending()).toBeNull();

    // 目录缺失 → 当作没有 pending
    rmSync(payloadDir, { recursive: true, force: true });
    expect(backend.pending()).toBeNull();
  });
});
