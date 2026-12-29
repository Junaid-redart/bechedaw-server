import { z } from "zod";
import type { OrderRecord } from "../orders/order.types.js";

export const reviewSubmissionSchema = z.object({
  orderId: z.string().regex(/^[\da-f]{24}$/i, "Choose a valid order."),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(10).max(1_000),
}).strict();

const pageValue = z.string()
  .regex(/^\d+$/, "Page must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(1_000_000));
const limitValue = z.string()
  .regex(/^\d+$/, "Page size must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(48));

export const reviewListQuerySchema = z.object({
  page: pageValue.optional().transform((value) => value ?? 1),
  limit: limitValue.optional().transform((value) => value ?? 12),
  q: z.string().trim().max(120).optional().transform((value) => value ?? ""),
  rating: z.enum(["1", "2", "3", "4", "5"]).optional().transform((value) => value ? Number(value) : undefined),
  status: z.enum(["all", "visible", "removed"]).optional().transform((value) => value ?? "all"),
}).strict();

export type ReviewEligibilityCode =
  | "REVIEW_ORDER_NOT_FOUND"
  | "REVIEW_ORDER_FORBIDDEN"
  | "REVIEW_ORDER_NOT_DELIVERED"
  | "SELF_REVIEW";

export class ReviewEligibilityError extends Error {
  constructor(
    readonly code: ReviewEligibilityCode,
    message: string,
    readonly statusCode: 403 | 404 | 409,
  ) {
    super(message);
    this.name = "ReviewEligibilityError";
  }
}

export function assertReviewEligible(
  order: Pick<OrderRecord, "_id" | "buyerId" | "sellerId" | "status"> | null,
  reviewerId: string,
): asserts order is Pick<OrderRecord, "_id" | "buyerId" | "sellerId" | "status"> {
  if (!order) {
    throw new ReviewEligibilityError("REVIEW_ORDER_NOT_FOUND", "The order was not found.", 404);
  }
  if (order.buyerId !== reviewerId) {
    throw new ReviewEligibilityError("REVIEW_ORDER_FORBIDDEN", "Only the buyer can review this order.", 404);
  }
  if (order.sellerId === reviewerId) {
    throw new ReviewEligibilityError("SELF_REVIEW", "You cannot review your own sale.", 403);
  }
  if (order.status !== "delivered") {
    throw new ReviewEligibilityError("REVIEW_ORDER_NOT_DELIVERED", "Reviews are available after an order is delivered.", 409);
  }
}

export function isDuplicateReviewError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

export function escapeReviewSearch(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildSellerRatingPipeline(sellerId: string) {
  return [
    { $match: { sellerId, removedAt: { $exists: false } } },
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
    { $group: { _id: "$sellerId", averageRating: { $avg: "$rating" }, reviewCount: { $sum: 1 } } },
  ];
}

export function presentSellerRating(aggregate: { averageRating?: number; reviewCount?: number } | null) {
  return {
    rating: aggregate?.averageRating === undefined ? null : Math.round(aggregate.averageRating * 10) / 10,
    reviewCount: aggregate?.reviewCount ?? 0,
  };
}
