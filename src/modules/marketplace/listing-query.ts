import { ObjectId, type Filter, type Sort } from "mongodb";
import { z } from "zod";
import type { ListingRecord } from "./marketplace.types.js";

const priceQueryValue = z.string()
  .regex(/^\d+(?:\.\d{1,2})?$/, "Price filters must be non-negative amounts with at most two decimals.")
  .transform(Number)
  .pipe(z.number().finite().min(0).max(100_000_000));
const positiveIntegerQueryValue = z.string()
  .regex(/^\d+$/, "Pagination values must be positive integers.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(1_000_000));

export const listingSearchQuerySchema = z.object({
  q: z.string().trim().max(120).optional().transform((value) => value ?? ""),
  categoryId: z.string().regex(/^[\da-f]{24}$/i, "Choose a valid category.").optional(),
  minPrice: priceQueryValue.optional(),
  maxPrice: priceQueryValue.optional(),
  condition: z.enum(["new", "like-new", "used", "refurbished"]).optional(),
  location: z.string().trim().max(120).optional(),
  sort: z.enum(["price-asc", "price-desc", "newest", "popularity"]).optional().transform((value) => value ?? "newest"),
  page: positiveIntegerQueryValue.optional().transform((value) => value ?? 1),
  limit: positiveIntegerQueryValue.optional().transform((value) => value ?? 12),
  featured: z.enum(["true", "false"]).optional(),
  status: z.enum(["all", "pending", "approved", "rejected", "sold", "active"]).optional(),
}).strict().refine(
  (query) => query.minPrice === undefined || query.maxPrice === undefined || query.minPrice <= query.maxPrice,
  { message: "Minimum price cannot be greater than maximum price.", path: ["minPrice"] },
).refine(
  (query) => query.limit <= 48,
  { message: "Page size cannot exceed 48 listings.", path: ["limit"] },
);

export type ListingSearchQuery = z.infer<typeof listingSearchQuerySchema>;

export function buildListingFilter(
  query: ListingSearchQuery,
  visibility: "public" | "seller" | "admin",
  sellerId?: string,
): Filter<ListingRecord> {
  const filter: Filter<ListingRecord> = { deletedAt: { $exists: false } };

  if (visibility === "public") {
    filter.status = "approved";
  } else if (visibility === "admin" && query.status && query.status !== "all") {
    filter.status = query.status;
  } else if (visibility === "seller" && query.status && query.status !== "all") {
    filter.status = query.status;
  }

  if (visibility === "seller" && sellerId) {
    filter.sellerId = sellerId;
  }
  if (query.q) {
    const expression = new RegExp(escapeRegex(query.q), "i");
    filter.$or = [{ title: expression }, { description: expression }];
  }
  if (query.categoryId) {
    filter.categoryId = new ObjectId(query.categoryId);
  }
  if (query.condition) {
    filter.condition = query.condition;
  }
  if (query.location) {
    filter.location = new RegExp(escapeRegex(query.location), "i");
  }
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    filter.price = {};
    if (query.minPrice !== undefined) {
      filter.price.$gte = query.minPrice;
    }
    if (query.maxPrice !== undefined) {
      filter.price.$lte = query.maxPrice;
    }
  }
  if (visibility === "public" && query.featured === "true") {
    filter.isFeatured = true;
  }

  return filter;
}

export function listingSort(sort: ListingSearchQuery["sort"]): Sort {
  switch (sort) {
    case "price-asc":
      return { price: 1, createdAt: -1 };
    case "price-desc":
      return { price: -1, createdAt: -1 };
    case "popularity":
      return { views: -1, createdAt: -1 };
    case "newest":
      return { createdAt: -1 };
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
