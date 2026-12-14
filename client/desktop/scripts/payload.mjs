// Packs the hot-update business payload into a deterministic zip and optionally writes a signed update manifest.
//   node desktop/scripts/payload.mjs [--skip-build] [--channel stable|preview --base-url <url> [--notes-url <url>]] [--out <dir>]
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clientRoot } from "./fetch-assets.mjs";
import { buildManifest, payloadMeta, readShellPublicKeys, signManifest, verifyEnvelope, zipPayload } from "./payload-lib.mjs";
import { runPnpm } from "./run-pnpm.mjs";
import { buildPayload } from "./stage.mjs";

const DEFAULT_NOTES_URL = "https://github.com/wukong988/suduo-workbench/releases";
const DEFAULT_OUT_DIR = join(clientRoot, "dist-payload");
const PAYLOAD_WORK_DIR = join(clientRoot, ".build", "payload");

/** Parses and validates CLI arguments and required signing environment variables. */
export function parsePayloadArgs(argv, env = process.env) {
  let skipBuild = false;
  let channel;
  let baseUrl;
  let notesUrl;
  let outDir = DEFAULT_OUT_DIR;

  const takeValue = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--channel") {
      channel = takeValue(arg, i);
      i += 1;
    } else if (arg === "--base-url") {
      baseUrl = takeValue(arg, i);
      i += 1;
    } else if (arg === "--notes-url") {
      notesUrl = takeValue(arg, i);
      i += 1;
    } else if (arg === "--out") {
      outDir = resolve(takeValue(arg, i));
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  let signingKey;
  if (channel !== undefined) {
    if (channel !== "stable" && channel !== "preview") {
      throw new Error(`Invalid --channel "${channel}": expected "stable" or "preview"`);
    }
    if (!baseUrl || baseUrl.trim() === "") {
      throw new Error("Missing --base-url: required when --channel is specified");
    }
    const rawKey = env["SUDUO_UPDATE_SIGNING_KEY"];
    if (!rawKey || rawKey.trim() === "") {
      throw new Error("Missing SUDUO_UPDATE_SIGNING_KEY environment variable: required when --channel is specified");
    }
    signingKey = rawKey.trim();
  }

  return {
    skipBuild,
    channel,
    baseUrl: baseUrl !== undefined ? baseUrl.trim().replace(/\/+$/u, "") : undefined,
    notesUrl: notesUrl !== undefined ? notesUrl.trim() : DEFAULT_NOTES_URL,
    outDir,
    signingKey,
  };
}

function cleanPayloadOutput(outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const entry of readdirSync(outDir)) {
    if (/^suduo-payload-.*\.zip$/u.test(entry) || entry === "suduo-update.json") {
      rmSync(join(outDir, entry), { force: true });
    }
  }
}

export async function packPayload(options, env = process.env) {
  if (!options.skipBuild) runPnpm(["run", "build"]);

  rmSync(PAYLOAD_WORK_DIR, { recursive: true, force: true });
  const meta = payloadMeta({ clientRoot, env });
  await buildPayload(PAYLOAD_WORK_DIR, meta);

  const zipBytes = zipPayload(PAYLOAD_WORK_DIR);
  const size = zipBytes.byteLength;
  const sha256 = createHash("sha256").update(zipBytes).digest("hex");

  cleanPayloadOutput(options.outDir);
  const zipFileName = `suduo-payload-${meta.build}.zip`;
  const zipPath = join(options.outDir, zipFileName);
  writeFileSync(zipPath, zipBytes);

  let manifestPath;
  if (options.channel !== undefined) {
    const manifest = buildManifest({
      meta,
      channel: options.channel,
      payload: {
        url: `${options.baseUrl}/${zipFileName}`,
        size,
        sha256,
      },
      notesUrl: options.notesUrl,
    });
    const envelope = signManifest(manifest, options.signingKey);
    // Installed apps only accept manifests signed with a key they ship: publishing one signed with anything else
    // would make every client report a bad signature. Fail here, before anything is uploaded.
    if (!verifyEnvelope(envelope, readShellPublicKeys(clientRoot))) {
      throw new Error(
        "SUDUO_UPDATE_SIGNING_KEY does not match any public key in desktop/src/main/update-keys.ts; installed apps would reject this manifest.",
      );
    }
    manifestPath = join(options.outDir, "suduo-update.json");
    writeFileSync(manifestPath, JSON.stringify(envelope) + "\n");
  }

  return { zipPath, manifestPath, size, sha256, meta };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parsePayloadArgs(process.argv.slice(2), process.env);
    const result = await packPayload(options, process.env);
    console.log(`zip:      ${result.zipPath}`);
    console.log(`size:     ${result.size}`);
    console.log(`sha256:   ${result.sha256}`);
    console.log(`version:  ${result.meta.version}`);
    console.log(`build:    ${result.meta.build}`);
    console.log(`commit:   ${result.meta.commit}`);
    console.log(`base:     ${result.meta.base}`);
    console.log(`minShell: ${result.meta.minShell}`);
    if (result.manifestPath) {
      console.log(`manifest: ${result.manifestPath}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
