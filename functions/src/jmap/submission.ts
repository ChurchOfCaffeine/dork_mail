import { createHash, randomUUID } from "node:crypto";
import { CopyObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import isEmail from "validator/lib/isEmail";
import type { Alias, Attachment, StoredEmail, User } from "@dork-mail/shared";
import { mailboxThreadKey, threadIdFor } from "../lib/mail-store";
import { countDelta, readState } from "../lib/mail-state";
import { MethodError, idsArg, resolveId, setError, type Args, type Ctx, type MethodResponse, type SetError } from "./context";
import { getItems } from "./email";
import { readBlob } from "./blobs";
import { buildMime, type MimeAttachment } from "./mime";
import { emailIdFor } from "./ids";
import { applyPatch, commitWrites, deleteOwnBodies, destroyItem, patchFields, updateItem, type Write } from "./set";
import { getAlias, listOwnerAliases, updateAliasItems } from "../lib/aliases";

const IDENTITY_ID = "default";
// Alias identities are "a" + the base64url address, so the id alone names the alias.
const ALIAS_ID_RE = /^a[A-Za-z0-9_-]+$/;
const aliasIdentityId = (address: string) => "a" + Buffer.from(address, "utf8").toString("base64url");
const aliasForIdentityId = (id: string) => ALIAS_ID_RE.test(id) ? Buffer.from(id.slice(1), "base64url").toString("utf8") : null;
const SUBMISSION_STATE = "0";
const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;

const safeFilename = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, "_");

interface Sent {
  submissionId: string;
  item: StoredEmail;
  fields: Record<string, unknown>;
}

/** Copies upload-backed attachments under attachments/, since uploads/ expires, and loads every attachment's bytes. */
async function settleAttachments(ctx: Ctx, item: StoredEmail): Promise<{ stored: Attachment[]; mime: MimeAttachment[] }> {
  const stored: Attachment[] = [];
  const mime: MimeAttachment[] = [];
  const prefix = `attachments/${ctx.accountId}/${randomUUID()}`;
  for (const [i, a] of (item.attachments ?? []).entries()) {
    let s3Key = a.s3Key;
    if (s3Key.startsWith("uploads/")) {
      s3Key = `${prefix}/${i}-${safeFilename(a.filename)}`;
      await ctx.s3.send(new CopyObjectCommand({
        Bucket: ctx.bucket,
        Key: s3Key,
        CopySource: `${ctx.bucket}/${encodeURIComponent(a.s3Key).replace(/%2F/g, "/")}`,
        ContentType: a.contentType,
        MetadataDirective: "REPLACE",
      }));
    }
    stored.push({ ...a, s3Key });
    mime.push({
      filename: a.filename,
      contentType: a.contentType,
      content: await readBlob(ctx, { kind: "s3", key: s3Key, type: a.contentType }),
      cid: a.contentId,
    });
  }
  return { stored, mime };
}

/** The caller's enabled alias at this address, if there is one. */
async function sendableAlias(ctx: Ctx, address: string): Promise<Alias | undefined> {
  const alias = await getAlias(ctx.ddb, ctx.table, address);
  return alias && alias.owner === ctx.email && alias.enabled && !alias.deletedAt ? alias : undefined;
}

/** The address an identity sends as, or null when it isn't one of the caller's. */
async function identityAddress(ctx: Ctx, identityId: unknown): Promise<string | null> {
  if (identityId === undefined || identityId === IDENTITY_ID) return ctx.email;
  const address = typeof identityId === "string" ? aliasForIdentityId(identityId) : null;
  return address && await sendableAlias(ctx, address) ? address : null;
}

async function send(ctx: Ctx, sub: Args): Promise<Sent | SetError> {
  const identity = await identityAddress(ctx, sub.identityId);
  if (!identity) return setError("invalidProperties", "Unknown identity", ["identityId"]);
  const emailId = resolveId(ctx, String(sub.emailId ?? ""));
  const item = (await getItems(ctx, [emailId], true)).get(emailId);
  if (!item) return setError("invalidProperties", "Email not found", ["emailId"]);
  // From has to be the identity's address: the account's own, or one of its enabled aliases.
  const fromAddress = item.from.address.toLowerCase().trim();
  if (fromAddress !== identity) {
    const allowed = sub.identityId === undefined && await sendableAlias(ctx, fromAddress);
    if (!allowed) return setError("forbiddenFrom", `Mail with this identity can only be sent from ${identity}`);
  }

  const envelope = sub.envelope as { rcptTo?: { email: string }[] } | null | undefined;
  const recipients = envelope?.rcptTo?.map(r => r.email)
    ?? [...item.to, ...(item.cc ?? []), ...(item.bcc ?? [])].map(a => a.address);
  if (!recipients.length) return setError("noRecipients");
  const invalid = recipients.filter(r => !isEmail(r));
  if (invalid.length) return { ...setError("invalidRecipients"), invalidRecipients: invalid } as SetError;

  const { stored, mime } = await settleAttachments(ctx, item);
  const raw = await buildMime(item, mime);
  if (raw.byteLength > MAX_MESSAGE_BYTES) return setError("tooLarge", "Message exceeds 40 MB");

  const res = await ctx.ses.send(new SendEmailCommand({
    FromEmailAddress: fromAddress,
    Destination: { ToAddresses: recipients },
    Content: { Raw: { Data: raw } },
    ConfigurationSetName: ctx.sesConfigSet,
  }));
  const sesMessageId = res.MessageId!;
  // SES replaces Message-ID with its own, and replies reference that one.
  const messageId = `${sesMessageId}@${ctx.sesMessageIdDomain}`;
  const sentRaw = await buildMime({ ...item, messageId }, mime);
  const rawKey = `raw/${ctx.accountId}/${sesMessageId}.eml`;
  await ctx.s3.send(new PutObjectCommand({ Bucket: ctx.bucket, Key: rawKey, Body: sentRaw, ContentType: "message/rfc822" }));

  const isRoot = !item.references?.length && !item.inReplyTo;
  const threadId = isRoot ? threadIdFor({ messageId }) : item.threadId ?? threadIdFor(item);
  return {
    submissionId: `S${sesMessageId}`,
    item,
    fields: {
      messageId,
      sesMessageId,
      rawKey,
      size: sentRaw.byteLength,
      attachments: stored.length ? stored : undefined,
      threadId,
      mailboxThread: mailboxThreadKey(ctx.email, threadId),
    },
  };
}

export async function submissionSet(ctx: Ctx, args: Args, callId: string): Promise<MethodResponse[]> {
  const create = (args.create ?? {}) as Record<string, Args>;
  const destroy = idsArg(args, "destroy", 100) ?? [];
  const created: Record<string, Args> = {};
  const notCreated: Record<string, SetError> = {};
  const sent = new Map<string, Sent>();

  for (const [cid, sub] of Object.entries(create)) {
    const result = await send(ctx, sub);
    if ("type" in result) { notCreated[cid] = result; continue; }
    sent.set(cid, result);
    ctx.createdIds.set(cid, result.submissionId);
    created[cid] = { id: result.submissionId, undoStatus: "final", sendAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
  }

  const emailFor = (ref: string): string | undefined => {
    if (ref.startsWith("#")) {
      const s = sent.get(ref.slice(1));
      return s ? emailIdFor(s.item.sk) : undefined;
    }
    return ref;
  };
  const patches = new Map<string, Args>();
  for (const [ref, patch] of Object.entries((args.onSuccessUpdateEmail ?? {}) as Record<string, Args>)) {
    const id = emailFor(ref);
    if (id) patches.set(id, patch);
  }
  const destroys = ((args.onSuccessDestroyEmail ?? []) as string[]).map(emailFor).filter((id): id is string => !!id);

  const oldState = await readState(ctx.ddb, ctx.table, ctx.email);
  const others = await getItems(ctx, [...patches.keys(), ...destroys].filter(id => ![...sent.values()].some(s => emailIdFor(s.item.sk) === id)), false);
  const writes: Write[] = [];
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, SetError> = {};

  const destroyed: string[] = [];
  const gone: StoredEmail[] = [];
  for (const id of destroys) {
    const item = others.get(id) ?? [...sent.values()].find(s => emailIdFor(s.item.sk) === id)?.item;
    if (!item) continue;
    writes.push({ id, kind: "destroyed", threadIds: [item.threadId ?? threadIdFor(item)], item: destroyItem(ctx, item), counts: countDelta(item, undefined) });
    gone.push(item);
    destroyed.push(id);
  }
  for (const s of sent.values()) {
    const id = emailIdFor(s.item.sk);
    if (destroyed.includes(id)) continue;
    const patch = patches.get(id);
    let fields = s.fields;
    let counts = {};
    if (patch) {
      patches.delete(id);
      const result = applyPatch(s.item, patch);
      if ("type" in result) notUpdated[id] = result;
      else {
        fields = { ...fields, ...patchFields(ctx, result) };
        counts = countDelta(s.item, result);
        updated[id] = null;
      }
    }
    writes.push({
      id, kind: "updated",
      threadIds: [...new Set([s.item.threadId ?? threadIdFor(s.item), s.fields.threadId as string])],
      item: updateItem(ctx, s.item.sk, fields, s.item),
      counts,
    });
  }
  for (const [id, patch] of patches) {
    if (destroyed.includes(id)) continue;
    const item = others.get(id);
    if (!item) { notUpdated[id] = setError("notFound"); continue; }
    const result = applyPatch(item, patch);
    if ("type" in result) { notUpdated[id] = result; continue; }
    writes.push({
      id, kind: "updated", threadIds: [item.threadId ?? threadIdFor(item)],
      item: updateItem(ctx, item.sk, patchFields(ctx, result), item),
      counts: countDelta(item, result),
    });
    updated[id] = null;
  }
  const newState = writes.length ? await commitWrites(ctx, writes) : oldState;
  await deleteOwnBodies(ctx, gone);

  const responses: MethodResponse[] = [[
    "EmailSubmission/set",
    {
      accountId: ctx.accountId,
      oldState: SUBMISSION_STATE,
      newState: SUBMISSION_STATE,
      created: Object.keys(created).length ? created : null,
      notCreated: Object.keys(notCreated).length ? notCreated : null,
      updated: null,
      // Submissions are final the moment SES accepts them and nothing keeps them, so destroying one is a no-op.
      destroyed: destroy.length ? destroy : null,
    },
    callId,
  ]];
  if (args.onSuccessUpdateEmail || args.onSuccessDestroyEmail) {
    responses.push(["Email/set", {
      accountId: ctx.accountId,
      oldState: String(oldState),
      newState: String(newState),
      updated: Object.keys(updated).length ? updated : null,
      notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
      destroyed: destroyed.length ? destroyed : null,
    }, callId]);
  }
  return responses;
}

export async function submissionGet(ctx: Ctx, args: Args): Promise<Args> {
  return { accountId: ctx.accountId, state: SUBMISSION_STATE, list: [], notFound: idsArg(args, "ids", 500) ?? [] };
}

export async function submissionQuery(ctx: Ctx): Promise<Args> {
  return { accountId: ctx.accountId, queryState: SUBMISSION_STATE, canCalculateChanges: false, position: 0, ids: [], total: 0 };
}

export async function submissionChanges(ctx: Ctx, args: Args): Promise<Args> {
  return { accountId: ctx.accountId, oldState: String(args.sinceState), newState: SUBMISSION_STATE, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
}

// ─── Identity ───────────────────────────────────────────────────────────────
//
// The account's own address is the "default" identity. Each enabled alias is
// one more, named and signed like the account unless the alias overrides it.
// Aliases are created, disabled and deleted in the admin app, not over JMAP.

async function profile(ctx: Ctx): Promise<User> {
  const res = await ctx.ddb.send(new GetCommand({ TableName: ctx.table, Key: { pk: `user#${ctx.email}`, sk: "profile" } }));
  if (!res.Item) throw new MethodError("accountNotFound");
  return res.Item as User;
}

interface Identities {
  user: User;
  aliases: Alias[];
}

async function loadIdentities(ctx: Ctx): Promise<Identities> {
  const [user, aliases] = await Promise.all([profile(ctx), listOwnerAliases(ctx.ddb, ctx.table, ctx.email)]);
  return { user, aliases: aliases.filter(a => a.enabled).sort((a, b) => a.address.localeCompare(b.address)) };
}

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("base64url").slice(0, 16);

/**
 * Two halves: the account's name and signatures, which every identity can
 * inherit, and the alias identities. A change to the first alone can be
 * reported as an update to every identity; a change to the second can't be
 * pieced together without history, so /changes asks the client to refetch.
 */
function identityState({ user, aliases }: Identities): string {
  const own = hash([user.displayName, user.textSignature, user.htmlSignature]);
  const rest = hash(aliases.map(a => [a.address, a.displayName, a.textSignature, a.htmlSignature]));
  return `${own}.${rest}`;
}

function identityList({ user, aliases }: Identities) {
  const base = { replyTo: null, bcc: null, mayDelete: false };
  return [
    {
      ...base,
      id: IDENTITY_ID,
      name: user.displayName ?? "",
      email: user.email,
      textSignature: user.textSignature ?? "",
      htmlSignature: user.htmlSignature ?? "",
    },
    ...aliases.map(a => ({
      ...base,
      id: aliasIdentityId(a.address),
      name: a.displayName ?? user.displayName ?? "",
      email: a.address,
      textSignature: a.textSignature ?? user.textSignature ?? "",
      htmlSignature: a.htmlSignature ?? user.htmlSignature ?? "",
    })),
  ];
}

export async function identityGet(ctx: Ctx, args: Args): Promise<Args> {
  const identities = await loadIdentities(ctx);
  const ids = idsArg(args, "ids", 500);
  const all = identityList(identities);
  const list = ids ? all.filter(i => ids.includes(i.id)) : all;
  return {
    accountId: ctx.accountId,
    state: identityState(identities),
    list,
    notFound: (ids ?? []).filter(id => !all.some(i => i.id === id)),
  };
}

export async function identityChanges(ctx: Ctx, args: Args): Promise<Args> {
  const identities = await loadIdentities(ctx);
  const state = identityState(identities);
  const since = String(args.sinceState ?? "");
  if (since === state) {
    return { accountId: ctx.accountId, oldState: since, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
  }
  if (since.split(".")[1] !== state.split(".")[1]) throw new MethodError("cannotCalculateChanges");
  const updated = identityList(identities).map(i => i.id);
  return { accountId: ctx.accountId, oldState: since, newState: state, hasMoreChanges: false, created: [], updated, destroyed: [] };
}

export async function identitySet(ctx: Ctx, args: Args): Promise<Args> {
  const before = await loadIdentities(ctx);
  const oldState = identityState(before);
  const manage = () => setError("forbidden", "Aliases are created and deleted in the admin app, under Aliases");
  const notCreated = Object.fromEntries(Object.keys((args.create ?? {}) as Args).map(k => [k, manage()]));
  const notDestroyed = Object.fromEntries(((args.destroy ?? []) as string[]).map(k => [k, manage()]));
  const updated: Record<string, null> = {};
  const notUpdated: Record<string, SetError> = {};

  for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
    const alias = id === IDENTITY_ID ? undefined : before.aliases.find(a => aliasIdentityId(a.address) === id);
    if (id !== IDENTITY_ID && !alias) { notUpdated[id] = setError("notFound"); continue; }
    const unknown = Object.keys(patch).filter(k => !["name", "textSignature", "htmlSignature", "replyTo", "bcc"].includes(k));
    if (unknown.length) { notUpdated[id] = setError("invalidProperties", undefined, unknown); continue; }
    const fields: Record<string, string> = {};
    if (typeof patch.name === "string") fields.displayName = patch.name.trim();
    if (typeof patch.textSignature === "string") fields.textSignature = patch.textSignature;
    if (typeof patch.htmlSignature === "string") fields.htmlSignature = patch.htmlSignature;

    if (alias) {
      // Setting an alias back to what it inherits drops the override, so it follows the account again.
      const inherited: Record<string, string> = {
        displayName: before.user.displayName ?? "",
        textSignature: before.user.textSignature ?? "",
        htmlSignature: before.user.htmlSignature ?? "",
      };
      const set = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== inherited[k]));
      const remove = Object.keys(fields).filter(k => fields[k] === inherited[k]);
      if (!await updateAliasItems(ctx.ddb, ctx.table, alias, set, remove)) { notUpdated[id] = setError("notFound"); continue; }
    } else if (Object.keys(fields).length) {
      const entries = Object.entries(fields);
      await ctx.ddb.send(new UpdateCommand({
        TableName: ctx.table,
        Key: { pk: `user#${ctx.email}`, sk: "profile" },
        UpdateExpression: "SET " + entries.map((_, i) => `#k${i} = :v${i}`).join(", "),
        ExpressionAttributeNames: Object.fromEntries(entries.map(([k], i) => [`#k${i}`, k])),
        ExpressionAttributeValues: Object.fromEntries(entries.map(([, v], i) => [`:v${i}`, v])),
      }));
    }
    updated[id] = null;
  }

  return {
    accountId: ctx.accountId,
    oldState,
    newState: identityState(await loadIdentities(ctx)),
    created: null,
    updated: Object.keys(updated).length ? updated : null,
    destroyed: null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
    notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
    notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
  };
}
