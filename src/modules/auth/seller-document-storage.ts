import { GridFSBucket, ObjectId, type Db } from "mongodb";
import { getDatabase } from "../../config/database.js";
import { env } from "../../config/env.js";
import { decryptSensitiveBuffer, encryptSensitiveBuffer } from "../../shared/sensitive-data.js";
import type { UserRole, SellerStatus } from "./auth.types.js";

export const MAX_SELLER_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const sellerDocumentMimeTypes = ["application/pdf", "image/jpeg", "image/png"] as const;
export type SellerDocumentMimeType = typeof sellerDocumentMimeTypes[number];

export type SellerDocumentApplicationStatus = "pending" | "approved" | "rejected" | null;

export function sellerDocumentUploadAllowed(
  role: UserRole,
  sellerStatus: SellerStatus,
  applicationStatus: SellerDocumentApplicationStatus,
  alreadyHasDocument: boolean,
): boolean {
  if (role === "admin" || (role === "seller" && sellerStatus === "approved") || applicationStatus === "approved") {
    return false;
  }
  if (applicationStatus === "pending") return !alreadyHasDocument;
  return true;
}

export function sellerDocumentReviewAllowed(role: UserRole): boolean {
  return role === "admin";
}

export function sellerDocumentOwnedBy(ownerId: string, metadata: unknown): boolean {
  return typeof metadata === "object" && metadata !== null &&
    "ownerId" in metadata && metadata.ownerId === ownerId;
}

export function validateSellerDocument(bytes: unknown, declaredType: string):
  | { success: true; contentType: SellerDocumentMimeType }
  | { success: false; reason: "empty" | "too_large" | "mime" | "content" } {
  if (!Buffer.isBuffer(bytes)) return { success: false, reason: "mime" };
  if (bytes.length === 0) return { success: false, reason: "empty" };
  if (bytes.length > MAX_SELLER_DOCUMENT_BYTES) return { success: false, reason: "too_large" };
  if (!sellerDocumentMimeTypes.includes(declaredType as SellerDocumentMimeType)) {
    return { success: false, reason: "mime" };
  }

  const isPdf = declaredType === "application/pdf" &&
    bytes.subarray(0, 5).toString("ascii") === "%PDF-" &&
    bytes.lastIndexOf(Buffer.from("%%EOF", "ascii")) >= 0;
  const isJpeg = declaredType === "image/jpeg" &&
    bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  const isPng = declaredType === "image/png" &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
    bytes.length >= 20 && bytes.subarray(bytes.length - 8, bytes.length - 4).toString("ascii") === "IEND";
  if (!isPdf && !isJpeg && !isPng) return { success: false, reason: "content" };
  return { success: true, contentType: declaredType as SellerDocumentMimeType };
}

function documentBucket(database: Db): GridFSBucket {
  return new GridFSBucket(database, { bucketName: "privateSellerDocuments" });
}

export async function cleanupIncompleteSellerDocumentUpload(
  deleteGridFile: () => Promise<void>,
  deleteOrphanChunks: () => Promise<void>,
): Promise<void> {
  try {
    await deleteGridFile();
  } catch {
    // A failed stream may not have created its GridFS files record yet.
  }
  try {
    await deleteOrphanChunks();
  } catch {
    // Best effort cleanup; keep the original upload error for the caller.
  }
}

export async function storeSellerDocument(
  ownerId: string,
  bytes: Buffer,
  contentType: SellerDocumentMimeType,
  database = getDatabase(),
): Promise<ObjectId> {
  if (!env.sellerDocumentEncryptionKey) {
    throw new Error("Seller document encryption is not configured.");
  }
  const encrypted = encryptSensitiveBuffer(bytes, env.sellerDocumentEncryptionKey);
  const bucket = documentBucket(database);
  const upload = bucket.openUploadStream("seller-identity-document", {
    metadata: { ownerId, documentContentType: contentType, encrypted: true },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      upload.once("error", reject);
      upload.once("finish", resolve);
      upload.end(encrypted);
    });
  } catch (error) {
    const fileId = upload.id as ObjectId;
    await cleanupIncompleteSellerDocumentUpload(
      () => documentBucket(database).delete(fileId),
      async () => { await database.collection("privateSellerDocuments.chunks").deleteMany({ files_id: fileId }); },
    );
    throw error;
  }
  return upload.id as ObjectId;
}

export async function removeStoredSellerDocument(fileId: ObjectId, database = getDatabase()): Promise<void> {
  await documentBucket(database).delete(fileId);
}

export async function sellerDocumentExistsForOwner(
  ownerId: string,
  fileId: ObjectId,
  database = getDatabase(),
): Promise<boolean> {
  const file = await documentBucket(database).find({ _id: fileId }).next();
  return Boolean(
    file &&
    sellerDocumentOwnedBy(ownerId, file.metadata) &&
    file.metadata?.encrypted === true &&
    sellerDocumentMimeTypes.includes(file.metadata.documentContentType as SellerDocumentMimeType) &&
    file.length <= MAX_SELLER_DOCUMENT_BYTES + 64,
  );
}

export async function readSellerDocumentForAdmin(
  ownerId: string,
  fileId: ObjectId,
  database = getDatabase(),
): Promise<{ bytes: Buffer; contentType: SellerDocumentMimeType } | null> {
  if (!env.sellerDocumentEncryptionKey) {
    throw new Error("Seller document encryption is not configured.");
  }
  const bucket = documentBucket(database);
  const file = await bucket.find({ _id: fileId }).next();
  if (!file || !sellerDocumentOwnedBy(ownerId, file.metadata) || file.metadata?.encrypted !== true) return null;
  if (!sellerDocumentMimeTypes.includes(file.metadata.documentContentType as SellerDocumentMimeType)) return null;
  if (file.length > MAX_SELLER_DOCUMENT_BYTES + 64) return null;

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of bucket.openDownloadStream(fileId)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_SELLER_DOCUMENT_BYTES + 64) return null;
    chunks.push(buffer);
  }
  try {
    const bytes = decryptSensitiveBuffer(Buffer.concat(chunks), env.sellerDocumentEncryptionKey);
    const valid = validateSellerDocument(bytes, file.metadata.documentContentType);
    if (!valid.success) return null;
    return { bytes, contentType: valid.contentType };
  } catch {
    return null;
  }
}
