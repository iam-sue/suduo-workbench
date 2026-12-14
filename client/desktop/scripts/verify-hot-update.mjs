// End-to-end verification of the real Electron shell's hot-update flow (H5b):
// runs the unpackaged shell against a staged/packaged resources directory and a local HTTP update feed,
// walking through S1-S8 (hot update, up-to-date, bad payload rollback, failed build skipped,
// tampered manifest, tampered zip, base mismatch -> full update, newer full installer -> built-in payload).
//
// Usage (from client/):
//   node desktop/scripts/verify-hot-update.mjs [--resources <resources dir>] [--keep]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clientRoot } from "./fetch-assets.mjs";
import { buildManifest, formatUtcBuild, generateKeyPair, signManifest, zipPayload } from "./payload-lib.mjs";

const LAUNCH_TIMEOUT_MS = 240_000;
const desktopDir = join(clientRoot, "desktop");
const electronBin = createRequire(join(desktopDir, "package.json"))("electron");

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

function resolveResourcesDir(explicit) {
  if (explicit !== undefined) {
    const target = resolve(process.cwd(), explicit);
    if (!existsSync(join(target, "suduo", "payload.json"))) {
      throw new Error(`Invalid --resources directory (missing suduo/payload.json): ${target}`);
    }
    return target;
  }
  const candidates = [
    join(clientRoot, ".build", "desktop", `${process.platform}-${process.arch}`, "resources"),
    join(clientRoot, "dist-desktop", `mac-${process.arch}`, "SuDuo.app", "Contents", "Resources"),
    join(clientRoot, "dist-desktop", "mac", "SuDuo.app", "Contents", "Resources"),
    join(clientRoot, "dist-desktop", "win-unpacked", "resources"),
  ];
  const found = candidates.find((dir) => existsSync(join(dir, "suduo", "payload.json")));
  if (!found) {
    throw new Error(
      `No packaged resources directory with suduo/payload.json found (checked: ${candidates.join(", ")}). ` +
        "Run `node desktop/scripts/stage.mjs` or `node desktop/scripts/dist.mjs` first, or pass --resources.",
    );
  }
  return found;
}

function addDaysToBuild(build, days) {
  const year = Number(build.slice(0, 4));
  const month = Number(build.slice(4, 6)) - 1;
  const day = Number(build.slice(6, 8));
  const hour = Number(build.slice(8, 10));
  const minute = Number(build.slice(10, 12));
  const second = Number(build.slice(12, 14));
  const ms = Date.UTC(year, month, day, hour, minute, second) + days * 24 * 60 * 60 * 1000;
  return formatUtcBuild(new Date(ms));
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function createPayloadZip(resourcesDir, workDir, meta, { breakServer = false } = {}) {
  const stageDir = join(workDir, `payload-${meta.build}`);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  cpSync(join(resourcesDir, "suduo", "server"), join(stageDir, "server"), { recursive: true });
  cpSync(join(resourcesDir, "suduo", "web"), join(stageDir, "web"), { recursive: true });
  if (breakServer) {
    writeFileSync(join(stageDir, "server", "dist", "main.mjs"), "process.exit(1);\n", "utf8");
  }
  writeFileSync(join(stageDir, "payload.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  const zipBytes = zipPayload(stageDir);
  return {
    zipBytes,
    size: zipBytes.byteLength,
    sha256: sha256Hex(zipBytes),
  };
}

function clearDirectory(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

function leftoverDownloadArtifacts(homeDir) {
  const downloadsDir = join(homeDir, "payloads", "downloads");
  if (!existsSync(downloadsDir)) return [];
  return readdirSync(downloadsDir).filter((name) => name.endsWith(".zip") || name.endsWith(".part"));
}

function readPayloadState(homeDir) {
  const file = join(homeDir, "payloads", "state.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function createLinkDir(target, linkPath) {
  const type = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(target, linkPath, type);
}

function buildUpdatedResourcesDir(sourceResourcesDir, targetDir, meta) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(join(targetDir, "suduo"), { recursive: true });
  createLinkDir(join(sourceResourcesDir, "node"), join(targetDir, "node"));
  createLinkDir(join(sourceResourcesDir, "codex"), join(targetDir, "codex"));
  // Linking suduo/server too makes this scenario start the local service through a linked path, which it must
  // recognise as its own entry point (server/src/main.ts isMainModule compares real paths).
  createLinkDir(join(sourceResourcesDir, "suduo", "server"), join(targetDir, "suduo", "server"));
  createLinkDir(join(sourceResourcesDir, "suduo", "web"), join(targetDir, "suduo", "web"));
  createLinkDir(join(sourceResourcesDir, "suduo", "node_modules"), join(targetDir, "suduo", "node_modules"));
  writeFileSync(join(targetDir, "suduo", "payload.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
}

/**
 * Stops a shell this script started. The shell starts the local service in its own process group, so killing the
 * shell outright leaves that service (and the Codex it started) running. Ask the shell to quit first — its quit flow
 * stops the service — and only force it if it does not; then stop the service it recorded, if that is still ours.
 */
async function stopShell(child, { homeDir, ownedPaths }) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    // Windows has no process groups to speak of: end the whole tree below our own child.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  const exited = new Promise((resolveExit) => child.once("exit", () => resolveExit(true)));
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  if (!(await Promise.race([exited, delay(20_000).then(() => false)]))) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  stopLeftoverService(homeDir, ownedPaths);
}

function stopLeftoverService(homeDir, ownedPaths) {
  let pid;
  try {
    pid = JSON.parse(readFileSync(join(homeDir, "desktop.json"), "utf8")).serverPid;
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 1) return;
  // Only touch it if the process with that id is really the service this run started.
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  const command = ps.status === 0 ? ps.stdout : "";
  if (!command.includes("main.mjs") || !ownedPaths.some((path) => command.includes(path))) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Codex (started by the local service) clones its plugin index with git into the run's CODEX_HOME; those git processes
 * outlive the service and would keep running against a directory that is about to be deleted. The temp root is a
 * fresh mkdtemp path, so a command line that names it belongs to this run and nothing else.
 */
function stopStragglers(tempRoot) {
  if (process.platform === "win32") return; // taskkill /T already took the whole tree.
  const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  if (ps.status !== 0) return;
  for (const line of ps.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || !match[2].includes(tempRoot)) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

function sanitizeEnv(base, overrides) {
  const env = { ...base, ...overrides };
  for (const key of Object.keys(env)) {
    if (key.startsWith("npm_") || key.startsWith("PNPM_") || key.startsWith("pnpm_") || key === "ELECTRON_RUN_AS_NODE") {
      delete env[key];
    }
  }
  return env;
}

async function main() {
  const keep = process.argv.includes("--keep");
  const resourcesDir = resolveResourcesDir(option("--resources"));
  const builtInMeta = JSON.parse(readFileSync(join(resourcesDir, "suduo", "payload.json"), "utf8"));
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "suduo-hot-")));
  const homeDir = join(tempRoot, "home");
  const codexHomeDir = join(tempRoot, "codex-home");
  const feedDir = join(tempRoot, "feed");
  const workDir = join(tempRoot, "work");
  const reportsDir = join(tempRoot, "reports");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(codexHomeDir, { recursive: true });
  mkdirSync(feedDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  console.log(`Resources: ${resourcesDir} (built-in version=${builtInMeta.version}, build=${builtInMeta.build}, base=${builtInMeta.base})`);
  console.log(`Temp root: ${tempRoot}`);

  const keys = generateKeyPair();
  const activeChildren = new Set();
  let requestedPaths = [];

  const feedServer = createHttpServer((request, response) => {
    const rawPath = (request.url ?? "/").split("?")[0];
    requestedPaths.push(rawPath);
    const fileName = basename(rawPath);
    if (!rawPath.startsWith("/") || rawPath !== `/${fileName}` || fileName === "" || fileName === "." || fileName === "..") {
      response.statusCode = 404;
      response.end();
      return;
    }
    const filePath = join(feedDir, fileName);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const data = readFileSync(filePath);
    response.statusCode = 200;
    response.setHeader("Content-Length", String(data.byteLength));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", fileName.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream");
    response.end(data);
  });

  await new Promise((resolveListen, rejectListen) => {
    feedServer.once("error", rejectListen);
    feedServer.listen(0, "127.0.0.1", resolveListen);
  });
  const feedAddress = feedServer.address();
  if (feedAddress === null || typeof feedAddress === "string") {
    throw new Error("Failed to bind local HTTP feed server");
  }
  const feedUrl = `http://127.0.0.1:${String(feedAddress.port)}/`;
  console.log(`Feed URL:  ${feedUrl}`);

  // Paths that identify a local service as started by this run (downloaded payloads live under the temp root).
  const ownedPaths = [tempRoot, resourcesDir];
  const stopActiveChildren = () => Promise.all([...activeChildren].map((child) => stopShell(child, { homeDir, ownedPaths })));

  let cleaningUp = false;
  const cleanup = async () => {
    if (cleaningUp) return;
    cleaningUp = true;
    await stopActiveChildren();
    stopStragglers(tempRoot);
    try {
      feedServer.closeAllConnections?.();
      await new Promise((resolveClose) => feedServer.close(() => resolveClose()));
    } catch {
      // Ignore server close errors during cleanup.
    }
    if (!keep) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    } else {
      console.log(`Kept temp root: ${tempRoot}`);
    }
  };

  const onSignal = (signal) => {
    console.error(`Received ${signal}; cleaning up spawned child processes and HTTP feed.`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const results = [];
  const scenarioOrder = [];
  const scenarioStatus = new Map();

  function beginScenario(id, title) {
    scenarioOrder.push(id);
    scenarioStatus.set(id, true);
    console.log(`\n--- ${id}: ${title} ---`);
  }

  function check(scenarioId, name, ok, detail = "") {
    results.push({ scenario: scenarioId, name, ok, detail });
    if (!ok) scenarioStatus.set(scenarioId, false);
    console.log(`${ok ? "PASS" : "FAIL"} [${scenarioId}] ${name}${detail ? " — " + detail : ""}`);
  }

  async function runShell(scenarioId, { resources = resourcesDir } = {}) {
    const reportFile = join(reportsDir, `${scenarioId}.json`);
    rmSync(reportFile, { force: true });
    requestedPaths = [];
    const env = sanitizeEnv(process.env, {
      SUDUO_DESKTOP_RESOURCES: resources,
      SUDUO_DESKTOP_HOME: homeDir,
      SUDUO_CODEX_HOME: codexHomeDir,
      SUDUO_DESKTOP_UPDATE_FEED: feedUrl,
      SUDUO_DESKTOP_UPDATE_KEY: keys.publicKey,
    });

    let timedOut = false;
    let stderrTail = "";
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(electronBin, [desktopDir, "--smoke-report", reportFile, "--smoke-update"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeChildren.add(child);
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
      });
      const timer = setTimeout(() => {
        timedOut = true;
        console.error(`[${scenarioId}] Timed out after ${String(LAUNCH_TIMEOUT_MS / 1000)}s; stopping child pid=${String(child.pid)}`);
        void stopShell(child, { homeDir, ownedPaths });
      }, LAUNCH_TIMEOUT_MS);
      child.once("error", (error) => {
        clearTimeout(timer);
        activeChildren.delete(child);
        rejectExit(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        activeChildren.delete(child);
        resolveExit(code ?? (signal ? 1 : 0));
      });
    });

    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null;
    if (report === null || report.ok !== true || exitCode !== 0) {
      const summary = report ? JSON.stringify(report) : `no report (exit=${String(exitCode)}, timedOut=${String(timedOut)})`;
      console.error(`[${scenarioId}] Shell summary: ${summary}`);
      if (stderrTail.trim() !== "") {
        console.error(`[${scenarioId}] Electron stderr tail:\n${stderrTail.trim()}`);
      }
    }
    return { exitCode, timedOut, report, requests: [...requestedPaths] };
  }

  function publishFeed({ meta, zipBytes, zipName, size, sha256, signedMutator }) {
    clearDirectory(feedDir);
    writeFileSync(join(feedDir, zipName), zipBytes);
    const manifest = buildManifest({
      meta,
      channel: "stable",
      payload: {
        url: `${feedUrl}${zipName}`,
        size,
        sha256,
      },
      notesUrl: `https://github.com/wukong988/suduo-workbench/releases/tag/v${meta.version}`,
    });
    const envelope = signManifest(manifest, keys.privateKey);
    const finalEnvelope = signedMutator ? signedMutator(envelope) : envelope;
    writeFileSync(join(feedDir, "suduo-update.json"), JSON.stringify(finalEnvelope, null, 2) + "\n", "utf8");
    return { manifest, envelope: finalEnvelope };
  }

  try {
    const b1 = addDaysToBuild(builtInMeta.build, 1);
    const v1 = `${builtInMeta.version}-hot1`;
    const b1Meta = { ...builtInMeta, build: b1, version: v1 };
    const b1Zip = createPayloadZip(resourcesDir, workDir, b1Meta);

    // ---------- S1: 热更新成功 ----------
    beginScenario("S1", "热更新成功");
    publishFeed({
      meta: b1Meta,
      zipBytes: b1Zip.zipBytes,
      zipName: `suduo-payload-${b1}.zip`,
      size: b1Zip.size,
      sha256: b1Zip.sha256,
    });
    const s1 = await runShell("S1");
    const s1State = readPayloadState(homeDir);
    const s1Leftovers = leftoverDownloadArtifacts(homeDir);
    check("S1", "report.ok 为 true 且退出码 0", s1.report?.ok === true && s1.exitCode === 0, JSON.stringify({ exitCode: s1.exitCode, ok: s1.report?.ok, failure: s1.report?.failure }));
    check(
      "S1",
      "update.check 为 available + hot + B1",
      s1.report?.update?.check?.kind === "available" &&
        s1.report?.update?.check?.mode === "hot" &&
        s1.report?.update?.check?.build === b1,
      JSON.stringify(s1.report?.update?.check),
    );
    check(
      "S1",
      "结束时 payload 为 downloaded / B1",
      s1.report?.payload?.source === "downloaded" &&
        s1.report?.payload?.build === b1 &&
        s1.report?.payload?.version === v1,
      JSON.stringify(s1.report?.payload),
    );
    check("S1", "update.rolledBack 为 false", s1.report?.update?.rolledBack === false, String(s1.report?.update?.rolledBack));
    check("S1", "state.json 的 active 为 B1 且 pending 为空", s1State?.active === b1 && s1State?.pending === null, JSON.stringify(s1State));
    check(
      "S1",
      "payloads/B1/node_modules/better-sqlite3 存在",
      existsSync(join(homeDir, "payloads", b1, "node_modules", "better-sqlite3")),
      join(homeDir, "payloads", b1, "node_modules", "better-sqlite3"),
    );
    check("S1", "下载目录无残留 zip / .part", s1Leftovers.length === 0, JSON.stringify(s1Leftovers));

    // ---------- S2: 再次启动不重复更新 ----------
    beginScenario("S2", "再次启动不重复更新");
    const s2 = await runShell("S2");
    check("S2", "report.ok 为 true 且退出码 0", s2.report?.ok === true && s2.exitCode === 0, JSON.stringify({ exitCode: s2.exitCode, ok: s2.report?.ok }));
    check(
      "S2",
      "update.before 为 downloaded / B1",
      s2.report?.update?.before?.source === "downloaded" && s2.report?.update?.before?.build === b1,
      JSON.stringify(s2.report?.update?.before),
    );
    check("S2", "update.check.kind 为 upToDate", s2.report?.update?.check?.kind === "upToDate", JSON.stringify(s2.report?.update?.check));
    check(
      "S2",
      "结束时 payload 仍为 downloaded / B1",
      s2.report?.payload?.source === "downloaded" && s2.report?.payload?.build === b1,
      JSON.stringify(s2.report?.payload),
    );

    // ---------- S3: 坏包自动退回 ----------
    beginScenario("S3", "坏包自动退回");
    const b2 = addDaysToBuild(builtInMeta.build, 2);
    const v2 = `${builtInMeta.version}-bad2`;
    const b2Meta = { ...builtInMeta, build: b2, version: v2 };
    const b2Zip = createPayloadZip(resourcesDir, workDir, b2Meta, { breakServer: true });
    publishFeed({
      meta: b2Meta,
      zipBytes: b2Zip.zipBytes,
      zipName: `suduo-payload-${b2}.zip`,
      size: b2Zip.size,
      sha256: b2Zip.sha256,
    });
    const s3 = await runShell("S3");
    const s3State = readPayloadState(homeDir);
    check(
      "S3",
      "update.check 为 available + hot + B2",
      s3.report?.update?.check?.kind === "available" &&
        s3.report?.update?.check?.mode === "hot" &&
        s3.report?.update?.check?.build === b2,
      JSON.stringify(s3.report?.update?.check),
    );
    check("S3", "退回后 report.ok 为 true 且退出码 0", s3.report?.ok === true && s3.exitCode === 0, JSON.stringify({ exitCode: s3.exitCode, ok: s3.report?.ok, failure: s3.report?.failure }));
    check("S3", "update.rolledBack 为 true", s3.report?.update?.rolledBack === true, String(s3.report?.update?.rolledBack));
    check(
      "S3",
      "结束时 payload 退回为 downloaded / B1",
      s3.report?.payload?.source === "downloaded" && s3.report?.payload?.build === b1,
      JSON.stringify(s3.report?.payload),
    );
    check(
      "S3",
      "state.json 的 failed 含 B2、active=B1、pending 为空",
      Array.isArray(s3State?.failed) &&
        s3State.failed.includes(b2) &&
        s3State.active === b1 &&
        s3State.pending === null,
      JSON.stringify(s3State),
    );

    // ---------- S4: 失败过的构建不再提示 ----------
    beginScenario("S4", "失败过的构建不再提示");
    const s4 = await runShell("S4");
    check("S4", "report.ok 为 true 且退出码 0", s4.report?.ok === true && s4.exitCode === 0, JSON.stringify({ exitCode: s4.exitCode, ok: s4.report?.ok }));
    check("S4", "update.check.kind 为 upToDate", s4.report?.update?.check?.kind === "upToDate", JSON.stringify(s4.report?.update?.check));
    check(
      "S4",
      "结束时 payload 仍为 downloaded / B1",
      s4.report?.payload?.source === "downloaded" && s4.report?.payload?.build === b1,
      JSON.stringify(s4.report?.payload),
    );

    // Prepare B3 payload for S5, S6, S7.
    const b3 = addDaysToBuild(builtInMeta.build, 3);
    const v3 = `${builtInMeta.version}-hot3`;
    const b3Meta = { ...builtInMeta, build: b3, version: v3 };
    const b3Zip = createPayloadZip(resourcesDir, workDir, b3Meta);
    const b3ZipName = `suduo-payload-${b3}.zip`;

    // ---------- S5: 清单被改动 ----------
    beginScenario("S5", "清单被改动");
    publishFeed({
      meta: b3Meta,
      zipBytes: b3Zip.zipBytes,
      zipName: b3ZipName,
      size: b3Zip.size,
      sha256: b3Zip.sha256,
      signedMutator: (envelope) => {
        const tamperedVersion = `${builtInMeta.version}-hot9`;
        const tamperedSigned = envelope.signed.replace(v3, tamperedVersion);
        if (tamperedSigned === envelope.signed) {
          throw new Error("Failed to tamper version in signed manifest");
        }
        return { ...envelope, signed: tamperedSigned };
      },
    });
    const s5 = await runShell("S5");
    check("S5", "report.ok 为 true 且退出码 0", s5.report?.ok === true && s5.exitCode === 0, JSON.stringify({ exitCode: s5.exitCode, ok: s5.report?.ok }));
    check("S5", "update.check.kind 为 failed", s5.report?.update?.check?.kind === "failed", JSON.stringify(s5.report?.update?.check));
    check(
      "S5",
      "payload 仍为 downloaded / B1",
      s5.report?.payload?.source === "downloaded" && s5.report?.payload?.build === b1,
      JSON.stringify(s5.report?.payload),
    );
    check("S5", "payloads/B3 不存在", !existsSync(join(homeDir, "payloads", b3)), join(homeDir, "payloads", b3));

    // ---------- S6: 压缩包被改动 ----------
    beginScenario("S6", "压缩包被改动");
    const tamperedZipBytes = Uint8Array.from(b3Zip.zipBytes);
    tamperedZipBytes[0] ^= 0xff;
    publishFeed({
      meta: b3Meta,
      zipBytes: tamperedZipBytes,
      zipName: b3ZipName,
      size: b3Zip.size,
      sha256: b3Zip.sha256,
    });
    const s6 = await runShell("S6");
    const s6Leftovers = leftoverDownloadArtifacts(homeDir);
    check("S6", "report.ok 为 true 且退出码 0", s6.report?.ok === true && s6.exitCode === 0, JSON.stringify({ exitCode: s6.exitCode, ok: s6.report?.ok }));
    check(
      "S6",
      "update.check 为 available + hot + B3",
      s6.report?.update?.check?.kind === "available" &&
        s6.report?.update?.check?.mode === "hot" &&
        s6.report?.update?.check?.build === b3,
      JSON.stringify(s6.report?.update?.check),
    );
    check("S6", "update.install.kind 为 failed", s6.report?.update?.install?.kind === "failed", JSON.stringify(s6.report?.update?.install));
    check(
      "S6",
      "payload 仍为 downloaded / B1",
      s6.report?.payload?.source === "downloaded" && s6.report?.payload?.build === b1,
      JSON.stringify(s6.report?.payload),
    );
    check("S6", "payloads/B3 不存在", !existsSync(join(homeDir, "payloads", b3)), join(homeDir, "payloads", b3));
    check("S6", "payloads/B3.tmp 不存在", !existsSync(join(homeDir, "payloads", `${b3}.tmp`)), join(homeDir, "payloads", `${b3}.tmp`));
    check("S6", "下载目录无残留 zip / .part", s6Leftovers.length === 0, JSON.stringify(s6Leftovers));

    // ---------- S7: 底座不同走整包 ----------
    beginScenario("S7", "底座不同走整包");
    const b3WrongBaseMeta = { ...b3Meta, base: "000000000000" };
    publishFeed({
      meta: b3WrongBaseMeta,
      zipBytes: b3Zip.zipBytes,
      zipName: b3ZipName,
      size: b3Zip.size,
      sha256: b3Zip.sha256,
    });
    const s7 = await runShell("S7");
    const s7Leftovers = leftoverDownloadArtifacts(homeDir);
    const s7ZipRequested = s7.requests.some((reqPath) => reqPath.endsWith(".zip"));
    check("S7", "report.ok 为 true 且退出码 0", s7.report?.ok === true && s7.exitCode === 0, JSON.stringify({ exitCode: s7.exitCode, ok: s7.report?.ok }));
    check(
      "S7",
      "update.check 为 available + mode=full",
      s7.report?.update?.check?.kind === "available" && s7.report?.update?.check?.mode === "full",
      JSON.stringify(s7.report?.update?.check),
    );
    check(
      "S7",
      "没有下载业务包",
      !s7ZipRequested && !existsSync(join(homeDir, "payloads", b3)) && s7Leftovers.length === 0,
      JSON.stringify({ requests: s7.requests, leftovers: s7Leftovers }),
    );
    check(
      "S7",
      "payload 仍为 downloaded / B1",
      s7.report?.payload?.source === "downloaded" && s7.report?.payload?.build === b1,
      JSON.stringify(s7.report?.payload),
    );

    // ---------- S8: 装了新的完整安装包后回到自带业务包 ----------
    beginScenario("S8", "装了新的完整安装包后回到自带业务包");
    const b4 = addDaysToBuild(builtInMeta.build, 10);
    const v4 = `${builtInMeta.version}-installer4`;
    const b4Meta = { ...builtInMeta, build: b4, version: v4 };
    const resourcesV2 = join(tempRoot, "resources-v2");
    buildUpdatedResourcesDir(resourcesDir, resourcesV2, b4Meta);
    const s8 = await runShell("S8", { resources: resourcesV2 });
    const s8State = readPayloadState(homeDir);
    check("S8", "report.ok 为 true 且退出码 0", s8.report?.ok === true && s8.exitCode === 0, JSON.stringify({ exitCode: s8.exitCode, ok: s8.report?.ok, failure: s8.report?.failure }));
    check(
      "S8",
      "payload 回到 builtIn / B4",
      s8.report?.payload?.source === "builtIn" && s8.report?.payload?.build === b4,
      JSON.stringify(s8.report?.payload),
    );
    check(
      "S8",
      "state.json 的 builtInBuild=B4 且 active 为空",
      s8State?.builtInBuild === b4 && s8State?.active === null && s8State?.pending === null,
      JSON.stringify(s8State),
    );
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }

  const passedScenarios = scenarioOrder.filter((id) => scenarioStatus.get(id) === true).length;
  const failedItems = results.filter((item) => !item.ok);
  const summary = {
    scenarios: scenarioOrder.length,
    passed: passedScenarios,
    checks: results.length,
    checksPassed: results.length - failedItems.length,
    failed: failedItems.map((item) => ({ scenario: item.scenario, name: item.name, detail: item.detail })),
  };
  console.log("");
  console.log(JSON.stringify(summary));
  process.exit(failedItems.length === 0 ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  }
}
