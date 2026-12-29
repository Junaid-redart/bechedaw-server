import { ObjectId, type Filter } from "mongodb";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication, requireBuyerAccess, requireRoles } from "../auth/auth.middleware.js";
import type { OrderRecord } from "../orders/order.types.js";
import { ensureReviewIndexes } from "./review.indexes.js";
import { presentReviews } from "./review.presenters.js";
import type { ReviewRecord } from "./review.types.js";
import {
  assertReviewEligible,
  buildSellerRatingPipeline,
  escapeReviewSearch,
  presentSellerRating,
  ReviewEligibilityError,
  reviewListQuerySchema,
  reviewSubmissionSchema,
} from "./review.workflow.js";
import { insertReviewOnce } from "./review.service.js";

export const reviewsRouter = Router();

reviewsRouter.get("/testimonials", async (_request, response, next) => {
  try {
    const items = await getDatabase().collection<ReviewRecord>("reviews").aggregate<{
      rating: number;
      comment: string;
      createdAt: Date;
      listingTitle: string;
      reviewerName: string;
      sellerName: string;
    }>([
      { $match: { removedAt: { $exists: false } } },
      {
        $lookup: {
          from: "orders",
          localField: "orderId",
          foreignField: "_id",
          as: "order",
        },
      },
      { $unwind: "$order" },
      { $match: { "order.status": "delivered" } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 6 },
      {
        $lookup: {
          from: "users",
          let: { userId: "$buyerId" },
          pipeline: [
            { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$userId"] } } },
            { $project: { _id: 0, name: 1 } },
          ],
          as: "reviewer",
        },
      },
      {
        $lookup: {
          from: "users",
          let: { userId: "$sellerId" },
          pipeline: [
            { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$userId"] } } },
            { $project: { _id: 0, name: 1, businessName: 1 } },
          ],
          as: "seller",
        },
      },
      {
        $project: {
          _id: 0,
          rating: 1,
          comment: 1,
          createdAt: 1,
          listingTitle: { $ifNull: ["$order.listing.title", "Marketplace purchase"] },
          reviewerName: { $ifNull: [{ $arrayElemAt: ["$reviewer.name", 0] }, "Community buyer"] },
          sellerName: {
            $ifNull: [
              { $arrayElemAt: ["$seller.businessName", 0] },
              { $ifNull: [{ $arrayElemAt: ["$seller.name", 0] }, "Community seller"] },
            ],
          },
        },
      },
    ]).toArray();
    response.json({ items });
  } catch (error) {
    next(error);
  }
});

const removalSchema = z.object({
  reason: z.string().trim().max(300).optional(),
}).strict();

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

reviewsRouter.get("/sellers/:sellerId/summary", async (request, response, next) => {
  const { sellerId } = request.params;
  if (!isValidId(sellerId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The seller ID is invalid." });
    return;
  }
  try {
    const [aggregate] = await getDatabase().collection<ReviewRecord>("reviews")
      .aggregate<{ averageRating: number; reviewCount: number }>(buildSellerRatingPipeline(sellerId))
      .toArray();
    response.json(presentSellerRating(aggregate ?? null));
  } catch (error) {
    next(error);
  }
});

function validationError(response: Response, error: z.ZodError, message: string): void {
  response.status(400).json({
    error: "VALIDATION_ERROR",
    message,
    issues: error.issues.map(({ path, message: issueMessage }) => ({ path, message: issueMessage })),
  });
}

function parseListQuery(request: Request, response: Response) {
  const result = reviewListQuerySchema.safeParse(request.query);
  if (!result.success) {
    validationError(response, result.error, "Check the review filters and try again.");
    return null;
  }
  return result.data;
}

function baseReviewFilter(query: z.output<typeof reviewListQuerySchema>): Filter<ReviewRecord> {
  const filter: Filter<ReviewRecord> = {};
  if (query.status === "visible") {
    filter.removedAt = { $exists: false };
  } else if (query.status === "removed") {
    filter.removedAt = { $exists: true };
  }
  if (query.rating !== undefined) {
    filter.rating = query.rating;
  }
  if (query.q) {
    const expression = new RegExp(escapeReviewSearch(query.q), "i");
    const matches: Filter<ReviewRecord>[] = [{ comment: expression }];
    if (isValidId(query.q)) {
      matches.push({ orderId: new ObjectId(query.q) });
    }
    filter.$or = matches;
  }
  return filter;
}

reviewsRouter.post("/", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const parsed = reviewSubmissionSchema.safeParse(request.body);
  if (!parsed.success) {
    validationError(response, parsed.error, "Enter a rating from 1 to 5 and a comment of 10 to 1,000 characters.");
    return;
  }
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }

  try {
    await ensureReviewIndexes();
    const orderId = new ObjectId(parsed.data.orderId);
    const order = await getDatabase().collection<OrderRecord>("orders").findOne({ _id: orderId });
    try {
      assertReviewEligible(order, user.id);
    } catch (error) {
      if (error instanceof ReviewEligibilityError) {
        response.status(error.statusCode).json({
          error: error.code,
          message: error.message,
        });
        return;
      }
      throw error;
    }

    const reviews = getDatabase().collection<ReviewRecord>("reviews");
    if (await reviews.findOne({ orderId })) {
      response.status(409).json({
        error: "REVIEW_ALREADY_EXISTS",
        message: "This order already has a review and cannot be reviewed again.",
      });
      return;
    }

    const review: ReviewRecord = {
      _id: new ObjectId(),
      orderId,
      buyerId: user.id,
      sellerId: order.sellerId,
      listingId: order.listingId,
      rating: parsed.data.rating,
      comment: parsed.data.comment,
      createdAt: new Date(),
    };
    if (!(await insertReviewOnce(reviews, review))) {
      response.status(409).json({
        error: "REVIEW_ALREADY_EXISTS",
        message: "This order already has a review and cannot be reviewed again.",
      });
      return;
    }
    response.status(201).json({ review: (await presentReviews([review], "buyer"))[0] });
  } catch (error) {
    next(error);
  }
});

reviewsRouter.get("/mine", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const query = parseListQuery(request, response);
  if (!query) {
    return;
  }
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  try {
    await ensureReviewIndexes();
    const filter: Filter<ReviewRecord> = { buyerId: user.id, ...baseReviewFilter(query) };
    const collection = getDatabase().collection<ReviewRecord>("reviews");
    const total = await collection.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / query.limit));
    const page = Math.min(query.page, totalPages);
    const records = await collection.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * query.limit)
      .limit(query.limit)
      .toArray();
    response.json({
      items: await presentReviews(records, "buyer"),
      pagination: {
        page,
        limit: query.limit,
        total,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

reviewsRouter.get("/orders/:orderId", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const { orderId } = request.params;
  const user = request.authUser;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }

  try {
    await ensureReviewIndexes();
    const id = new ObjectId(orderId);
    const order = await getDatabase().collection<OrderRecord>("orders").findOne({
      _id: id,
      buyerId: user.id,
    });
    if (!order) {
      response.status(404).json({ error: "ORDER_NOT_FOUND", message: "The order was not found." });
      return;
    }
    const review = await getDatabase().collection<ReviewRecord>("reviews").findOne({ orderId: id });
    let eligible = false;
    if (order.status === "delivered" && !review) {
      try {
        assertReviewEligible(order, user.id);
        eligible = true;
      } catch (error) {
        if (!(error instanceof ReviewEligibilityError)) {
          throw error;
        }
      }
    }
    response.json({
      eligible,
      orderStatus: order.status,
      review: review ? (await presentReviews([review], "buyer"))[0] : null,
    });
  } catch (error) {
    next(error);
  }
});

reviewsRouter.get("/admin", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const query = parseListQuery(request, response);
  if (!query) {
    return;
  }
  try {
    await ensureReviewIndexes();
    const filter = baseReviewFilter(query);
    const collection = getDatabase().collection<ReviewRecord>("reviews");
    const total = await collection.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / query.limit));
    const page = Math.min(query.page, totalPages);
    const records = await collection.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * query.limit)
      .limit(query.limit)
      .toArray();
    response.json({
      items: await presentReviews(records, "admin"),
      pagination: {
        page,
        limit: query.limit,
        total,
        totalPages,
        hasPreviousPage: page > 1,
        hasNextPage: page < totalPages,
      },
    });
  } catch (error) {
    next(error);
  }
});

reviewsRouter.delete("/admin/:reviewId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { reviewId } = request.params;
  const reviewer = request.authUser;
  if (!isValidId(reviewId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The review ID is invalid." });
    return;
  }
  if (!reviewer) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid admin session is required." });
    return;
  }
  const parsed = removalSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    validationError(response, parsed.error, "Provide a removal reason of at most 300 characters.");
    return;
  }

  try {
    await ensureReviewIndexes();
    const result = await getDatabase().collection<ReviewRecord>("reviews").updateOne(
      { _id: new ObjectId(reviewId), removedAt: { $exists: false } },
      {
        $set: {
          removedAt: new Date(),
          removedBy: reviewer.id,
          ...(parsed.data.reason ? { removalReason: parsed.data.reason } : {}),
        },
      },
    );
    if (result.matchedCount !== 1) {
      const exists = await getDatabase().collection<ReviewRecord>("reviews").findOne({ _id: new ObjectId(reviewId) });
      response.status(exists ? 409 : 404).json({
        error: exists ? "REVIEW_ALREADY_REMOVED" : "REVIEW_NOT_FOUND",
        message: exists ? "This review has already been removed." : "The review was not found.",
      });
      return;
    }
    response.status(200).json({ review: { id: reviewId, removed: true } });
  } catch (error) {
    next(error);
  }
});
