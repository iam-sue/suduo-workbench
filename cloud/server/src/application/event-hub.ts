import { randomUUID } from "node:crypto";
import type { ExternalItemChangedPart, RequirementsEventDto, RequirementsEventType } from "@suduo/cloud-contracts";

type EventListener = (event: RequirementsEventDto) => void;

export class RequirementsEventHub {
  private readonly listeners = new Set<EventListener>();

  publish(input: {
    type: RequirementsEventType;
    projectId: string;
    requirementId?: string;
    requirementVersion?: number;
    externalItemId?: string;
    what?: ExternalItemChangedPart;
    /** `project.members_changed` / `project.invitations_changed`：成员变动或站内邀请的当事人。 */
    userId?: string;
  }): RequirementsEventDto {
    const event: RequirementsEventDto = {
      id: randomUUID(),
      type: input.type,
      projectId: input.projectId,
      ...(input.requirementId === undefined
        ? {}
        : { requirementId: input.requirementId }),
      ...(input.requirementVersion === undefined
        ? {}
        : { requirementVersion: input.requirementVersion }),
      ...(input.externalItemId === undefined ? {} : { externalItemId: input.externalItemId }),
      ...(input.what === undefined ? {} : { what: input.what }),
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      occurredAt: new Date().toISOString(),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.listeners.delete(listener);
      }
    }
    return event;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
