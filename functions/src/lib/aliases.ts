import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import type { Alias, AliasPublic } from "@dork-mail/shared";

/** Lookup item, read by ingest and send to resolve an address. */
export const aliasKey = (address: string) => ({ pk: `alias#${address}`, sk: "alias" });
/** Index item under the owner, queried to list a user's aliases. */
export const ownerAliasKey = (owner: string, address: string) => ({ pk: `user#${owner}`, sk: `alias#${address}` });

export function toPublic(a: Alias): AliasPublic {
  const { pk, sk, ...rest } = a;
  return rest;
}

export async function getAlias(ddb: DynamoDBDocumentClient, table: string, address: string): Promise<Alias | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: table, Key: aliasKey(address) }));
  return res.Item as Alias | undefined;
}

/** An owner's aliases, read from their index items. */
export async function listOwnerAliases(ddb: DynamoDBDocumentClient, table: string, owner: string): Promise<Alias[]> {
  const aliases: Alias[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `user#${owner}`, ":prefix": "alias#" },
      ExclusiveStartKey: startKey,
    }));
    aliases.push(...(res.Items ?? []) as Alias[]);
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  // Deleting an alias removes its index item, so this only guards against a half-finished write.
  return aliases.filter(a => !a.deletedAt);
}

export type TransactItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

/**
 * Runs a write transaction. Returns null on success, or the `conflict` message
 * of the first item whose condition failed.
 */
export async function transact(
  ddb: DynamoDBDocumentClient,
  items: { item: TransactItem; conflict: string }[],
): Promise<string | null> {
  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: items.map(i => i.item) }));
    return null;
  } catch (err) {
    if ((err as Error).name !== "TransactionCanceledException") throw err;
    const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
    const i = reasons.findIndex(r => r.Code === "ConditionalCheckFailed");
    if (i === -1) throw err;
    return items[i].conflict;
  }
}

/**
 * Applies the same SET/REMOVE to both of an alias's items, so they can't drift.
 * Returns false when the alias was deleted in the meantime.
 */
export async function updateAliasItems(
  ddb: DynamoDBDocumentClient,
  table: string,
  alias: Pick<Alias, "address" | "owner">,
  set: Record<string, unknown>,
  remove: string[] = [],
): Promise<boolean> {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets = Object.entries(set).map(([k, v], i) => {
    names[`#s${i}`] = k;
    values[`:s${i}`] = v;
    return `#s${i} = :s${i}`;
  });
  const removes = remove.map((k, i) => {
    names[`#r${i}`] = k;
    return `#r${i}`;
  });
  if (!sets.length && !removes.length) return true;
  const expression = [sets.length ? `SET ${sets.join(", ")}` : "", removes.length ? `REMOVE ${removes.join(", ")}` : ""].join(" ").trim();
  const update = (key: { pk: string; sk: string }): TransactItem => ({
    Update: {
      TableName: table,
      Key: key,
      UpdateExpression: expression,
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
    },
  });
  const failed = await transact(ddb, [
    { item: update(aliasKey(alias.address)), conflict: "gone" },
    { item: update(ownerAliasKey(alias.owner, alias.address)), conflict: "gone" },
  ]);
  return !failed;
}
