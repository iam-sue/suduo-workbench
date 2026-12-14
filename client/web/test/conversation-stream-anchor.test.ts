// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "../src/event-projection/timeline.js";
import { findReadingAnchor } from "../src/features/sessions/stream/ConversationStream.js";

/**
 * 往上翻着看时，补进更早的记录会让列表从整段渲染切到虚拟列表；切换那一刻靠「正在看的那一条」留在原位。
 * jsdom 不排版，这里给元素桩上位置，只测怎么选这一条、记下哪些尺寸；真实滚动效果在浏览器走查里量。
 */
function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function build(input: { view: [top: number, height: number]; scrollTop: number; listTop: number; rows: Array<[top: number, height: number]> }) {
  const scroll = document.createElement("div");
  scroll.getBoundingClientRect = () => rect(input.view[0], input.view[1]);
  Object.defineProperty(scroll, "scrollTop", { value: input.scrollTop, writable: true });
  const list = document.createElement("div");
  list.getBoundingClientRect = () => rect(input.listTop, 0);
  const timeline: TimelineEntry[] = [];
  input.rows.forEach(([top, height], index) => {
    const row = document.createElement("div");
    row.getBoundingClientRect = () => rect(top, height);
    list.append(row);
    timeline.push({ id: "e" + String(index), kind: "user" } as unknown as TimelineEntry);
  });
  scroll.append(list);
  return { scroll, list, timeline };
}

describe("整段渲染时找正在看的那一条（findReadingAnchor）", () => {
  it("取压着视口顶边的那一条，偏移是它的顶边到视口顶边的距离（负数）；各条目的高度都记下", () => {
    // 视口 100–700；三条：-300–0（已经翻过去）、0–400（压着顶边）、424–624（完整在视口里）。
    const { scroll, list, timeline } = build({
      view: [100, 600],
      scrollTop: 900,
      listTop: -742,
      rows: [[-300, 300], [0, 400], [424, 200]],
    });
    const anchor = findReadingAnchor(scroll, list, timeline);
    expect(anchor?.id).toBe("e1");
    expect(anchor?.offset).toBe(-100);
    // 列表容器在滚动内容里的起点 = 它离视口顶边的距离 + 已经滚过的距离。
    expect(anchor?.listTop).toBe(-742 - 100 + 900);
    expect([...(anchor?.heights ?? [])]).toEqual([["e0", 300], ["e1", 400], ["e2", 200]]);
  });

  it("没有条目压着顶边时，取视口里第一条露头的", () => {
    const { scroll, list, timeline } = build({
      view: [100, 600],
      scrollTop: 0,
      listTop: 130,
      rows: [[130, 200], [354, 200]],
    });
    const anchor = findReadingAnchor(scroll, list, timeline);
    expect(anchor?.id).toBe("e0");
    expect(anchor?.offset).toBe(30);
  });

  it("刚好贴着视口顶边结束的条目不算正在看的", () => {
    const { scroll, list, timeline } = build({
      view: [100, 600],
      scrollTop: 300,
      listTop: -200,
      rows: [[-200, 300], [124, 300]],
    });
    expect(findReadingAnchor(scroll, list, timeline)?.id).toBe("e1");
  });

  it("视口里一条都没有（内容全在上面或下面）、或者列表还没渲染：没有锚点", () => {
    const above = build({ view: [100, 600], scrollTop: 0, listTop: -900, rows: [[-900, 300], [-576, 300]] });
    expect(findReadingAnchor(above.scroll, above.list, above.timeline)).toBeNull();
    const below = build({ view: [100, 600], scrollTop: 0, listTop: 800, rows: [[800, 300]] });
    expect(findReadingAnchor(below.scroll, below.list, below.timeline)).toBeNull();
    expect(findReadingAnchor(above.scroll, null, above.timeline)).toBeNull();
  });
});
