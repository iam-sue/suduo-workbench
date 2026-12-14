import { useSyncExternalStore } from "react";
import type { ProjectSettingsTabId } from "./ProjectSettingsDialog.js";

/**
 * 外壳发给页面的一次性动作（例：侧栏「新建项目」→ 需求页打开项目对话框）。
 * 页面处理后调用 clearProjectAction()；动作不进 URL，刷新即消失。
 */
export type ProjectAction = "create" | "manage" | "join-link";

let pendingProjectAction: ProjectAction | null = null;
/** 「manage」打开项目设置时停在哪个页签（Lark 页的入口停在「外部看板」）；不给为「常规」。 */
let pendingSettingsTab: ProjectSettingsTabId | undefined;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function requestProjectAction(action: ProjectAction, options: { tab?: ProjectSettingsTabId } = {}): void {
  pendingProjectAction = action;
  pendingSettingsTab = options.tab;
  emit();
}

/** 待处理的「manage」要停的页签（外壳打开对话框时读）。 */
export function pendingProjectSettingsTab(): ProjectSettingsTabId | undefined {
  return pendingSettingsTab;
}

export function clearProjectAction(): void {
  if (pendingProjectAction === null) return;
  pendingProjectAction = null;
  pendingSettingsTab = undefined;
  emit();
}

export function usePendingProjectAction(): ProjectAction | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => pendingProjectAction,
    () => pendingProjectAction,
  );
}

/** 侧栏展开 / 收起与命令面板开关：跨组件共享的轻量 UI 状态。 */
let commandPaletteOpen = false;
const paletteListeners = new Set<() => void>();

export function setCommandPaletteOpen(open: boolean): void {
  if (commandPaletteOpen === open) return;
  commandPaletteOpen = open;
  for (const listener of paletteListeners) listener();
}

export function useCommandPaletteOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      paletteListeners.add(listener);
      return () => paletteListeners.delete(listener);
    },
    () => commandPaletteOpen,
    () => commandPaletteOpen,
  );
}

/** 「?」快捷键一览的开关。 */
let shortcutsOpen = false;
const shortcutsListeners = new Set<() => void>();

export function setShortcutsOpen(open: boolean): void {
  if (shortcutsOpen === open) return;
  shortcutsOpen = open;
  for (const listener of shortcutsListeners) listener();
}

export function useShortcutsOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      shortcutsListeners.add(listener);
      return () => shortcutsListeners.delete(listener);
    },
    () => shortcutsOpen,
    () => false,
  );
}

/** 会话页列表栏的收起 / 展开触发器：由会话页注册，命令面板调用。 */
let sessionListToggleHandler: (() => void) | null = null;
const sessionListToggleListeners = new Set<() => void>();

export function registerSessionListToggle(handler: () => void): () => void {
  sessionListToggleHandler = handler;
  for (const listener of sessionListToggleListeners) listener();
  return () => {
    if (sessionListToggleHandler === handler) {
      sessionListToggleHandler = null;
      for (const listener of sessionListToggleListeners) listener();
    }
  };
}

export function triggerSessionListToggle(): void {
  sessionListToggleHandler?.();
}

export function useCanToggleSessionList(): boolean {
  return useSyncExternalStore(
    (listener) => {
      sessionListToggleListeners.add(listener);
      return () => sessionListToggleListeners.delete(listener);
    },
    () => sessionListToggleHandler !== null,
    () => false,
  );
}
