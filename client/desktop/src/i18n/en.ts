import type { DesktopMessages } from "./zh-CN.js";

export const en: DesktopMessages = {
  startup: {
    title: "SuDuo",
    starting: "Starting the local service…",
    readingEnvironment: "Reading your terminal environment…",
    stopping: "Stopping the local service…",
    updating: "Updating…",
    failedTitle: "SuDuo couldn't start",
    logHint: (path) => `Log: ${path}`,
    retry: "Retry",
    openLogs: "Open log folder",
    runDoctor: "Run diagnostics",
    doctorRunning: "Running diagnostics…",
    checkUpdate: "Check for updates",
    useBuiltIn: "Use built-in version",
    rollbackFailedNote: "The new version could not start, and going back to the previous one failed too (the database may already have been upgraded to the newer format). Retry tries the new version again; you can also check for updates to see if a fix is out.",
    reasons: {
      portsBusy: (first, last) =>
        `Ports ${String(first)}–${String(last)} are all used by other programs, so the local service has no port to use. Close the programs using them and retry.`,
      exited: (detail) => `The local service exited right after starting (${detail}).`,
      timeout: (seconds) => `The local service wasn't ready within ${String(seconds)} seconds.`,
      spawnFailed: (message) => `Couldn't start the local service: ${message}`,
      crashedRepeatedly: "The local service stopped unexpectedly several times, so automatic restarts are paused.",
      orphanNotStopped: (port) => `A SuDuo local service left over from last time is still on port ${String(port)} and couldn't be stopped.`,
    },
    exitCode: (code) => `exit code ${String(code)}`,
    exitSignal: (signal) => `signal ${signal}`,
    orphan: {
      title: "SuDuo from last time is still running",
      message: (count) =>
        `SuDuo didn't quit properly last time, and its local service is still running in the background with ${count === 1 ? "1 session" : `${String(count)} sessions`} in progress. Stopping it interrupts ${count === 1 ? "that session" : "them"}.`,
      waiting: (count) =>
        `Waiting for ${count === 1 ? "1 session" : `${String(count)} sessions`} to finish; SuDuo starts automatically afterwards. You can also stop it now.`,
      stop: "Stop it and restart",
      wait: "Wait for sessions to finish",
    },
  },
  tray: {
    tooltip: "SuDuo",
    tooltipFailed: "SuDuo couldn't start. Open the window to see why.",
    open: "Open SuDuo",
    openInBrowser: "Open in browser",
    openLogs: "Open logs folder",
    checkForUpdates: "Check for updates…",
    useBuiltIn: "Use built-in version…",
    quit: "Quit SuDuo",
  },
  menu: {
    about: "About SuDuo",
    aboutVersion: (business, shell) => `${business} (installer ${shell})`,
    services: "Services",
    hide: "Hide SuDuo",
    hideOthers: "Hide Others",
    showAll: "Show All",
    quit: "Quit SuDuo",
    edit: "Edit",
    undo: "Undo",
    redo: "Redo",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    pasteAndMatchStyle: "Paste and Match Style",
    selectAll: "Select All",
    view: "View",
    reload: "Reload",
    toggleDevTools: "Developer Tools",
    resetZoom: "Actual Size",
    zoomIn: "Zoom In",
    zoomOut: "Zoom Out",
    toggleFullScreen: "Toggle Full Screen",
    window: "Window",
    minimize: "Minimize",
    zoom: "Zoom",
    close: "Close Window",
    front: "Bring All to Front",
    openInBrowser: "Open in Browser",
    help: "Help",
    website: "SuDuo Website",
    guide: "User Guide",
    reportIssue: "Report an Issue",
    checkForUpdates: "Check for Updates…",
    useBuiltIn: "Use Built-in Version…",
    openLogs: "Open Logs Folder",
  },
  quitConfirm: {
    message: (count) => (count === 1 ? "1 session is in progress" : `${String(count)} sessions are in progress`),
    detail: "Quitting SuDuo interrupts them; turns in progress won't continue.",
    quit: "Quit",
    cancel: "Cancel",
  },
  update: {
    trayItem: (version: string) => `Update to SuDuo ${version}`,
    devBuild: "The development build doesn't check for updates.",
    failed: (reason: string) => `Couldn't update: ${reason}`,
    previewNeedsInstaller: "This preview build requires a newer installer and can't be applied via hot update.",
    confirmMessage: (count: number) => (count === 1 ? "1 session is in progress" : `${String(count)} sessions are in progress`),
    confirmDetail: "Updating quits SuDuo first, which interrupts them. SuDuo reopens after the update is installed.",
    confirmInstall: "Update",
    hotConfirmDetail: "Updating restarts the local service, which interrupts these sessions; turns in progress won't continue.",
    applyNow: "Update now",
    applyLater: "Update on next start",
    cancel: "Cancel",
    hot: {
      manifestTooLarge: "Update manifest is too large",
      manifestBadSignature: "Update manifest signature verification failed",
      manifestInvalid: "Update manifest format is invalid",
      manifestWrongChannel: "Update manifest doesn't match the selected channel",
      downloadFailed: (detail: string) => `Download failed (${detail})`,
      verifyFailed: "Update package verification failed; installation cancelled",
      extractFailed: "Failed to extract the update package",
    },
    rollbackDialog: {
      message: (failedVersion: string, fallbackVersion: string) =>
        `SuDuo ${failedVersion} couldn't start and was rolled back to ${fallbackVersion}.`,
      detail: "That version has been skipped so you won't be prompted for it again. You can open the logs to see why.",
      openLogs: "Open logs",
      ok: "OK",
    },
    useBuiltInConfirm: {
      message: "Switch to the built-in version?",
      detail: "This disables the downloaded update and restarts the local service.",
      detailWithSessions: (count: number) =>
        `This disables the downloaded update and restarts the local service. ${count === 1 ? "1 session is" : `${String(count)} sessions are`} in progress and will be interrupted.`,
      confirm: "Use built-in version",
    },
    checkDialog: {
      upToDate: (version: string) => `You're up to date (SuDuo ${version}).`,
      available: (version: string) => `SuDuo ${version} is available`,
      hotDetail: "Choose Update to download it and restart the local service without reinstalling.",
      fullDetail: "This version requires installing the full installer.",
      scheduled: (version: string) => `SuDuo ${version} is downloaded and will apply on next start.`,
      downloading: (version: string) => `Downloading SuDuo ${version}…`,
      update: "Update",
      later: "Later",
      ok: "OK",
    },
  },
  backgroundHint: {
    title: "SuDuo is still running",
    body: (where) =>
      `Sessions in progress keep going and Agents shared in rooms keep responding. Open or quit SuDuo from its icon in the ${where}.`,
    whereMac: "menu bar",
    whereWindows: "notification area",
  },
  remoteAccess: {
    notificationTitle: "SuDuo Remote Access",
    actions: {
      pair_device: (device, detail) =>
        detail ? `${device} paired a new device: ${detail}` : `${device} paired a new device`,
      remove_device: (device, detail) =>
        detail ? `${device} removed device ${detail}` : `${device} removed a paired device`,
      enable: (device, detail) =>
        detail ? `${device} enabled remote access (${detail})` : `${device} enabled remote access`,
      disable: (device, detail) =>
        detail ? `${device} disabled remote access (${detail})` : `${device} disabled remote access`,
      login: (device, detail) =>
        detail ? `${device} started Cloudflare sign-in (${detail})` : `${device} started Cloudflare sign-in`,
      create_tunnel: (device, detail) =>
        detail ? `${device} created remote access tunnel ${detail}` : `${device} created a remote access tunnel`,
      unbind: (device, detail) =>
        detail ? `${device} unbound the Cloudflare account (${detail})` : `${device} unbound the Cloudflare account`,
      install_cloudflared: (device) => `${device} installed cloudflared`,
      set_cloudflared_path: (device, detail) =>
        detail ? `${device} updated the cloudflared path (${detail})` : `${device} updated the cloudflared path`,
      key_login: (device, detail) =>
        detail ? `${detail} signed in with the access key` : `${device} signed in with the access key`,
      key_regenerate: (device, detail) =>
        detail ? `${device} regenerated the access key (${detail})` : `${device} regenerated the access key`,
      key_set: (device, detail) =>
        detail ? `${device} set a custom access key (${detail})` : `${device} set a custom access key`,
      key_enable: (device, detail) =>
        detail ? `${device} enabled access key sign-in (${detail})` : `${device} enabled access key sign-in`,
      key_disable: (device, detail) =>
        detail ? `${device} disabled access key sign-in (${detail})` : `${device} disabled access key sign-in`,
      key_unpause: (device, detail) =>
        detail ? `${device} resumed access key sign-in (${detail})` : `${device} resumed access key sign-in`,
      key_login_paused: (_device, detail) =>
        detail
          ? `Access key sign-in paused after too many failed attempts (${detail})`
          : "Access key sign-in paused for 30 minutes after too many failed attempts",
    },
  },
};
