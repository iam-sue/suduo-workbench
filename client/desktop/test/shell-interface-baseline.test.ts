import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DESKTOP_SHELL_LEVEL } from "@suduo/client-contracts";

interface ShellInterfaceBaseline {
  shellLevel: number;
  bridge: string[];
  serverEnv: {
    set: string[];
    passThrough: string[];
  };
}

const BASELINE_PATH = fileURLToPath(new URL("./shell-interface-baseline.json", import.meta.url));
const PRELOAD_PATH = fileURLToPath(new URL("../src/preload/index.ts", import.meta.url));
const ENVIRONMENT_PATH = fileURLToPath(new URL("../src/main/environment.ts", import.meta.url));

/** 去掉源码里的单行与块注释（保留字符串字面量原样，防止正则误匹配注释内容）。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|(["'`])(?:\\.|(?!\1)[\s\S])*\1/g, (match, quote?: string) =>
    quote !== undefined ? match : " ",
  );
}

/** 从 preload/index.ts 提取 `const desktop: SuDuoDesktopBridge = { ... }` 的顶层方法名（排序）。 */
function extractBridgeMethods(source: string): string[] {
  const cleaned = stripComments(source);
  const startMatch = /const\s+desktop\s*:\s*SuDuoDesktopBridge\s*=\s*\{/.exec(cleaned);
  if (startMatch === null) {
    throw new Error(`未在 ${PRELOAD_PATH} 中找到 "const desktop: SuDuoDesktopBridge = {"`);
  }

  const openBraceIndex = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  let topLevel = "";
  let closed = false;

  for (let i = openBraceIndex; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === "{") {
      depth += 1;
      if (depth === 1) continue;
      if (depth === 2) topLevel += " ";
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        closed = true;
        break;
      }
      continue;
    }
    if (depth === 1) {
      topLevel += ch;
    }
  }

  if (!closed) {
    throw new Error(`未能在 ${PRELOAD_PATH} 中找到 desktop 对象字面量的结束大括号`);
  }

  const names = new Set<string>();
  const propPattern = /(?:^|[,;\n])\s*([A-Za-z_$][\w$]*)\s*(?::|\()/g;
  for (const match of topLevel.matchAll(propPattern)) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

/** 从 main/environment.ts 提取外壳写入本机服务的 SUDUO_* 变量名与 PASS_THROUGH_SUDUO_KEYS（各自排序）。 */
function extractServerEnv(source: string): { set: string[]; passThrough: string[] } {
  const cleaned = stripComments(source);

  const setNames = new Set<string>();
  for (const match of cleaned.matchAll(/\benv\[["'](SUDUO_[A-Z0-9_]+)["']\]\s*=/g)) {
    const name = match[1];
    if (name !== undefined) setNames.add(name);
  }

  const passThroughMatch = /\bPASS_THROUGH_SUDUO_KEYS\s*=\s*new\s+Set\(\s*\[([\s\S]*?)\]\s*\)/.exec(cleaned);
  if (passThroughMatch === null) {
    throw new Error(`未在 ${ENVIRONMENT_PATH} 中找到 PASS_THROUGH_SUDUO_KEYS 定义`);
  }
  const passThroughNames = new Set<string>();
  for (const match of passThroughMatch[1]!.matchAll(/["'](SUDUO_[A-Z0-9_]+)["']/g)) {
    const name = match[1];
    if (name !== undefined) passThroughNames.add(name);
  }

  return {
    set: [...setNames].sort(),
    passThrough: [...passThroughNames].sort(),
  };
}

describe("外壳与业务包接口基线（桌面应用热更新 §3.3）", () => {
  it("DESKTOP_SHELL_LEVEL、preload 桥方法与本机服务环境变量与基线一致", () => {
    const preloadSource = readFileSync(PRELOAD_PATH, "utf8");
    const envSource = readFileSync(ENVIRONMENT_PATH, "utf8");
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as ShellInterfaceBaseline;

    const bridge = extractBridgeMethods(preloadSource);
    const serverEnv = extractServerEnv(envSource);

    // 防止源码写法改变导致正则悄悄失效、提取出空数组。
    expect(bridge.length, `未能从 ${PRELOAD_PATH} 提取出任何 SuDuoDesktopBridge 方法名`).toBeGreaterThan(0);
    expect(serverEnv.set.length, `未能从 ${ENVIRONMENT_PATH} 提取出任何 env["SUDUO_*"] 赋值`).toBeGreaterThan(0);
    expect(serverEnv.passThrough.length, `未能从 ${ENVIRONMENT_PATH} 提取出任何 PASS_THROUGH_SUDUO_KEYS`).toBeGreaterThan(0);

    const actual: ShellInterfaceBaseline = {
      shellLevel: DESKTOP_SHELL_LEVEL,
      bridge,
      serverEnv,
    };

    const failureHint = [
      "外壳与业务包之间的接口变了。",
      "新增的能力业务包没有它也能工作 → 只更新基线；",
      "业务包必须依赖它 → 把 DESKTOP_SHELL_LEVEL 和 PAYLOAD_MIN_SHELL_LEVEL 一起加一，再更新基线。",
      `基线文件：client/desktop/test/shell-interface-baseline.json（${BASELINE_PATH}）`,
    ].join("\n");

    expect(actual, failureHint).toEqual(baseline);
  });
});
