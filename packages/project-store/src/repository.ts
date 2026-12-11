import type { ItemKey } from "./keys.js";
import { keyString } from "./keys.js";

export type ConditionScalar = string | number | boolean | null;
export type WriteCondition = { kind: "NOT_EXISTS" } | { kind: "MATCH"; expected: Readonly<Record<string, ConditionScalar>> };
export interface StoredItem extends ItemKey { entityType: string; payload: unknown; [field: string]: unknown }
export interface PlannedPut { item: StoredItem; condition: WriteCondition }
export interface PlannedCheck { key: ItemKey; expected: Readonly<Record<string, ConditionScalar>> }
export interface TransactionPlan { puts: readonly PlannedPut[]; checks: readonly PlannedCheck[] }
export type ExecuteResult = { ok: true } | { ok: false; reason: "CONDITION_FAILED" | "RETRYABLE" };
export interface AtomicRepository {
  get(key: ItemKey): Promise<StoredItem | undefined>;
  getMany(keys: readonly ItemKey[]): Promise<readonly (StoredItem | undefined)[]>;
  execute(plan: TransactionPlan): Promise<ExecuteResult>;
}

function matches(item: StoredItem | undefined, expected: Readonly<Record<string, ConditionScalar>>): boolean {
  return item !== undefined && Object.entries(expected).every(([field, value]) => item[field] === value);
}

export class InMemoryRepository implements AtomicRepository {
  readonly #items = new Map<string, StoredItem>();
  async get(key: ItemKey): Promise<StoredItem | undefined> { const item = this.#items.get(keyString(key)); return item === undefined ? undefined : structuredClone(item); }
  async getMany(keys: readonly ItemKey[]): Promise<readonly (StoredItem | undefined)[]> { return Promise.all(keys.map((key) => this.get(key))); }
  async execute(plan: TransactionPlan): Promise<ExecuteResult> {
    if (plan.puts.length + plan.checks.length > 100) throw new RangeError("transaction exceeds 100 actions");
    for (const check of plan.checks) if (!matches(this.#items.get(keyString(check.key)), check.expected)) return { ok: false, reason: "CONDITION_FAILED" };
    for (const put of plan.puts) {
      const existing = this.#items.get(keyString(put.item));
      if (put.condition.kind === "NOT_EXISTS" ? existing !== undefined : !matches(existing, put.condition.expected)) return { ok: false, reason: "CONDITION_FAILED" };
    }
    for (const put of plan.puts) this.#items.set(keyString(put.item), structuredClone(put.item));
    return { ok: true };
  }
  snapshot(): readonly StoredItem[] {
    return [...this.#items.values()].map((item) => structuredClone(item)).sort((left, right) => keyString(left).localeCompare(keyString(right)));
  }
  expireTtl(nowEpochSeconds: number): void {
    for (const [key, value] of this.#items) {
      if (typeof value.ttl === "number" && value.ttl <= nowEpochSeconds) this.#items.delete(key);
    }
  }
}
