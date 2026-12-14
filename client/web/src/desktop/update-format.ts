const BYTES_PER_MB = 1024 * 1024;

/** 把更新包大小格式化为带一位小数的 MB（如 `6.8 MB`）；缺失或非正数时返回 null。 */
export function formatUpdateSize(sizeBytes: number | undefined): string | null {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  return `${(sizeBytes / BYTES_PER_MB).toFixed(1)} MB`;
}

/** 把 14 位 UTC 构建号（`YYYYMMDDHHmmss`）按位切开成 `YYYY-MM-DD HH:mm`，不做本地时区换算。 */
export function formatBuildTime(build: string | undefined): string | null {
  if (build === undefined || build.length === 0) return null;
  if (!/^\d{14}$/u.test(build)) return build;
  return `${build.slice(0, 4)}-${build.slice(4, 6)}-${build.slice(6, 8)} ${build.slice(8, 10)}:${build.slice(10, 12)}`;
}
