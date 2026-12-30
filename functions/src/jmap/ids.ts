// A DynamoDB sort key can span 1024 bytes before base64url encoding.
const MAX_EMAIL_ID = Math.ceil(1024 * 4 / 3);
const ID_CHARS = /^[A-Za-z0-9_-]+$/;

const encode = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const decode = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export const accountIdFor = (email: string) => encode(email);

/** Email ids are the item's sort key, so a lookup is a GetItem with no index. */
export const emailIdFor = (sk: string) => encode(sk);

export function skFor(emailId: string): string | null {
  if (emailId.length > MAX_EMAIL_ID || !ID_CHARS.test(emailId)) return null;
  const sk = decode(emailId);
  return sk.startsWith("ts#") && encode(sk) === emailId ? sk : null;
}

export type BlobRef =
  | { kind: "raw"; emailId: string }
  | { kind: "text"; emailId: string }
  | { kind: "html"; emailId: string }
  | { kind: "attachment"; emailId: string; index: number }
  | { kind: "upload"; uploadId: string };

export const rawBlobId = (emailId: string) => `R${emailId}`;
export const textBlobId = (emailId: string) => `T${emailId}`;
export const htmlBlobId = (emailId: string) => `H${emailId}`;
export const attachmentBlobId = (emailId: string, index: number) => `A${index}x${emailId}`;
const MAX_BLOB_ID = MAX_EMAIL_ID + attachmentBlobId("", Number.MAX_SAFE_INTEGER).length;

/** Upload blobs are named after the API Gateway request id that stored them, see terraform/upload.tf. */
export const uploadKey = (accountId: string, uploadId: string) => `uploads/${accountId}/${uploadId}`;

export function parseBlobId(blobId: string): BlobRef | null {
  if (blobId.length > MAX_BLOB_ID || !ID_CHARS.test(blobId)) return null;
  const rest = blobId.slice(1);
  switch (blobId[0]) {
    case "R": return { kind: "raw", emailId: rest };
    case "T": return { kind: "text", emailId: rest };
    case "H": return { kind: "html", emailId: rest };
    case "U": return rest && blobId.length <= 255 ? { kind: "upload", uploadId: rest } : null;
    case "A": {
      const m = rest.match(/^(\d+)x(.+)$/);
      return m ? { kind: "attachment", index: Number(m[1]), emailId: m[2] } : null;
    }
    default: return null;
  }
}
