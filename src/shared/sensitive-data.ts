import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const KEY_BYTES = 32;
const IV_BYTES = 12;

export function requireSensitiveKey(encodedKey: string | undefined): string {
  if (!encodedKey) throw new Error("Seller document encryption is not configured.");
  return encodedKey;
}

function decodeKey(encodedKey: string): Buffer {
  const key = Buffer.from(encodedKey, "base64");
  if (key.byteLength !== KEY_BYTES || key.toString("base64") !== encodedKey) {
    throw new Error("SELLER_DOCUMENT_ENCRYPTION_KEY must be canonical base64 for exactly 32 random bytes.");
  }
  return key;
}

export function encryptSensitiveValue(value: string, encodedKey: string): string {
  const key = decodeKey(encodedKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);

  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSensitiveValue(encryptedValue: string, encodedKey: string): string {
  const [version, encodedIv, encodedTag, encodedCiphertext, extra] = encryptedValue.split(".");
  if (version !== "v1" || !encodedIv || !encodedTag || !encodedCiphertext || extra !== undefined) {
    throw new Error("Encrypted seller document has an unsupported or invalid format.");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    decodeKey(encodedKey),
    Buffer.from(encodedIv, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

const FILE_MAGIC = Buffer.from("BDOC1", "ascii");

export function encryptSensitiveBuffer(value: Buffer, encodedKey: string): Buffer {
  const key = decodeKey(encodedKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptSensitiveBuffer(encryptedValue: Buffer, encodedKey: string): Buffer {
  const minimumLength = FILE_MAGIC.length + IV_BYTES + 16;
  if (encryptedValue.length < minimumLength || !encryptedValue.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)) {
    throw new Error("Encrypted seller document has an unsupported or invalid format.");
  }
  const ivStart = FILE_MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const ciphertextStart = tagStart + 16;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    decodeKey(encodedKey),
    encryptedValue.subarray(ivStart, tagStart),
  );
  decipher.setAuthTag(encryptedValue.subarray(tagStart, ciphertextStart));
  return Buffer.concat([decipher.update(encryptedValue.subarray(ciphertextStart)), decipher.final()]);
}
