import { createHash } from "node:crypto";

export class ContractError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

export function reject(message: string): never {
  throw new ContractError("invalid_input", message);
}

export function conflict(message: string): never {
  throw new ContractError("conflict", message, 409);
}

export function missing(message: string): never {
  throw new ContractError("not_found", message, 404);
}

export function object(
  value: unknown,
  path: string,
  allowed?: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    reject(`${path} 应为对象`);
  }
  const result = value as Record<string, unknown>;
  if (allowed) {
    for (const key of Object.keys(result)) {
      if (!allowed.includes(key)) {
        reject(`${path} 含未知字段 ${key}`);
      }
    }
  }
  return result;
}

export function list(
  value: unknown,
  path: string,
  min: number,
  max: number,
): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    reject(`${path} 应为长度在 ${min} 至 ${max} 之间的数组`);
  }
  return value;
}

export function real(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    reject(`${path} 应为 ${min} 至 ${max} 之间的有限数字`);
  }
  return value === 0 ? 0 : value;
}

export function integer(value: unknown, path: string, min: number, max: number): number {
  const result = real(value, path, min, max);
  if (!Number.isInteger(result)) {
    reject(`${path} 应为整数`);
  }
  return result;
}

export function id(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
    reject(`${path} 应为 1 至 64 位的标识`);
  }
  return value;
}

export function choose<T extends string>(value: unknown, path: string, options: readonly T[]): T {
  if (typeof value !== "string" || !options.includes(value as T)) {
    reject(`${path} 应为 ${options.join("、")} 之一`);
  }
  return value as T;
}

export function unique<T>(entries: readonly T[], identity: (entry: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = identity(entry);
    if (seen.has(key)) {
      reject(`${path} 重复标识 ${key}`);
    }
    seen.add(key);
  }
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  if (value !== undefined && (typeof value !== "number" || Number.isFinite(value))) {
    const json = JSON.stringify(value);
    if (json !== undefined) {
      return json;
    }
  }
  throw new TypeError("无法将该值写入规范 JSON");
}

export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
