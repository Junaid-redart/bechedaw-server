import assert from "node:assert/strict";
import { once } from "node:events";
import { ObjectId } from "mongodb";
import { test } from "node:test";
import { app } from "../dist/app.js";
import { insertReviewOnce } from "../dist/modules/reviews/review.service.js";
import {
  assertReviewEligible,
  buildSellerRatingPipeline,
  isDuplicateReviewError,
  presentSellerRating,
  reviewSubmissionSchema,
} from "../dist/modules/reviews/review.workflow.js";

const buyerId = new ObjectId().toHexString();
const sellerId = new ObjectId().toHexString();
const order = (overrides = {}) => ({
  _id: new ObjectId(),
  buyerId,
  sellerId,
  status: "delivered",
  ...overrides,
});

test("seller rating aggregation includes visible reviews for delivered orders only", () => {
  const pipeline = buildSellerRatingPipeline(sellerId);
  assert.deepEqual(pipeline[0].$match, { sellerId, removedAt: { $exists: false } });
  assert.equal(pipeline[1].$lookup.from, "orders");
  assert.deepEqual(pipeline[3].$match, { "order.status": "delivered" });
  assert.deepEqual(pipeline[4].$group, {
    _id: "$sellerId",
    averageRating: { $avg: "$rating" },
    reviewCount: { $sum: 1 },
  });
  assert.deepEqual(presentSellerRating({ averageRating: 4.26, reviewCount: 7 }), { rating: 4.3, reviewCount: 7 });
  assert.deepEqual(presentSellerRating(null), { rating: null, reviewCount: 0 });
});

test("review eligibility requires a delivered order owned by the reviewer", () => {
  assert.doesNotThrow(() => assertReviewEligible(order(), buyerId));
  assert.throws(
    () => assertReviewEligible(order({ status: "shipped" }), buyerId),
    (error) => error.code === "REVIEW_ORDER_NOT_DELIVERED" && error.statusCode === 409,
  );
  assert.throws(
    () => assertReviewEligible(order(), sellerId),
    (error) => error.code === "REVIEW_ORDER_FORBIDDEN" && error.statusCode === 404,
  );
  assert.throws(
    () => assertReviewEligible(order({ sellerId: buyerId }), buyerId),
    (error) => error.code === "SELF_REVIEW" && error.statusCode === 403,
  );
  assert.throws(
    () => assertReviewEligible(null, buyerId),
    (error) => error.code === "REVIEW_ORDER_NOT_FOUND" && error.statusCode === 404,
  );
});

test("review validation trims comments and enforces integer ratings and comment bounds", () => {
  const valid = reviewSubmissionSchema.parse({
    orderId: new ObjectId().toHexString(),
    rating: 5,
    comment: "  Excellent purchase.  ",
  });
  assert.equal(valid.comment, "Excellent purchase.");
  assert.equal(reviewSubmissionSchema.safeParse({ ...valid, rating: 0 }).success, false);
  assert.equal(reviewSubmissionSchema.safeParse({ ...valid, rating: 3.5 }).success, false);
  assert.equal(reviewSubmissionSchema.safeParse({ ...valid, comment: "short" }).success, false);
  assert.equal(reviewSubmissionSchema.safeParse({ ...valid, comment: "x".repeat(1_001) }).success, false);
  assert.equal(reviewSubmissionSchema.safeParse({ ...valid, extra: true }).success, false);
});

test("concurrent review inserts map the unique order constraint to one winner", async () => {
  const orderId = new ObjectId();
  const inserted = new Set();
  const store = {
    async insertOne(review) {
      await Promise.resolve();
      const key = String(review.orderId);
      if (inserted.has(key)) {
        throw Object.assign(new Error("Duplicate order review."), { code: 11000 });
      }
      inserted.add(key);
      return { insertedId: review._id };
    },
  };
  const first = { ...order(), _id: new ObjectId(), orderId, rating: 5, comment: "Very helpful review.", createdAt: new Date() };
  const second = { ...first, _id: new ObjectId() };

  const results = await Promise.all([insertReviewOnce(store, first), insertReviewOnce(store, second)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(inserted.size, 1);
  assert.equal(isDuplicateReviewError(Object.assign(new Error(), { code: 11000 })), true);
  assert.equal(isDuplicateReviewError(new Error("storage unavailable")), false);
});

test("review submission, moderation, and order history endpoints require authentication", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  const responses = await Promise.all([
    fetch(`${base}/api/reviews/mine`),
    fetch(`${base}/api/reviews/orders/${new ObjectId()}`),
    fetch(`${base}/api/reviews/admin`),
    fetch(`${base}/api/reviews/admin/${new ObjectId()}`, { method: "DELETE" }),
    fetch(`${base}/api/reviews/sellers/not-an-id/summary`),
    fetch(`${base}/api/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: new ObjectId().toHexString(), rating: 5, comment: "Useful review." }),
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [401, 401, 401, 401, 400, 401]);
});
