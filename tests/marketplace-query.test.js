import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { test } from "node:test";
import {
  buildListingFilter,
  listingSearchQuerySchema,
  listingSort,
} from "../dist/modules/marketplace/listing-query.js";

test("public listing search builds MongoDB filters and pagination-safe sorting", () => {
  const categoryId = "0123456789abcdef01234567";
  const parsed = listingSearchQuerySchema.safeParse({
    q: "camera.+",
    categoryId,
    minPrice: "100",
    maxPrice: "250.50",
    condition: "used",
    location: "Dhaka.*",
    sort: "price-asc",
    page: "2",
    limit: "12",
  });

  assert.equal(parsed.success, true);
  if (!parsed.success) {
    return;
  }
  const filter = buildListingFilter(parsed.data, "public");
  assert.equal(filter.status, "approved");
  assert.deepEqual(filter.categoryId, new ObjectId(categoryId));
  assert.equal(filter.condition, "used");
  assert.deepEqual(filter.price, { $gte: 100, $lte: 250.5 });
  assert.equal(filter.location?.toString(), "/Dhaka\\.\\*/i");
  assert.equal(filter.$or?.[0]?.title?.toString(), "/camera\\.\\+/i");
  assert.deepEqual(listingSort(parsed.data.sort), { price: 1, createdAt: -1 });
  assert.equal(parsed.data.page, 2);
});

test("seller and admin listing filters cannot see deleted records or override ownership visibility", () => {
  const parsed = listingSearchQuerySchema.parse({ status: "approved", featured: "true" });
  const sellerFilter = buildListingFilter(parsed, "seller", "seller-account-id");
  const adminFilter = buildListingFilter(parsed, "admin");
  const publicFilter = buildListingFilter(parsed, "public");

  assert.equal(sellerFilter.sellerId, "seller-account-id");
  assert.equal(sellerFilter.status, "approved");
  assert.deepEqual(sellerFilter.deletedAt, { $exists: false });
  assert.equal(adminFilter.status, "approved");
  assert.equal(publicFilter.status, "approved");
  assert.equal(publicFilter.isFeatured, true);
  assert.deepEqual(listingSort("popularity"), { views: -1, createdAt: -1 });
  assert.deepEqual(listingSort("price-desc"), { price: -1, createdAt: -1 });
  assert.deepEqual(listingSort("newest"), { createdAt: -1 });
});

test("listing search rejects malformed ranges, repeated parameters, oversized pages, and unknown fields", () => {
  assert.equal(listingSearchQuerySchema.safeParse({ minPrice: "100", maxPrice: "99" }).success, false);
  assert.equal(listingSearchQuerySchema.safeParse({ q: ["camera", "phone"] }).success, false);
  assert.equal(listingSearchQuerySchema.safeParse({ page: "0" }).success, false);
  assert.equal(listingSearchQuerySchema.safeParse({ limit: "49" }).success, false);
  assert.equal(listingSearchQuerySchema.safeParse({ ignored: "true" }).success, false);
});
