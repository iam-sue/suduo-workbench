// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DeskItemDto, ListDeskResponse } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 打开着的会话算看过（B4）；人手动标回「没看」不会被马上改回去，有新的一轮结束才再记。 */

const apiMocks = vi.hoisted(() => ({ markSessionSeen: vi.fn(async () => ({})) }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks }));

const { useSeenMarker } = await import("../src/features/desk/use-seen-marker.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function desk(unread: boolean, finishedAt: number): ListDeskResponse {
  return {
    items: [
      {
        session: { id: "s1", readState: { unread, finishedAt, outcome: "completed" } } as DeskItemDto["session"],
        treeRunning: false,
        treeRunningSince: null,
        needs: [],
        mark: { mark: null, noteFirstLine: null, noteHasMore: false },
        state: unread ? "unread" : "active",
        stateSource: "system",
      },
    ],
  };
}

function Probe() {
  useSeenMarker("s1");
  return null;
}

let root: Root | null = null;
let client: QueryClient;

beforeEach(() => {
  client = new QueryClient();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  apiMocks.markSessionSeen.mockClear();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
}

describe("看过标记", () => {
  it("打开时是没看：记为看过", async () => {
    client.setQueryData(["desk"], desk(true, 100));
    await mount();
    expect(apiMocks.markSessionSeen).toHaveBeenCalledWith("s1");
  });

  it("开着时手动标回没看（结束时刻没变）：不改回去；新的一轮结束：再记", async () => {
    client.setQueryData(["desk"], desk(false, 100));
    await mount();
    await act(async () => client.setQueryData(["desk"], desk(true, 100)));
    expect(apiMocks.markSessionSeen).not.toHaveBeenCalled();
    await act(async () => client.setQueryData(["desk"], desk(true, 200)));
    expect(apiMocks.markSessionSeen).toHaveBeenCalledTimes(1);
  });
});
