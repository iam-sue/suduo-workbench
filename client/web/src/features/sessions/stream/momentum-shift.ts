import { elementScroll, observeElementOffset, type Virtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";

/**
 * iOS 滑动途中的位置补偿。
 *
 * 虚拟列表里没显示过的条目按估算高度排，滚到附近量出真实高度后，要把滚动位置补上差额，正在看的内容才不会动。
 * iOS 滑动途中（手指按着、惯性还没停）一写 scrollTop 惯性就断，所以虚拟列表库把差额攒到停下才补——
 * 但行的位置当场就变了，滑动途中画面会直接跳走，停下时再跳一次。
 *
 * 这里把库攒着的差额接过来，当场改成「整个列表往回挪」：行画在 start - shift 处，画面不动、惯性也不断；
 * 停下后再把 shift 一次换算成 scrollTop（两者在同一帧里抵消，看不出来）。
 * 对库来说滚动位置始终是 scrollTop + shift，算可见范围不受影响。
 */
type StreamVirtualizer = Virtualizer<HTMLDivElement, Element>;

/** 滚动停下多久才换算回 scrollTop：比库判定「还在滚」的 150 ms 略长。 */
const SETTLE_MS = 200;

/** 取走库攒着的差额并清零。这是库的私有字段，升级库时由 momentum-shift 的测试盯着它还在不在。 */
export function takeDeferredAdjustment(instance: object): number {
  const holder = instance as { _iosDeferredAdjustment?: number };
  const deferred = holder._iosDeferredAdjustment ?? 0;
  if (deferred !== 0) holder._iosDeferredAdjustment = 0;
  return deferred;
}

export function useMomentumShift(scrollRef: RefObject<HTMLDivElement | null>) {
  const shift = useRef(0);
  const touching = useRef(false);
  const lastScrollAt = useRef(0);
  const timer = useRef(0);
  /** 正在 ref 回调里量行高：那时 React 正在提交，不能 flushSync（更新本来就会同步刷出）。 */
  const measuring = useRef(false);
  const [, rerender] = useReducer((count: number) => count + 1, 0);

  /** 把挪开的量换算回滚动位置。跳到别处之前也要先调用它。 */
  const commit = useCallback(() => {
    window.clearTimeout(timer.current);
    const element = scrollRef.current;
    const amount = shift.current;
    if (amount === 0 || element === null) return;
    shift.current = 0;
    // 先让列表回到原高度再写位置，否则会被还没长高的滚动范围夹住。
    flushSync(rerender);
    element.scrollTop += amount;
  }, [scrollRef]);

  const arm = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const element = scrollRef.current;
      // 手指还按着：抬手时会再排一次。
      if (element === null || shift.current === 0 || touching.current) return;
      // 正在边缘回弹：等弹回来。
      const max = element.scrollHeight - element.clientHeight;
      if (element.scrollTop < 0 || element.scrollTop > max + 1) arm();
      else commit();
    }, SETTLE_MS);
  }, [commit, scrollRef]);

  const absorb = useCallback(
    (instance: StreamVirtualizer): boolean => {
      const deferred = takeDeferredAdjustment(instance);
      const element = scrollRef.current;
      if (deferred === 0 || element === null) return false;
      shift.current += deferred;
      instance.scrollOffset = element.scrollTop + shift.current;
      arm();
      return true;
    },
    [arm, scrollRef],
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return undefined;
    const onScroll = () => {
      lastScrollAt.current = Date.now();
      if (shift.current !== 0) arm();
    };
    const onTouchStart = (event: TouchEvent) => {
      touching.current = true;
      // 抬手事件只发给按下时的那个节点；那一行滚出渲染范围被卸掉后就不再冒泡到这里，所以直接挂在它身上。
      const target = event.target;
      if (target === null) return;
      const release = (end: Event) => {
        if (((end as TouchEvent).touches?.length ?? 0) > 0) return;
        target.removeEventListener("touchend", release);
        target.removeEventListener("touchcancel", release);
        touching.current = false;
        if (shift.current !== 0) arm();
      };
      target.addEventListener("touchend", release);
      target.addEventListener("touchcancel", release);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    return () => {
      window.clearTimeout(timer.current);
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("touchstart", onTouchStart);
    };
  }, [arm, scrollRef]);

  /** 交给 useVirtualizer 的选项。 */
  const options = useMemo(
    () => ({
      observeElementOffset: (instance: StreamVirtualizer, report: (offset: number, isScrolling: boolean) => void) =>
        observeElementOffset(instance, (offset, isScrolling) => report(offset + shift.current, isScrolling)),
      scrollToFn: (offset: number, scroll: Parameters<typeof elementScroll>[1], instance: StreamVirtualizer) =>
        elementScroll(offset - shift.current, scroll, instance),
      onChange: (instance: StreamVirtualizer) => {
        if (!absorb(instance)) return;
        // 行变高与列表往回挪要落在同一帧。
        if (measuring.current) rerender();
        else flushSync(rerender);
      },
    }),
    [absorb],
  );

  /** 列表上方的内容高度变了 delta：滑动途中同样先挪列表，停着就直接补滚动位置。 */
  const compensate = useCallback(
    (delta: number) => {
      const element = scrollRef.current;
      if (delta === 0 || element === null) return;
      if (touching.current || Date.now() - lastScrollAt.current < SETTLE_MS) {
        shift.current += delta;
        arm();
        rerender();
      } else {
        element.scrollTop += delta;
      }
    },
    [arm, scrollRef],
  );

  return { shift, touching, measuring, options, absorb, commit, compensate, rerender };
}

/** 前面补进条目时，差额是库在它自己的布局副作用里攒下的：紧跟在 useVirtualizer 之后调用，画出来之前接过来。 */
export function useAbsorbAfterCommit(instance: StreamVirtualizer, momentum: ReturnType<typeof useMomentumShift>): void {
  useLayoutEffect(() => {
    if (momentum.absorb(instance)) momentum.rerender();
  });
}
