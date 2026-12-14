import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PayloadStore } from "../src/main/payload-store.js";
import type { PayloadMeta } from "../src/main/update-manifest.js";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "suduo-payload-store-test-"));
  temporary.push(dir);
  return dir;
}

function makeMeta(overrides: Partial<PayloadMeta> = {}): PayloadMeta {
  return {
    schema: 1,
    version: "0.21.0",
    build: "20261220093000",
    commit: "160b29f4",
    base: "base-v1",
    minShell: 1,
    ...overrides,
  };
}

function writePayloadDir(dir: string, meta: PayloadMeta): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "payload.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
}

function createFixture(builtInMeta: PayloadMeta | null, shellLevel = 1) {
  const baseDir = tempDir();
  const root = join(baseDir, "payloads");
  const builtInDir = join(baseDir, "resources", "suduo");
  mkdirSync(builtInDir, { recursive: true });
  if (builtInMeta !== null) {
    writePayloadDir(builtInDir, builtInMeta);
  }
  const logs: string[] = [];
  const store = new PayloadStore({
    root,
    builtInDir,
    shellLevel,
    log: (line) => logs.push(line),
  });
  return { baseDir, root, builtInDir, logs, store };
}

describe("PayloadStore.choose", () => {
  it("自带业务包没有 payload.json：直接用自带的，不读也不写 state.json", () => {
    const { root, builtInDir, store } = createFixture(null);
    // 即使预先放了坏 state.json 也不该去读或改名
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "state.json"), "{broken", "utf8");

    expect(store.builtIn()).toBeNull();
    expect(store.choose()).toEqual({
      current: { dir: builtInDir, meta: null, source: "builtIn" },
      firstStart: false,
      fallback: null,
    });
    expect(readdirSync(root)).toEqual(["state.json"]);
  });

  it("首次启动：记下 builtInBuild 并用自带的", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { root, builtInDir, store } = createFixture(builtIn);

    const choice = store.choose();
    expect(choice).toEqual({
      current: { dir: builtInDir, meta: builtIn, source: "builtIn" },
      firstStart: false,
      fallback: null,
    });
    expect(existsSync(join(root, "state.json"))).toBe(true);
    expect(store.state()).toEqual({
      schema: 1,
      builtInBuild: "20261220090000",
      active: null,
      pending: null,
      failed: [],
    });
  });

  it("换过安装包后（builtInBuild 变化）：清空 active / pending / failed，改用新自带的", () => {
    const oldBuiltIn = makeMeta({ build: "20261220090000" });
    const { root, builtInDir, store } = createFixture(oldBuiltIn);
    store.choose();
    const activeMeta = makeMeta({ build: "20261220100000" });
    const pendingMeta = makeMeta({ build: "20261220110000" });
    writePayloadDir(store.payloadDir(activeMeta.build), activeMeta);
    writePayloadDir(store.payloadDir(pendingMeta.build), pendingMeta);
    store.markStarted(activeMeta.build);
    store.markFailed("20261220095000");
    store.schedule(pendingMeta.build);

    // 换成一个更新（或更旧）的安装包
    const newBuiltIn = makeMeta({ build: "20261219080000" });
    writePayloadDir(builtInDir, newBuiltIn);

    const choice = store.choose();
    expect(choice).toEqual({
      current: { dir: builtInDir, meta: newBuiltIn, source: "builtIn" },
      firstStart: false,
      fallback: null,
    });
    expect(store.state()).toEqual({
      schema: 1,
      builtInBuild: "20261219080000",
      active: null,
      pending: null,
      failed: [],
    });
    expect(JSON.parse(readFileSync(join(root, "state.json"), "utf8"))).toEqual(store.state());
  });

  it("pending 合格：firstStart = true，fallback 是没有 pending 时本来会选的那一份", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { builtInDir, store } = createFixture(builtIn, 2);
    store.choose();

    // 1. 没有 active 时，fallback 为自带的
    const pending1 = makeMeta({ build: "20261220100000", minShell: 2 });
    writePayloadDir(store.payloadDir(pending1.build), pending1);
    store.schedule(pending1.build);
    expect(store.choose()).toEqual({
      current: { dir: store.payloadDir(pending1.build), meta: pending1, source: "downloaded" },
      firstStart: true,
      fallback: { dir: builtInDir, meta: builtIn, source: "builtIn" },
    });

    // 2. 有合格的 active 时，fallback 为 active
    store.markStarted(pending1.build);
    const pending2 = makeMeta({ build: "20261220110000", minShell: 1 });
    writePayloadDir(store.payloadDir(pending2.build), pending2);
    store.schedule(pending2.build);
    expect(store.choose()).toEqual({
      current: { dir: store.payloadDir(pending2.build), meta: pending2, source: "downloaded" },
      firstStart: true,
      fallback: { dir: store.payloadDir(pending1.build), meta: pending1, source: "downloaded" },
    });
  });

  it("pending 不合格（目录没了 / base 不同 / minShell 太高 / 在 failed 里）：清掉 pending 并往下走", () => {
    const builtIn = makeMeta({ build: "20261220090000", base: "base-v1" });
    const { builtInDir, store } = createFixture(builtIn, 1);
    store.choose();

    const activeMeta = makeMeta({ build: "20261220100000", base: "base-v1", minShell: 1 });
    writePayloadDir(store.payloadDir(activeMeta.build), activeMeta);
    store.markStarted(activeMeta.build);

    // 1. pending 目录没了 → 清掉 pending，选中 active
    const missingBuild = "20261220110000";
    writePayloadDir(store.payloadDir(missingBuild), makeMeta({ build: missingBuild }));
    store.schedule(missingBuild);
    rmSync(store.payloadDir(missingBuild), { recursive: true, force: true });
    expect(store.choose()).toEqual({
      current: { dir: store.payloadDir(activeMeta.build), meta: activeMeta, source: "downloaded" },
      firstStart: false,
      fallback: { dir: builtInDir, meta: builtIn, source: "builtIn" },
    });
    expect(store.state().pending).toBeNull();

    // 2. pending 的 base 不同
    const wrongBaseBuild = "20261220120000";
    writePayloadDir(store.payloadDir(wrongBaseBuild), makeMeta({ build: wrongBaseBuild, base: "base-v2" }));
    store.schedule(wrongBaseBuild);
    expect(store.choose().current.meta?.build).toBe(activeMeta.build);
    expect(store.state().pending).toBeNull();

    // 3. pending 的 minShell 太高
    const highShellBuild = "20261220130000";
    writePayloadDir(store.payloadDir(highShellBuild), makeMeta({ build: highShellBuild, minShell: 2 }));
    store.schedule(highShellBuild);
    expect(store.choose().current.meta?.build).toBe(activeMeta.build);
    expect(store.state().pending).toBeNull();

    // 4. pending 在 failed 里
    const failedBuild = "20261220140000";
    writePayloadDir(store.payloadDir(failedBuild), makeMeta({ build: failedBuild }));
    store.markFailed(failedBuild);
    store.schedule(failedBuild);
    expect(store.choose().current.meta?.build).toBe(activeMeta.build);
    expect(store.state().pending).toBeNull();
  });

  it("active 合格用 active（fallback = 自带）；active 不合格清掉 active 并退回自带", () => {
    const builtIn = makeMeta({ build: "20261220090000", base: "base-v1" });
    const { builtInDir, store } = createFixture(builtIn, 1);
    store.choose();

    const activeMeta = makeMeta({ build: "20261220100000", base: "base-v1", minShell: 1 });
    writePayloadDir(store.payloadDir(activeMeta.build), activeMeta);
    store.markStarted(activeMeta.build);

    expect(store.choose()).toEqual({
      current: { dir: store.payloadDir(activeMeta.build), meta: activeMeta, source: "downloaded" },
      firstStart: false,
      fallback: { dir: builtInDir, meta: builtIn, source: "builtIn" },
    });

    // 把 active 目录删掉 → 清掉 active，回自带
    rmSync(store.payloadDir(activeMeta.build), { recursive: true, force: true });
    expect(store.choose()).toEqual({
      current: { dir: builtInDir, meta: builtIn, source: "builtIn" },
      firstStart: false,
      fallback: null,
    });
    expect(store.state().active).toBeNull();
  });
});

describe("PayloadStore 状态变更、损坏处理、构建号校验与清理", () => {
  it("markStarted / markFailed / schedule / useBuiltIn 正确更新 state.json", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { root, store } = createFixture(builtIn);
    store.choose();

    const buildA = "20261220100000";
    const buildB = "20261220110000";
    writePayloadDir(store.payloadDir(buildA), makeMeta({ build: buildA }));
    writePayloadDir(store.payloadDir(buildB), makeMeta({ build: buildB }));

    // 未解压好的构建 schedule 抛错
    expect(() => store.schedule("20261220120000")).toThrow();

    store.schedule(buildA);
    expect(store.state().pending).toBe(buildA);

    store.markStarted(buildA);
    expect(store.state()).toMatchObject({ active: buildA, pending: null, failed: [] });

    // markFailed 去重，清空 pending；恰好是 active 时 active 也清空
    store.schedule(buildB);
    store.markFailed(buildB);
    store.markFailed(buildB);
    expect(store.isFailed(buildB)).toBe(true);
    expect(store.state()).toMatchObject({ active: buildA, pending: null, failed: [buildB] });

    store.markFailed(buildA);
    expect(store.state()).toMatchObject({ active: null, pending: null, failed: [buildB, buildA] });

    // useBuiltIn 清空 active 和 pending，保留 failed
    store.markStarted(buildA);
    store.schedule(buildB);
    store.useBuiltIn();
    expect(store.state()).toMatchObject({ active: null, pending: null, failed: [buildB, buildA] });

    // 落盘内容一致
    expect(JSON.parse(readFileSync(join(root, "state.json"), "utf8"))).toEqual(store.state());
  });

  it("restorePending：把标过失败的构建放回待换，choose() 随后把它当首次启动；目录不在了只从名单里拿掉", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { store } = createFixture(builtIn);
    store.choose();

    const buildA = "20261220100000";
    const buildB = "20261220110000";
    writePayloadDir(store.payloadDir(buildA), makeMeta({ build: buildA }));

    store.schedule(buildA);
    store.markFailed(buildA);
    expect(store.state()).toMatchObject({ pending: null, failed: [buildA] });

    store.restorePending(buildA);
    expect(store.state()).toMatchObject({ pending: buildA, failed: [] });
    const chosen = store.choose();
    expect(chosen.firstStart).toBe(true);
    expect(chosen.current.meta?.build).toBe(buildA);

    // 没解压过的构建：只从名单里拿掉，不排它
    store.markFailed(buildB);
    store.restorePending(buildB);
    expect(store.state()).toMatchObject({ pending: null, failed: [] });

    expect(() => store.restorePending("../evil")).toThrow();
  });

  it("state.json 损坏或字段类型不对时改名留底并按空状态继续", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { root, store } = createFixture(builtIn);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "state.json"), "{not-valid-json", "utf8");

    expect(store.state()).toEqual({
      schema: 1,
      builtInBuild: null,
      active: null,
      pending: null,
      failed: [],
    });
    expect(readdirSync(root).some((name) => name.startsWith("state.json.broken-"))).toBe(true);

    // 字段类型不对同样改名留底
    writeFileSync(join(root, "state.json"), JSON.stringify({ schema: 1, builtInBuild: 123, active: null, pending: null, failed: [] }), "utf8");
    expect(store.state().builtInBuild).toBeNull();
    expect(readdirSync(root).filter((name) => name.startsWith("state.json.broken-")).length).toBeGreaterThanOrEqual(1);
  });

  it("非法构建号（含路径分隔符、.. 或不是 14 位数字）在各方法里均被拒绝", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { store } = createFixture(builtIn);
    const badBuilds = ["../x", "2026/12/20", "123", "2026122009301a", "..\\evil", ""];
    for (const bad of badBuilds) {
      expect(() => store.payloadDir(bad)).toThrow();
      expect(() => store.schedule(bad)).toThrow();
      expect(() => store.markStarted(bad)).toThrow();
      expect(() => store.markFailed(bad)).toThrow();
      expect(store.has(bad)).toBe(false);
    }
  });

  it("cleanup 保留 active、pending 与 keep，删掉其余构建目录、*.tmp/ 与 downloads/ 内容", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { root, store } = createFixture(builtIn);
    store.choose();

    const activeBuild = "20261220100000";
    const pendingBuild = "20261220110000";
    const keepBuild = "20261220120000";
    const staleBuild = "20261220080000";
    for (const build of [activeBuild, pendingBuild, keepBuild, staleBuild]) {
      writePayloadDir(store.payloadDir(build), makeMeta({ build }));
    }
    store.markStarted(activeBuild);
    store.schedule(pendingBuild);

    mkdirSync(join(root, "20261220130000.tmp"), { recursive: true });
    writeFileSync(join(root, "20261220130000.tmp", "partial"), "x");
    mkdirSync(store.downloadsDir(), { recursive: true });
    writeFileSync(join(store.downloadsDir(), "a.zip.part"), "y");

    store.cleanup([keepBuild]);

    expect(existsSync(store.payloadDir(activeBuild))).toBe(true);
    expect(existsSync(store.payloadDir(pendingBuild))).toBe(true);
    expect(existsSync(store.payloadDir(keepBuild))).toBe(true);
    expect(existsSync(store.payloadDir(staleBuild))).toBe(false);
    expect(existsSync(join(root, "20261220130000.tmp"))).toBe(false);
    expect(readdirSync(store.downloadsDir())).toEqual([]);
    expect(existsSync(join(root, "state.json"))).toBe(true);
  });

  it("readMeta 读取已解压构建的 payload.json；缺失、损坏、build 不符或非法构建号返回 null", () => {
    const builtIn = makeMeta({ build: "20261220090000" });
    const { store } = createFixture(builtIn);

    const buildA = "20261220100000";
    const metaA = makeMeta({ version: "0.21.5", build: buildA });
    writePayloadDir(store.payloadDir(buildA), metaA);
    expect(store.readMeta(buildA)).toEqual(metaA);

    // 不存在与非法构建号
    expect(store.readMeta("20261220110000")).toBeNull();
    expect(store.readMeta("../evil")).toBeNull();

    // payload.json 里的 build 与目录名不一致
    const mismatchBuild = "20261220120000";
    writePayloadDir(store.payloadDir(mismatchBuild), makeMeta({ build: "20261220129999" }));
    expect(store.readMeta(mismatchBuild)).toBeNull();

    // payload.json 损坏
    const brokenBuild = "20261220130000";
    mkdirSync(store.payloadDir(brokenBuild), { recursive: true });
    writeFileSync(join(store.payloadDir(brokenBuild), "payload.json"), "{broken", "utf8");
    expect(store.readMeta(brokenBuild)).toBeNull();
  });
});
