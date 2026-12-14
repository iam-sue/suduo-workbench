// @vitest-environment jsdom
import type { DeskItemDto } from "@suduo/client-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 完成提醒（进行中看板与会话完成提醒 §4.2）：按窗口状态选「不提醒 / 应用内提示 / 系统通知」，同一件事只提醒一次。 */

const apiMocks = vi.hoisted(() => ({ markSessionSeen: vi.fn(async () => ({})) }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
const messageMocks = vi.hoisted(() => ({ showMessage: vi.fn() }));
vi.mock("../src/ui/message.js", () => messageMocks);
const streamMocks = vi.hoisted(() => ({ holder: true }));
vi.mock("../src/features/desk/stream.js", () => ({ isBackgroundHolder: () => streamMocks.holder }));

const { handleAlert, installTitleRestore, resetNotifier, alertDetail, currentSessionId } = await import("../src/features/desk/notifier.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");

type Alert = Parameters<typeof handleAlert>[0];

function item(id: string, overrides: Partial<DeskItemDto["session"]> = {}, note: string | null = null): DeskItemDto {
  return {
    session: {
      id,
      title: "导出订单",
      project: { id: "p1", name: "订单中心", rootPath: "/r", state: "active", remoteProjectId: "rp1" },
      requirement: { remoteRequirementId: "r1", number: 12, title: "导出" },
      ...overrides,
    } as DeskItemDto["session"],
    treeRunning: false,
    treeRunningSince: null,
    needs: [],
    mark: { mark: null, noteFirstLine: note, noteHasMore: false },
    state: "active",
    stateSource: "system",
  };
}

const alert = (sessionId: string, kind: Alert["kind"], key = `finish:${sessionId}:${kind}`, sourceSessionId = sessionId): Alert => ({
  type: "desk.alert",
  sessionId,
  sourceSessionId,
  kind,
  key,
  at: 1,
});

let visibility: DocumentVisibilityState = "visible";
let focused = true;
const opened: string[] = [];
let deskOpened = 0;

function context(locale: "zh-CN" | "en" = "zh-CN", items: DeskItemDto[] = [item("s1"), item("s2"), item("s3"), item("s4"), item("s5")]) {
  return {
    text: messagesFor(locale).desk,
    item: (id: string) => items.find((candidate) => candidate.session.id === id),
    openSession: (id: string) => opened.push(id),
    openDesk: () => {
      deskOpened += 1;
    },
  };
}

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static created: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions = {},
  ) {
    FakeNotification.created.push(this);
  }
  close() {}
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  focused = true;
  streamMocks.holder = true;
  opened.length = 0;
  deskOpened = 0;
  FakeNotification.created = [];
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.stubGlobal("Notification", FakeNotification);
  window.localStorage.setItem("suduo.notify.system", "on");
  window.history.replaceState(null, "", "/desk");
  document.title = "SuDuo";
  resetNotifier();
  messageMocks.showMessage.mockClear();
  apiMocks.markSessionSeen.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  delete (window as { suDuoDesktop?: unknown }).suDuoDesktop;
});

describe("完成提醒", () => {
  it("正开着这个会话、窗口在前台：不提醒，记为看过", () => {
    window.history.replaceState(null, "", "/sessions/s1");
    handleAlert(alert("s1", "completed"), context());
    expect(messageMocks.showMessage).not.toHaveBeenCalled();
    expect(apiMocks.markSessionSeen).toHaveBeenCalledWith("s1");
  });

  it("正看着子会话、子会话等你确认：也算看着，不弹提示", () => {
    window.history.replaceState(null, "", "/sessions/child");
    handleAlert(alert("s1", "approval", "approval:9", "child"), context());
    expect(messageMocks.showMessage).not.toHaveBeenCalled();
  });

  it("窗口在前台、在别处：应用内提示（完成 8 秒、失败不自动消失），点了打开那个会话；同一件事只提醒一次", () => {
    handleAlert(alert("s1", "completed"), context());
    handleAlert(alert("s1", "completed"), context());
    handleAlert(alert("s2", "failed"), context());
    expect(messageMocks.showMessage).toHaveBeenCalledTimes(2);
    const [text, type, options] = messageMocks.showMessage.mock.calls[0] as [string, string, { id: string; duration: number; action: { onClick(): void } }];
    expect(text).toBe("完成 · 导出订单\n订单中心 · REQ-12");
    expect(type).toBe("success");
    expect(options.id).toBe("desk:s1");
    expect(options.duration).toBe(8_000);
    expect((messageMocks.showMessage.mock.calls[1] as [string, string, { duration: number }])[2].duration).toBe(Infinity);
    options.action.onClick();
    expect(opened).toEqual(["s1"]);
  });

  it("应用内提示同时最多 3 条，再多合成「还有 n 个」", () => {
    for (const id of ["s1", "s2", "s3", "s4", "s5"]) handleAlert(alert(id, "failed"), context());
    const calls = messageMocks.showMessage.mock.calls as Array<[string, string, { id: string; action: { onClick(): void } }]>;
    expect(calls.map((call) => call[2].id)).toEqual(["desk:s1", "desk:s2", "desk:s3", "desk:more", "desk:more"]);
    expect(calls[4]![0]).toBe("还有 2 个会话有新结果");
    calls[4]![2].action.onClick();
    expect(deskOpened).toBe(1);
  });

  it("关了应用内提示就不弹", () => {
    window.localStorage.setItem("suduo.notify.inApp", "off");
    handleAlert(alert("s1", "completed"), context());
    expect(messageMocks.showMessage).not.toHaveBeenCalled();
  });

  it("窗口在后台：标题加前缀、发系统通知（备注优先）；点通知把桌面窗口带到前面并打开会话；回到页面去掉前缀", () => {
    const calls: string[] = [];
    (window as { suDuoDesktop?: unknown }).suDuoDesktop = { info: () => undefined, showWindow: () => calls.push("showWindow") };
    const restore = installTitleRestore();
    visibility = "hidden";
    focused = false;
    handleAlert(alert("s1", "approval"), context("zh-CN", [item("s1", {}, "先把导出接口改完")]));
    expect(document.title).toBe("● 等你确认 · SuDuo");
    expect(FakeNotification.created).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(FakeNotification.created).toHaveLength(1);
    const notification = FakeNotification.created[0]!;
    expect(notification.title).toBe("等你确认 · 导出订单");
    expect(notification.options.body).toBe("先把导出接口改完");
    expect(notification.options.tag).toBe("suduo-session-s1");
    notification.onclick?.();
    expect(calls).toEqual(["showWindow"]);
    expect(opened).toEqual(["s1"]);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.title).toBe("SuDuo");
    restore();
  });

  it("5 秒内的多条系统通知合成一条；不负责后台的标签页不发；系统通知没开不发", () => {
    visibility = "hidden";
    focused = false;
    handleAlert(alert("s1", "completed"), context());
    handleAlert(alert("s2", "completed"), context());
    vi.advanceTimersByTime(300);
    expect(FakeNotification.created.map((entry) => entry.title)).toEqual(["完成 · 导出订单", "2 个会话有新结果"]);
    FakeNotification.created[1]!.onclick?.();
    expect(deskOpened).toBe(1);

    streamMocks.holder = false;
    vi.advanceTimersByTime(10_000);
    handleAlert(alert("s3", "completed"), context());
    vi.advanceTimersByTime(300);
    expect(FakeNotification.created).toHaveLength(2);

    streamMocks.holder = true;
    window.localStorage.setItem("suduo.notify.system", "off");
    handleAlert(alert("s4", "completed"), context());
    vi.advanceTimersByTime(300);
    expect(FakeNotification.created).toHaveLength(2);
  });

  it("英文界面：标题前缀与提示按英文", () => {
    visibility = "hidden";
    focused = false;
    handleAlert(alert("s1", "approval"), context("en"));
    expect(document.title).toMatch(/^● .+ · SuDuo$/u);
    expect(document.title).toContain(messagesFor("en").desk.alert.label.approval);
  });

  it("辅助：当前路由的会话、提醒第二行", () => {
    expect(currentSessionId("/sessions/a%20b")).toBe("a b");
    expect(currentSessionId("/desk")).toBeNull();
    expect(alertDetail(undefined)).toBe("");
    expect(alertDetail(item("x", { requirement: null }))).toBe("订单中心");
  });
});
