import "dotenv/config";

function parsePort(value: string | undefined): number {
  const port = Number(value ?? 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }
  return port;
}

const clientOrigins = (process.env.CLIENT_ORIGIN ?? "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

if (clientOrigins.length === 0) {
  throw new Error("CLIENT_ORIGIN must contain at least one allowed origin.");
}

const sellerDocumentEncryptionKey = process.env.SELLER_DOCUMENT_ENCRYPTION_KEY?.trim() || undefined;
if (sellerDocumentEncryptionKey) {
  const decodedKey = Buffer.from(sellerDocumentEncryptionKey, "base64");
  if (decodedKey.byteLength !== 32 || decodedKey.toString("base64") !== sellerDocumentEncryptionKey) {
    throw new Error("SELLER_DOCUMENT_ENCRYPTION_KEY must be canonical base64 for exactly 32 random bytes.");
  }
}

export const env = {
  port: parsePort(process.env.PORT),
  clientOrigins,
  mongoUri: process.env.MONGODB_URI?.trim() || undefined,
  mongoDatabaseName: process.env.MONGODB_DB_NAME?.trim() || "bechedaw",
  betterAuthJwksUrl: process.env.BETTER_AUTH_JWKS_URL?.trim() || "http://localhost:3000/api/auth/jwks",
  betterAuthIssuer: process.env.BETTER_AUTH_ISSUER?.trim() || "http://localhost:3000",
  betterAuthAudience: process.env.BETTER_AUTH_AUDIENCE?.trim() || "http://localhost:3000",
  sellerDocumentEncryptionKey,
  stripeSecretKey: process.env.STRIPE_SECRET_KEY?.trim() || undefined,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || undefined,
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || undefined,
  geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-helium",
};

new URL(env.betterAuthJwksUrl);
