// Alias address rules and name generation, shared by the API and the web app.

export const ALIAS_LOCAL_PART_MAX = 64;

/**
 * Local parts that must keep reaching a real person, are used by mail
 * infrastructure, or that people would trust as the organization's own
 * (support, billing). Whoever held one would get that mail and could send as
 * it with valid DKIM, so only admins can create aliases with these names.
 * Deployments add their own with the reserved_alias_names Terraform variable.
 */
export const RESERVED_LOCAL_PARTS = new Set([
  // RFC 2142 and mail infrastructure
  "abuse", "hostmaster", "mailer-daemon", "noc", "postmaster", "security", "usenet", "uucp", "webmaster", "www",
  "bounce", "bounces", "dmarc", "dmarc-reports", "dkim", "mail", "mx", "smtp", "imap", "pop", "jmap",
  "no-reply", "noreply", "do-not-reply", "donotreply",
  // Administration
  "admin", "administrator", "root", "sysadmin", "it", "ssl-admin", "ssladmin", "domains", "dns",
  // Roles people trust
  "billing", "accounts", "accounting", "finance", "invoices", "payments", "payroll",
  "support", "help", "helpdesk", "info", "contact", "hello", "office", "team",
  "sales", "marketing", "press", "media", "jobs", "careers", "hr",
  "legal", "privacy", "compliance", "gdpr", "dpo", "trust", "safety",
  "verify", "verification", "account", "accounts-security", "notifications", "alerts", "status",
]);

/**
 * Lowercase letters, digits, dot, dash and underscore; starts and ends with a
 * letter or digit; no consecutive dots. "+" is excluded because it is the
 * plus-addressing separator.
 */
const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/**
 * Returns an error message, or null when the local part is usable. `reserved`
 * adds names on top of the built-in list; `allowReserved` is for admins.
 */
export function aliasLocalPartError(
  localPart: string,
  opts: { reserved?: Iterable<string>; allowReserved?: boolean } = {},
): string | null {
  if (!localPart) return "Name is required";
  if (localPart.length > ALIAS_LOCAL_PART_MAX) return `Name must be ${ALIAS_LOCAL_PART_MAX} characters or fewer`;
  if (!LOCAL_PART_RE.test(localPart) || localPart.includes("..")) {
    return "Use lowercase letters, digits, dots, dashes or underscores, starting and ending with a letter or digit";
  }
  if (!opts.allowReserved && (RESERVED_LOCAL_PARTS.has(localPart) || new Set(opts.reserved ?? []).has(localPart))) {
    return `"${localPart}" is reserved; ask an admin if you need it`;
  }
  return null;
}

const ADJECTIVES = [
  "amber", "brave", "brisk", "calm", "clever", "cosmic", "crisp", "dapper", "eager", "fancy",
  "fuzzy", "gentle", "glossy", "golden", "happy", "hidden", "humble", "jolly", "keen", "lively",
  "lucky", "mellow", "misty", "nimble", "noble", "plucky", "polite", "quiet", "rapid", "rustic",
  "shiny", "silent", "silver", "sleepy", "smooth", "snowy", "sunny", "swift", "tidy", "velvet",
  "vivid", "witty", "zesty",
];

const NOUNS = [
  "acorn", "badger", "beacon", "bison", "breeze", "canyon", "cedar", "comet", "coral", "falcon",
  "fern", "finch", "fox", "glacier", "harbor", "heron", "lantern", "maple", "meadow", "moose",
  "nebula", "orchid", "otter", "panda", "pebble", "pine", "puffin", "quartz", "raven", "river",
  "robin", "sparrow", "spruce", "summit", "thistle", "tiger", "tulip", "walrus", "willow", "wombat",
];

function pick<T>(list: readonly T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

/** A readable random local part, e.g. "quiet-otter-4821". Not secret, just hard to guess. */
export function generateAliasLocalPart(): string {
  const digits = String(Math.floor(Math.random() * 10_000)).padStart(4, "0");
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${digits}`;
}
