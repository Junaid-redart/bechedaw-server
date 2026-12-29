import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SELLER_DOCUMENT_BYTES,
  cleanupIncompleteSellerDocumentUpload,
  sellerDocumentOwnedBy,
  sellerDocumentReviewAllowed,
  sellerDocumentUploadAllowed,
  validateSellerDocument,
} from "../dist/modules/auth/seller-document-storage.js";
import { decryptSensitiveBuffer, encryptSensitiveBuffer, requireSensitiveKey } from "../dist/shared/sensitive-data.js";

const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
const png = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x00,
  0x49, 0x45, 0x4e, 0x44,
  0x00, 0x00, 0x00, 0x00,
]);

test("seller identity uploads accept only supported MIME types with matching file signatures", () => {
  assert.deepEqual(validateSellerDocument(pdf, "application/pdf"), { success: true, contentType: "application/pdf" });
  assert.deepEqual(validateSellerDocument(jpeg, "image/jpeg"), { success: true, contentType: "image/jpeg" });
  assert.deepEqual(validateSellerDocument(png, "image/png"), { success: true, contentType: "image/png" });
  assert.equal(validateSellerDocument(pdf, "image/png").success, false);
  assert.deepEqual(validateSellerDocument(Buffer.alloc(0), "application/pdf"), { success: false, reason: "empty" });
  assert.deepEqual(validateSellerDocument(Buffer.from("not a PDF"), "application/pdf"), { success: false, reason: "content" });
  assert.deepEqual(validateSellerDocument(pdf, "application/octet-stream"), { success: false, reason: "mime" });
  assert.deepEqual(validateSellerDocument(Buffer.alloc(MAX_SELLER_DOCUMENT_BYTES + 1), "image/png"), {
    success: false,
    reason: "too_large",
  });
});

test("seller document encryption authenticates binary contents", () => {
  const key = Buffer.alloc(32, 23).toString("base64");
  const wrongKey = Buffer.alloc(32, 24).toString("base64");
  const encrypted = encryptSensitiveBuffer(pdf, key);
  assert.deepEqual(decryptSensitiveBuffer(encrypted, key), pdf);
  assert.equal(encrypted.includes(pdf), false);
  assert.notDeepEqual(encryptSensitiveBuffer(pdf, key), encrypted);
  assert.throws(() => decryptSensitiveBuffer(encrypted, wrongKey));
  const changed = Buffer.from(encrypted);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => decryptSensitiveBuffer(changed, key));
});

test("seller document encryption rejects invalid and missing keys without exposing key material", () => {
  const invalidKey = "synthetic-invalid-key";
  assert.throws(
    () => encryptSensitiveBuffer(pdf, invalidKey),
    (error) => error.message.includes("canonical base64") && !error.message.includes(invalidKey),
  );
  assert.throws(
    () => requireSensitiveKey(undefined),
    (error) => error.message === "Seller document encryption is not configured.",
  );
});

test("failed seller document uploads attempt both GridFS file and orphan chunk cleanup", async () => {
  const cleanupCalls = [];
  await cleanupIncompleteSellerDocumentUpload(
    async () => { cleanupCalls.push("file"); throw new Error("file record did not exist"); },
    async () => { cleanupCalls.push("chunks"); },
  );
  assert.deepEqual(cleanupCalls, ["file", "chunks"]);
});

test("document upload and review policies enforce owner roles and application state", () => {
  assert.equal(sellerDocumentUploadAllowed("user", "none", null, false), true);
  assert.equal(sellerDocumentUploadAllowed("user", "rejected", "rejected", false), true);
  assert.equal(sellerDocumentUploadAllowed("user", "pending", "pending", false), true);
  assert.equal(sellerDocumentUploadAllowed("user", "pending", "pending", true), false);
  assert.equal(sellerDocumentUploadAllowed("seller", "approved", "approved", true), false);
  assert.equal(sellerDocumentUploadAllowed("admin", "none", null, false), false);

  assert.equal(sellerDocumentReviewAllowed("admin"), true);
  assert.equal(sellerDocumentReviewAllowed("seller"), false);
  assert.equal(sellerDocumentReviewAllowed("user"), false);
  assert.equal(sellerDocumentOwnedBy("owner-1", { ownerId: "owner-1" }), true);
  assert.equal(sellerDocumentOwnedBy("owner-1", { ownerId: "owner-2" }), false);
  assert.equal(sellerDocumentOwnedBy("owner-1", null), false);
});
