import type { RequirementsRemoteClient } from "../../infrastructure/requirements-v2/remote-client.js";
import type { DeskHub } from "./desk-hub.js";

/** 看板算卡片状态时用到的远程需求信息（只需状态与最后更新时间，毫秒）。 */
export interface DeskRequirementStatus {
  status: string;
  updatedAt: number;
}

/** 看板同步读远程需求状态的依赖；实现类同步读缓存、后台刷新，测试里可传假实现。 */
export interface DeskRequirementStatusSource {
  get(remoteRequirementIds: string[]): Map<string, DeskRequirementStatus>;
}

export interface RequirementStatusCacheDependencies {
  remote: Pick<RequirementsRemoteClient, "getRequirement">;
  hub: Pick<DeskHub, "publish">;
  /** 查这条需求关联了哪些看板根会话（刷新有变化时发 changed 通知前端）。 */
  sessionsForRequirement(remoteRequirementId: string): readonly string[];
  ttlMs?: number;
  concurrency?: number;
  now?: () => number;
}

interface CacheEntry {
  value: DeskRequirementStatus | null;
  fetchedAt: number;
}

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_CONCURRENCY = 4;

/**
 * 看板所挂 SuDuo 需求的状态缓存（进行中看板状态手动管理 §10）：
 * - 同步读缓存、过期或未缓存的在后台调云端 `getRequirement` 刷新，不阻塞 GET /api/v1/desk；
 * - 缓存约 60 秒；离线、未登录、无权限或查失败当没有，不报错、不影响其余；
 * - 后台刷新发现可能影响状态的变化（涉及 completed 或其 updatedAt 变化）时，通过 DeskHub 现有的 changed 事件通知前端。
 */
export class RequirementStatusCache implements DeskRequirementStatusSource {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Set<string>();
  private readonly ttlMs: number;
  private readonly concurrency: number;
  private readonly now: () => number;
  private generation = 0;

  constructor(private readonly deps: RequirementStatusCacheDependencies) {
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    this.concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);
    this.now = deps.now ?? Date.now;
  }

  get(remoteRequirementIds: string[]): Map<string, DeskRequirementStatus> {
    const now = this.now();
    const result = new Map<string, DeskRequirementStatus>();
    const toRefresh: string[] = [];
    for (const id of new Set(remoteRequirementIds)) {
      if (id === "") continue;
      const entry = this.cache.get(id);
      if (entry !== undefined && entry.value !== null) {
        result.set(id, entry.value);
      }
      if ((entry === undefined || now - entry.fetchedAt >= this.ttlMs) && !this.inFlight.has(id)) {
        toRefresh.push(id);
      }
    }
    if (toRefresh.length > 0) {
      void this.refresh(toRefresh);
    }
    return result;
  }

  /** 退出登录或切换服务器时清空缓存；进行中的旧请求回来后不会再回写。 */
  clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.inFlight.clear();
  }

  private async refresh(ids: readonly string[]): Promise<void> {
    const gen = this.generation;
    const queue = [...ids];
    for (const id of queue) this.inFlight.add(id);
    const worker = async () => {
      while (queue.length > 0) {
        const id = queue.shift();
        if (id === undefined) return;
        const prev = this.cache.get(id)?.value ?? null;
        let next: DeskRequirementStatus | null = null;
        try {
          const dto = await this.deps.remote.getRequirement(id);
          const updatedAt = Date.parse(dto.updatedAt);
          if (Number.isFinite(updatedAt)) {
            next = { status: dto.status, updatedAt };
          }
        } catch {
          // 离线、没登录、无权限或云端报错都当没有，不影响其余。
          next = null;
        } finally {
          if (this.generation === gen) {
            this.inFlight.delete(id);
          }
        }
        if (this.generation !== gen) continue;
        this.cache.set(id, { value: next, fetchedAt: this.now() });
        const changed = prev?.status !== next?.status || prev?.updatedAt !== next?.updatedAt;
        if (changed && (prev?.status === "completed" || next?.status === "completed")) {
          for (const sessionId of this.deps.sessionsForRequirement(id)) {
            this.deps.hub.publish({ type: "changed", sessionId });
          }
        }
      }
    };
    const count = Math.min(this.concurrency, queue.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }
}
