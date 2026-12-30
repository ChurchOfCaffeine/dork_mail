/**
 * Auth API: login and user management.
 * POST   /api/auth/login
 * GET    /api/auth/users              (admin)
 * POST   /api/auth/users              (admin)
 * PATCH  /api/auth/users/:email       (admin or self)
 * DELETE /api/auth/users/:email       (admin)
 *
 * Aliases, extra addresses that deliver to one user:
 * GET    /api/aliases                 own aliases (admin: ?owner=<email>)
 * GET    /api/aliases/settings        what the caller may create
 * POST   /api/aliases                 create an alias (admin may set owner)
 * PATCH  /api/aliases/:address        (owner or admin)
 * DELETE /api/aliases/:address        leaves a tombstone (owner or admin);
 *                                     ?purge=1 releases the name for anyone (admin)
 *
 * Token login in the shape of Stalwart's, which Bulwark Lite speaks:
 * POST   /api/auth                    password + PKCE challenge -> authorization code
 * POST   /auth/token                  authorization_code or refresh_token grant
 * POST   /auth/revoke                 RFC 7009 refresh token revocation
 * GET    /.well-known/oauth-authorization-server
 *
 * Admin app sessions ride on Bulwark's sign-in through an HttpOnly cookie:
 * POST   /api/auth/session            cookie -> API token
 * POST   /api/auth/logout             revokes the cookie's session
 */
import { createHash, randomBytes } from "node:crypto";
import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { Logger } from "@aws-lambda-powertools/logger";
import { Metrics, MetricUnit } from "@aws-lambda-powertools/metrics";
import { getParameter } from "@aws-lambda-powertools/parameters/ssm";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  BatchWriteCommand,
  BatchGetCommand,
  type BatchGetCommandOutput,
} from "@aws-sdk/lib-dynamodb";
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import * as bcrypt from "bcryptjs";
import * as jwt from "jsonwebtoken";
import isEmail from "validator/lib/isEmail";
import {
  MAIL_FOLDERS,
  aliasLocalPartError,
  generateAliasLocalPart,
  type User,
  type UserPublic,
  type AuthTokenPayload,
  type Alias,
  type CreateAliasRequest,
  type UpdateAliasRequest,
  type AliasSettings,
} from "@dork-mail/shared";
import { json, parseBody, caller, withErrors } from "../lib/http";
import {
  aliasKey, ownerAliasKey, getAlias, listOwnerAliases, toPublic, transact, updateAliasItems, type TransactItem,
} from "../lib/aliases";
import { mailboxPk } from "../lib/mail-store";
import { storeCounts, type FolderCounts } from "../lib/mail-state";
import { accountIdFor } from "../jmap/ids";

const logger = new Logger({ serviceName: "api-auth" });
const metrics = new Metrics({ namespace: "DorkMail", serviceName: "api-auth" });

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const s3 = new S3Client({});

const TABLE = process.env.TABLE_NAME!;
const BUCKET = process.env.EMAIL_BUCKET!;
const JWT_PARAM = process.env.JWT_SECRET_PARAM!;
const DOMAIN = process.env.MAIL_DOMAIN!.toLowerCase();
const ORIGIN = process.env.WEB_ORIGIN!;
const USER_INDEX = "user-index";
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
// Two tabs can refresh with the same token at once; the loser still needs a working token.
const REFRESH_REUSE_GRACE_SECONDS = 60;
const AUTH_CODE_TTL_SECONDS = 300;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_BASE_SECONDS = 30;
const LOCKOUT_MAX_SECONDS = 15 * 60;
// 0 means no limit.
const MAX_ALIASES_PER_USER = Math.max(0, parseInt(process.env.MAX_ALIASES_PER_USER ?? "0", 10) || 0);
const MAX_ALIASES_ON_USER_CREATE = 25;
// "admins" limits chosen alias names to admins; everyone else gets generated names.
const ALIAS_CUSTOM_NAMES = process.env.ALIAS_CUSTOM_NAMES === "admins" ? "admins" : "everyone";
const MAX_LABEL_LENGTH = 200;
const GENERATE_ATTEMPTS = 5;
// Compared against when the user doesn't exist, so unknown and known emails take the same time.
/** Names only admins can use for aliases, on top of the built-in list: configured ones plus the DMARC report mailbox. */
const RESERVED_ALIAS_NAMES = ((): string[] => {
  const names: string[] = (process.env.RESERVED_ALIAS_NAMES ?? "").split(",").map(n => n.trim().toLowerCase()).filter(Boolean);
  const dmarc = (process.env.DMARC_REPORT_EMAIL ?? "").toLowerCase().trim();
  if (dmarc.endsWith(`@${DOMAIN}`)) names.push(dmarc.slice(0, -(DOMAIN.length + 1)).replace(/\+.*$/, ""));
  return [...new Set(names)];
})();

const DUMMY_HASH = "$2b$12$70/x0EV03M8ImIJbfT9m6.LK3oek5xYDpzTcuAeFMnOJTyvxWOoMO";

/** Minimum 12 chars, at least one uppercase, one digit, one special char */
function isStrongPassword(pwd: string): boolean {
  return pwd.length >= 12
    && /[A-Z]/.test(pwd)
    && /[0-9]/.test(pwd)
    && /[^A-Za-z0-9]/.test(pwd);
}

export const handler = withErrors(logger, async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const path = event.path;
  const method = event.httpMethod;

  if (method === "POST" && path === "/api/auth") return authCode(event);
  if (method === "POST" && path === "/auth/token") return token(event);
  if (method === "POST" && path === "/auth/revoke") return revoke(event);
  if (method === "GET"  && path === "/.well-known/oauth-authorization-server") return oauthMetadata();
  if (method === "POST" && path === "/api/auth/session") return session(event);
  if (method === "POST" && path === "/api/auth/logout") return logout(event);
  if (path === "/api/auth/push") return pushSettings(event);
  if (method === "POST" && path.endsWith("/login")) return login(event);
  if (method === "GET"  && path.endsWith("/users")) return listUsers(event);
  if (method === "POST" && path.endsWith("/users")) return createUser(event);

  if (method === "GET" && path === "/api/aliases/settings") return aliasSettings(event);
  if (path === "/api/aliases") {
    if (method === "GET")  return listAliases(event);
    if (method === "POST") return createAlias(event);
  }
  const aliasMatch = path.match(/^\/api\/aliases\/([^/]+)$/);
  if (aliasMatch) {
    const address = decodeURIComponent(aliasMatch[1]).toLowerCase().trim();
    if (method === "PATCH")  return updateAlias(event, address);
    if (method === "DELETE") return deleteAlias(event, address);
  }

  const userEmailMatch = path.match(/\/users\/([^/]+)$/);
  if (userEmailMatch) {
    const targetEmail = decodeURIComponent(userEmailMatch[1]);
    if (method === "PATCH")  return updateUser(event, targetEmail);
    if (method === "DELETE") return deleteUser(event, targetEmail);
  }

  return json(404, { ok: false, error: "Not found" });
});

async function login(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const body = parseBody<{ email: string; password: string }>(event.body);
  if (!body?.email || !body?.password) {
    return json(400, { ok: false, error: "email and password required" });
  }

  const user = await checkPassword(body.email, body.password);
  // Same error for unknown user and wrong password, to avoid enumeration
  if (!user) return json(401, { ok: false, error: "Invalid credentials" });

  const token = await signToken(user, ACCESS_TOKEN_TTL_SECONDS);
  return json(200, { ok: true, data: { token, email: user.email, displayName: user.displayName, isAdmin: user.isAdmin } });
}

async function getUser(email: string): Promise<User | undefined> {
  const result = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `user#${email}`, sk: "profile" } }));
  return result.Item as User | undefined;
}

/** Accepts a bare username as well as a full address, since every mailbox is on the one domain. */
async function checkPassword(rawEmail: string, password: string): Promise<User | null> {
  const name = rawEmail.toLowerCase().trim();
  const email = name.includes("@") ? name : `${name}@${DOMAIN}`;
  const user = await getUser(email);
  const locked = (user?.lockedUntil ?? 0) > nowSeconds();
  // A locked account still pays for a hash, so its answer takes as long as any other.
  const passwordOk = await bcrypt.compare(password, (!locked && user?.passwordHash) || DUMMY_HASH) && !locked;
  metrics.addMetric(user && passwordOk ? "LoginSuccess" : locked ? "LoginLocked" : "LoginFailure", MetricUnit.Count, 1);
  metrics.publishStoredMetrics();
  if (user && !passwordOk && !locked) await recordFailedLogin(user);
  if (!user || !passwordOk) return null;
  if (user.failedLogins) await updateProfile(user.email, "REMOVE failedLogins, lockedUntil");
  logger.info("Login", { email });
  return user;
}

/** Locks the account for a doubling interval once failures reach MAX_FAILED_LOGINS. */
async function recordFailedLogin(user: User): Promise<void> {
  const failures = (user.failedLogins ?? 0) + 1;
  const over = failures - MAX_FAILED_LOGINS;
  if (over < 0) {
    await updateProfile(user.email, "SET failedLogins = :n", { ":n": failures });
    return;
  }
  const lockedUntil = nowSeconds() + Math.min(LOCKOUT_BASE_SECONDS * 2 ** over, LOCKOUT_MAX_SECONDS);
  await updateProfile(user.email, "SET failedLogins = :n, lockedUntil = :until", { ":n": failures, ":until": lockedUntil });
  logger.warn("Account locked", { email: user.email, failures, lockedUntil });
}

/** Updates an existing profile; a concurrent delete wins instead of leaving a profile with no password. */
async function updateProfile(email: string, expression: string, values?: Record<string, unknown>): Promise<void> {
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `user#${email}`, sk: "profile" },
      UpdateExpression: expression,
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: values,
    }));
  } catch (err) {
    if ((err as Error).name !== "ConditionalCheckFailedException") throw err;
  }
}

async function signToken(user: User, ttlSeconds: number): Promise<string> {
  const secret = await getParameter(JWT_PARAM, { decrypt: true, maxAge: 3600 }) as string;
  const now = Math.floor(Date.now() / 1000);
  const payload: AuthTokenPayload = { sub: user.email, iat: now, exp: now + ttlSeconds, isAdmin: user.isAdmin };
  return jwt.sign(payload, secret, { algorithm: "HS256" });
}

// ─── Token login ──────────────────────────────────────────────────────────────

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const nowSeconds = () => Math.floor(Date.now() / 1000);
const refreshSk = (refreshToken: string) => `refresh#${sha256(refreshToken)}`;

function oauth(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): APIGatewayProxyResult {
  return { statusCode: status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }, body: JSON.stringify(body) };
}

// Carries Bulwark's refresh token to the admin app. Bulwark's own copy is sealed in IndexedDB where only Bulwark can use it.
const SESSION_COOKIE = "dm_session";
const setSessionCookie = (refreshToken: string) => ({
  "Set-Cookie": `${SESSION_COOKIE}=${refreshToken}; Path=/; Max-Age=${REFRESH_TOKEN_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
});
const clearSessionCookie = { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` };

function sessionCookie(event: APIGatewayProxyEvent): string {
  const header = event.headers?.Cookie ?? event.headers?.cookie ?? "";
  return header.split(/;\s*/).find(c => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1) ?? "";
}

const refreshKey = (refreshToken: string) => ({
  pk: `user#${Buffer.from(refreshToken.split(".")[0] ?? "", "base64url").toString("utf8")}`,
  sk: refreshSk(refreshToken),
});

/** The user and client a live refresh token belongs to, or null when it's unknown, expired, or its user is gone. */
async function refreshTokenOwner(refreshToken: string): Promise<{ user: User; clientId: string; push?: DevicePush } | null> {
  if (!refreshToken) return null;
  const key = refreshKey(refreshToken);
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: true }));
  if (!res.Item || res.Item.expiresAt < nowSeconds()) return null;
  const user = await getUser(key.pk.slice("user#".length));
  return user ? { user, clientId: (res.Item.clientId as string | undefined) ?? "", push: res.Item.push } : null;
}

async function issueRefreshToken(user: User, clientId: string, push?: DevicePush): Promise<string> {
  const refreshToken = `${Buffer.from(user.email).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      pk: `user#${user.email}`,
      sk: refreshSk(refreshToken),
      clientId,
      push,
      createdAt: new Date().toISOString(),
      expiresAt: nowSeconds() + REFRESH_TOKEN_TTL_SECONDS,
      ttl: nowSeconds() + REFRESH_TOKEN_TTL_SECONDS,
    },
  }));
  return refreshToken;
}

/** Shortens a rotated-out refresh token to the reuse grace window. */
async function retireRefreshToken(refreshToken: string): Promise<void> {
  const until = nowSeconds() + REFRESH_REUSE_GRACE_SECONDS;
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: refreshKey(refreshToken),
      UpdateExpression: "SET expiresAt = :until, #ttl = :until REMOVE #push",
      ConditionExpression: "expiresAt > :until",
      ExpressionAttributeNames: { "#ttl": "ttl", "#push": "push" },
      ExpressionAttributeValues: { ":until": until },
    }));
  } catch (err) {
    if ((err as Error).name !== "ConditionalCheckFailedException") throw err;
  }
}

function rawBody(event: APIGatewayProxyEvent): string {
  return event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
}

/**
 * Speaks both Stalwart login dialects: 0.16 sends separate fields and reads `client_code`,
 * 1.0 sends `query` and reads the code and state from `location`. Bulwark treats any other type as bad credentials.
 */
async function authCode(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const body = parseBody<{
    type?: string;
    accountName?: string;
    accountSecret?: string;
    query?: string;
    clientId?: string;
    redirectUri?: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
  }>(rawBody(event));
  const query = new URLSearchParams(typeof body?.query === "string" ? body.query : "");
  const clientId = query.get("client_id") ?? body?.clientId ?? "";
  const redirectUri = query.get("redirect_uri") ?? body?.redirectUri ?? "";
  const codeChallenge = query.get("code_challenge") ?? body?.codeChallenge;
  const codeChallengeMethod = query.get("code_challenge_method") ?? body?.codeChallengeMethod;
  if (body?.type !== "authCode" || !body.accountName || !body.accountSecret || !codeChallenge || codeChallengeMethod !== "S256") {
    return oauth(400, { type: "invalid", error: "invalid_request" });
  }

  const user = await checkPassword(body.accountName, body.accountSecret);
  if (!user) return oauth(200, { type: "failure" });

  const code = randomBytes(32).toString("base64url");
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      pk: `authcode#${sha256(code)}`,
      sk: "code",
      email: user.email,
      clientId,
      redirectUri,
      codeChallenge,
      expiresAt: nowSeconds() + AUTH_CODE_TTL_SECONDS,
      ttl: nowSeconds() + AUTH_CODE_TTL_SECONDS,
    },
  }));
  return oauth(200, { type: "authenticated", client_code: code, location: codeLocation(redirectUri, code, query.get("state")) });
}

function codeLocation(redirectUri: string, code: string, state: string | null): string | undefined {
  try {
    const url = new URL(redirectUri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    return url.toString();
  } catch {
    return undefined;
  }
}

async function token(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const form = new URLSearchParams(rawBody(event));
  const grant = form.get("grant_type");
  const invalid = () => oauth(400, { error: "invalid_grant" });

  if (grant === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const res = await ddb.send(new DeleteCommand({
      TableName: TABLE,
      Key: { pk: `authcode#${sha256(code)}`, sk: "code" },
      ReturnValues: "ALL_OLD",
    }));
    const stored = res.Attributes;
    if (!stored || stored.expiresAt < nowSeconds()) return invalid();
    if (stored.clientId !== (form.get("client_id") ?? "") || stored.redirectUri !== (form.get("redirect_uri") ?? "")) return invalid();
    if (sha256(verifier) !== stored.codeChallenge) return invalid();

    const user = await getUser(stored.email);
    if (!user) return invalid();
    const refreshToken = await issueRefreshToken(user, stored.clientId);
    return oauth(200, {
      access_token: await signToken(user, ACCESS_TOKEN_TTL_SECONDS),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
    }, setSessionCookie(refreshToken));
  }

  if (grant === "refresh_token") {
    const presented = form.get("refresh_token") ?? "";
    const owner = await refreshTokenOwner(presented);
    if (!owner || owner.clientId !== (form.get("client_id") ?? "")) return invalid();
    const refreshToken = await issueRefreshToken(owner.user, owner.clientId, owner.push);
    await retireRefreshToken(presented);
    // The cookie follows the admin app's session only, not every account signed in to Bulwark.
    const cookie = sessionCookie(event);
    return oauth(200, {
      access_token: await signToken(owner.user, ACCESS_TOKEN_TTL_SECONDS),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
    }, !cookie || cookie === presented ? setSessionCookie(refreshToken) : {});
  }

  return oauth(400, { error: "unsupported_grant_type" });
}

type DevicePush = import("web-push").PushSubscription & { previews: boolean };

function validSubscription(push: DevicePush): boolean {
  if (typeof push?.endpoint !== "string" || push.endpoint.length > 2048 ||
      typeof push.keys?.auth !== "string" || !/^[\w-]{22}$/.test(push.keys.auth) ||
      typeof push.keys.p256dh !== "string" || !/^[\w-]{87}$/.test(push.keys.p256dh)) return false;
  if (!URL.canParse(push.endpoint)) return false;
  const url = new URL(push.endpoint);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname === "/") return false;
  return url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com" ||
    url.hostname === "push.apple.com" || url.hostname.endsWith(".push.apple.com") ||
    url.hostname.endsWith(".notify.windows.com");
}

async function pushSettings(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  if (!publicKey) return json(200, { ok: true, data: {} });
  const token = sessionCookie(event);
  const owner = await refreshTokenOwner(token);
  if (!owner || owner.user.email !== caller(event).email) return json(401, { ok: false, error: "Session expired" });
  if (event.httpMethod === "GET") {
    return json(200, { ok: true, data: { publicKey, endpoint: owner.push?.endpoint, previews: owner.push?.previews } });
  }
  const push = parseBody<{ subscription: DevicePush | null }>(event.body)?.subscription;
  if (push !== null && (!push || !validSubscription(push))) {
    return json(400, { ok: false, error: "Invalid or unsupported push subscription" });
  }
  const subscription = push && {
    endpoint: push.endpoint,
    keys: { auth: push.keys.auth, p256dh: push.keys.p256dh },
    previews: push.previews === true,
  };
  await ddb.send(new UpdateCommand({
    TableName: TABLE,
    Key: refreshKey(token),
    ConditionExpression: "expiresAt > :now",
    UpdateExpression: push ? "SET #push = :push" : "REMOVE #push",
    ExpressionAttributeNames: { "#push": "push" },
    ExpressionAttributeValues: {
      ":now": nowSeconds() + REFRESH_REUSE_GRACE_SECONDS,
      ":push": subscription ?? undefined,
    },
  }));
  return json(200, { ok: true });
}

async function revoke(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const refreshToken = new URLSearchParams(rawBody(event)).get("token") ?? "";
  if (refreshToken) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: refreshKey(refreshToken) }));
  return oauth(200, {}, refreshToken && sessionCookie(event) === refreshToken ? clearSessionCookie : {});
}

/** Admin app sign-in: trades the session cookie Bulwark's sign-in set for an API token. */
async function session(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const user = (await refreshTokenOwner(sessionCookie(event)))?.user;
  if (!user) return json(401, { ok: false, error: "Not signed in" }, clearSessionCookie);
  const token = await signToken(user, ACCESS_TOKEN_TTL_SECONDS);
  return json(200, { ok: true, data: { token, email: user.email, displayName: user.displayName, isAdmin: user.isAdmin } });
}

/** Signs out everywhere the cookie's session is used, Bulwark included. */
async function logout(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const refreshToken = sessionCookie(event);
  if (refreshToken) await ddb.send(new DeleteCommand({ TableName: TABLE, Key: refreshKey(refreshToken) }));
  return json(200, { ok: true }, clearSessionCookie);
}

function oauthMetadata(): APIGatewayProxyResult {
  return oauth(200, {
    issuer: ORIGIN,
    token_endpoint: `${ORIGIN}/auth/token`,
    revocation_endpoint: `${ORIGIN}/auth/revoke`,
    grant_types_supported: ["authorization_code", "refresh_token"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  });
}

async function createUser(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  // Only admins may create users — enforced by checking context set by authorizer
  const callerIsAdmin = event.requestContext.authorizer?.isAdmin === "true";
  if (!callerIsAdmin) {
    return json(403, { ok: false, error: "Admin only" });
  }

  const body = parseBody<{ email: string; password: string; displayName: string; isAdmin?: boolean; aliases?: string[] }>(event.body);
  if (!body?.email || !body?.password || !body?.displayName) {
    return json(400, { ok: false, error: "email, password, displayName required" });
  }

  if (!isStrongPassword(body.password)) {
    return json(400, { ok: false, error: "Password must be at least 12 characters and include uppercase, digit, and special character" });
  }

  const email = body.email.toLowerCase().trim();
  if (!isEmail(email) || !email.endsWith(`@${DOMAIN}`)) {
    return json(400, { ok: false, error: `Email must be an address on ${DOMAIN}` });
  }

  if (body.aliases !== undefined && !Array.isArray(body.aliases)) {
    return json(400, { ok: false, error: "aliases must be a list of names" });
  }
  const aliasInputs = body.aliases ?? [];
  if (aliasInputs.length > MAX_ALIASES_ON_USER_CREATE) {
    return json(400, { ok: false, error: `At most ${MAX_ALIASES_ON_USER_CREATE} aliases can be created with a user` });
  }
  const aliasAddresses: string[] = [];
  for (const input of aliasInputs) {
    const parsed = parseAliasAddress(String(input), true);
    if ("error" in parsed) return json(400, { ok: false, error: parsed.error });
    if (parsed.address === email) return json(400, { ok: false, error: "An alias can't be the user's own address" });
    if (!aliasAddresses.includes(parsed.address)) aliasAddresses.push(parsed.address);
  }
  if (MAX_ALIASES_PER_USER && aliasAddresses.length > MAX_ALIASES_PER_USER) {
    return json(400, { ok: false, error: `Users can have at most ${MAX_ALIASES_PER_USER} aliases` });
  }

  const now = new Date().toISOString();
  const passwordHash = await bcrypt.hash(body.password, 12);

  const user: User = {
    pk: `user#${email}`,
    sk: "profile",
    email,
    passwordHash,
    displayName: body.displayName,
    createdAt: now,
    isAdmin: body.isAdmin === true,
    entity: "user",
    aliasCount: aliasAddresses.length,
  };

  const aliases = aliasAddresses.map((address): Alias => ({
    ...aliasKey(address), address, owner: email, enabled: true, createdAt: now,
  }));
  // A user address can't also be an alias, in either order of creation.
  const failed = await transact(ddb, [
    { item: { Put: { TableName: TABLE, Item: user, ConditionExpression: "attribute_not_exists(pk)" } }, conflict: "User already exists" },
    {
      item: { ConditionCheck: { TableName: TABLE, Key: aliasKey(email), ConditionExpression: "attribute_not_exists(pk)" } },
      conflict: `${email} is an alias, or was one and its name is held back. Delete it, then release it with DELETE /api/aliases/${email}?purge=1`,
    },
    ...aliases.flatMap(a => aliasWrites(a)),
  ]);
  if (failed) return json(409, { ok: false, error: failed });
  await startMailboxCounts(email);

  logger.info("User created", { email, aliases: aliasAddresses.length });
  return json(201, { ok: true, data: { email, displayName: body.displayName, aliases: aliasAddresses } });
}

async function listUsers(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const callerIsAdmin = event.requestContext.authorizer?.isAdmin === "true";
  if (!callerIsAdmin) return json(403, { ok: false, error: "Admin only" });

  const users: UserPublic[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      IndexName: USER_INDEX,
      KeyConditionExpression: "entity = :user",
      ExpressionAttributeValues: { ":user": "user" },
      ProjectionExpression: "email, displayName, createdAt, isAdmin",
      ExclusiveStartKey: startKey,
    }));
    users.push(...(page.Items ?? []) as UserPublic[]);
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  // Alias counts live on the profile items, which the index doesn't project; read them directly.
  const counts = new Map<string, number | undefined>();
  for (let i = 0; i < users.length; i += 100) {
    let keys: Record<string, unknown>[] | undefined = users.slice(i, i + 100).map(u => ({ pk: `user#${u.email}`, sk: "profile" }));
    while (keys?.length) {
      const res: BatchGetCommandOutput = await ddb.send(new BatchGetCommand({
        RequestItems: { [TABLE]: { Keys: keys, ProjectionExpression: "email, aliasCount" } },
      }));
      for (const item of res.Responses?.[TABLE] ?? []) counts.set(item.email as string, item.aliasCount as number | undefined);
      keys = res.UnprocessedKeys?.[TABLE]?.Keys;
    }
  }
  // Profiles from before alias counts were kept are counted once, here.
  await Promise.all(users.filter(u => counts.get(u.email) === undefined).map(async u => {
    counts.set(u.email, (await ensureAliasCount(u.email))?.aliasCount);
  }));
  for (const u of users) u.aliasCount = counts.get(u.email) ?? 0;

  users.sort((a, b) => a.email.localeCompare(b.email));
  return json(200, { ok: true, data: users });
}

/** A new mailbox keeps exact counts from its first email; one with leftover mail waits for `pnpm backfill`. */
async function startMailboxCounts(email: string): Promise<void> {
  const existing = await ddb.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": mailboxPk(email) },
    ConsistentRead: true,
    Limit: 1,
  }));
  if (existing.Items?.length) return;
  const zero = Object.fromEntries(MAIL_FOLDERS.map(f => [f, { total: 0, unread: 0 }])) as FolderCounts;
  await storeCounts(ddb, TABLE, email, 0, zero);
}

async function updateUser(event: APIGatewayProxyEvent, targetEmail: string): Promise<APIGatewayProxyResult> {
  const callerEmail = event.requestContext.authorizer?.userEmail as string;
  const callerIsAdmin = event.requestContext.authorizer?.isAdmin === "true";
  const isSelf = callerEmail === targetEmail;

  if (!callerIsAdmin && !isSelf) return json(403, { ok: false, error: "Forbidden" });

  const body = parseBody<{
    displayName?: string;
    currentPassword?: string;
    newPassword?: string;
    isAdmin?: boolean;
  }>(event.body);
  if (!body) return json(400, { ok: false, error: "Body required" });

  const result = await ddb.send(new GetCommand({
    TableName: TABLE,
    Key: { pk: `user#${targetEmail}`, sk: "profile" },
  }));
  const user = result.Item as User | undefined;
  if (!user) return json(404, { ok: false, error: "User not found" });

  const sets: string[] = [];
  const values: Record<string, unknown> = {};

  if (body.displayName !== undefined) {
    sets.push("displayName = :displayName");
    values[":displayName"] = body.displayName.trim();
  }

  if (body.newPassword !== undefined) {
    if (!isStrongPassword(body.newPassword)) {
      return json(400, { ok: false, error: "Password must be at least 12 characters and include uppercase, digit, and special character" });
    }
    if (isSelf) {
      if (!body.currentPassword) return json(400, { ok: false, error: "currentPassword required" });
      if (!(await bcrypt.compare(body.currentPassword, user.passwordHash))) {
        return json(403, { ok: false, error: "Current password is incorrect" });
      }
    }
    sets.push("passwordHash = :passwordHash", "tokensValidAfter = :now");
    values[":passwordHash"] = await bcrypt.hash(body.newPassword, 12);
    values[":now"] = nowSeconds();
  }

  if (body.isAdmin !== undefined && callerIsAdmin) {
    sets.push("isAdmin = :isAdmin");
    values[":isAdmin"] = body.isAdmin;
  }

  if (!sets.length) return json(400, { ok: false, error: "Nothing to update" });

  await ddb.send(new UpdateCommand({
    TableName: TABLE,
    Key: { pk: `user#${targetEmail}`, sk: "profile" },
    UpdateExpression: `SET ${sets.join(", ")}`,
    ExpressionAttributeValues: values,
  }));
  if (body.newPassword !== undefined) await revokeRefreshTokens(targetEmail);

  logger.info("User updated", { targetEmail, by: callerEmail });
  return json(200, { ok: true, data: { email: targetEmail } });
}

async function deleteUser(event: APIGatewayProxyEvent, targetEmail: string): Promise<APIGatewayProxyResult> {
  const callerIsAdmin = event.requestContext.authorizer?.isAdmin === "true";
  if (!callerIsAdmin) return json(403, { ok: false, error: "Admin only" });

  const callerEmail = event.requestContext.authorizer?.userEmail as string;
  if (callerEmail === targetEmail) return json(400, { ok: false, error: "Cannot delete your own account" });

  // Marked first: alias creation and mail delivery both refuse a user being deleted,
  // so nothing new is attached once the aliases below have been listed.
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `user#${targetEmail}`, sk: "profile" },
      UpdateExpression: "SET deleting = if_not_exists(deleting, :now)",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: { ":now": nowSeconds() },
    }));
  } catch (err) {
    if ((err as Error).name === "ConditionalCheckFailedException") return json(404, { ok: false, error: "User not found" });
    throw err;
  }

  // The profile goes last, so a delete that times out still lists the user and can be run again.
  // Aliases become tombstones before the index items that list them go, for the same reason.
  const ownedAliases = await listOwnerAliases(ddb, TABLE, targetEmail);
  await Promise.all(ownedAliases.map(a => ddb.send(new PutCommand({ TableName: TABLE, Item: tombstone(a) }))));
  await deletePartition(mailboxPk(targetEmail));
  await deleteAccountObjects(accountIdFor(targetEmail));
  await deletePartition(`user#${targetEmail}`, "profile");
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: `user#${targetEmail}`, sk: "profile" } }));

  logger.info("User deleted", { targetEmail, by: callerEmail, aliases: ownedAliases.length });
  return json(200, { ok: true });
}

async function deletePartition(pk: string, keepSk?: string): Promise<void> {
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": pk },
      ProjectionExpression: "pk, sk",
      ExclusiveStartKey: startKey,
    }));
    const keys = (page.Items ?? []).filter(k => k.sk !== keepSk);
    const batches: Record<string, unknown>[][] = [];
    for (let i = 0; i < keys.length; i += 25) batches.push(keys.slice(i, i + 25));
    await Promise.all(batches.map(async batch => {
      let requests = batch.map(Key => ({ DeleteRequest: { Key } }));
      while (requests.length) {
        const res = await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: requests } }));
        requests = (res.UnprocessedItems?.[TABLE] ?? []) as typeof requests;
      }
    }));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

/**
 * Removes the S3 objects only this account's mail uses. Inbound attachments and bodies are keyed by
 * the SES message and shared by every local recipient, so they stay.
 */
async function deleteAccountObjects(accountId: string): Promise<void> {
  for (const prefix of ["raw", "bodies", "attachments", "uploads"].map(p => `${p}/${accountId}/`)) {
    let token: string | undefined;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
      const objects = (page.Contents ?? []).map(o => ({ Key: o.Key! }));
      if (objects.length) await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: objects, Quiet: true } }));
      token = page.NextContinuationToken;
    } while (token);
  }
}

async function revokeRefreshTokens(email: string): Promise<void> {
  const items = await ddb.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :refresh)",
    ExpressionAttributeValues: { ":pk": `user#${email}`, ":refresh": "refresh#" },
    ProjectionExpression: "pk, sk",
  }));
  await Promise.all((items.Items ?? []).map(key =>
    ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: key.pk, sk: key.sk } })),
  ));
}

// ─── Aliases ──────────────────────────────────────────────────────────────────

/** A deleted alias's lookup item: drops mail, can't be sent from, and holds the name for its owner. */
function tombstone(alias: Alias): Alias {
  return {
    ...aliasKey(alias.address),
    address: alias.address,
    owner: alias.owner,
    enabled: false,
    createdAt: alias.createdAt,
    deletedAt: new Date().toISOString(),
  };
}

/**
 * Writes that create an alias: both items, guarded against clashing with a
 * user or another alias. A tombstone only gives way to its own owner.
 */
function aliasWrites(alias: Alias): { item: TransactItem; conflict: string }[] {
  const taken = `${alias.address} is already taken`;
  return [
    { item: { ConditionCheck: { TableName: TABLE, Key: { pk: `user#${alias.address}`, sk: "profile" }, ConditionExpression: "attribute_not_exists(pk)" } }, conflict: taken },
    {
      item: {
        Put: {
          TableName: TABLE,
          Item: alias,
          ConditionExpression: "attribute_not_exists(pk) OR (#owner = :owner AND attribute_exists(deletedAt))",
          ExpressionAttributeNames: { "#owner": "owner" },
          ExpressionAttributeValues: { ":owner": alias.owner },
        },
      },
      conflict: taken,
    },
    { item: { Put: { TableName: TABLE, Item: { ...alias, ...ownerAliasKey(alias.owner, alias.address) } } }, conflict: taken },
  ];
}

/** Explains a taken name, so a held-back one isn't reported as simply in use. */
async function takenMessage(address: string, owner: string): Promise<string> {
  const existing = await getAlias(ddb, TABLE, address);
  if (existing?.deletedAt && existing.owner !== owner) {
    return `${address} belonged to an alias that was deleted. Its name is held back so mail meant for its old owner can't reach anyone else; an admin can release it.`;
  }
  return `${address} is already taken`;
}

/** Accepts a bare local part or a full address on this domain. */
function parseAliasAddress(input: string, allowReserved: boolean): { address: string } | { error: string } {
  const value = input.toLowerCase().trim();
  let localPart = value;
  if (value.includes("@")) {
    if (!value.endsWith(`@${DOMAIN}`)) return { error: `Aliases must be on ${DOMAIN}` };
    localPart = value.slice(0, -(DOMAIN.length + 1));
  }
  const error = aliasLocalPartError(localPart, { reserved: RESERVED_ALIAS_NAMES, allowReserved });
  return error ? { error } : { address: `${localPart}@${DOMAIN}` };
}

function cleanLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  return label.replace(/[\r\n]+/g, " ").trim().slice(0, MAX_LABEL_LENGTH) || undefined;
}

/**
 * The owner's profile, with aliasCount filled in. Profiles from before the
 * count was kept are counted once from the index items and stored; after that
 * every alias write adjusts it in the same transaction.
 */
async function ensureAliasCount(owner: string): Promise<User | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `user#${owner}`, sk: "profile" }, ConsistentRead: true }));
  const profile = res.Item as User | undefined;
  if (!profile || typeof profile.aliasCount === "number") return profile;

  let count = 0;
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `user#${owner}`, ":prefix": "alias#" },
      Select: "COUNT",
      ConsistentRead: true,
      ExclusiveStartKey: startKey,
    }));
    count += page.Count ?? 0;
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `user#${owner}`, sk: "profile" },
      UpdateExpression: "SET aliasCount = :n",
      ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(aliasCount)",
      ExpressionAttributeValues: { ":n": count },
    }));
    return { ...profile, aliasCount: count };
  } catch (err) {
    if ((err as Error).name !== "ConditionalCheckFailedException") throw err;
    // Someone else stored it first, or the user is gone.
    const again = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `user#${owner}`, sk: "profile" }, ConsistentRead: true }));
    return again.Item as User | undefined;
  }
}

function aliasSettings(event: APIGatewayProxyEvent): APIGatewayProxyResult {
  const { isAdmin } = caller(event);
  const settings: AliasSettings = {
    customNames: isAdmin || ALIAS_CUSTOM_NAMES === "everyone",
    reserved: isAdmin ? [] : RESERVED_ALIAS_NAMES,
    maxPerUser: MAX_ALIASES_PER_USER,
  };
  return json(200, { ok: true, data: settings });
}

async function listAliases(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const { email: callerEmail, isAdmin } = caller(event);
  const owner = event.queryStringParameters?.owner?.toLowerCase().trim() || callerEmail;
  if (owner !== callerEmail && !isAdmin) return json(403, { ok: false, error: "Admin only" });

  const aliases = await listOwnerAliases(ddb, TABLE, owner);
  aliases.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return json(200, { ok: true, data: aliases.map(toPublic) });
}

async function createAlias(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const { email: callerEmail, isAdmin } = caller(event);
  const body = parseBody<CreateAliasRequest>(event.body) ?? {};
  const owner = body.owner?.toLowerCase().trim() || callerEmail;
  if (owner !== callerEmail && !isAdmin) return json(403, { ok: false, error: "You can only create aliases for yourself" });

  const requested = body.localPart?.trim();
  if (requested && !isAdmin && ALIAS_CUSTOM_NAMES === "admins") {
    return json(403, { ok: false, error: "Only admins can choose alias names. Leave the name blank to get a generated one." });
  }
  let parsedRequest: { address: string } | undefined;
  if (requested) {
    const parsed = parseAliasAddress(requested, isAdmin);
    if ("error" in parsed) return json(400, { ok: false, error: parsed.error });
    // Also keeps the transaction from touching user#<owner>/profile twice, which DynamoDB rejects.
    if (parsed.address === owner) return json(409, { ok: false, error: `${parsed.address} is already taken` });
    parsedRequest = parsed;
  }

  const profile = await ensureAliasCount(owner);
  if (!profile || profile.deleting) return json(404, { ok: false, error: "User not found" });
  const tooMany = `Users can have at most ${MAX_ALIASES_PER_USER} aliases`;
  if (MAX_ALIASES_PER_USER && (profile.aliasCount ?? 0) >= MAX_ALIASES_PER_USER) return json(400, { ok: false, error: tooMany });

  // The count goes up in the same transaction, so the limit holds even for requests at the same moment,
  // and a user marked for deletion can't gain an alias.
  const countUp: TransactItem = {
    Update: {
      TableName: TABLE,
      Key: { pk: `user#${owner}`, sk: "profile" },
      UpdateExpression: "ADD aliasCount :one",
      ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(deleting)"
        + (MAX_ALIASES_PER_USER ? " AND aliasCount < :max" : ""),
      ExpressionAttributeValues: { ":one": 1, ...(MAX_ALIASES_PER_USER ? { ":max": MAX_ALIASES_PER_USER } : {}) },
    },
  };

  const label = cleanLabel(body.label);
  const attempts = parsedRequest ? 1 : GENERATE_ATTEMPTS;
  for (let i = 0; i < attempts; i++) {
    const address = parsedRequest?.address ?? `${generateAliasLocalPart()}@${DOMAIN}`;
    const alias: Alias = { ...aliasKey(address), address, owner, label, enabled: true, createdAt: new Date().toISOString() };
    const failed = await transact(ddb, [{ item: countUp, conflict: "owner" }, ...aliasWrites(alias)]);
    if (!failed) {
      logger.info("Alias created", { address, owner, by: callerEmail });
      return json(201, { ok: true, data: toPublic(alias) });
    }
    if (failed === "owner") {
      const now = await ensureAliasCount(owner);
      if (!now || now.deleting) return json(404, { ok: false, error: "User not found" });
      return json(400, { ok: false, error: tooMany });
    }
    if (parsedRequest) return json(409, { ok: false, error: await takenMessage(address, owner) });
  }
  return json(409, { ok: false, error: "Couldn't generate an unused name, try again" });
}

/** Loads a live alias and checks the caller may change it. */
async function ownedAlias(event: APIGatewayProxyEvent, address: string): Promise<Alias | APIGatewayProxyResult> {
  const { email: callerEmail, isAdmin } = caller(event);
  const alias = await getAlias(ddb, TABLE, address);
  // Same 404 for missing, deleted and someone else's, so aliases can't be probed.
  if (!alias || alias.deletedAt || (alias.owner !== callerEmail && !isAdmin)) return json(404, { ok: false, error: "Alias not found" });
  return alias;
}

async function updateAlias(event: APIGatewayProxyEvent, address: string): Promise<APIGatewayProxyResult> {
  const body = parseBody<UpdateAliasRequest>(event.body);
  if (!body) return json(400, { ok: false, error: "Body required" });

  const alias = await ownedAlias(event, address);
  if ("statusCode" in alias) return alias;

  const set: Record<string, unknown> = {};
  const remove: string[] = [];
  const updated: Alias = { ...alias };
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return json(400, { ok: false, error: "enabled must be true or false" });
    set.enabled = updated.enabled = body.enabled;
  }
  if (body.label !== undefined) {
    const label = cleanLabel(body.label);
    if (label) set.label = label;
    else remove.push("label");
    updated.label = label;
  }
  if (!Object.keys(set).length && !remove.length) return json(400, { ok: false, error: "Nothing to update" });

  if (!await updateAliasItems(ddb, TABLE, alias, set, remove)) return json(404, { ok: false, error: "Alias not found" });
  logger.info("Alias updated", { address, by: caller(event).email });
  return json(200, { ok: true, data: toPublic(updated) });
}

/**
 * Deleting leaves a tombstone, so the address can't pass to someone else who
 * would then get mail meant for the old owner. ?purge=1 (admins) removes the
 * alias or its tombstone outright and frees the name for anyone.
 */
async function deleteAlias(event: APIGatewayProxyEvent, address: string): Promise<APIGatewayProxyResult> {
  const { email: callerEmail, isAdmin } = caller(event);
  const purge = event.queryStringParameters?.purge === "1";
  if (purge && !isAdmin) return json(403, { ok: false, error: "Only admins can release an alias name" });

  const alias = await getAlias(ddb, TABLE, address);
  if (!alias || (alias.owner !== callerEmail && !isAdmin) || (alias.deletedAt && !purge)) {
    return json(404, { ok: false, error: "Alias not found" });
  }

  if (alias.deletedAt) {
    try {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: aliasKey(address), ConditionExpression: "attribute_exists(deletedAt)" }));
    } catch (err) {
      if ((err as Error).name !== "ConditionalCheckFailedException") throw err;
      return json(409, { ok: false, error: "The alias changed meanwhile, try again" });
    }
    logger.info("Alias name released", { address, formerOwner: alias.owner, by: callerEmail });
    return json(200, { ok: true });
  }

  const ownerProfile = await ensureAliasCount(alias.owner);
  const items: { item: TransactItem; conflict: string }[] = [
    { item: { Delete: { TableName: TABLE, Key: ownerAliasKey(alias.owner, address) } }, conflict: "changed" },
    {
      item: purge
        ? { Delete: { TableName: TABLE, Key: aliasKey(address), ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(deletedAt)" } }
        : { Put: { TableName: TABLE, Item: tombstone(alias), ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(deletedAt)" } },
      conflict: "changed",
    },
  ];
  if (ownerProfile) {
    items.push({
      item: {
        Update: {
          TableName: TABLE,
          Key: { pk: `user#${alias.owner}`, sk: "profile" },
          UpdateExpression: "ADD aliasCount :minus",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":minus": -1 },
        },
      },
      conflict: "changed",
    });
  }
  if (await transact(ddb, items)) return json(409, { ok: false, error: "The alias changed meanwhile, try again" });

  logger.info(purge ? "Alias deleted and released" : "Alias deleted", { address, owner: alias.owner, by: callerEmail });
  return json(200, { ok: true });
}
