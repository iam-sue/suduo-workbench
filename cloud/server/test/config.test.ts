import { expect, it } from "vitest";
import {
  REQUIREMENTS_SERVICE_MAX_ACTIVE_ATTACHMENTS_PER_REQUIREMENT,
} from "@suduo/cloud-contracts";
import { loadConfig } from "../src/config.js";

const REQUIRED_ENVIRONMENT: NodeJS.ProcessEnv = {
  REQUIREMENTS_DATABASE_URL: "postgresql://unused",
  REQUIREMENTS_AUTH_SECRET: "config-test-secret-at-least-thirty-two-characters",
  REQUIREMENTS_ATTACHMENT_ROOT: "/tmp/suduo-config-test",
};

it("默认活跃附件上限为契约规定的 100，并允许在上限内覆盖", () => {
  expect(loadConfig(REQUIRED_ENVIRONMENT).maxAttachmentsPerRequirement)
    .toBe(REQUIREMENTS_SERVICE_MAX_ACTIVE_ATTACHMENTS_PER_REQUIREMENT);
  expect(loadConfig({
    ...REQUIRED_ENVIRONMENT,
    REQUIREMENTS_MAX_ATTACHMENTS_PER_REQUIREMENT: "87",
  }).maxAttachmentsPerRequirement).toBe(87);
});

it("房间文件根目录缺省为附件根目录同级的 -rooms，可覆盖；不能与附件根目录重叠", () => {
  const defaults = loadConfig(REQUIRED_ENVIRONMENT);
  expect(defaults.roomFileRoot).toBe("/tmp/suduo-config-test-rooms");
  expect(defaults.allowedRoomFileExtensions?.has(".mp4")).toBe(true);
  expect(defaults.allowedRoomFileExtensions?.has(".mov")).toBe(true);
  expect(defaults.allowedRoomFileExtensions?.has(".exe")).toBe(false);
  expect(loadConfig({
    ...REQUIRED_ENVIRONMENT,
    REQUIREMENTS_ROOM_FILE_ROOT: "/srv/suduo/room-files",
    REQUIREMENTS_ALLOWED_ROOM_FILE_EXTENSIONS: "png, .MP4",
  })).toMatchObject({
    roomFileRoot: "/srv/suduo/room-files",
    allowedRoomFileExtensions: new Set([".png", ".mp4"]),
  });
  expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_ROOM_FILE_ROOT: "relative/rooms" }))
    .toThrow("REQUIREMENTS_ROOM_FILE_ROOT must be an absolute path");
  expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_ROOM_FILE_ROOT: "/tmp/suduo-config-test/rooms" }))
    .toThrow("must not be the same directory or contain each other");
  expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_ROOM_FILE_ROOT: "/tmp" }))
    .toThrow("must not be the same directory or contain each other");
  expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_ALLOWED_ROOM_FILE_EXTENSIONS: "bad ext" }))
    .toThrow("REQUIREMENTS_ALLOWED_ROOM_FILE_EXTENSIONS contains an invalid extension");
});

it("附件缺省允许的类型与房间文件同一份清单：压缩包、视频、日志都能传，可执行文件仍不行", () => {
  const defaults = loadConfig(REQUIRED_ENVIRONMENT);
  expect([...defaults.allowedAttachmentExtensions].toSorted()).toEqual([...(defaults.allowedRoomFileExtensions ?? [])].toSorted());
  for (const extension of [".zip", ".rar", ".7z", ".tgz", ".mp4", ".mov", ".log", ".yaml", ".heic", ".pdf", ".png"]) {
    expect(defaults.allowedAttachmentExtensions.has(extension), extension).toBe(true);
  }
  expect(defaults.allowedAttachmentExtensions.has(".exe")).toBe(false);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_ALLOWED_ATTACHMENT_EXTENSIONS: "pdf,.ZIP" }).allowedAttachmentExtensions)
    .toEqual(new Set([".pdf", ".zip"]));
});

it("运维凭据的专用密钥：base64 的正好 32 字节；没设或为空时不用（由登录密钥派生）；放开 HTTP 缺省 false（技术设计 K12 / K13）", () => {
  const defaults = loadConfig(REQUIRED_ENVIRONMENT);
  expect(defaults.opsSecretKey).toBeUndefined();
  expect(defaults.opsAllowHttp).toBe(false);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_SECRET_KEY: "  " }).opsSecretKey).toBeUndefined();

  const key = Buffer.alloc(32, 7);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_SECRET_KEY: key.toString("base64") }).opsSecretKey).toEqual(key);
  // openssl 不带填充 / base64url 写法也认。
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_SECRET_KEY: key.toString("base64url") }).opsSecretKey).toEqual(key);
  for (const bad of [Buffer.alloc(16, 1).toString("base64"), Buffer.alloc(48, 1).toString("base64"), "not base64 at all!", "短"]) {
    expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_SECRET_KEY: bad }), bad).toThrow(/REQUIREMENTS_OPS_SECRET_KEY must be 32 random bytes/u);
  }

  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_ALLOW_HTTP: "true" }).opsAllowHttp).toBe(true);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_ALLOW_HTTP: "false" }).opsAllowHttp).toBe(false);
  expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_OPS_ALLOW_HTTP: "yes" })).toThrow(/REQUIREMENTS_OPS_ALLOW_HTTP must be true or false/u);
});

it("信任反向代理来源地址（REQUIREMENTS_TRUST_PROXY）：缺省 false，true 等价 1 跳，支持正整数跳数，非法值报错", () => {
  expect(loadConfig(REQUIRED_ENVIRONMENT).trustProxy).toBe(false);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: "  " }).trustProxy).toBe(false);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: "false" }).trustProxy).toBe(false);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: "true" }).trustProxy).toBe(1);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: "1" }).trustProxy).toBe(1);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: "2" }).trustProxy).toBe(2);
  expect(loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: " 3 " }).trustProxy).toBe(3);
  for (const bad of ["0", "-1", "1.5", "yes", "abc", "+1"]) {
    expect(() => loadConfig({ ...REQUIRED_ENVIRONMENT, REQUIREMENTS_TRUST_PROXY: bad }), bad)
      .toThrow(/REQUIREMENTS_TRUST_PROXY must be false, true, or a positive integer/u);
  }
});
