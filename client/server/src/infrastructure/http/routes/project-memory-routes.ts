import type {
  ListProjectMemoryRevisionsResponse,
  MemoryImportPreviewResponse,
  MemoryImportResponse,
  ProjectMemoryResponse,
  ProjectMemorySettingsDto,
  SaveProjectMemoryResponse,
} from "@suduo/client-contracts";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../../../application/api-error.js";
import type { MemoryImportService } from "../../../application/memory/memory-import-service.js";
import type { ProjectMemoryService } from "../../../application/memory/project-memory-service.js";

export interface ProjectMemoryRouteDependencies {
  projectMemory: ProjectMemoryService;
  /** 从别的 Agent 自带的记忆导入（K2-3）；不传时不注册导入接口。 */
  memoryImport?: MemoryImportService;
  /** 已结束的需求编号（M5）：不传或出错时按空集合。 */
  endedRequirementKeys?(projectId: string): Promise<ReadonlySet<string>>;
}

type ProjectParams = { projectId: string };
type ItemParams = { projectId: string; id: string };

/**
 * 项目记忆的本机接口（ADR-0028；需求「项目记忆、知识库与工作方式」第十节）：项目设置「记忆」用。数据只在本机库里，
 * 按远程项目 id 分，不向云端核对成员身份。个人数据、以最后一次写为准：不比对版本、不因重名或状态拒绝（ADR-0004）——
 * 重名自动加序号并在回包里带回原名；删除是标记删除，可恢复，永久清除只对已删除的。
 */
export function registerProjectMemoryRoutes(server: FastifyInstance, dependencies: ProjectMemoryRouteDependencies): void {
  const memory = dependencies.projectMemory;
  if (dependencies.memoryImport !== undefined) registerImportRoutes(server, dependencies.memoryImport);

  server.get<{ Params: ProjectParams }>("/api/v1/project-memory/:projectId", async (request): Promise<ProjectMemoryResponse> => {
    const projectId = projectIdOf(request.params);
    const endedKeys = await (dependencies.endedRequirementKeys?.(projectId).catch(() => new Set<string>()) ?? Promise.resolve(new Set<string>()));
    return memory.overview(projectId, endedKeys);
  });

  server.put<{ Params: ProjectParams }>("/api/v1/project-memory/:projectId/settings", async (request): Promise<ProjectMemorySettingsDto> =>
    memory.saveSettings(projectIdOf(request.params), request.body),
  );

  server.post<{ Params: ProjectParams }>("/api/v1/project-memory/:projectId/items", async (request): Promise<SaveProjectMemoryResponse> =>
    memory.create(projectIdOf(request.params), request.body),
  );

  server.patch<{ Params: ItemParams }>("/api/v1/project-memory/:projectId/items/:id", async (request): Promise<SaveProjectMemoryResponse> =>
    memory.update(projectIdOf(request.params), request.params.id, request.body),
  );

  // 删除：缺省是标记删除（可恢复）；`?purge=1` 永久清除一条已删除的。
  server.delete<{ Params: ItemParams; Querystring: { purge?: string } }>("/api/v1/project-memory/:projectId/items/:id", async (request, reply) => {
    const projectId = projectIdOf(request.params);
    if (request.query.purge === "1" || request.query.purge === "true") memory.purge(projectId, request.params.id);
    else memory.remove(projectId, request.params.id);
    return reply.code(204).send();
  });

  server.post<{ Params: ItemParams }>("/api/v1/project-memory/:projectId/items/:id/restore", async (request): Promise<SaveProjectMemoryResponse> =>
    memory.restore(projectIdOf(request.params), request.params.id),
  );

  server.get<{ Params: ItemParams }>(
    "/api/v1/project-memory/:projectId/items/:id/revisions",
    async (request): Promise<ListProjectMemoryRevisionsResponse> => memory.revisions(projectIdOf(request.params), request.params.id),
  );
}

/**
 * 从 Claude Code 自带的项目记忆导入（K2-3，KI1–KI9）：预览只读来源；执行按人定的去向逐条导入，回每条的结果。
 * 来源位置由本机服务算，不接受请求里给路径；请求里的文件名只能是来源文件夹里的一个文件名。
 */
function registerImportRoutes(server: FastifyInstance, memoryImport: MemoryImportService): void {
  server.get<{ Params: ProjectParams }>("/api/v1/project-memory/:projectId/import/claude-code", async (request): Promise<MemoryImportPreviewResponse> =>
    memoryImport.preview(projectIdOf(request.params)),
  );
  server.post<{ Params: ProjectParams }>("/api/v1/project-memory/:projectId/import/claude-code", async (request): Promise<MemoryImportResponse> =>
    memoryImport.run(projectIdOf(request.params), request.body, request.locale),
  );
}

function projectIdOf(params: ProjectParams): string {
  const projectId = params.projectId;
  if (projectId.trim() === "" || projectId.trim() !== projectId || projectId.length > 200) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.memory.validation.projectInvalid);
  }
  return projectId;
}
