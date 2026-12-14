import {
  SESSION_LIST_ORDER_LIMITS,
  SESSION_MARK_VALUES,
  SESSION_NOTE_MAX_LENGTH,
  SESSION_PIN_KINDS,
  type ListAllSessionsQuery,
  type ListSessionListOrderResponse,
  type ListSessionMarksResponse,
  type ListSessionPinsResponse,
  type SessionListOrderDto,
  type SessionMarkKind,
  type SessionPinKind,
  type UpdateSessionMarkRequest,
  type UpdateSessionMarkResponse,
} from "@suduo/client-contracts";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { DeskHub } from "../../../application/desk/desk-hub.js";
import type { SessionListService } from "../../../application/session-list-service.js";
import type { SessionListOrderRepository } from "../../db/repositories/session-list-order-repository.js";
import type { SessionMarkRepository } from "../../db/repositories/session-mark-repository.js";
import type { SessionPinRepository } from "../../db/repositories/session-pin-repository.js";
import type { SessionReadRepository } from "../../db/repositories/session-read-repository.js";

export interface SessionListRouteDependencies {
  sessionList: SessionListService;
  /** 会话列表的置顶（迁移 030）；旧的测试装配不传时不注册置顶接口。 */
  pins?: Pick<SessionPinRepository, "list" | "pin" | "unpin">;
  /** 会话列表的拖动排序（迁移 031）；旧的测试装配不传时不注册排序接口。 */
  order?: Pick<SessionListOrderRepository, "list" | "replace" | "clear">;
  /** 会话列表的标记与备注（迁移 032）；旧的测试装配不传时不注册标记接口。 */
  marks?: Pick<SessionMarkRepository, "list" | "update">;
  /** 改会话标记后通知看板流刷新（评审修复 C）；旧的测试装配不传时不通知。 */
  desk?: {
    hub: Pick<DeskHub, "publish">;
    reads: Pick<SessionReadRepository, "deskRootOf">;
  };
}

/** 一处最多 5000 项、每项 300 字：请求体可能超过 Fastify 默认的 1 MiB，单独放宽到 4 MiB。 */
const ORDER_BODY_LIMIT = 4 * 1024 * 1024;

/** 跨项目会话列表（P3b）：与按项目的 /api/v1/projects/:projectId/sessions 并存，互不影响。 */
export function registerSessionListRoutes(
  server: FastifyInstance,
  dependencies: SessionListRouteDependencies,
): void {
  server.get("/api/v1/sessions", async (request) =>
    dependencies.sessionList.list(parseQuery(request.query), request.locale),
  );
  const order = dependencies.order;
  if (order !== undefined) registerOrderRoutes(server, order);
  const marks = dependencies.marks;
  if (marks !== undefined) registerMarkRoutes(server, marks, dependencies.desk);
  const pins = dependencies.pins;
  if (pins === undefined) return;
  // 置顶是个人偏好：以最后一次操作为准，不比对版本、不拒绝（ADR-0004）；不核对对象在不在，列表里对不上的置顶前端不显示。
  server.get("/api/v1/session-pins", async (): Promise<ListSessionPinsResponse> => ({ items: pins.list() }));
  server.put<{ Params: { kind: string; targetId: string } }>("/api/v1/session-pins/:kind/:targetId", async (request) => {
    const { kind, targetId } = parsePinParams(request.params);
    return pins.pin(kind, targetId);
  });
  server.delete<{ Params: { kind: string; targetId: string } }>("/api/v1/session-pins/:kind/:targetId", async (request, reply) => {
    const { kind, targetId } = parsePinParams(request.params);
    pins.unpin(kind, targetId);
    return reply.code(204).send();
  });
}

/**
 * 会话列表的拖动排序（会话列表拖动排序 R9）：按项目记每一处的顺序。个人偏好：整处重写、以最后一次写为准，
 * 不比对版本、不加锁（ADR-0004：最坏是顺序被另一个窗口覆盖，人再拖一次就回来）；不核对项在不在，对不上的前端显示时忽略。
 */
function registerOrderRoutes(server: FastifyInstance, order: Pick<SessionListOrderRepository, "list" | "replace" | "clear">): void {
  server.get("/api/v1/session-list-order", async (request): Promise<ListSessionListOrderResponse> => {
    const query = queryObject(request.query);
    return { items: order.list(parseOrderProjectId(query["projectId"])) };
  });
  server.put("/api/v1/session-list-order", { bodyLimit: ORDER_BODY_LIMIT }, async (request): Promise<SessionListOrderDto> => {
    const body = request.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
    }
    const fields = body as Record<string, unknown>;
    const projectId = parseOrderProjectId(fields["projectId"]);
    const container = parseOrderContainer(fields["container"]);
    return order.replace(projectId, container.value, parseOrderItems(fields["items"], container.kind));
  });
  server.delete("/api/v1/session-list-order", async (request, reply) => {
    const query = queryObject(request.query);
    const projectId = parseOrderProjectId(query["projectId"]);
    const container = query["container"];
    order.clear(projectId, container === undefined ? undefined : parseOrderContainer(container).value);
    return reply.code(204).send();
  });
}

/**
 * 会话列表的标记与备注（会话列表标记与备注卡片）：个人偏好，以最后一次保存为准，不比对版本、不拒绝（ADR-0004，R11）；
 * 备注被别处改过时照样保存，返回被盖掉的那一版。不核对对象在不在，对不上的前端不显示。
 */
function registerMarkRoutes(
  server: FastifyInstance,
  marks: Pick<SessionMarkRepository, "list" | "update">,
  desk?: { hub: Pick<DeskHub, "publish">; reads: Pick<SessionReadRepository, "deskRootOf"> },
): void {
  server.get("/api/v1/session-marks", async (): Promise<ListSessionMarksResponse> => ({ items: marks.list() }));
  server.put<{ Params: { kind: string; targetId: string } }>(
    "/api/v1/session-marks/:kind/:targetId",
    async (request): Promise<UpdateSessionMarkResponse> => {
      const kind = SESSION_PIN_KINDS.find((entry): entry is SessionMarkKind => entry === request.params.kind);
      if (kind === undefined) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.markKindInvalid);
      const targetId = request.params.targetId;
      if (targetId.trim() === "" || targetId.trim() !== targetId) {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.markTargetInvalid);
      }
      const response = marks.update(kind, targetId, parseMarkChange(request.body));
      if (kind === "session" && desk !== undefined) {
        desk.hub.publish({ type: "changed", sessionId: desk.reads.deskRootOf(targetId) });
      }
      return response;
    },
  );
}

/** 标记改动的请求体：mark / note / noteBasis 都可不传（不改）。 */
function parseMarkChange(body: unknown): UpdateSessionMarkRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.http.bodyMustBeObject);
  }
  const fields = body as Record<string, unknown>;
  const change: UpdateSessionMarkRequest = {};
  const mark = fields["mark"];
  if (mark !== undefined) {
    const value = mark === null ? null : SESSION_MARK_VALUES.find((entry) => entry === mark);
    if (value === undefined) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.markValueInvalid);
    change.mark = value;
  }
  const note = fields["note"];
  if (note !== undefined) {
    if (note !== null && (typeof note !== "string" || note.length > SESSION_NOTE_MAX_LENGTH)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.noteInvalid(SESSION_NOTE_MAX_LENGTH));
    }
    change.note = note;
  }
  const basis = fields["noteBasis"];
  if (basis !== undefined) {
    if (basis !== null && (typeof basis !== "number" || !Number.isSafeInteger(basis) || basis < 0)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.noteBasisInvalid);
    }
    change.noteBasis = basis;
  }
  return change;
}

type OrderContainerKind = "pinned" | "groups" | "group";

function parseOrderProjectId(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > SESSION_LIST_ORDER_LIMITS.projectIdLength || value.trim() !== value) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.orderProjectIdInvalid);
  }
  return value;
}

/** 处：pinned（置顶区）/ groups（组这一层）/ group:<组键>（组里的会话）。 */
function parseOrderContainer(value: unknown): { value: string; kind: OrderContainerKind } {
  if (typeof value === "string" && value.length <= SESSION_LIST_ORDER_LIMITS.keyLength) {
    if (value === "pinned" || value === "groups") return { value, kind: value };
    if (value.startsWith("group:") && isGroupKey(value.slice("group:".length))) return { value, kind: "group" };
  }
  throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.orderContainerInvalid);
}

/** 项：置顶区 session:/requirement:/external_item:<id>；组这一层是组键；组里是 session:<id>。不重复。 */
function parseOrderItems(value: unknown, kind: OrderContainerKind): string[] {
  const valid = (key: unknown): key is string =>
    typeof key === "string" &&
    key.length <= SESSION_LIST_ORDER_LIMITS.keyLength &&
    (kind === "pinned"
      ? hasId(key, "session:") || hasId(key, "requirement:") || hasId(key, "external_item:")
      : kind === "groups"
        ? isGroupKey(key)
        : hasId(key, "session:"));
  if (!Array.isArray(value) || value.length > SESSION_LIST_ORDER_LIMITS.items || !value.every(valid) || new Set(value).size !== value.length) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.orderItemsInvalid);
  }
  return value;
}

/** 组键：general / requirement:<id> / external_item:<id>。 */
function isGroupKey(key: string): boolean {
  return key === "general" || hasId(key, "requirement:") || hasId(key, "external_item:");
}

/** `<prefix><id>`：id 不为空、前后没有空白。 */
function hasId(key: string, prefix: string): boolean {
  if (!key.startsWith(prefix)) return false;
  const id = key.slice(prefix.length);
  return id !== "" && id.trim() === id;
}

function parsePinParams(params: { kind: string; targetId: string }): { kind: SessionPinKind; targetId: string } {
  const kind = SESSION_PIN_KINDS.find((entry) => entry === params.kind);
  if (kind === undefined) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.pinKindInvalid);
  }
  // 长度由 Fastify 的路径参数上限兜住（超出回 414）。
  const targetId = params.targetId.trim();
  if (targetId === "" || targetId !== params.targetId) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.pinTargetInvalid);
  }
  return { kind, targetId };
}

function parseQuery(value: unknown): ListAllSessionsQuery {
  const query = queryObject(value);
  const state = query["state"];
  if (state !== undefined && state !== "active" && state !== "archived" && state !== "all") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.listStateInvalid);
  }
  const kind = query["kind"];
  if (kind !== undefined && kind !== "normal" && kind !== "room_task") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.listKindInvalid);
  }
  const remoteProjectId = query["remoteProjectId"];
  if (remoteProjectId === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.remoteProjectIdEmpty);
  }
  const limitText = query["limit"];
  let limit: number | undefined;
  if (limitText !== undefined) {
    limit = Number(limitText);
    if (!Number.isSafeInteger(limit) || String(limit) !== limitText) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.limitNotInteger);
    }
  }
  return {
    ...(state === undefined ? {} : { state }),
    ...(kind === undefined ? {} : { kind }),
    ...(remoteProjectId === undefined ? {} : { remoteProjectId }),
    ...(query["cursor"] === undefined ? {} : { cursor: query["cursor"] }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function queryObject(value: unknown): Record<string, string | undefined> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string | undefined> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      result[key] = item;
    }
  }
  return result;
}
