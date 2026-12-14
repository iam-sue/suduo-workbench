import type { RemoteAccessAction } from "@suduo/client-contracts";

/**
 * 桌面外壳自己的文字（菜单、托盘、提示框、启动页与失败页）。中文为样板，英文须同形（test/i18n.test.ts）。
 * 界面里的文字仍在前端字典里；这里只放网页之外、由外壳画出来的部分。
 */
export const zhCN = {
  startup: {
    title: "SuDuo",
    starting: "正在启动本机服务…",
    readingEnvironment: "正在读取终端环境…",
    stopping: "正在停止本机服务…",
    updating: "正在更新…",
    failedTitle: "SuDuo 没能启动",
    logHint: (path: string) => `日志：${path}`,
    retry: "重试",
    openLogs: "打开日志目录",
    runDoctor: "运行自检",
    doctorRunning: "正在自检…",
    checkUpdate: "检查更新",
    useBuiltIn: "改用安装包自带的版本",
    rollbackFailedNote: "新版本没能启动，退回上一个版本也没成功（数据库可能已经升级成新版本的格式）。点「重试」会再试一次新版本；也可以检查更新，看有没有修复的版本。",
    reasons: {
      portsBusy: (first: number, last: number) =>
        `端口 ${String(first)}–${String(last)} 都被其他程序占用，本机服务没有可用的端口。关掉占用这些端口的程序后重试。`,
      exited: (detail: string) => `本机服务启动后退出了（${detail}）。`,
      timeout: (seconds: number) => `本机服务在 ${String(seconds)} 秒内没有就绪。`,
      spawnFailed: (message: string) => `没能启动本机服务：${message}`,
      crashedRepeatedly: "本机服务多次意外退出，已停止自动重启。",
      orphanNotStopped: (port: number) => `端口 ${String(port)} 上还有上次留下的 SuDuo 本机服务，没能停掉它。`,
    },
    exitCode: (code: number) => `退出码 ${String(code)}`,
    exitSignal: (signal: string) => `信号 ${signal}`,
    orphan: {
      title: "上次的 SuDuo 还在后台运行",
      message: (count: number) =>
        `上次 SuDuo 没有正常退出，它的本机服务还在后台运行，其中有 ${String(count)} 个会话正在进行。停掉它会中断这些会话。`,
      waiting: (count: number) => `正在等这 ${String(count)} 个会话结束，结束后自动启动。也可以现在就停掉它。`,
      stop: "停掉并重新启动",
      wait: "等会话结束再启动",
    },
  },
  tray: {
    tooltip: "SuDuo",
    tooltipFailed: "SuDuo 没能启动，打开窗口查看原因",
    open: "打开 SuDuo",
    openInBrowser: "在浏览器中打开",
    openLogs: "打开日志目录",
    checkForUpdates: "检查更新…",
    useBuiltIn: "改用安装包自带的版本…",
    quit: "退出 SuDuo",
  },
  menu: {
    about: "关于 SuDuo",
    aboutVersion: (business: string, shell: string) => `${business}（安装包 ${shell}）`,
    services: "服务",
    hide: "隐藏 SuDuo",
    hideOthers: "隐藏其他",
    showAll: "全部显示",
    quit: "退出 SuDuo",
    edit: "编辑",
    undo: "撤销",
    redo: "重做",
    cut: "剪切",
    copy: "拷贝",
    paste: "粘贴",
    pasteAndMatchStyle: "粘贴并匹配样式",
    selectAll: "全选",
    view: "显示",
    reload: "重新载入",
    toggleDevTools: "开发者工具",
    resetZoom: "实际大小",
    zoomIn: "放大",
    zoomOut: "缩小",
    toggleFullScreen: "切换全屏",
    window: "窗口",
    minimize: "最小化",
    zoom: "缩放",
    close: "关闭窗口",
    front: "前置全部窗口",
    openInBrowser: "在浏览器中打开",
    help: "帮助",
    website: "SuDuo 官网",
    guide: "使用说明",
    reportIssue: "报告问题",
    checkForUpdates: "检查更新…",
    useBuiltIn: "改用安装包自带的版本…",
    openLogs: "打开日志目录",
  },
  quitConfirm: {
    message: (count: number) => `有 ${String(count)} 个会话正在进行`,
    detail: "退出 SuDuo 会中断它们，进行中的回合不会继续。",
    quit: "退出",
    cancel: "取消",
  },
  /** 应用内更新（D3 / 热更新）。 */
  update: {
    trayItem: (version: string) => `更新到 SuDuo ${version}`,
    devBuild: "开发版不检查更新。",
    failed: (reason: string) => `没能更新：${reason}`,
    previewNeedsInstaller: "这个预览版本要等新的安装包，不能直接热更新。",
    confirmMessage: (count: number) => `有 ${String(count)} 个会话正在进行`,
    confirmDetail: "更新要先退出 SuDuo，会中断它们；装好后 SuDuo 会自动重新打开。",
    confirmInstall: "更新",
    hotConfirmDetail: "更新要重启本机服务，会中断这些会话；进行中的回合不会继续。",
    applyNow: "现在更新",
    applyLater: "下次启动时更新",
    cancel: "取消",
    hot: {
      manifestTooLarge: "更新清单过大",
      manifestBadSignature: "更新清单验签没过",
      manifestInvalid: "更新清单格式不对",
      manifestWrongChannel: "更新清单与当前通道不符",
      downloadFailed: (detail: string) => `下载失败（${detail}）`,
      verifyFailed: "更新包校验没过，已取消安装",
      extractFailed: "解压更新包失败",
    },
    rollbackDialog: {
      message: (failedVersion: string, fallbackVersion: string) =>
        `SuDuo ${failedVersion} 没能启动，已退回 ${fallbackVersion}。`,
      detail: "已跳过这一版，之后不会再提示它。可以打开日志查看原因。",
      openLogs: "打开日志",
      ok: "好",
    },
    useBuiltInConfirm: {
      message: "改用安装包自带的版本？",
      detail: "这会停用已下载的更新并重启本机服务。",
      detailWithSessions: (count: number) => `这会停用已下载的更新并重启本机服务。有 ${String(count)} 个会话正在进行，会被中断。`,
      confirm: "改用自带版本",
    },
    checkDialog: {
      upToDate: (version: string) => `当前已是最新版本（SuDuo ${version}）。`,
      available: (version: string) => `发现新版本 SuDuo ${version}`,
      hotDetail: "点「更新」下载并重启本机服务，不用重新安装。",
      fullDetail: "这个版本需要安装完整安装包。",
      scheduled: (version: string) => `SuDuo ${version} 已下载，将在下次启动时生效。`,
      downloading: (version: string) => `正在下载 SuDuo ${version}…`,
      update: "更新",
      later: "稍后",
      ok: "好",
    },
  },
  backgroundHint: {
    title: "SuDuo 仍在后台运行",
    body: (where: string) => `进行中的会话不会中断，房间里共享的 Agent 继续响应。可以从${where}的图标打开或退出。`,
    whereMac: "菜单栏",
    whereWindows: "任务栏通知区域",
  },
  /** 远程访问（P5）：远程设备执行管理操作时的系统通知。 */
  remoteAccess: {
    notificationTitle: "SuDuo 远程访问",
    actions: {
      pair_device: (device: string, detail: string | null) =>
        detail ? `${device} 配对了新设备 ${detail}` : `${device} 配对了新设备`,
      remove_device: (device: string, detail: string | null) =>
        detail ? `${device} 移除了设备 ${detail}` : `${device} 移除了已配对设备`,
      enable: (device: string, detail: string | null) =>
        detail ? `${device} 开启了远程访问（${detail}）` : `${device} 开启了远程访问`,
      disable: (device: string, detail: string | null) =>
        detail ? `${device} 关闭了远程访问（${detail}）` : `${device} 关闭了远程访问`,
      login: (device: string, detail: string | null) =>
        detail ? `${device} 发起了 Cloudflare 登录（${detail}）` : `${device} 发起了 Cloudflare 登录`,
      create_tunnel: (device: string, detail: string | null) =>
        detail ? `${device} 创建了远程访问隧道 ${detail}` : `${device} 创建了远程访问隧道`,
      unbind: (device: string, detail: string | null) =>
        detail ? `${device} 解绑了 Cloudflare 账号（${detail}）` : `${device} 解绑了 Cloudflare 账号`,
      install_cloudflared: (device: string) => `${device} 一键安装了 cloudflared`,
      set_cloudflared_path: (device: string, detail: string | null) =>
        detail ? `${device} 修改了 cloudflared 路径（${detail}）` : `${device} 修改了 cloudflared 路径`,
      key_login: (device: string, detail: string | null) =>
        detail ? `${detail} 用访问密钥登录了 SuDuo` : `${device} 用访问密钥登录了 SuDuo`,
      key_regenerate: (device: string, detail: string | null) =>
        detail ? `${device} 重新生成了访问密钥（${detail}）` : `${device} 重新生成了访问密钥`,
      key_set: (device: string, detail: string | null) =>
        detail ? `${device} 自定义了访问密钥（${detail}）` : `${device} 自定义了访问密钥`,
      key_enable: (device: string, detail: string | null) =>
        detail ? `${device} 开启了访问密钥登录（${detail}）` : `${device} 开启了访问密钥登录`,
      key_disable: (device: string, detail: string | null) =>
        detail ? `${device} 关闭了访问密钥登录（${detail}）` : `${device} 关闭了访问密钥登录`,
      key_unpause: (device: string, detail: string | null) =>
        detail ? `${device} 解除了访问密钥暂停（${detail}）` : `${device} 解除了访问密钥暂停`,
      key_login_paused: (_device: string, detail: string | null) =>
        detail ? `多次输入错误，已暂停访问密钥登录（${detail}）` : "多次输入错误，已暂停访问密钥登录 30 分钟",
    } satisfies Record<RemoteAccessAction, (device: string, detail: string | null) => string>,
  },
};

export type DesktopMessages = typeof zhCN;
