import type { MyInvitationDto } from "@suduo/cloud-contracts";
import { MailIcon } from "lucide-react";
import { useState } from "react";
import { BottomSheet, BottomSheetContent, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { InvitationList } from "./InvitationList.js";

/**
 * 侧栏与手机抽屉的项目邀请入口（项目切换器附近，需求 4.1、技术设计 6.2）：
 * 数据由外层通过 `items` 传入；有待接受邀请时才由调用方渲染。
 * 桌面用 Popover 弹出，手机抽屉用 BottomSheet 弹出。
 */
export function InvitationsInboxEntry({
  items,
  collapsed,
  mobileDrawer = false,
  onNavigate,
  itemClass,
}: {
  items: readonly MyInvitationDto[];
  collapsed: boolean;
  mobileDrawer?: boolean;
  onNavigate?(): void;
  itemClass: string;
}) {
  const t = useT();
  const text = t.projectInvitations.inbox;
  const [open, setOpen] = useState(false);
  const count = items.length;
  if (count === 0) return null;

  const ariaLabel = text.buttonAria(count);
  const triggerButton = (
    <button
      type="button"
      aria-label={ariaLabel}
      className={cn(itemClass, "relative mt-1")}
      data-testid="invitations-trigger"
      onClick={mobileDrawer ? () => setOpen(true) : undefined}
    >
      <MailIcon />
      {collapsed ? null : <span className="flex-1 truncate text-left">{text.label}</span>}
      {collapsed ? (
        <span className="absolute top-1 right-1 size-2 rounded-full bg-primary" aria-hidden="true" />
      ) : (
        <span
          className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground"
          aria-hidden="true"
          data-testid="invitations-count"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );

  if (mobileDrawer) {
    return (
      <>
        {triggerButton}
        <BottomSheet open={open} onOpenChange={setOpen}>
          <BottomSheetContent showCloseButton data-testid="invitations-popover">
            <BottomSheetTitle>{text.title}</BottomSheetTitle>
            <div className="pt-2">
              <InvitationList
                items={items}
                onAfterAccept={() => {
                  setOpen(false);
                  onNavigate?.();
                }}
              />
            </div>
          </BottomSheetContent>
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {collapsed ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="right">{ariaLabel}</TooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      )}
      <PopoverContent side="right" align="start" className="w-[340px] p-3" data-testid="invitations-popover">
        <div className="mb-2 flex items-center justify-between border-b border-border pb-2">
          <h3 className="m-0 text-small font-semibold text-foreground">{text.title}</h3>
        </div>
        <InvitationList items={items} compact onAfterAccept={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
