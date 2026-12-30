// @vitest-environment jsdom
import { Virtualizer, elementScroll, observeElementOffset, observeElementRect } from "@tanstack/react-virtual";
import { describe, expect, it } from "vitest";
import { nextAtBottom } from "../src/features/sessions/stream/ConversationStream.js";
import { takeDeferredAdjustment } from "../src/features/sessions/stream/momentum-shift.js";

describe("iOS 滑动途中的位置补偿", () => {
  it("虚拟列表库仍把差额攒在这个私有字段里（升级库后这条失败，要重新核对 momentum-shift）", () => {
    const virtualizer = new Virtualizer<HTMLDivElement, Element>({
      count: 1,
      getScrollElement: () => null,
      estimateSize: () => 10,
      scrollToFn: elementScroll,
      observeElementRect,
      observeElementOffset,
    });
    expect((virtualizer as unknown as Record<string, unknown>)["_iosDeferredAdjustment"]).toBe(0);
  });

  it("取走差额后清零，不会补两次", () => {
    const holder = { _iosDeferredAdjustment: 120 };
    expect(takeDeferredAdjustment(holder)).toBe(120);
    expect(takeDeferredAdjustment(holder)).toBe(0);
  });
});

describe("要不要跟着底部走（nextAtBottom）", () => {
  const base = { following: true, distance: 40, moved: 0, touching: false };
  it("手指往上拖马上放开，抬手后不会自己又跟上", () => {
    expect(nextAtBottom({ ...base, moved: -4, touching: true })).toBe(false);
    expect(nextAtBottom({ ...base, following: false, moved: -4 })).toBe(false);
  });
  it("往下滚到附近、或已经到底，重新跟", () => {
    expect(nextAtBottom({ ...base, following: false, moved: 5 })).toBe(true);
    expect(nextAtBottom({ ...base, following: false, distance: 0, moved: -3, touching: true })).toBe(true);
  });
  it("没有手指拖动时，离底部不远照旧跟；离得远不跟", () => {
    expect(nextAtBottom({ ...base, moved: -10 })).toBe(true);
    expect(nextAtBottom({ ...base, distance: 200, moved: 5 })).toBe(false);
  });
});
