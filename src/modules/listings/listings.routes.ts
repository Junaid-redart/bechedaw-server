import { Router, type Response } from "express";
import { ObjectId, type Filter } from "mongodb";
import { z } from "zod";
import { getDatabase, getMongoClient } from "../../config/database.js";
import { ensureMarketplaceIndexes } from "../marketplace/marketplace.indexes.js";
import {
  buildListingFilter,
  listingSearchQuerySchema,
  listingSort,
} from "../marketplace/listing-query.js";
import type { CategoryRecord, ListingRecord } from "../marketplace/marketplace.types.js";
import type { OrderRecord } from "../orders/order.types.js";
import {
  blockingListingOrderStatuses,
  canModerateListing,
  listingStatusAfterRemoval,
  moderationBlockedOrderStatuses,
} from "./listing-moderation.workflow.js";
import { addListingDetails } from "../marketplace/marketplace-presenters.js";
import { requireAuthentication, requireRoles } from "../auth/auth.middleware.js";
import { insertNotification } from "../notifications/notifications.service.js";

export const listingsRouter = Router();

const imageUrl = z.string().trim().url().max(500).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}, "Use a valid HTTP or HTTPS image URL.");

const listingFields = {
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(20).max(4_000),
  images: z.array(imageUrl).min(1).max(8),
  price: z.number().finite().positive().max(100_000_000),
  categoryId: z.string().regex(/^[\da-f]{24}$/i, "Choose a valid category."),
  condition: z.enum(["new", "like-new", "used", "refurbished"]),
  location: z.string().trim().min(2).max(120),
};

const listingInputSchema = z.object(listingFields).strict();
const listingUpdateSchema = z.object(listingFields)
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Provide at least one listing field to update.");
const moderationSchema = z.object({
  status: z.enum(["approved", "rejected"]),
}).strict();
const featuredSchema = z.object({
  isFeatured: z.boolean(),
}).strict();
const adminStatusSchema = z.enum(["all", "pending", "approved", "rejected", "sold", "active"]);

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

function validationError(response: Response, error: z.ZodError, message: string): void {
  response.status(400).json({
    error: "VALIDATION_ERROR",
    message,
    issues: error.issues.map(({ path, message: issueMessage }) => ({
      path,
      message: issueMessage,
    })),
  });
}

async function suspendedSellerIds(): Promise<string[]> {
  const sellers = await getDatabase().collection<{ _id: ObjectId }>("users")
    .find({ role: "seller", isBanned: true }, { projection: { _id: 1 } })
    .toArray();
  return sellers.map((seller) => String(seller._id));
}

async function listAndRespond(
  response: Response,
  filter: Filter<ListingRecord>,
  query: z.output<typeof listingSearchQuerySchema>,
  hideSuspendedSellers = false,
): Promise<void> {
  if (hideSuspendedSellers) {
    filter.sellerId = { $nin: await suspendedSellerIds() };
  }
  const listings = getDatabase().collection<ListingRecord>("listings");
  const total = await listings.countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(total / query.limit));
  const page = Math.min(query.page, totalPages);
  const records = await listings.find(filter)
    .sort(listingSort(query.sort))
    .skip((page - 1) * query.limit)
    .limit(query.limit)
    .toArray();
  response.json({
    items: await addListingDetails(records),
    pagination: {
      page,
      limit: query.limit,
      total,
      totalPages,
      hasPreviousPage: page > 1,
      hasNextPage: page < totalPages,
    },
  });
}

function editableFields(
  values: z.output<typeof listingInputSchema>,
): Pick<ListingRecord, "title" | "description" | "images" | "price" | "categoryId" | "condition" | "location"> {
  return {
    ...values,
    categoryId: new ObjectId(values.categoryId),
  };
}

async function activeCategoryExists(categoryId: string): Promise<boolean> {
  return Boolean(await getDatabase().collection<CategoryRecord>("categories").findOne({
    _id: new ObjectId(categoryId),
    isActive: true,
  }));
}

listingsRouter.get(
  "/seller/mine",
  requireAuthentication,
  requireRoles("seller"),
  async (request, response, next) => {
    try {
      const parsed = listingSearchQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        validationError(response, parsed.error, "Check the listing search filters and try again.");
        return;
      }
      await ensureMarketplaceIndexes();
      const user = request.authUser;
      if (!user) {
        response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
        return;
      }
      const filter = buildListingFilter(parsed.data, "seller", user.id);
      await listAndRespond(response, filter, parsed.data);
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.get(
  "/seller/mine/:listingId",
  requireAuthentication,
  requireRoles("seller"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(404).json({ error: "LISTING_NOT_FOUND", message: "The listing was not found." });
      return;
    }
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const listing = await getDatabase().collection<ListingRecord>("listings").findOne({
        _id: new ObjectId(listingId),
        sellerId: user.id,
        deletedAt: { $exists: false },
      });
      if (!listing) {
        response.status(404).json({ error: "LISTING_NOT_FOUND", message: "The listing was not found." });
        return;
      }
      response.json({ listing: (await addListingDetails([listing]))[0] });
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.get(
  "/admin",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    try {
      const parsed = listingSearchQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        validationError(response, parsed.error, "Check the listing search filters and try again.");
        return;
      }
      const status = adminStatusSchema.safeParse(parsed.data.status ?? "all");
      if (!status.success) {
        validationError(response, status.error, "Choose a valid listing moderation status.");
        return;
      }
      await ensureMarketplaceIndexes();
      await listAndRespond(
        response,
        buildListingFilter({ ...parsed.data, status: status.data }, "admin"),
        parsed.data,
      );
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.get("/", async (request, response, next) => {
  try {
    const parsed = listingSearchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      validationError(response, parsed.error, "Check the listing search filters and try again.");
      return;
    }
    await ensureMarketplaceIndexes();
    await listAndRespond(response, buildListingFilter(parsed.data, "public"), parsed.data, true);
  } catch (error) {
    next(error);
  }
});

listingsRouter.get("/:listingId", async (request, response, next) => {
  const { listingId } = request.params;
  if (!isValidId(listingId)) {
    response.status(404).json({ error: "LISTING_NOT_FOUND", message: "This listing is not available." });
    return;
  }

  try {
    await ensureMarketplaceIndexes();
    const listing = await getDatabase().collection<ListingRecord>("listings").findOneAndUpdate(
      {
        _id: new ObjectId(listingId),
        status: "approved",
        sellerId: { $nin: await suspendedSellerIds() },
        deletedAt: { $exists: false },
      },
      { $inc: { views: 1 } },
      { returnDocument: "after" },
    );
    if (!listing) {
      response.status(404).json({ error: "LISTING_NOT_FOUND", message: "This listing is not available." });
      return;
    }
    response.json({ listing: (await addListingDetails([listing]))[0] });
  } catch (error) {
    next(error);
  }
});

listingsRouter.post(
  "/",
  requireAuthentication,
  requireRoles("seller"),
  async (request, response, next) => {
    const parsed = listingInputSchema.safeParse(request.body);
    if (!parsed.success) {
      validationError(response, parsed.error, "Check the listing fields and try again.");
      return;
    }
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      if (!(await activeCategoryExists(parsed.data.categoryId))) {
        response.status(400).json({
          error: "CATEGORY_UNAVAILABLE",
          message: "Choose an active marketplace category.",
        });
        return;
      }

      const now = new Date();
      const listing: ListingRecord = {
        _id: new ObjectId(),
        ...editableFields(parsed.data),
        sellerId: user.id,
        status: "pending",
        isFeatured: false,
        views: 0,
        createdAt: now,
        updatedAt: now,
      };
      await getDatabase().collection<ListingRecord>("listings").insertOne(listing);
      response.status(201).json({
        listing: (await addListingDetails([listing]))[0],
      });
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.patch(
  "/:listingId",
  requireAuthentication,
  requireRoles("seller"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
      return;
    }
    const parsed = listingUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      validationError(response, parsed.error, "Check the listing fields and try again.");
      return;
    }
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const collection = getDatabase().collection<ListingRecord>("listings");
      const id = new ObjectId(listingId);
      const existing = await collection.findOne({
        _id: id,
        sellerId: user.id,
        deletedAt: { $exists: false },
      });
      if (!existing) {
        response.status(404).json({ error: "LISTING_NOT_FOUND", message: "The listing was not found." });
        return;
      }
      if (existing.status === "sold") {
        response.status(409).json({
          error: "LISTING_ALREADY_SOLD",
          message: "Sold listings cannot be edited.",
        });
        return;
      }

      const merged = {
        title: parsed.data.title ?? existing.title,
        description: parsed.data.description ?? existing.description,
        images: parsed.data.images ?? existing.images,
        price: parsed.data.price ?? existing.price,
        categoryId: parsed.data.categoryId ?? String(existing.categoryId),
        condition: parsed.data.condition ?? existing.condition,
        location: parsed.data.location ?? existing.location,
      };
      const fullListing = listingInputSchema.safeParse(merged);
      if (!fullListing.success) {
        validationError(response, fullListing.error, "Check the listing fields and try again.");
        return;
      }
      if (!(await activeCategoryExists(fullListing.data.categoryId))) {
        response.status(400).json({
          error: "CATEGORY_UNAVAILABLE",
          message: "Choose an active marketplace category.",
        });
        return;
      }

      const updated = await collection.findOneAndUpdate(
        {
          _id: id,
          sellerId: user.id,
          status: { $ne: "sold" },
          deletedAt: { $exists: false },
        },
        {
          $set: {
            ...editableFields(fullListing.data),
            status: "pending",
            isFeatured: false,
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" },
      );
      if (!updated) {
        response.status(409).json({
          error: "LISTING_CHANGED",
          message: "The listing changed while you were editing it. Reload and try again.",
        });
        return;
      }
      response.json({ listing: (await addListingDetails([updated]))[0] });
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.delete(
  "/:listingId",
  requireAuthentication,
  requireRoles("seller"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
      return;
    }
    const user = request.authUser;
    if (!user) {
      response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const result = await getDatabase().collection<ListingRecord>("listings").updateOne(
        {
          _id: new ObjectId(listingId),
          sellerId: user.id,
          status: { $ne: "sold" },
          deletedAt: { $exists: false },
        },
        {
          $set: {
            deletedAt: new Date(),
            status: "rejected",
            isFeatured: false,
            updatedAt: new Date(),
          },
        },
      );
      if (result.matchedCount !== 1) {
        response.status(404).json({
          error: "LISTING_NOT_FOUND",
          message: "The listing was not found or cannot be deleted.",
        });
        return;
      }
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.patch(
  "/:listingId/moderation",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
      return;
    }
    const parsed = moderationSchema.safeParse(request.body);
    if (!parsed.success) {
      validationError(response, parsed.error, "Choose approved or rejected for listing moderation.");
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const collection = getDatabase().collection<ListingRecord>("listings");
      const id = new ObjectId(listingId);
      const current = await collection.findOne({ _id: id, deletedAt: { $exists: false } });
      if (!current) {
        response.status(404).json({ error: "LISTING_NOT_FOUND", message: "The listing was not found." });
        return;
      }
      if (current.status === parsed.data.status) {
        response.json({ listing: { id: String(id), status: current.status } });
        return;
      }
      if (current.status !== "pending") {
        response.status(409).json({
          error: "LISTING_ALREADY_REVIEWED",
          message: "Only pending listings can receive an approval decision.",
        });
        return;
      }
      const relatedOrders = await getDatabase().collection<OrderRecord>("orders").countDocuments({
        listingId: id,
        status: { $in: moderationBlockedOrderStatuses },
      });
      if (!canModerateListing(current.status, relatedOrders)) {
        response.status(409).json({
          error: "LISTING_HAS_ORDERS",
          message: "This listing has a related order and cannot be moderated.",
        });
        return;
      }

      const session = getMongoClient().startSession();
      let moderated = false;
      try {
        await session.withTransaction(async () => {
          const now = new Date();
          const update = await collection.updateOne(
            { _id: id, status: "pending", activeOrderId: { $exists: false }, deletedAt: { $exists: false } },
            { $set: { status: parsed.data.status, updatedAt: now } },
            { session },
          );
          if (update.matchedCount !== 1) return;
          await insertNotification(
            getDatabase(),
            current.sellerId,
            id,
            parsed.data.status === "approved" ? "listing_approved" : "listing_rejected",
            "seller",
            current.title,
            now,
            session,
          );
          moderated = true;
        });
      } finally {
        await session.endSession();
      }
      if (!moderated) {
        response.status(409).json({
          error: "LISTING_CHANGED",
          message: "The listing status changed. Reload the moderation queue and try again.",
        });
        return;
      }
      response.json({ listing: { id: String(id), status: parsed.data.status } });
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.patch(
  "/:listingId/featured",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
      return;
    }
    const parsed = featuredSchema.safeParse(request.body);
    if (!parsed.success) {
      validationError(response, parsed.error, "Choose whether the listing should be featured.");
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const result = await getDatabase().collection<ListingRecord>("listings").updateOne(
        {
          _id: new ObjectId(listingId),
          status: "approved",
          activeOrderId: { $exists: false },
          deletedAt: { $exists: false },
        },
        { $set: { isFeatured: parsed.data.isFeatured, updatedAt: new Date() } },
      );
      if (result.matchedCount !== 1) {
        response.status(404).json({
          error: "LISTING_NOT_AVAILABLE",
          message: "Only available approved listings can be featured.",
        });
        return;
      }
      response.json({ listing: { id: listingId, isFeatured: parsed.data.isFeatured } });
    } catch (error) {
      next(error);
    }
  },
);

listingsRouter.delete(
  "/admin/:listingId",
  requireAuthentication,
  requireRoles("admin"),
  async (request, response, next) => {
    const { listingId } = request.params;
    if (!isValidId(listingId)) {
      response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
      return;
    }

    try {
      await ensureMarketplaceIndexes();
      const collection = getDatabase().collection<ListingRecord>("listings");
      const id = new ObjectId(listingId);
      const current = await collection.findOne({ _id: id, deletedAt: { $exists: false } });
      if (!current) {
        response.status(404).json({ error: "LISTING_NOT_FOUND", message: "The listing was not found." });
        return;
      }
      const activeOrders = await getDatabase().collection<OrderRecord>("orders").countDocuments({
        listingId: id,
        status: { $in: blockingListingOrderStatuses },
      });
      if (activeOrders > 0) {
        response.status(409).json({
          error: "LISTING_HAS_ACTIVE_ORDERS",
          message: "This listing has an active order. Resolve the order before removing the listing.",
        });
        return;
      }
      const now = new Date();
      const result = await collection.updateOne(
        {
          _id: id,
          status: current.status,
          activeOrderId: current.activeOrderId === undefined ? { $exists: false } : current.activeOrderId,
          deletedAt: { $exists: false },
        },
        {
          $set: {
            deletedAt: now,
            status: listingStatusAfterRemoval(current.status),
            isFeatured: false,
            updatedAt: now,
          },
        },
      );
      if (result.matchedCount !== 1) {
        response.status(409).json({
          error: "LISTING_CHANGED",
          message: "The listing changed while it was being removed. Reload and try again.",
        });
        return;
      }
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);
