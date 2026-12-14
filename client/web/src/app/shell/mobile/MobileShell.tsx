import { Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { PageFailure } from "../../../feedback/components/index.js";
import { useVisualViewport } from "../../../ui/use-visual-viewport.js";
import { ConnectionBanner } from "../ConnectionBanner.js";
import { UpdateBanner } from "../UpdateBanner.js";
import { MobileTopBar } from "./MobileTopBar.js";
import { NavDrawer } from "./NavDrawer.js";
import { PageChromeProvider } from "./page-chrome.js";

/**
 * 手机端应用外壳（手机端适配技术设计 §2.2）：
 * 顶栏 + 左侧滑出抽屉，不渲染侧栏图标栏；断线横幅与更新提示照常放在顶栏下方。
 */
export function MobileShell({
  pageFailure,
  attentionCount,
  onAttentionClick,
  invitationsCount,
}: {
  pageFailure: ComponentProps<typeof PageFailure> | null;
  attentionCount?: number;
  onAttentionClick?: () => void;
  invitationsCount?: number;
}) {
  useVisualViewport();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  // 路由切换时自动收起抽屉。
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  const scrollToTop = () => {
    const main = mainRef.current;
    if (main === null) return;
    if (main.scrollTop > 0) {
      main.scrollTo?.({ top: 0, behavior: "smooth" });
      return;
    }
    // 多数页面把滚动容器放在内部子元素上，找到第一个滚动容器滚回顶部；
    // 盖着全屏覆层（话题、运行详情）时底层设了 inert，跳过它，滚前景那一层。
    const scrollable = Array.from(main.querySelectorAll<HTMLElement>('[class*="overflow-y-auto"]')).find(
      (element) => element.closest("[inert]") === null,
    );
    scrollable?.scrollTo?.({ top: 0, behavior: "smooth" });
  };

  return (
    <PageChromeProvider>
      <div
        className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground"
        data-testid="mobile-shell"
      >
        <MobileTopBar
          onOpenDrawer={() => setDrawerOpen(true)}
          onScrollToTop={scrollToTop}
          {...(attentionCount === undefined ? {} : { attentionCount })}
          {...(onAttentionClick === undefined ? {} : { onAttentionClick })}
          {...(invitationsCount === undefined ? {} : { invitationsCount })}
        />
        <ConnectionBanner />
        <UpdateBanner />
        <main
          ref={mainRef}
          id="main-content"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
        >
          {pageFailure === null ? (
            <Outlet />
          ) : (
            <div className="flex flex-1 items-center justify-center">
              <PageFailure {...pageFailure} />
            </div>
          )}
        </main>
        <NavDrawer open={drawerOpen} onOpenChange={setDrawerOpen} />
      </div>
    </PageChromeProvider>
  );
}
