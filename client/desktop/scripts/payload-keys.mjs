// Generates an Ed25519 key pair for signing hot-update manifests.
//   node desktop/scripts/payload-keys.mjs --private-out <file>
// Writes the PKCS#8 DER base64 private key to <file> (mode 0600, refusing to overwrite) and prints only the SPKI DER
// base64 public key to stdout.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPair } from "./payload-lib.mjs";

export function parseKeyArgs(argv) {
  let privateOut;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--private-out") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--") || value.trim() === "") {
        throw new Error("Missing value for --private-out");
      }
      privateOut = resolve(value);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!privateOut) {
    throw new Error("Missing required --private-out <file> argument");
  }
  return { privateOut };
}

export function writeKeyPair(privateOut) {
  mkdirSync(dirname(privateOut), { recursive: true });
  const { publicKey, privateKey } = generateKeyPair();
  try {
    writeFileSync(privateOut, privateKey + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing private key file: ${privateOut}`, { cause: error });
    }
    throw error;
  }
  chmodSync(privateOut, 0o600);
  return { publicKey, privateOut };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { privateOut } = parseKeyArgs(process.argv.slice(2));
    const { publicKey } = writeKeyPair(privateOut);
    process.stdout.write(publicKey + "\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
