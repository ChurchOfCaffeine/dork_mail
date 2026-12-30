import { Logger } from "@aws-lambda-powertools/logger";
import { getParameter } from "@aws-lambda-powertools/parameters/ssm";
import { QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { sendNotification, WebPushError } from "web-push";
import type { StoredEmail } from "@dork-mail/shared";
import { accountIdFor, emailIdFor } from "../jmap/ids";

const logger = new Logger({ serviceName: "email-ingest" });
const TableName = process.env.TABLE_NAME!;

export async function notifyInbox(ddb: DynamoDBDocumentClient, mailbox: string, email: StoredEmail) {
  const pk = `user#${mailbox}`;
  const { Items } = await ddb.send(new QueryCommand({
    TableName,
    ConsistentRead: true,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :refresh)",
    FilterExpression: "attribute_exists(#push) AND expiresAt > :now",
    ProjectionExpression: "sk, #push",
    ExpressionAttributeNames: { "#push": "push" },
    ExpressionAttributeValues: { ":pk": pk, ":refresh": "refresh#", ":now": Math.floor(Date.now() / 1000) },
  }));
  if (!Items?.length) return;

  const privateKey = await getParameter(process.env.VAPID_PRIVATE_PARAM!, { decrypt: true, maxAge: 3600 });
  if (!privateKey) throw new Error("Missing VAPID private key");
  const vapidDetails = { subject: process.env.WEB_ORIGIN!, publicKey: process.env.VAPID_PUBLIC_KEY!, privateKey };
  const message = { id: emailIdFor(email.sk), owner: accountIdFor(mailbox) };
  const sender = (email.from.name || email.from.address).slice(0, 100);
  const subject = email.subject.trim().slice(0, 160) || "(no subject)";
  const devices = new Map(Items.map(item => [item.push.endpoint, item]));
  await Promise.all([...devices.values()].map(async ({ sk, push }) => {
    const payload = push.previews ? { ...message, title: sender, body: `Subject: ${subject}` } : message;
    try {
      await sendNotification(push, JSON.stringify(payload), { vapidDetails, TTL: 3600, timeout: 5000 });
    } catch (err) {
      const status = err instanceof WebPushError ? err.statusCode : undefined;
      if (status !== 404 && status !== 410) {
        logger.warn("Push delivery failed", { status });
        return;
      }
      await ddb.send(new UpdateCommand({
        TableName,
        Key: { pk, sk },
        UpdateExpression: "REMOVE #push",
        ConditionExpression: "#push.endpoint = :endpoint",
        ExpressionAttributeNames: { "#push": "push" },
        ExpressionAttributeValues: { ":endpoint": push.endpoint },
      }));
    }
  }));
}
