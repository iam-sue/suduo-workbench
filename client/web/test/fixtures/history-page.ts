import type { EventEnvelope, JsonValue, SessionEventsHistoryPage } from "@suduo/client-contracts";

/** 历史接口（`api.sessionEventsHistory`）的一页：测试里把要「已经在账本里」的事件放进来。 */
export function historyPage(events: EventEnvelope<string, JsonValue>[] = []): SessionEventsHistoryPage {
  return { events, through: events.at(-1)?.seq ?? 0, more: false };
}
