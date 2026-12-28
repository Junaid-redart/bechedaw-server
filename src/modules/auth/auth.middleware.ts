import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import { env } from "../../config/env.js";
import { getDatabase, getDatabaseStatus } from "../../config/database.js";
import type { AuthenticatedUser, SellerStatus, UserRole } from "./auth.types.js";

const remoteJwks = createRemoteJWKSet(new URL(env.betterAuthJwksUrl));
const invalidTokenCodes = new Set([
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWKS_NO_MATCHING_KEY",
]);
const userRoles = new Set<UserRole>(["admin", "user", "seller"]);
const sellerStatuses = new Set<SellerStatus>(["none", "pending", "approved", "rejected"]);

function unauthorized(response: Response, message = "A valid Bearer token is required.") {
  response.status(401).json({ error: "UNAUTHORIZED", message });
}

function unavailable(response: Response) {
  response.status(503).json({
    error: "AUTH_STORE_UNAVAILABLE",
    message: "Authentication data is temporarily unavailable.",
  });
}

async function verifyToken(token: string): Promise<JWTPayload | null> {
  const { payload } = await jwtVerify(token, remoteJwks, {
    issuer: env.betterAuthIssuer,
    audience: env.betterAuthAudience,
    algorithms: ["EdDSA"],
    maxTokenAge: "15m",
    clockTolerance: 5,
  });
  return payload;
}

export async function requireAuthentication(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const authorization = request.get("authorization");
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  if (!match) {
    unauthorized(response);
    return;
  }

  let claims: JWTPayload | null;
  try {
    claims = await verifyToken(match[1]);
  } catch (error) {
    if (error instanceof errors.JOSEError && invalidTokenCodes.has(error.code)) {
      unauthorized(response, "The Bearer token is invalid or expired.");
      return;
    }
    if (error instanceof errors.JOSEError) {
      unavailable(response);
      return;
    }
    next(error);
    return;
  }

  if (!claims || typeof claims.sub !== "string" || !/^[\da-f]{24}$/i.test(claims.sub)) {
    unauthorized(response, "The Bearer token does not identify a user.");
    return;
  }

  let record: Record<string, unknown> | null;
  try {
    record = await getDatabase().collection<Record<string, unknown> & { _id: ObjectId }>("users").findOne(
      { _id: new ObjectId(claims.sub) },
      {
        projection: {
          name: 1,
          email: 1,
          image: 1,
          role: 1,
          sellerStatus: 1,
          isBanned: 1,
          phone: 1,
          address: 1,
          businessName: 1,
          businessDescription: 1,
        },
      },
    );
  } catch (error) {
    if (getDatabaseStatus() !== "connected") {
      unavailable(response);
      return;
    }
    next(error);
    return;
  }

  if (!record) {
    unauthorized(response, "The account for this token no longer exists.");
    return;
  }

  if (
    typeof record.name !== "string" ||
    typeof record.email !== "string" ||
    typeof record.role !== "string" ||
    !userRoles.has(record.role as UserRole) ||
    !sellerStatuses.has(record.sellerStatus as SellerStatus) ||
    typeof record.isBanned !== "boolean"
  ) {
    response.status(403).json({
      error: "INVALID_ACCOUNT",
      message: "This account is not configured for marketplace access.",
    });
    return;
  }

  const user: AuthenticatedUser = {
    id: claims.sub,
    name: record.name,
    email: record.email,
    image: typeof record.image === "string" ? record.image : null,
    role: record.role as UserRole,
    sellerStatus: record.sellerStatus as SellerStatus,
    isBanned: record.isBanned,
    ...(typeof record.phone === "string" ? { phone: record.phone } : {}),
    ...(typeof record.address === "string" ? { address: record.address } : {}),
    ...(typeof record.businessName === "string" ? { businessName: record.businessName } : {}),
    ...(typeof record.businessDescription === "string"
      ? { businessDescription: record.businessDescription }
      : {}),
  };

  if (user.isBanned) {
    response.status(403).json({ error: "ACCOUNT_BANNED", message: "This account is disabled." });
    return;
  }

  request.authUser = user;
  next();
}

export function requireRoles(...roles: UserRole[]) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const user = request.authUser;
    if (!user) {
      unauthorized(response);
      return;
    }

    if (!roles.includes(user.role)) {
      response.status(403).json({ error: "FORBIDDEN", message: "This role cannot access this resource." });
      return;
    }

    if (user.role === "seller" && roles.includes("seller") && user.sellerStatus !== "approved") {
      response.status(403).json({
        error: "SELLER_NOT_APPROVED",
        message: "Seller access is available only after admin approval.",
        sellerStatus: user.sellerStatus,
      });
      return;
    }

    next();
  };
}

export function requireBuyerAccess(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const user = request.authUser;
  if (!user) {
    unauthorized(response);
    return;
  }
  if (user.role !== "user" && user.role !== "seller") {
    response.status(403).json({ error: "FORBIDDEN", message: "This account cannot access buyer resources." });
    return;
  }
  next();
}
