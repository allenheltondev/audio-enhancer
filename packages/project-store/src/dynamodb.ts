import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactGetCommand, TransactWriteCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import type { ItemKey } from "./keys.js";
import type { AtomicRepository, ConditionScalar, StoredItem, TransactionPlan, WriteCondition } from "./repository.js";

function expression(expected: Readonly<Record<string, ConditionScalar>>): { ConditionExpression: string; ExpressionAttributeNames: Record<string, string>; ExpressionAttributeValues: Record<string, ConditionScalar> } {
  const entries = Object.entries(expected);
  return {
    ConditionExpression: entries.map((_, index) => `#f${index} = :v${index}`).join(" AND "),
    ExpressionAttributeNames: Object.fromEntries(entries.map(([field], index) => [`#f${index}`, field])),
    ExpressionAttributeValues: Object.fromEntries(entries.map(([, value], index) => [`:v${index}`, value])),
  };
}
function putCondition(condition: WriteCondition): Partial<NonNullable<NonNullable<TransactWriteCommandInput["TransactItems"]>[number]["Put"]>> {
  return condition.kind === "NOT_EXISTS"
    ? { ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" }
    : expression(condition.expected);
}

export class DynamoDbRepository implements AtomicRepository {
  readonly #client: DynamoDBDocumentClient;
  constructor(readonly tableName: string, client?: DynamoDBDocumentClient) {
    this.#client = client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  }
  async get(key: ItemKey): Promise<StoredItem | undefined> {
    const result = await this.#client.send(new GetCommand({ TableName: this.tableName, Key: key, ConsistentRead: true }));
    return result.Item as StoredItem | undefined;
  }
  async getMany(keys: readonly ItemKey[]): Promise<readonly (StoredItem | undefined)[]> {
    if (keys.length === 0) return [];
    if (keys.length > 100) throw new RangeError("transactional read exceeds 100 actions");
    const result = await this.#client.send(new TransactGetCommand({
      TransactItems: keys.map((Key) => ({ Get: { TableName: this.tableName, Key } })),
    }));
    return (result.Responses ?? []).map((response) => response.Item as StoredItem | undefined);
  }
  async execute(plan: TransactionPlan): Promise<import("./repository.js").ExecuteResult> {
    if (plan.puts.length + plan.checks.length > 100) throw new RangeError("transaction exceeds 100 actions");
    const TransactItems: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      ...plan.checks.map((check) => ({ ConditionCheck: { TableName: this.tableName, Key: check.key, ...expression(check.expected) } })),
      ...plan.puts.map((put) => ({ Put: { TableName: this.tableName, Item: put.item, ...putCondition(put.condition) } })),
    ];
    try {
      await this.#client.send(new TransactWriteCommand({ TransactItems }));
      return { ok: true };
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionCanceledException") {
        const reasons = (error as Error & { CancellationReasons?: readonly { Code?: string }[] }).CancellationReasons ?? [];
        const codes = reasons.map((reason) => reason.Code).filter((code): code is string => code !== undefined && code !== "None");
        if (codes.length > 0 && codes.every((code) => code === "ConditionalCheckFailed")) return { ok: false, reason: "CONDITION_FAILED" };
        return { ok: false, reason: "RETRYABLE" };
      }
      throw error;
    }
  }
}
