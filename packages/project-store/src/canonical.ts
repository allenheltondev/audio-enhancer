import { createHash, timingSafeEqual } from "node:crypto";

function canonicalValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON forbids non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalValue(item)}`).join(",")}}`;
  }
  throw new TypeError(`canonical JSON forbids ${typeof value}`);
}

export function canonicalJson(value: unknown): string { return canonicalValue(value); }
export function sha256(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
export function canonicalHash(value: unknown): string { return sha256(canonicalJson(value)); }
export function ownerSubHash(ownerSub: string): string { return sha256(ownerSub); }
export function equalOwner(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(ownerSubHash(left), "hex"), Buffer.from(ownerSubHash(right), "hex"));
}
export function immutableRequestHash(principalSub: string, mutation: Record<string, unknown>): string {
  const { requestId: _requestId, ...immutableMutation } = mutation;
  return canonicalHash({ principalSub, mutation: immutableMutation });
}
