import { describe, expect, it } from "vitest";
import { canUseBuiltInPayload, startChosenPayload, type PayloadStartResult } from "../src/main/payload-boot.js";
import type { PayloadChoice, PayloadChooseResult } from "../src/main/payload-store.js";
import type { PayloadMeta } from "../src/main/update-manifest.js";

function meta(version: string, build: string): PayloadMeta {
  return { schema: 1, version, build, commit: "160b29f4", base: "base-hash", minShell: 1 };
}

const builtInChoice: PayloadChoice = {
  dir: "/app/resources/suduo",
  meta: meta("0.20.0", "20261210000000"),
  source: "builtIn",
};

const pendingChoice: PayloadChoice = {
  dir: "/data/payloads/20261220093012",
  meta: meta("0.21.0", "20261220093012"),
  source: "downloaded",
};

const activeChoice: PayloadChoice = {
  dir: "/data/payloads/20261215093012",
  meta: meta("0.20.1", "20261215093012"),
  source: "downloaded",
};

describe("startChosenPayload", () => {
  it("规则 1：启动就绪且 firstStart → markStarted(build)；非 firstStart 不调 markStarted", async () => {
    const started: string[] = [];
    const failed: string[] = [];

    const first = await startChosenPayload({
      choose: () => ({ current: pendingChoice, firstStart: true, fallback: activeChoice }),
      start: async () => ({ ok: true }),
      markStarted: (build) => started.push(build),
      markFailed: (build) => failed.push(build),
      restorePending: () => {
        throw new Error("unexpected restorePending");
      },
      log: () => undefined,
    });
    expect(first).toEqual({ result: { ok: true }, used: pendingChoice, rolledBack: null });
    expect(started).toEqual([pendingChoice.meta!.build]);
    expect(failed).toEqual([]);

    const normal = await startChosenPayload({
      choose: () => ({ current: activeChoice, firstStart: false, fallback: builtInChoice }),
      start: async () => ({ ok: true }),
      markStarted: (build) => started.push(build),
      markFailed: (build) => failed.push(build),
      restorePending: () => {
        throw new Error("unexpected restorePending");
      },
      log: () => undefined,
    });
    expect(normal).toEqual({ result: { ok: true }, used: activeChoice, rolledBack: null });
    expect(started).toEqual([pendingChoice.meta!.build]);
    expect(failed).toEqual([]);
  });

  it("规则 2：没起来且 failure.kind === 'stopped'（外壳主动停的）→ 原样返回，不标失败也不退回", async () => {
    let chooseCount = 0;
    const failed: string[] = [];

    const outcome = await startChosenPayload({
      choose: () => {
        chooseCount += 1;
        return { current: pendingChoice, firstStart: true, fallback: builtInChoice };
      },
      start: async () => ({ ok: false, failure: { kind: "stopped" } }),
      markStarted: () => {
        throw new Error("should not markStarted");
      },
      markFailed: (build) => failed.push(build),
      restorePending: () => {
        throw new Error("unexpected restorePending");
      },
      log: () => undefined,
    });

    expect(outcome).toEqual({
      result: { ok: false, failure: { kind: "stopped" } },
      used: pendingChoice,
      rolledBack: null,
    });
    expect(chooseCount).toBe(1);
    expect(failed).toEqual([]);
  });

  it("规则 3：firstStart 没起来 → markFailed(build)，再 choose() 一次启动退回版本并带上 rolledBack", async () => {
    const failed: string[] = [];
    const startedDirs: string[] = [];
    const choices: PayloadChooseResult[] = [
      { current: pendingChoice, firstStart: true, fallback: activeChoice },
      { current: activeChoice, firstStart: false, fallback: builtInChoice },
    ];
    let index = 0;

    const okRollback = await startChosenPayload({
      choose: () => choices[index++]!,
      start: async (choice): Promise<PayloadStartResult> => {
        startedDirs.push(choice.dir);
        if (choice.dir === pendingChoice.dir) {
          return { ok: false, failure: { kind: "exited", code: 1, signal: null } };
        }
        return { ok: true };
      },
      markStarted: () => {
        throw new Error("should not markStarted on rollback");
      },
      markFailed: (build) => failed.push(build),
      restorePending: () => {
        throw new Error("should not restore pending when the fallback started");
      },
      log: () => undefined,
    });

    expect(failed).toEqual([pendingChoice.meta!.build]);
    expect(startedDirs).toEqual([pendingChoice.dir, activeChoice.dir]);
    expect(okRollback).toEqual({
      result: { ok: true },
      used: activeChoice,
      rolledBack: { failed: pendingChoice, failure: { kind: "exited", code: 1, signal: null } },
    });

    // 退回版本也没起来：同样返回退回后的失败结果，并保留 rolledBack 供失败页说明；
    // 新构建放回「等下次启动换」（两份都起不来时不把更新的那份拉黑），重试先再试它。
    const restored: string[] = [];
    const firstStartFlags: boolean[] = [];
    let index2 = 0;
    const choices2: PayloadChooseResult[] = [
      { current: pendingChoice, firstStart: true, fallback: builtInChoice },
      { current: builtInChoice, firstStart: false, fallback: null },
    ];
    const failedRollback = await startChosenPayload({
      choose: () => choices2[index2++]!,
      start: async (choice, { firstStart }): Promise<PayloadStartResult> => {
        firstStartFlags.push(firstStart);
        if (choice.dir === pendingChoice.dir) {
          return { ok: false, failure: { kind: "timeout", seconds: 60 } };
        }
        return { ok: false, failure: { kind: "exited", code: 2, signal: null } };
      },
      markStarted: () => undefined,
      markFailed: () => undefined,
      restorePending: (build) => restored.push(build),
      log: () => undefined,
    });

    expect(restored).toEqual([pendingChoice.meta!.build]);
    expect(firstStartFlags).toEqual([true, false]);

    expect(failedRollback).toEqual({
      result: { ok: false, failure: { kind: "exited", code: 2, signal: null } },
      used: builtInChoice,
      rolledBack: { failed: pendingChoice, failure: { kind: "timeout", seconds: 60 } },
    });
  });

  it("规则 4：非 firstStart 没起来 → 原样返回，不标失败也不退回", async () => {
    let chooseCount = 0;
    const failed: string[] = [];

    const outcome = await startChosenPayload({
      choose: () => {
        chooseCount += 1;
        return { current: activeChoice, firstStart: false, fallback: builtInChoice };
      },
      start: async () => ({ ok: false, failure: { kind: "spawn", message: "ENOENT" } }),
      markStarted: () => undefined,
      markFailed: (build) => failed.push(build),
      restorePending: () => {
        throw new Error("unexpected restorePending");
      },
      log: () => undefined,
    });

    expect(outcome).toEqual({
      result: { ok: false, failure: { kind: "spawn", message: "ENOENT" } },
      used: activeChoice,
      rolledBack: null,
    });
    expect(chooseCount).toBe(1);
    expect(failed).toEqual([]);
  });
});

describe("canUseBuiltInPayload", () => {
  it("正在用已下载业务包，或 state.active / state.pending 非空时返回 true；否则返回 false", () => {
    // 无 payloadStore（state 为 null）一律不可用
    expect(canUseBuiltInPayload(null, null)).toBe(false);
    expect(canUseBuiltInPayload(activeChoice, null)).toBe(false);

    // 正在用已下载业务包 → 可用
    expect(canUseBuiltInPayload(activeChoice, { active: null, pending: null })).toBe(true);

    // 两份都起不来之后：payloadInUse 已切回自带版本，但 pending 仍保留新构建 → 可用
    expect(canUseBuiltInPayload(builtInChoice, { active: null, pending: "20261220093012" })).toBe(true);

    // payloadInUse 是自带版本或 null，但 active / pending 非空 → 可用
    expect(canUseBuiltInPayload(builtInChoice, { active: "20261215093012", pending: null })).toBe(true);
    expect(canUseBuiltInPayload(null, { active: null, pending: "20261220093012" })).toBe(true);
    expect(canUseBuiltInPayload(null, { active: "20261215093012", pending: null })).toBe(true);

    // 只用自带版本且 active / pending 都为空 → 不可用
    expect(canUseBuiltInPayload(builtInChoice, { active: null, pending: null })).toBe(false);
    expect(canUseBuiltInPayload(null, { active: null, pending: null })).toBe(false);
  });
});
