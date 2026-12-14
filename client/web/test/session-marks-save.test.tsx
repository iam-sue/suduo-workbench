// @vitest-environment jsdom

import type { SessionMarkDto, UpdateSessionMarkResponse } from "@suduo/client-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { reportFailure } from "../src/feedback/report.js";
import { sessionMarkKeys, type SessionMarks } from "../src/features/sessions/session-list.js";
import { useSessionMarks } from "../src/features/sessions/session-marks.js";
import { showMessage } from "../src/ui/message.js";

vi.mock("../src/feedback/report.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportFailure: vi.fn(),
}));
vi.mock("../src/ui/message.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  showMessage: vi.fn(),
}));

/** 会话列表标记与备注卡片：会话页的标记读写——先改界面，失败只撤这一条并提示；标成已结束、自动取消已结束时提示并可撤销；批量结束（会话列表已结束分栏 4.3）。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.mocked(reportFailure).mockClear();
  vi.mocked(showMessage).mockClear();
});

function mark(kind: SessionMarkDto["kind"], targetId: string, patch: Partial<SessionMarkDto> = {}): SessionMarkDto {
  return { kind, targetId, mark: null, markedAt: null, note: null, noteUpdatedAt: null, doneClearedAt: null, ...patch };
}

/** 等查询缓存把变化通知出来（TanStack Query 用 setTimeout 0 批量通知；中间还隔着 cancelQueries 的 await，多等几轮）。 */
const flush = () =>
  act(async () => {
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const state: { marks: SessionMarks; update: ReturnType<typeof useSessionMarks>["update"]; endMany: ReturnType<typeof useSessionMarks>["endMany"] } = {
    marks: new Map(),
    update: async () => null,
    endMany: async () => undefined,
  };
  function Probe() {
    // 「other」是别的项目的：当前列表里没有，返回 null。
    const result = useSessionMarks((entry) => (entry.targetId === "other" ? null : entry.kind === "session" ? `会话 ${entry.targetId}` : `REQ-12 ${entry.targetId}`));
    state.marks = result.marks;
    state.update = result.update;
    state.endMany = result.endMany;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await flush();
  return { state, queryClient };
}

/** 有状态的假本机服务：写成了才改。 */
function fakeServer(initial: SessionMarkDto[]) {
  const stored = new Map(initial.map((entry) => [`${entry.kind}:${entry.targetId}`, entry]));
  const list = vi.spyOn(api, "listSessionMarks").mockImplementation(async () => ({ items: [...stored.values()] }));
  const update = vi.spyOn(api, "updateSessionMark").mockImplementation(async (kind, targetId, change): Promise<UpdateSessionMarkResponse> => {
    const key = `${kind}:${targetId}`;
    const current = stored.get(key) ?? mark(kind, targetId);
    const next = {
      ...current,
      ...(change.mark === undefined ? {} : { mark: change.mark, markedAt: change.mark === null ? null : 5_000, doneClearedAt: null }),
      ...(change.note === undefined ? {} : { note: change.note, noteUpdatedAt: 5_000 }),
    };
    if (next.mark === null && next.note === null && next.doneClearedAt === null) {
      stored.delete(key);
      return { item: null, overwrittenNote: null };
    }
    stored.set(key, next);
    return { item: next, overwrittenNote: null };
  });
  return { stored, list, update };
}

describe("会话页的标记读写", () => {
  it("先改界面再写；标成已结束提示并可撤销（回到原来的标记）", async () => {
    const server = fakeServer([mark("session", "a", { mark: "parked", markedAt: 1 })]);
    let release: () => void = () => undefined;
    server.update.mockImplementationOnce(async (kind, targetId) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = mark(kind, targetId, { mark: "done", markedAt: 5_000 });
      server.stored.set(`${kind}:${targetId}`, next);
      return { item: next, overwrittenNote: null };
    });
    const { state } = await mount();
    expect(state.marks.get("session:a")?.mark).toBe("parked");
    let pending: Promise<unknown> = Promise.resolve();
    await act(async () => {
      pending = state.update("session", "a", { mark: "done" }, "会话 a");
    });
    await flush();
    // 还没写完：界面已经是已结束。
    expect(state.marks.get("session:a")?.mark).toBe("done");
    await act(async () => {
      release();
      await pending;
    });
    await flush();
    expect(showMessage).toHaveBeenCalledWith("已把「会话 a」标为已结束", "success", expect.objectContaining({ action: expect.objectContaining({ label: "撤销" }) }));
    const undo = vi.mocked(showMessage).mock.calls[0]?.[2]?.action?.onClick;
    await act(async () => undo?.());
    await flush();
    expect(server.update).toHaveBeenLastCalledWith("session", "a", { mark: "parked" });
    expect(state.marks.get("session:a")?.mark).toBe("parked");
  });

  it("写失败：只撤这一条并提示（标记 / 备注各自的说法），别的不受影响", async () => {
    const server = fakeServer([mark("session", "a", { note: "原来的" }), mark("requirement", "r1", { mark: "active", markedAt: 1 })]);
    server.update.mockRejectedValue(new Error("disk full"));
    const { state } = await mount();
    await act(async () => {
      expect(await state.update("session", "a", { note: "新的", noteBasis: null }, "会话 a")).toBeNull();
    });
    await flush();
    expect(state.marks.get("session:a")?.note).toBe("原来的");
    expect(reportFailure).toHaveBeenLastCalledWith(expect.any(Error), { surface: "action", title: "备注没保存上" });
    await act(async () => {
      await state.update("session", "b", { mark: "active" }, "会话 b");
    });
    await flush();
    expect(state.marks.has("session:b")).toBe(false);
    expect(reportFailure).toHaveBeenLastCalledWith(expect.any(Error), { surface: "action", title: "标记没保存上" });
    expect(state.marks.get("requirement:r1")?.mark).toBe("active");
    expect(showMessage).not.toHaveBeenCalled();
  });

  it("本机服务自动取消了已结束：提示一次（再读到也不重复），可撤销；很早之前取消的不提示", async () => {
    const now = Date.now();
    const server = fakeServer([
      mark("requirement", "r1", { doneClearedAt: now - 1_000, note: "交给测试了" }),
      mark("session", "old", { doneClearedAt: now - 10 * 60_000 }),
    ]);
    const { state, queryClient } = await mount();
    expect(showMessage).toHaveBeenCalledTimes(1);
    expect(showMessage).toHaveBeenCalledWith("已取消「REQ-12 r1」的已结束标记", "info", expect.objectContaining({ action: expect.objectContaining({ label: "撤销" }) }));
    await act(async () => queryClient.invalidateQueries({ queryKey: sessionMarkKeys.list }));
    await flush();
    expect(showMessage).toHaveBeenCalledTimes(1);
    const undo = vi.mocked(showMessage).mock.calls[0]?.[2]?.action?.onClick;
    await act(async () => undo?.());
    await flush();
    expect(server.update).toHaveBeenLastCalledWith("requirement", "r1", { mark: "done" });
    expect(state.marks.get("requirement:r1")).toMatchObject({ mark: "done", note: "交给测试了", doneClearedAt: null });
  });

  it("别的项目的（当前列表里没有）不提示；提示过的记在浏览器里，整页刷新回来也不再提示（复核 L1）", async () => {
    const now = Date.now();
    fakeServer([mark("session", "other", { doneClearedAt: now - 1_000 }), mark("session", "s9", { doneClearedAt: now - 2_000 })]);
    await mount();
    expect(showMessage).toHaveBeenCalledTimes(1);
    expect(showMessage).toHaveBeenCalledWith("已取消「会话 s9」的已结束标记", "info", expect.anything());
    const remembered = JSON.parse(window.localStorage.getItem("suduo.sessions.doneClearsAnnounced") ?? "[]") as string[];
    expect(remembered).toEqual(expect.arrayContaining([`session:other@${String(now - 1_000)}`, `session:s9@${String(now - 2_000)}`]));
  });

  it("连着改同一条：只认最后一次的结果；前一次晚回来不盖界面，失败也不回滚（复核 L4）", async () => {
    const server = fakeServer([mark("session", "a", { mark: "active", markedAt: 1 })]);
    const releases: Array<() => void> = [];
    let calls = 0;
    server.update.mockImplementation(async (kind, targetId, change) => {
      calls += 1;
      const first = calls === 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      if (first) throw new Error("slow and failed");
      const next = mark(kind, targetId, { mark: change.mark ?? null, markedAt: 9 });
      server.stored.set(`${kind}:${targetId}`, next);
      return { item: next, overwrittenNote: null };
    });
    const { state } = await mount();
    let one: Promise<unknown> = Promise.resolve();
    let two: Promise<unknown> = Promise.resolve();
    await act(async () => {
      one = state.update("session", "a", { mark: "parked" }, "会话 a");
    });
    await flush();
    await act(async () => {
      two = state.update("session", "a", { mark: "done" }, "会话 a");
    });
    await flush();
    expect(state.marks.get("session:a")?.mark).toBe("done");
    // 第一次（搁置）失败回来：不回滚到「卡住」，界面仍是最后一次的「已结束」。
    await act(async () => {
      releases[0]?.();
      await one;
    });
    await flush();
    expect(state.marks.get("session:a")?.mark).toBe("done");
    await act(async () => {
      releases[1]?.();
      await two;
    });
    await flush();
    expect(state.marks.get("session:a")?.mark).toBe("done");
  });

  it("批量结束：先一起改界面再逐条写；没写上的只撤那几条并告知；撤销把写上了的都去掉标记（会话列表已结束分栏 4.3）", async () => {
    const server = fakeServer([mark("session", "keep", { mark: "active", markedAt: 1 })]);
    const { update } = server;
    const real = update.getMockImplementation();
    update.mockImplementation(async (kind, targetId, change) => {
      if (targetId === "bad") throw new Error("disk full");
      if (real === undefined) throw new Error("no impl");
      return real(kind, targetId, change);
    });
    const { state } = await mount();
    const items = ["g1", "bad", "g2"].map((id) => ({ id }) as Parameters<typeof state.endMany>[0][number]);
    await act(async () => {
      await state.endMany(items);
    });
    await flush();
    expect(update.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["g1", { mark: "done" }],
      ["bad", { mark: "done" }],
      ["g2", { mark: "done" }],
    ]);
    expect(state.marks.get("session:g1")?.mark).toBe("done");
    expect(state.marks.get("session:g2")?.mark).toBe("done");
    expect(state.marks.has("session:bad")).toBe(false);
    expect(state.marks.get("session:keep")?.mark).toBe("active");
    expect(reportFailure).toHaveBeenLastCalledWith(expect.any(Error), { surface: "action", title: "有 1 个会话没标上" });
    expect(showMessage).toHaveBeenCalledWith("已把 2 个会话标为已结束", "success", expect.objectContaining({ action: expect.objectContaining({ label: "撤销" }) }));
    const undo = vi.mocked(showMessage).mock.calls.at(-1)?.[2]?.action?.onClick;
    await act(async () => undo?.());
    await flush();
    expect(update.mock.calls.slice(-2).map((call) => [call[1], call[2]])).toEqual([
      ["g1", { mark: null }],
      ["g2", { mark: null }],
    ]);
    expect(state.marks.has("session:g1")).toBe(false);
    expect(state.marks.has("session:g2")).toBe(false);
  });
});
