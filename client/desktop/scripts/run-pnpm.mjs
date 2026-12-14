// Shared helper for desktop build scripts to run pnpm commands in client/.
import { spawnSync } from "node:child_process";
import { clientRoot } from "./fetch-assets.mjs";

export function runPnpm(args, { cwd = clientRoot } = {}) {
  const execPath = process.env["npm_execpath"];
  const result =
    execPath && /pnpm/i.test(execPath) && /\.(c|m)?js$/i.test(execPath)
      ? spawnSync(process.execPath, [execPath, ...args], { cwd, stdio: "inherit" })
      : spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, {
          cwd,
          stdio: "inherit",
          shell: process.platform === "win32",
        });
  if (result.status !== 0) throw new Error(`pnpm ${args.join(" ")} failed`);
}
