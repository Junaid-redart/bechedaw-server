import express, { Router } from "express";
import { MongoServerError, ObjectId } from "mongodb";
import { z } from "zod";
import { getDatabase, getMongoClient } from "../../config/database.js";
import { env } from "../../config/env.js";
import { requireAuthentication, requireRoles } from "./auth.middleware.js";
import { sellerApplicationDecision } from "./seller-application.workflow.js";
import { insertNotification } from "../notifications/notifications.service.js";
import {
  MAX_SELLER_DOCUMENT_BYTES,
  sellerDocumentUploadAllowed,
  sellerDocumentMimeTypes,
  sellerDocumentExistsForOwner,
  storeSellerDocument,
  removeStoredSellerDocument,
  validateSellerDocument,
  type SellerDocumentMimeType,
} from "./seller-document-storage.js";

export const authRouter = Router();

const applicationSchema = z.object({
  businessName: z.string().trim().min(2).max(120),
  businessDescription: z.string().trim().min(10).max(1000),
}).strict();
interface SellerApplicationRecord {
  _id: ObjectId;
  userId: string;
  status: "pending" | "approved" | "rejected";
  businessName: string;
  businessDescription: string;
  documentFileId?: ObjectId;
  documentContentType?: SellerDocumentMimeType;
  nidOrDocument?: string;
  createdAt?: Date;
  reviewedAt?: Date | null;
  reviewedBy?: string | null;
}

interface StagedSellerDocument {
  userId: string;
  fileId: ObjectId;
  contentType: SellerDocumentMimeType;
  uploadedAt: Date;
}
const applicationReviewSchema = z.object({
  status: z.enum(["approved", "rejected"]),
}).strict();
const profileImageSchema = z.union([
  z.null(),
  z.string().trim().url().max(500).refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Use a valid HTTP or HTTPS profile image URL."),
]);
const profileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  image: profileImageSchema,
  phone: z.string().trim().min(7).max(24).regex(/^[+\d()\s.-]+$/),
  address: z.string().trim().min(5).max(300),
  businessName: z.string().trim().min(2).max(120),
  businessDescription: z.string().trim().min(10).max(1000),
}).partial().strict().refine((value) => Object.keys(value).length > 0, "Provide at least one profile field to update.");

class SellerApplicationChangedError extends Error {
  constructor() {
    super("The application status changed. Reload it before reviewing again.");
    this.name = "SellerApplicationChangedError";
  }
}

authRouter.get("/me", requireAuthentication, (request, response) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid session is required." });
    return;
  }

  response.json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
      role: user.role,
      sellerStatus: user.sellerStatus,
      ...(user.phone ? { phone: user.phone } : {}),
      ...(user.address ? { address: user.address } : {}),
      ...(user.businessName ? { businessName: user.businessName } : {}),
      ...(user.businessDescription ? { businessDescription: user.businessDescription } : {}),
    },
  });
});

authRouter.patch("/profile", requireAuthentication, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid session is required." });
    return;
  }
  if (user.role === "admin") {
    response.status(403).json({ error: "FORBIDDEN", message: "Profile editing is available to buyers and sellers." });
    return;
  }

  const parsed = profileUpdateSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Check the profile fields and try again.",
      issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
    });
    return;
  }
  if (
    user.role !== "seller" &&
    (parsed.data.businessName !== undefined || parsed.data.businessDescription !== undefined)
  ) {
    response.status(403).json({
      error: "FORBIDDEN",
      message: "Business profile fields are available only to seller accounts.",
    });
    return;
  }

  try {
    const update = {
      ...parsed.data,
      updatedAt: new Date(),
    };
    const result = await getDatabase().collection("users").updateOne(
      { _id: new ObjectId(user.id), role: user.role, isBanned: false },
      { $set: update },
    );
    if (result.matchedCount !== 1) {
      response.status(409).json({
        error: "PROFILE_CHANGED",
        message: "The account changed while saving. Refresh your profile and try again.",
      });
      return;
    }

    response.json({
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        sellerStatus: user.sellerStatus,
        name: parsed.data.name ?? user.name,
        image: parsed.data.image === undefined ? user.image : parsed.data.image,
        ...(parsed.data.phone === undefined ? (user.phone ? { phone: user.phone } : {}) : { phone: parsed.data.phone }),
        ...(parsed.data.address === undefined ? (user.address ? { address: user.address } : {}) : { address: parsed.data.address }),
        ...(parsed.data.businessName === undefined
          ? (user.businessName ? { businessName: user.businessName } : {})
          : { businessName: parsed.data.businessName }),
        ...(parsed.data.businessDescription === undefined
          ? (user.businessDescription ? { businessDescription: user.businessDescription } : {})
          : { businessDescription: parsed.data.businessDescription }),
      },
    });
  } catch (error) {
    next(error);
  }
});

authRouter.post(
  "/seller-application/document",
  requireAuthentication,
  express.raw({ type: [...sellerDocumentMimeTypes], limit: `${MAX_SELLER_DOCUMENT_BYTES}b` }),
  async (request, response, next) => {
    try {
      const user = request.authUser;
      if (!user) {
        response.status(401).json({ error: "UNAUTHORIZED", message: "A valid session is required." });
        return;
      }
      if (!env.sellerDocumentEncryptionKey) {
        response.status(503).json({
          error: "DOCUMENT_STORAGE_NOT_CONFIGURED",
          message: "Secure seller document storage is not configured.",
        });
        return;
      }
      const declaredType = request.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
      const validation = validateSellerDocument(request.body, declaredType);
      if (!validation.success) {
        const statusCode = validation.reason === "too_large" ? 413 : 400;
        response.status(statusCode).json({
          error: validation.reason === "too_large" ? "DOCUMENT_TOO_LARGE" : "INVALID_DOCUMENT",
          message: validation.reason === "too_large"
            ? "The identity document must be 5 MB or smaller."
            : validation.reason === "mime"
              ? "Upload a PDF, JPG, or PNG document."
              : validation.reason === "empty"
                ? "Choose a non-empty identity document."
                : "The document contents do not match the selected file type.",
        });
        return;
      }

      const database = getDatabase();
      const applications = database.collection<SellerApplicationRecord>("sellerApplications");
      const existing = await applications.findOne(
        { userId: user.id },
        { projection: { status: 1, documentFileId: 1 } },
      );
      const alreadyHasDocument = existing?.documentFileId instanceof ObjectId;
      if (!sellerDocumentUploadAllowed(user.role, user.sellerStatus, existing?.status ?? null, alreadyHasDocument)) {
        response.status(409).json({
          error: "DOCUMENT_UPLOAD_NOT_ALLOWED",
          message: "A document cannot be uploaded for this seller application status.",
        });
        return;
      }

      const fileId = await storeSellerDocument(user.id, request.body, validation.contentType, database);
      if (existing?.status === "pending") {
        const update = await applications.updateOne(
          { _id: existing._id, userId: user.id, status: "pending", documentFileId: { $exists: false } },
          {
            $set: { documentFileId: fileId, documentContentType: validation.contentType, updatedAt: new Date() },
            $unset: { nidOrDocument: "" },
          },
        );
        if (update.matchedCount !== 1) {
          await removeStoredSellerDocument(fileId, database);
          response.status(409).json({ error: "APPLICATION_CHANGED", message: "Reload the application before uploading a document." });
          return;
        }
        response.status(201).json({ uploaded: true, attachedToApplication: true });
        return;
      }

      const staged = database.collection<StagedSellerDocument>("sellerApplicationDocuments");
      await staged.createIndex({ userId: 1 }, { unique: true, name: "seller_application_document_user_unique" });
      const previous = await staged.findOne({ userId: user.id });
      try {
        await staged.replaceOne(
          { userId: user.id },
          { userId: user.id, fileId, contentType: validation.contentType, uploadedAt: new Date() },
          { upsert: true },
        );
      } catch (error) {
        await removeStoredSellerDocument(fileId, database);
        throw error;
      }
      if (
        previous &&
        !previous.fileId.equals(fileId) &&
        !previous.fileId.equals(existing?.documentFileId ?? new ObjectId())
      ) {
        await removeStoredSellerDocument(previous.fileId, database).catch(() => undefined);
      }
      response.status(201).json({ uploaded: true, attachedToApplication: false });
    } catch (error) {
      next(error);
    }
  },
);

authRouter.get("/seller-application", requireAuthentication, async (request, response, next) => {
  try {
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid session is required." });
      return;
    }

    const application = await getDatabase().collection<SellerApplicationRecord>("sellerApplications").findOne(
      { userId: user.id },
      { projection: { nidOrDocument: 0 } },
    );
    response.json({
      application: application
        ? {
            id: String(application._id),
            status: application.status,
            businessName: application.businessName,
            businessDescription: application.businessDescription,
            createdAt: application.createdAt,
            reviewedAt: application.reviewedAt ?? null,
            hasDocument: application.documentFileId instanceof ObjectId,
          }
        : null,
    });
  } catch (error) {
    next(error);
  }
});

authRouter.post("/seller-application", requireAuthentication, async (request, response, next) => {
  try {
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid session is required." });
      return;
    }

    if (user.role === "admin" || (user.role === "seller" && user.sellerStatus === "approved")) {
      response.status(403).json({
        error: "APPLICATION_NOT_ALLOWED",
        message: "This account cannot submit a seller application.",
      });
      return;
    }

    const result = applicationSchema.safeParse(request.body);
    if (!result.success) {
      response.status(400).json({
        error: "VALIDATION_ERROR",
        message: "Check the seller application fields and try again.",
        issues: result.error.issues.map(({ path, message }) => ({ path, message })),
      });
      return;
    }

    if (!env.sellerDocumentEncryptionKey) {
      response.status(503).json({
        error: "DOCUMENT_ENCRYPTION_NOT_CONFIGURED",
        message: "Seller applications are unavailable until document encryption is configured.",
      });
      return;
    }

    const database = getDatabase();
    const collection = database.collection<SellerApplicationRecord>("sellerApplications");
    await collection.createIndex({ userId: 1 }, { unique: true, name: "seller_application_user_unique" });

    const existing = await collection.findOne({ userId: user.id });
    if (existing?.status === "pending") {
      response.status(409).json({
        error: "APPLICATION_PENDING",
        message: "A seller application for this account is already awaiting review.",
      });
      return;
    }
    if (existing?.status === "approved") {
      response.status(409).json({
        error: "APPLICATION_APPROVED",
        message: "This seller application has already been approved.",
      });
      return;
    }

    const stagedDocument = await database.collection<StagedSellerDocument>("sellerApplicationDocuments")
      .findOne({ userId: user.id });
    const documentFileId = stagedDocument?.fileId ?? existing?.documentFileId;
    const documentContentType = stagedDocument?.contentType ?? existing?.documentContentType;
    if (!documentFileId || !documentContentType || !(await sellerDocumentExistsForOwner(user.id, documentFileId, database))) {
      response.status(400).json({
        error: "DOCUMENT_REQUIRED",
        message: "Upload a valid identity document before submitting the seller application.",
      });
      return;
    }

    const now = new Date();
    const application = {
      userId: user.id,
      businessName: result.data.businessName,
      businessDescription: result.data.businessDescription,
      documentFileId,
      documentContentType,
      status: "pending" as const,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
    };

    if (existing) {
      const update = await collection.updateOne(
        { _id: existing._id, userId: user.id, status: "rejected" },
        { $set: application, $unset: { nidOrDocument: "" } },
      );
      if (update.matchedCount !== 1) {
        response.status(409).json({
          error: "APPLICATION_CHANGED",
          message: "The application status changed. Reload the page before trying again.",
        });
        return;
      }
    } else {
      try {
        await collection.insertOne({ ...application, _id: new ObjectId() });
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          response.status(409).json({
            error: "APPLICATION_PENDING",
            message: "A seller application for this account is already awaiting review.",
          });
          return;
        }
        throw error;
      }
    }

    if (existing?.documentFileId && !existing.documentFileId.equals(documentFileId)) {
      await removeStoredSellerDocument(existing.documentFileId, database).catch(() => undefined);
    }

    response.status(201).json({
      application: {
        status: "pending",
        businessName: result.data.businessName,
        businessDescription: result.data.businessDescription,
        createdAt: now,
      },
    });
  } catch (error) {
    next(error);
  }
});

authRouter.patch(
  "/seller-applications/:userId/status",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    try {
      const reviewer = request.authUser;
      if (!reviewer) {
        response.status(401).json({ error: "UNAUTHORIZED", message: "A valid admin session is required." });
        return;
      }

      const { userId } = request.params;
      if (typeof userId !== "string" || !/^[\da-f]{24}$/i.test(userId)) {
        response.status(400).json({ error: "VALIDATION_ERROR", message: "The application account ID is invalid." });
        return;
      }
      if (userId === reviewer.id) {
        response.status(409).json({
          error: "SELF_SELLER_REVIEW_BLOCKED",
          message: "You cannot review your own seller account.",
        });
        return;
      }

      const result = applicationReviewSchema.safeParse(request.body);
      if (!result.success) {
        response.status(400).json({
          error: "VALIDATION_ERROR",
          message: "Choose an approved or rejected application status.",
        });
        return;
      }

      const database = getDatabase();
      const session = getMongoClient().startSession();
      let outcome:
        | { kind: "success" }
        | { kind: "not_found" }
        | { kind: "already_reviewed" }
        | { kind: "account_not_eligible" }
        | undefined;
      try {
        outcome = await session.withTransaction(async () => {
          const applications = database.collection("sellerApplications");
          const application = await applications.findOne({ userId }, { session });
          if (!application) {
            return { kind: "not_found" } as const;
          }
          const users = database.collection<Record<string, unknown> & { _id: ObjectId }>("users");
          const account = await users.findOne(
            { _id: new ObjectId(userId) },
            { session, projection: { role: 1, sellerStatus: 1, isBanned: 1 } },
          );
          const decision = sellerApplicationDecision(application.status, result.data.status);
          if (decision === "conflict") {
            return { kind: "already_reviewed" } as const;
          }
          if (decision === "repeat") {
            if (!account || account.isBanned !== false) {
              return { kind: "account_not_eligible" } as const;
            }
            const expectedUser = result.data.status === "approved"
              ? account.role === "seller" && account.sellerStatus === "approved"
              : account.role === "user" && account.sellerStatus === "rejected";
            return expectedUser
              ? { kind: "success" } as const
              : { kind: "already_reviewed" } as const;
          }

          if (
            !account ||
            account.isBanned !== false ||
            (account.role !== "user" && account.role !== "seller") ||
            account.sellerStatus === "approved"
          ) {
            return { kind: "account_not_eligible" } as const;
          }

          const userUpdate = result.data.status === "approved"
            ? { role: "seller", sellerStatus: "approved" }
            : { role: "user", sellerStatus: "rejected" };
          const userResult = await users.updateOne(
            {
              _id: new ObjectId(userId),
              role: account.role,
              sellerStatus: account.sellerStatus,
              isBanned: false,
            },
            { $set: { ...userUpdate, updatedAt: new Date() } },
            { session },
          );
          if (userResult.matchedCount !== 1) {
            return { kind: "account_not_eligible" } as const;
          }

          const applicationResult = await applications.updateOne(
            { _id: application._id, userId, status: "pending" },
            {
              $set: {
                status: result.data.status,
                reviewedBy: reviewer.id,
                reviewedAt: new Date(),
              },
            },
            { session },
          );
          if (applicationResult.matchedCount !== 1) {
            throw new SellerApplicationChangedError();
          }
          await insertNotification(
            database,
            userId,
            new ObjectId(userId),
            result.data.status === "approved" ? "seller_application_approved" : "seller_application_rejected",
            "user",
            application.businessName,
            new Date(),
            session,
          );
          return { kind: "success" } as const;
        });
      } catch (error) {
        if (error instanceof SellerApplicationChangedError) {
          response.status(409).json({
            error: "APPLICATION_CHANGED",
            message: error.message,
          });
          return;
        }
        throw error;
      } finally {
        await session.endSession();
      }

      if (outcome?.kind === "not_found") {
        response.status(404).json({ error: "APPLICATION_NOT_FOUND", message: "The seller application was not found." });
        return;
      }
      if (outcome?.kind === "already_reviewed") {
        response.status(409).json({
          error: "APPLICATION_ALREADY_REVIEWED",
          message: "This application has already received a different or inconsistent decision.",
        });
        return;
      }
      if (outcome?.kind === "account_not_eligible") {
        response.status(409).json({
          error: "ACCOUNT_NOT_ELIGIBLE",
          message: "This account is banned, missing, or no longer eligible for the application decision.",
        });
        return;
      }
      response.json({ application: { userId, status: result.data.status } });
    } catch (error) {
      next(error);
    }
  },
);
