import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compareBuild,
  decideUpdate,
  parsePayloadMeta,
  verifyManifest,
  type UpdateManifest,
} from "../src/main/update-manifest.js";

function makeKeyPair(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return { publicKeyBase64: der.toString("base64"), privateKey };
}

function sampleManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  return {
    schema: 1,
    channel: "stable",
    version: "0.21.0",
    build: "20261220093012",
    commit: "160b29f4",
    base: "a41c09de",
    minShell: 1,
    payload: {
      url: "https://github.com/wukong988/suduo/releases/download/v0.21.0/suduo-payload-20261220093012.zip",
      size: 6_812_345,
      sha256: "a".repeat(64),
    },
    notesUrl: "https://github.com/wukong988/suduo/releases/tag/v0.21.0",
    ...overrides,
  };
}

function signEnvelope(signedText: string, privateKey: KeyObject): string {
  const signature = sign(null, Buffer.from(signedText, "utf8"), privateKey).toString("base64");
  return JSON.stringify({ signed: signedText, signature });
}

describe("parsePayloadMeta", () => {
  const valid = {
    schema: 1,
    version: "0.21.0",
    build: "20261220093012",
    commit: "160b29f4",
    base: "a41c09de",
    minShell: 1,
  };

  it("合格的 payload.json 原样解析", () => {
    expect(parsePayloadMeta(JSON.stringify(valid))).toEqual(valid);
  });

  it("非 JSON、非对象、schema 不为 1、build 不是 14 位数字或字段类型不对时返回 null", () => {
    expect(parsePayloadMeta("{oops")).toBeNull();
    expect(parsePayloadMeta("[]")).toBeNull();
    expect(parsePayloadMeta("null")).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, schema: 2 }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, build: "20261220" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, build: "2026122009301a" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, version: "" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, version: 21 }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, commit: "" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, base: "" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, minShell: "1" }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, minShell: 1.5 }))).toBeNull();
    expect(parsePayloadMeta(JSON.stringify({ ...valid, minShell: 0 }))).toBeNull();
  });
});

describe("verifyManifest", () => {
  it("有效签名且字段与通道匹配时通过；多把公钥里任意一把匹配即通过", () => {
    const first = makeKeyPair();
    const second = makeKeyPair();
    const manifest = sampleManifest();
    const text = signEnvelope(JSON.stringify(manifest), second.privateKey);

    expect(verifyManifest(text, [first.publicKeyBase64, second.publicKeyBase64], "stable")).toEqual({
      ok: true,
      manifest,
    });
    expect(verifyManifest(text, ["not-a-valid-key!!!", second.publicKeyBase64], null)).toEqual({
      ok: true,
      manifest,
    });
  });

  it("外层不是 JSON 或缺少 signed / signature 字段 → malformed", () => {
    const key = makeKeyPair();
    expect(verifyManifest("{not-json", [key.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyManifest("[]", [key.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyManifest(JSON.stringify({ signed: "{}" }), [key.publicKeyBase64], "stable")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyManifest(JSON.stringify({ signature: "AAAA" }), [key.publicKeyBase64], "stable")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(verifyManifest(JSON.stringify({ signed: 123, signature: "AAAA" }), [key.publicKeyBase64], "stable")).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("改 signed 一个字符、换一把钥匙、signature 不是 base64、publicKeys 为空或公钥格式坏 → signature", () => {
    const keyA = makeKeyPair();
    const keyB = makeKeyPair();
    const manifest = sampleManifest();
    const signedText = JSON.stringify(manifest);
    const validEnvelope = signEnvelope(signedText, keyA.privateKey);

    // 改 signed 一个字符
    const parsed = JSON.parse(validEnvelope) as { signed: string; signature: string };
    const tampered = JSON.stringify({
      signed: parsed.signed.replace("0.21.0", "0.21.1"),
      signature: parsed.signature,
    });
    expect(verifyManifest(tampered, [keyA.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "signature" });

    // 换一把钥匙
    expect(verifyManifest(validEnvelope, [keyB.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "signature" });

    // signature 不是 base64
    expect(
      verifyManifest(JSON.stringify({ signed: signedText, signature: "not!base64@@@" }), [keyA.publicKeyBase64], "stable"),
    ).toEqual({ ok: false, reason: "signature" });

    // publicKeys 为空
    expect(verifyManifest(validEnvelope, [], "stable")).toEqual({ ok: false, reason: "signature" });

    // 公钥格式坏（不能抛异常）
    expect(verifyManifest(validEnvelope, ["!!!", Buffer.from("short").toString("base64")], "stable")).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("先验签后解析：未签名的非法 signed 内容返回 signature 而不是 schema", () => {
    const key = makeKeyPair();
    const text = JSON.stringify({ signed: "{not valid json at all", signature: Buffer.alloc(64).toString("base64") });
    expect(verifyManifest(text, [key.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "signature" });
  });

  it("验签通过但 signed 字段不合格（非 JSON、schema、build、http 地址、size、sha256 等）→ schema", () => {
    const key = makeKeyPair();
    const check = (signedText: string, allowInsecureUrl?: boolean) =>
      verifyManifest(
        signEnvelope(signedText, key.privateKey),
        [key.publicKeyBase64],
        null,
        allowInsecureUrl === undefined ? undefined : { allowInsecureUrl },
      );

    expect(check("{not-json")).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), schema: 2 }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), build: "20261220" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), channel: "nightly" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: 42 }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: "" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: "not-a-url" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: "javascript:alert(1)" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: "file:///etc/passwd" }))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify({ ...sampleManifest(), notesUrl: "mailto:test@example.com" }))).toEqual({ ok: false, reason: "schema" });

    // notesUrl 默认只允许 https，allowInsecureUrl=true 时允许任意主机名的 http
    const httpNotes = sampleManifest({ notesUrl: "http://example.com/releases/v0.21.0" });
    expect(check(JSON.stringify(httpNotes))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify(httpNotes), true)).toEqual({ ok: true, manifest: httpNotes });
    // allowInsecureUrl=true 下非 http/https 协议的 notesUrl 仍然拒绝
    expect(check(JSON.stringify(sampleManifest({ notesUrl: "javascript:alert(1)" })), true)).toEqual({
      ok: false,
      reason: "schema",
    });

    // http 地址默认拒绝
    const httpLocal = sampleManifest({
      payload: { url: "http://127.0.0.1:8799/payload.zip", size: 100, sha256: "b".repeat(64) },
    });
    expect(check(JSON.stringify(httpLocal))).toEqual({ ok: false, reason: "schema" });
    expect(check(JSON.stringify(httpLocal), true)).toEqual({ ok: true, manifest: httpLocal });

    const httpLocalhost = sampleManifest({
      payload: { url: "http://localhost:8799/payload.zip", size: 100, sha256: "b".repeat(64) },
    });
    expect(check(JSON.stringify(httpLocalhost), true)).toEqual({ ok: true, manifest: httpLocalhost });

    // 即使 allowInsecureUrl=true 也不接受非本机 http
    const httpRemote = sampleManifest({
      payload: { url: "http://example.com/payload.zip", size: 100, sha256: "b".repeat(64) },
    });
    expect(check(JSON.stringify(httpRemote), true)).toEqual({ ok: false, reason: "schema" });

    // size 与 sha256 校验
    expect(
      check(JSON.stringify(sampleManifest({ payload: { url: "https://example.com/a.zip", size: 0, sha256: "a".repeat(64) } }))),
    ).toEqual({ ok: false, reason: "schema" });
    expect(
      check(JSON.stringify(sampleManifest({ payload: { url: "https://example.com/a.zip", size: 1.5, sha256: "a".repeat(64) } }))),
    ).toEqual({ ok: false, reason: "schema" });
    expect(
      check(JSON.stringify(sampleManifest({ payload: { url: "https://example.com/a.zip", size: 10, sha256: "z".repeat(64) } }))),
    ).toEqual({ ok: false, reason: "schema" });
    expect(
      check(JSON.stringify(sampleManifest({ payload: { url: "https://example.com/a.zip", size: 10, sha256: "a".repeat(63) } }))),
    ).toEqual({ ok: false, reason: "schema" });
  });

  it("通道不符 → channel；expectedChannel 为 null 时不限制通道", () => {
    const key = makeKeyPair();
    const preview = sampleManifest({ channel: "preview" });
    const text = signEnvelope(JSON.stringify(preview), key.privateKey);
    expect(verifyManifest(text, [key.publicKeyBase64], "stable")).toEqual({ ok: false, reason: "channel" });
    expect(verifyManifest(text, [key.publicKeyBase64], "preview")).toEqual({ ok: true, manifest: preview });
    expect(verifyManifest(text, [key.publicKeyBase64], null)).toEqual({ ok: true, manifest: preview });
  });
});

describe("compareBuild 与 decideUpdate", () => {
  it("compareBuild 按 14 位数值比较", () => {
    expect(compareBuild("20261220093012", "20261220093013")).toBeLessThan(0);
    expect(compareBuild("20261220093012", "20261220093012")).toBe(0);
    expect(compareBuild("20261221000000", "20261220235959")).toBeGreaterThan(0);
  });

  it("decideUpdate 覆盖每个分支", () => {
    const manifest = sampleManifest({ build: "20261220093012", base: "base-1", minShell: 2 });

    // 同构建或更旧 → none
    expect(
      decideUpdate({ manifest, currentBuild: "20261220093012", installedBase: "base-1", shellLevel: 2, failedBuilds: [] }),
    ).toBe("none");
    expect(
      decideUpdate({ manifest, currentBuild: "20261220093013", installedBase: "base-1", shellLevel: 2, failedBuilds: [] }),
    ).toBe("none");

    // 在 failedBuilds 里 → none
    expect(
      decideUpdate({
        manifest,
        currentBuild: "20261220093011",
        installedBase: "base-1",
        shellLevel: 2,
        failedBuilds: ["20261220093012"],
      }),
    ).toBe("none");

    // currentBuild 为 null 当作更旧 → 按底座判断
    expect(
      decideUpdate({ manifest, currentBuild: null, installedBase: "base-1", shellLevel: 2, failedBuilds: [] }),
    ).toBe("hot");
    expect(
      decideUpdate({ manifest, currentBuild: null, installedBase: "base-1", shellLevel: 1, failedBuilds: [] }),
    ).toBe("full");

    // 更新，base 相同且 minShell <= shellLevel → hot
    expect(
      decideUpdate({ manifest, currentBuild: "20261220093011", installedBase: "base-1", shellLevel: 3, failedBuilds: [] }),
    ).toBe("hot");

    // base 不同 → full
    expect(
      decideUpdate({ manifest, currentBuild: "20261220093011", installedBase: "base-2", shellLevel: 3, failedBuilds: [] }),
    ).toBe("full");

    // minShell 高于 shellLevel → full
    expect(
      decideUpdate({ manifest, currentBuild: "20261220093011", installedBase: "base-1", shellLevel: 1, failedBuilds: [] }),
    ).toBe("full");
  });
});
