import type { PayloadChoice, PayloadChooseResult, PayloadStoreState } from "./payload-store.js";
import type { StartFailure } from "./server-process.js";

export type PayloadStartResult = { ok: true } | { ok: false; failure: StartFailure };

export interface StartChosenPayloadDeps {
  choose(): PayloadChooseResult;
  /** firstStart：这一份是第一次启动（可能要跑数据库迁移，调用方据此多等一会儿）。 */
  start(choice: PayloadChoice, options: { firstStart: boolean }): Promise<PayloadStartResult>;
  markStarted(build: string): void;
  markFailed(build: string): void;
  /** 把刚标成失败的构建放回「等下次启动换」（退回的那一份也没起来时）。 */
  restorePending(build: string): void;
  log(line: string): void;
}

export interface StartChosenPayloadOutcome {
  result: PayloadStartResult;
  used: PayloadChoice;
  rolledBack: { failed: PayloadChoice; failure: StartFailure } | null;
}

/**
 * 启动选中的业务包，并在「新业务包首次启动失败」时自动退回上一份（桌面应用热更新 技术设计 §5.3，R10）：
 * - 就绪且 firstStart → markStarted(build)。
 * - 没起来且 failure.kind === "stopped"（外壳主动停的，例如正在退出）→ 原样返回，不标失败。
 * - 没起来且 firstStart → markFailed(build)，再 choose() 一次启动退回的那份，带上 rolledBack 返回。
 *   退回的那份也没起来 → restorePending(build)：新的那份只有在「退回之后能用」时才算进起不来的名单，
 *   否则下次启动（失败页上的「重试」）先再试它。
 * - 没起来且不是 firstStart → 原样返回。
 */
export async function startChosenPayload(deps: StartChosenPayloadDeps): Promise<StartChosenPayloadOutcome> {
  const chosen = deps.choose();
  const result = await deps.start(chosen.current, { firstStart: chosen.firstStart });

  if (result.ok) {
    if (chosen.firstStart && chosen.current.meta !== null) {
      deps.markStarted(chosen.current.meta.build);
      deps.log(`payload-boot: marked build ${chosen.current.meta.build} as active`);
    }
    return { result, used: chosen.current, rolledBack: null };
  }

  if (result.failure.kind === "stopped") {
    return { result, used: chosen.current, rolledBack: null };
  }

  if (chosen.firstStart && chosen.current.meta !== null) {
    const failedBuild = chosen.current.meta.build;
    deps.log(`payload-boot: first start of build ${failedBuild} failed (${result.failure.kind}); rolling back`);
    deps.markFailed(failedBuild);
    const fallback = deps.choose();
    const fallbackResult = await deps.start(fallback.current, { firstStart: fallback.firstStart });
    if (!fallbackResult.ok) {
      deps.log(`payload-boot: the fallback did not start either (${fallbackResult.failure.kind}); build ${failedBuild} stays pending`);
      deps.restorePending(failedBuild);
    }
    return {
      result: fallbackResult,
      used: fallback.current,
      rolledBack: { failed: chosen.current, failure: result.failure },
    };
  }

  return { result, used: chosen.current, rolledBack: null };
}

/**
 * 是否应提供「改用安装包自带的版本」入口（R11）：
 * 正在用已下载的业务包，或 state.json 里记着 active / pending（例如新构建与退回的自带版本都没起来，
 * 此时 payloadInUse 是自带版本，但 pending 里仍留着新构建）。
 */
export function canUseBuiltInPayload(
  payloadInUse: Pick<PayloadChoice, "source"> | null,
  state: Pick<PayloadStoreState, "active" | "pending"> | null,
): boolean {
  if (state === null) return false;
  return payloadInUse?.source === "downloaded" || state.active !== null || state.pending !== null;
}
