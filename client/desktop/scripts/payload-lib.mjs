// Pure helpers for desktop hot-update payloads: metadata, base fingerprint, deterministic zip, manifest and Ed25519 signing.
// Technical design: docs/03_开发计划/桌面应用热更新-技术设计.md (§3, §4, §7.1).
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { CODEX_VERSION, NODE_ABI, NODE_VERSION } from "./assets.mjs";
import { clientRoot as defaultClientRoot } from "./fetch-assets.mjs";

/**
 * Fixed calendar timestamp for deterministic ZIP entries.
 * fflate formats DOS dates using local calendar getters (getFullYear, getHours, ...), so constructing with local
 * components yields the exact same DOS date/time bytes in every timezone.
 */
export const FIXED_ZIP_MTIME = new Date(2020, 0, 1, 0, 0, 0);
export const FIXED_ZIP_LEVEL = 6;

function packageRoot(requireFrom, name) {
  return dirname(requireFrom.resolve(`${name}/package.json`));
}

/**
 * Resolves the exact set of external runtime packages staged into resources/suduo/node_modules:
 * better-sqlite3, bindings, file-uri-to-path, and ssh2 together with its recursive dependencies (excluding optional
 * dependencies, matching stageServiceModules).
 */
export function collectServiceModules(root = defaultClientRoot) {
  const seen = new Map();

  const addOne = (requireFrom, name) => {
    if (seen.has(name)) return seen.get(name);
    const pkgRoot = packageRoot(requireFrom, name);
    const manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    const entry = { name, root: pkgRoot, version: manifest.version, manifest };
    seen.set(name, entry);
    return entry;
  };

  const addTree = (requireFrom, name) => {
    if (seen.has(name)) return;
    const entry = addOne(requireFrom, name);
    const ownRequire = createRequire(join(entry.root, "package.json"));
    for (const dependency of Object.keys(entry.manifest.dependencies ?? {})) {
      addTree(ownRequire, dependency);
    }
  };

  const serverRequire = createRequire(join(root, "server", "package.json"));
  const better = addOne(serverRequire, "better-sqlite3");
  const betterRequire = createRequire(join(better.root, "package.json"));
  const bindings = addOne(betterRequire, "bindings");
  const bindingsRequire = createRequire(join(bindings.root, "package.json"));
  addOne(bindingsRequire, "file-uri-to-path");
  addTree(serverRequire, "ssh2");

  return [...seen.values()].map(({ name, root: pkgRoot, version }) => ({ name, root: pkgRoot, version }));
}

/** Computes the 12-hex-char base fingerprint from the bundled runtime and external module versions. */
export function computeBaseFingerprint({ nodeMajor, nodeAbi, codex, modules }) {
  const sortedModules = {};
  for (const name of Object.keys(modules).sort()) {
    sortedModules[name] = modules[name];
  }
  const canonical = JSON.stringify({
    nodeMajor: String(nodeMajor),
    nodeAbi: String(nodeAbi),
    codex: String(codex),
    modules: sortedModules,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 12);
}

/** Formats a Date in UTC as YYYYMMDDHHmmss (14 digits). */
export function formatUtcBuild(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    String(date.getUTCFullYear()).padStart(4, "0") +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

function defaultGit(cwd) {
  return (args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.error || result.status !== 0) return null;
    return result.stdout ?? "";
  };
}

function resolveNow(now) {
  const value = typeof now === "function" ? now() : now;
  return value instanceof Date ? value : new Date(value);
}

function readMinShellLevel(root) {
  const entry = join(root, "contracts", "dist", "index.js");
  if (!existsSync(entry)) {
    throw new Error(`Missing built @suduo/client-contracts (${entry}); run \`pnpm build\` in client/ first.`);
  }
  const desktopRequire = createRequire(join(root, "desktop", "package.json"));
  const contracts = desktopRequire(entry);
  if (typeof contracts.PAYLOAD_MIN_SHELL_LEVEL !== "number") {
    throw new Error(`PAYLOAD_MIN_SHELL_LEVEL is missing from ${entry}`);
  }
  return contracts.PAYLOAD_MIN_SHELL_LEVEL;
}

/**
 * Builds the payload metadata written to payload.json and embedded in suduo-update.json.
 * Git execution and current time can be injected for deterministic unit tests.
 */
export function payloadMeta({
  clientRoot = defaultClientRoot,
  env = process.env,
  now = () => new Date(),
  git,
  assets,
  modules,
} = {}) {
  const version = JSON.parse(readFileSync(join(clientRoot, "package.json"), "utf8")).version;
  const runGit = git === undefined ? defaultGit(clientRoot) : git === null ? () => null : git;
  const safeGit = (args) => {
    try {
      const output = runGit(args);
      return typeof output === "string" ? output : null;
    } catch {
      return null;
    }
  };

  const headRaw = safeGit(["rev-parse", "HEAD"]);
  const statusRaw = headRaw !== null ? safeGit(["status", "--porcelain"]) : null;
  const headHash = headRaw !== null ? headRaw.trim() : "";
  const gitAvailable = headHash.length >= 8 && statusRaw !== null;
  const dirty = gitAvailable ? statusRaw.trim().length > 0 : false;
  const commit = gitAvailable ? (dirty ? `${headHash.slice(0, 8)}-dirty` : headHash.slice(0, 8)) : "unknown";

  // Release builds (CI sets SUDUO_PAYLOAD_REQUIRE_CLEAN=1): the build number must be the commit time, so that the
  // installers built on three machines and the payload built on a fourth all agree. A dirty or git-less tree would
  // silently fall back to the clock.
  if (env?.["SUDUO_PAYLOAD_REQUIRE_CLEAN"] === "1" && (!gitAvailable || dirty)) {
    const detail = gitAvailable
      ? `uncommitted changes:\n${statusRaw.trimEnd().split("\n").slice(0, 20).join("\n")}`
      : "git is not available here";
    throw new Error(`SUDUO_PAYLOAD_REQUIRE_CLEAN=1 but the build number cannot come from the commit (${detail})`);
  }

  const buildOverride = env?.["SUDUO_PAYLOAD_BUILD"];
  let build;
  if (buildOverride !== undefined && buildOverride !== "") {
    if (!/^\d{14}$/u.test(buildOverride)) {
      throw new Error(`Invalid SUDUO_PAYLOAD_BUILD "${buildOverride}": expected 14 digits (YYYYMMDDHHmmss)`);
    }
    build = buildOverride;
  } else if (gitAvailable && !dirty) {
    const ctRaw = safeGit(["show", "-s", "--format=%ct", "HEAD"]);
    const ctText = ctRaw !== null ? ctRaw.trim() : "";
    if (/^\d+$/u.test(ctText)) {
      build = formatUtcBuild(new Date(Number(ctText) * 1000));
    } else {
      build = formatUtcBuild(resolveNow(now));
    }
  } else {
    build = formatUtcBuild(resolveNow(now));
  }

  const nodeMajor = assets?.nodeMajor ?? (assets?.nodeVersion ?? NODE_VERSION).split(".")[0];
  const nodeAbi = assets?.nodeAbi ?? NODE_ABI;
  const codex = assets?.codex ?? CODEX_VERSION;
  const moduleVersions =
    modules ?? Object.fromEntries(collectServiceModules(clientRoot).map((pkg) => [pkg.name, pkg.version]));
  const base = computeBaseFingerprint({ nodeMajor, nodeAbi, codex, modules: moduleVersions });
  const minShell = readMinShellLevel(clientRoot);

  return { schema: 1, version, build, commit, base, minShell };
}

/**
 * Packs a staged payload directory into a deterministic ZIP archive (sorted forward-slash paths, fixed mtime and
 * compression level). Identical inputs always produce byte-for-byte identical output.
 */
export function zipPayload(payloadDir) {
  const relativePaths = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stats = entry.isSymbolicLink() ? statSync(fullPath) : entry;
      if (stats.isDirectory()) {
        walk(fullPath, relPath);
      } else if (stats.isFile()) {
        relativePaths.push(relPath);
      }
    }
  };
  walk(payloadDir, "");
  relativePaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files = {};
  for (const relPath of relativePaths) {
    const buffer = readFileSync(join(payloadDir, ...relPath.split("/")));
    files[relPath] = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  return zipSync(files, { level: FIXED_ZIP_LEVEL, mtime: FIXED_ZIP_MTIME });
}

/** Builds the update manifest object matching technical design §4.1. */
export function buildManifest({ meta, channel, payload, notesUrl }) {
  if (channel !== "stable" && channel !== "preview") {
    throw new Error(`Invalid update channel "${String(channel)}": expected "stable" or "preview"`);
  }
  return {
    schema: 1,
    channel,
    version: meta.version,
    build: meta.build,
    commit: meta.commit,
    base: meta.base,
    minShell: meta.minShell,
    payload: {
      url: payload.url,
      size: payload.size,
      sha256: payload.sha256,
    },
    notesUrl,
  };
}

/**
 * Signs a manifest with an Ed25519 private key (PKCS#8 DER encoded as base64).
 * Returns `{ signed, signature }` where `signed` is the exact serialized JSON string signed by `signature`.
 */
export function signManifest(manifest, privateKeyBase64) {
  const keyDer = Buffer.from(privateKeyBase64.trim(), "base64");
  const privateKey = createPrivateKey({ key: keyDer, format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected an Ed25519 private key, got ${String(privateKey.asymmetricKeyType)}`);
  }
  const signed = JSON.stringify(manifest);
  const signature = sign(null, Buffer.from(signed, "utf8"), privateKey).toString("base64");
  return { signed, signature };
}

/** Generates a fresh Ed25519 key pair encoded as base64 DER (SPKI publicKey, PKCS#8 privateKey). */
/**
 * The public keys built into the shell (desktop/src/main/update-keys.ts), read from the source so that the packing
 * scripts and the shell cannot drift apart.
 */
export function readShellPublicKeys(clientRoot = defaultClientRoot) {
  const source = readFileSync(join(clientRoot, "desktop", "src", "main", "update-keys.ts"), "utf8");
  const declaration = source.slice(source.indexOf("export const UPDATE_PUBLIC_KEYS"));
  return [...declaration.matchAll(/"([A-Za-z0-9+/]{40,}={0,2})"/gu)].map((match) => match[1]);
}

/** True when the envelope's signature verifies with one of the given public keys (SPKI DER, base64). */
export function verifyEnvelope(envelope, publicKeys) {
  return publicKeys.some((key) => {
    try {
      const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
      return verify(null, Buffer.from(envelope.signed, "utf8"), publicKey, Buffer.from(envelope.signature, "base64"));
    } catch {
      return false;
    }
  });
}

export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "der", type: "spki" },
    privateKeyEncoding: { format: "der", type: "pkcs8" },
  });
  return {
    publicKey: publicKey.toString("base64"),
    privateKey: privateKey.toString("base64"),
  };
}
